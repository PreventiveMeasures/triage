import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { loadTeamReports, loadTeamReportsResponse, teamFindingIds, teamSourcePaths, teamWorkspaceFindingIds } from '../server-managed/team-reports.ts'
import { readTeamResponse } from './_team-response.js'

function fixture(pathCount, description = '') {
  const content = Buffer.from(JSON.stringify({ findings: [{ id: 'finding', description, evidence: Array.from({ length: pathCount }, (_, i) => ({ file: `src/${i}.js` })) }] }))
  const snapshots = new Map()
  let reads = 0, snapshotReads = 0
  const db = { getTeamReportAccessSnapshot: (_session, _now, team) => { snapshotReads++; return Promise.resolve(snapshots.get(team)) } }
  const store = { get: () => { reads++; return Promise.resolve(content) } }
  function snapshot(team) {
    if (!snapshots.has(team)) {
      snapshots.set(team, {
        user: { id: 'user', role: 'view', login: 'user', name: null, avatarUrl: null }, teamId: team, repositories: [],
        reports: [{ id: 'report', filename: 'report.json', byteSize: content.length, sha256: 'immutable', repo: { github: null, directory: '' }, permissions: { dependencies: true, security: true } }],
      })
    }
    return snapshots.get(team)
  }
  return {
    get reads() { return reads },
    get snapshotReads() { return snapshotReads },
    load: team => loadTeamReports(db, store, snapshot(team)),
    response: (team, part) => loadTeamReportsResponse(db, store, snapshot(team), part),
    ids: team => teamFindingIds(db, store, 'session', team, 'report'),
    paths: team => teamSourcePaths(db, store, 'session', team, 'report'),
  }
}

test('warm team responses reuse encoded JSON without parsing or serializing report data', async t => {
  const h = fixture(2, 'Finding €😀 and escaped "quotes"\n')
  const body = await h.response('team')
  const reports = await h.load('team')
  assert.deepEqual(readTeamResponse(JSON.parse(body.toString())).reports, reports)
  const stringify = JSON.stringify
  t.mock.method(JSON, 'parse', () => assert.fail('warm HTTP responses must not parse reports'))
  t.mock.method(JSON, 'stringify', (value, ...args) => {
    assert.ok(Array.isArray(value) && value[0] === 'team', 'only the workspace key needs serialization')
    return stringify(value, ...args)
  })
  assert.equal(await h.response('team'), body)
  assert.equal(h.reads, 1)
})

test('a team\'s board and visibility are answered before its whole reports and trees are encoded, all from one build', async () => {
  const count = 24
  const content = Buffer.from(JSON.stringify({ findings: [{ id: 'finding', file: 'src/a.js', title: 'T', impact: 'whole' }], tree: { 'src/a.js': { hash: 'h', treeHash: 'dropped' } } }))
  let inFlight = 0, most = 0, reads = 0
  const db = {}, store = { get: async () => {
    reads++
    most = Math.max(most, ++inFlight)
    await setImmediate()
    inFlight--
    return content
  } }
  const snapshot = { user: { id: 'user', role: 'view', login: 'user', name: null, avatarUrl: null }, teamId: 'team', repositories: [],
    reports: Array.from({ length: count }, (_, i) => ({ id: `report-${i}`, filename: `${i}.json`, byteSize: content.length, sha256: 'immutable', repo: { github: null, directory: '' }, permissions: { dependencies: true, security: true } })) }
  const answered = [], bodies = {}
  // The whole reports asked for first, as the browser may reach the server.
  await Promise.all(['reports', 'trees', 'lite'].map(async part => {
    bodies[part] = await loadTeamReportsResponse(db, store, snapshot, part)
    answered.push(part)
  }).concat((async () => { await teamWorkspaceFindingIds(db, store, snapshot); answered.push('ids') })()))
  assert.deepEqual(new Set(answered.slice(0, 2)), new Set(['lite', 'ids']))
  assert.equal(reads, count, 'one build')
  assert.equal(most, count, 'its reports read together')
  const read = part => readTeamResponse(JSON.parse(bodies[part].toString()))
  assert.deepEqual([read('lite').reports[0].data.findings[0].impact, read('reports').reports[count - 1].data.findings[0].impact], [undefined, 'whole'])
  assert.deepEqual(read('trees').trees['report-0'], { 'src/a.js': { hash: 'h' } })
  assert.equal(Object.keys(read('trees').trees).length, count)
  assert.deepEqual([read('reports').reports[0].data.treeFiles, read('reports').reports[0].data.tree], [1, undefined])
  for (const part of ['reports', 'trees', 'lite']) assert.equal(await loadTeamReportsResponse(db, store, snapshot, part), bodies[part], `${part} kept`)
})

test('a team workspace that failed to build is built again by the next to ask', async () => {
  const db = {}
  let failing = true
  const store = { get: () => failing ? Promise.reject(new Error('blob read failed')) : Promise.resolve(Buffer.from('{"findings":[]}')) }
  const snapshot = { user: { id: 'user', role: 'view' }, teamId: 'team', repositories: [],
    reports: [{ id: 'report', filename: 'report.json', byteSize: 1, sha256: 'immutable', repo: { github: null, directory: '' }, permissions: { dependencies: true, security: true } }] }
  for (const part of ['lite', 'reports', 'trees']) {
    failing = true
    await assert.rejects(loadTeamReportsResponse(db, store, { ...snapshot, linkRevision: '', hiddenReportId: part }, part), /blob read failed/u)
    failing = false
    assert.ok((await loadTeamReportsResponse(db, store, { ...snapshot, linkRevision: '', hiddenReportId: part }, part)).length > 0, part)
  }
})

test('members whose snapshots agree share one workspace build, and other grants build their own', async () => {
  const content = Buffer.from(JSON.stringify({ findings: [{ id: 'own', file: 'src/a.js' }, { id: 'dependency', file: 'node_modules/dep/index.js' }] }))
  let reads = 0
  const db = {}, store = { get: () => { reads++; return Promise.resolve(content) } }
  const snapshot = (id, role, dependencies) => ({
    user: { id, role, login: id, name: null, avatarUrl: null }, teamId: 'team', repositories: [],
    reports: [{ id: 'report', filename: 'report.json', byteSize: content.length, sha256: 'immutable', repo: { github: null, directory: '' }, permissions: { dependencies, security: true } }],
  })
  const body = await loadTeamReportsResponse(db, store, snapshot('first', 'view', true))
  assert.equal(await loadTeamReportsResponse(db, store, snapshot('second', 'triage', true)), body)
  assert.equal(reads, 1)
  const narrower = await loadTeamReportsResponse(db, store, snapshot('third', 'view', false))
  assert.equal(reads, 2)
  const ids = sent => readTeamResponse(JSON.parse(sent.toString())).reports[0].data.findings.map(f => f.id)
  assert.deepEqual(ids(narrower), ['own'])
  assert.deepEqual(ids(body), ['own', 'dependency'])
})

test('object readers cannot mutate concurrent or cached team response bodies', async () => {
  const h = fixture(1, 'Original')
  const [first, second, body] = await Promise.all([h.load('team'), h.load('team'), h.response('team')])
  const original = body.toString()
  first[0].data.findings[0].description = 'Changed'
  first[0].repo.github = 'changed/repo'
  assert.equal(second[0].data.findings[0].description, 'Original')
  assert.equal(second[0].repo.github, null)
  assert.equal((await h.response('team')).toString(), original)
  assert.deepEqual(await h.load('team'), second)
  assert.equal(h.reads, 1)
})

test('encoded report caching stays bounded by bytes as well as snapshot count', async () => {
  const h = fixture(1, 'x'.repeat(24 * 1024 * 1024))
  await h.response('first')
  const second = await h.response('second')
  await h.response('third')
  const full = h.reads
  assert.equal(await h.response('second'), second)
  await h.response('third')
  assert.equal(h.reads, full, 'two 24-MiB responses remain cached')
  await h.response('first')
  assert.equal(h.reads, full + 1, 'the oldest response was evicted before exceeding 64 MiB')
  const large = fixture(1, 'x'.repeat(65 * 1024 * 1024))
  const before = await large.response('large')
  assert.deepEqual(await large.response('large'), before)
  assert.equal(large.reads, 2, 'oversized bodies remain usable without being retained')
})

test('a workspace whose whole reports are too large to keep keeps its board\'s copy and trees, which open its view again reading none of its reports', async () => {
  const large = fixture(1, 'x'.repeat(65 * 1024 * 1024))
  const [lite, trees] = [await large.response('large', 'lite'), await large.response('large', 'trees')]
  assert.equal(large.reads, 1)
  assert.equal(await large.response('large', 'lite'), lite)
  assert.equal(await large.response('large', 'trees'), trees)
  assert.equal(large.reads, 1, 'the board\'s copy and trees kept')
  await large.response('large')
  await large.response('large')
  assert.equal(large.reads, 3, 'the whole reports built again each time, as they cannot be kept')
  assert.deepEqual(await large.response('large', 'lite'), lite, 'their builds keeping the same board\'s copy')
})

test('visibility eviction includes the incoming snapshot and permits exactly the total limit', async () => {
  // Each snapshot contains one ID, one row of it and 124,998 paths: two fit exactly.
  const h = fixture(124_998)
  await h.load('first')
  await h.load('second')
  await h.load('second') // Replacing a snapshot must not count its weight twice.
  const warm = h.reads
  assert.deepEqual([...await h.ids('first')], ['finding'])
  assert.equal((await h.paths('second')).size, 124_998)
  assert.equal(h.reads, warm)
  await h.load('third')
  const full = h.reads
  await h.ids('second'); await h.ids('third')
  assert.equal(h.reads, full, 'retain the two newest snapshots that fit')
  assert.deepEqual([...await h.ids('first')], ['finding'])
  assert.equal(h.reads, full + 1, 'evict before inserting an entry that would exceed the limit')
})

test('kept visibility answers ids and paths with one access read, and a build for the answer reads access again after it', async () => {
  const h = fixture(1)
  await h.load('team')
  const kept = h.snapshotReads
  await h.ids('team')
  await h.paths('team')
  assert.equal(h.snapshotReads, kept + 2)
  const large = fixture(250_000)
  await large.load('large')
  const built = large.snapshotReads
  await large.ids('large')
  assert.equal(large.snapshotReads, built + 2)
})

test('oversized visibility stays usable for annotation and source authorization without being retained', async () => {
  // One ID plus 250,000 paths exceeds the cache limit, but not report limits.
  const h = fixture(250_000)
  const reports = await h.load('large')
  assert.equal(reports[0].data.findings[0].evidence.length, 250_000)
  assert.equal(h.reads, 1)
  assert.deepEqual([...await h.ids('large')], ['finding'])
  assert.equal(h.reads, 2, 'an oversized workspace is served without caching its visibility')
  await h.load('large')
  assert.equal(h.reads, 2, 'the whole reports kept from the first build are still held')
  for (let i = 0; i < 10; i++) await setImmediate() // That build is shared till its bodies are encoded.
  const paths = await h.paths('large')
  assert.equal(paths.size, 250_000)
  assert.ok(paths.has('src/249999.js'))
  assert.equal(h.reads, 3, 'uncached source authorization returns the computed visibility directly')
})

test('the snapshot count remains bounded and replacing a full-cache entry preserves its peers', async () => {
  const h = fixture(1)
  for (let i = 0; i < 32; i++) await h.load(`team-${i}`)
  await h.load('team-31')
  const warm = h.reads
  await h.ids('team-0')
  assert.equal(h.reads, warm, 'replacement does not evict another entry')
  await h.load('team-32')
  const full = h.reads
  await h.ids('team-31'); await h.ids('team-32')
  assert.equal(h.reads, full)
  await h.ids('team-0')
  assert.equal(h.reads, full + 1)
})
