// What a repository's stasis.config.json files have Stasis reach, as its
// dependency review holds to them (server-managed/stasis-dependencies.ts):
// kept by the repository, the commit and the file's path, the versions alone;
// built behind the answers asking for them, none waited for; and each version
// as the lockfiles laying it out lock it, a patched one as it was installed.
import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { BundleBuildError } from '../server-managed/bundle-build.ts'
import { bundleDependencies, lockedVersions } from '../server-managed/bundle-dependency-reviews.ts'
import { reviewedDependencies } from '../server-managed/pull-dependency-reviews.ts'
import { STASIS_DEPENDENCIES_READ, filesKeyOf, stasisDependencyReader, stasisDirectory, wantingBeside, withReach } from '../server-managed/stasis-dependencies.ts'
import { sri } from './_managed-npm.js'

const [head, base] = ['b', 'c'].map(char => char.repeat(40))
const repo = { repoId: 1, fullName: 'org/repo' }
const config = 'app/stasis.config.json'
const PATCH = 'ab'.repeat(32)
const dep = (name, version, more = {}) => ({ name, version, integrity: sri(`${name}@${version}`), ...more })
const locked = (name, version, more = {}) => ({ name, version, source: 'registry', integrity: sri(`${name}@${version}`), lockfile: 'pnpm', ...more })

// A store as the database's is, by key: what is kept, and when, none kept
// over one kept as of later.
function memory() {
  const kept = new Map()
  return { kept, read: key => Promise.resolve(kept.get(key) ?? null),
    write: (key, value, at) => { if (!(kept.get(key)?.at > at)) kept.set(key, { at, value }); return Promise.resolve() } }
}
// A reader whose builds are handed over as asked for and settled as the test
// tells it (`builds`: its npm versions, reaching nothing of other ecosystems,
// or both), what goes on behind its answers awaited by `settled`. `ask` waits
// till those asked for are under way, `make` till the one is built.
function reader({ store = memory(), stopping = () => false } = {}) {
  const behind = [], builds = []
  const read = stasisDependencyReader({ store, stopping, behind: work => { behind.push(work) },
    build: (input, github, token, signal) => new Promise((resolve, reject) => {
      builds.push({ input, github, token, signal, resolve: built => resolve(Array.isArray(built) ? { dependencies: built, advised: [] } : built), reject })
    }) })
  const settled = () => Promise.all(behind)
  const ask = (...wants) => { read.build(wants); return tick() }
  const make = async (wanted, built) => {
    await ask(wanted)
    builds.shift().resolve(built)
    await settled()
  }
  return { ...read, store, builds, settled, ask, make }
}
const key = (commit, path = config) => `1\0${STASIS_DEPENDENCIES_READ}\0${commit}\0${path}`
const pending = { status: 'pending' }
// A build an answer asks for, of `config` at `commit` (StasisWant).
const want = (commit, more = {}) => ({ repo, token: 'token', commit, config, priority: 0, ...more })
const commits = one => one.builds.map(({ input }) => input.commit[0])
// What goes on behind a build asked for, as far as it goes: past its store's read, which comes first.
const tick = () => new Promise(resolve => { setImmediate(resolve) })

test('what a stasis.config.json reaches at a commit is built once asked for, behind the answer, none waited for, and kept by the repository, the commit and its path: the versions alone and those of other ecosystems, the files of each apart', async () => {
  const one = reader()
  assert.deepEqual(await one.read(1, head, config), pending, 'not kept: told so at once')
  assert.equal(one.builds.length, 0, 'built only once asked for')
  await one.ask(want(head, { branch: 'release' }))
  assert.deepEqual(one.builds.map(({ input, github, token }) => [input, github, token]), [[{ repoId: 1, commit: head, config, branch: 'release' }, 'org/repo', 'token']],
    'told the branch its commit is said to be of')
  const dependencies = [dep('ms', '2.1.3'), dep('tool', '1.0.0', { patch: PATCH, reason: { 'bundle': 1, 'bundle:metro:build': 1 } })]
  const reached = dependencies.map((version, at) => ({ ...version, files: { 'index.js': sri(`index ${at}`), 'package.json': sri(`manifest ${at}`) } }))
  const advised = [{ ecosystem: 'cargo', name: 'serde', version: '1.0.200', github: 'serde-rs/serde', reason: { bundle: 2 } }, { ecosystem: 'soldeer', name: 'forge-std', version: '1.9.0' }]
  one.builds.shift().resolve({ dependencies: reached, advised })
  await one.settled()
  assert.deepEqual(await one.read(1, head, config), { status: 'ready', dependencies, advised }, 'its versions alone told, with who reached each, and those of other ecosystems')
  assert.deepEqual([...one.store.kept].map(([at, { value }]) => [at, value]), [[filesKeyOf(1, head, config), reached], [key(head), { dependencies, advised }]],
    'its versions with those of other ecosystems, and apart from them each with the files of it reached, nothing else of the lockfile built')
  // Another instance, cold: kept beyond the one that built it; what is kept that isn't one, built again.
  const other = reader({ store: one.store })
  assert.deepEqual(await other.read(1, head, config), { status: 'ready', dependencies, advised })
  other.build([want(head)])
  await other.settled()
  assert.equal(other.builds.length, 0, 'built by none again')
  for (const malformed of [{ patch: 1 }, { reason: { bundle: '1' } }, { reason: [1] }]) {
    one.store.kept.set(key(base), { at: Date.now(), value: [{ name: 'x', version: '1.0.0', ...malformed }] })
    assert.deepEqual(await reader({ store: one.store }).read(1, base, config), pending)
  }
  for (const value of [{ dependencies }, { dependencies, advised: [{ ...advised[0], ecosystem: 'npm' }] }, { dependencies, advised: [{ ...advised[0], github: 1 }] },
    { dependencies, advised: [{ ...advised[0], reason: { bundle: '2' } }] }, { dependencies: null, advised }]) {
    one.store.kept.set(key(base), { at: Date.now(), value })
    assert.deepEqual(await reader({ store: one.store }).read(1, base, config), pending, JSON.stringify(value))
  }
})

test('the last built of a stasis.config.json at a branch\'s head is told, for a risk scan to show while a later commit\'s is still to be made, that read as the head last whichever was built or told last; none of another branch or file, nor of a build told no branch or not of its head', async () => {
  const one = reader()
  const made = (commit, more, version) => one.make(want(commit, more), [dep('ms', version)])
  const lastOf = async () => (await reader({ store: one.store }).last(1, 'main', config))?.commit
  assert.equal(await one.last(1, 'main', config), null, 'none built')
  await made(base, {}, '2.1.2')
  assert.equal(await one.last(1, 'main', config), null, 'a build told no branch')
  // Built again, of its branch's head this time.
  one.store.kept.delete(key(base))
  await made(base, { branch: 'main', headAt: 1 }, '2.1.3')
  assert.deepEqual(await one.last(1, 'main', config), { commit: base, dependencies: [dep('ms', '2.1.3')], advised: [] })
  assert.equal(await one.last(1, 'release', config), null, 'another branch\'s')
  assert.equal(await one.last(1, 'main', 'other/stasis.config.json'), null, 'another file\'s')
  assert.equal(await one.last(2, 'main', config), null, 'another repository\'s')
  await made(head, { branch: 'main', headAt: 3 }, '2.1.4')
  assert.equal(await lastOf(), head, 'read as the head later, kept beyond the instance')
  // Not as its head (a pull request's merge base), or read as its head before, built or told since, on any instance: not moved back.
  await made('d'.repeat(40), { branch: 'main' }, '2.1.0')
  await made('e'.repeat(40), { branch: 'main', headAt: 2 }, '2.1.1')
  await reader({ store: one.store }).atTip({ repoId: 1, commit: base, config, branch: 'main' }, 2)
  assert.equal(await lastOf(), head, 'not moved back')
  // One built already, read at the head as a risk scan reads it: the last there, built of none again.
  await one.atTip({ repoId: 1, commit: base, config, branch: 'main' }, 4)
  assert.equal(await lastOf(), base)
  assert.equal(one.builds.length, 0)
  // One being built, as a dependency review asked for it, read as the head meanwhile: the last once made.
  const between = 'f'.repeat(40)
  await one.ask(want(between))
  one.build([want(between, { branch: 'main', headAt: 5 })])
  one.builds.shift().resolve([dep('ms', '2.1.5')])
  await one.settled()
  assert.equal(await lastOf(), between, 'the last once made')
  // One read as the head, still built as the branch is reset to one built already: that one still once it is made.
  await one.ask(want('a'.repeat(40), { branch: 'main', headAt: 6 }))
  await one.atTip({ repoId: 1, commit: between, config, branch: 'main' }, 7)
  one.builds.shift().resolve([dep('ms', '2.1.6')])
  await one.settled()
  assert.equal(await lastOf(), between, 'read as the head again since')
})

test('a build read as a branch\'s head is the last built there once made, though put off, failed or made by another instance, asked for again by one that doesn\'t tell it was', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 1_000_000 })
  const poll = want(head, { branch: 'main' }), scan = { ...poll, headAt: 1_000_000 }
  const lastOf = async one => (await one.last(1, 'main', config))?.commit
  for (const code of ['build-busy', 'build-yielded', 'github-build-failed']) {
    const one = reader()
    one.build([scan])
    await tick()
    one.builds.shift().reject(new BundleBuildError(429, code))
    await one.settled()
    t.mock.timers.tick(60_000)
    one.build([poll])
    await tick()
    one.builds.shift().resolve([dep('ms', '2.1.3')])
    await one.settled()
    assert.equal(await lastOf(one), head, code)
  }
  // Waiting here behind another's, made by another instance meanwhile, and read as the head again before this one comes to it.
  const store = memory(), [one, other] = [reader({ store }), reader({ store })]
  one.build([want(base)])
  await tick()
  one.build([scan])
  other.build([poll])
  await tick()
  other.builds.shift().resolve([dep('ms', '2.1.3')])
  await other.settled()
  assert.equal(await lastOf(other), head, 'made by the other')
  store.kept.delete(`1\0last\0main\0${config}`)
  one.builds.shift().resolve([])
  await one.settled()
  assert.deepEqual([one.builds.length, await lastOf(one)], [0, head], 'found made')
})

test('the last built at a branch\'s head is told with its versions, though its commit\'s own lapsed or an older read built it: one kept before as a commit alone too, the latest read\'s still built', async () => {
  const built = [dep('ms', '2.1.3', { reason: { bundle: 1 } })], one = reader()
  await one.make(want(head, { branch: 'main', headAt: 1 }), built)
  one.store.kept.delete(key(head))
  const cold = reader({ store: one.store })
  assert.deepEqual(await cold.read(1, head, config), pending, 'its own lapsed: to be built again')
  assert.deepEqual(await cold.last(1, 'main', config), { commit: head, dependencies: built, advised: [] }, 'told meanwhile, of that very commit')
  // As kept before those of other ecosystems were: its versions alone.
  one.store.kept.set(`1\0last\0main\0${config}`, { at: 1, value: { commit: head, dependencies: built } })
  assert.deepEqual(await cold.last(1, 'main', config), { commit: head, dependencies: built }, 'kept before those of other ecosystems were, its versions alone')
  // As kept before: a commit alone, by read, its versions apart.
  const older = reader()
  const kept = (read, commit, value) => {
    older.store.kept.set(`1\0${read}\0last\0main\0${config}`, { at: 1, value: commit })
    if (value) older.store.kept.set(`1\0${read}\0${commit}\0${config}`, { at: 1, value })
  }
  kept(STASIS_DEPENDENCIES_READ - 1, base, [dep('ms', '2.1.0')])
  assert.deepEqual(await older.last(1, 'main', config), { commit: base, dependencies: [dep('ms', '2.1.0')] }, 'an older read\'s, whose versions tell no reason')
  kept(STASIS_DEPENDENCIES_READ, head, null)
  assert.equal((await older.last(1, 'main', config)).commit, base, 'not a later read\'s whose versions lapsed')
  kept(STASIS_DEPENDENCIES_READ, head, [dep('ms', '2.1.1')])
  assert.deepEqual(await older.last(1, 'main', config), { commit: head, dependencies: [dep('ms', '2.1.1')] }, 'the latest read\'s')
  older.store.kept.set(`1\0last\0main\0${config}`, { at: 1, value: { commit: base, dependencies: [{ name: 'ms' }] } })
  assert.equal((await older.last(1, 'main', config)).commit, head, 'one kept malformed, not')
})

test('those asked for while one is built wait, and follow it at once: the one of highest priority first, then the one asked for last, each with its latest asker\'s token and branch', async () => {
  const one = reader()
  one.build([want('1'.repeat(40))])
  one.build([want('1'.repeat(40)), want('2'.repeat(40), { priority: 1 }), want('3'.repeat(40), { priority: 4 }), want('4'.repeat(40), { priority: 1, branch: 'old' })])
  await one.ask(want('2'.repeat(40), { token: 'newer' }), want('4'.repeat(40), { token: 'newer' }), want('3'.repeat(40)))
  assert.deepEqual(commits(one), ['1'], 'one at a time; the one being built asked for no more')
  for (let at = 0; at < 4; at++) {
    one.builds[at].resolve([])
    await tick()
    await tick()
  }
  await one.settled()
  assert.deepEqual(commits(one), ['1', '3', '4', '2'], 'the highest priority asked for first, kept where asked for again at less; of the same, the one asked for last')
  assert.deepEqual(one.builds.slice(2).map(({ input, token }) => [input.branch, token]), [['old', 'newer'], [undefined, 'newer']], 'its branch kept where none is said again')
})

test('a failed build is held in this instance, GitHub\'s for less; one whose slot is busy, or that gave it up, or that a long build came before, is built when one is asked for again; one under way stops with the server', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 1_000_000 })
  const warn = mock.method(console, 'warn', () => {})
  t.after(() => warn.mock.restore())
  let stopped = false
  const one = reader({ stopping: () => stopped })
  const fails = async (commit, error) => {
    await one.ask(want(commit))
    one.builds.shift().reject(error)
    await one.settled()
    return one.read(1, commit, config)
  }
  assert.deepEqual(await fails('1'.repeat(40), new BundleBuildError(422, 'config-invalid')), { status: 'failed', error: 'config-invalid', transient: false })
  assert.deepEqual(await fails('2'.repeat(40), new BundleBuildError(422, 'github-build-failed')), { status: 'failed', error: 'github-build-failed', transient: true })
  assert.deepEqual(await fails('3'.repeat(40), new Error('unexpected')), { status: 'failed', error: 'build-failed', transient: true }, 'one failing otherwise, as GitHub\'s')
  assert.equal(one.store.kept.size, 0, 'none kept beyond the instance')
  // A minute on, GitHub's failure is built again as asked; an hour on, the commit's own.
  t.mock.timers.tick(60_000)
  assert.deepEqual([(await one.read(1, '1'.repeat(40), config)).status, await one.read(1, '2'.repeat(40), config)], ['failed', pending])
  t.mock.timers.tick(60 * 60_000)
  assert.deepEqual(await one.read(1, '1'.repeat(40), config), pending)

  // One begun a minute ago or longer is followed by none, lest builds on end outlast what they run behind: the next waits for one to be asked for again.
  await one.ask(want('4'.repeat(40)))
  t.mock.timers.tick(60_000)
  one.build([want('5'.repeat(40)), want('6'.repeat(40))])
  one.builds.shift().resolve([])
  await one.settled()
  assert.equal(one.builds.length, 0)
  // Two minutes not asked for again, one waiting is let go.
  t.mock.timers.tick(2 * 60_000)
  await one.ask(want('6'.repeat(40)))
  assert.deepEqual(commits(one), ['6'], 'the one asked for again; the other let go')
  one.builds.shift().resolve([])
  await one.settled()
  // Busy, or yielding to a build asked for: none tried for ten seconds, then built as asked.
  for (const code of ['build-busy', 'build-yielded']) {
    assert.deepEqual(await fails('1'.repeat(40), new BundleBuildError(429, code)), pending, code)
    await one.ask(want('1'.repeat(40)))
    assert.equal(one.builds.length, 0, 'not tried at once')
    t.mock.timers.tick(10_000)
  }
  await one.ask(want('1'.repeat(40)))
  const [build] = one.builds.splice(0)
  build.signal.addEventListener('abort', () => build.reject(build.signal.reason))
  stopped = true
  t.mock.timers.tick(1000)
  await one.settled()
  assert.equal(build.signal.aborted, true, 'stopped with the server')
  await one.ask(want('1'.repeat(40)))
  assert.equal(one.builds.length, 0, 'none started while it stops')
})

test('a build\'s priority is how many versions the lockfiles beside its stasis.config.json add that want reviews, as the review counts them, all of them; none where it holds to none there', async () => {
  // As the review counts them: those wanting reviews, every one, not those it tells alone.
  const many = Array.from({ length: 250 }, (_, at) => locked(`pkg-${String(at).padStart(3, '0')}`, '1.0.0'))
  const told = { base, head, cut: false, lockfiles: [{ paths: ['app/pnpm-lock.yaml'], more: 50, moreLocked: 0, added: many, locked: many },
    { paths: ['pnpm-lock.yaml'], more: 0, moreLocked: 0, added: [locked('root', '1.0.0')], locked: [locked('root', '1.0.0')] }] }
  const wantedIn = new Map()
  const answer = await reviewedDependencies(told, { required: 1, since: null, canReview: true, lockfiles: { mode: 'exclude', paths: [] }, reviews: [] }, { wantedIn })
  assert.equal(answer.lockfiles[0].added.length, 200, 'as many told as MAX_ADDED')
  assert.deepEqual([...wantedIn].map(([paths, count]) => [paths, count]), [[['app/pnpm-lock.yaml'], 250], [['pnpm-lock.yaml'], 1]])
  assert.equal(wantingBeside(wantedIn, config), 250, 'the lockfile in its directory, every version of its wanting reviews')
  assert.equal(wantingBeside(wantedIn, 'stasis.config.json'), 1, 'another\'s directory, its own')
  assert.equal(wantingBeside(wantedIn, 'web/stasis.config.json'), 0, 'none held to beside it')
  assert.equal(wantingBeside(new Map([[[config], 3]]), config), 0, 'a stasis.config.json\'s own, no lockfile')
  assert.equal(wantingBeside(new Map(), config), 0, 'no review told')
})

// The lockfiles of a commit as read (commit-lockfiles.ts CommitLockfiles).
const lockfiles = (...files) => ({ unread: [], lockfiles: files.map(([path, packages]) => ({ path, packages })) })

test('a Stasis build\'s versions are locked as the nearest lockfile locking each as it was installed locks it: a patched one by its patch, one none locks told so', () => {
  const read = lockfiles(['pnpm-lock.yaml', [locked('tool', '1.0.0'), locked('ms', '2.1.3'), locked('deep', '1.0.0')]],
    ['app/pnpm-lock.yaml', [locked('tool', '1.0.0', { patchHash: PATCH, patchPath: 'patches/tool.patch' }), locked('ms', '2.1.3', { integrity: sri('another ms') })]])
  const found = lockedVersions([dep('tool', '1.0.0', { patch: PATCH }), dep('tool', '1.0.0'), dep('ms', '2.1.3'), dep('deep', '1.0.0'), dep('gone', '1.0.0'), dep('gone', '1.0.0', { patch: PATCH }),
    { name: 'unattested', version: '1.0.0' }], read)
  assert.deepEqual(found.locked, [locked('tool', '1.0.0', { patchHash: PATCH, patchDir: 'app', patchPath: 'app/patches/tool.patch' }), locked('tool', '1.0.0'), locked('ms', '2.1.3'), locked('deep', '1.0.0')],
    'the build\'s patched one as the nearest locking it patched locks it, its patch\'s file from the root; unpatched, as the one above does; ms by the integrity installed, not the nearer one\'s')
  assert.deepEqual(found.unlocked, [{ name: 'gone', version: '1.0.0' }, { name: 'unattested', version: '1.0.0' }], 'each once')
  assert.deepEqual([found.versions, found.paths], [5, ['app/pnpm-lock.yaml', 'pnpm-lock.yaml']])
  // One telling nothing of how it was installed, and one installed as no lockfile locks it: as the nearest locking it at all does, every one of its.
  const loose = lockedVersions([{ name: 'tool', version: '1.0.0' }, dep('ms', '2.1.3', { patch: 'cd'.repeat(32) })], read)
  assert.deepEqual(loose.locked, [locked('tool', '1.0.0', { patchHash: PATCH, patchDir: 'app', patchPath: 'app/patches/tool.patch' }), locked('ms', '2.1.3', { integrity: sri('another ms') })])
  assert.deepEqual(bundleDependencies([{ name: 'tool', version: '1.0.0' }, { name: 'gone', version: '1.0.0' }], read, head).told.lockfiles[0].locked, [loose.locked[0]], 'as a bundle\'s are')
})

test('a stasis.config.json is told as a directory of a pull request\'s dependencies: what its entries reach at the head that they didn\'t at its merge base, or that it is still built, or why it couldn\'t be', async () => {
  const reads = { [head]: { status: 'ready', dependencies: [dep('ms', '2.1.3'), dep('kept', '1.0.0'), dep('tool', '1.0.0', { patch: PATCH }), dep('gone', '1.0.0')] },
    [base]: { status: 'ready', dependencies: [dep('ms', '2.1.2'), dep('kept', '1.0.0'), dep('tool', '1.0.0')] } }
  const asked = []
  const read = commit => { asked.push(commit); return Promise.resolve(reads[commit]) }
  const at = { [head]: lockfiles(['app/pnpm-lock.yaml', [locked('ms', '2.1.3'), locked('kept', '1.0.0'), locked('tool', '1.0.0', { patchHash: PATCH }), locked('unreached', '9.0.0')]],
    ['other/pnpm-lock.yaml', [locked('gone', '1.0.0')]]),
  [base]: lockfiles(['pnpm-lock.yaml', [locked('ms', '2.1.2'), locked('kept', '1.0.0'), locked('tool', '1.0.0')]], ['app/sub/yarn.lock', [locked('ms', '2.1.3')]]) }
  const held = []
  const lockedAt = (commit, holds) => {
    held.push([commit, at[commit].lockfiles.map(({ path }) => path).filter(holds)])
    return Promise.resolve({ unread: [], lockfiles: at[commit].lockfiles.filter(({ path }) => holds(path)) })
  }
  const dir = await stasisDirectory(config, base, head, read, lockedAt)
  assert.deepEqual(asked.toSorted(), [head, base].toSorted(), 'both asked for at once')
  assert.deepEqual(held, [[head, ['app/pnpm-lock.yaml']], [base, ['pnpm-lock.yaml']]], 'each commit\'s versions as the lockfiles in its directory or above lock them there')
  const gone = { name: 'gone', version: '1.0.0', source: 'registry', unlocked: true }
  const both = [{ commit: head, built: true }, { commit: base, built: true }]
  assert.deepEqual(dir, { paths: [config], builds: both, more: 0, moreLocked: 0,
    added: [gone, { ...locked('ms', '2.1.3'), was: ['2.1.2'] }, { ...locked('tool', '1.0.0', { patchHash: PATCH, patchDir: 'app' }), was: ['1.0.0'] }],
    locked: [locked('ms', '2.1.3'), locked('kept', '1.0.0'), locked('tool', '1.0.0', { patchHash: PATCH, patchDir: 'app' }), gone] },
  'a version newly patched is new; one the lockfile locks that nothing reaches, not told; one no lockfile laying it out locks, told so')
  const branch = await stasisDirectory(config, null, head, read, lockedAt)
  assert.deepEqual([branch.added, branch.locked, branch.builds], [[], dir.locked, [{ commit: head, built: true }]], 'a default branch\'s, of no base, adds none, its head\'s build alone')
  asked.length = 0
  const unbased = await stasisDirectory(config, base, head, read, lockedAt, true)
  assert.deepEqual([asked, unbased.added.map(pkg => [pkg.name, pkg.was ?? null]), unbased.locked, unbased.builds],
    [[head], [['gone', null], ['kept', null], ['ms', null], ['tool', null]], dir.locked, [{ commit: head, built: true }]],
    'a pull request\'s read without its base: that never built, every version at the head new')

  // Reviewed as a lockfile's directory is: by its patch, one unlocked failing it.
  const state = { required: 1, since: null, canReview: true, lockfiles: { mode: 'include', paths: [config] }, reviews: [] }
  const told = { base, head, cut: false, lockfiles: [{ paths: ['package-lock.json'], more: 0, moreLocked: 0, added: [locked('elsewhere', '1.0.0')], locked: [locked('elsewhere', '1.0.0')] }, dir] }
  const answer = await reviewedDependencies(told, state)
  assert.deepEqual(answer.lockfiles.map(one => one.paths), [[config]], 'the lockfiles it holds to none of left out, its own directory told')
  assert.deepEqual(answer.lockfiles[0].added.map(pkg => [pkg.name, pkg.patch?.hash ?? null, pkg.unsupported ?? pkg.reviews]), [['gone', null, 'unlocked'], ['ms', null, 0], ['tool', PATCH, 0]])
  assert.deepEqual(answer.lockfiles[0].unsupported, [{ name: 'gone', version: '1.0.0', source: 'registry', unsupported: 'unlocked' }])
  assert.deepEqual([answer.review.toReview, answer.review.unreviewed, answer.review.unsupported], [2, 1, 1])

  // Still to be built, either of them: told so, the other asked for all the same, each told made or not.
  for (const unbuilt of [head, base]) {
    asked.length = 0
    const waiting = await stasisDirectory(config, base, head, commit => read(commit).then(known => commit === unbuilt ? pending : known), lockedAt)
    assert.deepEqual([waiting, asked.length], [{ paths: [config], builds: both.map(one => ({ ...one, built: one.commit !== unbuilt })), error: 'stasis-pending' }, 2], unbuilt)
  }
  const failing = (commit, failure) => stasisDirectory(config, base, head, one => read(one).then(known => one === commit ? { status: 'failed', ...failure } : known), lockedAt)
  assert.deepEqual(await failing(head, { error: 'config-invalid', transient: false }), { paths: [config], builds: both, error: 'stasis-failed', detail: 'config-invalid' },
    'a failed one done with')
  assert.deepEqual(await failing(base, { error: 'github-rate-limited', transient: true }), { paths: [config], builds: both, error: 'stasis-failed', detail: 'github-rate-limited' },
    'GitHub failing its merge base\'s')
  const baseless = await failing(base, { error: 'config-invalid', transient: false })
  assert.deepEqual(baseless.added.map(pkg => [pkg.name, pkg.was]), [['gone', undefined], ['kept', undefined], ['ms', undefined], ['tool', undefined]],
    'a merge base that couldn\'t be built of its own reaches nothing: every version at the head is new')
})

test('a version a lockfile locks that the stasis.config.json beside it reaches not is marked as its package manager\'s alone to ask for; none till Stasis has built it, nor one asked for otherwise', () => {
  const directory = (paths, lockedThere, added = []) => ({ paths, added, more: 0, locked: lockedThere, moreLocked: 0 })
  const [ms, kept, dev, tool, shared, far] = ['ms', 'kept', 'dev', 'tool', 'shared', 'far'].map(name => locked(name, '1.0.0'))
  const patched = locked('tool', '1.0.0', { patchHash: PATCH })
  const told = (...dirs) => ({ base, head, cut: false, lockfiles: dirs })
  const marks = answer => answer.lockfiles.map(one => 'error' in one ? one.error
    : Object.fromEntries(['added', 'locked'].map(list => [list, one[list].filter(pkg => pkg.unreached).map(pkg => `${pkg.name}${pkg.patchHash ? '+patch' : ''}`)])))
  const none = { added: [], locked: [] }
  // app: its lockfile and its stasis.config.json, held to together; web: a stasis.config.json alone; tools: a lockfile alone.
  const app = directory(['app/pnpm-lock.yaml'], [ms, kept, dev, tool, shared, far], [{ ...ms, was: ['0.9.0'] }, dev])
  const reach = directory([config], [ms, kept, patched], [ms])
  const web = directory(['web/stasis.config.json'], [far])
  const tools = directory(['tools/package-lock.json'], [shared, locked('lint', '1.0.0')], [shared])
  const answer = withReach(told(app, reach, web, tools))
  assert.deepEqual(marks(answer), [{ added: ['dev'], locked: ['dev', 'tool'] }, none, none, none],
    'dev, which nothing reaches, and tool, reached patched alone; not ms and kept, asked for by both, far, another\'s to reach, nor shared, a lockfile\'s with none beside it')
  assert.deepEqual([answer.lockfiles[0].added[0], answer.lockfiles[0].locked[0], app.locked[2]], [{ ...ms, was: ['0.9.0'] }, ms, dev], 'the rest as they were, those told untouched')
  assert.deepEqual(marks(withReach(told(tools, web))), [none, none], 'a lockfile with none beside it; a stasis.config.json alone')
  assert.deepEqual(marks(withReach(told(directory(['pnpm-lock.yaml'], [dev]), reach))), [none, none], 'one above it is not beside it')
  // Still built, or failed, or reaching more than are told: its lockfile's told as they are, till it is built.
  for (const unknown of [{ paths: [config], error: 'stasis-pending' }, { paths: [config], error: 'stasis-failed', detail: 'config-invalid' }, { ...reach, moreLocked: 1 }]) {
    const lazy = withReach(told(app, unknown))
    assert.deepEqual(lazy.lockfiles[0], app, JSON.stringify(unknown.error ?? 'cut'))
  }
  assert.deepEqual(marks(withReach(told(app, { paths: ['app/package-lock.json'], error: 'lockfile-unreadable' }, reach)))[0], { added: ['dev'], locked: ['dev', 'tool', 'shared', 'far'] })
  // A default branch's, its lockfiles' versions told as one: by what each lockfile locks.
  const branch = told(directory(['app/pnpm-lock.yaml', 'tools/package-lock.json'], [ms, kept, dev, shared]), reach)
  assert.deepEqual(marks(withReach(branch, [{ path: 'app/pnpm-lock.yaml', packages: [ms, kept, dev, shared] }, { path: 'tools/package-lock.json', packages: [shared] }]))[0], { added: [], locked: ['dev'] })
})
