import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { mock, test } from 'node:test'
import './_polyfills.js'
import { templateText } from './_lit.js'
import { managedRoutePath, parseManagedRoute } from '../common/managed/routes.js'

const state = {}
const navigations = [], pulls = [], reads = [], replaced = [], signals = [], viewed = []
const BASE = 'a'.repeat(40), HEAD = 'c'.repeat(40)
// A pull request as the server answers it (server-managed/repository-pull.ts).
const pull = { number: 7, repo: 'org/repo', title: 'Read Yarn 4 lockfiles', author: 'octo', authorId: 2, state: 'open', draft: false,
  base: 'main', head: 'yarn-4', baseCommit: BASE, headCommit: HEAD, additions: 3, deletions: 1, commits: 2 }
// The repository at each commit, as the code endpoint answers it, its
// commit in capitals: `[path, size, text]`.
const trees = {
  [BASE]: [['README.md', 6, '# app\n'], ['src/index.js', 10, 'export {}\n'], ['src/old.js', 4, 'old\n']],
  [HEAD]: [['README.md', 6, '# app\n'], ['src/index.js', 18, 'export const a = 1\n'], ['src/yarn.js', 5, 'yarn\n']],
}
const pullRead = () => Promise.resolve(pull)
const codeRead = (repoId, ref) => Promise.resolve({ repoId, repo: 'org/repo', commit: ref.toUpperCase(), path: '', files: trees[ref] })
let codeAnswer = codeRead, pullAnswer = pullRead
mock.module('../client/index.js', { exports: {
  state, isManagedUiMode: () => true, ensureBundleFindingsIndexed() {}, hasBundleFileHashes() {},
  readBundle() {}, readBundleIndex() {}, recordBundleFileHashes() {}, saveBundleIndex() {},
} })
mock.module('../ui/view/render.js', { exports: { render() {} } })
mock.module('../ui/view/graph/state.js', { exports: { cleanupGraph2() {}, graph2: {} } })
mock.module('../ui/view/managed-history.js', { exports: { managedHistory: { active: true,
  navigate: route => { navigations.push(route) }, replaceRoute: route => { replaced.push(route) } } } })
mock.module('../ui/view/client-managed.js', { exports: {
  fetchRepositoryPull(repoId, number, options) { pulls.push([repoId, number]); signals.push(options?.signal); return pullAnswer(repoId, number) },
  fetchRepositoryCode(repoId, ref, path, options) { reads.push([repoId, ref, path]); signals.push(options?.signal); return codeAnswer(repoId, ref, path) },
  fetchRepositoryContents() {}, fetchBrowsableRepositories: () => Promise.resolve([{ repoId: 1, fullName: 'org/repo' }]),
  fetchRepositoryRefs: () => Promise.resolve({ defaultBranch: 'main', branches: ['main'], tags: [] }),
  fetchBundleContents() {}, fetchBundleMetadata() {},
  fetchPrettyBundleChanges() {}, fetchPrettyBundleFile() {}, fetchPrettyNpmChanges() {}, fetchPrettyNpmFile() {}, fetchPrettyNpmFiles() {},
  fetchBundleRenameDiff() {}, fetchNpmRenameDiff() {}, fetchBundleRenameDiffs() {}, fetchNpmRenameDiffs() {}, fetchBundleTypeOnly() {}, fetchNpmTypeOnly() {},
} })
mock.module('../ui/view/activity-load.js', { exports: { loadActivityWhenIdle() {}, prefetchActivityView() {} } })
// The viewer, as the page asks it to draw the comparison.
mock.module('../ui/view/bundle-compare-view.js', { exports: { renderComparisonViewer: options => { viewed.push(options); return 'viewer' } } })
const { RepositoryPull } = await import('../ui/view/repository-pull.js')
const { openRepositoryPullRoute, repositoryPullRoute } = await import('../ui/view/repository-pull-route.js')
const { prefs } = await import('../ui/view/bundle-compare-prefs.js')
const { bundleSourcesAsMap } = await import('../common/bundle-sources.js')

// What the page reads, read.
async function settle() {
  for (let i = 0; i < 10; i++) await setImmediate()
}
// The page for pull request `number` of repository `repoId`, read, then
// drawn: what it asks the viewer to draw in `viewed`.
async function page(repoId = 1, number = 7) {
  const shown = new RepositoryPull()
  Object.assign(shown, { repoId, number, session: { id: 'alice', role: 'view' } })
  shown.willUpdate()
  await settle()
  shown.render()
  return shown
}
const reset = () => { for (const list of [navigations, pulls, reads, replaced, signals, viewed]) list.length = 0 }

test('a pull request\'s route names its repository and number, then how its diff is drawn, as a review\'s does', () => {
  const at = path => parseManagedRoute(new URL(path, 'https://test'))
  const route = { view: 'repository-pull', repoId: 1, number: 7 }
  assert.equal(managedRoutePath(route), '/repo/1/pull/7')
  assert.deepEqual(at('/repo/1/pull/7'), route)
  assert.deepEqual(at('/repo/1/pull/7/'), route, 'a trailing slash read as none')
  const drawn = { ...route, hideWhitespace: true, hideTypes: true, pretty: 'folded' }
  assert.equal(managedRoutePath(drawn), '/repo/1/pull/7?hide=whitespace,type-only&pretty=folded')
  assert.deepEqual(at('/repo/1/pull/7?hide=whitespace,type-only&pretty=folded'), drawn)
  assert.deepEqual(at('/repo/1/pull/7?pretty=sideways'), route, 'what it doesn\'t know left out, not the link refused')
  for (const path of ['/repo/1/pull/0', '/repo/1/pull/07', '/repo/1/pull/2147483648', '/repo/0/pull/7', '/repo/1/pull/7/files', '/repo/1/pull/x']) {
    assert.equal(at(path), null, path)
  }
  assert.equal(at('/repo/1/pull/2147483647').number, 2 ** 31 - 1, 'as large as GitHub numbers one')
  for (const number of [0, -1, 1.5, 2 ** 31, '7']) assert.equal(managedRoutePath({ ...route, number }), null, String(number))
  assert.equal(managedRoutePath({ ...route, repoId: 0 }), null)
  assert.deepEqual(at(`/repo/1/${HEAD}/pulls`), { view: 'repository-code', repoId: 1, commit: HEAD, path: '', bundleTab: 'pulls' }, 'its repository\'s Pull requests as before')
})

test('opening a pull request\'s route shows its page, its diff drawn as the route names it, the route it ends on naming that', t => {
  t.after(() => { Object.assign(prefs, { ignoreWhitespace: false, ignoreTypes: false }); state.bundleSourcePretty = false; delete globalThis.document })
  globalThis.document = { body: { classList: { remove() {} } }, querySelector: () => null }
  Object.assign(state, { currentView: 'findings', currentManagedTeam: 'team', currentManagedReport: 'report', reports: [{}] })
  let sidebars = 0
  const opened = openRepositoryPullRoute({ view: 'repository-pull', repoId: 1, number: 7, hideWhitespace: true, pretty: 'indented' }, () => { sidebars++ })
  assert.deepEqual(opened, { view: 'repository-pull', repoId: 1, number: 7, hideWhitespace: true, pretty: 'indented' })
  assert.deepEqual([state.currentView, state.repositoryPull, state.currentManagedTeam, state.currentManagedReport, state.reports],
    ['repository-pull', { repoId: 1, number: 7 }, null, null, []])
  assert.deepEqual([prefs.ignoreWhitespace, prefs.ignoreTypes, state.bundleSourcePretty], [true, false, 'indented'])
  assert.equal(sidebars, 1)
  prefs.ignoreTypes = true
  assert.equal(managedRoutePath(repositoryPullRoute({ repoId: 1, number: 7 })), '/repo/1/pull/7?hide=whitespace,type-only&pretty=on')
  openRepositoryPullRoute({ view: 'repository-pull', repoId: 1, number: 8 }, () => {})
  assert.deepEqual([prefs.ignoreWhitespace, prefs.ignoreTypes, state.bundleSourcePretty], [false, false, false], 'what it names not, off')
})

test('the page reads the pull request, then its repository whole at its merge base and its head, and draws their comparison', async () => {
  reset()
  const shown = await page()
  assert.deepEqual(pulls, [[1, 7]])
  assert.deepEqual(reads, [[1, BASE, ''], [1, HEAD, '']], 'each commit, the whole repository')
  const [options] = viewed
  assert.deepEqual([...bundleSourcesAsMap(options.base)].map(([path]) => path), ['README.md', 'src/index.js', 'src/old.js'])
  assert.deepEqual([...bundleSourcesAsMap(options.other)].map(([path]) => path), ['README.md', 'src/index.js', 'src/yarn.js'])
  const { onlyBase, onlyOther, changed } = options.diff.files
  assert.deepEqual([onlyBase, onlyOther, changed].map(files => files.map(file => file.path)), [['src/old.js'], ['src/yarn.js'], ['src/index.js']])
  assert.equal(options.path, 'src/index.js', 'its first file in the tree shown')
  assert.deepEqual([options.baseName, options.otherName, options.mode], ['main @ aaaaaaa', 'yarn-4 @ ccccccc', 'diff'])
  assert.deepEqual([options.extensions.railLabel, options.extensions.fullPaths], ['Files changed', true])
  const copied = options.extensions.copyDiff()
  assert.match(copied, /^--- a\/src\/index\.js$/mu)
  assert.match(copied, /^\+export const a = 1$/mu)
  assert.equal(options.extensions.copyDiff(), copied, 'worked out once')
  const text = templateText(shown.render())
  for (const said of ['org/repo', 'Read Yarn 4 lockfiles', '#7', 'Open', 'wants to merge 2 commits into', 'main', 'yarn-4', '+3', '−1', 'aaaaaaa…ccccccc']) {
    assert.ok(text.includes(said), said)
  }
  assert.ok(text.includes('https://github.com/org/repo/pull/7/files'), 'on GitHub, its Files changed')
  options.select('src/yarn.js')
  assert.equal(shown._path, 'src/yarn.js')
})

test('a view setting changed rewrites the URL of the pull request shown, not of one left', async t => {
  t.after(() => { prefs.ignoreWhitespace = false })
  reset()
  const shown = await page()
  Object.assign(state, { currentView: 'repository-pull', repositoryPull: { repoId: 1, number: 7 } })
  prefs.ignoreWhitespace = true
  viewed[0].viewChanged()
  assert.deepEqual(replaced, [{ view: 'repository-pull', repoId: 1, number: 7, hideWhitespace: true }])
  state.repositoryPull = { repoId: 1, number: 8 }
  viewed[0].viewChanged()
  assert.equal(replaced.length, 1)
  assert.equal(shown._path, 'src/index.js')
})

test('the repository\'s name opens its code in the app; a click asking for a new tab is the browser\'s', async () => {
  reset()
  const shown = await page()
  assert.match(templateText(shown.render()), /href=\/repo\/1\s/u, 'its link the repository\'s route')
  let prevented = 0
  const click = metaKey => ({ button: 0, metaKey, ctrlKey: false, shiftKey: false, altKey: false, preventDefault: () => { prevented++ } })
  shown._openRepository(click(false), 'org/repo')
  shown._openRepository(click(true), 'org/repo')
  assert.equal(prevented, 1)
  assert.deepEqual(navigations.map(({ view, repoId, repo, bundleTab }) => [view, repoId, repo, bundleTab]), [['repository-code', 1, 'org/repo', 'code']])
})

test('a merged pull request says so; one with no changes draws an empty comparison', async t => {
  t.after(() => { pullAnswer = pullRead })
  reset()
  pullAnswer = () => Promise.resolve({ ...pull, state: 'merged', headCommit: BASE, commits: 1 })
  const shown = await page()
  assert.deepEqual(reads, [[1, BASE, '']], 'one commit read once')
  const { onlyBase, onlyOther, changed } = viewed[0].diff.files
  assert.deepEqual([onlyBase, onlyOther, changed], [[], [], []])
  assert.equal(viewed[0].path, null)
  assert.equal(viewed[0].extensions.copyDiff, null, 'nothing to copy')
  const text = templateText(shown.render())
  assert.ok(text.includes('Merged') && text.includes('merged 1 commit into'), text)
})

test('a pull request changing a file not of text draws it, with no complete diff to copy', async t => {
  t.after(() => { codeAnswer = codeRead })
  reset()
  const image = { [BASE]: [['logo.png', 4, null, 'sha256-old']], [HEAD]: [['logo.png', 5, null, 'sha256-new'], ['src/a.js', 2, 'a\n']] }
  codeAnswer = (repoId, ref) => Promise.resolve({ repoId, repo: 'org/repo', commit: ref, path: '', files: image[ref] })
  const shown = await page()
  assert.equal(shown._error, null)
  assert.deepEqual(viewed[0].diff.files.changed.map(file => file.path), ['logo.png'])
  assert.equal(viewed[0].extensions.copyDiff, null)
})

test('a failed read says why, with a retry that reads it all again; another pull request, or the page left, gives up what it reads', async t => {
  t.after(() => { [pullAnswer, codeAnswer] = [pullRead, codeRead] })
  reset()
  pullAnswer = () => Promise.reject(new Error('GitHub has no pull request of that number here.'))
  const failed = await page()
  assert.match(templateText(failed.render()), /GitHub has no pull request of that number here\.[\s\S]*Retry/u)
  pullAnswer = pullRead
  codeAnswer = (repoId, ref) => Promise.resolve({ repoId, repo: 'org/repo', commit: ref === HEAD ? BASE : ref, path: '', files: trees[ref] })
  failed._retry()
  failed.willUpdate()
  await settle()
  assert.deepEqual(pulls, [[1, 7], [1, 7]])
  assert.match(templateText(failed.render()), /The server answered with another commit\./u, 'another commit than asked refused')
  assert.equal(viewed.length, 0)

  reset()
  codeAnswer = () => new Promise(() => {})
  const reading = await page()
  assert.match(templateText(reading.render()), /Reading its files at aaaaaaa and ccccccc…/u)
  const [, baseSignal] = signals
  reading.number = 8
  reading.willUpdate()
  assert.ok(baseSignal.aborted, 'another pull request gives up the one read')
  reading.disconnectedCallback()
  assert.ok(signals.at(-1).aborted, 'leaving gives up what it reads')
  assert.equal(reading._key, null, 'to read again were it shown again')
})
