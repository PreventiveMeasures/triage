import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { parseStorageKey } from '../server-common/storage-crypto.ts'
import { openSqliteManagedDb } from '../server-managed/db.ts'
import { createManagedRequestHandler } from '../server-managed/http.ts'
import { openVercelObjectStorage } from '../server-managed/object-storage-vercel.ts'
import { createSession } from '../server-managed/session.ts'
import { hashToken } from '../server-managed/crypto.ts'
import { createEncryptedObjectStorage } from '../server-managed/storage-encryption.ts'
import { createManagedStores } from '../server-managed/storage-stores.ts'
import { loadTeamReportsResponse, loadTeamSummary, teamSnapshot, teamSourcePaths, teamWorkspaceRows } from '../server-managed/team-reports.ts'
import { shareTeamWorkspaces } from '../server-managed/team-workspace-cache.ts'
import { TEAM_WORKSPACE_KEPT_MS, createTeamWorkspaceStorage } from '../server-managed/team-workspace-storage.ts'
import { sdkFixture } from './_managed-vercel.js'
import { readTeamResponse } from './_team-response.js'

const key = parseStorageKey(Buffer.alloc(32, 7).toString('base64'))
const config = { sessionCookieName: 'sid', cookieSecure: false, sessionTtlMs: 3_600_000 }
const PARTS = ['lite', 'reports', 'trees']
const STORED = '.managed/cache-encrypted-v1/team-workspaces/'

// A team of two reports in encrypted storage; each instance has a database
// connection, stores and memory of its own.
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'managed-team-workspaces-')), path = join(dir, 'managed.db')
  const blobs = sdkFixture(), open = []
  t.after(async () => { for (const db of open) await db.close(); await rm(dir, { recursive: true, force: true }) })
  const raw = await openVercelObjectStorage('token', blobs.sdk)
  async function instance(deployment = 'deployment') {
    const db = openSqliteManagedDb(path, { storageEncryptionKey: key })
    open.push(db)
    await db.enableStorageEncryption()
    const stores = createManagedStores(await createEncryptedObjectStorage(raw, db, key), false)
    const behind = [], storage = createTeamWorkspaceStorage(raw, db, key, deployment)
    let reads = 0
    const store = { ...stores.reportStore, get: id => { reads++; return stores.reportStore.get(id) } }
    shareTeamWorkspaces(db, storage, write => { behind.push(write) })
    return { db, store, stores, storage, behind, get reads() { return reads },
      snapshot: session => teamSnapshot(db, session, 'team'),
      parts: session => Promise.all(PARTS.map(async part => (await loadTeamReportsResponse(db, store, await teamSnapshot(db, session, 'team'), part)).toString())),
      settled: () => Promise.all(behind) }
  }
  const first = await instance(), { db } = first
  const member = async (githubUserId, access) => {
    const created = await createSession(config, db, { githubUserId, login: `user${githubUserId}`, name: null, avatarUrl: null }, Date.now())
    await db.setUserRole(created.userId, 'view')
    await db.setTeamMember('team', created.userId, access)
    return { cookie: created.setCookie.split(';')[0], id: hashToken(created.setCookie.split(';')[0].slice(4)) }
  }
  const owner = await createSession(config, db, { githubUserId: 1, login: 'owner', name: null, avatarUrl: null }, Date.now())
  await db.selectRepo({ repoId: 1, fullName: 'own/repo', private: true, installationId: null, defaultBranch: 'main', htmlUrl: '', addedBy: owner.userId }, Date.now())
  await db.createTeam('team', 'Team', Date.now())
  await db.setTeamRepo('team', 1, '')
  async function addReport(data) {
    const bytes = Buffer.from(typeof data === 'string' ? data : JSON.stringify(data)), id = randomUUID()
    await db.insertReport({ id, filename: `${id}.json`, contentType: 'application/json', byteSize: bytes.length, sha256: createHash('sha256').update(bytes).digest('base64url'),
      uploadedBy: owner.userId, repoId: 1, repoDirectory: '', visible: true, dataKey: await first.stores.reportStore.put(id, bytes) }, Date.now())
    return id
  }
  const finding = name => ({ id: name, file: `src/${name}.js`, title: `Private ${name}`, description: `Private detail of ${name}`, evidence: [{ file: `src/${name}-evidence.js` }] })
  const ids = [
    await addReport({ type: 'security', findings: [finding('own'), { ...finding('dependency'), file: 'node_modules/dep/index.js' }], tree: { 'src/own.js': { hash: 'h' } } }),
    await addReport({ findings: [finding('other')] }),
  ]
  const stored = () => [...blobs.objects.keys()].filter(name => name.startsWith(STORED))
  return { ...blobs, raw, instance, first, ids, addReport, stored,
    whole: await member(2, { security: true, dependencies: true }), restricted: await member(3, { security: true, dependencies: false }) }
}

test('an instance answers a team\'s every part from what another stored, reading none of its reports', async t => {
  const h = await fixture(t), { first, whole } = h
  const bodies = await first.parts(whole.id)
  const told = async ({ db, store, snapshot }) => [await loadTeamSummary(db, store, await snapshot(whole.id)), await teamWorkspaceRows(db, store, await snapshot(whole.id)),
    await teamSourcePaths(db, store, whole.id, 'team', h.ids[0])]
  assert.equal(first.reads, 2)
  assert.equal(first.behind.length, 1, 'one build, stored once')
  await first.settled()
  assert.deepEqual(h.stored().map(name => name.split('/').at(-1)).toSorted(), ['lite.json.br', 'opening.json.br', 'reports.json.br', 'trees.json.br'])
  const second = await h.instance()
  // What it is told first, before it holds any part in memory.
  assert.deepEqual(await told(second), await told(first))
  assert.deepEqual(await second.parts(whole.id), bodies)
  assert.deepEqual([second.reads, second.behind.length], [0, 0])
  const gets = h.calls.filter(call => call.op === 'get').length
  assert.deepEqual(await second.parts(whole.id), bodies)
  await told(second)
  assert.equal(h.calls.filter(call => call.op === 'get').length, gets, 'and holds them in memory from then on')
})

test('requests asking together for a stored part share one read of it', async t => {
  const h = await fixture(t)
  await h.first.parts(h.whole.id)
  await h.first.settled()
  const second = await h.instance()
  const before = h.calls.length
  await Promise.all([second.parts(h.whole.id), second.parts(h.whole.id)])
  assert.deepEqual(h.calls.slice(before).map(call => [call.op, call.path.split('/').at(-1)]).toSorted(), [['get', 'lite.json.br'], ['get', 'reports.json.br'], ['get', 'trees.json.br']])
})

test('stored copies are encrypted, and one of a reader\'s access is never another\'s', async t => {
  const h = await fixture(t), { objects, whole, restricted } = h
  await h.first.parts(whole.id)
  await h.first.settled()
  const all = h.stored()
  for (const name of all) assert.equal(objects.get(name).bytes.subarray(0, 16).toString(), 'DeepView.storage', name)
  const second = await h.instance()
  const findings = body => readTeamResponse(JSON.parse(body)).reports.flatMap(report => report.data.findings.map(finding => finding.id)).toSorted()
  const [lite, reports] = await second.parts(restricted.id)
  assert.deepEqual([findings(lite), findings(reports)], [['other', 'own'], ['other', 'own']])
  assert.equal(second.reads, 2, 'built for its own access')
  await second.settled()
  const own = h.stored().filter(name => !all.includes(name))
  assert.equal(own.length, 4)
  // Whoever can write to the byte store can't have one answered as another,
  // nor one part as another part.
  const named = part => name => name.endsWith(`/${part}.json.br`)
  objects.set(own.find(named('lite')), objects.get(all.find(named('lite'))))
  objects.set(own.find(named('reports')), objects.get(own.find(named('trees'))))
  const third = await h.instance(), warned = t.mock.method(console, 'warn', () => {})
  assert.deepEqual((await third.parts(restricted.id)).slice(0, 2), [lite, reports])
  assert.equal(third.reads, 2, 'built again')
  assert.equal(warned.mock.callCount(), 2)
  await third.settled()
  const fourth = await h.instance()
  assert.deepEqual((await fourth.parts(restricted.id)).slice(0, 2), [lite, reports])
  assert.equal(fourth.reads, 0, 'what couldn\'t be read is stored anew')
})

test('once any of its reports is deleted, nothing opens a stored copy', async t => {
  const h = await fixture(t), { first, whole, ids } = h
  await first.parts(whole.id)
  await first.settled()
  const parts = Object.fromEntries(['opening', ...PARTS].map(part => [part, Buffer.from(`Private ${part}`)]))
  await first.storage.write('named', ids, parts)
  assert.equal((await first.storage.read('named', ids, 'lite')).toString(), 'Private lite')
  const stored = h.stored()
  assert.equal(stored.length, 8)
  await first.db.deleteReport(ids[1])
  assert.equal(await first.storage.read('named', ids, 'lite'), null)
  await assert.rejects(first.storage.read('named', [ids[0]], 'lite'), 'the keys left don\'t open it')
  await first.storage.write('late', ids, parts)
  assert.deepEqual(h.stored(), stored, 'a build that ends after the deletion stores nothing')
  const second = await h.instance(), [lite] = await second.parts(whole.id)
  assert.deepEqual(readTeamResponse(JSON.parse(lite)).reports.map(report => report.id), [ids[0]])
  assert.equal(second.reads, 1)
})

test('a deployment reads only its own copies', async t => {
  const h = await fixture(t)
  await h.first.parts(h.whole.id)
  await h.first.settled()
  const next = await h.instance('next')
  await next.parts(h.whole.id)
  assert.equal(next.reads, 2)
  await next.settled()
  assert.equal(h.stored().length, 8)
})

test('storage that fails only costs a build, and a workspace that fails to build is not stored', async t => {
  const h = await fixture(t), warned = t.mock.method(console, 'warn', () => {})
  const { get, put } = h.sdk
  h.sdk.put = () => Promise.reject(new Error('blob store unavailable'))
  const bodies = await h.first.parts(h.whole.id)
  await h.first.settled()
  assert.equal(h.stored().length, 0)
  assert.match(warned.mock.calls[0].arguments[0], /storing a team workspace failed/u)
  h.sdk.put = put
  h.sdk.get = (path, options) => path.startsWith(STORED) ? Promise.reject(new Error('blob store unavailable')) : get(path, options)
  const second = await h.instance()
  assert.deepEqual(await second.parts(h.whole.id), bodies)
  assert.equal(second.reads, 2)
  assert.match(warned.mock.calls[1].arguments[0], /reading a stored team workspace failed/u)
  await second.settled()
  assert.equal(h.stored().length, 4)
  h.sdk.get = get
  await h.addReport('{broken json')
  const third = await h.instance()
  await assert.rejects(third.parts(h.whole.id), /unreadable-report/u)
  await third.settled()
  assert.equal(h.stored().length, 4)
})

test('a workspace with a report not yet given its data key is built, and not stored', async t => {
  const h = await fixture(t), rows = h.first.db.getStorageRows
  h.first.db.getStorageRows = async (...args) => (await rows(...args)).map(row => row.id === h.ids[1] ? { ...row, dataKey: null } : row)
  const storage = createTeamWorkspaceStorage(h.raw, h.first.db, key, 'deployment')
  const parts = Object.fromEntries(['opening', ...PARTS].map(part => [part, Buffer.from(part)]))
  for (const ids of [h.ids, []]) await storage.write('key', ids, parts)
  assert.equal(h.stored().length, 0)
  assert.deepEqual([await storage.read('key', h.ids, 'lite'), await storage.read('key', [], 'lite')], [null, null])
})

test('copies are removed a while after they were stored, and nothing else with them', async t => {
  const h = await fixture(t)
  await h.first.parts(h.whole.id)
  await h.first.settled()
  const others = [...h.objects.keys()].filter(name => !name.startsWith(STORED))
  assert.equal(await h.first.storage.reap(), 0)
  assert.equal(await h.first.storage.reap(AbortSignal.abort()), 0)
  for (const name of [...h.stored().slice(1), ...others]) h.objects.get(name).uploadedAt = new Date(Date.now() - TEAM_WORKSPACE_KEPT_MS - 1000)
  assert.equal(await h.first.storage.reap(), 3)
  assert.equal(h.stored().length, 1)
  assert.deepEqual([...h.objects.keys()].filter(name => !name.startsWith(STORED)), others)
})

test('the board is answered before its workspace is stored, its invocation kept alive for that', async t => {
  const gate = Promise.withResolvers(), h = await fixture(t), { put } = h.sdk, retained = [], tracked = []
  h.sdk.put = async (...args) => { await gate.promise; return put(...args) }
  const { db, stores, storage } = await h.instance()
  const handler = createManagedRequestHandler({ config, db, ...stores, teamWorkspaceStorage: storage, originGate: { isOriginAllowed: () => true },
    isShuttingDown: () => false, track: work => { tracked.push(work) }, waitUntil: work => { retained.push(work) } })
  const res = { chunks: [], writeHead(status) { this.status = status; this.headersSent = true; return this }, setHeader() {}, on() {}, once() {}, off() {},
    write(chunk) { this.chunks.push(Buffer.from(chunk)); return true }, end(chunk) { if (chunk) this.chunks.push(Buffer.from(chunk)); this.ended = true } }
  try {
    await handler({ url: '/api/teams/team/reports?lite=1', method: 'GET', headers: { cookie: h.whole.cookie } }, res)
    assert.deepEqual([res.status, res.ended], [200, true])
    assert.equal(retained.length, 1)
    assert.ok(tracked.includes(retained[0]), 'the database outlives it too')
    assert.equal(h.stored().length, 0)
  } finally { gate.resolve() }
  await Promise.all(retained)
  assert.equal(h.stored().length, 4)
})
