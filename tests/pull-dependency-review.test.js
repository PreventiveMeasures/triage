import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { managedRouteForIds, managedRoutePath, parseManagedRoute, resolveManagedRoute } from '../common/managed/routes.js'
import { prepareComparison } from '../common/bundle-comparison.js'
import { templateText as text } from './_lit.js'

// The server's reviews, kept as it keeps them, each request noted.
const TEAMS = [{ id: 'one', name: 'One' }, { id: 'two', name: 'Two' }], batches = [], requests = []
// The pull request's dependencies the server tells read again with a publication, where it does; each pull request it was asked of.
let pulled = null
const pullsAsked = []
// The packages whose publication the server refuses, and why.
const refusing = new Map()
let stored = []
const CONTEXT = ['ecosystem', 'package', 'version', 'integrity', 'patchHash', 'basePackage', 'baseVersion', 'baseIntegrity', 'basePatchHash']
const same = (a, b) => CONTEXT.every(key => (a[key] ?? null) === (b[key] ?? null))
function answerReviews(asked, change) {
  if (!change) return { reviews: stored.filter(review => same(review, asked)), teams: TEAMS }
  let review = stored.find(row => row.id === change.reviewId)
  if (change.action === 'save') {
    if (!review) {
      stored.push(review = { ...Object.fromEntries(CONTEXT.map(key => [key, asked[key] ?? null])), id: `review-${stored.length + 1}`, user: 'alice', revision: 0,
        time: 1, publishedAt: null, revokedAt: null, entries: [], teams: [], comment: '', status: null })
    }
    review.entries = [...review.entries.filter(entry => entry.file !== change.file), ...change.status ? [{ id: change.file, file: change.file, comment: change.comment, status: change.status }] : []]
  } else Object.assign(review, { publishedAt: 3, status: change.finalStatus, comment: change.finalComment })
  review.revision++
  return { review: structuredClone(review) }
}
mock.module('../client/index.js', { namedExports: { state: {} } })
mock.module('../ui/view/toast.js', { namedExports: { showToast: () => () => {} } })
mock.module('../ui/view/client-managed.js', { namedExports: {
  fetchPrettyBundleChanges() {}, fetchPrettyBundleFile() {}, fetchPrettyNpmChanges() {}, fetchPrettyNpmFile() {}, fetchPrettyNpmFiles() {}, fetchBundleRenameDiff() {}, fetchNpmRenameDiff() {},
  fetchBundleRenameDiffs() {}, fetchNpmRenameDiffs() {}, fetchBundleTypeOnly() {}, fetchNpmTypeOnly() {}, fetchNpmDeltas() {}, fetchPullDependencies() {}, fetchPullDependenciesOf() {},
  dependencyReviews: (...args) => { requests.push(args); return Promise.resolve(answerReviews(args[0], args[1])) }, discardDependencyReview() {}, latestDependencyReview() {},
  // Drafts published together, one request: each noted as one alone would be.
  publishDependencyReviews: (publications, csrfToken, _signal, pullRequest) => {
    batches.push(publications)
    pullsAsked.push(pullRequest)
    return Promise.resolve({ results: publications.map(({ context, change }) => {
      requests.push([context, change, csrfToken])
      return refusing.has(context.package) ? { error: refusing.get(context.package) } : answerReviews(context, change)
    }), pull: Promise.resolve(pulled) })
  },
} })
const details = (name, version, code = `module.exports = '${version}'\n`) => ({ integrity: `sha512-${name}-${version}`, kind: 'sourcemap', npm: { name, version },
  json: { version: 3, sources: ['index.js', 'package.json'], sourcesContent: [code, `{ "version": "${version}" }\n`] } })
// Each version read, as asked, and those not answered yet; those refused once, as a server busy loading others' refuses them.
const busyOnce = new Set(), versionsRead = []
let versionsHeld = null
// How long each read refused waited to be asked again: at once here.
const waits = []
mock.module('../ui/view/server-asks.js', { namedExports: { ...await import('../ui/view/server-asks.js'), later: (ms, fn) => { waits.push(ms); setTimeout(fn, 0) } } })
mock.module('../ui/view/npm-package.js', { namedExports: {
  loadNpmVersion: async (name, version) => {
    versionsRead.push(`${name}@${version}`)
    await versionsHeld?.promise
    if (busyOnce.delete(`${name}@${version}`)) throw Object.assign(new Error('Too many packages are loading. Try again shortly.'), { status: 429 })
    const made = details(name, version)
    return { entry: made, details: made }
  },
  loadPatchedNpmVersion: (entry, patch) => Promise.resolve({ ...details(entry.npm.name, entry.npm.version, 'patched\n'), integrity: `${entry.integrity} patch:${patch.hash}`,
    npm: undefined, npmPatch: { name: entry.npm.name, version: entry.npm.version, integrity: entry.integrity, patch } }),
  // Versions read ahead, as a review's base is.
  loadNpmVersionAhead: (name, version) => { versionsRead.push(`ahead ${name}@${version}`) },
  npmPackageRoute: () => null, parseNpmPackageInput: input => ({ name: input.slice(0, input.lastIndexOf('@')), spec: input.slice(input.lastIndexOf('@') + 1) }),
  npmCompareSource: () => ({ choices: [], options: [] }),
} })
mock.module('../ui/view/bundle-comparison.js', { namedExports: {
  bundleComparison: (base, other) => ({ status: 'ready', diff: prepareComparison(base, other) }), bundleComparisonDiff: (base, other) => Promise.resolve(prepareComparison(base, other)),
} })
mock.module('../ui/view/npm-compare-source.js', { namedExports: { npmComparisonSource: () => ({ choices: [], options: [] }) } })
let answer = null
// Each asked of its answer, seeded, and made old with whether those of what remains to its reader are too.
const asks = [], seeded = [], staled = []
mock.module('../ui/view/pull-dependencies.js', { namedExports: {
  ...await import('../ui/view/pull-dependencies.js'), pullDependencies: (...args) => { asks.push(args); return answer },
  staleReviews: (pulls, { remaining = true } = {}) => { staled.push(...pulls.map(pull => [pull, remaining])) }, subscribePullDependencies: () => () => {},
  seedPullDependencies: (repoId, answers, review, options) => { seeded.push([repoId, answers, review, options]) },
} })
mock.module('../ui/view/managed-history.js', { namedExports: { managedHistory: null } })
for (const path of ['bundle-compare.js', 'bundle-code-splitter.js', 'bundle-selector.js']) mock.module(`../ui/view/${path}`, { namedExports: {} })
mock.module('lit/directives/repeat.js', { namedExports: { repeat: (items, key, render) => items.map(render) } })
const { reviewableVersions } = await import('../ui/view/pull-dependencies.js')
const { NpmReview } = await import('../ui/view/npm-review.js')
const { PullDependencyReview } = await import('../ui/view/pull-dependency-review.js')

const HEAD = 'e'.repeat(40), SESSION = { id: 'alice', role: 'triage', csrfToken: 'csrf' }
const ALONE = { hash: 'b'.repeat(64), path: 'patches/esr.patch' }, PATCH = { hash: 'a'.repeat(64), path: 'patches/ms.patch' }
const pullAnswer = (more = {}) => ({ status: 'ready', head: HEAD, formatted: 'Copied reviews', review: { required: 2, canReview: true },
  lockfiles: [{ paths: ['package-lock.json'], added: [
    { name: 'debug', version: '4.3.7', source: 'registry', was: ['4.3.4'], reviews: 0 },
    { name: 'ms', version: '2.1.3', source: 'registry', was: ['2.1.2'], patch: PATCH, reviews: 0 },
    { name: 'esr', version: '4.0.0', source: 'registry', was: ['4.0.0'], patch: ALONE, reviews: 0, unreached: true },
    { name: 'unknown-patch', version: '1.0.0', source: 'registry', patch: { hash: 'c'.repeat(64) }, reviews: 0 },
    { name: 'from-git', version: '1.0.0', source: 'git', unsupported: 'git' },
    { name: 'passed', version: '1.0.0', source: 'registry', reviews: 2 },
  ] }], ...more })
function page() {
  const element = new PullDependencyReview()
  Object.assign(element, { team: 'team', repositories: [{ repoId: 7, name: 'org/app' }], pull: { repoId: 7, number: 850 }, session: SESSION, querySelector: () => null })
  return element
}
const settle = () => new Promise(resolve => { setTimeout(resolve, 0) })
async function loaded(element) {
  element.willUpdate()
  for (let turn = 0; turn < 20 && [...element._units.values()].some(unit => unit.status !== 'ready' || unit._loading); turn++) { await settle(); element._loadNext() }
  return Object.fromEntries([...element._units.values()].map(unit => [unit.pkg.name, unit]))
}

test('its address, under its team\'s Dependencies', () => {
  const route = parseManagedRoute(new URL('https://app.test/team/deps/dependencies/review/7/850'))
  assert.deepEqual(route, { view: 'workspace-dependencies', teamSlug: 'deps', pullReview: { repoId: 7, number: 850 } })
  const teams = [{ id: 'team-id', slug: 'deps' }]
  assert.equal(managedRoutePath(managedRouteForIds(resolveManagedRoute(route, teams), teams)), '/team/deps/dependencies/review/7/850')
  for (const path of ['/review', '/review/7', '/review/0/850', '/review/7/x']) assert.equal(parseManagedRoute(new URL(`https://app.test/team/deps/dependencies${path}`)), null, path)
  assert.equal(managedRoutePath({ view: 'workspace-dependencies', teamSlug: 'deps', dependencyTab: 'versions' }), '/team/deps/dependencies/versions')
})

test('the versions are those its card links to review: npm\'s, wanting reviews, a patched one\'s patch file known', () => {
  assert.deepEqual(reviewableVersions(pullAnswer()).map(pkg => pkg.name), ['debug', 'ms', 'esr'])
  assert.deepEqual(reviewableVersions(pullAnswer({ head: undefined })).map(pkg => pkg.name), ['debug'])
  assert.deepEqual(reviewableVersions(pullAnswer({ review: { required: 2, canReview: false } })), [])
})

test('only of a repository its team\'s Dependencies reach, for one who reviews there', () => {
  for (const [told, said, repositories] of [[pullAnswer(), /none of this team’s/u, []], [{ status: 'loading' }, /Reading its dependencies/u],
    [{ ...pullAnswer(), review: undefined }, /reviews no dependencies for you/u], [pullAnswer({ review: { required: 2, canReview: false } }), /You publish reviews to no team/u]]) {
    const element = page()
    if (repositories) element.repositories = repositories
    answer = told
    element.willUpdate()
    assert.match(text(element.render()), said)
    assert.equal(element._units.size, 0)
  }
})

test('it asks for the versions its reader didn\'t review alone, apart from those its pull request\'s card shows', () => {
  answer = pullAnswer()
  asks.length = 0
  page().willUpdate()
  assert.deepEqual(asks, [[7, 850, true, { remaining: true }]])
})

test('one tree names each version, patched ones and those only a lockfile asks for as such, the one shown holding its own tree of files; how many above, as its card tells', async () => {
  answer = pullAnswer()
  stored = []
  const element = page(), units = await loaded(element)
  assert.deepEqual(Object.keys(units), ['debug', 'ms', 'esr'], 'by name, the one only a lockfile asks for last')
  assert.deepEqual([units.ms._context.patchHash, units.ms._context.baseVersion, units.ms._patch], [PATCH.hash, '2.1.2', { ...PATCH, repoId: 7, commit: HEAD }])
  assert.deepEqual([units.esr._context.baseVersion, units.esr._files], ['4.0.0', ['index.js']], 'its patch against its own version')
  const drawn = text(element._tree(units.debug, 'FILES'))
  assert.match(drawn, /<details \?open=true>[^]*debug[^]*FILES<\/details>/u, 'the files under the one shown')
  assert.match(drawn, /debug<\/span><span class="pull-review-package-version">4\.3\.4 → 4\.3\.7<[^]*FILES[^]*<details \?open=false>/u)
  assert.equal(drawn.match(/>patched</gu).length, 2, 'every patched one')
  assert.deepEqual(drawn.match(/>[\w-]+<\/span><span class="pull-review-package-version">[^]*?(?:team-deps-unreached|<npm-delta)/gu).map(row => row.endsWith('unreached')),
    [false, false, true], 'the one only a lockfile asks for marked')
  const said = text(element.render())
  assert.match(said, /<dependency-review-copy \.text=Copied reviews \.label=Copy your dependency reviews>/u)
  assert.match(said, /<span class="team-deps-count">4 deps<span class="team-deps-reach" data-tooltip=3 by Stasis, 1 only lockfile>\(3 <img class="team-deps-stasis"/u,
    'all it wants reviewed, those it can\'t review here too')
  answer = pullAnswer()
  answer.lockfiles[0].added.push({ name: 'yargs', version: '17.7.2', source: 'registry', was: ['17.7.1'], reviews: 0 })
  element.willUpdate()
  assert.deepEqual([...element._units.values()].map(unit => unit.pkg.name), ['debug', 'ms', 'yargs', 'esr'], 'one told later in its place, above those only a lockfile asks for')
  answer = pullAnswer({ lockfiles: [{ paths: ['package-lock.json'], added: [{ name: 'debug', version: '4.3.7', source: 'registry', reviews: 0 }] }] })
  element.willUpdate()
  assert.match(text(element.render()), /<span class="team-deps-count">1 dep<\/span>/u, 'Stasis not told where it reaches all')
})

test('each verdict and publication is asked as the version\'s own Review tab asks it', async () => {
  answer = pullAnswer()
  stored = []
  const element = page(), units = await loaded(element)
  element._pickTeams(new Set(['one']))
  const asked = async (review, publish) => {
    stored = []
    requests.length = 0
    await review._setFileStatus('index.js', 'accept')
    await review._setFileStatus('package.json', 'accept-with-nits')
    await publish()
    return requests.filter(([, change]) => change).map(args => args.slice(0, 3))
  }
  for (const name of ['debug', 'ms', 'esr']) {
    const unit = units[name]
    const together = await asked(unit, async () => { await element._beginPublish(); unit._finalComment = 'Fine'; await element._publishAll() })
    const single = Object.assign(new NpmReview(), { session: SESSION, entry: unit.entry, details: unit.details, _patch: unit._patch })
    stored = []
    await single._loadBase(unit.target ? `${unit.target.name}@${unit.target.version}` : '(empty)')
    await settle()
    const alone = await asked(single, async () => { await single._beginPublish(); single._finalComment = 'Fine'; single._selectedTeams = new Set(['one']); await single._publish() })
    assert.deepEqual(together.map(([, change]) => change.action), ['save', 'save', 'publish'], name)
    assert.deepEqual(together, alone, name)
  }
})

test('Finalize publishes each whole draft with its own verdict and note; partial ones with Include partial on', async () => {
  answer = pullAnswer()
  stored = []
  const element = page(), units = await loaded(element)
  for (const file of ['index.js', 'package.json']) await units.debug._setFileStatus(file, 'accept')
  await units.esr._setFileStatus('index.js', 'request-changes')
  await units.ms._setFileStatus('index.js', 'accept')
  await element._beginPublish()
  element._pickTeams(new Set(['two']))
  assert.deepEqual(element._drafts.filter(unit => element._publishable(unit)).map(unit => unit.pkg.name), ['debug', 'esr'], 'esr is whole: its patch changes one file')
  assert.equal(units.esr._finalStatus, 'request-changes')
  assert.match(text(element._dialog()), /label="Include partial" \.checked=false[^]*ms 2\.1\.2 -> 2\.1\.3 \(patched\)[^]*Partial: published with Include partial on/u)
  element._includePartial = true
  assert.match(text(element._dialog()), /Review package\.json before publishing a partial review/u)
  units.debug._finalComment = 'All read.'
  requests.length = 0
  batches.length = 0
  await element._publishAll()
  assert.deepEqual(requests.map(([asked, change]) => [asked.package, change.action, change.finalStatus, change.finalComment, change.teamIds]),
    [['debug', 'publish', 'accept', 'All read.', ['two']], ['esr', 'publish', 'request-changes', '', ['two']]])
  assert.deepEqual(batches.map(batch => batch.length), [2], 'in one request')
  assert.deepEqual(pullsAsked.at(-1), { repoId: 7, number: 850, remaining: true }, 'naming its pull request, read again as it asks for it')
  assert.deepEqual(staled.at(-1), [{ repoId: 7, number: 850 }, true],
    'the server reading it none again with them, the pull request read again, as it asks for it and as others do, its copy telling them')
  assert.equal(units.ms._activeReview?.publishedAt, null)
  const rows = text(element._tree(units.debug, '')).split('pull-review-package-name').slice(1)
  assert.match(rows[0], /^">debug[^]*<span class="team-deps-yours" role="img" aria-label=Your review: Accept><span class=npm-review-verdict-icon accept aria-hidden="true">✓<\/span><\/span>/u,
    'one published marked as the Dependencies tab marks it')
  assert.doesNotMatch(rows.join(''), /Published/u)
  assert.match(rows[1], /^">ms[^]*npm-review-badge [^]*Draft/u, 'a draft still told so')
})

test('drafts published together, one refused: the others published, it a draft still, why said on it, how many failed said', async () => {
  answer = pullAnswer()
  stored = []
  const element = page(), units = await loaded(element)
  for (const name of ['debug', 'esr']) for (const file of name === 'debug' ? ['index.js', 'package.json'] : ['index.js']) await units[name]._setFileStatus(file, 'accept')
  await element._beginPublish()
  element._pickTeams(new Set(['one']))
  refusing.set('esr', 'This review changed or was published in another tab. Reload the page before editing it again.')
  batches.length = 0
  await element._publishAll()
  refusing.clear()
  assert.deepEqual(batches.map(batch => batch.map(({ context }) => context.package)), [['debug', 'esr']])
  assert.ok(units.debug._shownReview.publishedAt)
  assert.equal(units.esr._activeReview.publishedAt, null)
  assert.match(units.esr._error, /changed or was published in another tab/u)
  assert.equal(element._notice, 'Published 1 review; 1 failed.')
  assert.equal(element._panel, 'publish', 'left open for the one refused')
})

test('a draft whose continuation is refused as it is saved told why alone; the others published in one request', async () => {
  answer = pullAnswer()
  stored = []
  const element = page(), units = await loaded(element)
  for (const name of ['debug', 'esr']) for (const file of name === 'debug' ? ['index.js', 'package.json'] : ['index.js']) await units[name]._setFileStatus(file, 'accept')
  await element._beginPublish()
  element._pickTeams(new Set(['one']))
  // As one continuing a review changed in another tab is refused (_persistContinuation).
  units.debug._publication = () => Promise.reject(new Error('This review changed or was published in another tab. Reload the page before editing it again.'))
  batches.length = 0
  await element._publishAll()
  delete units.debug._publication
  assert.deepEqual(batches.map(batch => batch.map(({ context }) => context.package)), [['esr']])
  assert.ok(units.esr._shownReview.publishedAt)
  assert.equal(units.debug._activeReview.publishedAt, null)
  assert.match(units.debug._error, /changed or was published in another tab/u)
  assert.equal(units.esr._error, null)
  assert.equal(element._notice, 'Published 1 review; 1 failed.')
})

test('each version is read with its base read ahead at once, two at a time; each one\'s files checked worked out once for its review and files', async () => {
  answer = pullAnswer({ lockfiles: [{ paths: ['package-lock.json'], added: ['a', 'b', 'c'].map(name => ({ name, version: '2.0.0', source: 'registry', was: ['1.0.0'], reviews: 0 })) }] })
  stored = []
  versionsRead.length = 0
  versionsHeld = Promise.withResolvers()
  const element = page()
  element.willUpdate()
  await settle()
  assert.deepEqual(versionsRead, ['ahead a@1.0.0', 'a@2.0.0', 'ahead b@1.0.0', 'b@2.0.0'], 'two of them, each base asked for as the version is')
  versionsHeld.resolve()
  versionsHeld = null
  const units = await loaded(element)
  assert.deepEqual(versionsRead.filter(read => read.startsWith('a@')), ['a@2.0.0', 'a@1.0.0'], 'its base read as read ahead, after it')
  assert.equal(units.a._summary, units.a._summary, 'the same, worked out once')
  await units.a._setFileStatus('index.js', 'accept')
  assert.equal(units.a._summary.checkedFiles, 1, 'worked out again for the review saved')
})

test('a version the server is too busy to read just now is told reading still, and read again in its turn a while after', async () => {
  answer = pullAnswer({ lockfiles: [{ paths: ['package-lock.json'], added: [{ name: 'busy', version: '2.0.0', source: 'registry', was: ['1.0.0'], reviews: 0 }] }] })
  stored = []
  versionsRead.length = 0
  waits.length = 0
  busyOnce.add('busy@2.0.0')
  const element = page()
  element.willUpdate()
  await settle()
  const unit = element._units.get([...element._units.keys()][0])
  assert.deepEqual([unit.status, unit._baseError], ['loading', null], 'not failed')
  const units = await loaded(element)
  assert.deepEqual(waits, [5000], 'asked again after a while')
  assert.equal(units.busy.status, 'ready')
  assert.equal(versionsRead.filter(read => read === 'busy@2.0.0').length, 2)
})


test('the pull request\'s dependencies, read again after the reviews published, are held as told, its copy telling them once they come, none asked again', async () => {
  answer = pullAnswer()
  stored = []
  const element = page(), units = await loaded(element)
  for (const file of ['index.js', 'package.json']) await units.debug._setFileStatus(file, 'accept')
  await element._beginPublish()
  element._pickTeams(new Set(['one']))
  const reading = Promise.withResolvers()
  pulled = reading.promise
  const [stale, seeds] = [staled.length, seeded.length]
  const publishing = element._publishAll()
  await settle()
  pulled = null
  assert.deepEqual([element._notice, element._publishing, units.debug._activeReview, seeded.length], ['Published 1 review.', false, null, seeds],
    'published, told so before its pull request is read again')
  reading.resolve({ number: 850, lockfiles: [], formatted: 'Copied anew' })
  await publishing
  assert.deepEqual(seeded.slice(seeds), [[7, [[850, { number: 850, lockfiles: [], formatted: 'Copied anew' }]], true, { remaining: true }]], 'held as it asks for it')
  assert.deepEqual(staled.slice(stale), [[{ repoId: 7, number: 850 }, false]], 'not asked for again, but as others show it')
})

test('before its versions are read, each row tells the reader\'s own review of it as the answer does: their draft and how many files it checks, else their published verdict; once read, its own', async () => {
  answer = pullAnswer()
  answer.lockfiles[0].added[0] = { ...answer.lockfiles[0].added[0], draft: { checked: 1 }, yours: { status: 'accept' } }
  answer.lockfiles[0].added[1] = { ...answer.lockfiles[0].added[1], yours: { status: 'reject', partial: true } }
  stored = []
  versionsHeld = Promise.withResolvers()
  const element = page()
  try {
    element.willUpdate()
    const units = Object.fromEntries([...element._units.values()].map(unit => [unit.pkg.name, unit]))
    const rows = text(element._tree(units.debug, '')).split('pull-review-package-name').slice(1)
    assert.match(rows[0], /^">debug[^]*npm-review-badge [^]*Draft[^]*bundle-compare-code-dir-count">1\/…</u, 'a draft, how many it checks of all not known yet')
    assert.doesNotMatch(rows[0], /team-deps-yours/u, 'the draft told before the one published')
    assert.match(rows[1], /^">ms[^]*team-deps-yours" role="img" aria-label=Your review: Reject, partial[^]*dir-count">…</u)
    assert.doesNotMatch(rows[2], /team-deps-yours|npm-review-badge/u, 'none of the reader\'s')
  } finally { versionsHeld.resolve(); versionsHeld = null }
  const units = await loaded(element)
  const rows = text(element._tree(units.debug, '')).split('pull-review-package-name').slice(1)
  assert.doesNotMatch(rows[0], /Draft/u, 'read, its own: none here, the draft the answer told of another base')
  assert.match(rows[0], /team-deps-yours" role="img" aria-label=Your review: Accept/u, 'their published one marked, as the Dependencies tab marks it')
  assert.match(rows[0], /dir-count">0\/2</u)
})
