import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createManagedRequestHandler } from '../server-managed/http.ts'
import * as reportQueryLimits from '../server-managed/report-query.ts'
import { managedCsv, managedCsvIds } from './_managed-csv.js'
import { readTeamResponse } from './_team-response.js'
import { signInAs } from './_managed-accounts.js'
import { config, repo as orgRepo } from './_managed-repository.js'
import { sidOf } from './_managed-reviewers.js'
import { ask, openDb } from './_managed-server.js'

const { MAX_REPORT_QUERY_BYTES, MAX_REPORT_QUERY_COUNT } = reportQueryLimits

async function setup(t, createHandler = createManagedRequestHandler) {
  const db = openDb(t), now = Date.now()
  const users = await signInAs(db, { admin: 'admin', view: 'view', none: 'none', manage: 'manage', triage: 'triage' })
  for (const repoId of [7, 9]) await db.selectRepo({ ...orgRepo, repoId, fullName: `org/repo${repoId}`, private: true, addedBy: users.admin.userId }, now)
  await db.createTeam('team', 'Workspace', now)
  await db.setTeamRepo('team', 7, 'packages/app')
  // What of the findings a team's member sees besides the repository's own.
  const allow = (role, { dependencies = false, security = false } = {}, team = 'team') => db.setTeamMember(team, users[role].userId, { dependencies, security })
  await allow('view')
  await allow('manage')
  const blobs = new Map(), reads = []
  const store = { async get(id) { reads.push(id); await store.afterRead?.(id); return blobs.get(id) ?? null } }
  for (const [id, repoId, repoDirectory, visible] of [
    ['a', 7, 'packages/app', true], ['b', 7, 'packages/app/sub', true],
    ['outside', 7, 'packages/other', true], ['foreign', 9, '', true], ['draft', 7, 'packages/app', false],
  ]) {
    const content = JSON.stringify({ repo: { github: 'wrong/embedded' }, findings: [
      { id: `${id}-own`, file: 'app.js' }, { id: `${id}-dep`, file: 'node_modules/dep.js' },
      { id: `${id}-security`, file: 'security.js', security: true },
    ] })
    blobs.set(id, Buffer.from(content))
    await db.insertReport({ id, filename: `${id}.json`, contentType: 'application/json', byteSize: content.length,
      sha256: id, uploadedBy: users.admin.userId, repoId, repoDirectory, visible, bundleId: null, bundleIntegrity: null }, now)
  }
  const handler = createHandler({ config, db, reportStore: store, originGate: { isOriginAllowed: () => true }, isShuttingDown: () => false, track() {} })
  const headers = { accept: 'application/json' }
  // A batch asked for, which needs no CSRF token, as it changes nothing.
  const query = (body, role = 'manage') => ask(handler, '/api/reports/query', { method: 'POST', session: users[role], csrf: null, body, headers })
  const get = (path, role = 'manage') => ask(handler, path, { session: users[role], headers })
  const workspace = async () => {
    const response = await get('/api/teams/team/reports', 'view')
    return { ...response, body: readTeamResponse(response.body) }
  }
  return { db, users, blobs, reads, store, query, get, workspace, allow }
}
const refused = (status, error) => ({ status, body: { error } })

async function addReports(h, count, sizes = []) {
  const original = await h.db.getReport('a')
  const ids = Array.from({ length: count }, (_, index) => `report-${index}`)
  for (const [index, id] of ids.entries()) {
    await h.db.insertReport({ ...original, id, sha256: id, byteSize: sizes[index] ?? original.byteSize }, Date.now())
    h.blobs.set(id, h.blobs.get('a'))
  }
  return ids
}

test('batch blob reads overlap within a small pool and preserve request order', async t => {
  const h = await setup(t)
  const ids = await addReports(h, 24)
  const first = Promise.withResolvers()
  let active = 0, peak = 0
  const completed = []
  h.store.afterRead = async id => {
    peak = Math.max(peak, ++active)
    // Keep the first read slow while the other workers consume the queue.
    if (id === ids[0]) await first.promise
    else await setImmediate()
    completed.push(id)
    active--
  }
  const response = h.query({ ids })
  try {
    for (let i = 0; i < 100 && completed.length < ids.length - 1; i++) await setImmediate()
    assert.ok(peak > 1 && peak <= 8, `expected 2–8 simultaneous reads, got ${peak}`)
    assert.equal(completed.length, ids.length - 1, 'one slow blob must not stall other workers')
  } finally {
    first.resolve()
    await response
  }
  const result = await response
  assert.equal(result.status, 200)
  assert.deepEqual(result.body.reports.map(report => report.id), ids)
  assert.equal(active, 0)
  assert.equal(new Set(h.reads).size, ids.length)
  assert.equal(h.reads.length, ids.length)
})

test('blob concurrency respects a byte budget and admits large reports alone', async t => {
  const mib = 1024 * 1024
  for (const sizes of [Array.from({ length: 8 }, () => 100), [40, 24, 1, 32, 32, 80, 1, 3, 40]]) {
    const h = await setup(t)
    const ids = await addReports(h, sizes.length, sizes.map(size => size * mib))
    let active = 0, activeBytes = 0, peak = 0
    const admitted = []
    t.mock.method(h.store, 'get', async id => {
      const size = sizes[ids.indexOf(id)] * mib
      active++
      activeBytes += size
      peak = Math.max(peak, active)
      admitted.push({ active, bytes: activeBytes })
      await setImmediate()
      // Model large buffers without allocating hundreds of MiB in the test.
      // Keep their reservation visible until parsing starts, after get resolves.
      return { length: size, toString() {
        active--
        activeBytes -= size
        return h.blobs.get(id).toString('utf8')
      } }
    })
    const response = await h.query({ ids })
    assert.equal(response.status, 200)
    assert.deepEqual(response.body.reports.map(report => report.id), ids)
    assert.ok(admitted.every(read => read.bytes <= 64 * mib || read.active === 1), JSON.stringify(admitted))
    if (sizes[0] === 100) assert.equal(peak, 1)
    else assert.ok(peak > 1 && peak <= 8)
    assert.equal(active, 0)
    assert.equal(activeBytes, 0)
  }
})

for (const [kind, firstRead, status, error] of [
  ['missing', () => null, 503, 'unavailable'],
  ['unreadable', () => Buffer.from('not a report'), 422, 'unreadable-report'],
  ['oversized', () => ({ length: MAX_REPORT_QUERY_BYTES + 1, toString() { assert.fail('oversized report parsed') } }), 413, 'batch-too-large'],
  ['throwing', () => { throw new Error('blob read failed') }, 500, 'internal'],
]) {
  test(`failed batches wake byte-budget waiters and drain active reads before responding (${kind})`, async t => {
    const h = await setup(t)
    const ids = await addReports(h, 24, Array.from({ length: 24 }, () => 32 * 1024 * 1024))
    const release = Promise.withResolvers()
    let active = 0, settled = false
    t.mock.method(h.store, 'get', async id => {
      h.reads.push(id)
      active++
      try {
        if (id !== ids[0]) {
          await release.promise
          if (kind === 'throwing') throw new Error('later blob read failed')
          return h.blobs.get(id)
        }
        await setImmediate()
        return firstRead()
      } finally { active-- }
    })
    const response = h.query({ ids }).then(result => { settled = true; return result })
    try {
      for (let i = 0; i < 100 && h.reads.length === 0; i++) await setImmediate()
      for (let i = 0; i < 5; i++) await setImmediate()
      assert.equal(h.reads.length, 2)
      assert.equal(settled, false, 'wait for already-started reads')
    } finally { release.resolve(); await response }
    assert.deepEqual(await response, refused(status, error))
    assert.equal(h.reads.length, 2, 'do not start more reads after failure')
    assert.equal(active, 0)
  })
}

test('a workspace batch returns all requested content with the same filtering and metadata as individual reads', async t => {
  const h = await setup(t)
  for (const role of ['manage', 'admin']) {
    const batch = await h.query({ ids: ['b', 'a', 'b'] }, role)
    assert.equal(batch.status, 200)
    assert.equal(batch.headers['cache-control'], 'no-store')
    assert.deepEqual(batch.body.reports.map(report => report.id), ['b', 'a'])
    for (const { id, ...content } of batch.body.reports) {
      const single = await h.get(`/api/reports/${id}`, role)
      assert.deepEqual(content, single.body)
      assert.deepEqual(content.repo, { github: 'org/repo7', directory: id === 'a' ? 'packages/app' : 'packages/app/sub' })
      assert.equal(content.data.findings.length, 3)
    }
  }
})

test('batch database calls stay constant as report count grows and preserve per-report assignments', async t => {
  const h = await setup(t)
  const original = await h.db.getReport('a')
  const ids = []
  for (let index = 0; index < 32; index++) {
    const id = `report-${index}`, repoId = index % 2 === 0 ? 7 : 9
    await h.db.insertReport({ ...original, id, repoId, repoDirectory: `packages/${index}`, sha256: id }, Date.now())
    h.blobs.set(id, h.blobs.get('a'))
    ids.push(id)
  }
  const calls = new Map(['sessionWithUser', 'getSessionWithUser', 'getReportAccessSnapshot', 'listAllRepos', 'getReport', 'userCanReadReport', 'reportPermissionsFor']
    .map(name => [name, t.mock.method(h.db, name)]))
  assert.equal((await h.query({ ids: ids.slice(0, 1) }, 'admin')).status, 200)
  const singleCounts = [...calls.values()].map(method => method.mock.callCount())
  for (const method of calls.values()) method.mock.resetCalls()
  const response = await h.query({ ids }, 'admin')
  assert.equal(response.status, 200)
  assert.deepEqual([...calls.values()].map(method => method.mock.callCount()), singleCounts)
  assert.equal(calls.get('getReportAccessSnapshot').mock.callCount(), 2)
  assert.equal(calls.get('sessionWithUser').mock.callCount(), 1, 'presence is recorded by the first session read alone')
  assert.equal(calls.get('getSessionWithUser').mock.callCount(), 0, 'the handler\'s own read takes the gate\'s, its rechecks the snapshot\'s')
  for (const name of ['listAllRepos', 'getReport', 'userCanReadReport', 'reportPermissionsFor']) assert.equal(calls.get(name).mock.callCount(), 0)
  assert.equal(response.body.reports.length, ids.length)
  for (const [index, entry] of response.body.reports.entries()) {
    assert.deepEqual(entry.repo, { github: `org/repo${index % 2 === 0 ? 7 : 9}`, directory: `packages/${index}` })
  }
})

test('repository names are revalidated after report reads before returning a batch', async t => {
  const h = await setup(t)
  const repo = (await h.db.listAllRepos()).find(entry => entry.repoId === 7)
  h.store.afterRead = id => id === 'b' && h.db.selectRepo({ ...repo, fullName: 'org/renamed' }, Date.now())
  assert.deepEqual(await h.query({ ids: ['a', 'b'] }), refused(404, 'no-report'))
  h.store.afterRead = null
  const retried = await h.query({ ids: ['a', 'b'] })
  assert.equal(retried.status, 200)
  assert.deepEqual(retried.body.reports.map(entry => entry.repo.github), ['org/renamed', 'org/renamed'])
})

test('batch access is checked per report and rejected atomically before reading any report bytes', async t => {
  const h = await setup(t)
  assert.equal((await h.query({ ids: ['a'] }, 'anonymous')).status, 401)
  assert.equal((await h.query({ ids: ['a'] }, 'none')).status, 403)
  for (const id of ['outside', 'foreign', 'missing']) assert.deepEqual(await h.query({ ids: ['a', id] }), refused(404, 'no-report'), id)
  assert.deepEqual(h.reads, [])
  h.blobs.delete('b')
  assert.deepEqual((await h.query({ ids: ['a', 'b'] })).body, { error: 'unavailable' })
})

test('batch request validation, empty workspaces, and deduplication', async t => {
  const h = await setup(t)
  for (const body of [null, {}, { ids: 'a' }, { ids: [null] }, { ids: [''] }, { ids: ['x'.repeat(257)] }]) {
    assert.equal((await h.query(body)).status, 400, JSON.stringify(body))
  }
  assert.equal((await h.get('/api/reports/query')).status, 405)
  assert.deepEqual((await h.query({ ids: [] })).body, { reports: [] })
  assert.equal((await h.query({ ids: ['a', 'a'] })).status, 200)
  assert.deepEqual(h.reads, ['a'])
})

test('membership revoked while the batch reads storage prevents the entire response', async t => {
  const h = await setup(t)
  h.store.afterRead = () => h.db.removeTeamMember('team', h.users.manage.userId)
  assert.deepEqual(await h.query({ ids: ['a', 'b'] }), refused(404, 'no-report'))
})

test('permission changes during storage reads reject the old snapshot and a retry uses the current grant', async t => {
  const h = await setup(t)
  await h.allow('view', { dependencies: true, security: true })
  h.store.afterRead = () => h.allow('view')
  assert.deepEqual(await h.workspace(), refused(404, 'workspace-changed'))
  h.store.afterRead = null
  const retried = await h.workspace()
  assert.equal(retried.status, 200)
  assert.deepEqual(retried.body.reports.map(report => report.data.findings.map(finding => finding.id)), [['a-own'], ['b-own']])
})

test('markdown and multi-scan CSV are served as parsed JSON with permissions applied after parsing', async t => {
  const h = await setup(t)
  const markdown = '# Security finding\n\n---\n**Severity:** high\n'
  for (const [id, text, filename] of [['md', markdown, 'report.md'], ['csv', managedCsv, 'report.csv']]) {
    await h.db.insertReport({ ...await h.db.getReport('a'), id, filename, sha256: id, byteSize: text.length }, Date.now())
    h.blobs.set(id, Buffer.from(text))
  }
  const all = await h.query({ ids: ['md', 'csv'] }, 'admin')
  assert.equal(all.status, 200)
  assert.equal(all.body.reports[0].data.source, 'claude-security')
  assert.equal(all.body.reports[0].data.findings.length, 1)
  assert.deepEqual(all.body.reports[1].data.findings.map(f => f.id), managedCsvIds)
  const restricted = await h.workspace()
  assert.equal(restricted.status, 200)
  assert.ok(restricted.body.reports.filter(r => ['md', 'csv'].includes(r.id)).every(report => report.data.findings.length === 0))
  await h.allow('view', { security: true })
  const partial = await h.workspace()
  assert.equal(partial.body.reports.find(r => r.id === 'md').data.findings.length, 1)
  assert.deepEqual(partial.body.reports.find(r => r.id === 'csv').data.findings.map(f => f.id), managedCsvIds)
  assert.equal((await h.get('/api/reports/csv', 'view')).status, 403)
})

test('unreadable reports fail the whole parsed JSON response', async t => {
  const h = await setup(t)
  h.blobs.set('b', Buffer.from('not a report'))
  assert.deepEqual(await h.query({ ids: ['a', 'b'] }), refused(422, 'unreadable-report'))
  assert.deepEqual(await h.get('/api/reports/b'), refused(422, 'unreadable-report'))
})

test('large batches are rejected before storage reads by report count and total stored bytes', async t => {
  const h = await setup(t)
  const tooMany = await h.query({ ids: Array.from({ length: MAX_REPORT_QUERY_COUNT + 1 }, (_, index) => `id-${index}`) })
  assert.equal(tooMany.status, 413)
  const snapshot = h.db.getReportAccessSnapshot.bind(h.db)
  t.mock.method(h.db, 'getReportAccessSnapshot', async (...args) => {
    const result = await snapshot(...args)
    return { ...result, reports: result.reports.map(report => ({ ...report, byteSize: MAX_REPORT_QUERY_BYTES / 2 + 1 })) }
  })
  assert.equal((await h.query({ ids: ['a', 'b'] })).status, 413)
  assert.deepEqual(h.reads, [])
})

test('actual storage bytes are bounded even when the catalog understates them', async t => {
  const h = await setup(t)
  t.mock.method(h.store, 'get', () => Promise.resolve({
    length: MAX_REPORT_QUERY_BYTES + 1,
    toString() { assert.fail('oversized bytes must never be parsed') },
  }))
  assert.deepEqual(await h.query({ ids: ['a'] }), refused(413, 'batch-too-large'))
})

test('concurrent reads share the aggregate input-byte budget', async t => {
  const h = await setup(t)
  t.mock.method(h.store, 'get', async id => {
    await setImmediate()
    return { length: MAX_REPORT_QUERY_BYTES / 2 + 1, toString: () => h.blobs.get(id).toString('utf8') }
  })
  assert.deepEqual(await h.query({ ids: ['a', 'b'] }), refused(413, 'batch-too-large'))
})

test('access changes to an earlier report during a later read reject all prepared content', async t => {
  const h = await setup(t)
  await h.allow('view', { dependencies: true, security: true })
  h.store.afterRead = id => id === 'b' && h.allow('view')
  assert.deepEqual(await h.workspace(), refused(404, 'workspace-changed'))
})

test('session revocation, role changes, unpublishing, and report reassignment during loading reject the batch', async t => {
  for (const [change, status, apply] of [
    ['session revocation', 401, h => h.db.deleteSession(sidOf(h.users.view))],
    ['role', 404, h => h.db.setUserRole(h.users.view.userId, 'none')],
    ['unpublishing', 404, h => h.db.setReportVisible('a', false)],
    ['reassignment', 404, h => h.db.setReportRepo('a', 9, '')],
  ]) {
    const h = await setup(t)
    h.store.afterRead = id => id === 'b' && apply(h)
    const response = await h.workspace()
    assert.equal(response.status, status, change)
    assert.equal(response.body.reports, undefined, change)
  }
})

test('bulk authorization matches individual reads for every role, manager ownership, and overlapping team grants', async t => {
  const h = await setup(t)
  await h.allow('triage', { security: true })
  await h.db.createTeam('extra', 'Overlapping workspace', Date.now())
  await h.db.setTeamRepo('extra', 7, 'packages/app/sub')
  await h.allow('triage', { dependencies: true }, 'extra')
  await h.db.insertReport({ ...await h.db.getReport('foreign'), id: 'owned', uploadedBy: h.users.manage.userId, visible: false }, Date.now())
  h.blobs.set('owned', h.blobs.get('foreign'))
  const ids = ['a', 'b', 'outside', 'foreign', 'draft', 'owned', 'missing']
  for (const role of Object.keys(h.users)) {
    const snapshot = await h.db.getReportAccessSnapshot(sidOf(h.users[role]), Date.now(), ids)
    const allowed = []
    for (const id of ids) {
      const single = await h.get(`/api/reports/${id}`, role)
      if (single.status !== 200) continue
      allowed.push(id)
      const batch = await h.query({ ids: [id] }, role)
      assert.deepEqual(batch.body.reports[0], { id, ...single.body })
    }
    if (role === 'admin' || role === 'manage') assert.deepEqual(snapshot.reports.map(report => report.id).toSorted(), allowed.toSorted())
    else assert.deepEqual(allowed, [])
    if (role === 'triage') {
      assert.deepEqual(snapshot.reports.find(report => report.id === 'a').permissions, { dependencies: false, security: true })
      assert.deepEqual(snapshot.reports.find(report => report.id === 'b').permissions, { dependencies: true, security: true })
    }
  }
})

test('catalog report versions change with grants and repository assignments, reading reports only to classify a changed workspace', async t => {
  const h = await setup(t)
  const catalog = async () => (await h.get('/api/teams', 'view')).body.teams
  const reads = () => [...new Set(h.reads.splice(0))].toSorted()
  const original = await catalog()
  assert.equal(typeof original[0].reports[0].cacheKey, 'string')
  assert.deepEqual(reads(), ['a', 'b'], 'the published team workspace is read once to classify it')
  assert.deepEqual(await catalog(), original)
  assert.deepEqual(reads(), [], 'an unchanged catalog reads nothing')
  await h.allow('view', { dependencies: true })
  const granted = await catalog()
  assert.notEqual(granted[0].reports[0].cacheKey, original[0].reports[0].cacheKey)
  await h.db.setReportRepo('a', 7, 'packages/app/new')
  const reassigned = await catalog()
  assert.notEqual(reassigned[0].reports.find(r => r.id === 'a').cacheKey, granted[0].reports.find(r => r.id === 'a').cacheKey)
  assert.equal(reassigned[0].reports.find(r => r.id === 'b').cacheKey, granted[0].reports.find(r => r.id === 'b').cacheKey)
  assert.deepEqual(reads(), ['a', 'b'])
  await h.db.removeTeamMember('team', h.users.view.userId)
  assert.deepEqual(await catalog(), [])
  assert.deepEqual(reads(), [])
})

test('encoded output has its own bound and never returns a partial workspace', async t => {
  // Exercise the real endpoint with a small test budget rather than allocating
  // gigabytes just to prove that JSON envelope/format expansion is counted.
  t.mock.module('../server-managed/report-query.ts', { namedExports: { ...reportQueryLimits, MAX_REPORT_QUERY_BYTES: 1024 } })
  const { createManagedRequestHandler: boundedHandler } = await import('../server-managed/http.ts?small-query-budget')
  const h = await setup(t, boundedHandler)
  for (const id of ['a', 'b']) h.blobs.set(id, Buffer.from(JSON.stringify({ findings: [{ id, description: 'x'.repeat(420) }] })))
  assert.ok(h.blobs.get('a').length + h.blobs.get('b').length < 1024)
  assert.deepEqual(await h.query({ ids: ['a', 'b'] }, 'admin'), refused(413, 'batch-too-large'))
})

test('report and triage responses intersect row security with individual dependency access, with admin/manager bypass', async t => {
  const h = await setup(t)
  const findings = [
    [{ id: 'own', file: 'src/main.js', security: false, package: { npm: { name: '@own/app' } } },
      { id: 'third-party', file: 'node_modules/lib/a.js', security: false }],
    { id: 'app', file: 'node_modules/lib/b.js', isApp: true, security: false },
    { id: 'same-github', file: 'vendor/lib/a.js', repo: { github: 'org/lib' }, security: false },
    { id: 'same-npm', file: 'dependencies/lib/a.js', package: { npm: { name: '@own/lib' } }, security: false },
    { id: 'embedded-org', file: 'node_modules/lib/c.js', repo: { github: 'wrong/lib' }, security: false },
    [{ id: 'security-sibling', isApp: true, security: false }, { id: 'hidden-security', file: 'node_modules/lib/d.js' }],
  ]
  h.blobs.set('a', Buffer.from(JSON.stringify({ type: 'security', repo: { github: 'wrong/app' }, findings })))
  const allowed = ['own', 'app', 'same-github', 'same-npm']
  const all = findings.flat().map(f => f.id)
  for (const id of all) await h.db.setTriage(id, { color: 'red' }, h.users.admin.userId, 'admin', Date.now())
  for (const role of ['view', 'manage', 'admin']) {
    const expected = role === 'view' ? allowed : all
    const batch = role === 'view' ? await h.workspace() : await h.query({ ids: ['a'] }, role)
    const single = await h.get('/api/reports/a', role)
    if (role === 'view') assert.equal(single.status, 403)
    else assert.deepEqual(batch.body.reports[0].data, single.body.data)
    assert.deepEqual(batch.body.reports[0].data.findings.flat().map(f => f.id), expected)
    const triage = await h.get(`/api/reports/a/triage${role === 'view' ? '?team=team' : ''}`, role)
    assert.deepEqual(Object.keys(triage.body.entries).toSorted(), expected.toSorted())
    if (role !== 'view') {
      const download = await h.get('/api/admin/reports/a', role)
      assert.deepEqual(download.body.findings.flat().map(f => f.id), expected, 'management downloads obey the same permissions')
    }
  }
  // A warmed triage cache must follow assignment changes just like report data.
  await h.db.setTeamRepo('team', 9, null)
  await h.db.selectRepo({ ...(await h.db.listAllRepos()).find(repo => repo.repoId === 9), fullName: 'other/app' }, Date.now())
  await h.db.setReportRepo('a', 9, '')
  const reassigned = await h.get('/api/reports/a/triage?team=team', 'view')
  assert.deepEqual(Object.keys(reassigned.body.entries).toSorted(), allowed.filter(id => id !== 'same-github').toSorted())
})
