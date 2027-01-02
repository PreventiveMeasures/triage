import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { access } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { openSqliteManagedDb } from '../server-managed/db.ts'
import { mergeLinkGroups } from '../server-managed/link-reports.ts'
import { openManagedStorage } from '../server-managed/storage.ts'
import { loadTeamReportsResponse } from '../server-managed/team-reports.ts'
import { checkLinkReports } from './_managed-link-reports.js'
import { harness, memoryStore, setup } from './_managed-mutation-safety.js'
import { sidOf } from './_managed-reviewers.js'
import { openDb } from './_managed-server.js'
import { insertReport, storageTestKey, storageTestKeyText } from './_managed-storage-db.js'
import { tempDir } from './_temp-dir.js'

test('merge overlapping rows before filtering, including bridges absent from the response', () => {
  const groups = [['a', 'hidden'], ['b', 'other'], ['hidden', 'other'], ['c'], ['missing', 'absent'], ['a', 'a']]
  assert.deepEqual(mergeLinkGroups(groups, new Set(['a', 'b', 'c'])), [['a', 'b']])
  assert.deepEqual(mergeLinkGroups(groups, new Set(['a'])), [])
})

test('SQLite stores authenticated ciphertext in its own table, retains toggles, and rejects swapped payloads', async t => {
  const file = join(await tempDir(t), 'db.sqlite')
  const db = openSqliteManagedDb(file, { storageEncryptionKey: storageTestKey })
  t.after(() => db.close())
  const raw = new DatabaseSync(file)
  t.after(() => raw.close())
  const id = await checkLinkReports(db, () => raw.prepare('SELECT * FROM managed_link_report').all())
  raw.prepare('UPDATE managed_link_report SET id = ? WHERE id = ?').run('different-row', id)
  await assert.rejects(db.getEnabledLinkGroups(await db.getLinkRevision()), /authenticat/u)
})

async function fixture(t, storageEncryptionKey = storageTestKey) {
  const db = openDb(t, { storageEncryptionKey })
  const session = await setup(db), store = memoryStore()
  const request = harness(db, store)
  await db.createTeam('team', 'Team', Date.now())
  await db.setTeamRepo('team', 1, '')
  await db.setTeamMember('team', session.userId, { dependencies: false, security: true })
  const seed = async (id, findings) => {
    const bytes = Buffer.from(JSON.stringify({ findings }))
    await store.put(id, bytes)
    await insertReport(db, id, bytes, { filename: `${id}.json`, uploadedBy: session.userId, repoId: 1, visible: true })
  }
  const send = async (path, options = {}) => {
    const res = await request(path, { session, ...options })
    return { status: res.status, body: res.body ? JSON.parse(res.body) : null }
  }
  const upload = content => send('/api/admin/deduplication', { body: Buffer.from(JSON.stringify(content)), headers: { 'x-report-filename': 'example.link.json' } })
  const get = path => send(path, { method: 'GET' })
  const become = role => db.setUserRole(session.userId, role)
  const disable = id => db.setLinkReportEnabled(sidOf(session), id, false)
  return { db, session, store, seed, send, upload, get, become, disable }
}

test('global links apply across reports, survive hidden bridges, stay out of catalogs, and refresh cached responses', async t => {
  const h = await fixture(t)
  await h.seed('first', [{ id: 'a', file: 'src/a.js' }, { id: 'hidden', file: 'node_modules/private/a.js' }])
  await h.seed('second', [{ id: 'b', file: 'src/b.js' }])
  const first = await h.upload([['a', 'hidden']])
  assert.equal(first.status, 201)
  const second = await h.upload([['hidden', 'b'], ['absent', 'missing']])
  assert.equal(second.status, 201)
  const before = (await h.db.listTeamsForUser(h.session.userId))[0].cacheKey
  assert.equal((await h.db.listReports()).length, 2)
  await h.become('view')
  const read = () => h.get('/api/teams/team/reports')
  let result = await read()
  assert.equal(result.status, 200)
  assert.deepEqual(result.body.reports.map(r => r.id), ['first', 'second'])
  assert.deepEqual(result.body.links.map(g => g.toSorted()), [['a', 'b']])
  assert.equal(JSON.stringify(result.body).includes('hidden'), false)
  assert.equal(JSON.stringify(result.body).includes('example.link.json'), false)
  assert.deepEqual((await read()).body, result.body, 'warm cache has the same projected links')
  await h.become('admin')
  assert.equal((await h.send(`/api/admin/deduplication/${second.body.id}`, { method: 'PATCH', body: { enabled: false } })).status, 200)
  assert.notEqual((await h.db.listTeamsForUser(h.session.userId))[0].cacheKey, before)
  await h.become('view')
  result = await read()
  assert.equal(result.body.links, undefined)
  assert.equal((await h.get('/api/admin/deduplication')).status, 403)
  assert.equal((await h.upload([['a', 'b']])).status, 403)
})

test('global security propagation crosses absent IDs and rechecks link toggles during blob reads', async t => {
  const h = await fixture(t)
  await h.seed('first', [{ id: 'a', file: 'src/a.js' }, { id: 'security', file: 'src/s.js', security: true }])
  const upload = await h.upload([['a', 'absent'], ['absent', 'security']])
  await h.db.setTeamMember('team', h.session.userId, { dependencies: true, security: false })
  await h.become('view')
  const res = await h.get('/api/teams/team/reports')
  assert.equal(res.status, 200)
  assert.deepEqual(res.body.reports[0].data.findings, [])
  await h.become('admin')
  const original = h.store.get
  h.store.get = async id => {
    await h.disable(upload.body.id)
    return original(id)
  }
  assert.notEqual((await h.get('/api/teams/team/reports')).status, 200)
})

test('global links preserve hidden-report isolation and bridge published findings through hidden IDs', async t => {
  const h = await fixture(t)
  await h.seed('published', [{ id: 'a' }, { id: 'b' }])
  await h.seed('hidden-report', [{ id: 'bridge' }, { id: 'hidden-peer' }])
  await h.db.setReportVisible('hidden-report', false)
  const { body: report } = await h.upload([['a', 'bridge'], ['bridge', 'b', 'hidden-peer']])
  const aggregate = await h.get('/api/teams/team/reports')
  assert.deepEqual(aggregate.body.reports.map(r => r.id), ['published'])
  assert.deepEqual(aggregate.body.links, [['a', 'b']])
  const preview = await h.get('/api/teams/team/reports?reportId=hidden-report')
  assert.deepEqual(preview.body.reports.map(r => r.id), ['hidden-report'])
  assert.deepEqual(preview.body.links, [['bridge', 'hidden-peer']])
  await h.disable(report.id)
  assert.equal((await h.get('/api/teams/team/reports')).body.links, undefined)
  assert.equal((await h.get('/api/teams/team/reports?reportId=hidden-report')).body.links, undefined)
  await h.become('view')
  assert.equal((await h.get('/api/teams/team/reports?reportId=hidden-report')).status, 404)
})

test('uploads require encryption, validate rows, enforce CSRF, and route regular link uploads away from blobs', async t => {
  const plain = await fixture(t, null)
  assert.equal((await plain.upload([['a', 'b']])).status, 503)
  assert.deepEqual(await plain.db.listLinkReports(), [])
  const h = await fixture(t)
  for (const data of [{ findings: [] }, [[1, 2]], [['a', '42']], [['a', '']]]) assert.equal((await h.upload(data)).status, 400)
  assert.equal((await h.send('/api/admin/deduplication', { body: Buffer.from('[["a","b"]]'), headers: { 'x-csrf-token': 'bad' } })).status, 403)
  const result = await h.send('/api/admin/reports', { body: Buffer.from('[["a","b"]]'), headers: { 'x-report-filename': 'file.link.json' } })
  assert.equal(result.status, 201)
  assert.equal(result.body.kind, 'links')
  assert.deepEqual(await h.db.listReports(), [])
  assert.equal(h.store.blobs.size, 0)
  assert.equal((await h.send(`/api/admin/deduplication/${result.body.id}`, { method: 'PATCH', body: { enabled: 'false' } })).status, 400)
})

test('legacy link reports migrate to encrypted SQL with publication state and attribution retained', async t => {
  const h = await fixture(t)
  const content = '[[{"id":"a"},{"id":"b"}]]'
  await h.db.insertReport({ id: 'legacy', filename: 'old.link.json', analyzer: 'links', contentType: 'application/json', byteSize: content.length,
    sha256: createHash('sha256').update(content).digest('base64url'), uploadedBy: h.session.userId, uploadedByLogin: 'original', repoId: 1, visible: false }, 123)
  await assert.rejects(h.db.migrateLinkReport('legacy', '[["wrong","bytes"]]'), /content changed/u)
  assert.equal(await h.db.migrateLinkReport('legacy', content), true)
  assert.equal(await h.db.getReport('legacy'), null)
  assert.deepEqual(await h.db.listLinkReports(), [{ id: 'legacy', filename: 'old.link.json', enabled: false, groupCount: 1, findingCount: 2, uploadedByLogin: 'original', uploadedAt: 123 }])
  assert.equal(await h.db.migrateLinkReport('legacy', content), false)
})

test('manager batch and single previews include only relevant global links', async t => {
  const h = await fixture(t)
  await h.seed('first', [{ id: 'a' }, { id: 'b' }])
  await h.seed('second', [{ id: 'c' }])
  await h.upload([['a', 'hidden'], ['hidden', 'b', 'c']])
  const single = await h.send('/api/reports/first', { method: 'GET', headers: { accept: 'application/json' } })
  assert.deepEqual(single.body.links, [['a', 'b']])
  const batch = await h.send('/api/reports/query', { body: { ids: ['first', 'second'] } })
  assert.equal(batch.status, 200)
  assert.deepEqual(batch.body.links, [['a', 'b', 'c']])
})

test('admins can view original groups in disabled link reports without enabling them', async t => {
  const groups = [['a', 'hidden'], ['hidden', 'b']], h = await fixture(t)
  const { body: report } = await h.upload(groups)
  await h.disable(report.id)
  const path = `/api/admin/deduplication/${report.id}`
  const detail = await h.get(path)
  assert.equal(detail.status, 200)
  assert.deepEqual(detail.body.groups, groups)
  assert.equal(detail.body.enabled, false)
  assert.equal(Object.hasOwn(detail.body, 'payload'), false)
  assert.equal(await h.db.getLinkRevision(), '')
  assert.equal((await h.get('/api/admin/deduplication/00000000-0000-0000-0000-000000000000')).status, 404)
  await h.become('manage')
  assert.equal((await h.get(path)).status, 403)
})

test('public workspace snapshots project the global graph and invalidate when it changes', async t => {
  const h = await fixture(t)
  await h.seed('first', [{ id: 'a', file: 'src/a.js' }, { id: 'hidden', file: 'node_modules/private/b.js' }])
  await h.seed('second', [{ id: 'b', file: 'src/b.js' }])
  const imported = await h.upload([['a', 'hidden'], ['hidden', 'b']])
  const token = 'public-token-hash'
  await h.db.createWorkspaceShare(sidOf(h.session), Date.now(), 'team', token, { security: true, dependencies: false })
  const snapshot = await h.db.getWorkspaceShare(token)
  const body = JSON.parse(await loadTeamReportsResponse(h.db, h.store, snapshot))
  assert.deepEqual(body.links, [['a', 'b']])
  assert.equal(body.reports.length, 2)
  assert.equal(JSON.stringify(body).includes('hidden'), false)
  await h.disable(imported.body.id)
  const next = await h.db.getWorkspaceShare(token)
  assert.notEqual(next.linkRevision, snapshot.linkRevision)
  assert.notEqual(next.team.cacheKey, snapshot.team.cacheKey)
  assert.equal(JSON.parse(await loadTeamReportsResponse(h.db, h.store, next)).links, undefined)
})

test('startup migrates legacy blobs into encrypted SQL and deletes both report representations', async t => {
  const dir = await tempDir(t)
  const config = { dbPath: join(dir, 'db.sqlite') }
  const legacy = await openManagedStorage(config)
  const bytes = Buffer.from('[["a","b"]]'), id = '11111111-1111-4111-8111-111111111111'
  await legacy.reportStore.put(id, bytes)
  await insertReport(legacy.db, id, bytes, { filename: 'old.link.json', analyzer: 'links', visible: true })
  await legacy.db.close()
  await assert.rejects(openManagedStorage(config), /MANAGED_STORAGE_ENCRYPTION_KEY/u)
  const migrated = await openManagedStorage({ ...config, storageEncryptionKey: storageTestKeyText })
  try {
    assert.deepEqual(await migrated.db.listReports(), [])
    assert.deepEqual(await migrated.db.getEnabledLinkGroups(await migrated.db.getLinkRevision()), [['a', 'b']])
    await assert.rejects(access(join(dir, 'reports', id)))
    await assert.rejects(access(join(dir, 'reports', `${id}.br`)))
  } finally { await migrated.db.close() }
})
