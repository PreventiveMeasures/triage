import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { managedRouteForIds, managedRoutePath, parseManagedRoute, resolveManagedRoute } from '../common/managed/routes.js'
import { prepareComparison } from '../common/bundle-comparison.js'
import { templateText as text } from './_lit.js'

// The server as the review pages ask it (GET and POST /api/npm/reviews):
// each request noted, drafts and publications kept as the server keeps them.
const requests = [], state = {}
const TEAMS = [{ id: 'one', name: 'One' }, { id: 'two', name: 'Two' }]
let stored = []
const CONTEXT = ['ecosystem', 'package', 'version', 'integrity', 'patchHash', 'basePackage', 'baseVersion', 'baseIntegrity', 'basePatchHash']
const contextOf = asked => Object.fromEntries(CONTEXT.map(key => [key, asked[key] ?? null]))
const same = (a, b) => CONTEXT.every(key => (a[key] ?? null) === (b[key] ?? null))
function answerReviews(asked, change) {
  if (!change) return { reviews: stored.filter(review => same(review, asked)), teams: TEAMS }
  let review = stored.find(row => row.id === change.reviewId)
  if (change.action === 'save') {
    review ??= { ...contextOf(asked), id: `review-${stored.length + 1}`, user: 'alice', userLogin: 'alice', revision: 0, time: 1, publishedAt: null, revokedAt: null,
      entries: [], teams: [], comment: '', status: null }
    if (!stored.includes(review)) stored.push(review)
    review.entries = [...review.entries.filter(entry => entry.file !== change.file), ...change.status ? [{ id: `${change.file}-entry`, file: change.file, comment: change.comment, status: change.status, time: 2 }] : []]
    review.revision++
  } else if (change.action === 'publish') {
    Object.assign(review, { publishedAt: 3, status: change.finalStatus, comment: change.finalComment, teams: TEAMS.filter(team => change.teamIds.includes(team.id)) })
    review.revision++
  }
  return { review: structuredClone(review) }
}
mock.module('../client/index.js', { namedExports: { state } })
mock.module('../ui/view/toast.js', { namedExports: { showToast: () => () => {} } })
mock.module('../ui/view/client-managed.js', { namedExports: {
  fetchPrettyBundleChanges() {}, fetchPrettyBundleFile() {}, fetchPrettyNpmChanges() {}, fetchPrettyNpmFile() {}, fetchPrettyNpmFiles() {}, fetchBundleRenameDiff() {}, fetchNpmRenameDiff() {},
  fetchBundleRenameDiffs() {}, fetchNpmRenameDiffs() {}, fetchBundleTypeOnly() {}, fetchNpmTypeOnly() {}, fetchNpmDeltas() {},
  fetchPullDependencies() {}, fetchPullDependenciesOf() {}, fetchRepositoryItem: () => Promise.resolve({ title: 'Bump dependencies' }),
  dependencyReviews: (...args) => { requests.push(args); return Promise.resolve(answerReviews(args[0], args[1])) },
  discardDependencyReview() {}, latestDependencyReview() {},
} })
// Each version's files, its own text in its index.js; one as a patch changes it, its patch noted.
const details = (name, version) => ({ integrity: `sha512-${name}-${version}`, kind: 'sourcemap', npm: { name, version },
  json: { version: 3, sources: ['index.js', 'package.json'], sourcesContent: [`module.exports = '${name} ${version}'\n`, `{ "version": "${version}" }\n`] } })
const patchesLoaded = []
mock.module('../ui/view/npm-package.js', { namedExports: {
  loadNpmVersion: (name, version) => { const made = details(name, version); return Promise.resolve({ entry: made, details: made }) },
  loadPatchedNpmVersion: (entry, patch) => {
    patchesLoaded.push([entry.npm.name, entry.npm.version, patch])
    return Promise.resolve({ integrity: `${entry.integrity} patch:${patch.hash}`, kind: 'sourcemap',
      json: { version: 3, sources: ['index.js', 'package.json'], sourcesContent: [`module.exports = 'patched'\n`, `{ "version": "${entry.npm.version}" }\n`] },
      npmPatch: { name: entry.npm.name, version: entry.npm.version, integrity: entry.integrity, patch } })
  },
  npmPackageRoute: (entry, tab, location) => ({ view: 'npm', packageName: entry.npm.name, packageSpec: entry.npm.version, bundleTab: tab, ...location }),
  parseNpmPackageInput: input => ({ name: input.slice(0, input.lastIndexOf('@')), spec: input.slice(input.lastIndexOf('@') + 1) }),
  npmCompareSource: () => ({ choices: [], options: [] }),
} })
mock.module('../ui/view/bundle-comparison.js', { namedExports: {
  bundleComparison: (base, other) => ({ status: 'ready', diff: prepareComparison(base, other) }),
  bundleComparisonDiff: (base, other) => Promise.resolve(prepareComparison(base, other)),
} })
mock.module('../ui/view/npm-compare-source.js', { namedExports: { npmComparisonSource: () => ({ choices: [], options: [] }) } })
mock.module('../ui/view/npm-overview.js', { namedExports: { npmReviewLimit: () => 'accept' } })
// The pull request's answer, as pull-dependencies.js holds it; those made old noted.
let answer = null
const staled = []
mock.module('../ui/view/pull-dependencies.js', { namedExports: {
  ...await import('../ui/view/pull-dependencies.js'),
  pullDependencies: () => answer, staleReviews: pulls => { staled.push(...pulls) }, subscribePullDependencies: () => () => {},
} })
const navigations = []
mock.module('../ui/view/managed-history.js', { namedExports: { managedHistory: { active: true, navigate: route => { navigations.push(route) }, replaceRoute() {} } } })
mock.module('../ui/view/bundle-compare.js', { namedExports: {} })
mock.module('../ui/view/bundle-code-splitter.js', { namedExports: {} })
mock.module('../ui/view/bundle-selector.js', { namedExports: {} })
mock.module('lit/directives/repeat.js', { namedExports: { repeat: (items, key, render) => items.map(render) } })
const { reviewableVersions } = await import('../ui/view/pull-dependencies.js')
const { NpmReview } = await import('../ui/view/npm-review.js')
const { PullDependencyReview } = await import('../ui/view/pull-dependency-review.js')

const HEAD = 'e'.repeat(40)
const SESSION = { id: 'alice', role: 'triage', csrfToken: 'csrf' }
const REPO = { repoId: 7, name: 'org/app' }
// A pull request's answer: a version updated, one new, one updated and
// patched, one whose patch alone is new, and those it can't take here.
const ALONE = { hash: 'b'.repeat(64), path: 'patches/esr@4.0.0.patch' }, PATCH = { hash: 'a'.repeat(64), path: 'patches/ms@2.1.3.patch' }
const pullAnswer = (more = {}) => ({ status: 'ready', head: HEAD, formatted: 'Copied reviews', review: { required: 2, canReview: true, toReview: 6 },
  lockfiles: [{ paths: ['package-lock.json'], added: [
    { name: 'debug', version: '4.3.7', source: 'registry', was: ['4.3.4'], reviews: 0 },
    { name: 'is-number', version: '7.0.0', source: 'registry', reviews: 1 },
    { name: 'ms', version: '2.1.3', source: 'registry', was: ['2.1.2'], patch: PATCH, reviews: 0 },
    { name: 'esr', version: '4.0.0', source: 'registry', was: ['4.0.0'], patch: ALONE, reviews: 0 },
    { name: 'unknown-patch', version: '1.0.0', source: 'registry', patch: { hash: 'c'.repeat(64) }, reviews: 0 },
    { name: 'from-git', version: '1.0.0', source: 'git', unsupported: 'git' },
    { name: 'passed', version: '1.0.0', source: 'registry', reviews: 2 },
  ] }], ...more })

const PULL = { repoId: 7, number: 850 }
function page(pull = PULL) {
  const element = new PullDependencyReview()
  Object.assign(element, { team: 'team', repositories: [REPO], pull, session: SESSION })
  // Drawn nowhere: no dialog of its own to close.
  element.querySelector = () => null
  return element
}
// Its versions as the page reads them, each to its end.
async function loaded(element) {
  element.willUpdate()
  for (let turn = 0; turn < 20 && [...element._units.values()].some(unit => unit.status !== 'ready'); turn++) {
    await new Promise(resolve => { setTimeout(resolve, 0) })
    element._loadNext()
  }
  return element
}

test('a pull request\'s versions reviewed together have an address of their own under its team\'s Dependencies', () => {
  const route = parseManagedRoute(new URL('https://app.test/team/deps/dependencies/review/7/850'))
  assert.deepEqual(route, { view: 'workspace-dependencies', teamSlug: 'deps', pullReview: { repoId: 7, number: 850 } })
  assert.equal(managedRoutePath(route), '/team/deps/dependencies/review/7/850')
  const teams = [{ id: 'team-id', slug: 'deps' }]
  const resolved = resolveManagedRoute(route, teams)
  assert.deepEqual(resolved, { view: 'workspace-dependencies', teamId: 'team-id', pullReview: { repoId: 7, number: 850 } })
  assert.equal(managedRoutePath(managedRouteForIds(resolved, teams)), '/team/deps/dependencies/review/7/850')
  for (const path of ['/team/deps/dependencies/review', '/team/deps/dependencies/review/7', '/team/deps/dependencies/review/0/850', '/team/deps/dependencies/review/7/x']) {
    assert.equal(parseManagedRoute(new URL(`https://app.test${path}`)), null, path)
  }
  assert.equal(managedRoutePath({ view: 'workspace-dependencies', teamSlug: 'deps', dependencyTab: 'versions' }), '/team/deps/dependencies/versions', 'its sub-tabs as they were')
  assert.equal(managedRoutePath({ view: 'workspace-dependencies', teamSlug: 'deps' }), '/team/deps/dependencies')
})

test('the versions reviewed together are those its card links to review: npm\'s, wanting reviews, a patched one\'s patch file known', () => {
  assert.deepEqual(reviewableVersions(pullAnswer()).map(pkg => pkg.name), ['is-number', 'debug', 'ms', 'esr'], 'new packages first, as the answer lists them')
  assert.deepEqual(reviewableVersions(pullAnswer({ head: undefined })).map(pkg => pkg.name), ['is-number', 'debug'], 'a patched one only where its commit is told')
  assert.deepEqual(reviewableVersions(pullAnswer({ review: { required: 2, canReview: false } })), [], 'none for one who publishes to no counting team')
})

test('only a pull request of a repository its team\'s Dependencies reach: the team\'s, reviewing dependencies for the reader, who reviews there', () => {
  const element = page({ repoId: 99, number: 850 })
  answer = pullAnswer()
  element.willUpdate()
  assert.match(text(element.render()), /This pull request’s repository is none of this team’s\./u)
  for (const [told, said] of [[{ status: 'loading' }, /Reading its dependencies…/u], [{ status: 'error', error: 'GitHub refused.' }, /GitHub refused\./u],
    [{ ...pullAnswer(), review: undefined }, /Its repository reviews no dependencies for you\./u],
    [pullAnswer({ review: { required: 2, canReview: false } }), /You publish reviews to no team counting for its repository\./u]]) {
    const other = page()
    answer = told
    other.willUpdate()
    assert.match(text(other.render()), said)
    assert.equal(other._units.size, 0, 'nothing of it read')
  }
})

test('one tree names each version, patched ones as such, its changed files under it; the pull request\'s reviews to copy as its card copies them', async () => {
  answer = pullAnswer()
  stored = []
  const element = await loaded(page())
  assert.deepEqual([...element._units.values()].map(unit => unit.pkg.name), ['debug', 'esr', 'is-number', 'ms'], 'by name')
  assert.deepEqual(patchesLoaded.map(([name, version, patch]) => [name, version, patch]), [
    ['esr', '4.0.0', { hash: ALONE.hash, repoId: 7, commit: HEAD, path: ALONE.path }], ['ms', '2.1.3', { hash: PATCH.hash, repoId: 7, commit: HEAD, path: PATCH.path }]],
  'each patched one\'s files as its patch read at the pull request\'s head changes them')
  const ms = element._units.get([...element._units.keys()].find(key => key.startsWith('ms@')))
  assert.equal(ms._context.patchHash, PATCH.hash)
  assert.deepEqual([ms._context.basePackage, ms._context.baseVersion, ms._context.basePatchHash], ['ms', '2.1.2', null], 'against the version it replaced, as npm has it')
  const esr = element._units.get([...element._units.keys()].find(key => key.startsWith('esr@')))
  assert.deepEqual([esr._context.baseVersion, esr.patchAlone], ['4.0.0', true], 'its patch alone, against its own version unpatched')
  assert.deepEqual(esr._files, ['index.js'], 'only what its patch changes')
  element._openPackages = new Set(element._units.keys())
  const rail = text(element._rail(element._units.get(element._selected)))
  assert.match(rail, /debug<\/span><span class="pull-review-package-version"><span class="pull-review-package-against">4\.3\.4 →<\/span> 4\.3\.7/u)
  assert.match(rail, /is-number<\/span><span class="pull-review-package-version"><span class="pull-review-package-against">new<\/span> 7\.0\.0/u)
  assert.match(rail, /ms<\/span>[^]*2\.1\.2 →[^]*2\.1\.3<\/span><span class="team-deps-patched pull-review-patched" data-tooltip=As pnpm’s patch patches\/ms@2\.1\.3\.patch changes it, read at eeeeeee; patch:a{64}>patched</u)
  assert.match(rail, /esr<\/span><span class="pull-review-package-version">4\.0\.0<\/span><span class="team-deps-patched pull-review-patched" data-tooltip=Its patch alone: [^>]*>patch alone</u)
  assert.match(rail, /aria-label=index\.js, Not reviewed/u)
  element._selected = ms.key
  assert.match(text(element._main(ms)), /ms 2\.1\.2 -> 2\.1\.3 \(patched\)[^]*<span class="npm-review-patched" [^>]*>patch:a{64}</u)
  assert.match(text(element._main(ms)), /href=\/npm\/ms@2\.1\.3\/review\/ms@2\.1\.2\?patch=a{64}&repo=7&commit=e{40}&path=patches\/ms%402\.1\.3\.patch/u, 'its own review page')
  assert.match(text(element._toolbar(answer, 'org/app#850', '')), /<dependency-review-copy \.text=Copied reviews \.label=Copy your dependency reviews>/u)
})

test('each verdict and publication is asked as the version\'s own review page asks it, patched or not', async () => {
  answer = pullAnswer()
  stored = []
  const element = await loaded(page())
  element._selectedTeams = new Set(['one'])
  // Two files' verdicts, then its publication with its note, each page's own way, from no reviews.
  const asked = async (review, publish) => {
    stored = []
    requests.length = 0
    await review._setFileStatus('index.js', 'accept')
    await review._setFileStatus('package.json', 'accept-with-nits')
    await publish()
    return requests.filter(([, change]) => change).map(([context, change, token]) => [context, change, token])
  }
  for (const name of ['ms', 'esr', 'debug']) {
    const unit = [...element._units.values()].find(one => one.pkg.name === name)
    const together = await asked(unit, async () => {
      element._panel = null
      await element._beginPublish()
      unit._finalComment = 'Fine'
      await element._publishAll()
    })
    const single = new NpmReview()
    Object.assign(single, { session: SESSION, entry: unit.entry, details: unit.details, _patch: unit._patch, _patched: unit._patched })
    stored = []
    single._ensureContext(unit._base, unit._diff)
    await new Promise(resolve => { setTimeout(resolve, 0) })
    const alone = await asked(single, async () => {
      await single._beginPublish()
      single._finalComment = 'Fine'; single._selectedTeams = new Set(['one'])
      await single._publish()
    })
    assert.deepEqual(together.map(([, change]) => change.action), ['save', 'save', 'publish'], name)
    assert.deepEqual(together, alone, `${name}: the same context, patch, changes and token`)
    if (unit._patch) assert.deepEqual([together[0][0].patchRepoId, together[0][0].patchCommit], [7, HEAD], `${name}: its patch read where its page reads it`)
  }
})

test('Finalize publishes, to the teams picked, those every file of which has a verdict, each with its own final verdict and note; partial ones too with Include partial on', async () => {
  answer = pullAnswer()
  stored = []
  const element = await loaded(page())
  const units = Object.fromEntries([...element._units.values()].map(unit => [unit.pkg.name, unit]))
  for (const file of ['index.js', 'package.json']) await units.debug._setFileStatus(file, 'accept')
  await units['is-number']._setFileStatus('package.json', 'request-changes')
  await units.ms._setFileStatus('index.js', 'accept')
  await element._beginPublish()
  assert.equal(element._panel, 'publish')
  assert.equal(element._selectedTeams.size, 0, 'two teams to publish to: none picked for them')
  assert.deepEqual(element._drafts.map(unit => unit.pkg.name), ['debug', 'is-number', 'ms'], 'each draft with a file checked')
  assert.deepEqual(element._drafts.filter(unit => unit._publishable(false)).map(unit => unit.pkg.name), ['debug'], 'those whole alone, by default')
  assert.deepEqual(element._drafts.filter(unit => unit._publishable(true)).map(unit => unit.pkg.name), ['debug', 'is-number'],
    'with partial ones, those that checked package.json, as their page holds them')
  assert.equal(units['is-number']._finalStatus, 'request-changes', 'no more favorable than its files\' verdicts')
  let dialog = text(element._dialog('org/app#850'))
  assert.match(dialog, /<mode-switch class="pull-review-partial" label="Include partial" \.checked=false/u)
  assert.match(dialog, /is-number 7\.0\.0<\/strong><span class=dependency-review-partial>Partial · 1\/2[^]*Partial: published only with Include partial on\./u)
  assert.match(dialog, /ms 2\.1\.2 -> 2\.1\.3 \(patched\)[^]*Partial: published only/u)
  assert.match(dialog, /aria-label=Final comment on debug 4\.3\.4 -> 4\.3\.7/u)
  assert.match(dialog, /\?disabled=true>Publish\s+1 review to 0 teams/u, 'none till a team is picked')
  element._includePartial = true
  dialog = text(element._dialog('org/app#850'))
  assert.match(dialog, /ms 2\.1\.2 -> 2\.1\.3 \(patched\)[^]*Review package\.json before publishing a partial review\./u)
  assert.match(dialog, /aria-label=Final comment on is-number 7\.0\.0/u)
  element._selectedTeams = new Set(['two'])
  units.debug._finalComment = 'All read.'
  units['is-number']._finalComment = 'Its manifest wants a look.'
  requests.length = 0
  await element._publishAll()
  const published = requests.map(([asked, change]) => [asked.package, change.action, change.finalStatus, change.finalComment, change.teamIds])
  assert.deepEqual(published, [['debug', 'publish', 'accept', 'All read.', ['two']], ['is-number', 'publish', 'request-changes', 'Its manifest wants a look.', ['two']]],
    'each its own, one at a time, nothing of them together')
  assert.equal(element._panel, null)
  assert.match(element._notice, /Published 2 reviews\./u)
  assert.deepEqual(staled.at(-1), { repoId: 7, number: 850 }, 'the pull request read again, its copy telling them')
  assert.equal(units.debug.published?.status, 'accept')
  assert.equal(units.ms._activeReview?.publishedAt, null, 'the rest left drafts')
})
