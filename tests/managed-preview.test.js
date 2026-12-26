import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { fetchReport, fetchReports, fetchTeamReports, probeTeams } from '../client/managed/session.js'
import { managedRouteForIds, managedRoutePath, resolveManagedRoute } from '../common/managed/routes.js'
import { createManagedHistory } from '../ui/view/managed-history.js'
import { browserAt } from './_managed-browser.js'

test('managed preview triage persists in memory and stays scoped to the requested report', async (t) => {
  const env = { MANAGED_TEST_PORT: '0', MANAGED_TEST_ROLE: 'admin' }
  const previous = Object.keys(env).map(name => [name, process.env[name]])
  Object.assign(process.env, env)
  const { start } = await import('../server-managed/test-server.ts').finally(() => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })
  const server = start()
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve) }))
  await once(server, 'listening')
  const networkFetch = globalThis.fetch, origin = `http://127.0.0.1:${server.address().port}`
  t.mock.method(globalThis, 'fetch', (url, options) => networkFetch(new URL(url, origin), options))
  const read = async url => (await fetch(url)).json()
  const results = await read('/api/admin/scan-results')
  const exported = await read('/api/admin/reports')
  assert.equal(results.bundles.length, 2)
  assert.equal(results.results.length, 5)
  assert.equal(results.results.every(result => results.bundles.some(bundle => bundle.id === result.bundleId)), true)
  assert.equal(results.results.some(result => exported.reports.some(report => report.id === result.id)), false)
  assert.equal((await fetch(`http://127.0.0.1:${server.address().port}//`)).status, 404, 'a path that reads as no URL is refused, the server going on')
  const pulse = await (await fetch(new URL('/api/admin/repositories/pulse/items?repoId=101&weeks=4', base))).json()
  assert.equal(pulse.weeks, 4)
  for (const list of ['merged', 'opened', 'closed', 'created']) assert.ok(Array.isArray(pulse[list]?.items), `a narrowed Pulse lists what was ${list}`)
  await t.test('preview history filters repositories and users before pagination', async () => {
    const get = params => read(`/api/admin/history?${params}`)
    const first = await get('repo=example%2Fmanaged-fixtures&limit=1&page=2')
    assert.equal(first.total, 3)
    assert.equal(first.page, 2)
    assert.equal(first.history.length, 1)
    assert.equal(first.filters.repos.length, 2)
    assert.equal(first.filters.users.length, 3)
    const user = await get('repo=example%2Fmanaged-fixtures&actor=user:fixture-alex&limit=1&page=2')
    assert.equal(user.total, 2)
    assert.equal(user.page, 2)
    assert.equal(user.history[0].actor, 'alex-security')
    assert.equal((await get('actor=user:fixture-alex&repo=example%2Fworker-service')).total, 0)
    assert.equal((await get('actor=unknown')).total, 0)
  })
  await t.test('fixture slugs support managed team and report navigation', async () => {
    const teams = await probeTeams()
    const admin = await read('/api/admin/teams')
    assert.ok(teams.length > 0)
    const { browser } = browserAt('/')
    const nav = createManagedHistory(browser)
    let shown
    await nav.start(route => {
      shown = resolveManagedRoute(route, teams)
      return shown != null
    })
    for (const team of teams) {
      assert.ok(team.slug, team.id)
      assert.equal(team.slug, admin.teams.find(entry => entry.id === team.id).slug)
      for (const report of [null, ...team.reports]) {
        const internal = { view: 'findings', teamId: team.id, reportId: report?.id ?? null }
        const route = managedRouteForIds(internal, teams)
        assert.ok(route, report?.id ?? team.id)
        assert.equal(await nav.navigate(route), true)
        assert.equal(browser.location.pathname, managedRoutePath(route))
        assert.deepEqual(shown, internal)
        if (report) {
          const { slug, analyzer } = exported.reports.find(entry => entry.id === report.id)
          assert.deepEqual([report.slug, report.analyzer], [slug, analyzer])
          assert.ok(await fetchReport(shown.reportId), 'navigation keeps the report API ID')
        }
      }
    }
  })
  await t.test('fixture reports support the real managed client and raw downloads', async () => {
    for (const report of exported.reports) {
      const loaded = await fetchReport(report.id)
      assert.ok(loaded, report.filename)
      assert.deepEqual(loaded.repo, { github: report.repoFullName, directory: report.repoDirectory })
      assert.ok(loaded.data.findings.length > 0 || loaded.data.links.length > 0)
      const raw = await fetch(`/api/reports/${report.id}`)
      assert.equal(raw.headers.get('content-type'), 'text/plain; charset=utf-8')
      assert.equal(raw.headers.get('vary'), 'Accept')
      const rawText = await raw.text()
      if (report.filename === 'report.md') {
        assert.match(rawText, /^# Markdown security finding/u)
        assert.equal(loaded.data.source, 'claude-security')
        assert.match(loaded.data.findings[0].description, /Markdown security finding/u)
      } else {
        const rawData = JSON.parse(rawText)
        if (loaded.data.source === 'links') assert.deepEqual(rawData.map(group => group.map(entry => entry.id)), loaded.data.links)
        else assert.deepEqual(rawData, loaded.data)
      }
      for (const accept of ['application/json, */*', 'application/json; q=1']) {
        const response = await fetch(`/api/reports/${report.id}`, { headers: { accept } })
        assert.equal(response.headers.get('cache-control'), 'no-store')
        assert.equal(response.headers.get('vary'), 'Accept')
        assert.deepEqual(await response.json(), loaded, accept)
      }
    }
    for (const team of await probeTeams()) {
      const workspace = await fetchTeamReports(team.id)
      assert.deepEqual(workspace.map(report => report.id), team.reports.filter(report => report.visible).map(report => report.id))
      for (const report of team.reports.filter(entry => !entry.visible)) {
        assert.deepEqual((await fetchTeamReports(team.id, { reportId: report.id })).map(entry => entry.id), [report.id])
      }
    }
    assert.equal(await fetchReport('unknown'), null)
    const ids = exported.reports.map(report => report.id)
    const batch = await fetchReports(ids)
    assert.deepEqual(batch, await Promise.all(ids.map(id => fetchReport(id))))
    assert.equal(await fetchReports([...ids, 'unknown']), null)
  })
  const first = '/api/reports/fixture-report-1/triage'
  const second = '/api/reports/fixture-report-2/triage'
  const impactUrl = '/api/admin/repositories/impact?repoId=101'
  const impact = await read(impactUrl)
  assert.equal(impact.repoId, 101)
  assert.equal(impact.reports.length, 5)
  assert.equal(impact.bundles.length, 2)
  assert.equal(impact.triageCount, 1, 'the unattributed fixture comment is part of repository annotations')
  assert.equal((await fetch('/api/admin/repositories/impact?repoId=999')).status, 404)
  const post = (url, entries, token = 'fixture-csrf-token') => fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf-token': token }, body: JSON.stringify({ entries }),
  })
  assert.deepEqual(await read(first), { entries: {} })
  assert.equal((await post(first, { 'managed-fixture-1': { triage: 'fixed' } }, 'bad-token')).status, 403)
  assert.equal((await post(first, { 'managed-fixture-1': { triage: 'fixed' } })).status, 200)
  assert.equal((await read(impactUrl)).triageCount, 1)
  assert.deepEqual(await read(first), { entries: { 'managed-fixture-1': { triage: 'fixed' } } })
  assert.deepEqual(await read(second), { entries: {} })
  assert.equal((await post(first, { 'managed-fixture-1': { color: 'red' }, foreign: null })).status, 404)
  assert.deepEqual(await read(first), { entries: { 'managed-fixture-1': { triage: 'fixed' } } }, 'a rejected batch changes nothing')
  assert.equal((await post(first, { 'managed-fixture-1': { triage: 'not-a-bucket' } })).status, 400)
  assert.equal((await post(first, { 'managed-fixture-1': null })).status, 200)
  assert.deepEqual(await read(first), { entries: { 'managed-fixture-1': null } })
  assert.equal((await fetch('/api/reports/unknown/triage')).status, 404)
})

test('the fixture server stops on a signal while a page holds its feed', async t => {
  const proc = spawn(process.execPath, [fileURLToPath(new URL('../server-managed/test-server.ts', import.meta.url))], {
    env: { ...process.env, MANAGED_TEST_PORT: '0', MANAGED_TEST_ROLE: 'admin' }, stdio: ['ignore', 'pipe', 'inherit'] })
  t.after(() => { proc.kill('SIGKILL') })
  const [told] = await once(proc.stdout.setEncoding('utf8'), 'data')
  const feed = await fetch(`${/http:\/\/[\d.:]+/u.exec(told)[0]}/api/teams/feed`)
  assert.match(feed.headers.get('content-type'), /text\/event-stream/u)
  const exited = once(proc, 'exit', { signal: AbortSignal.timeout(5000) })
  proc.kill('SIGTERM')
  assert.deepEqual(await exited, [0, null])
  await feed.body.cancel().catch(() => {})
})
