// Scheduled runs (server-managed/scan-schedule-runner.ts, http.ts scheduledTargetRunner):
// each due schedule's stasis.lock.json files built at their default branch head
// behind no request, kept as their owners' bundles, their scans not yet sent.
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { mock, test } from 'node:test'
import { openSqliteManagedDb } from '../server-managed/db.ts'
import * as builder from '../server-managed/bundle-build.ts'
import { BUNDLE_BUILD_TIMEOUT_MS } from '../server-managed/bundle-build-leases.ts'
import { bundleIntegrity } from '../server-managed/bundle.ts'

let build
mock.module('../server-managed/bundle-build.ts', { namedExports: { ...builder, buildScheduledBundle: (...args) => build(...args) } })
// After the mock: these load http.ts.
const { scheduledTargetRunner } = await import('../server-managed/http.ts')
const { scanScheduleRunner } = await import('../server-managed/scan-schedule-runner.ts')
const { config, memoryStore } = await import('./_managed-mutation-safety.js')
const { github, head, scheduleInput, scheduleUsers } = await import('./_managed-scan-schedules.js')

const due = Date.parse('2026-12-06T06:00:00Z')
const DAY = 86_400_000
const blob = text => ({ encoding: 'base64', content: Buffer.from(text).toString('base64'), size: Buffer.byteLength(text) })
// org/repo1 at `head`, by directory: each file's name, and a stasis.config.json's entries.
const TREE = {
  '': { 'stasis.lock.json': null, 'stasis.config.json': { 'index.js': {} }, 'index.js': null },
  'apps/web': { 'stasis.lock.json': null, 'stasis.config.json': { 'src/main.ts': {} } },
  'apps/cli': { 'stasis.lock.json': null, 'package.json': null },
  libs: { 'package.json': null },
  big: { 'stasis.lock.json': null, 'stasis.config.json': Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`e${i}.js`, {}])) },
  globbed: { 'stasis.lock.json': null, 'stasis.config.json': { 'index.js': {}, 'src/**/*.ts': {} }, 'index.js': null },
  // As many as GitHub lists of a directory, whose others it may have left out.
  crowded: { 'stasis.lock.json': null, 'stasis.config.json': { '*.js': {} }, ...Object.fromEntries(Array.from({ length: 998 }, (_, i) => [`f${i}.js`, null])) },
}

// Each config blob's id, by its directory; GitHub refusing to read them while `configLimited`.
let configLimited = false
const configSha = directory => String(Object.keys(TREE).indexOf(directory)).padStart(40, 'c')
// TREE's directories at `head`, their configs and the head's commit.
function repository(url) {
  const contents = /^\/repos\/org\/repo1\/contents\/(.*)$/u.exec(url.pathname)
  if (contents && url.searchParams.get('ref') === head && Object.hasOwn(TREE, contents[1])) {
    const directory = contents[1]
    return Response.json(Object.keys(TREE[directory]).map(name => ({ name, path: directory ? `${directory}/${name}` : name, type: 'file', size: 10,
      sha: name === 'stasis.config.json' ? configSha(directory) : 'b'.repeat(40) })))
  }
  const configDirectory = Object.keys(TREE).find(directory => url.pathname === `/repos/org/repo1/git/blobs/${configSha(directory)}`)
  if (configDirectory !== undefined && configLimited) return Response.json({ message: 'API rate limit exceeded' }, { status: 429 })
  if (configDirectory !== undefined) return Response.json(blob(JSON.stringify({ entries: TREE[configDirectory]['stasis.config.json'] })))
  if (url.pathname === '/repos/org/repo1/commits') return Response.json([{ sha: head, author: null, commit: { message: 'Built', author: { name: 'B', date: '2026-12-01T00:00:00Z' } } }])
  return null
}

// Each user with a GitHub token; a runner whose clock is `clock.now`, its builds
// `builds` (built of each request's directory, unless `build` is replaced).
async function fixture(t) {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const users = await scheduleUsers(db)
  for (const user of Object.values(users)) await db.setUserTokens(user.userId, { accessToken: `token-${user.userId}`, refreshToken: null, expiresAt: null })
  github(t, repository)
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
    return (await f.results('admin', theirs.id))['apps/web/stasis.lock.json']
  }
  f.clock.now = due - DAY
  // Their grant narrowed while it was built: nothing kept.
  build = async (_db, request) => {
    f.builds.push(request)
    await f.db.removeTeamRepo('apps', 1, 'apps')
    await f.db.setTeamRepo('apps', 1, 'apps/cli')
    return f.built(request)
  }
  assert.deepEqual(await run(), ['skipped', 'target-scope'])
  assert.deepEqual(await run(), ['skipped', 'target-scope'])
  assert.deepEqual([f.builds.length, (await f.db.listBundles()).length, f.blobs.size], [1, 0, 0], 'once, then refused before building')
  await f.db.removeTeamRepo('apps', 1, 'apps/cli')
  await f.db.setTeamRepo('apps', 1, 'apps')
  await f.db.setTeamHidden('apps', true, Date.now())
  assert.deepEqual(await run(), ['skipped', 'no-repository'], 'a hidden team grants nothing')
  await f.db.setTeamHidden('apps', false, Date.now())
  await f.db.deactivateRepo(1)
  f.clock.now += DAY
  assert.deepEqual(await f.runner.run(), counts({ queued: 1, skipped: 1 }), 'nor is a disconnected repository built')
  await f.db.selectRepo((await f.db.listAllRepos()).find(repo => repo.repoId === 1), f.clock.now)
  await f.db.setUserTokens(f.users.manager.userId, { accessToken: null, refreshToken: null, expiresAt: null })
  assert.deepEqual(await run(), ['skipped', 'github-token-required'])
  await f.db.setUserRole(f.users.manager.userId, 'triage')
  assert.deepEqual(await run(), ['skipped', 'owner-role'])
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
  // A config GitHub didn't read lists no entries for browsing; here it is read again at the next run.
  configLimited = true
  f.clock.now = due + 2 * DAY
  assert.deepEqual(await f.runner.run(), counts({ queued: 1, failed: 1 }))
  assert.deepEqual(await f.results('admin', mine.id), { 'stasis.lock.json': ['failed', 'github-rate-limited'] })
  configLimited = false
  build = (_db, request) => Promise.resolve(f.built(request))
  f.clock.now = due + 3 * DAY
  assert.deepEqual(await f.runner.run(), counts({ queued: 1, built: 1 }))
})

test('a config whose entries a build can\'t take whole fails, none of it built', async t => {
  const f = await fixture(t)
  const mine = await f.db.saveScanSchedule(f.users.admin.sid, null, scheduleInput([{ repoId: 1, path: 'big/stasis.lock.json' },
    { repoId: 1, path: 'globbed/stasis.lock.json' }, { repoId: 1, path: 'crowded/stasis.lock.json' }]), due - 1)
  assert.deepEqual(await f.runner.run(), counts({ queued: 1, failed: 3 }))
  assert.deepEqual(await f.results('admin', mine.id), { 'big/stasis.lock.json': ['failed', 'too-many-entries'],
    'globbed/stasis.lock.json': ['failed', 'config-patterns'], 'crowded/stasis.lock.json': ['failed', 'directory-too-large'] })
  assert.equal(f.builds.length, 0)
})

test('an identical bundle its owner can\'t read is not theirs for being built again', async t => {
  const f = await fixture(t)
  const integrity = bundleIntegrity(Buffer.from('bundle of /apps/web'))
  await f.db.insertBundle({ id: 'unassigned', integrity, filename: 'web.stasis.code.br', kind: 'stasis', byteSize: 1,
    uploadedBy: f.users.admin.userId, uploadedByLogin: 'admin', repoId: null }, 1)
  const input = name => scheduleInput([{ repoId: 1, path: 'apps/web/stasis.lock.json' }], { name })
  const theirs = await f.db.saveScanSchedule(f.users.manager.sid, null, input('Apps'), due - 1)
  const mine = await f.db.saveScanSchedule(f.users.admin.sid, null, input('Mine'), due - 1)
  assert.deepEqual(await f.runner.run(), counts({ queued: 2, built: 1, skipped: 1 }))
  assert.deepEqual(await f.results('manager', theirs.id), { 'apps/web/stasis.lock.json': ['skipped', 'bundle-conflict'] })
  assert.deepEqual(await f.results('admin', mine.id), { 'apps/web/stasis.lock.json': ['built', 'unsupported'] }, 'an admin reads every bundle')
  assert.deepEqual((await f.db.listBundles()).map(({ id }) => id), ['unassigned'])
  assert.equal(await f.db.userCanReadBundle(f.users.manager.userId, 'unassigned'), false)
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
