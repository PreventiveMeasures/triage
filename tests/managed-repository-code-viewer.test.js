import assert from 'node:assert/strict'
import { setImmediate, setTimeout } from 'node:timers/promises'
import { beforeEach, mock, test } from 'node:test'
import './_polyfills.js'
import { templateText } from './_lit.js'
import { bundleSourcesAsMap } from '../common/bundle-sources.js'
import { managedRoutePath, parseManagedRoute } from '../common/managed/routes.js'
import { beginViewNavigation } from '../ui/view/view-navigation.js'

const state = {}
const contentsRequests = [], navigations = [], pushes = [], requests = [], showings = [], signals = []
let answer = null, contents = null, refsReads = 0
const refsListed = { defaultBranch: 'main', branches: ['main', 'develop'], tags: ['v1'] }
let refsAnswer = () => Promise.resolve(refsListed)
mock.module('../client/index.js', { exports: {
  state, isManagedUiMode: () => true, ensureBundleFindingsIndexed() {}, hasBundleFileHashes() {},
  readBundle() {}, readBundleIndex() {}, recordBundleFileHashes() {}, saveBundleIndex() {},
} })
mock.module('../ui/view/render.js', { exports: { render() {} } })
mock.module('../ui/view/graph/state.js', { exports: { cleanupGraph2() {}, graph2: {} } })
mock.module('../ui/view/managed-history.js', { namedExports: { managedHistory: { active: true, navigate: route => { navigations.push(route) },
  pushRoute: route => { pushes.push(route) }, showing: route => { showings.push([route, state.currentView, state.repositoryCodeOpening ?? null]) } } } })
mock.module('../ui/view/client-managed.js', { exports: {
  fetchRepositoryCode(repoId, ref, path, options) { requests.push([repoId, ref, path]); signals.push(options?.signal); return answer(repoId, ref, path) },
  // The commit alone asked for, `'commit'`.
  fetchRepositoryContents(repoId, ref, path, options) { contentsRequests.push([repoId, ref, path, ...options?.commitOnly ? ['commit'] : []]); return contents(repoId, ref, path) },
  fetchBrowsableRepositories: () => Promise.resolve([{ repoId: 7, fullName: 'org/repo' }, { repoId: 8, fullName: 'org/other' }]),
  fetchRepositoryRefs: () => { refsReads++; return refsAnswer() },
  fetchBundleContents() {}, fetchBundleMetadata() {},
} })
// The Activity views' first reads asked for as their bundle loads.
const prefetches = []
let idleLoads = 0
mock.module('../ui/view/activity-load.js', { exports: { loadActivityWhenIdle() { idleLoads++ }, prefetchActivityView(...args) { prefetches.push(args) } } })
const { openRepositoryCodeRoute, openRepositoryCodeTab, repositoryRefs, repositoryCodeDetails, repositoryCodeEntries, repositoryCodeEntry, repositoryCodePending, repositoryCodeRoute, shownRevision } = await import('../ui/view/repository-code.js')
const { bundleFileGithub } = await import('../ui/view/bundle-file-github.js')
const { repositoryCompareSource } = await import('../ui/view/repository-compare.js')
const { managedTabLocation } = await import('../ui/view/managed-bundle-navigation.js')
const { activitySubtab, pickActivitySubtab } = await import('../ui/view/repository-activity.js')

const commit = 'c'.repeat(40), develop = 'd'.repeat(40)
const data = {
  repoId: 7, repo: 'org/repo', commit, path: 'packages/app', tree: 't'.repeat(40),
  files: [['README.md', 6, '# app\n'], ['logo.png', 4, null, 'sha256-png'], ['src/index.js', 10, 'export {}\n']],
}

// The directory asked for, read at a commit, at once or as told to be.
const readAt = (at, until = Promise.resolve()) => (repoId, ref, path) => until.then(() => ({ ...data, commit: at, path }))
function holdAt(at) {
  const { promise, resolve } = Promise.withResolvers()
  answer = readAt(at, promise)
  return resolve
}

// The route of a tab of the repository's root at `commit`, and what makes it
// one of a branch's head; a route opened, as one still wanted; and one parsed.
const at = (bundleTab, more) => ({ view: 'repository-code', repoId: 7, commit, path: '', bundleTab, ...more })
const branch = name => ({ commit: null, ref: `heads/${name}`, revision: { kind: 'branch', name } })
const open = (route, current = () => true, render = () => {}) => openRepositoryCodeRoute(route, current, render)
const parse = path => parseManagedRoute(new URL(path, 'https://triage.test'))

let session = 0
beforeEach(() => {
  beginViewNavigation()
  for (const noted of [contentsRequests, navigations, prefetches, pushes, requests, showings, signals]) noted.length = 0
  answer = readAt(commit)
  contents = () => Promise.resolve({ commit, entries: [] })
  refsAnswer = () => Promise.resolve(refsListed)
  // A session of its own each, so nothing kept from another test answers.
  Object.assign(state, { currentView: 'findings', bundles: [], bundleDetails: null, selectedBundle: null, bundleDetailsTab: 'overview',
    bundleSourceFile: null, bundleCodeFileRequest: null, repositoryCodeOpening: null, repositoryCodePending: null, reports: [], currentManagedTeam: 'team', riskView: {},
    managedSession: { id: `s-${++session}`, role: 'manage' } })
  globalThis.document = { body: { classList: { remove() {} } }, querySelector: () => null }
})

test('a directory\'s route names its repository by id, the commit, its path and the tab, Code by default; without a commit, the repository alone', () => {
  const route = at('code', { path: 'packages/my app', file: 3, line: 4, endLine: 9 })
  const path = managedRoutePath(route)
  assert.equal(path, `/repo/7/${commit}/code/3?path=packages/my%20app#L4-L9`)
  assert.deepEqual(parse(path), route)
  assert.equal(managedRoutePath(at('code')), `/repo/7/${commit}`)
  assert.equal(managedRoutePath(at('treemap')), `/repo/7/${commit}/treemap`)
  assert.deepEqual(parse(`/repo/7/${commit}/search`), at('search'))
  // A repository alone opens its default branch's head; a revision held in
  // memory (`ref`) opens there, the route its URL alone.
  assert.equal(managedRoutePath({ view: 'repository-code', repoId: 7 }), '/repo/7')
  assert.equal(managedRoutePath(at('search', { commit: null, ref: 'heads/develop', path: 'src' })), '/repo/7?path=src')
  assert.deepEqual(parse('/repo/7'), at('code', { commit: null }))
  for (const bad of [{ commit: 'abc' }, { repoId: 0 }, { path: '../x' }, { path: 'a//b' }, { path: ' a' }, { bundleTab: 'review' }, { bundleTab: 'compare', compareCommit: 'main' }]) {
    assert.equal(managedRoutePath(at('code', bad)), null, JSON.stringify(bad))
  }
  // Compare names the commit compared with, then its mode past the Overview.
  const compared = at('compare', { path: 'src', compareCommit: develop, compareMode: 'code' })
  assert.equal(managedRoutePath(compared), `/repo/7/${commit}/compare/${develop}/code?path=src`)
  assert.deepEqual(parse(managedRoutePath(compared)), compared)
  assert.equal(managedRoutePath({ ...compared, compareMode: undefined }), `/repo/7/${commit}/compare/${develop}?path=src`)
  assert.equal(managedRoutePath({ ...compared, bundleTab: 'search' }), `/repo/7/${commit}/search?path=src`, 'only Compare names one')
  // Links from before it moved, under /manage/code/, open the same and are
  // named under /repo/ again.
  for (const legacy of [`/manage/code/7/${commit}/code/3?path=packages/my%20app#L4-L9`, '/manage/code/7', `/manage/code/7/${commit}/history?path=src`]) {
    const parsed = parse(legacy)
    assert.deepEqual(parsed, parse(legacy.replace('/manage/code/', '/repo/')), legacy)
    assert.match(managedRoutePath(parsed), /^\/repo\/7(?:[/?#]|$)/u)
  }
  for (const bad of ['/manage/code', '/repo', '/repos/7', `/repo/7/${commit}/search/2`, `/repo/7/${commit.toUpperCase()}`, `/repo/7/${commit}?path=a/./b`,
    `/repo/x/${commit}`, '/repo/7/search', `/repo/7/${commit}/compare/main`, `/repo/7/${commit}/compare/${commit}/x`,
    `/repo/7/${commit}/code/${commit}`]) {
    assert.equal(parse(bad), null, bad)
  }
})

test('a directory shows as a bundle of its files, text alone as source, opening on its readme, its files linked on GitHub at the commit', () => {
  const entry = repositoryCodeEntry(data)
  assert.deepEqual(entry, { integrity: `repository:7:${commit}:packages/app`, kind: 'sourcemap', name: 'org/repo/packages/app@ccccccc', size: 20,
    repository: { repoId: 7, repo: 'org/repo', commit, path: 'packages/app', revision: null } })
  const details = repositoryCodeDetails(entry, data)
  assert.deepEqual([...bundleSourcesAsMap(details)], [['README.md', '# app\n'], ['src/index.js', 'export {}\n']])
  assert.deepEqual([...details.npmBinaries], [['logo.png', { size: 4, digest: 'sha256-png' }]])
  assert.deepEqual(details.npmEntries, ['README.md', 'src/index.js'], 'text alone')
  assert.deepEqual(repositoryCodeEntries(['docs/README.md', 'README', 'readme.md', 'index.js']), ['readme.md', 'README', 'index.js', 'docs/README.md'])
  assert.deepEqual(repositoryCodeEntries(['index.js']), ['index.js'])
  const sizes = new Map([['libraries/abc/src/__tests__/_fixtures.json', 4 << 20], ['libraries/abc/index.js', 50], ['libraries/README.md', 10],
    ['tsconfig.json', 500], ['package.json', 300]])
  const paths = [...sizes.keys()]
  assert.equal(repositoryCodeEntries(paths, sizes)[0], 'package.json', 'its package.json, where it has no readme')
  const workspace = ['tsconfig.json', 'node_modules/dep/package.json', 'packages/lib/package.json', 'app/package.json', 'app/src/index.js']
  assert.equal(repositoryCodeEntries(workspace)[0], 'app/package.json', 'else its top-most package.json outside node_modules, first in path order')
  assert.equal(repositoryCodeEntries(['README.md', ...workspace])[0], 'README.md', 'a readme before it')
  assert.equal(repositoryCodeEntries(paths.filter(path => path !== 'package.json'), sizes)[0], 'tsconfig.json', 'its largest file at its top')
  assert.equal(repositoryCodeEntries(paths.filter(path => path.includes('/')), sizes)[0], 'libraries/README.md', 'else the largest a level down')
  assert.equal(repositoryCodeEntries(paths.filter(path => path.startsWith('libraries/abc/')), sizes)[0], 'libraries/abc/index.js', 'never a fixture deeper')
  assert.equal(bundleFileGithub(details, 'src/index.js').href, `https://github.com/org/repo/blob/${commit}/packages/app/src/index.js`)
  assert.equal(bundleFileGithub(repositoryCodeDetails(repositoryCodeEntry({ ...data, path: '' }), data), 'src/index.js').href,
    `https://github.com/org/repo/blob/${commit}/src/index.js`)
  assert.deepEqual(repositoryCodeRoute(entry, 'overview'), at('code', { path: 'packages/app' }))
})

test('a repository alone opens its default branch\'s head, its route then naming the commit, and its header the default branch', async () => {
  const rendered = []
  const opened = at('code', { commit: null })
  const route = await open(opened, () => true, () => rendered.push([state.currentView, state.repositoryCodeOpening?.revision]))
  assert.deepEqual(requests, [[7, '', '']])
  assert.deepEqual(rendered, [['repository-code', { kind: 'branch', name: null }], ['bundles', undefined]], 'its header shows while it opens')
  // So does its address, as its header shows, before it opens.
  assert.equal(showings.length, 1)
  assert.equal(showings[0][0], opened)
  assert.deepEqual(showings[0].slice(1).map(value => value?.repoId ?? value), ['repository-code', 7])
  assert.equal(managedRoutePath(route), `/repo/7/${commit}`)
  const { repository } = state.bundles[0]
  assert.deepEqual(repository.revision, { kind: 'branch', name: null })
  assert.deepEqual(shownRevision(repository, null), { kind: 'branch', name: '' })
  assert.deepEqual(shownRevision(repository, { status: 'ready', value: { defaultBranch: 'main' } }), { kind: 'branch', name: 'main' })
  // Its commit's own route, as Back or a reload gives it, names it as it was opened.
  state.currentView = 'findings'
  await open(at('code'))
  assert.deepEqual(requests.at(-1), [7, commit, ''])
  assert.deepEqual(state.bundles[0].repository.revision, { kind: 'branch', name: null })
  // A commit no name opened shows as one.
  state.currentView = 'findings'
  const other = 'd'.repeat(40)
  answer = readAt(other)
  await open(at('code', { commit: other }))
  assert.deepEqual(shownRevision(state.bundles[0].repository, null), { kind: 'commit', name: other })
  // Once the repository's branches and tags arrive, by the branch whose head
  // it is, the default branch first, else the tag on it.
  const listed = (branchCommits, tagCommits = []) => ({ status: 'ready', value: { defaultBranch: 'main', branches: [], tags: [], branchCommits, tagCommits } })
  const linked = state.bundles[0].repository
  assert.deepEqual(shownRevision(linked, listed([{ name: 'develop', sha: other }, { name: 'main', sha: other }], [{ name: 'v1', sha: other }])),
    { kind: 'branch', name: 'main' })
  assert.deepEqual(shownRevision(linked, listed([{ name: 'develop', sha: other }, { name: 'main', sha: commit }])), { kind: 'branch', name: 'develop' })
  assert.deepEqual(shownRevision(linked, listed([{ name: 'main', sha: commit }], [{ name: 'v2', sha: commit }, { name: 'v1', sha: other }])),
    { kind: 'tag', name: 'v1' })
  assert.deepEqual(shownRevision(linked, listed([{ name: 'main', sha: commit }])), { kind: 'commit', name: other })
  assert.deepEqual(shownRevision(linked, { status: 'ready', value: { defaultBranch: 'main', branches: [], tags: [] } }), { kind: 'commit', name: other },
    'a server answering no commits names none')
  assert.deepEqual(shownRevision({ ...linked, revision: { kind: 'tag', name: 'v9' } }, listed([{ name: 'main', sha: other }])), { kind: 'tag', name: 'v9' },
    'one opened by a name, by that')
})

test('opening a directory shows it in the bundle view at the file its route names; another tab keeps it; another revision keeps it until it opens', async () => {
  const route = await open(at('code', { path: 'packages/app', file: 2, line: 4, repo: 'org/repo' }))
  assert.deepEqual(requests, [[7, commit, 'packages/app']])
  assert.equal(state.currentView, 'bundles')
  assert.equal(state.selectedBundle, `repository:7:${commit}:packages/app`)
  assert.deepEqual(state.bundleCodeFileRequest, { bundle: `repository:7:${commit}:packages/app`, file: 2, line: 4 })
  assert.equal(state.currentManagedTeam, null)
  assert.equal(managedRoutePath(route), `/repo/7/${commit}/code/2?path=packages/app#L4`)

  const details = state.bundleDetails
  const search = await open(at('search', { path: 'packages/app' }))
  assert.equal(requests.length, 1)
  assert.equal(state.bundleDetails, details)
  assert.equal(managedRoutePath(search), `/repo/7/${commit}/search?path=packages/app`)

  // A branch picked in the header: the directory shown stays until it opens.
  const rendered = []
  answer = readAt(develop)
  const switched = await open(at('search', { ...branch('develop'), path: 'packages/app' }), () => true, () => rendered.push(state.currentView))
  assert.deepEqual(requests.at(-1), [7, 'heads/develop', 'packages/app'])
  assert.deepEqual(rendered, ['bundles'])
  assert.equal(managedRoutePath(switched), `/repo/7/${develop}/search?path=packages/app`)
  assert.deepEqual(state.bundles[0].repository.revision, { kind: 'branch', name: 'develop' })

  // A file picked by its path opens Code on it.
  state.currentView = 'findings'
  answer = readAt(commit)
  await open(at('code', { path: 'packages/app', filePath: 'src/index.js' }))
  assert.deepEqual(state.bundleCodeFileRequest, { bundle: `repository:7:${commit}:packages/app`, path: 'src/index.js' })
})

test('another revision loading names itself in place of the directory shown, which waits under it till it opens, fails or is given up', async () => {
  await open(at('code'))
  const shown = state.bundles[0]
  assert.equal(repositoryCodePending(shown), null)
  const finish = holdAt(develop)
  const switching = open(at('code', branch('develop')))
  assert.equal(state.currentView, 'bundles')
  assert.equal(state.bundles[0], shown, 'the directory shown stays')
  assert.deepEqual({ ...repositoryCodePending(shown), repo: undefined }, { repoId: 7, repo: undefined, commit: null, ref: 'heads/develop', path: '',
    revision: { kind: 'branch', name: 'develop' }, tab: 'code' }, 'its revision as asked for, and the tab it opens on')
  finish()
  await switching
  assert.equal(state.bundles[0].repository.commit, develop)
  assert.equal(state.repositoryCodePending, null)

  // Given up, or superseded, the one shown is itself again.
  answer = () => Promise.reject(new DOMException('Managed session changed', 'AbortError'))
  assert.equal(await open(at('code', branch('main'))), false)
  assert.equal(state.repositoryCodePending, null)
  assert.equal(state.bundles[0].repository.commit, develop)
  answer = readAt(commit)
  assert.equal(await open(at('code'), () => false), false)
  assert.equal(state.repositoryCodePending, null)
})

test('a directory that fails to open says why at its route, and lists its directories to open instead where it is too large or has none to read', async () => {
  // Too large, it names the commit the branch was read at, its route naming
  // it, as History reads it, and its directories are listed there.
  answer = () => Promise.reject(Object.assign(new Error('This directory is too large to open here.'), { status: 413, code: 'directory-too-large', commit: commit.toUpperCase() }))
  contents = () => Promise.resolve({ commit, entries: [{ name: 'src', path: 'src', type: 'dir' }, { name: 'README.md', path: 'README.md', type: 'file' }, { name: 'docs', path: 'docs', type: 'dir' }] })
  const route = await open(at('treemap', { commit: null }))
  assert.deepEqual(route, at('treemap'))
  assert.equal(managedRoutePath(route), `/repo/7/${commit}/treemap`)
  assert.equal(state.currentView, 'repository-code')
  assert.equal(state.repositoryCodeOpening.error, 'This directory is too large to open here.')
  assert.equal(state.repositoryCodeOpening.commit, commit)
  assert.equal(state.repositoryCodeOpening.code, 'directory-too-large')
  await setImmediate()
  assert.deepEqual(contentsRequests, [[7, '', '', 'commit'], [7, commit, '']], 'its root\'s commit, for its Treemap to draw at as it opened, then its directories listed')
  assert.deepEqual(state.repositoryCodeOpening.listing, { commit, directories: [{ name: 'docs', path: 'docs', type: 'dir' }, { name: 'src', path: 'src', type: 'dir' }] })
  // Another of its tabs fails as it did, its Commits showing, nothing read again.
  assert.deepEqual(await open(at('commits')), at('commits'))
  assert.equal(state.repositoryCodeOpening.tab, 'commits')
  assert.equal(requests.length, 1)

  // Any other failure lists none.
  answer = () => Promise.reject(Object.assign(new Error('GitHub couldn’t be reached.'), { status: 502, code: 'github-unreachable' }))
  await open(at('code', { path: 'src' }))
  await setImmediate()
  assert.equal(contentsRequests.length, 2)
  assert.equal(state.repositoryCodeOpening.listing, undefined)

  // Asked for with no tab.
  const app = { view: 'repository-code', repoId: 7, commit, path: 'packages/app' }
  answer = () => Promise.resolve({ ...data, path: 'elsewhere' })
  await open(app)
  assert.equal(state.repositoryCodeOpening.error, 'The server answered with another directory.')
  answer = readAt(commit)
  assert.equal(await open(app, () => false), false)
  assert.notEqual(state.currentView, 'bundles')
  // Left for another page, what it read let go.
  beginViewNavigation()
  await setTimeout(0)
  answer = () => Promise.reject(new DOMException('Managed session changed', 'AbortError'))
  assert.equal(await open(app), false)
})

test('while a directory opens, each of its tabs opens it: an Activity view at once, its files read on behind it, the tab it opens on taking them as read; given up once left', async () => {
  // Each route as a navigation opens it, the latest alone current.
  let latest = 0
  const navigate = route => {
    beginViewNavigation()
    const mine = ++latest
    return open(route, () => mine === latest, () => {})
  }
  const finish = holdAt(commit)
  const app = { commit: null, path: 'packages/app' }
  const code = navigate(at('code', app))
  assert.deepEqual([state.currentView, requests], ['repository-code', [[7, '', 'packages/app']]])
  // Pulse picked meanwhile: shown at the commit its root is read at, the files still read.
  const pulse = await navigate(at('pulse', app))
  assert.deepEqual([pulse.commit, state.repositoryCodeOpening.tab, state.repositoryCodeOpening.historyOnly], [commit, 'pulse', true])
  await setTimeout(0)
  assert.deepEqual([requests.length, signals[0].aborted], [1, false], 'its files read on')
  // Code again, as its tabs give it, at that commit: the same read taken.
  const back = navigate(at('code', { ...app, commit }))
  assert.equal(requests.length, 1, 'none read again')
  finish()
  assert.equal(await code, false, 'the first given up')
  assert.equal(managedRoutePath(await back), `/repo/7/${commit}?path=packages/app`)
  assert.deepEqual([state.currentView, state.bundleDetailsTab, state.bundles[0].repository.path], ['bundles', 'code', 'packages/app'])

  // Left for another page while it reads: given up.
  answer = () => new Promise(() => {})
  void navigate(at('search', { ...app, path: 'src' }))
  beginViewNavigation()
  await setTimeout(0)
  assert.equal(signals.at(-1).aborted, true)
})

test('opening on its Treemap, a directory shows at its commit while its files are read, for its Treemap to draw their sizes meanwhile, in place of one shown', async () => {
  await open(at('code'))
  const finish = holdAt(develop)
  const opening = open(at('treemap', { commit: develop, path: 'packages/app' }))
  assert.equal(state.repositoryCodePending, null, 'the one shown not kept')
  assert.equal(state.currentView, 'repository-code')
  assert.deepEqual([state.repositoryCodeOpening.commit, state.repositoryCodeOpening.path, state.repositoryCodeOpening.tab], [develop, 'packages/app', 'treemap'])
  assert.equal(contentsRequests.length, 0, 'its commit named, none listed')
  finish()
  await opening
  assert.equal(state.currentView, 'bundles')
  assert.equal(state.bundles[0].repository.commit, develop, 'its files read, drawn by them')

  // Its route naming none, the repository's root's commit read, as its files
  // are read.
  contents = () => Promise.resolve({ commit: develop.toUpperCase(), entries: [] })
  const finishNamed = holdAt(develop)
  const named = open(at('treemap', branch('develop')))
  assert.equal(state.repositoryCodeOpening.commit, null)
  await setImmediate()
  assert.deepEqual(contentsRequests, [[7, 'heads/develop', '', 'commit']])
  assert.equal(state.repositoryCodeOpening.commit, develop)
  assert.deepEqual(requests.at(-1), [7, 'heads/develop', ''], 'its files read all the while')
  finishNamed()
  await named
  assert.equal(state.currentView, 'bundles')

  // On another tab, none is listed.
  contentsRequests.length = 0
  answer = readAt(commit)
  await open(at('code', { commit: null, ref: 'heads/main', path: 'src' }))
  await setImmediate()
  assert.equal(contentsRequests.length, 0)
})

test('a repository\'s branches and tags read again as its code opens anew show those read before meanwhile, kept where that read fails', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const named = { ...refsListed, branchCommits: [{ name: 'main', sha: commit }] }
  refsAnswer = () => Promise.resolve(named)
  repositoryRefs(7)
  await setImmediate()
  const linked = { repoId: 7, commit, revision: null }
  assert.deepEqual(shownRevision(linked, repositoryRefs(7)), { kind: 'branch', name: 'main' })
  // Another tab opening within half a minute reads none.
  const read = refsReads
  await open(at('pulse'))
  repositoryRefs(7)
  assert.equal(refsReads, read, 'read just now')
  // One opening later reads them again; the header names the commit as before till they arrive.
  t.mock.timers.tick(30_000)
  let arrive
  refsAnswer = () => new Promise(resolve => { arrive = resolve })
  await open(at('commits'))
  assert.deepEqual(shownRevision(linked, repositoryRefs(7)), { kind: 'branch', name: 'main' }, 'not the commit meanwhile')
  assert.equal(refsReads, read + 1)
  assert.equal(repositoryRefs(7).status, 'ready')
  arrive({ ...refsListed, branchCommits: [{ name: 'develop', sha: commit }] })
  await setImmediate()
  assert.deepEqual(shownRevision(linked, repositoryRefs(7)), { kind: 'branch', name: 'develop' }, 'what GitHub tells now, once it does')
  // One failing keeps them.
  t.mock.timers.tick(30_000)
  refsAnswer = () => Promise.reject(new Error('GitHub is down.'))
  await open(at('issues'))
  repositoryRefs(7)
  await setImmediate()
  assert.deepEqual(shownRevision(linked, repositoryRefs(7)), { kind: 'branch', name: 'develop' })
  assert.equal(refsReads, read + 2)
  repositoryRefs(7)
  assert.equal(refsReads, read + 2, 'not read again till its code opens anew')
})

test('History at a commit opens alone, reading none of the directory\'s files, its other tabs opening them', async t => {
  repositoryRefs(7)
  await setImmediate()
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 60_000 })
  const read = refsReads
  const route = await open(at('commits', { path: 'packages/app' }))
  assert.deepEqual(route, at('commits', { path: 'packages/app' }))
  assert.deepEqual(requests, [], 'no files read')
  assert.equal(state.currentView, 'repository-code')
  assert.equal(state.repositoryCodeOpening.historyOnly, true)
  assert.equal(state.repositoryCodeOpening.commit, commit)
  repositoryRefs(7)
  assert.equal(refsReads, read + 1, 'its branches and tags read again as it opens')
  openRepositoryCodeTab(state.repositoryCodeOpening, 'code')
  assert.deepEqual(navigations, [at('code', { path: 'packages/app' })])
  // Code, at its route, reads them.
  await open(navigations[0])
  assert.deepEqual(requests, [[7, commit, 'packages/app']])
  assert.equal(state.currentView, 'bundles')

  // At a revision named, it opens at the commit the root is read at, named so.
  requests.length = 0
  contents = () => Promise.resolve({ commit: develop, entries: [] })
  const named = await open(at('commits', { ...branch('develop'), path: 'packages/app' }))
  assert.deepEqual(named, at('commits', { commit: develop, path: 'packages/app' }))
  assert.deepEqual(requests, [], 'no files read')
  assert.deepEqual(contentsRequests, [[7, 'heads/develop', '', 'commit']], 'the root\'s commit alone, the directory there or not')
  assert.equal(state.repositoryCodeOpening.historyOnly, true)
  assert.deepEqual([state.repositoryCodeOpening.commit, state.repositoryCodeOpening.revision], [develop, { kind: 'branch', name: 'develop' }])
  // A commit picked on Commits by the tag naming it, named so on Code too,
  // whatever the repository's branches and tags list.
  const tagged = 'e'.repeat(40)
  await open(at('commits', { commit: tagged, revision: { kind: 'tag', name: 'v9' } }))
  answer = readAt(tagged)
  await open(at('code', { commit: tagged }))
  assert.deepEqual(state.bundles[0].repository.revision, { kind: 'tag', name: 'v9' })
  // One its listing can't read says why.
  contents = () => Promise.reject(Object.assign(new Error('This repository is not available to you.'), { code: 'no-repository' }))
  assert.equal((await open(at('commits', { commit: null, ref: 'heads/gone' }))).commit, null)
  assert.equal(state.repositoryCodeOpening.error, 'This repository is not available to you.')
})

test('Issues, Pull requests, Agents, Pulse and Replay, reading none of the directory\'s files either, open alone at routes of their own', async () => {
  for (const tab of ['issues', 'pulls', 'agents', 'pulse', 'replay']) {
    const route = at(tab)
    assert.equal(managedRoutePath(route), `/repo/7/${commit}/${tab}`)
    assert.deepEqual(parse(managedRoutePath(route)), route)
    assert.deepEqual(await open(route), route)
    assert.deepEqual(requests, [], 'no files read')
    assert.deepEqual([state.repositoryCodeOpening.tab, state.repositoryCodeOpening.historyOnly], [tab, true])
  }
  assert.equal(parse(`/repo/7/${commit}/issues/2`), null, 'only Code names a file')
})

test('Issues, Pull requests, Agents and Pulse, the whole repository\'s, show before the commit is read, Commits and Replay once it is; one that can\'t be read replaces them', async () => {
  const opening = () => { const { commit: read, error, historyOnly = false, tab } = state.repositoryCodeOpening; return { read, error, historyOnly, tab } }
  for (const tab of ['issues', 'pulls', 'agents', 'pulse', 'commits', 'replay']) {
    const early = !['commits', 'replay'].includes(tab)
    const listed = Promise.withResolvers()
    contents = () => listed.promise
    const opened = open(at(tab, { commit: null }))
    assert.deepEqual(opening(), { read: null, error: null, historyOnly: early, tab })
    assert.deepEqual(showings.at(-1)[2], state.repositoryCodeOpening, 'its address with it')
    listed.resolve({ commit, entries: [] })
    assert.deepEqual(await opened, at(tab))
    assert.deepEqual(opening(), { read: commit, error: null, historyOnly: true, tab })
  }
  for (const [answered, error] of [[Promise.reject(new Error('This repository is not available to you.')), 'This repository is not available to you.'],
    [Promise.resolve({ entries: [] }), 'The server answered with no commit.']]) {
    contents = () => answered
    assert.deepEqual(await open(at('pulse', { commit: null })), at('pulse', { commit: null }))
    assert.deepEqual(opening(), { read: null, error, historyOnly: false, tab: 'pulse' })
  }
})

test('Risk, reading none of the directory\'s files, opens alone at a route of its own, asking for no Activity view\'s read', async () => {
  const route = at('risk')
  assert.equal(managedRoutePath(route), `/repo/7/${commit}/risk`)
  assert.deepEqual(parse(managedRoutePath(route)), route)
  assert.equal(parse(`/repo/7/${commit}/risk/all`), null, 'no sub-tab')
  assert.deepEqual(await open(route), route)
  assert.deepEqual(requests, [], 'no files read')
  assert.deepEqual([state.repositoryCodeOpening.tab, state.repositoryCodeOpening.historyOnly], ['risk', true])
  assert.deepEqual(prefetches, [], 'no Activity view\'s read asked for')
  // Its results, as its route names them, kept as it opens and as the tab opens again.
  const results = { ...route, riskTab: 'packages', riskKind: 'build' }
  assert.deepEqual(await open(results), results)
  state.riskView = { riskTab: 'packages', riskKind: 'build' }
  assert.deepEqual(repositoryCodeRoute(repositoryCodeEntry(data), 'risk'), { ...results, path: 'packages/app' })
  assert.deepEqual(repositoryCodeRoute(repositoryCodeEntry(data), 'pulse'), at('pulse', { path: 'packages/app' }))
})

// The route of a view's sub-tab, or of its first.
const sub = (tab, subtab = null, path = '') => at(tab, { path, ...subtab ? { subtab } : {} })

test('an Activity view\'s route opening asks for its first read as its bundle loads, before the commit it opens at is read, in the sub-tab it names; Code\'s none', async () => {
  for (const route of [at('issues'), sub('pulls', 'closed'), at('agents'), sub('pulse', 'year', 'src')]) await open(route)
  assert.deepEqual(prefetches, [[7, 'issues', ''], [7, 'pulls', ''], [7, 'agents', ''], [7, 'pulse', 'src']])
  assert.equal(activitySubtab('pulse'), 'year', 'its sub-tab shown as it asks')
  await open(at('pulls'))
  await open(at('pulse'))
  await open(at('code'))
  assert.equal(prefetches.length, 6, 'Code reads its files')
})

test('Activity\'s code loads once the page is idle, whichever tab a repository opens on, its files too large to open or not', async () => {
  idleLoads = 0
  await open(at('risk'))
  assert.equal(idleLoads, 1)
  await open(at('code'))
  assert.equal(idleLoads, 2)
  answer = () => Promise.reject(Object.assign(new Error('Too large.'), { code: 'directory-too-large' }))
  await open(at('code', { commit: develop }))
  assert.equal(idleLoads, 3)
})

test('an Activity view\'s sub-tab past its first is in its route, kept as another view or directory opens, and picked, an entry of its own', async () => {
  for (const [tab, subtab] of [['pulse', 'week'], ['pulse', 'quarter'], ['pulse', 'year'], ['replay', '100'], ['replay', '1000'], ['issues', 'closed'], ['pulls', 'closed'],
    ['agents', 'claude'], ['agents', 'codex'], ['agents', 'neo-2']]) {
    assert.equal(managedRoutePath(sub(tab, subtab, 'src')), `/repo/7/${commit}/${tab}/${subtab}?path=src`)
    assert.deepEqual(parse(`/repo/7/${commit}/${tab}/${subtab}?path=src`), sub(tab, subtab, 'src'))
  }
  // The first is named by none.
  for (const [tab, subtab] of [['pulse', 'month'], ['replay', '300'], ['issues', 'open'], ['pulls', 'open'], ['agents', 'all']]) {
    assert.equal(managedRoutePath(sub(tab, subtab)), `/repo/7/${commit}/${tab}`)
    assert.equal(parse(`/repo/7/${commit}/${tab}/${subtab}`), null, `${tab}/${subtab}`)
  }
  for (const path of ['commits/all', 'history/unmerged', 'pulse/day', 'replay/50', 'issues/merged', 'agents/Claude', 'pulse/year/code', 'search/year']) {
    assert.equal(parse(`/repo/7/${commit}/${path}`), null, path)
  }
  assert.equal(managedRoutePath({ ...at('code'), subtab: 'year' }), `/repo/7/${commit}`, 'none but an Activity view\'s')

  // Opened at its route, the view shows it; another view's route names that
  // view's own, another directory's the one shown.
  assert.deepEqual(await open(sub('pulse', 'year')), sub('pulse', 'year'))
  assert.equal(activitySubtab('pulse'), 'year')
  openRepositoryCodeTab(state.repositoryCodeOpening, 'pulls')
  openRepositoryCodeTab(state.repositoryCodeOpening, 'pulse')
  assert.deepEqual(navigations.map(route => [route.bundleTab, route.subtab]), [['pulls', undefined], ['pulse', 'year']])
  assert.deepEqual(repositoryCodeRoute(repositoryCodeEntry(data), 'pulse'), sub('pulse', 'year', 'packages/app'))
  // Picked, it is shown, at a route of its own; its first, at one naming none.
  pickActivitySubtab(state.repositoryCodeOpening, 'pulse', 'quarter')
  assert.equal(activitySubtab('pulse'), 'quarter')
  pickActivitySubtab(state.repositoryCodeOpening, 'pulse', 'month')
  assert.equal(activitySubtab('pulse'), null)
  assert.deepEqual(pushes, [sub('pulse', 'quarter'), at('pulse')])
  // A route naming none, as Back or a link gives, shows the first.
  await open(sub('agents', 'claude'))
  assert.deepEqual(await open(at('agents')), at('agents'))
  assert.equal(activitySubtab('agents'), null)
})

test('the header opens another repository at its default branch, another revision of the directory on the same tab, and a typed one on Enter alone', () => {
  const Source = customElements.get('repository-code-source')
  const header = new Source()
  header.repository = { repoId: 7, repo: 'org/repo', commit, path: 'packages/app', revision: { kind: 'branch', name: 'main' } }
  header.tab = 'search'
  const change = (how, kind, name) => header.revisionChanged({ detail: { how, kind, name } })
  change('pick', 'branch', 'develop')
  change('kind', 'tag', '')
  change('input', 'tag', 'v1')
  assert.deepEqual(header._edit, { kind: 'tag', name: 'v1' }, 'typing opens nothing')
  change('submit', 'tag', ' v1 ')
  change('submit', 'commit', 'xyz')
  change('submit', 'commit', 'ABCDEF1')
  change('submit', 'commit', 'F'.repeat(40))
  assert.deepEqual(navigations, [
    at('search', { commit: null, path: 'packages/app', ref: 'heads/develop', revision: { kind: 'branch', name: 'develop' }, repo: 'org/repo' }),
    at('search', { commit: null, path: 'packages/app', ref: 'tags/v1', revision: { kind: 'tag', name: 'v1' }, repo: 'org/repo' }),
    at('search', { commit: null, path: 'packages/app', ref: 'abcdef1', revision: { kind: 'commit', name: 'ABCDEF1' }, repo: 'org/repo' }),
    at('search', { commit: 'f'.repeat(40), path: 'packages/app', repo: 'org/repo' }),
  ], 'a commit that is not hex opens nothing; a full one opens by its own route')
  // Issues, Pull requests, Agents and Pulse, the whole repository's whatever
  // its revision and directory, pick neither, nor link the commit; the
  // others do.
  for (const tab of ['code', 'treemap', 'search', 'compare', 'commits', 'replay', 'issues', 'pulls', 'agents', 'pulse']) {
    header.tab = tab
    header._edit = null
    const text = templateText(header.render())
    const shown = !['issues', 'pulls', 'agents', 'pulse'].includes(tab)
    assert.equal(text.includes('<revision-select'), shown, tab)
    assert.equal(text.includes('bundles-slide-commit'), shown, tab)
    assert.equal(text.includes('repository-code-path'), shown, tab)
    assert.match(text, /<repository-selector /u, tab)
  }
})

test('Compare compares the directory with another revision of it, read as the directory is, named by the commit read, without packages or dependencies', async () => {
  repositoryRefs(7)
  await setImmediate()
  const entry = repositoryCodeEntry(data, { kind: 'branch', name: null })
  const source = repositoryCompareSource(entry)
  assert.equal(source.noun, 'revision')
  assert.equal(source.base, commit)
  assert.equal(source.name(entry.integrity), 'main', 'the default branch, by its name once known')
  assert.deepEqual(source.dependencies(), { removed: [], added: [], changed: [] })
  // A branch reads as its head's commit, which stands for it, by its name.
  answer = readAt(develop)
  const other = await source.load('heads/develop')
  assert.deepEqual(requests.at(-1), [7, 'heads/develop', 'packages/app'])
  assert.equal(other.compareId, develop)
  assert.equal(other.integrity, `repository:7:${develop}:packages/app`)
  assert.deepEqual(other.json.sources, ['README.md', 'logo.png', 'src/index.js'])
  assert.equal(source.name(develop), 'develop')
  assert.equal(source.name('e'.repeat(40)), 'eeeeeee', 'a commit by its first digits')
  await assert.rejects(source.load('e'.repeat(40)), /another directory/u, 'a commit answered as another')
  // A swap, or a pick on the second side, opens that one compared with the first.
  source.open(develop, commit, 'code')
  source.open('tags/v1', 'heads/develop', 'overview')
  assert.deepEqual(navigations, [
    at('compare', { commit: develop, path: 'packages/app', repo: 'org/repo', compareCommit: commit, compareMode: 'code' }),
    at('compare', { commit: null, path: 'packages/app', repo: 'org/repo', ref: 'tags/v1', revision: { kind: 'tag', name: 'v1' }, compareTarget: 'heads/develop' }),
  ])
})

test('each side of Compare picks a revision as the header does, a typed one on Enter alone, and shows the one it stands for', () => {
  const entry = repositoryCodeEntry(data, { kind: 'branch', name: 'main' })
  const picked = []
  const side = { value: null, pick: id => picked.push(id) }
  const template = repositoryCompareSource(entry).select(side, 'Revision to compare with')
  assert.equal(template.values.find(value => value === true), true, 'empty, before one is picked')
  const Pick = customElements.get('repository-revision-pick')
  const pick = new Pick()
  const ids = []
  pick.dispatchEvent = event => { ids.push(event.detail); return true }
  const change = (how, kind, name) => pick.changed({ detail: { how, kind, name } })
  change('input', 'branch', 'dev')
  assert.deepEqual(pick._edit, { kind: 'branch', name: 'dev' })
  change('pick', 'branch', 'develop')
  change('submit', 'commit', 'xyz')
  change('submit', 'commit', 'ABCDEF1')
  assert.deepEqual(ids, [{ kind: 'branch', name: 'develop' }, { kind: 'commit', name: 'ABCDEF1' }])
  // What each names, picked by: a commit whole, else the ref the server reads.
  const handler = template.values.find(value => typeof value === 'function')
  for (const detail of [{ kind: 'branch', name: 'develop' }, { kind: 'tag', name: 'v1' }, { kind: 'commit', name: 'ABCDEF1' }, { kind: 'commit', name: 'F'.repeat(40) }]) handler({ detail })
  assert.deepEqual(picked, ['heads/develop', 'tags/v1', 'abcdef1', 'f'.repeat(40)])
})

test('Compare\'s route opens the directory compared with the commit it names, a bare one with none; another tab keeps it; one picked by a name names none until read', async () => {
  const integrity = `repository:7:${commit}:packages/app`
  const route = await open(at('compare', { path: 'packages/app', compareCommit: develop, compareMode: 'code' }))
  assert.deepEqual(state.bundleCompare, { bundle: integrity, target: develop, mode: 'code' })
  assert.equal(managedRoutePath(route), `/repo/7/${commit}/compare/${develop}/code?path=packages/app`)
  await open(at('code', { path: 'packages/app' }))
  assert.deepEqual(state.bundleCompare, { bundle: integrity, target: develop, mode: 'code' }, 'kept for Compare to open with again')
  assert.deepEqual(managedTabLocation(state, 'compare'), { compareCommit: develop, compareMode: 'code' })
  // A bare Compare route, as Back gives to one cleared, compares with none.
  const bare = await open(at('compare', { path: 'packages/app' }))
  assert.equal(state.bundleCompare, null)
  assert.equal(managedRoutePath(bare), `/repo/7/${commit}/compare?path=packages/app`)
  state.bundleCompare = { bundle: integrity, target: 'heads/develop', mode: 'overview' }
  assert.equal(managedTabLocation(state, 'compare'), null)
  // A swap's target picked by a name, held as the route opens.
  await open(at('compare', { path: 'packages/app', compareTarget: 'tags/v1' }))
  assert.deepEqual(state.bundleCompare, { bundle: integrity, target: 'tags/v1', mode: 'overview' })
})
