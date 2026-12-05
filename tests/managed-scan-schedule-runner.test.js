// Scheduled runs (server-managed/scan-schedule-runner.ts, http.ts scheduledTargetRunner):
// each due schedule's stasis.lock.json files built at their default branch head
// behind no request, kept as their owners' bundles, their scans not yet sent.
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { mock, test } from 'node:test'
import { openSqliteManagedDb } from '../server-managed/db.ts'
import * as builder from '../server-managed/bundle-build.ts'
import { BUNDLE_BUILD_TIMEOUT_MS } from '../server-managed/bundle-build-leases.ts'
import { createCronHandler, withReap } from '../server-common/reap.ts'

let build
mock.module('../server-managed/bundle-build.ts', { namedExports: { ...builder, buildScheduledBundle: (...args) => build(...args) } })
// After the mock: these load http.ts.
const { scheduledTargetRunner } = await import('../server-managed/http.ts')
const { scanScheduleRunner } = await import('../server-managed/scan-schedule-runner.ts')
const { config, memoryStore } = await import('./_managed-mutation-safety.js')
const { scheduleInput, scheduleUsers } = await import('./_managed-scan-schedules.js')

const head = 'a'.repeat(40)
const due = Date.parse('2026-12-06T06:00:00Z')
const DAY = 86_400_000
const blob = text => ({ encoding: 'base64', content: Buffer.from(text).toString('base64'), size: Buffer.byteLength(text) })
// org/repo1 at `head`, by directory: each file's name, and a stasis.config.json's entries.
const TREE = {
  '': { 'stasis.lock.json': null, 'stasis.config.json': { 'index.js': {} }, 'index.js': null },
  'apps/web': { 'stasis.lock.json': null, 'stasis.config.json': { 'src/main.ts': {} } },
  'apps/cli': { 'stasis.lock.json': null, 'package.json': null },
  libs: { 'package.json': null },
}

// GitHub as org/repo1, public, is read of it; what was asked.
function github(t) {
  const asked = []
  const configs = new Map(Object.values(TREE).map((files, n) => [String(n).padStart(40, 'c'), JSON.stringify({ entries: files['stasis.config.json'] })]))
  t.mock.method(globalThis, 'fetch', (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.url)
    asked.push(`${url.pathname}${url.search}`)
    if (url.pathname === '/repos/org/repo1') return Promise.resolve(Response.json({ id: 1, full_name: 'org/repo1', private: false, visibility: 'public', default_branch: 'main' }))
    if (url.pathname === '/graphql' && JSON.parse(init.body).query.includes('defaultBranchRef')) {
      return Promise.resolve(Response.json({ data: { repository: { defaultBranchRef: { target: { oid: head } } } } }))
    }
    const contents = /^\/repos\/org\/repo1\/contents\/(.*)$/u.exec(url.pathname)
    if (contents && url.searchParams.get('ref') === head && Object.hasOwn(TREE, contents[1])) {
      const directory = contents[1]
      return Promise.resolve(Response.json(Object.keys(TREE[directory]).map(name => ({ name, path: directory ? `${directory}/${name}` : name, type: 'file', size: 10,
        sha: name === 'stasis.config.json' ? String(Object.keys(TREE).indexOf(directory)).padStart(40, 'c') : 'b'.repeat(40) }))))
    }
    const configBlob = /^\/repos\/org\/repo1\/git\/blobs\/(c+\d)$/u.exec(url.pathname)
    if (configBlob && configs.has(configBlob[1])) return Promise.resolve(Response.json(blob(configs.get(configBlob[1]))))
    if (url.pathname === '/repos/org/repo1/commits') return Promise.resolve(Response.json([{ sha: head, author: null, commit: { message: 'Built', author: { name: 'B', date: '2026-12-01T00:00:00Z' } } }]))
    return Promise.resolve(Response.json({ message: 'Not Found' }, { status: 404 }))
  })
  return asked
}

// Each user with a GitHub token; a runner whose clock is `clock.now`, its builds
// `builds` (built of each request's directory, unless `build` is replaced).
async function fixture(t) {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const users = await scheduleUsers(db)
  for (const user of Object.values(users)) await db.setUserTokens(user.userId, { accessToken: `token-${user.userId}`, refreshToken: null, expiresAt: null })
  github(t)
  const bundleStore = memoryStore()
  const deps = { config: { ...config, maxBundleBytes: 1_000_000 }, db, bundleStore, isShuttingDown: () => false, track() {} }
  const builds = []
  const built = request => {
    const directory = request.input.entries[0].includes('/') ? 'apps/web' : ''
    return { bytes: Buffer.from(`bundle of /${directory}`), directory, filename: `org-repo1${directory ? `-${directory.replace('/', '-')}` : ''}.aaaaaaa.stasis.code.br` }
  }
  build = (_db, request) => { builds.push(request); return Promise.resolve(built(request)) }
  const clock = { now: due }
  const runner = scanScheduleRunner({ db, runTarget: scheduledTargetRunner(deps), signal: new AbortController().signal, now: () => clock.now })
  const results = async (who, id) => Object.fromEntries((await db.listScanSchedules(users[who].sid)).find(schedule => schedule.id === id).targets
    .map(({ path, result }) => [path, result && [result.state, result.error ?? result.scanStatus]]))
  return { db, users, blobs: bundleStore.blobs, builds, built, clock, runner, results }
}

const counts = (more = {}) => ({ queued: 0, more: false, built: 0, unchanged: 0, skipped: 0, failed: 0, ...more })

test('a due schedule\'s lockfiles are built at their default branch head behind no request, kept as their owner\'s bundles, their scans not sent', async t => {
  const f = await fixture(t)
  const before = due - 3600_000
  const mine = await f.db.saveScanSchedule(f.users.admin.sid, null, scheduleInput([{ repoId: 1, path: 'stasis.lock.json' }, { repoId: 1, path: 'apps/cli/stasis.lock.json' },
    { repoId: 1, path: 'libs/stasis.lock.json' }]), before)
  const theirs = await f.db.saveScanSchedule(f.users.manager.sid, null, scheduleInput([{ repoId: 1, path: 'apps/web/stasis.lock.json' }], { name: 'Apps' }), before)
  f.clock.now = due - 1
  assert.deepEqual(await f.runner.run(), counts(), 'none due yet')
  f.clock.now = due
  assert.deepEqual(await f.runner.run(), counts({ queued: 2, built: 2, skipped: 2 }))
  // In either order: schedules due together are taken in their ids' order.
  assert.deepEqual(f.builds.map(({ input, github: repo, token, scopes }) => [input.commit, input.entries, input.branch, repo, token, scopes])
    .toSorted((a, b) => a[1][0].localeCompare(b[1][0])), [
    [head, ['apps/web/src/main.ts'], 'main', 'org/repo1', `token-${f.users.manager.userId}`, ['apps']],
    [head, ['index.js'], 'main', 'org/repo1', `token-${f.users.admin.userId}`, [null]],
  ], 'with the entries each stasis.config.json lists, as its owner may read them')
  assert.deepEqual(await f.results('admin', mine.id), { 'stasis.lock.json': ['built', 'unsupported'], 'apps/cli/stasis.lock.json': ['skipped', 'no-entries'],
    'libs/stasis.lock.json': ['skipped', 'no-lockfile'] })
  assert.deepEqual(await f.results('manager', theirs.id), { 'apps/web/stasis.lock.json': ['built', 'unsupported'] })
  const bundles = await f.db.listBundles()
  assert.deepEqual(bundles.map(({ uploadedByLogin, repoDirectory, provenance, filename }) => [uploadedByLogin, repoDirectory, provenance, filename]).toSorted(), [
    ['admin', '', 'build', 'org-repo1.aaaaaaa.stasis.code.br'], ['manager', 'apps/web', 'build', 'org-repo1-apps-web.aaaaaaa.stasis.code.br']])
  assert.equal(f.blobs.size, 2)
  const managers = bundles.find(bundle => bundle.uploadedByLogin === 'manager')
  assert.equal(await f.db.userCanReadBundle(f.users.manager.userId, managers.id), true, 'theirs to read')
  assert.equal((await f.db.listGithubCommits([`1:${head}`])).length, 1, 'its commit kept for catalogs to tell')

  // Only when changed: a head built already isn't built again.
  f.clock.now = due + DAY
  assert.deepEqual(await f.runner.run(), counts({ queued: 2, unchanged: 2, skipped: 2 }))
  assert.equal(f.builds.length, 2)
  assert.deepEqual((await f.results('manager', theirs.id))['apps/web/stasis.lock.json'], ['unchanged', null])
  // Otherwise built again, its identical bytes keeping their bundle.
  await f.db.saveScanSchedule(f.users.manager.sid, theirs.id, scheduleInput([{ repoId: 1, path: 'apps/web/stasis.lock.json' }], { name: 'Apps', onlyChanged: false }), due + DAY)
  f.clock.now = due + 2 * DAY
  assert.deepEqual(await f.runner.run(), counts({ queued: 2, built: 1, unchanged: 1, skipped: 2 }))
  assert.deepEqual([f.builds.length, f.blobs.size, (await f.db.listBundles()).length], [3, 2, 2])
})

test('the owner\'s access is checked again before a lockfile is built and before its bundle is kept', async t => {
  const f = await fixture(t)
  const theirs = await f.db.saveScanSchedule(f.users.manager.sid, null, scheduleInput([{ repoId: 1, path: 'apps/web/stasis.lock.json' }], { name: 'Apps' }), due - 1)
  const run = async () => {
    f.clock.now += DAY
    await f.runner.run()
    return (await f.db.listScanSchedules(f.users.admin.sid)).find(schedule => schedule.id === theirs.id).targets[0]?.result
  }
  f.clock.now = due - DAY
  // Their grant narrowed while it was built: nothing kept.
  build = async (_db, request) => {
    f.builds.push(request)
    await f.db.removeTeamRepo('apps', 1, 'apps')
    await f.db.setTeamRepo('apps', 1, 'apps/cli')
    return f.built(request)
  }
  assert.deepEqual([(await run()).state, (await run()).error], ['skipped', 'target-scope'])
  assert.deepEqual([f.builds.length, (await f.db.listBundles()).length, f.blobs.size], [1, 0, 0], 'once, then refused before building')
  await f.db.removeTeamRepo('apps', 1, 'apps/cli')
  await f.db.setTeamRepo('apps', 1, 'apps')
  await f.db.setTeamHidden('apps', true, Date.now())
  assert.equal((await run()).error, 'no-repository', 'a hidden team grants nothing')
  await f.db.setTeamHidden('apps', false, Date.now())
  await f.db.deactivateRepo(1)
  f.clock.now += DAY
  assert.deepEqual(await f.runner.run(), counts({ queued: 1, skipped: 1 }), 'nor is a disconnected repository built')
  await f.db.reactivateRepo(1)
  await f.db.setUserTokens(f.users.manager.userId, { accessToken: null, refreshToken: null, expiresAt: null })
  assert.equal((await run()).error, 'github-token-required')
  await f.db.setUserRole(f.users.manager.userId, 'triage')
  assert.equal((await run()).error, 'owner-role')
  assert.equal(f.builds.length, 1)
})

test('a lockfile whose build slot is another\'s waits for the next runner, its try not counted; one that fails is told why', async t => {
  const f = await fixture(t)
  const mine = await f.db.saveScanSchedule(f.users.admin.sid, null, scheduleInput([{ repoId: 1, path: 'stasis.lock.json' }]), due - 1)
  build = () => Promise.reject(new builder.BundleBuildError(429, 'build-busy'))
  assert.deepEqual(await f.runner.run(), counts({ queued: 1, more: true }))
  assert.deepEqual(await f.results('admin', mine.id), { 'stasis.lock.json': ['queued', null] })
  for (const code of ['build-yielded', 'build-busy', 'build-yielded']) {
    build = () => Promise.reject(new builder.BundleBuildError(429, code))
    assert.deepEqual(await f.runner.run(), counts({ more: true }), 'never given up for waiting')
  }
  assert.deepEqual(await f.runner.run(BUNDLE_BUILD_TIMEOUT_MS), counts({ more: true }), 'none begun without room for its build')
  build = () => Promise.reject(new builder.BundleBuildError(413, 'build-memory'))
  assert.deepEqual(await f.runner.run(), counts({ failed: 1 }))
  assert.deepEqual(await f.results('admin', mine.id), { 'stasis.lock.json': ['failed', 'build-memory'] })
  build = () => Promise.reject(new TypeError('unexpected'))
  t.mock.method(console, 'warn', () => {})
  f.clock.now = due + DAY
  assert.deepEqual(await f.runner.run(), counts({ queued: 1, failed: 1 }))
  assert.deepEqual(await f.results('admin', mine.id), { 'stasis.lock.json': ['failed', 'run-failed'] })
})

test('one run at a time: a runner asked again meanwhile answers with the run under way', async () => {
  let release
  const claimed = []
  const db = {
    queueDueScanSchedules: () => new Promise(resolve => { release = () => resolve(0) }),
    claimScheduledTarget: () => { claimed.push(true); return Promise.resolve(null) },
    finishScheduledTarget: () => Promise.resolve(true),
  }
  const runner = scanScheduleRunner({ db, runTarget: () => Promise.reject(new Error('no target')), signal: new AbortController().signal })
  const first = runner.run(), second = runner.run()
  assert.equal(first, second)
  release()
  assert.deepEqual(await first, counts())
  assert.equal(claimed.length, 1)
  const stopping = new AbortController()
  stopping.abort()
  const stopped = scanScheduleRunner({ db: { ...db, queueDueScanSchedules: () => Promise.resolve(3) }, runTarget: () => Promise.reject(new Error('no target')), signal: stopping.signal })
  assert.deepEqual(await stopped.run(), counts({ queued: 3 }), 'a stopping server queues what is due, and takes none')
})

test('the scan schedules cron is GET with the cron secret, as /api/reap is, and tells what the run did', async t => {
  t.mock.method(console, 'error', () => {})
  let fail = false, stopping = false
  const handler = withReap((_req, res) => { res.end('next') }, {}, { secret: 'secret', isShuttingDown: () => stopping },
    { 'scan-schedules': () => fail ? Promise.reject(new Error('down')) : Promise.resolve(counts({ queued: 1, built: 1 })) })
  const ask = async (url, authorization, method = 'GET') => {
    const res = { statusCode: 0, headers: {}, writeHead(status, headers) { this.statusCode = status; this.headers = headers }, end(body) { this.body = body } }
    await handler({ url, method, headers: { authorization } }, res)
    return res
  }
  assert.equal((await ask('/api/cron/scan-schedules', 'Bearer wrong')).statusCode, 401)
  assert.equal((await ask('/api/cron/scan-schedules', undefined)).statusCode, 401)
  assert.equal((await ask('/api/cron/scan-schedules', 'Bearer secret', 'POST')).statusCode, 405)
  const ran = await ask('/api/cron/scan-schedules?x=1', 'Bearer secret')
  assert.deepEqual([ran.statusCode, ran.headers['cache-control']], [200, 'no-store'])
  assert.deepEqual({ ...JSON.parse(ran.body), ms: 0 }, { ok: true, ...counts({ queued: 1, built: 1 }), ms: 0 })
  assert.equal((await ask('/api/cron/other', 'Bearer secret')).body, 'next', 'other paths are the app\'s')
  fail = true
  assert.deepEqual(JSON.parse((await ask('/api/cron/scan-schedules', 'Bearer secret')).body), { error: 'scan-schedules-failed' })
  stopping = true
  assert.equal((await ask('/api/cron/scan-schedules', 'Bearer secret')).statusCode, 503)
  const unset = { status: 0, writeHead(status) { this.status = status }, end() {} }
  await createCronHandler(() => Promise.resolve({}), 'job', { secret: '' })({ headers: { authorization: 'Bearer ' }, method: 'GET' }, unset)
  assert.equal(unset.status, 401, 'with no secret set, every call refused')
})
