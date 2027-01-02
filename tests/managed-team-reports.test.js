import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MAX_REPORT_QUERY_BYTES, MAX_REPORT_QUERY_COUNT } from '../server-managed/report-query.ts'
import { signInAs } from './_managed-accounts.js'
import { changedDuring } from './_managed-db-races.js'
import { repo } from './_managed-repository.js'
import { ask, openDb, routesOf } from './_managed-server.js'
import { insertReport } from './_managed-storage-db.js'
import { readTeamResponse } from './_team-response.js'

async function fixture(t) {
  const db = openDb(t)
  const blobs = new Map(), reads = []
  const sessions = await signInAs(db, { admin: 'admin', manage: 'manage', triage: 'triage', view: 'view', none: 'none' })
  await db.selectRepo({ ...repo, fullName: 'own/repo' }, Date.now())
  for (const [team, security, dependencies] of [['restricted', false, false], ['broad', true, true], ['no-deps', true, false], ['no-security', false, true]]) {
    await db.createTeam(team, team, Date.now())
    await db.setTeamRepo(team, 1, 'app')
    for (const s of Object.values(sessions)) await db.setTeamMember(team, s.userId, { security, dependencies })
  }
  const store = { async get(id) { reads.push(id); await store.afterRead?.(id); return blobs.get(id) } }
  async function seed(id, data, { directory = 'app', ...more } = {}) {
    const body = Buffer.from(typeof data === 'string' ? data : JSON.stringify(data))
    blobs.set(id, body)
    await insertReport(db, id, body, { filename: `${id}.json`, repoId: 1, repoDirectory: directory, uploadedBy: sessions.admin.userId, visible: true, ...more })
  }
  await seed('a', { findings: [
    { id: 'own', file: 'src/a.js' }, { id: 'other', file: 'src/b.js' },
    { id: 'dependent', file: 'node_modules/other/index.js' },
    [{ id: 'row', file: 'src/row.js' }, { id: 'sibling', file: 'node_modules/private/index.js' }],
    { id: 'linked', file: 'src/c.js' }, { id: 'transitive', file: 'src/d.js' },
  ] })
  await seed('b', { type: 'security', findings: [{ id: 'secret', file: 'src/secret.js' }, { id: 'downgraded', file: 'src/okay.js', security: false }] })
  await seed('links', [
    [{ id: 'sibling' }, { id: 'secret' }], [{ id: 'linked' }, { id: 'secret' }],
    [{ id: 'transitive' }, { id: 'unknown' }], [{ id: 'unknown' }, { id: 'linked' }],
    [{ id: 'own' }, { id: 'other' }, { id: 'dependent' }, { id: 'unavailable' }],
    [{ id: 'downgraded' }, { id: 'unavailable' }],
  ])
  // Neither unpublished nor out-of-scope links affect ordinary team answers.
  await seed('private-links', [[{ id: 'own' }, { id: 'secret' }]], { visible: false })
  await seed('foreign-links', [[{ id: 'other' }, { id: 'secret' }]], { directory: 'elsewhere' })
  const routes = routesOf(db, { reportStore: store })
  async function request(path, role = 'triage', method = 'GET', body) {
    const { status, body: sent } = await ask(routes, path, { method, session: sessions[role], body })
    // A team's reports read as its reader reads them, and as they were sent.
    return { status, body: /^\/api\/teams\/[^/]+\/reports(?:\?|$)/u.test(path) ? readTeamResponse(sent) : sent, sent }
  }
  // The user of role `triage` given what `sees` says in `team`, and removed from it.
  const grant = (team, sees) => db.setTeamMember(team, sessions.triage.userId, sees)
  const leave = team => db.removeTeamMember(team, sessions.triage.userId)
  return { db, store, seed, sessions, reads, request, grant, leave }
}
const workspace = (h, team, role) => h.request(`/api/teams/${team}/reports`, role)
const board = h => h.request('/api/teams/broad/reports?lite=1')
const preview = (h, id, role) => h.request(`/api/teams/broad/reports?reportId=${id}`, role)
const reportOf = ({ reports }, id) => reports.find(report => report.id === id)
const ids = report => (report.data.findings ?? report.data.groups).flat().map(f => f.id).toSorted()

test('finding history requires triage or higher and uses the selected team visibility', async t => {
  const h = await fixture(t)
  await h.seed('matrix', { findings: [
    { id: 'plain', file: 'src/plain.js' }, { id: 'security', file: 'src/security.js', security: true },
    { id: 'dependency', file: 'node_modules/third/dep.js' },
    { id: 'both', file: 'node_modules/third/security.js', security: true },
  ] })
  for (const id of ['plain', 'security', 'dependency', 'both']) await h.db.setTriage(id, { fix: `private ${id}` }, h.sessions.admin.userId, 'admin', Date.now())
  const path = (team, id = 'plain') => `/api/reports/matrix/triage/history?team=${team}&finding=${id}`
  for (const role of ['none', 'view']) assert.notEqual((await h.request(path('broad'), role)).status, 200, role)
  for (const role of ['triage', 'manage', 'admin']) assert.equal((await h.request(path('broad'), role)).status, 200, role)
  for (const [team, allowed] of [
    ['restricted', ['plain']], ['no-deps', ['plain', 'security']],
    ['no-security', ['plain', 'dependency']], ['broad', ['plain', 'security', 'dependency', 'both']],
  ]) {
    for (const id of ['plain', 'security', 'dependency', 'both', 'missing']) {
      const result = await h.request(path(team, id))
      assert.equal(result.status, allowed.includes(id) ? 200 : 404, `${team}: ${id}`)
      if (!allowed.includes(id)) assert.equal(JSON.stringify(result.body).includes('private'), false)
    }
  }
  assert.equal((await h.request('/api/reports/matrix/triage/history?finding=plain')).status, 404, 'triage cannot omit team scope')
  assert.equal((await h.request(path('foreign'))).status, 404)
  // Links propagate security restrictions across reports, including transitively.
  for (const id of ['linked', 'transitive', 'row', 'sibling']) {
    assert.equal((await h.request(`/api/reports/a/triage/history?team=restricted&finding=${id}`)).status, 404, id)
  }
})

for (const [change, { report = 'a', id = 'own', team = 'broad', revoke }] of Object.entries({
  security: { report: 'b', id: 'secret', revoke: h => h.grant('broad', { security: false, dependencies: true }) },
  dependencies: { id: 'dependent', revoke: h => h.grant('broad', { security: true, dependencies: false }) },
  role: { revoke: h => h.db.setUserRole(h.sessions.triage.userId, 'view') },
  membership: { revoke: h => h.leave('broad') },
  links: { team: 'restricted', revoke: h => h.seed('revoked-links', [[{ id: 'own' }, { id: 'secret' }]]) },
})) {
  test(`finding history discards an in-flight read after ${change} revocation`, async t => {
    const h = await fixture(t)
    await h.db.setTriage(id, { fix: 'must not leak' }, h.sessions.admin.userId, 'admin', Date.now())
    changedDuring(h.db, 'listTriageHistory', () => revoke(h))
    const result = await h.request(`/api/reports/${report}/triage/history?team=${team}&finding=${id}`)
    assert.equal(result.status, 404)
    assert.equal(JSON.stringify(result.body).includes('must not leak'), false)
  })
}

test('managed catalogs identify Claude Markdown before loading it, and team navigation serves its findings', async t => {
  const h = await fixture(t)
  await h.seed('claude', '# Security finding\n\n---\n**Severity:** high\n', { filename: 'report.md', analyzer: 'claude-security' })
  // Sidebar branding needs no report content: unavailable storage only leaves
  // the team's App classification unknown.
  const get = h.store.get
  h.store.get = id => { h.reads.push(id); return Promise.resolve(null) }
  const catalog = await h.request('/api/teams')
  h.store.get = get
  assert.equal(catalog.status, 200)
  const broad = catalog.body.teams.find(team => team.id === 'broad')
  assert.equal(reportOf(broad, 'claude').analyzer, 'claude-security')
  assert.equal(reportOf(broad, 'a').analyzer, null)
  assert.equal(broad.app, null)
  const loaded = reportOf((await workspace(h, 'broad')).body, 'claude')
  assert.equal(loaded.filename, 'report.md')
  assert.equal(loaded.data.source, 'claude-security')
  assert.equal(loaded.data.findings.length, 1)
})

test('team workspaces use only their own grants and links; security removes rows before dependencies remove components', async t => {
  const h = await fixture(t)
  const restricted = await workspace(h, 'restricted')
  assert.equal(restricted.status, 200)
  assert.deepEqual(restricted.body.reports.map(r => r.id), ['a', 'b', 'links'])
  assert.deepEqual(ids(restricted.body.reports[0]), ['other', 'own'])
  assert.deepEqual(ids(restricted.body.reports[1]), ['downgraded'])
  assert.deepEqual(restricted.body.reports[2].data.links, [['own', 'other']])
  const noSecurity = (await workspace(h, 'no-security')).body.reports
  assert.deepEqual(ids(noSecurity[0]), ['dependent', 'other', 'own'])
  const noDeps = (await workspace(h, 'no-deps')).body.reports
  assert.deepEqual(ids(noDeps[0]), ['linked', 'other', 'own', 'row', 'transitive'])
  assert.equal(noDeps[0].data.findings.flat().find(f => f.id === 'row').isSecurity, true, 'hidden dependency sibling still makes the row security-related')
  assert.deepEqual(noDeps[2].data.links, [['linked', 'secret'], ['own', 'other']])
  assert.equal(ids((await workspace(h, 'broad')).body.reports[0]).length, 7)
  for (const role of ['admin', 'manage']) assert.equal(ids((await workspace(h, 'restricted', role)).body.reports[0]).length, 7, role)
})

test('security removes App findings and the inputs they cite in other reports together', async t => {
  const h = await fixture(t)
  await h.seed('secure-pass', { type: 'security', findings: [{ id: 'secure-answer', revalidate: 'revalidation', revalidateInputs: ['cited'] }] })
  await h.seed('pass', { type: 'correctness', findings: [{ id: 'answer', revalidate: 'revalidation', revalidateInputs: ['secret'] }] })
  await h.seed('cited', { type: 'correctness', findings: [{ id: 'cited', file: 'src/cited.js' }, { id: 'uncited', file: 'src/uncited.js' }] })
  const visible = async team => (await workspace(h, team)).body.reports.filter(r => ['secure-pass', 'pass', 'cited'].includes(r.id)).flatMap(ids)
  assert.deepEqual((await visible('broad')).toSorted(), ['answer', 'cited', 'secure-answer', 'uncited'])
  assert.deepEqual(await visible('no-security'), ['uncited'], 'neither an App answer nor its cited source is left without the other')
})

test('ordinary users cannot fetch individual or arbitrary report batches; invalid teams fail before blob reads', async t => {
  const h = await fixture(t)
  for (const role of ['view', 'triage', 'none']) {
    assert.equal((await h.request('/api/reports/a', role)).status, 403)
    assert.equal((await h.request('/api/reports/query', role, 'POST', { ids: ['a'] })).status, 403)
  }
  assert.equal((await workspace(h, 'missing')).status, 404)
  assert.deepEqual(h.reads, [])
  for (const role of ['admin', 'manage']) assert.equal((await h.request('/api/reports/a', role)).status, 200)
  await h.db.createTeam('empty', 'Empty', Date.now())
  await h.grant('empty', { dependencies: false, security: false })
  assert.deepEqual((await workspace(h, 'empty')).body, { reports: [] })
})

test('triage and comments use the team visible IDs, while annotations remain shared by finding ID', async t => {
  const h = await fixture(t)
  const triage = team => `/api/reports/a/triage?team=${team}`
  assert.equal((await h.request(triage('broad'), 'triage', 'POST', { entries: { own: { color: 'red' }, linked: { color: 'blue' } } })).status, 200)
  assert.deepEqual((await h.request(triage('restricted'))).body.entries, { own: { color: 'red' } })
  assert.equal((await h.request(triage('restricted'), 'triage', 'POST', { entries: { linked: { color: 'red' } } })).status, 404)
  assert.equal((await h.request('/api/reports/a/triage')).status, 404, 'no union-of-teams fallback')
  assert.equal((await h.request('/api/reports/a/triage/history?team=restricted&finding=linked')).status, 404)
  const comment = await h.request('/api/reports/a/comments?team=broad', 'triage', 'POST', { findingId: 'linked', body: 'Hidden discussion' })
  assert.equal(comment.status, 201)
  assert.deepEqual((await h.request('/api/reports/a/comments?team=restricted')).body.comments, [])
  assert.equal((await h.request('/api/reports/a/comments?team=no-deps')).body.comments[0].id, comment.body.comment.id)
})

test('membership, grants, links and report changes during storage reads reject the complete workspace', async t => {
  for (const [name, change] of Object.entries({
    membership: h => h.leave('restricted'),
    permission: h => h.grant('restricted', { dependencies: true, security: true }),
    links: h => h.seed('new-links', [[{ id: 'other' }, { id: 'secret' }]]),
  })) {
    const h = await fixture(t)
    h.store.afterRead = async () => { h.store.afterRead = null; await change(h) }
    assert.equal((await workspace(h, 'restricted')).status, 404, name)
  }
})

test('warm annotation authorization invalidates when team links change, without splitting triage state', async t => {
  const h = await fixture(t)
  await h.db.setTriageEntries([['own', { color: 'red' }]], h.sessions.admin.userId, 'admin', Date.now(), 'a')
  await workspace(h, 'restricted')
  h.reads.length = 0
  assert.deepEqual((await h.request('/api/reports/a/triage?team=restricted')).body.entries, { own: { color: 'red' } })
  assert.deepEqual(h.reads, [], 'reuse only a matching workspace visibility snapshot')
  await h.seed('new-links', [[{ id: 'own' }, { id: 'secret' }]])
  assert.deepEqual((await h.request('/api/reports/a/triage?team=restricted')).body.entries, {})
  assert.deepEqual((await h.request('/api/reports/a/triage?team=broad')).body.entries, { own: { color: 'red' } })
})

test('team response cache reuses immutable content and invalidates on permission changes', async t => {
  const h = await fixture(t)
  const first = await workspace(h, 'broad')
  const reads = h.reads.length
  assert.deepEqual(await workspace(h, 'broad'), first)
  assert.equal(h.reads.length, reads, 'repeat navigation reads no report blobs')
  await h.grant('broad', { dependencies: false, security: false })
  const changed = await workspace(h, 'broad')
  assert.equal(changed.status, 200)
  assert.ok(h.reads.length > reads)
  assert.equal(ids(changed.body.reports[0]).includes('dependent'), false)
  assert.equal(ids(changed.body.reports[1]).includes('secret'), false)
})

test('warm encoded team responses recheck access before sending cached findings', async t => {
  const h = await fixture(t)
  assert.equal((await workspace(h, 'broad')).status, 200)
  const reads = h.reads.length
  changedDuring(h.db, 'getTeamReportAccessSnapshot', () => h.leave('broad'))
  const result = await workspace(h, 'broad')
  assert.equal(result.status, 404)
  assert.equal(result.body.reports, undefined)
  assert.equal(h.reads.length, reads, 'the rejected response came from the warm cache')
})

test('team report loads overlap remote reads while retaining stable output order', async t => {
  const gate = Promise.withResolvers(), h = await fixture(t)
  let active = 0, maximum = 0
  h.store.afterRead = async () => {
    active++; maximum = Math.max(maximum, active)
    if (active === 3) gate.resolve()
    await gate.promise
    active--
  }
  const response = await workspace(h, 'broad')
  assert.equal(response.status, 200)
  assert.equal(maximum, 3)
  assert.deepEqual(response.body.reports.map(report => report.id), ['a', 'b', 'links'])
})

test('concurrent team opens share one load, and a failed load remains retryable', async t => {
  const h = await fixture(t)
  h.store.afterRead = () => new Promise(resolve => { setTimeout(resolve, 10) })
  const [a, b] = await Promise.all([workspace(h, 'broad'), workspace(h, 'broad')])
  assert.deepEqual(a, b)
  assert.equal(a.status, 200)
  assert.equal(h.reads.length, 3)
  h.store.afterRead = () => { throw new Error('temporary storage failure') }
  assert.equal((await workspace(h, 'restricted')).status, 500)
  h.store.afterRead = undefined
  assert.equal((await workspace(h, 'restricted')).status, 200)
})

test('team annotation batches match report reads and preserve per-report permissions', async t => {
  const h = await fixture(t)
  for (const id of ['own', 'other', 'dependent', 'secret', 'linked', 'downgraded']) {
    await h.db.setTriage(id, { color: 'red' }, h.sessions.admin.userId, 'admin', 1)
    await h.db.createComment({ findingId: id, body: id, authorId: h.sessions.admin.userId, authorLogin: 'admin' }, 1)
  }
  for (const role of ['view', 'triage', 'manage', 'admin']) {
    for (const team of ['restricted', 'broad']) {
      const batch = await h.request(`/api/teams/${team}/annotations`, role)
      assert.equal(batch.status, 200)
      assert.equal(Object.hasOwn(batch.body.reports, 'foreign-links'), false)
      const allowedIds = new Set(Object.values(batch.body.reports).flat())
      assert.ok(Object.keys(batch.body.entries).every(id => allowedIds.has(id)))
      assert.ok(batch.body.comments.every(comment => allowedIds.has(comment.findingId)))
      for (const report of ['a', 'b']) {
        const triage = await h.request(`/api/reports/${report}/triage?team=${team}`, role)
        const comments = await h.request(`/api/reports/${report}/comments?team=${team}`, role)
        const allowed = new Set(batch.body.reports[report])
        const entries = Object.fromEntries(Object.entries(batch.body.entries).filter(([id]) => allowed.has(id)))
        const visibleComments = batch.body.comments.filter(comment => allowed.has(comment.findingId))
        assert.deepEqual({ entries, comments: visibleComments }, { entries: triage.body.entries, comments: comments.body.comments }, `${role}/${team}/${report}`)
        const focused = await h.request(`/api/teams/${team}/annotations?reportId=${report}`, role)
        assert.equal(focused.status, 200)
        assert.match(focused.body.revision, /^[\w-]{43}$/u)
        assert.deepEqual(focused.body, { reports: { [report]: batch.body.reports[report] }, entries, comments: visibleComments, issues: {}, revision: focused.body.revision }, `focused ${role}/${team}/${report}`)
      }
    }
  }
  for (const [role, status] of [['none', 403], ['missing', 401]]) {
    assert.equal((await h.request('/api/teams/broad/annotations', role)).status, status)
  }
  assert.equal((await h.request('/api/teams/missing/annotations')).status, 404)
  assert.equal((await h.request('/api/teams/broad/annotations', 'triage', 'POST', {})).status, 405)
  for (const report of ['missing', 'private-links', 'foreign-links', '']) {
    assert.equal((await h.request(`/api/teams/broad/annotations?reportId=${report}`)).status, 404)
  }
})

for (const focused of [false, true]) {
  for (const [name, change] of Object.entries({
    role: h => h.db.setUserRole(h.sessions.triage.userId, 'none'),
    membership: h => h.leave('broad'),
    permission: h => h.grant('broad', { dependencies: false, security: false }),
    publication: h => h.db.setReportVisible('a', false),
  })) {
    test(`${focused ? 'focused' : 'team'} annotations discard a batch after a concurrent ${name} change`, async t => {
      const h = await fixture(t)
      await h.db.setTriage('own', { fix: 'private value' }, null, null, 1)
      changedDuring(h.db, 'getAnnotations', () => change(h))
      const result = await h.request(`/api/teams/broad/annotations${focused ? '?reportId=a' : ''}`)
      assert.equal(result.status, 404)
      assert.equal(JSON.stringify(result.body).includes('private value'), false)
    })
  }
}

test('focused annotations query only findings visible in the selected report', async t => {
  const h = await fixture(t)
  await h.db.setTriage('own', { color: 'blue' }, null, null, 1)
  for (let i = 0; i < 100; i++) await h.db.createComment({ findingId: 'secret', body: 'unrelated', authorId: null, authorLogin: null }, i)
  let queried
  changedDuring(h.db, 'getAnnotations', findingIds => { queried = findingIds })
  const response = await h.request('/api/teams/restricted/annotations?reportId=a')
  assert.equal(response.status, 200)
  assert.ok(queried.includes('own'))
  for (const id of ['secret', 'downgraded', 'linked', 'transitive', 'dependent']) assert.equal(queried.includes(id), false, id)
  assert.deepEqual(response.body, { reports: { a: ['own'] }, entries: { own: { color: 'blue' } }, comments: [], issues: {}, revision: response.body.revision })
})

test('repeated scans serialize shared annotations once instead of once per report', async t => {
  const h = await fixture(t)
  const commentCount = 32, reportCount = 128
  for (let i = 0; i < reportCount; i++) await h.seed(`repeat-${i}`, { findings: [{ id: 'shared', file: 'src/shared.js' }] })
  await h.db.setTriage('shared', { fix: 'x'.repeat(4096) }, null, null, 1)
  for (let i = 0; i < commentCount; i++) await h.db.createComment({ findingId: 'shared', body: 'x'.repeat(1024), authorId: null, authorLogin: null }, i)
  const response = await h.request('/api/teams/broad/annotations')
  assert.equal(response.status, 200)
  assert.ok(Buffer.byteLength(JSON.stringify(response.body)) < 64 * 1024, 'annotation bodies must not grow with the number of repeated scans')
  assert.equal(response.body.comments.length, commentCount)
  assert.deepEqual(Object.keys(response.body.entries), ['shared'])
  for (let i = 0; i < reportCount; i++) assert.deepEqual(response.body.reports[`repeat-${i}`], ['shared'])
})

test('hidden reports stay individually accessible without joining team findings, links or annotations', async t => {
  const h = await fixture(t)
  await h.seed('draft', { findings: [{ id: 'draft-finding', file: 'src/draft.js' }] }, { visible: false })
  await h.db.setTriage('draft-finding', { color: 'red' }, null, 'admin', 1)
  for (const role of ['admin', 'manage']) {
    const catalog = await h.request('/api/teams', role)
    assert.equal(reportOf(catalog.body.teams.find(team => team.id === 'broad'), 'draft').visible, false)
    const combined = await workspace(h, 'broad', role)
    assert.equal(combined.status, 200)
    assert.deepEqual(combined.body.reports.map(r => r.id), ['a', 'b', 'links'])
    assert.equal(combined.body.reports[0].data.findings.flat().find(f => f.id === 'own').isSecurity, false, 'hidden links do not classify published findings')
    const annotations = await h.request('/api/teams/broad/annotations', role)
    assert.equal(annotations.body.entries['draft-finding'], undefined)
    assert.equal(annotations.body.reports.draft, undefined)
    const selected = await preview(h, 'draft', role)
    assert.equal(selected.status, 200)
    assert.deepEqual(selected.body.reports.map(r => r.id), ['draft'], 'the selected draft loads independently of the published workspace')
    const focused = await h.request('/api/teams/broad/annotations?reportId=draft', role)
    assert.equal(focused.status, 200)
    assert.deepEqual(focused.body.reports, { draft: ['draft-finding'] })
    assert.deepEqual(focused.body.entries['draft-finding'], { color: 'red' })
    assert.equal((await h.request('/api/reports/draft', role)).status, 200)
    assert.equal((await preview(h, 'foreign-links', role)).status, 404)
  }
  for (const role of ['view', 'triage']) {
    assert.equal((await preview(h, 'draft', role)).status, 404)
    assert.equal((await h.request('/api/teams/broad/annotations?reportId=draft', role)).status, 404)
  }
  await h.db.setReportVisible('draft', true)
  assert.ok((await workspace(h, 'broad', 'manage')).body.reports.some(r => r.id === 'draft'))
  await h.db.setReportVisible('draft', false)
  assert.ok(!(await workspace(h, 'broad', 'manage')).body.reports.some(r => r.id === 'draft'))
})

for (const limit of ['count', 'bytes']) {
  test(`a hidden report opens independently when published team content reaches the ${limit} limit`, async t => {
    const h = await fixture(t)
    const published = (await h.db.listReports()).filter(r => r.visible && r.repoDirectory === 'app')
    if (limit === 'count') {
      for (let i = published.length; i < MAX_REPORT_QUERY_COUNT; i++) await h.seed(`padding-${i}`, { findings: [] })
    } else {
      // Exercise stored-size admission without allocating a gigabyte fixture.
      await h.seed('padding', { findings: [] }, { byteSize: MAX_REPORT_QUERY_BYTES - published.reduce((sum, r) => sum + r.byteSize, 0) })
    }
    await h.seed('draft', { findings: [{ id: 'draft-finding', file: 'src/draft.js' }] }, { visible: false })
    for (const role of ['admin', 'manage']) {
      assert.equal((await workspace(h, 'broad', role)).status, 200, 'the published workspace itself is valid')
      h.reads.length = 0
      const focused = await preview(h, 'draft', role)
      assert.equal(focused.status, 200, 'individual hidden content has independent capacity')
      assert.deepEqual(focused.body.reports.map(r => r.id), ['draft'])
      // A manager's snapshot of the preview matches the admin's: one build serves both.
      assert.deepEqual(h.reads, role === 'admin' ? ['draft'] : [], 'preview does not download published reports')
    }
    await h.seed('oversized-draft', { findings: [] }, { visible: false, byteSize: MAX_REPORT_QUERY_BYTES + 1 })
    assert.equal((await preview(h, 'oversized-draft', 'manage')).status, 413, 'the individual response is still bounded')
  })
}

test('individual hidden links retain their references without loading published reports', async t => {
  const h = await fixture(t)
  h.store.afterRead = id => assert.equal(id, 'private-links')
  const focused = await preview(h, 'private-links', 'manage')
  assert.equal(focused.status, 200)
  assert.deepEqual(focused.body.reports.map(r => r.id), ['private-links'])
  assert.deepEqual(focused.body.reports[0].data.links, [['own', 'secret']])
})

test('publication changes reject an in-flight individual preview', async t => {
  const h = await fixture(t)
  h.store.afterRead = async id => { if (id === 'private-links') await h.db.setReportVisible(id, true) }
  const focused = await preview(h, 'private-links', 'manage')
  assert.equal(focused.status, 404)
})

test('a team\'s reports tell their trees\' files and the dependency directory they name, the trees asked for apart under the same access', async t => {
  const h = await fixture(t)
  const tree = { 'src/a.js': { imports: ['vendor/lib/x.js'], size: 10, fileHash: 'f', treeHash: 't' }, 'vendor/lib/x.js': { imports: [] } }
  await h.seed('treed', { findings: [{ id: 'treed-own', file: 'src/a.js' }], tree })
  await h.seed('hidden-treed', { findings: [{ id: 'hidden-own', file: 'src/h.js' }], tree: { 'src/h.js': {} } }, { visible: false })
  const reports = await workspace(h, 'broad')
  assert.equal(reports.status, 200)
  const treed = reportOf(reports.body, 'treed').data
  assert.equal(Object.hasOwn(treed, 'tree'), false, 'the tree is not sent with its report')
  assert.equal(treed.treeFiles, 2)
  assert.equal(treed.treeDependencies, 'vendor')
  assert.ok(reports.body.reports.every(report => !Object.hasOwn(report.data, 'tree')))
  assert.equal(Object.hasOwn(reportOf(reports.body, 'a').data, 'treeFiles'), false, 'a report without one tells none')
  const reads = h.reads.length
  const trees = await h.request('/api/teams/broad/trees')
  assert.equal(trees.status, 200)
  const sent = { 'src/a.js': { imports: ['vendor/lib/x.js'], size: 10, fileHash: 'f' }, 'vendor/lib/x.js': { imports: [] } }
  assert.deepEqual(trees.body, { trees: { treed: sent } }, 'each file\'s, without the hash of its tree')
  assert.equal(h.reads.length, reads, 'built with its reports, and kept with them')
  // A restricted team's reports keep their tree as they keep their report.
  assert.deepEqual((await h.request('/api/teams/restricted/trees')).body, { trees: { treed: sent } })
  const hidden = await h.request('/api/teams/broad/trees?reportId=hidden-treed', 'admin')
  assert.deepEqual(Object.keys(hidden.body.trees), ['hidden-treed'])
  for (const [path, role] of [
    ['/api/teams/broad/trees?reportId=hidden-treed', 'triage'], ['/api/teams/broad/trees', 'none'], ['/api/teams/broad/trees', 'missing'],
    ['/api/teams/missing/trees', 'triage'], ['/api/teams/broad/trees?reportId=missing', 'admin'],
  ]) {
    assert.equal((await h.request(path, role)).status, (await h.request(path.replace('/trees', '/reports'), role)).status, `${role} ${path}`)
  }
  assert.equal((await h.request('/api/teams/broad/trees', 'triage', 'POST', {})).status, 405)
})

test('a team\'s board reports send its findings without their detail, an untitled one named by its description\'s first line; neither sends a finding\'s tree hash, and each sends a package or repository once', async t => {
  const h = await fixture(t)
  const detail = { evidence: [{ file: 'src/a.js', line: 1, text: 'x'.repeat(64) }], impact: 'i', reproduction: 'r', recommendation: 'fix it',
    confidenceReason: 'c', revalidateVerdict: 'v', revalidateRecommendation: 'rr', severityReason: 'sr', fileHash: 'f', exportName: 'run', methodName: 'go',
    commitHash: 'abc', auditedCommit: 'def', detectedAt: 'd', committedAt: 'c', dateCreated: '2026-08-21', status: 'Open', branch: 'master',
    pocStatus: 'p', parent: 'v', slug: 's', reportPath: 'r.md', category: 'cat', discoveredIn: 'x', effort: 'xhigh', exportsMode: 'list' }
  // Read by nothing: in neither.
  const unread = { treeHash: 't', _idBasis: { row: 'raw' }, think: true, reportRepo: 'own/repo' }
  const shared = { package: { npm: { name: 'x' } }, repo: { github: 'own/repo' } }
  await h.seed('detailed', { think: true, reportRepo: 'own/repo', findings: [
    { id: 'titled', file: 'src/a.js', line: 3, severity: 'high', title: 'Titled', description: 'Long\nbody', revalidate: 'confirmed', model: 'm', type: 'security', priority: 'P1', ...shared, ...detail, ...unread },
    [{ id: 'untitled', file: 'src/b.js', severity: 'low', description: '\nFirst line\nmore', ...shared, ...unread }, { id: 'bare', file: 'src/c.js' }],
  ] })
  const reads = h.reads.length
  const [full, lite] = await Promise.all([workspace(h, 'broad'), board(h)])
  assert.equal(lite.status, 200)
  assert.deepEqual(h.reads.slice(reads).filter(id => id === 'detailed'), ['detailed'], 'both answered by one build of the workspace')
  const sent = response => reportOf(response.body, 'detailed').data
  for (const response of [full, lite]) {
    const { values, keys, reports } = response.sent
    const [first, [second]] = reportOf(response.sent, 'detailed').data.findings
    const told = (finding, field) => finding[keys[finding[0]].indexOf(field) + 1]
    assert.deepEqual([told(first, 'package'), told(second, 'package')], [0, 0], 'a package sent once, its findings telling its index')
    assert.deepEqual(values.package, [shared.package])
    assert.ok(reports.every(report => Number.isInteger(report.repo)) && values.repo.some(({ directory }) => directory === 'app'), 'a report\'s own repository sent once with its findings\'')
  }
  const findings = response => sent(response).findings
  const [titled, [untitled, bare]] = findings(lite)
  assert.deepEqual(titled, { id: 'titled', file: 'src/a.js', line: 3, severity: 'high', title: 'Titled', revalidate: 'confirmed', model: 'm', type: 'security',
    priority: 'P1', ...shared, isSecurity: true }, 'what the board sorts, filters and draws by stays')
  assert.deepEqual(untitled, { id: 'untitled', file: 'src/b.js', severity: 'low', description: 'First line', ...shared, isSecurity: false })
  assert.deepEqual(bare, { id: 'bare', file: 'src/c.js', isSecurity: false })
  const [wholeTitled, [wholeUntitled]] = findings(full)
  assert.deepEqual(wholeTitled, { id: 'titled', file: 'src/a.js', line: 3, severity: 'high', title: 'Titled', description: 'Long\nbody', revalidate: 'confirmed',
    model: 'm', type: 'security', priority: 'P1', ...shared, ...detail, isSecurity: true })
  assert.equal(wholeUntitled.description, '\nFirst line\nmore')
  assert.deepEqual(Object.keys(unread).filter(key => Object.hasOwn(wholeUntitled, key)), [])
  for (const response of [full, lite]) assert.deepEqual(['think', 'reportRepo'].filter(key => Object.hasOwn(sent(response), key)), [])
  assert.deepEqual(lite.body.links, full.body.links)
  assert.equal(Object.hasOwn(lite.body, 'folded'), false, 'no row left out')
  assert.deepEqual(lite.body.reports.map(report => report.id), full.body.reports.map(report => report.id))
  for (const [path, role] of [['/api/teams/broad/reports?lite=1', 'none'], ['/api/teams/broad/reports?lite=1', 'missing'], ['/api/teams/missing/reports?lite=1', 'triage']]) {
    assert.equal((await h.request(path, role)).status, (await h.request(path.replace('?lite=1', ''), role)).status, `${role} ${path}`)
  }
})

test('a team opening in App mode sends its board of a row the revalidation pass speaks for its row alone, telling so; one where a copy contradicts the pass, every row', async t => {
  const h = await fixture(t)
  const pass = { id: 'pass', file: 'src/a.js', isApp: true, revalidate: 'revalidation', title: 'App', revalidateInputs: ['input'] }
  await h.seed('revalidated', { findings: [[pass, { id: 'input', file: 'src/a.js', revalidate: 'partial', title: 'Source' }], { id: 'alone', file: 'src/b.js', revalidate: 'refuted' }] })
  const rows = (response, id = 'revalidated') => reportOf(response.body, id).data.findings.map(entry => [entry].flat().map(f => f.id))
  const [full, lite] = await Promise.all([workspace(h, 'broad'), board(h)])
  assert.deepEqual([rows(lite), lite.body.folded, lite.body.lens], [[['pass'], ['alone']], 'rows', { drop: true, detail: true, upstream: true }])
  assert.deepEqual(rows(full), [['pass', 'input'], ['alone']], 'the whole reports keep the rows beneath it')
  assert.deepEqual(['folded', 'lens'].filter(key => Object.hasOwn(full.body, key)), [])
  assert.deepEqual(lite.body.links, full.body.links)
  await h.seed('contradicting', { findings: [[pass, { id: 'input', file: 'src/a.js', revalidate: 'refuted' }]] })
  const contradicted = await board(h)
  assert.deepEqual([rows(contradicted), rows(contradicted, 'contradicting'), Object.hasOwn(contradicted.body, 'folded')],
    [[['pass', 'input'], ['alone']], [['pass', 'input']], false])
})
