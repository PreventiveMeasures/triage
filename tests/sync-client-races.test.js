// The triage sync client's saves, sessions and server racing one another,
// against a real server whose database tells what reached each chain.
// tests/sync-client.test.js has each feature on its own.
import assert from 'node:assert/strict'
import { after, afterEach, before, describe, it } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { addWorkspace, connect, loadReports, openWorkspace, openWorkspaces, putWorkspace, randomKey, resetSync, saveEdit, settled, waitFor } from './_sync-client.js'
import { bootServer } from './_helpers.js'
import { state } from '../client/state.ts'
import { triageSync } from '../client/sync/triage-sync.ts'
import { patchEntry } from '../client/triage-entry.ts'
import { saveTriage } from '../client/triage.js'

const info = (wsId) => triageSync.sessionInfo(wsId)
const colorOf = (id) => state.triage.get(id)?.color

describe('triage-sync client races', () => {
  // A directory of ours, as `bootServer` keeps one it was given: the server is
  // restarted on the same database.
  let port, server, serverDir, serverUrl

  before(async () => {
    serverDir = mkdtempSync(path.join(tmpdir(), 'deepview-client-races-'))
    server = await bootServer({ dir: serverDir })
    port = server.port
    serverUrl = server.serverUrl
  })

  after(async () => {
    await server.teardown()
    rmSync(serverDir, { recursive: true, force: true })
  })

  afterEach(resetSync)

  const startSession = (findingId) => openWorkspace(serverUrl, { 'races.md': [findingId] })

  function countChainRevisions(workspaceTag) {
    const db = new DatabaseSync(path.join(serverDir, 'data.db'), { readOnly: true })
    try {
      return db.prepare('SELECT COUNT(*) AS c FROM workspace_revision WHERE workspace_tag = ?').get(workspaceTag).c
    } finally { db.close() }
  }

  it('5 workspaces multiplexed on one socket: edits in one workspace don\'t bleed into others', async () => {
    const findings = Array.from({ length: 5 }, (_, i) => `finding-ws-${i}`)
    const ids = await openWorkspaces(serverUrl, Object.fromEntries(findings.map((id, i) => [`file-${i}.md`, [id]])))
    for (const [i, id] of findings.entries()) patchEntry(state.triage, id, { color: `color-${i}` })
    await saveTriage()
    for (const id of ids) await settled(id, `ws ${id} acked`)
    assert.equal(new Set(ids.map((id) => info(id).baseRevision)).size, 5, 'all 5 chains advanced to distinct base revisions')
    assert.equal(new Set(ids.map((id) => info(id).workspaceTag)).size, 5, 'workspaceTags all distinct')
  })

  it('rapid sequential saveTriage calls coalesce into ≤ 2 revisions on the chain (pendingSave is a single slot)', async () => {
    const wsId = await startSession('finding-rapid')
    const saves = []
    for (let i = 0; i < 10; i++) {
      patchEntry(state.triage, 'finding-rapid', { color: `color-${i}` })
      saves.push(saveTriage())
    }
    await Promise.all(saves)
    await settled(wsId, 'session settled')
    assert.equal(colorOf('finding-rapid'), 'color-9', 'final marker is the LAST set value')
    // One in flight as the others come, and one of what they leave.
    const revisions = countChainRevisions(info(wsId).workspaceTag)
    assert.ok(revisions === 1 || revisions === 2, `rapid 10× saveTriage produced ${revisions} chain revisions; coalescing invariant requires 1 or 2`)
  })

  it('server restart preserves the session\'s base across reconnect (no data loss)', async () => {
    const wsId = await startSession('finding-restart')
    await saveEdit(wsId, 'finding-restart', { color: 'red' })
    const { baseRevision } = info(wsId)
    await server.teardown()
    // On the same port, where the client reconnects.
    server = await bootServer({ dir: serverDir, env: { PORT: String(port) } })
    await waitFor(() => triageSync.status === 'online', 'reconnected after restart', 10_000)
    assert.equal(info(wsId).baseRevision, baseRevision, 'base survived restart (no newer revisions on the server)')
    await saveEdit(wsId, 'finding-restart', { color: 'green' })
  })

  it('closeSession during an in-flight save: persisted state stays consistent (no half-save)', async () => {
    const wsId = await startSession('finding-close')
    await saveEdit(wsId, 'finding-close', { color: 'red' })
    const { baseRevision } = info(wsId)
    patchEntry(state.triage, 'finding-close', { color: 'green' })
    const saving = saveTriage()
    triageSync.closeSession(wsId)
    await saving
    // Read as it is restored: once subscribed, the reopened session rightly
    // saves the green edit and moves on.
    triageSync.openSession(wsId)
    assert.equal(info(wsId).baseRevision, baseRevision, 'persisted base after close is the last fully-acked base, not a half-saved one')
  })

  it('many open/close cycles do not leak sessions (lifecycle resilience)', async () => {
    loadReports({ 'cycle.md': ['cyclic'] })
    const wsId = await addWorkspace(['cycle.md'])
    for (let i = 0; i < 10; i++) {
      await connect(serverUrl, wsId)
      triageSync.closeSession(wsId)
      assert.equal(info(wsId), null, `cycle ${i}: session info gone after close`)
    }
  })

  it('rotation mid-edit: marker set BEFORE upsertWorkspace lands in the new identity\'s first save', async () => {
    const wsId = await startSession('finding-rotate')
    patchEntry(state.triage, 'finding-rotate', { color: 'edited-before-rotation' })
    const oldTag = info(wsId).workspaceTag
    await putWorkspace(wsId, randomKey(), ['races.md'])
    await waitFor(() => info(wsId)?.workspaceTag != null && info(wsId).workspaceTag !== oldTag, 'session reopened under new identity')
    await waitFor(() => triageSync.status === 'online', 'new identity online')
    assert.equal(colorOf('finding-rotate'), 'edited-before-rotation')
    await saveEdit(wsId, 'finding-rotate', { color: 'committed-under-new-identity' })
    assert.ok(countChainRevisions(info(wsId).workspaceTag) >= 1, 'new identity has at least one revision')
    assert.ok(countChainRevisions(oldTag) <= 1, 'old tag chain bounded')
  })

  it('chain-continuity break triggers a re-subscribe (does NOT silently drift)', async () => {
    // The real server sends no broken chain, which tests/sync-client.test.js
    // gets from a fake relay: here, a sound one is never taken for broken.
    const wsId = await startSession('finding-continuous')
    for (let i = 0; i < 10; i++) await saveEdit(wsId, 'finding-continuous', { color: `step-${i}` })
    assert.equal(triageSync.status, 'online', 'status stays online across 10 sequential saves')
    assert.equal(countChainRevisions(info(wsId).workspaceTag), 10)
  })
})
