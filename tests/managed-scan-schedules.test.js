// Scan schedules (common/managed/scan-schedule.ts, server-managed/scan-schedules.ts):
// what a schedule may be, when it runs next, and the endpoints that keep
// them and find the stasis.lock.json files they build.
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { openSqliteManagedDb } from '../server-managed/db.ts'
import { MANAGED_SCAN_MODELS } from '../common/managed/scan-models.ts'
import { isScheduleLockfile, lockfileDirectory, nextScheduleRun, parseScheduleInput, parseScheduleScans, parseScheduleTargets } from '../common/managed/scan-schedule.ts'
import { checkScanSchedules, checkScheduledRuns, scheduleInput, scheduleScan, scheduleUsers } from './_managed-scan-schedules.js'
import { routes } from './_managed-mutation-safety.js'

const at = iso => Date.parse(iso)
const opus = { model: 'anthropic/claude-opus-5.5', effort: 'max' }

describe('Scan schedule model', () => {
  test('the next run is the first slot of its cadence after a time, in UTC, never at it', () => {
    const saturday = at('2026-12-05T11:30:00Z')
    const next = cadence => new Date(nextScheduleRun(cadence, saturday)).toISOString()
    assert.equal(next({ every: 'day', hour: 12 }), '2026-12-05T12:00:00.000Z', 'later that day')
    assert.equal(next({ every: 'day', hour: 6 }), '2026-12-06T06:00:00.000Z', 'the next day')
    assert.equal(next({ every: 'week', weekday: 1, hour: 6 }), '2026-12-07T06:00:00.000Z', 'the Monday after')
    assert.equal(next({ every: 'week', weekday: 6, hour: 12 }), '2026-12-05T12:00:00.000Z', 'later that Saturday')
    assert.equal(next({ every: 'week', weekday: 6, hour: 11 }), '2026-12-12T11:00:00.000Z', 'a week on, its hour passed')
    assert.equal(nextScheduleRun({ every: 'day', hour: 12 }, at('2026-12-05T12:00:00Z')), at('2026-12-06T12:00:00Z'), 'not at the time itself')
    assert.equal(nextScheduleRun({ every: 'week', weekday: 4, hour: 0 }, 0), 7 * 86_400_000, 'the epoch, a Thursday')
  })

  test('a target is a stasis.lock.json of a repository, outside node_modules, each once, in order', () => {
    for (const path of ['stasis.lock.json', 'apps/web/stasis.lock.json', 'a b/stasis.lock.json']) assert.equal(isScheduleLockfile(path), true, path)
    for (const path of ['', 'stasis.lock.jsonx', 'a/stasis.config.json', '/stasis.lock.json', 'a//stasis.lock.json', './stasis.lock.json', 'a/../stasis.lock.json',
      'node_modules/x/stasis.lock.json', 'a\\stasis.lock.json', 'a\n/stasis.lock.json', `${'a/'.repeat(512)}stasis.lock.json`, 7]) {
      assert.equal(isScheduleLockfile(path), false, JSON.stringify(path))
    }
    assert.equal(lockfileDirectory('stasis.lock.json'), '')
    assert.equal(lockfileDirectory('apps/web/stasis.lock.json'), 'apps/web')
    assert.deepEqual(parseScheduleTargets([{ repoId: 2, path: 'stasis.lock.json' }, { repoId: 1, path: 'b/stasis.lock.json' }, { repoId: 1, path: 'a/stasis.lock.json' },
      { repoId: 2, path: 'stasis.lock.json' }]), [{ repoId: 1, path: 'a/stasis.lock.json' }, { repoId: 1, path: 'b/stasis.lock.json' }, { repoId: 2, path: 'stasis.lock.json' }])
    for (const bad of [[], null, [{ repoId: 0, path: 'stasis.lock.json' }], [{ repoId: '1', path: 'stasis.lock.json' }], [{ repoId: 1.5, path: 'stasis.lock.json' }],
      [{ repoId: 1, path: 'package-lock.json' }], Array.from({ length: 101 }, (_, n) => ({ repoId: 1, path: `${n}/stasis.lock.json` }))]) {
      assert.equal(parseScheduleTargets(bad), null, JSON.stringify(bad)?.slice(0, 80))
    }
  })

  test('scans are Scans\' modes but Reports, each of a model Scans offers at an effort it takes, none twice', () => {
    const regime = { mode: 'security', ...opus, isolate: true }
    const advanced = { mode: 'code', analyzer: 'advanced', regimes: [regime, { ...regime, mode: 'generic' }], appModel: opus }
    const scans = [scheduleScan, { mode: 'dependencies', ...opus }, { mode: 'agentic', ...opus, prompts: ['  Check auth  ', '', ' '] }, advanced]
    assert.deepEqual(parseScheduleScans(scans, MANAGED_SCAN_MODELS), [scheduleScan, { mode: 'dependencies', ...opus },
      { mode: 'agentic', ...opus, prompts: ['Check auth'] }, advanced], 'blank prompts left out, the rest trimmed')
    assert.deepEqual(parseScheduleScans([{ ...scheduleScan, extra: true, cached: true }], MANAGED_SCAN_MODELS), [scheduleScan], 'nothing else kept: never Offline')
    for (const bad of [[], [scheduleScan, scheduleScan], [{ mode: 'report', ...opus }], [{ ...scheduleScan, analyzer: 'fuzzy' }], [{ ...scheduleScan, isolate: 'no' }],
      [{ ...scheduleScan, model: 'acme/unknown' }], [{ ...scheduleScan, effort: 'enormous' }], [{ ...scheduleScan, model: null }],
      [{ mode: 'agentic', ...opus, prompts: [' '] }], [{ mode: 'agentic', ...opus, prompts: ['x'.repeat(4001)] }], [{ mode: 'agentic', ...opus }],
      [{ ...advanced, regimes: [regime, regime] }], [{ ...advanced, regimes: [] }], [{ ...advanced, appModel: null }], [{ ...advanced, regimes: [{ ...regime, mode: 'advanced' }] }],
      Array.from({ length: 9 }, (_, hour) => ({ ...scheduleScan, effort: ['low', 'medium', 'high', 'xhigh', 'max'][hour % 5], isolate: hour > 4 }))]) {
      assert.equal(parseScheduleScans(bad, MANAGED_SCAN_MODELS), null, JSON.stringify(bad).slice(0, 120))
    }
  })

  test('a schedule is told wrong by its first wrong part', () => {
    const good = scheduleInput([{ repoId: 1, path: 'stasis.lock.json' }])
    assert.deepEqual(parseScheduleInput({ ...good, name: '  Nightly  ' }, MANAGED_SCAN_MODELS), { ok: true, schedule: good })
    assert.deepEqual(parseScheduleInput({ ...good, cadence: { every: 'week', weekday: 0, hour: 23, more: 1 } }, MANAGED_SCAN_MODELS).schedule.cadence,
      { every: 'week', weekday: 0, hour: 23 })
    assert.deepEqual(parseScheduleInput({ ...good, cadence: { every: 'day', weekday: 3, hour: 0 } }, MANAGED_SCAN_MODELS).schedule.cadence, { every: 'day', hour: 0 }, 'a day\'s takes no weekday')
    for (const [bad, error] of [[null, 'bad-schedule'], [{ ...good, enabled: 1 }, 'bad-schedule'], [{ ...good, onlyChanged: undefined }, 'bad-schedule'],
      [{ ...good, name: ' ' }, 'bad-name'], [{ ...good, name: 'x'.repeat(101) }, 'bad-name'], [{ ...good, name: 'a\tb' }, 'bad-name'],
      [{ ...good, cadence: { every: 'hour', hour: 1 } }, 'bad-cadence'], [{ ...good, cadence: { every: 'day', hour: 24 } }, 'bad-cadence'],
      [{ ...good, cadence: { every: 'week', hour: 1 } }, 'bad-cadence'], [{ ...good, cadence: { every: 'week', weekday: 7, hour: 1 } }, 'bad-cadence'],
      [{ ...good, targets: [] }, 'bad-targets'], [{ ...good, scans: [] }, 'bad-scans']]) {
      assert.deepEqual(parseScheduleInput(bad, MANAGED_SCAN_MODELS), { ok: false, error }, JSON.stringify(bad)?.slice(0, 100))
    }
  })
})

test('SQLite scan schedules: each its owner\'s, its targets held to grants as they are now', async t => {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  await checkScanSchedules(db)
})

test('SQLite queues each due run once, and has one runner at a time take each of its lockfiles', async t => {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  await checkScheduledRuns(db)
})

// The app's routes, as `users[who]` asks them, a mutation with its CSRF token unless `csrf` is false.
async function api(t) {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const users = await scheduleUsers(db)
  for (const user of Object.values(users)) await db.setUserTokens(user.userId, { accessToken: `token-${user.userId}`, refreshToken: null, expiresAt: null })
  const send = routes(db)
  const ask = (method, url, { who = 'admin', body, csrf = true } = {}) =>
    send(method, url, { cookie: users[who].setCookie.split(';')[0], csrf: csrf && method !== 'GET' ? users[who].csrfToken : undefined, body })
  return { db, users, ask }
}

test('schedules are kept through their endpoints: created, listed, paused, replaced and deleted, held to their owners and the models Scans offers', async t => {
  const { ask } = await api(t)
  const path = '/api/admin/scan-schedules'
  const created = await ask('POST', path, { body: scheduleInput([{ repoId: 1, path: 'stasis.lock.json' }]) })
  assert.equal(created.status, 201)
  const { id } = created.json()
  assert.match(id, /^[a-f\d-]{36}$/u)
  assert.equal(typeof created.json().nextRunAt, 'number')
  const managers = await ask('POST', path, { who: 'manager', body: scheduleInput([{ repoId: 1, path: 'apps/stasis.lock.json' }], { name: 'Apps' }) })
  assert.equal(managers.status, 201)

  assert.deepEqual((await ask('GET', path)).json().schedules.map(schedule => [schedule.name, schedule.mine]), [['Apps', false], ['Nightly', true]])
  assert.deepEqual((await ask('GET', path, { who: 'manager' })).json().schedules.map(schedule => schedule.name), ['Apps'])
  assert.equal((await ask('GET', path, { who: 'triager' })).status, 403)

  for (const [body, error] of [[{ ...scheduleInput([{ repoId: 1, path: 'stasis.lock.json' }]), name: '' }, 'bad-name'],
    [scheduleInput([{ repoId: 1, path: 'stasis.lock.json' }], { scans: [{ ...scheduleScan, model: 'acme/unknown' }] }), 'bad-scans'],
    [scheduleInput([{ repoId: 1, path: 'package.json' }]), 'bad-targets'], [[], 'bad-schedule']]) {
    const refused = await ask('POST', path, { body })
    assert.deepEqual([refused.status, refused.json().error], [400, error])
  }
  assert.deepEqual((await ask('POST', path, { who: 'manager', body: scheduleInput([{ repoId: 2, path: 'stasis.lock.json' }]) })).json(), { error: 'no-repository' })
  assert.deepEqual((await ask('POST', path, { who: 'manager', body: scheduleInput([{ repoId: 1, path: 'stasis.lock.json' }]) })).json(), { error: 'target-scope' })
  assert.equal((await ask('POST', path, { body: scheduleInput([{ repoId: 1, path: 'stasis.lock.json' }]), csrf: false })).status, 403, 'a mutation takes its CSRF token')
  assert.equal((await ask('PUT', `${path}/${id}`)).status, 405)
  assert.equal((await ask('POST', `${path}/${id}`)).status, 405)

  const paused = await ask('PATCH', `${path}/${id}`, { body: { enabled: false } })
  assert.deepEqual([paused.status, paused.json().enabled, paused.json().nextRunAt], [200, false, null])
  assert.equal((await ask('PATCH', `${path}/${id}`, { body: { enabled: 'no' } })).json().error, 'bad-enabled')
  const replaced = await ask('PATCH', `${path}/${id}`, { body: scheduleInput([{ repoId: 2, path: 'web/stasis.lock.json' }], { name: 'Weekly', cadence: { every: 'week', weekday: 1, hour: 2 } }) })
  assert.deepEqual([replaced.status, replaced.json().name, replaced.json().targets.map(target => target.fullName)], [200, 'Weekly', ['org/repo2']])
  const theirs = managers.json().id
  assert.equal((await ask('PATCH', `${path}/${theirs}`, { body: scheduleInput([{ repoId: 1, path: 'stasis.lock.json' }]) })).json().error, 'not-owner', 'an admin replaces none of another\'s')
  assert.equal((await ask('PATCH', `${path}/${theirs}`, { body: { enabled: false } })).status, 200, 'but pauses it')
  assert.equal((await ask('DELETE', `${path}/${id}`, { who: 'manager' })).status, 404, 'nor may a manager see an admin\'s')
  assert.equal((await ask('DELETE', `${path}/${theirs}`)).status, 200)
  assert.equal((await ask('DELETE', `${path}/${theirs}`)).status, 404)
  assert.deepEqual((await ask('GET', path)).json().schedules.map(schedule => schedule.name), ['Weekly'])
})

const head = 'a'.repeat(40)
// GitHub, as a repository's default branch and its files there are read of
// it: org/repo1 public, its head `head` listing `files`; what was asked.
function github(t, files) {
  const asked = []
  t.mock.method(globalThis, 'fetch', (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.url)
    asked.push(`${url.pathname}${url.search}`)
    if (url.pathname === '/repos/org/repo1') return Promise.resolve(Response.json({ id: 1, full_name: 'org/repo1', private: false, visibility: 'public', default_branch: 'main' }))
    if (url.pathname === '/graphql' && JSON.parse(init.body).query.includes('defaultBranchRef')) {
      return Promise.resolve(Response.json({ data: { repository: { defaultBranchRef: { target: { oid: head } } } } }))
    }
    if (url.pathname === `/repos/org/repo1/git/trees/${head}`) {
      return Promise.resolve(Response.json({ sha: head, truncated: false, tree: files.map(path => ({ path, type: 'blob', mode: '100644', sha: 'b'.repeat(40), size: 10 })) }))
    }
    return Promise.resolve(Response.json({ message: 'Not Found' }, { status: 404 }))
  })
  return asked
}

test('a repository\'s stasis.lock.json files at its default branch\'s head, in directories the reader may read, each told whether a stasis.config.json is beside it', async t => {
  const { ask } = await api(t)
  const asked = github(t, ['stasis.lock.json', 'stasis.config.json', 'apps/web/stasis.lock.json', 'apps/web/stasis.config.json', 'apps/cli/stasis.lock.json',
    'apps/node_modules/dep/stasis.lock.json', 'libs/stasis.lock.json', 'docs/stasis.lock.json.md', 'package.json'])
  const path = '/api/admin/scan-schedules/lockfiles'
  const all = await ask('GET', `${path}?repoId=1`)
  assert.deepEqual(all.json(), { repoId: 1, head, cut: false, lockfiles: [{ path: 'apps/cli/stasis.lock.json', configured: false }, { path: 'apps/web/stasis.lock.json', configured: true },
    { path: 'libs/stasis.lock.json', configured: false }, { path: 'stasis.lock.json', configured: true }] }, 'none of a package installed')
  assert.ok(asked.every(read => !read.includes('/contents/')), 'its tree alone read, none of its files')
  assert.deepEqual((await ask('GET', `${path}?repoId=1`, { who: 'manager' })).json().lockfiles.map(lockfile => lockfile.path), ['apps/cli/stasis.lock.json', 'apps/web/stasis.lock.json'],
    'a manager\'s within their team\'s directory alone')
  assert.equal((await ask('GET', `${path}?repoId=2`, { who: 'manager' })).status, 404, 'none of a repository none of theirs')
  assert.equal((await ask('GET', `${path}?repoId=1`, { who: 'triager' })).status, 403, 'nor for a triager, who schedules none')
  assert.equal((await ask('GET', `${path}?repoId=0`)).status, 400)
})
