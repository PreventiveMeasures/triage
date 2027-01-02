// The triage sync client (client/sync/triage-sync.ts) against a real server,
// driven as the UI drives it: state.triage edited, saveTriage called, the
// round trip awaited. What the real server never sends comes from a fake relay.
import assert from 'node:assert/strict'
import { after, afterEach, before, describe, it } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { addWorkspace, chainOf, cleanups, connect, loadReports, openWorkspace, openWorkspaces, overSse, putWorkspace, randomKey, resetSync, saveEdit, savedId, settled, startFakeRelay, waitFor } from './_sync-client.js'
import { awaitListening, bootServer, closeWebSocketServer } from './_helpers.js'
import { WebSocketServer } from 'ws'
import { hydrate as hydrateSecureStorage } from '../client/secure-storage.js'
import { state } from '../client/state.ts'
import { signSubscribePayload } from '../client/sync/sync-crypto.ts'
import { mutateAllSessions, setBusyRetryDelay, setHeartbeatTimings, setHydrationConflictResolver, setKeyframeInterval, triageSync } from '../client/sync/triage-sync.ts'
import { isReportIgnored, patchEntry } from '../client/triage-entry.ts'
import { reloadTriageFromStorage, saveTriage } from '../client/triage.js'
import { addReportToWorkspace, deleteWorkspace, listWorkspaces, onReportMembershipChanged, onWorkspaceCreated, setReportWorkspace, workspaceById } from '../client/workspaces.js'

const SESSIONS_KEY = 'deepview.sync.sessions'
const ONE_FINDING = { 'test.md': ['finding-A'] }

const info = (wsId) => triageSync.sessionInfo(wsId)
const colorOf = (id) => state.triage.get(id)?.color
// Read under the lock that a write still under way holds.
const persistedSession = (wsId) => navigator.locks.request(SESSIONS_KEY, () => JSON.parse(localStorage.getItem(SESSIONS_KEY)).sessions[wsId])

// Answers each conflict with `decision`; returns what was asked, as `[context, ...conflicts]`.
function answerConflicts(decision) {
  const asked = []
  setHydrationConflictResolver((conflicts, _baseState, context) => {
    asked.push([context, ...conflicts])
    return Object.fromEntries(conflicts.map((c) => [`${c.id}:${c.property}`, decision]))
  })
  return asked
}
const colorConflict = (id, local, imported) => ({ id, property: 'color', local, imported })

// Another tab's write: the blob changed behind this tab's back, then the
// hydrate that its `storage` event would set off here.
async function siblingWrites(change) {
  localStorage.setItem('deepview.workspaces', JSON.stringify({ version: 1, workspaces: change(listWorkspaces()) }))
  await hydrateSecureStorage()
}

describe('triage-sync client', () => {
  let server, serverUrl

  before(async () => {
    server = await bootServer()
    serverUrl = server.serverUrl
  })

  after(() => server.teardown())

  afterEach(async () => {
    setKeyframeInterval(100)
    setHeartbeatTimings({ pingMs: 15_000, pongMs: 5_000 })
    setBusyRetryDelay(2_000)
    await resetSync()
  })

  const startSession = (reports = ONE_FINDING, attached = undefined) => openWorkspace(serverUrl, reports, attached)

  // A peer on a socket of its own, subscribed to the workspace's whole chain.
  async function connectPeer(wsId) {
    const chain = await chainOf(wsId)
    const received = []
    const socket = new WebSocket(serverUrl)
    cleanups.push(() => socket.close())
    // Before `open`, or the challenge sent on connection could be missed.
    socket.addEventListener('message', (event) => received.push(JSON.parse(event.data)))
    const challenge = () => received.find((m) => m.type === 'challenge')
    await waitFor(challenge, 'peer challenged')
    const signature = await signSubscribePayload(chain.signingKey, chain.tag, null, challenge().nonce)
    socket.send(JSON.stringify({ type: 'workspace-subscribe', workspaceTag: chain.tag, from: null, signature }))
    await waitFor(() => received.some((m) => m.type === 'workspace-state'), 'peer subscribed')
    return { chain, socket, received, revisions: () => received.filter((m) => m.type === 'workspace-state').flatMap((m) => m.revisions) }
  }

  // A peer's edit. Its save can lose to one of the session under test, which
  // the server answers with the catch-up and `stale-base` in place of an ack:
  // then it saves again on the new head, a few times.
  async function pushRemoteChange(wsId, changeset) {
    const { chain, socket, received, revisions } = await connectPeer(wsId)
    for (let attempt = 1; ; attempt++) {
      const { base, nonce, ciphertext, signature } = await chain.revision(revisions().at(-1)?.id ?? null, changeset)
      const sentAt = received.length
      socket.send(JSON.stringify({ type: 'workspace-save', workspaceTag: chain.tag, base, nonce, ciphertext, signature }))
      const outcome = () => received.slice(sentAt).find((m) => m.type === 'workspace-save-ack' || m.type === 'workspace-save-error')
      await waitFor(outcome, 'peer save answered')
      const { type, reason } = outcome()
      if (type === 'workspace-save-ack') break
      if (reason !== 'stale-base' || attempt === 5) throw new Error(`pushRemoteChange: save rejected (${reason}) on attempt ${attempt}`)
    }
    socket.close()
  }

  // A peer's edit, and the session under test done with it.
  async function receiveRemoteChange(wsId, changeset) {
    const { baseRevision } = info(wsId)
    await pushRemoteChange(wsId, changeset)
    await waitFor(() => info(wsId).baseRevision !== baseRevision, 'remote change received')
    await settled(wsId, 'remote change handled')
  }

  // The chain as a new subscriber gets it: its revisions, each with its
  // decrypted changeset, and the entries they add up to.
  async function readChain(wsId) {
    const { chain, revisions } = await connectPeer(wsId)
    const entries = {}
    const read = []
    for (const revision of revisions()) {
      const changeset = await chain.changeset(revision)
      read.push({ ...revision, changeset })
      for (const [id, entry] of Object.entries(changeset)) {
        if (entry === null) delete entries[id]
        else entries[id] = entry
      }
    }
    return { revisions: read, entries }
  }

  it('preserves a user edit made between save and ack', async () => {
    const wsId = await startSession({ 'test.md': ['finding-A', 'finding-B'] })
    patchEntry(state.triage, 'finding-A', { color: 'red' })
    await saveTriage()
    // The first save is still in flight: this one queues behind it, and the
    // rebase on its ack must not overwrite it.
    patchEntry(state.triage, 'finding-B', { color: 'green' })
    await saveTriage()
    await settled(wsId, 'ack landed and pending cleared')
    assert.equal(colorOf('finding-A'), 'red')
    assert.equal(colorOf('finding-B'), 'green', 'finding-B preserved')
  })

  // The POSTs to the REST save plane made in SSE mode, the n-th answered by
  // `answer(n)`, or without one by the real relay. Returns their count.
  function countSavePosts(t, answer = () => null) {
    let saves = 0
    overSse(t, (pathname) => pathname === '/api/sync/save' ? answer(++saves) : null)
    return () => saves
  }

  it('SSE mode: saves go to the REST save plane (POST /api/sync/save), not the session stream', async (t) => {
    // A save on the session's own POST would take over the event stream.
    const savePosts = countSavePosts(t)
    await saveEdit(await startSession(), 'finding-A', { color: 'red' })
    assert.ok(savePosts() >= 1, 'a POST to /api/sync/save in SSE mode')
    assert.equal(colorOf('finding-A'), 'red', 'REST-routed save committed + applied')
  })

  it('SSE mode: a server 413 (too-large) surfaces as a save error, not a stuck pending', async (t) => {
    countSavePosts(t, () => Response.json({ reason: 'too-large' }, { status: 413 }))
    const wsId = await startSession()
    patchEntry(state.triage, 'finding-A', { color: 'red' })
    await saveTriage()
    await waitFor(() => info(wsId).error != null, 'too-large surfaced as session error')
  })

  it('SSE mode: a malformed REST save response falls back to the in-band frame (still commits)', async (t) => {
    const savePosts = countSavePosts(t, (n) => n === 1 ? Response.json({ ok: true }) : null) // no `id`
    await saveEdit(await startSession(), 'finding-A', { color: 'red' })
    assert.equal(colorOf('finding-A'), 'red')
    assert.ok(savePosts() >= 1, 'the REST save plane was attempted before falling back')
  })

  it('merges a remote change with an in-progress local edit', async () => {
    const wsId = await startSession({ 'test.md': ['finding-A', 'finding-B'] })
    await saveEdit(wsId, 'finding-A', { color: 'red' })
    await pushRemoteChange(wsId, { 'finding-B': { color: 'green' } })
    await waitFor(() => colorOf('finding-B') === 'green', 'remote change landed')
    assert.equal(colorOf('finding-A'), 'red', 'local edit survived')
  })

  it('local-wins on a conflicting id (same finding edited both sides)', async () => {
    const wsId = await startSession()
    await saveEdit(wsId, 'finding-A', { color: 'red' })
    // Not saved: the merge reads state.triage itself, so it must see the edit.
    patchEntry(state.triage, 'finding-A', { color: 'amber' })
    await receiveRemoteChange(wsId, { 'finding-A': { color: 'blue' } })
    assert.equal(colorOf('finding-A'), 'amber')
  })

  it('chain-receive surfaces conflicts to the resolver and honors "imported" picks', async () => {
    const wsId = await startSession()
    await saveEdit(wsId, 'finding-A', { color: 'red' })
    patchEntry(state.triage, 'finding-A', { color: 'amber' })
    const asked = answerConflicts('imported')
    await receiveRemoteChange(wsId, { 'finding-A': { color: 'blue' } })
    assert.deepEqual(asked, [['chain', colorConflict('finding-A', 'amber', 'blue')]])
    assert.equal(colorOf('finding-A'), 'blue', 'imported decision landed in state.triage')
  })

  it('chain-receive resolver = "local" preserves local + propagates back to chain', async () => {
    const wsId = await startSession()
    await saveEdit(wsId, 'finding-A', { color: 'red' })
    patchEntry(state.triage, 'finding-A', { color: 'amber' })
    answerConflicts('local')
    await receiveRemoteChange(wsId, { 'finding-A': { color: 'blue' } })
    assert.equal(colorOf('finding-A'), 'amber')
    assert.equal((await readChain(wsId)).entries['finding-A'].color, 'amber')
  })

  // An unset on either side is a change like any other, or the merge silently
  // drops the other side's.
  for (const { name, peer, local, conflict } of [
    { name: 'user unsets locally + peer sets on chain → conflict surfaced (was silent loss of peer\'s value)',
      peer: { color: 'blue' }, local: undefined, conflict: colorConflict('finding-A', '', 'blue') },
    { name: 'user sets locally + peer unsets on chain → conflict surfaced (was silent override of peer\'s delete)',
      peer: null, local: 'green', conflict: colorConflict('finding-A', 'green', '') },
  ]) {
    it(name, async () => {
      const wsId = await startSession()
      await saveEdit(wsId, 'finding-A', { color: 'red' })
      triageSync.setEnabled(false)
      await pushRemoteChange(wsId, { 'finding-A': peer })
      patchEntry(state.triage, 'finding-A', { color: local })
      const asked = answerConflicts('imported')
      triageSync.setEnabled(true)
      await waitFor(() => asked.length > 0, 'resolver fired')
      assert.deepEqual(asked, [['chain', conflict]])
      await waitFor(() => colorOf('finding-A') === peer?.color, 'imported decision applied')
    })
  }

  it('idempotent stale-base catch-up does not re-fire the conflict dialog (Keep-current double-popup)', async (t) => {
    const wsId = await startSession()
    await saveEdit(wsId, 'finding-A', { color: 'red' })
    triageSync.setEnabled(false)
    patchEntry(state.triage, 'finding-A', { color: 'amber' })
    await pushRemoteChange(wsId, { 'finding-A': { color: 'blue' } })
    const asked = answerConflicts('local')
    // The reconnect subscribes, and saves the offline edit. Sent together, as
    // they are when the save is ready before the subscription is answered,
    // each draws the peer's revision: the save is stale.
    const held = []
    const { mock } = t.mock.method(WebSocket.prototype, 'send', function hold(data) {
      held.push({ type: JSON.parse(data).type, send: () => this.send(data) })
      if (held.length < 2) return
      mock.restore()
      for (const frame of held) frame.send()
    })
    triageSync.setEnabled(true)
    await waitFor(() => asked.length > 0, 'resolver fired for the first chain')
    await settled(wsId, 'save round-trip settled')
    await delay(250) // for a second catch-up queued behind the first
    assert.deepEqual(held.map((frame) => frame.type).toSorted(), ['workspace-save', 'workspace-subscribe'])
    assert.equal(asked.length, 1, 'resolver fired exactly once despite the redundant stale-base catch-up')
    assert.equal(colorOf('finding-A'), 'amber', 'local value preserved after Keep-current')
  })

  it('restores baseRevision + baseState across closeSession / openSession', async () => {
    const wsId = await startSession()
    await saveEdit(wsId, 'finding-A', { color: 'red' })
    const { baseRevision } = info(wsId)
    triageSync.closeSession()
    await connect(serverUrl, wsId)
    await waitFor(() => info(wsId).baseRevision === baseRevision, 'baseRevision restored from localStorage')
    assert.equal(colorOf('finding-A'), 'red', 'triage value preserved')
  })

  // ─────────── chains only a fake relay sends ───────────

  // Acknowledges each subscription and sends it `revisions(n)`, the n-th.
  function serveChain(revisions) {
    let subscribes = 0
    return { 'workspace-subscribe': (_msg, reply) => {
      reply({ type: 'workspace-subscribed' })
      reply({ type: 'workspace-state', revisions: revisions(++subscribes) })
    } }
  }

  // A revision on a base never seen here, as after a gap in delivery.
  const unchained = { base: 'NONEXISTENT_BASE', id: 'B'.repeat(43), nonce: 'A'.repeat(23), ciphertext: 'AAAA', signature: 'A'.repeat(86) }
  // One under an id other than its content hash.
  const misnamed = async (chain) => ({ ...await chain.revision(null, { 'finding-A': { color: 'red' } }), id: 'A'.repeat(43) })

  // The cursor must not move to an id the relay merely claims. The first bad
  // chain draws a re-subscribe and the second, the same again, a reset, whose
  // next save is a keyframe: peers that did apply the revision heal.
  for (const [name, forge] of [
    ['skips a revision whose id does not match its content hash', async (chain) => [await misnamed(chain)]],
    ['skips a revision whose signature does not verify', async (chain) =>
      [{ ...await chain.revision(null, { 'finding-A': { color: 'red' } }), signature: unchained.signature }]],
    ['chain whose first revision is bad triggers resync and discards the rest of the chain', async (chain) => {
      const bad = await misnamed(chain)
      return [bad, await chain.revision(bad.id, { 'finding-A': { color: 'green' } })]
    }],
  ]) {
    it(name, async () => {
      loadReports(ONE_FINDING)
      const wsId = await addWorkspace(['test.md'])
      const revisions = await forge(await chainOf(wsId))
      const relay = await startFakeRelay(serveChain(() => revisions))
      await connect(relay.url, wsId)
      await waitFor(() => relay.received('workspace-save').length > 0, 'reset after the second bad chain')
      assert.equal(relay.received('workspace-subscribe').length, 2)
      assert.equal(info(wsId).baseRevision, null)
      assert.equal(colorOf('finding-A'), undefined, 'forged revision did not reach state.triage')
      assert.ok(info(wsId).savesSinceKeyframe >= 100, 'savesSinceKeyframe bumped so the next save is a keyframe')
    })
  }

  it('bad-rev → full reset emits a healing keyframe even with no local overlay', async () => {
    loadReports(ONE_FINDING)
    const wsId = await addWorkspace(['test.md'])
    const bad = await misnamed(await chainOf(wsId))
    const relay = await startFakeRelay({
      ...serveChain(() => [bad]),
      'workspace-save': ({ base }, reply) => reply({ type: 'workspace-save-ack', base, id: 'X'.repeat(43) }),
    })
    await connect(relay.url, wsId)
    await waitFor(() => relay.received('workspace-save').length > 0, 'healing keyframe emitted after full reset')
    assert.equal(relay.received('workspace-save').at(-1).keyframe, true, 'save was a keyframe (heals divergent peers)')
  })

  it('continuity break falls back to full state push when re-subscribe also breaks', async () => {
    patchEntry(state.triage, 'finding-A', { color: 'green' })
    const relay = await startFakeRelay(serveChain(() => [unchained]))
    const wsId = await openWorkspace(relay.url, ONE_FINDING)
    // The relay answers no save, so the reset's stays pending.
    await waitFor(() => info(wsId).pending != null, 'full state-push attempted after re-subscribe also broke')
    assert.equal(colorOf('finding-A'), 'green', 'user edit survived resync')
    assert.equal(info(wsId).baseRevision, null)
  })

  it('continuity break recovers via re-subscribe when the next chain fills the gap', async () => {
    loadReports(ONE_FINDING)
    const wsId = await addWorkspace(['test.md'])
    const missed = await (await chainOf(wsId)).revision(null, { 'finding-A': { color: 'red' } })
    const relay = await startFakeRelay(serveChain((n) => [n === 1 ? unchained : missed]))
    await connect(relay.url, wsId)
    await waitFor(() => colorOf('finding-A') === 'red', 'incremental recovery applied the valid chain')
    assert.equal(relay.received('workspace-subscribe').length, 2, 'client re-subscribed exactly once')
    assert.equal(info(wsId).baseRevision, missed.id, 'baseRevision set to valid id, not nuked')
  })

  // A relay's answers to a save: its ack; a `busy` or stale-base refusal; and
  // the pair a server that lost the chain sends, as pinned by the sync-server
  // test "save against a missing chain".
  const acknowledge = async (msg, reply) => reply({ type: 'workspace-save-ack', base: msg.base, id: await savedId(msg) })
  const refuse = (msg, reply, reason) => reply({ type: 'workspace-save-error', base: msg.base, reason })
  const refuseStale = (msg, reply, revisions = []) => {
    reply({ type: 'workspace-state', revisions })
    refuse(msg, reply, 'stale-base')
  }

  it('a `busy` save-error retries on a timer without further edits', async () => {
    const relay = await startFakeRelay({
      'workspace-save': (msg, reply) => relay.received('workspace-save').length === 1 ? refuse(msg, reply, 'busy') : acknowledge(msg, reply),
    })
    setBusyRetryDelay(30)
    const wsId = await openWorkspace(relay.url, ONE_FINDING)
    // No edit follows, no peer, no reconnect: only the timer can save again.
    patchEntry(state.triage, 'finding-A', { color: 'red' })
    await saveTriage()
    await waitFor(() => relay.received('workspace-save').length >= 2, 'timed retry re-sent the save')
    await settled(wsId, 'retry acked and folded in')
    assert.equal(info(wsId).error, null, 'busy never marks session.error')
  })

  it('recovers from a wiped server (stale-base + empty catch-up) with a full state push', async () => {
    // The relay has lost the chain by the second save, and takes the third as
    // a new root.
    const relay = await startFakeRelay({
      'workspace-save': (msg, reply) => relay.received('workspace-save').length === 2 ? refuseStale(msg, reply) : acknowledge(msg, reply),
    })
    const wsId = await openWorkspace(relay.url, ONE_FINDING)
    await saveEdit(wsId, 'finding-A', { color: 'red' })
    const preWipeBase = info(wsId).baseRevision
    await saveEdit(wsId, 'finding-A', { comment: 'survives the wipe' })
    assert.deepEqual(relay.received('workspace-save').map((msg) => msg.base), [null, preWipeBase, null], 'recovery save re-anchors at base=null')
    assert.equal(info(wsId).error, null, 'no terminal error during recovery')
    assert.notEqual(info(wsId).baseRevision, preWipeBase, 'rebased onto the new root')
    assert.notEqual(info(wsId).baseRevision, null)
    assert.equal(colorOf('finding-A'), 'red')
    assert.equal(state.triage.get('finding-A').comment, 'survives the wipe')
  })

  it('repeated empty-catch-up stale-base is terminal after one reset (no retry loop)', async () => {
    const relay = await startFakeRelay({ 'workspace-save': (msg, reply) => refuseStale(msg, reply) })
    const wsId = await openWorkspace(relay.url, ONE_FINDING)
    patchEntry(state.triage, 'finding-A', { color: 'red' })
    await saveTriage()
    await waitFor(() => triageSync.status === 'error', 'second rejection is terminal')
    assert.equal(info(wsId).error, 'server rejected save: stale-base')
    assert.equal(relay.received('workspace-save').length, 2, 'exactly one reset retry before giving up')
    await delay(200)
    assert.equal(relay.received('workspace-save').length, 2, 'no further saves after the terminal error')
  })

  it('a misdetected wipe (glitched empty catch-up) cannot reset a server that still holds the chain', async () => {
    // A relay as the real one: it takes a save on its head alone, and refuses
    // others with its chain; but the second save gets a wiped server's answer.
    const chain = []
    const relay = await startFakeRelay({ 'workspace-save': async (msg, reply) => {
      if (relay.received('workspace-save').length === 2) return refuseStale(msg, reply)
      if (msg.base !== (chain.at(-1)?.id ?? null)) return refuseStale(msg, reply, chain)
      chain.push({ ...msg, id: await savedId(msg) })
      return acknowledge(msg, reply)
    } })
    const wsId = await openWorkspace(relay.url, ONE_FINDING)
    await saveEdit(wsId, 'finding-A', { color: 'red' })
    const root = info(wsId).baseRevision
    await saveEdit(wsId, 'finding-A', { comment: 'survives the glitch' })
    const saves = () => relay.received('workspace-save').map((msg) => msg.base)
    assert.deepEqual(saves(), [null, root, null, root], 'push at base=null was rejected, then rebased onto the real head')
    assert.equal(chain[0].id, root, 'original root survived the misdetection')
    assert.equal(chain[1].base, root, 'chain stayed linear — no reset root, no fork')
    assert.equal(info(wsId).error, null, 'glitch round-trip ends with no terminal error')
    assert.equal(info(wsId).baseRevision, chain[1].id)
    assert.equal(colorOf('finding-A'), 'red')
    assert.equal(state.triage.get('finding-A').comment, 'survives the glitch')
    await delay(200)
    assert.equal(saves().length, 4, 'no residual retry traffic')
  })

  it('heartbeat closes the socket when the server stops responding to pings', async () => {
    const relay = await startFakeRelay()
    setHeartbeatTimings({ pingMs: 50, pongMs: 50 })
    await openWorkspace(relay.url, ONE_FINDING)
    await waitFor(() => triageSync.status !== 'online', 'heartbeat closed socket', 1_000)
  })

  // For a relay leaving the client short of `online`.
  async function openUnacknowledged(url) {
    loadReports(ONE_FINDING)
    triageSync.openSession(await addWorkspace(['test.md']))
    triageSync.setServerUrl(url)
    await waitFor(() => triageSync.status === 'connecting', 'reached connecting')
  }

  it('heartbeat fires during `connecting` (subscribe not yet acked) and closes a dead socket', async () => {
    const relay = await startFakeRelay({ 'workspace-subscribe': () => {} })
    setHeartbeatTimings({ pingMs: 50, pongMs: 50 })
    await openUnacknowledged(relay.url)
    await waitFor(() => triageSync.status !== 'connecting', 'heartbeat closed dead socket from connecting', 1_000)
  })

  it('an open socket with no subscribe-ack reads `connecting`, never `online`', async () => {
    // Without a challenge to sign the client can't subscribe: the socket is
    // open, and nothing of its peers' reaches it.
    const wss = await awaitListening(new WebSocketServer({ port: 0, host: '127.0.0.1' }))
    cleanups.push(() => closeWebSocketServer(wss))
    setHeartbeatTimings({ pingMs: 0 }) // or a missing pong closes it
    await openUnacknowledged(`ws://127.0.0.1:${wss.address().port}`)
    await delay(200)
    assert.equal(triageSync.status, 'connecting', 'open-but-unsubscribed socket is `connecting`')
  })

  // ─────────── keyframes ───────────

  it('emits a keyframe after `keyframeInterval` non-keyframe revisions', async () => {
    setKeyframeInterval(2)
    const wsId = await startSession()
    const counted = []
    for (const color of ['red', 'green', 'blue']) {
      await saveEdit(wsId, 'finding-A', { color })
      counted.push(info(wsId).savesSinceKeyframe)
    }
    assert.deepEqual(counted, [1, 2, 0], 'third save emitted as a keyframe (counter reset to 0)')
    assert.equal(colorOf('finding-A'), 'blue', 'final state visible after keyframe')
  })

  it('a fresh client subscribed with from=null catches up via the keyframe (no rev_A)', async () => {
    setKeyframeInterval(1)
    const wsId = await startSession({ 'test.md': ['finding-A', 'finding-B'] })
    await saveEdit(wsId, 'finding-A', { color: 'red' })
    await saveEdit(wsId, 'finding-B', { color: 'green' })
    assert.equal(info(wsId).savesSinceKeyframe, 0, 'the second save was a keyframe')
    // As on a new device: no triage, and no session to restore.
    triageSync.closeSession()
    state.triage.clear()
    await mutateAllSessions((all) => { delete all[wsId] })
    await connect(serverUrl, wsId)
    await waitFor(() => colorOf('finding-A') === 'red' && colorOf('finding-B') === 'green', 'reader caught up via keyframe')
  })

  it('savesSinceKeyframe is capped at keyframeInterval (audit L3 round-6)', async () => {
    setKeyframeInterval(3)
    const wsId = await startSession()
    await saveEdit(wsId, 'finding-A', { color: 'red' })
    for (const color of ['green', 'red', 'green', 'red', 'green', 'red']) await receiveRemoteChange(wsId, { 'finding-A': { color } })
    assert.equal(info(wsId).savesSinceKeyframe, 3)
  })

  // ─────────── several workspaces on one socket ───────────

  it('two open sessions sync independently over one socket', async () => {
    const [wsA, wsB] = await openWorkspaces(serverUrl, { 'A.md': ['finding-in-A'], 'B.md': ['finding-in-B'] })
    await saveEdit(wsA, 'finding-in-A', { color: 'red' })
    assert.equal(info(wsB).baseRevision, null, 'B remained at null base')
    const { baseRevision } = info(wsA)
    await saveEdit(wsB, 'finding-in-B', { color: 'green' })
    assert.equal(info(wsA).baseRevision, baseRevision, 'A base unchanged')
    assert.notEqual(info(wsA).workspaceTag, info(wsB).workspaceTag)
  })

  it('closeSession(id) only closes that one; the other keeps syncing', async () => {
    const [wsA, wsB] = await openWorkspaces(serverUrl, { 'A.md': ['fA'], 'B.md': ['fB'] })
    triageSync.closeSession(wsA)
    assert.equal(info(wsA), null, 'A is closed')
    assert.notEqual(info(wsB), null, 'B is still open')
    await saveEdit(wsB, 'fB', { color: 'amber' })
  })

  it('three workspaces sharing a finding-id all converge after a chain on one', async () => {
    const ids = await openWorkspaces(serverUrl, { 'A.md': ['shared'], 'B.md': ['shared'], 'C.md': ['shared'] })
    await pushRemoteChange(ids[0], { shared: { color: 'red' } })
    // The others each save it under their own tag, and stop there: what they
    // would send next is empty.
    await waitFor(() => colorOf('shared') === 'red', 'shared visible')
    for (const id of ids) await settled(id, `${id} settled`)
    assert.equal(new Set(ids.map((id) => info(id).baseRevision)).size, 3, 'each chain advanced on its own')
  })

  it('two sessions sharing a finding-id receive concurrent chains without a kick storm', async () => {
    // Each chain applied makes the other session save, which could ping-pong;
    // it ends once what is shown matches both sessions' bases.
    const ids = await openWorkspaces(serverUrl, { 'A.md': ['shared'], 'B.md': ['shared'] })
    await Promise.all([
      pushRemoteChange(ids[0], { shared: { color: 'red' } }),
      pushRemoteChange(ids[1], { shared: { color: 'blue' } }),
    ])
    for (const id of ids) await settled(id, `${id} settled`)
    assert.ok(['red', 'blue'].includes(colorOf('shared')), 'shared converged to one of the two values')
  })

  // ─────────── what is in a workspace's scope ───────────

  const THREE_TRIAGED = { 'finding-A': { color: 'red' }, 'finding-B': { color: 'blue' }, 'finding-C': { color: 'green' } }

  it('out-of-workspace ids land in baseState but not in state.* (per-workspace scope contract)', async () => {
    // R1 has finding-B too, but is not in the workspace. baseState keeps what
    // is out of scope, for the keyframes of later subscribers.
    const wsId = await startSession({ 'R0.md': ['finding-A'], 'R1.md': ['finding-A', 'finding-B'] }, ['R0.md'])
    await receiveRemoteChange(wsId, THREE_TRIAGED)
    assert.equal(colorOf('finding-A'), 'red', 'A applied (in scope via R0)')
    assert.equal(colorOf('finding-B'), undefined, 'B not applied (R1 not in workspace)')
    assert.equal(colorOf('finding-C'), undefined, 'C not applied (no report in workspace has it)')
    assert.deepEqual((await persistedSession(wsId)).baseState, THREE_TRIAGED, 'all stored')
  })

  for (const [name, report] of [
    ['attaching R1 to the workspace hydrates state.* with B from baseState (C stays OOS)', ['finding-A', 'finding-B']],
    ['attaching a different report containing only B (not C) hydrates B from baseState', ['finding-B']],
  ]) {
    it(name, async () => {
      const wsId = await startSession({ 'R0.md': ['finding-A'], 'R1.md': report }, ['R0.md'])
      await receiveRemoteChange(wsId, THREE_TRIAGED)
      assert.equal(colorOf('finding-B'), undefined, 'B not yet applied')
      await setReportWorkspace('R1.md', wsId)
      assert.equal(colorOf('finding-A'), 'red', 'A still set')
      assert.equal(colorOf('finding-B'), 'blue', 'B hydrated from baseState')
      assert.equal(colorOf('finding-C'), undefined, 'C still OOS (no report in W has it)')
      assert.deepEqual((await persistedSession(wsId)).baseState['finding-C'], { color: 'green' }, 'C remains in baseState after attach')
    })
  }

  // A workspace whose chain has B blue, where B was made green before the
  // report with it, R1.md, is attached.
  async function openWithDetachedConflict() {
    const wsId = await startSession({ 'R0.md': ['finding-A'], 'R1.md': ['finding-B'] }, ['R0.md'])
    await receiveRemoteChange(wsId, { 'finding-A': { color: 'red' }, 'finding-B': { color: 'blue' } })
    patchEntry(state.triage, 'finding-B', { color: 'green' })
    return wsId
  }

  it('hydration on attach with conflict resolver = "imported" overwrites local + propagates to chain', async () => {
    const wsId = await openWithDetachedConflict()
    const asked = answerConflicts('imported')
    await setReportWorkspace('R1.md', wsId)
    await waitFor(() => colorOf('finding-B') === 'blue', 'imported decision applied')
    assert.deepEqual(asked, [['attach', colorConflict('finding-B', 'green', 'blue')]])
  })

  // Anything but "imported" keeps the local value, and sends it to the chain.
  for (const [name, resolver] of [
    ['hydration on attach with conflict resolver = "local" keeps local + propagates local-wins to chain', () => ({ 'finding-B:color': 'local' })],
    ['hydration on attach with cancelled resolver (returns null) keeps local everywhere', () => null],
    ['hydration on attach without a registered resolver falls back to gap-only (local-wins)', undefined],
  ]) {
    it(name, async (t) => {
      const wsId = await openWithDetachedConflict()
      const asked = t.mock.fn(resolver)
      setHydrationConflictResolver(resolver && asked)
      const { baseRevision } = info(wsId)
      await setReportWorkspace('R1.md', wsId)
      // `settled` alone could pass before the save, sent once the triage is persisted.
      await waitFor(() => info(wsId).baseRevision !== baseRevision, 'follow-up save acked')
      await settled(wsId, 'follow-up save settled')
      if (resolver) assert.equal(asked.mock.callCount(), 1, 'asked once')
      assert.equal(colorOf('finding-B'), 'green', 'local kept')
      assert.equal((await readChain(wsId)).entries['finding-B'].color, 'green', 'chain converged to local-wins value')
    })
  }

  it('hydration conflict resolver: M-2 user edit during dialog wins over imported decision', async () => {
    const wsId = await openWithDetachedConflict()
    const dialog = Promise.withResolvers()
    let asked = null
    setHydrationConflictResolver((conflicts) => { asked = conflicts; return dialog.promise })
    const { baseRevision } = info(wsId)
    await setReportWorkspace('R1.md', wsId)
    await waitFor(() => asked != null, 'resolver invoked')
    patchEntry(state.triage, 'finding-B', { color: 'cyan' })
    dialog.resolve({ 'finding-B:color': 'imported' })
    await waitFor(() => info(wsId).baseRevision !== baseRevision, 'follow-up save acked')
    assert.deepEqual(asked, [colorConflict('finding-B', 'green', 'blue')])
    assert.equal(colorOf('finding-B'), 'cyan', 'mid-dialog edit preserved')
  })

  it('attaching a report containing a peer-triaged id does not wipe the chain on the next save', async () => {
    loadReports({ 'A.md': ['known'] })
    const wsId = await addWorkspace(['A.md'])
    // As left by a peer's triage of a finding in a report not here yet.
    await mutateAllSessions((all) => {
      all[wsId] = { serverUrl, baseRevision: 'a'.repeat(43), savesSinceKeyframe: 0, baseState: { 'unknown-X': { color: 'red', triage: 'fixed' } } }
    })
    // Setting the server restores it to the open session.
    triageSync.openSession(wsId)
    triageSync.setServerUrl(serverUrl)
    await waitFor(() => info(wsId).workspaceTag != null, 'workspaceTag derived')
    assert.equal(state.triage.get('unknown-X'), undefined, 'state.* untouched (X out of scope)')
    loadReports({ 'A.md': ['known'], 'B.md': ['unknown-X'] })
    await setReportWorkspace('B.md', wsId)
    assert.deepEqual(state.triage.get('unknown-X'), { color: 'red', triage: 'fixed' }, 'state.* hydrated for newly-in-scope id')
    patchEntry(state.triage, 'known', { color: 'green' })
    await saveTriage()
    assert.deepEqual(state.triage.get('unknown-X'), { color: 'red', triage: 'fixed' }, 'preserved after save')
  })

  const FROM_ELSEWHERE = { color: 'purple', comment: 'from elsewhere' }

  it('regular save does not delete triage for ids the client does not have a report for', async () => {
    const wsId = await startSession({ 'A.md': ['known'] })
    await receiveRemoteChange(wsId, { unknown: FROM_ELSEWHERE, known: { color: 'red' } })
    await saveEdit(wsId, 'known', { color: 'green' })
    const { revisions, entries } = await readChain(wsId)
    assert.deepEqual(revisions.map((r) => r.keyframe), [false, false], 'the remote save + our delta, no keyframe')
    assert.deepEqual(entries.unknown, FROM_ELSEWHERE, 'unknown-id triage survived the delta save')
    assert.equal(entries.known.color, 'green', 'known-id reflects local edit')
  })

  it('keyframe preserves triage for ids the client does not have a report for', async () => {
    setKeyframeInterval(2)
    const wsId = await startSession({ 'A.md': ['known'] })
    await receiveRemoteChange(wsId, { unknown: FROM_ELSEWHERE, known: { color: 'red' } })
    await saveEdit(wsId, 'known', { color: 'green' })
    await saveEdit(wsId, 'known', { color: 'blue' })
    // From the latest keyframe on, which is that second edit.
    const { revisions, entries } = await readChain(wsId)
    assert.deepEqual(revisions.map((r) => r.keyframe), [true])
    assert.deepEqual(entries.unknown, FROM_ELSEWHERE, 'unknown-id triage preserved through keyframe')
    assert.equal(entries.known.color, 'blue', 'known-id reflects latest local edit')
  })

  it('refreshes session.ids when a report is added to the workspace mid-session', async () => {
    const wsId = await startSession({ 'A.md': ['in-A'] })
    await saveEdit(wsId, 'in-A', { color: 'red' })
    loadReports({ 'A.md': ['in-A'], 'B.md': ['in-B'] })
    await setReportWorkspace('B.md', wsId)
    await saveEdit(wsId, 'in-B', { color: 'green' })
    assert.equal((await readChain(wsId)).entries['in-B'].color, 'green', 'newly-added report\'s edit reached the chain')
  })

  it('chain arriving for a closed session is dropped without touching state.*', async () => {
    loadReports({ 'A.md': ['finding-X'] })
    const wsId = await addWorkspace(['A.md'])
    const revision = await (await chainOf(wsId)).revision(null, { 'finding-X': { color: 'purple' } })
    const relay = await startFakeRelay()
    await connect(relay.url, wsId)
    const { workspaceTag } = info(wsId)
    triageSync.closeSession(wsId)
    relay.socket.send(JSON.stringify({ type: 'workspace-state', workspaceTag, revisions: [revision] }))
    await delay(100)
    assert.equal(colorOf('finding-X'), undefined, 'closed-session chain did not pollute state.*')
  })

  // ─────────── errors, and retrying after them ───────────

  const keyDerivationFailed = (wsId) => info(wsId).error?.startsWith('key derivation failed')

  // A session whose workspace has a key too short to derive its own from.
  async function openWithBadKey() {
    loadReports({ 'A.md': ['in-A'] })
    const wsId = await addWorkspace(['A.md'], 'AAAA')
    triageSync.openSession(wsId)
    triageSync.setServerUrl(serverUrl)
    await waitFor(() => keyDerivationFailed(wsId), 'initial key-derivation failure surfaced')
    assert.equal(info(wsId).workspaceTag, null)
    return wsId
  }

  it('non-recoverable crypto failure surfaces as `error` status with a per-session message', async () => {
    const seenStatuses = []
    cleanups.push(triageSync.onStatusChange((s) => seenStatuses.push(s)))
    const wsId = await openWithBadKey()
    assert.equal(triageSync.status, 'error')
    assert.ok(seenStatuses.includes('error'), 'status listener fired with `error`')
    triageSync.dismissError(wsId)
    assert.equal(info(wsId).error, null, 'dismissError clears the error field')
  })

  // The key stays bad, so that the failure coming back proves the retry: a
  // corrected one derives again by itself, on the private-key listener.
  for (const [name, retry] of [
    // A URL other than the current one, or it is a no-op.
    ['setServerUrl', () => triageSync.setServerUrl(`${serverUrl}?retry=1`)],
    ['dismissError', (wsId) => triageSync.dismissError(wsId)],
    ['setEnabled(true)', () => { triageSync.setEnabled(false); triageSync.setEnabled(true) }],
    ['setForcedOff(false)', () => { triageSync.setForcedOff(true); triageSync.setForcedOff(false) }],
  ]) {
    it(`${name} re-runs key derivation when keys never landed`, async () => {
      const wsId = await openWithBadKey()
      retry(wsId)
      assert.equal(info(wsId).error, null, 'error cleared')
      await waitFor(() => keyDerivationFailed(wsId), `${name} derived the keys again`)
    })
  }

  it('a session whose bad key was corrected reaches online after dismissError', async () => {
    const wsId = await openWithBadKey()
    await putWorkspace(wsId, randomKey(), ['A.md'])
    triageSync.dismissError(wsId)
    await waitFor(() => info(wsId)?.workspaceTag != null, 'workspaceTag set after dismissError re-runs key derivation')
    await waitFor(() => triageSync.status === 'online', 'session reaches online after retry')
    assert.equal(info(wsId).error, null)
  })

  it('triage state transitions (fixed/invalid/ignored) round-trip through the chain', async () => {
    const wsId = await startSession()
    for (const triage of ['fixed', 'invalid', 'ignored']) await saveEdit(wsId, 'finding-A', { triage })
    assert.equal((await readChain(wsId)).entries['finding-A'].triage, 'ignored', 'latest triage value reached the chain')
  })

  it('outbound chain entries never carry the legacy `deleted: true` shape', async () => {
    const wsId = await startSession()
    await saveEdit(wsId, 'finding-A', { triage: 'deleted' })
    const { revisions } = await readChain(wsId)
    assert.deepEqual(revisions.map((r) => r.changeset), [{ 'finding-A': { triage: 'deleted' } }])
  })

  it('ignoredReports round-trips through the sync chain (delivery + apply-side mutex)', async () => {
    const wsId = await startSession()
    await saveEdit(wsId, 'finding-A', { color: 'red' })
    await pushRemoteChange(wsId, { 'finding-A': { color: 'red', ignoredReports: ['somereport.md'] } })
    await waitFor(() => isReportIgnored(state.triage, 'finding-A', 'somereport.md'), 'ignoredReports from chain landed')
    // No client sends both, but an old chain can hold them: triage wins, and
    // clears the ignores that were there.
    await pushRemoteChange(wsId, { 'finding-A': { triage: 'fixed', ignoredReports: ['x.md'] } })
    await waitFor(() => state.triage.get('finding-A')?.triage === 'fixed', 'triage from chain applied')
    assert.equal(isReportIgnored(state.triage, 'finding-A', 'x.md'), false, 'ignoredReports skipped due to apply-side mutex')
    assert.equal(isReportIgnored(state.triage, 'finding-A', 'somereport.md'), false, 'pre-existing ignoredReports cleared (mutex preserves triage)')
  })

  // ─────────── the workspace changed under an open session, here or in another tab ───────────

  for (const [name, remove] of [
    ['deleteWorkspace tears down the live session and drops persisted base', deleteWorkspace],
    ['cross-tab workspace deletion (storage event) tears down the local session',
      (wsId) => siblingWrites((list) => list.filter((w) => w.id !== wsId))],
  ]) {
    it(name, async () => {
      const wsId = await startSession()
      await saveEdit(wsId, 'finding-A', { color: 'red' })
      assert.ok(await persistedSession(wsId), 'persisted session entry exists pre-delete')
      await remove(wsId)
      assert.equal(info(wsId), null, 'session removed in-memory')
      assert.equal(await persistedSession(wsId), undefined, 'persisted session entry dropped')
    })
  }

  for (const [name, rotate] of [
    ['rotating a workspace privateKey tears down + reopens the live session under the new identity', (wsId) => putWorkspace(wsId, randomKey(), ['test.md'])],
    ['cross-tab workspace privateKey rotation (storage event) re-opens the session',
      (wsId) => siblingWrites((list) => list.map((w) => w.id === wsId ? { ...w, privateKey: randomKey() } : w))],
  ]) {
    it(name, async () => {
      const wsId = await startSession()
      await saveEdit(wsId, 'finding-A', { color: 'red' })
      const old = info(wsId)
      assert.equal((await persistedSession(wsId)).baseRevision, old.baseRevision, 'persisted base existed under old key')
      await rotate(wsId)
      await waitFor(() => info(wsId)?.workspaceTag != null && info(wsId).workspaceTag !== old.workspaceTag, 'session re-opened with fresh workspaceTag derived from new key')
      await waitFor(() => triageSync.status === 'online', 'session reaches online under new identity')
      // Restoring the old base, which the new tag's chain lacks, would leave
      // this save rejected.
      await settled(wsId, 'first save under new identity acked')
      assert.notEqual(info(wsId).baseRevision, old.baseRevision, 'baseRevision advanced under new identity (no race-restore from old)')
      assert.equal((await persistedSession(wsId)).baseRevision, info(wsId).baseRevision, 'persisted base replaced for new identity')
    })
  }

  it('privateKey rotation disarms old session keys synchronously (audit L2 round-6)', async () => {
    const wsId = await startSession()
    const oldTag = info(wsId).workspaceTag
    await putWorkspace(wsId, randomKey(), ['test.md'])
    // Still waiting for the old persisted base to be dropped: without keys,
    // no edit made now is saved under the old tag.
    const { workspaceTag, keyReady } = info(wsId)
    assert.deepEqual({ workspaceTag, keyReady }, { workspaceTag: null, keyReady: false }, 'old keys cleared, the session entry kept')
    await waitFor(() => info(wsId)?.workspaceTag != null, 'new tag derived')
    assert.notEqual(info(wsId).workspaceTag, oldTag)
    assert.equal(info(wsId).workspaceTag, (await chainOf(wsId)).tag, 'workspaceTag matches the NEW key')
  })

  for (const [name, attach] of [
    ['cross-tab report membership change (storage event) refreshes session.ids',
      (wsId) => siblingWrites((list) => list.map((w) => w.id === wsId ? { ...w, reports: ['A.md', 'B.md'] } : w))],
    ['upsertWorkspace with a different reports list fires the membership listener', (wsId) => putWorkspace(wsId, workspaceById(wsId).privateKey, ['A.md', 'B.md'])],
  ]) {
    it(name, async () => {
      const wsId = await startSession({ 'A.md': ['in-A'], 'B.md': ['in-B'] }, ['A.md'])
      assert.equal(info(wsId).tracked, 1, 'A.md only')
      await attach(wsId)
      await waitFor(() => info(wsId).tracked === 2, 'session.ids picked up the attached report')
    })
  }

  it('upsertWorkspace with reports reordered (set-equal) does NOT fire membership listener', async () => {
    const wsId = await addWorkspace(['A.md', 'B.md'])
    const fired = []
    cleanups.push(onReportMembershipChanged((id) => fired.push(id)))
    await putWorkspace(wsId, workspaceById(wsId).privateKey, ['B.md', 'A.md'])
    await delay(25)
    assert.deepEqual(fired, [], 'no membership listener fire on pure reorder')
  })

  it('cross-tab workspace creation fires onWorkspaceCreated', async () => {
    const wsId = `ws-${crypto.randomUUID()}`
    cleanups.push(() => deleteWorkspace(wsId))
    const fired = []
    cleanups.push(onWorkspaceCreated((id) => fired.push(id)))
    await siblingWrites((list) => [...list, { id: wsId, name: wsId, privateKey: randomKey(), reports: [], createdAt: Date.now() }])
    assert.deepEqual(fired, [wsId], 'create listener fired with new workspace id')
  })

  // What must leave an open session as it is, sending nothing.
  for (const [name, act] of [
    ['opening an already-open session is idempotent (no re-subscribe on workspace title click)',
      (wsId) => { triageSync.openSession(wsId); triageSync.refreshSession(wsId) }],
    ['refreshSession is a no-op when state.reports did not change (no spurious save)', (wsId) => { for (let i = 0; i < 3; i++) triageSync.refreshSession(wsId) }],
    ['re-dropping an already-attached report does NOT trigger a spurious save', (wsId) => addReportToWorkspace('test.md', wsId)],
    // Peers may still have the report, so the chain keeps its triage.
    ['detaching a report via setReportWorkspace(name, null) does NOT remove existing chain data', () => setReportWorkspace('test.md', null)],
    ['upsertWorkspace with the same privateKey does NOT tear down the session', (wsId) => putWorkspace(wsId, workspaceById(wsId).privateKey, ['test.md'])],
  ]) {
    it(name, async () => {
      const wsId = await startSession()
      await saveEdit(wsId, 'finding-A', { color: 'red' })
      const { workspaceTag, baseRevision } = info(wsId)
      await act(wsId)
      await delay(100)
      assert.equal(info(wsId).baseRevision, baseRevision, 'baseRevision unchanged')
      assert.equal(info(wsId).workspaceTag, workspaceTag, 'workspaceTag unchanged')
      assert.equal((await persistedSession(wsId)).baseRevision, baseRevision, 'persisted base unchanged')
    })
  }

  // ─────────── the connection ───────────

  it('setServerUrl mid-save reaches a healthy state on the new server', async () => {
    const server2 = await bootServer()
    cleanups.push(() => server2.teardown())
    const wsId = await startSession()
    await saveEdit(wsId, 'finding-A', { color: 'red' })
    // Not awaited before the switch: the save encrypts as the URL changes, and
    // is then dropped, or refused by the new server as stale.
    patchEntry(state.triage, 'finding-A', { color: 'green' })
    const saving = saveTriage()
    triageSync.setServerUrl(server2.serverUrl)
    await saving
    await waitFor(() => triageSync.status === 'online', 'reconnected to server2')
    await saveEdit(wsId, 'finding-A', { color: 'blue' })
    assert.equal(colorOf('finding-A'), 'blue')
  })

  it('reloadTriageFromStorage during an active session does not trigger an outbound save', async () => {
    // The tab that wrote the storage already sends its edit to the chain.
    const wsId = await startSession()
    await saveEdit(wsId, 'finding-A', { color: 'green' })
    const { baseRevision } = info(wsId)
    patchEntry(state.triage, 'finding-A', { color: 'cyan' })
    await reloadTriageFromStorage()
    assert.equal(colorOf('finding-A'), 'green', 'reload picked up persisted value')
    await delay(100)
    assert.equal(info(wsId).baseRevision, baseRevision, 'reload did not trigger an outbound save')
  })

  it('setEnabled(false) keeps the socket closed across the reconnect window', async () => {
    await startSession()
    assert.equal(triageSync.connected, true)
    triageSync.setEnabled(false)
    assert.equal(triageSync.status, 'off')
    assert.equal(triageSync.connected, false, 'socket closed by setEnabled(false)')
    await delay(1500) // past the first reconnect delay, 1s
    assert.equal(triageSync.connected, false, 'no zombie reconnect after disable')
    assert.equal(triageSync.status, 'off', 'status stays off')
    triageSync.setEnabled(true)
    await waitFor(() => triageSync.status === 'online', 'reconnected after re-enable')
  })

  it('setEnabled(false) clears `encrypting` so re-enable doesn\'t needlessly raise pendingSave', async () => {
    // No save can be caught mid-encryption from here, so this only pins that
    // the toggle doesn't leave the flag set.
    const wsId = await startSession()
    await saveEdit(wsId, 'finding-A', { color: 'red' })
    triageSync.setEnabled(false)
    assert.equal(info(wsId).encrypting, false, 'setEnabled(false) leaves encrypting=false')
    triageSync.setEnabled(true)
    await waitFor(() => triageSync.status === 'online', 'reconnected after toggle')
    assert.equal(info(wsId).encrypting, false, 'setEnabled(true) leaves encrypting=false')
    await saveEdit(wsId, 'finding-A', { color: 'green' })
  })

  it('setForcedOff(true) takes the session offline; setForcedOff(false) reconnects', async () => {
    await startSession()
    triageSync.setForcedOff(true)
    assert.equal(triageSync.connected, false, 'forcedOff closed socket')
    assert.equal(triageSync.status, 'off')
    triageSync.setForcedOff(false)
    await waitFor(() => triageSync.status === 'online', 'reconnected after setForcedOff(false)')
  })

  // ─────────── the persisted sessions ───────────

  it('persistSession reflects the post-rebase baseRevision (audit M2 round-6)', async () => {
    const wsId = await startSession()
    await saveEdit(wsId, 'finding-A', { color: 'red' })
    await receiveRemoteChange(wsId, { 'finding-A': { color: 'amber' } })
    assert.equal((await persistedSession(wsId)).baseRevision, info(wsId).baseRevision, 'persisted-sessions baseRevision tracks live session')
  })

  it('setServerUrl prunes persisted sessions whose serverUrl no longer matches', async () => {
    const [live, stale] = [await addWorkspace([]), await addWorkspace([])]
    await mutateAllSessions((all) => {
      all[live] = { serverUrl, baseRevision: 'a'.repeat(43), savesSinceKeyframe: 0, baseState: {} }
      all[stale] = { serverUrl: 'ws://stale.example/api/sync', baseRevision: 'b'.repeat(43), savesSinceKeyframe: 0, baseState: {} }
    })
    triageSync.setServerUrl(serverUrl)
    assert.notEqual(await persistedSession(live), undefined, 'matching-URL entry survives')
    assert.equal(await persistedSession(stale), undefined, 'stale-URL entry pruned')
  })

  async function clearSessionsBlob() {
    localStorage.removeItem(SESSIONS_KEY)
    await hydrateSecureStorage()
  }
  // The blob as another tab or build left it. Cleared after the test: beside a
  // future one, the next test could persist nothing.
  async function putSessionsBlob(blob) {
    cleanups.push(clearSessionsBlob)
    localStorage.setItem(SESSIONS_KEY, JSON.stringify(blob))
    await hydrateSecureStorage()
  }
  const FUTURE_BLOB = { version: 99, sessions: { 'ws-future': { serverUrl: 'wss://later.example', baseRevision: 'rev-from-v99' } }, futureField: { whatever: 1 } }
  const PROBE = { serverUrl: 'wss://probe', baseRevision: null, baseState: {} }
  const writeProbe = () => mutateAllSessions((all) => { all.probe = PROBE })

  // The values `onPersistenceDegraded` gives, from its first, the current one.
  async function degradedValues() {
    const values = []
    cleanups.push(triageSync.onPersistenceDegraded((degraded) => values.push(degraded)))
    await Promise.resolve()
    return values
  }

  // Storage too full for the blob, until the returned function is called.
  function fillStorage(t) {
    const setItem = localStorage.setItem
    const { mock } = t.mock.method(localStorage, 'setItem', (key, value) => {
      if (key === SESSIONS_KEY) throw Object.assign(new Error('quota exceeded (simulated)'), { name: 'QuotaExceededError' })
      setItem(key, value)
    })
    return () => mock.restore()
  }

  it('mutateAllSessions skips writes when localStorage holds an unrecognized future version', async () => {
    await clearSessionsBlob()
    await writeProbe()
    assert.equal(triageSync.persistenceDegraded, false, 'pre-condition: latch clean')
    const values = await degradedValues()
    assert.deepEqual(values, [false], 'subscribe fires once with current state (false)')
    await putSessionsBlob(FUTURE_BLOB)
    await writeProbe()
    assert.equal(localStorage.getItem(SESSIONS_KEY), JSON.stringify(FUTURE_BLOB), 'unrecognized future blob preserved')
    assert.equal(triageSync.persistenceDegraded, true, 'persistenceDegraded latch on')
    assert.deepEqual(values, [false, true], 'listener received initial state + transition')
  })

  it('mutateAllSessions recovers from a matching-version blob with corrupt sessions field', async () => {
    await putSessionsBlob({ version: 1, sessions: [] })
    await writeProbe()
    assert.deepEqual(JSON.parse(localStorage.getItem(SESSIONS_KEY)), { version: 1, sessions: { probe: PROBE } })
  })

  it('onPersistenceDegraded late subscribers fire once with current state (both directions)', async () => {
    await putSessionsBlob(FUTURE_BLOB)
    await writeProbe()
    assert.equal(triageSync.persistenceDegraded, true, 'latch flipped pre-subscribe')
    const values = await degradedValues()
    assert.deepEqual(values, [true], 'late subscriber received initial state = true')
    await writeProbe()
    await Promise.resolve()
    assert.deepEqual(values, [true], 'no-op transition does not fire the listener')
    // The first value comes on a microtask, which unsubscribing forestalls.
    let fired = 0
    triageSync.onPersistenceDegraded(() => { fired++ })()
    await Promise.resolve()
    assert.equal(fired, 0, 'subscribe+unsubscribe in same tick suppresses dispatch')
  })

  it('persistenceDegraded latch clears on a subsequent successful mutateAllSessions', async () => {
    await putSessionsBlob(FUTURE_BLOB)
    await writeProbe()
    const values = await degradedValues()
    assert.deepEqual(values, [true], 'late subscriber sees current degraded state')
    await clearSessionsBlob()
    await writeProbe()
    assert.equal(triageSync.persistenceDegraded, false, 'latch cleared after successful write')
    assert.deepEqual(values, [true, false], 'listener fired on the off transition')
  })

  it('latch stays ON when writeAllSessionsRaw fails (quota path) — clear is gated on successful write', async (t) => {
    await putSessionsBlob(FUTURE_BLOB)
    await writeProbe()
    assert.equal(triageSync.persistenceDegraded, true, 'pre-condition: latch on')
    await clearSessionsBlob()
    const makeRoom = fillStorage(t)
    await writeProbe()
    assert.equal(triageSync.persistenceDegraded, true, 'latch stays on when write fails')
    makeRoom()
    await writeProbe()
    assert.equal(triageSync.persistenceDegraded, false, 'latch clears on subsequent successful write')
  })

  it('a write failure RAISES the latch from a clean state (disk full now surfaces, not just stays)', async (t) => {
    await putSessionsBlob({ version: 1, sessions: {} })
    await writeProbe()
    assert.equal(triageSync.persistenceDegraded, false, 'pre-condition: latch off on a clean recognised blob')
    const makeRoom = fillStorage(t)
    await writeProbe()
    assert.equal(triageSync.persistenceDegraded, true, 'failed write raises the latch from clean')
    makeRoom()
    await writeProbe()
    assert.equal(triageSync.persistenceDegraded, false, 'latch clears once writes succeed again')
  })

  it('persistenceDegraded latch syncs across tabs via the `storage` event', async () => {
    await putSessionsBlob(FUTURE_BLOB)
    await writeProbe()
    assert.equal(triageSync.persistenceDegraded, true)
    await putSessionsBlob({ version: 1, sessions: {} })
    assert.equal(triageSync.persistenceDegraded, false, 'cross-tab clear realigns the latch')
  })

  // ─────────── reports attached to workspaces, or loaded later ───────────

  it('same report dropped into TWO workspaces propagates triage to BOTH chains', async () => {
    loadReports({ 'shared.md': ['finding-A'] })
    patchEntry(state.triage, 'finding-A', { color: 'red' })
    const ids = [await addWorkspace([]), await addWorkspace([])]
    triageSync.setServerUrl(serverUrl)
    for (const id of ids) {
      assert.equal(info(id), null, 'no session before drop')
      await addReportToWorkspace('shared.md', id)
    }
    for (const id of ids) await settled(id, 'session opened + save acked after drop')
    assert.notEqual(info(ids[0]).workspaceTag, info(ids[1]).workspaceTag, 'distinct workspace tags')
  })

  it('drop while sync is offline + enable later: propagates eventually', async () => {
    loadReports({ 'offline.md': ['finding-A'] })
    patchEntry(state.triage, 'finding-A', { color: 'red' })
    const wsId = await addWorkspace([])
    await addReportToWorkspace('offline.md', wsId)
    await delay(50)
    assert.equal(info(wsId).baseRevision, null, 'session deferred while offline (no server URL)')
    triageSync.setServerUrl(serverUrl)
    await settled(wsId, 'deferred save flushed after enable')
  })

  it('refreshSession propagates triage for a report loaded AFTER the session opened', async () => {
    // As in a single file's view of a workspace of two.
    loadReports({ 'A.md': ['finding-A'] })
    patchEntry(state.triage, 'finding-A', { color: 'red' })
    const wsId = await addWorkspace(['A.md', 'B.md'])
    await connect(serverUrl, wsId)
    await settled(wsId, 'first ack with A only')
    const { baseRevision } = info(wsId)
    patchEntry(state.triage, 'finding-B', { color: 'green' })
    loadReports({ 'B.md': ['finding-B'] })
    triageSync.refreshSession(wsId)
    await waitFor(() => info(wsId).baseRevision !== baseRevision, 'revision advanced after refreshSession picked up the loaded report')
  })

  it('refreshSession on a workspace with no live session is a safe no-op', () => {
    triageSync.refreshSession('nonexistent-workspace')
  })
})
