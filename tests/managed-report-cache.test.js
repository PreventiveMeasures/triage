import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { fetchReport, fetchReports, fetchTeamReports, fetchTeamTrees } from '../ui/managed/report-data.js'
import { managedAppState, resetManagedAppState, setManagedAppSession, setManagedReportCatalog } from '../ui/managed/state.js'

const content = id => ({ data: { findings: [{ id }] }, repo: { github: 'org/repo', directory: '' } })
// The answer to a query of several reports, and the ids `calls`'s nth asked for.
const batch = ids => Response.json({ reports: ids.map(id => ({ id, ...content(id) })) })
const askedFor = (calls, n) => JSON.parse(calls.mock.calls[n].arguments[1].body).ids
const session = { id: 'viewer', role: 'view' }
beforeEach(t => {
  resetManagedAppState()
  setManagedAppSession(session)
  t.mock.method(managedAppState, 'notify', () => {})
})

function network(t) {
  return t.mock.method(globalThis, 'fetch', (url, options) => {
    assert.equal(options.credentials, 'same-origin')
    if (url === '/api/reports/query') {
      assert.equal(options.method, 'POST')
      return Promise.resolve(batch(JSON.parse(options.body).ids))
    }
    return Promise.resolve(Response.json(content(decodeURIComponent(url.slice('/api/reports/'.length)))))
  })
}

// The network's requests, answered by hand: `asked` waits for the nth.
function heldNetwork(t) {
  const answers = []
  const calls = t.mock.method(globalThis, 'fetch', () => new Promise(done => { answers.push(done) }))
  const asked = async count => {
    for (let turn = 0; turn < 50 && answers.length < count; turn++) await setImmediate()
    assert.equal(answers.length, count)
    return JSON.parse(calls.mock.calls[count - 1].arguments[1].body).ids
  }
  const answer = (at, ids, as = '') => answers[at](Response.json({ reports: ids.map(id => ({ id, ...content(id + as) })) }))
  return { answers, calls, asked, answer }
}

// A network answering nothing until told what.
function stalled(t) {
  const { promise, resolve } = Promise.withResolvers()
  return { calls: t.mock.method(globalThis, 'fetch', () => promise), resolve }
}

test('identical individual report queries reuse completed content without persisting it', async t => {
  const calls = network(t)
  assert.deepEqual(await fetchReport('a'), content('a'))
  assert.deepEqual(await fetchReport('a'), content('a'))
  assert.equal(calls.mock.callCount(), 1)
  assert.equal(calls.mock.calls[0].arguments[0], '/api/reports/a')
  setManagedAppSession({ ...session, csrfToken: 'rotated' })
  await fetchReport('a')
  assert.equal(calls.mock.callCount(), 1, 'token rotation keeps the same account cache')
})

test('workspace queries batch all missing reports and share results with individual navigation', async t => {
  const calls = network(t)
  assert.deepEqual(await fetchReports(['b', 'a', 'b']), [content('b'), content('a'), content('b')])
  assert.equal(calls.mock.callCount(), 1)
  assert.deepEqual(askedFor(calls, 0), ['a', 'b'])
  await fetchReport('a')
  await fetchReports(['a', 'b'])
  assert.equal(calls.mock.callCount(), 1)
  await fetchReports(['a', 'b', 'c', 'd'])
  assert.equal(calls.mock.callCount(), 2)
  assert.deepEqual(askedFor(calls, 1), ['c', 'd'])
  assert.deepEqual(await fetchReports([]), [])
  assert.equal(calls.mock.callCount(), 2)
})

test('overlapping workspace and report clicks share in-flight requests', async t => {
  const { calls, resolve } = stalled(t)
  const workspace = fetchReports(['a', 'b'])
  const repeated = fetchReports(['b', 'a'])
  const report = fetchReport('b')
  assert.equal(calls.mock.callCount(), 1)
  resolve(batch(['a', 'b']))
  assert.deepEqual(await workspace, [content('a'), content('b')])
  assert.deepEqual(await repeated, [content('b'), content('a')])
  assert.deepEqual(await report, content('b'))
})

test('a pending individual read is excluded from a concurrent workspace batch', async t => {
  const { promise, resolve } = Promise.withResolvers()
  const calls = t.mock.method(globalThis, 'fetch', (url, options) => url === '/api/reports/a' ? promise : Promise.resolve(batch(JSON.parse(options.body).ids)))
  const report = fetchReport('a')
  const workspace = fetchReports(['a', 'b'])
  assert.deepEqual(askedFor(calls, 1), ['b'])
  resolve(Response.json(content('a')))
  await report
  assert.deepEqual(await workspace, [content('a'), content('b')])
})

test('failed or incomplete responses are not cached and can be retried', async t => {
  let response = new Response(null, { status: 503 })
  const calls = t.mock.method(globalThis, 'fetch', () => Promise.resolve(response))
  assert.equal(await fetchReport('a'), null)
  response = Response.json(content('a'))
  assert.deepEqual(await fetchReport('a'), content('a'))
  response = batch(['b'])
  assert.equal(await fetchReports(['b', 'c']), null)
  response = batch(['b', 'c'])
  assert.deepEqual(await fetchReports(['b', 'c']), [content('b'), content('c')])
  assert.equal(calls.mock.callCount(), 4)
})

test('role/account changes, logout, mode resets and report mutations discard cached content', async t => {
  const calls = network(t)
  for (const change of [
    () => setManagedAppSession({ ...session, role: 'triage' }),
    () => setManagedAppSession({ id: 'other', role: 'triage' }),
    () => setManagedAppSession(null),
    () => resetManagedAppState(),
    () => managedAppState.invalidate(['reports']),
  ]) {
    await fetchReport('a')
    const before = calls.mock.callCount()
    change()
    await fetchReport('a')
    assert.equal(calls.mock.callCount(), before + 1)
  }
})

test('late responses cannot restore content after session reset or report invalidation', async t => {
  for (const reset of [resetManagedAppState, () => managedAppState.invalidate(['reports'])]) {
    const { calls, asked, answer } = heldNetwork(t)
    const loading = fetchReports(['a', 'b'])
    reset()
    assert.equal(calls.mock.calls[0].arguments[1].signal.aborted, true)
    answer(0, ['a', 'b'])
    if (reset === resetManagedAppState) {
      assert.equal(await loading, null)
      assert.equal(managedAppState.resources.size, 0)
    } else {
      assert.deepEqual(await asked(2), ['a', 'b'])
      for (const id of ['a', 'b']) assert.equal(managedAppState.read(`reports:content:${id}`), undefined)
      answer(1, ['a', 'b'], '-now')
      assert.deepEqual(await loading, [content('a-now'), content('b-now')])
    }
    calls.mock.restore()
  }
})

const catalog = (a = 'a-v1', b = 'b-v1') => [{ id: 'team', reports: [
  { id: 'a', cacheKey: a }, { id: 'b', cacheKey: b },
] }]

test('unchanged refreshed catalogs preserve content while changed access/assignment versions refetch only affected reports', async t => {
  const calls = network(t)
  setManagedReportCatalog(catalog())
  await fetchReports(['a', 'b'])
  assert.deepEqual([...setManagedReportCatalog(catalog())], [])
  await fetchReports(['b', 'a'])
  assert.equal(calls.mock.callCount(), 1)
  assert.deepEqual([...setManagedReportCatalog(catalog('a-new-grant'))], ['team:team', 'a'])
  await fetchReports(['a', 'b'])
  assert.equal(calls.mock.callCount(), 2)
  assert.deepEqual(askedFor(calls, 1), ['a'])
  setManagedReportCatalog(catalog('a-new-grant', 'b-new-repository'))
  await fetchReport('b')
  assert.equal(calls.mock.callCount(), 3)
  assert.deepEqual([...setManagedReportCatalog([])].toSorted(), ['a', 'b', 'team:team'])
  assert.equal(managedAppState.read('reports:content:a'), undefined)
  assert.equal(managedAppState.read('reports:content:b'), undefined)
})

test('catalog versions include every team membership independent of ordering', async t => {
  const calls = network(t)
  const teams = [...catalog(), { id: 'other-team', reports: [{ id: 'a', cacheKey: 'other-grant' }] }]
  setManagedReportCatalog(teams)
  await fetchReport('a')
  assert.deepEqual([...setManagedReportCatalog(teams.toReversed())], [])
  await fetchReport('a')
  assert.equal(calls.mock.callCount(), 1)
  assert.deepEqual([...setManagedReportCatalog(catalog())], ['team:other-team', 'a'], 'revoking one membership invalidates shared findings')
  await fetchReport('a')
  assert.equal(calls.mock.callCount(), 2)
})

test('a refreshed catalog drops older in-flight report content before it can restore revoked findings', async t => {
  setManagedReportCatalog(catalog())
  const { answers, calls, asked, answer } = heldNetwork(t)
  const loading = fetchReports(['a', 'b'])
  setManagedReportCatalog(catalog('a-revoked'))
  answer(0, ['a', 'b'])
  assert.deepEqual(await asked(2), ['a'], 'asked again under what is granted now')
  assert.equal(managedAppState.read('reports:content:a'), undefined)
  answers[1](new Response(null, { status: 404 }))
  assert.equal(await loading, null)
  assert.equal(managedAppState.read('reports:content:a'), undefined)
  assert.equal(calls.mock.callCount(), 2)
})

test('a report in no team, dropped by every refresh of theirs, is asked again alone, the others kept', async t => {
  setManagedReportCatalog(catalog())
  const { calls, asked, answer } = heldNetwork(t)
  const loading = fetchReports(['a-lone', 'b'])
  setManagedReportCatalog(catalog())
  assert.equal(calls.mock.calls[0].arguments[1].signal.aborted, false)
  answer(0, ['a-lone', 'b'], '-first')
  assert.deepEqual(await asked(2), ['a-lone'])
  answer(1, ['a-lone'], '-second')
  assert.deepEqual(await loading, [content('a-lone-second'), content('b-first')])
  assert.equal(calls.mock.callCount(), 2)
})

test('team workspaces share in-flight and completed requests only within the same team, and cache only in memory', async t => {
  const calls = t.mock.method(globalThis, 'fetch', url => {
    const team = url.split('/')[3]
    return Promise.resolve(Response.json({ reports: [{ id: 'shared', filename: 'shared.json', ...content(team) }] }))
  })
  setManagedReportCatalog([{ id: 'a', reports: [{ id: 'shared', cacheKey: 'restricted' }] }, { id: 'b', reports: [{ id: 'shared', cacheKey: 'full' }] }])
  const [first, again, other] = await Promise.all([fetchTeamReports('a'), fetchTeamReports('a'), fetchTeamReports('b')])
  assert.strictEqual(first, again)
  assert.equal(first[0].data.findings[0].id, 'a')
  assert.equal(other[0].data.findings[0].id, 'b')
  assert.equal(calls.mock.callCount(), 2)
  assert.strictEqual(await fetchTeamReports('a'), first)
  setManagedReportCatalog([{ id: 'a', reports: [{ id: 'shared', cacheKey: 'changed' }] }, { id: 'b', reports: [{ id: 'shared', cacheKey: 'full' }] }])
  assert.strictEqual(await fetchTeamReports('b'), other)
  assert.notStrictEqual(await fetchTeamReports('a'), first)
  assert.equal(calls.mock.callCount(), 3)
  setManagedAppSession({ id: 'different-user', role: 'view' })
  assert.notStrictEqual(await fetchTeamReports('b'), other)
})

test('a changed links report invalidates the whole team response and cancels its stale in-flight load', async t => {
  setManagedReportCatalog([{ id: 'a', reports: [{ id: 'links', cacheKey: 'v1' }] }])
  const { resolve } = stalled(t)
  const loading = fetchTeamReports('a')
  setManagedReportCatalog([{ id: 'a', reports: [{ id: 'links', cacheKey: 'v2' }] }])
  resolve(Response.json({ reports: [{ id: 'links', filename: 'links.json', data: { source: 'links', findings: [], links: [] }, repo: { github: null, directory: '' } }] }))
  assert.equal(await loading, null)
  assert.equal(managedAppState.read('reports:content:team:a'), undefined)
})

test('hidden individual responses never populate team aggregates and publication invalidates both', async t => {
  const calls = t.mock.method(globalThis, 'fetch', url => Promise.resolve(Response.json({ reports: [
    { id: url.includes('?reportId=') ? 'hidden' : 'published', filename: 'scan.json', ...content(url) },
  ] })))
  const visibilityCatalog = visible => [{ id: 'team', reports: [{ id: 'published' }, { id: 'hidden', visible }] }]
  setManagedReportCatalog(visibilityCatalog(false))
  const aggregate = await fetchTeamReports('team')
  const focused = await fetchTeamReports('team', { reportId: 'hidden' })
  assert.equal(focused[0].id, 'hidden')
  assert.strictEqual(await fetchTeamReports('team'), aggregate)
  assert.strictEqual(await fetchTeamReports('team', { reportId: 'hidden' }), focused)
  assert.equal(calls.mock.callCount(), 2)
  setManagedReportCatalog(visibilityCatalog(true))
  assert.notStrictEqual(await fetchTeamReports('team'), aggregate)
  assert.notStrictEqual(await fetchTeamReports('team', { reportId: 'hidden' }), focused)
  assert.equal(calls.mock.callCount(), 4)
})

const teamCatalog = cacheKey => [{ id: 'team', reports: [{ id: 'report', cacheKey }] }]

test('a team\'s trees are kept with its reports: a catalog refresh leaving the team as it was keeps them, even loading; one changing it drops them', async t => {
  setManagedReportCatalog(teamCatalog('v1'))
  const pending = Promise.withResolvers()
  const calls = t.mock.method(globalThis, 'fetch', url => {
    assert.equal(url, '/api/teams/team/trees')
    return pending.promise
  })
  const loading = fetchTeamTrees('team')
  setManagedReportCatalog(teamCatalog('v1'))
  pending.resolve(Response.json({ trees: { report: { 'src/a.js': {} } } }))
  const trees = await loading
  assert.deepEqual([...trees.keys()], ['report'], 'an unchanged catalog does not cancel the load')
  assert.strictEqual(await fetchTeamTrees('team'), trees)
  assert.equal(calls.mock.callCount(), 1)
  setManagedReportCatalog(teamCatalog('v2'))
  calls.mock.mockImplementation(() => Promise.resolve(Response.json({ trees: {} })))
  assert.notStrictEqual(await fetchTeamTrees('team'), trees)
  assert.equal(calls.mock.callCount(), 2)
})

test('a team\'s board reports and its whole ones are asked for and kept apart, under the team', async t => {
  setManagedReportCatalog(teamCatalog('v1'))
  const priorities = [], urls = []
  t.mock.method(globalThis, 'fetch', (url, { priority }) => {
    urls.push(url)
    priorities.push(priority)
    return Promise.resolve(Response.json({ reports: [{ id: 'report', filename: 'r.json', ...content(url.includes('lite') ? 'lite' : 'whole') }] }))
  })
  const [lite, whole] = await Promise.all([fetchTeamReports('team', { lite: true }), fetchTeamReports('team', { priority: 'low' })])
  assert.deepEqual(urls, ['/api/teams/team/reports?lite=1', '/api/teams/team/reports'])
  assert.deepEqual(priorities, [undefined, 'low'], 'the whole ones give way where asked to')
  assert.deepEqual([lite[0].data.findings[0].id, whole[0].data.findings[0].id], ['lite', 'whole'])
  assert.strictEqual(await fetchTeamReports('team', { lite: true }), lite)
  await fetchTeamReports('team', { reportId: 'report', lite: true })
  assert.equal(urls.at(-1), '/api/teams/team/reports?reportId=report&lite=1')
  setManagedReportCatalog(teamCatalog('v2'))
  assert.notStrictEqual(await fetchTeamReports('team', { lite: true }), lite)
})
