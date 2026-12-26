import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { managedRoutePath, parseManagedRoute } from '../common/managed/routes.js'
import { bundleCompareFiles } from '../common/bundle-compare-inputs.js'
import { withinComparisonLimits } from '../ui/view/bundle-compare-files.js'
import { computeBundleDiff } from '../common/bundle-compare-diff.js'
import { prepareComparison } from '../common/bundle-comparison.js'
import { keyedValue, templates } from './_lit.js'

const requests = [], state = {}
// Teams the reader publishes to: two, so that neither is chosen for them.
const TEAMS = [{ id: 'one', name: 'One' }, { id: 'two', name: 'Two' }]
let answer = { reviews: [], teams: TEAMS }
let latestAnswer = null
const latestRequests = [], loadedBases = []
let discardConfirmation = { confirmed: false }
const confirmations = []
const loadingToasts = []
const navigations = [], replaced = []
mock.module('../ui/view/toast.js', { namedExports: { showToast: (message, options) => {
  const toast = { message, options, dismissed: false }; loadingToasts.push(toast)
  return () => { toast.dismissed = true }
} } })
mock.module('../ui/view/lazy-dialogs.js', { exports: { ...await import('../ui/view/lazy-dialogs.js'),
  openDiscardReviewDialog: props => { confirmations.push(props); return Promise.resolve(discardConfirmation) },
} })
mock.module('../client/index.js', { namedExports: { state } })
mock.module('../ui/view/client-managed.js', { namedExports: {
  fetchPrettyBundleChanges() {}, fetchPrettyBundleFile() {}, fetchPrettyNpmChanges() {}, fetchPrettyNpmFile() {}, fetchPrettyNpmFiles() {}, fetchBundleRenameDiff() {}, fetchNpmRenameDiff() {}, fetchBundleRenameDiffs() {}, fetchNpmRenameDiffs() {}, fetchBundleTypeOnly() {}, fetchNpmTypeOnly() {},
  dependencyReviews: (...args) => { requests.push(args); return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer) },
  myDependencyReviews: (...args) => { requests.push(args); return Promise.resolve(answer) },
  teamDependencyReviews: (...args) => { requests.push(['team', ...args]); return Promise.resolve(answer) },
  discardDependencyReview: (...args) => { requests.push(args); return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer) },
  latestDependencyReview: (...args) => { latestRequests.push(args); return latestAnswer instanceof Error ? Promise.reject(latestAnswer) : Promise.resolve(latestAnswer) },
} })
// Comparisons as the server works them out (server-managed/comparison.ts),
// the pairs Review asks for noted.
const comparisonsAsked = []
mock.module('../ui/view/bundle-comparison.js', { namedExports: {
  bundleComparison: (base, other, scope) => ({ status: 'ready', diff: prepareComparison(base, other, scope) }),
  bundleComparisonDiff: (base, other, scope) => { comparisonsAsked.push([base, other]); return Promise.resolve(prepareComparison(base, other, scope)) },
} })
mock.module('../ui/view/npm-compare-source.js', { namedExports: { npmComparisonSource: () => ({ choices: [], options: [] }) } })
// A version as a patch changes it, each asked for noted; failing, where `patchFailure` says why.
const loadedPatches = []
let patchFailure = null
mock.module('../ui/view/npm-package.js', { namedExports: {
  loadNpmVersion: (name, version) => { loadedBases.push([name, version]); return Promise.resolve({ entry: base, details: base }) }, npmCompareSource: () => ({ choices: [], options: [] }),
  loadPatchedNpmVersion: (version, patch) => {
    loadedPatches.push([version.npm.name, version.npm.version, patch])
    if (patchFailure) return Promise.reject(new Error(patchFailure))
    return Promise.resolve({ integrity: `${version.integrity} patch:${patch.hash}`, kind: 'sourcemap', size: 0,
      json: { version: 3, sources: ['index.js', 'patched.js'], sourcesContent: ['patched\n', 'added by the patch\n'] },
      npmPatch: { name: version.npm.name, version: version.npm.version, integrity: version.integrity, patch } })
  },
  npmPackageRoute: (entry, tab, location) => ({ view: 'npm', packageName: entry.npm.name, packageSpec: entry.npm.version, bundleTab: tab, ...location }),
  parseNpmPackageInput: input => ({ name: input.slice(0, input.lastIndexOf('@')), spec: input.slice(input.lastIndexOf('@') + 1) }),
} })
mock.module('../ui/view/managed-history.js', { namedExports: { managedHistory: {
  navigate: route => { navigations.push(route) }, replaceRoute: route => { replaced.push(route) },
} } })
mock.module('../ui/view/bundle-compare.js', { namedExports: {} })
mock.module('../ui/view/bundle-code-splitter.js', { namedExports: {} })
mock.module('../ui/view/bundle-selector.js', { namedExports: {} })
mock.module('lit/directives/repeat.js', { namedExports: { repeat: (items, key, render) => items.map(render) } })
const { EMPTY_REVIEW_BASE, NpmReview, reviewContext } = await import('../ui/view/npm-review.js')
const { REVIEW_DISPLAY_LIMITS } = await import('../ui/view/review-layout.js')
const { renderReview, renderReviewEditor, renderReviewConfirmation, renderReviewEntry, reviewExtensions } = await import('../ui/view/npm-review-view.js')
const { DependencyReviewList, dependencyReviewRoute } = await import('../ui/view/dependency-review-list.js')
const { DependencyReviewCopy } = await import('../ui/view/dependency-review-copy.js')
const { BundleCompareCode } = await import('../ui/view/bundle-compare-code.js')
const { prefs } = await import('../ui/view/bundle-compare-prefs.js')
const { reviewFileStates, reviewNote, reviewTitle, selectReviewOnOpen } = await import('../ui/view/npm-review-presentation.js')

function text(value) {
  if (Array.isArray(value)) return value.map(text).join('')
  if (value?.strings) return value.strings.map((str, i) => str + text(value.values[i])).join('')
  if (keyedValue(value)) return text(keyedValue(value))
  if (value?._$litDirective$) {
    const [first] = value.values
    if (first && typeof first === 'object' && !Array.isArray(first) && !first.strings) return Object.entries(first).filter(([, on]) => on).map(([name]) => name).join(' ')
    return text(first)
  }
  return value == null || typeof value === 'symbol' || typeof value === 'function' ? '' : String(value)
}
const entry = { integrity: 'sha512-new', npm: { name: '@scope/lib', version: '2.0.0' } }
const base = { integrity: 'sha512-old', npm: { name: '@scope/lib', version: '1.0.0' } }
const context = reviewContext(entry, base)
const file = { id: 'file', file: 'index.js', comment: 'A note', status: 'request-changes', time: 100 }
const review = { ...context, id: 'review', user: 'alice', userLogin: 'Alice', revision: 1, time: 100,
  publishedAt: null, revokedAt: null, entries: [file], teams: [], comment: '', status: null }
function component() {
  const page = new NpmReview()
  page.session = { id: 'alice', role: 'triage', csrfToken: 'csrf' }
  page.entry = entry
  page._context = context
  page._key = JSON.stringify(['alice', 'triage', context])
  page._reviews = [review]
  // As its load would leave it: the teams the reader publishes to.
  page._teams = TEAMS
  return page
}

test('a reader who publishes to no team reads reviews but neither edits nor revises, and is told why', () => {
  const page = component()
  page._teams = []
  assert.equal(page._reviewer, false)
  assert.equal(page._canEdit, false)
  const published = { ...review, publishedAt: 200, status: 'accept', coverage: 'full', teams: [{ id: 'one', name: 'One' }] }
  page._reviews = [published]
  assert.equal(page._continue(published.id, published.revision), null, 'no new draft to continue in')
  const entryText = text(renderReviewEntry(page, published))
  assert.doesNotMatch(entryText, /Revise/u)
  assert.match(entryText, />Revoke</u, 'their own published review revoked all the same')
  assert.match(text(renderReviewEntry(page, { ...published, formatted: 'Reviewed' })), /<dependency-review-copy \.text=Reviewed>/u, 'one\'s own copied as the server\'s host formats it')
  assert.doesNotMatch(text(renderReviewEntry(page, { ...published, user: 'someone-else', formatted: 'Reviewed' })), /dependency-review-copy/u, 'another\'s never')
  assert.doesNotMatch(entryText, /dependency-review-copy \.text=[^>]/u, 'none where it formats none')
  assert.match(text(renderReviewEntry(page, { ...published, userName: 'Alice Liddell' })),
    /<strong><span class="app-user" data-tooltip=@Alice on GitHub><span class="app-user-avatar" aria-hidden="true">A<img src=\/api\/avatar\/alice [^]*<span class="app-user-name">Alice Liddell</u,
    'its author by their avatar and name')
  page._file = 'index.js'
  assert.match(text(renderReviewEditor(page, 'index.js')), /Reviewing needs a team that reviews dependencies, where you manage or have Dependencies\./u)
  page.session = { ...page.session, role: 'view' }
  assert.match(text(renderReviewEditor(page, 'index.js')), /Triage access is required to add a review\./u)
})

test('non-text files stay visible and unchecked in both review modes, with disabled verdicts and no notes', async () => {
  const page = component()
  page.details = { ...entry, kind: 'sourcemap', json: { sources: ['package.json', 'index.js'], sourcesContent: ['{}', 'new text'] },
    npmBinaries: new Map([['asset.bin', { size: 24, digest: 'sha256-new' }]]) }
  page._base = { ...base, kind: 'sourcemap', json: { sources: ['package.json'], sourcesContent: ['old'] },
    npmBinaries: new Map([['index.js', { size: 12, digest: 'sha256-old' }]]) }
  const saved = { ...review, entries: ['package.json', 'asset.bin', 'index.js'].map((path, i) => ({ ...file, id: String(i), file: path, status: 'accept', comment: '' })) }
  answer = { reviews: [saved], teams: TEAMS }
  page._key = null
  page._ensureContext(page._base, prepareComparison(page._base, page.details))
  await Promise.resolve()
  assert.deepEqual(page._files, ['asset.bin', 'index.js', 'package.json'])
  assert.deepEqual(page._nonTextFiles, ['asset.bin', 'index.js'], 'a binary-to-text change remains non-reviewable')
  assert.equal(reviewExtensions(page).copyDiff, null, 'no diff to copy where it is not of text alone')
  assert.deepEqual(page._summary, { coverage: 'partial', checkedFiles: 1, totalFiles: 3, verdictLimit: 'accept' })
  assert.match(text(reviewExtensions(page).filters), /Unchecked 2/u)
  for (const mode of ['code', 'diff']) {
    page._mode = mode
    page._selectFile('asset.bin')
    assert.equal(page._editorState(page._file).dirty, false, 'a previously saved binary verdict is ignored without creating a new edit')
    const editor = text(renderReviewEditor(page, 'asset.bin', mode === 'diff'))
    assert.equal((editor.match(/\?disabled=true/gu) ?? []).length, 5, 'all verdict controls, including Not checked, are disabled')
    assert.match(editor, /Non-text file.*remains unchecked/u)
    assert.doesNotMatch(editor, /aria-label="File note"/u)
    requests.length = 0
    for (const status of ['accept', 'accept-with-nits', 'request-changes', 'reject']) await page._setFileStatus('asset.bin', status)
    assert.equal(requests.length, 0)
    assert.equal(page._editorState(page._file).status, '')
  }
  assert.equal(page._summary.coverage, 'partial')
  assert.match(text(renderReviewConfirmation(page, page._activeReview)), /1 of 3 files checked/u)
})

test('Review uses the current comparison source for badges, dependency chips, and file alerts in both diff modes', () => {
  const called = [], dependencyCalls = [], dependencyTags = () => {}, openDependency = () => {}, page = component()
  page.details = { ...entry, kind: 'sourcemap', json: { sources: ['index.js'], sourcesContent: ['export const value = 1\n'] } }
  page._target = '(empty)'
  page._base = EMPTY_REVIEW_BASE
  page._diff = computeBundleDiff(bundleCompareFiles(page._base), bundleCompareFiles(page.details), () => '.')
  page.source = { choices: [], options: [], widest: { name: '0.0.0', detail: 'latest' },
    badges: (...sides) => { called.push(sides); return 'Shared comparison chips' },
    dependencies: (...sides) => { dependencyCalls.push(sides); return 'Shared dependency changes' }, dependencyTags, openDependency,
    files: { alerts: details => details === page._base ? 'Base alerts' : 'Version alerts', alertTags: () => {},
      newHosts: (was, now) => was === page._base && now === page.details ? 'New hosts by path' : null, newHostTag: () => {} },
  }
  for (const mode of ['code', 'diff']) {
    page._mode = mode
    const result = renderReview(page)
    assert.match(text(result), mode === 'code' ? /<bundle-compare-code /u : /<bundle-compare-all /u)
    const rendered = text(result)
    const values = item => Array.isArray(item) ? item.flatMap(values) : item?.strings ? item.values.flatMap(values) : [item]
    assert.match(rendered, /bundle-compare-picker is-versions/u)
    assert.match(rendered, /Shared comparison chips/u)
    assert.match(rendered, /\.baseAlerts=Base alerts \.otherAlerts=Version alerts/u)
    assert.match(rendered, /\.newHosts=New hosts by path/u)
    assert.ok(values(result).includes(page.source.files.newHostTag))
    assert.match(rendered, /\.dependencies=Shared dependency changes/u)
    assert.ok(values(result).includes(openDependency))
    assert.ok(values(result).includes(dependencyTags))
    assert.deepEqual(dependencyCalls.at(-1), [EMPTY_REVIEW_BASE, page.details])
    assert.deepEqual(called.at(-1), [EMPTY_REVIEW_BASE, page.details, page._diff.files])
  }
  page._base = base
  page.source = { ...page.source, badges: (...sides) => { called.push(sides); return 'Loaded comparison chips' } }
  assert.match(text(renderReview(page)), /Loaded comparison chips/u)
  assert.deepEqual(called.at(-1), [base, page.details, page._diff.files])
  page._files = ['index.js']
  page._openLine({ path: 'index.js', line: 1, query: 'value' })
  assert.deepEqual(page._seek, { path: 'index.js', line: 0, query: 'value' })
  assert.match(text(renderReview(page)), /<bundle-compare-all[^>]*\.seek=\[object Object\]/u)
  page._saveBlocked = true
  page._openLine({ path: 'index.js', line: 2, query: 'blocked' })
  assert.equal(page._seek.query, 'value', 'chip navigation respects the review save guard')
})

test('review selectors preserve the shared version dates and recent-release warnings', () => {
  const page = component()
  page.details = { ...entry, kind: 'sourcemap', json: { sources: ['index.js'], sourcesContent: ['new\n'] } }
  page._base = EMPTY_REVIEW_BASE; page._target = '(empty)'
  page._diff = computeBundleDiff(bundleCompareFiles(page._base), bundleCompareFiles(page.details), () => '.')
  const version = { id: '2.0.0', name: '@scope/lib@2.0.0', displayLabel: '2.0.0', format: 'npm', detail: 'latest', date: 'Oct 12, 2026', dateWarning: '3h ago' }
  page.source = { choices: [version], options: [{ ...version, id: '1.0.0', name: '@scope/lib@1.0.0', displayLabel: '1.0.0' }] }
  const values = value => value?.strings ? value.values.flatMap(values) : [value]
  const options = values(renderReview(page)).filter(value => Array.isArray(value) && value[0]?.format === 'npm')
  assert.equal(options.length, 2)
  assert.deepEqual(options.map(rows => [rows[0].id, rows[0].date, rows[0].dateWarning]),
    [['@scope/lib@1.0.0', 'Oct 12, 2026', '3h ago'], ['2.0.0', 'Oct 12, 2026', '3h ago']])
})

test('Finalize tint follows allowed verdicts, including edits awaiting save and security findings', async () => {
  const page = component()
  page.details = { ...entry, kind: 'sourcemap', json: { sources: ['index.js'], sourcesContent: ['new\n'] } }
  page._base = EMPTY_REVIEW_BASE
  page._diff = computeBundleDiff(bundleCompareFiles(page._base), bundleCompareFiles(page.details), () => '.')
  page._files = ['index.js']
  page._reviews = [{ ...review, entries: [{ ...file, status: 'accept' }] }]
  page._resetEditor('index.js')
  for (const status of ['accept', 'accept-with-nits', 'request-changes', 'reject']) {
    page._editFile(page._file, { status: status })
    assert.match(text(renderReview(page)), new RegExp(`npm-review-primary npm-review-finalize ${status}`, 'u'))
    assert.equal(page._allowedVerdicts[0], status)
  }
  page._editFile(page._file, { status: 'accept' })
  page._editFile('other.js', { status: 'reject' })
  assert.equal(page._allowedVerdicts[0], 'reject', 'a verdict on a different file still constrains Finalize')
  page._editors.delete('other.js')
  let limit = 'request-changes'
  page.source = { choices: [], options: [], reviewVerdictLimit: () => limit }
  await page._beginPublish()
  assert.equal(page._finalStatus, 'request-changes')
  assert.deepEqual(page._allowedVerdicts, ['request-changes', 'reject'])
  assert.match(text(renderReviewConfirmation(page, page._activeReview)), /Critical vulnerabilities detected/u)
  page._selectedTeams = new Set(['one'])
  requests.length = 0
  page._finalStatus = 'accept'
  await page._publish()
  assert.equal(requests.length, 0)
  limit = 'reject'
  page._finalStatus = 'request-changes'
  assert.match(text(renderReview(page)), /npm-review-primary npm-review-finalize reject/u)
  assert.match(text(renderReviewConfirmation(page, page._activeReview)), /Malware detected/u)
  await page._publish()
  assert.equal(requests.length, 0, 'a finding arriving during confirmation prevents a now-disallowed verdict')
  await page._beginPublish()
  assert.equal(page._finalStatus, 'reject')
  assert.deepEqual(page._allowedVerdicts, ['reject'])
})

test('review URLs round trip scoped dependencies and version-only shorthand, ignoring the obsolete mode', () => {
  assert.equal(managedRoutePath(parseManagedRoute(new URL('https://test/my/reviews'))), '/my/reviews')
  assert.equal(parseManagedRoute(new URL('https://test/reviews'))?.view === 'reviews', false, 'renamed, not kept at its old path')
  for (const path of ['/npm/lib@2.0.0/review', '/npm/@scope/lib@2.0.0/review/@scope/lib@1.0.0',
    '/npm/@scope/lib/review/@other/base@next']) {
    const parsed = parseManagedRoute(new URL(path, 'https://test'))
    assert.equal(parsed.bundleTab, 'review')
    assert.equal(managedRoutePath(parsed), path)
  }
  assert.equal(managedRoutePath(parseManagedRoute(new URL('https://test/npm/@scope/lib/review/@other/base@next?mode=diff'))),
    '/npm/@scope/lib/review/@other/base@next')
  const shorthand = parseManagedRoute(new URL('https://test/npm/lib@2.0.0/review/1.0.0'))
  assert.equal(managedRoutePath(shorthand), '/npm/lib@2.0.0/review/lib@1.0.0')
  assert.equal(parseManagedRoute(new URL('https://test/npm/lib@2/review/@bad')), null)
  assert.equal(parseManagedRoute(new URL('https://test/npm/lib@2/review/lib@%3Cscript%3E')), null)
  assert.deepEqual(reviewContext(entry, {}), { ...context, basePackage: null, baseVersion: null, baseIntegrity: null })
})

test('a review\'s URL names how its diff is drawn: whitespace and type-only changes hidden, pretty-printing, what it doesn\'t know left out', () => {
  const route = { view: 'npm', packageName: '@scope/lib', packageSpec: '2.0.0', bundleTab: 'review', reviewPackage: '@scope/lib', reviewSpec: '1.0.0' }
  const at = path => parseManagedRoute(new URL(path, 'https://test'))
  const viewed = [[{ hideWhitespace: true }, '?hide=whitespace'], [{ hideTypes: true }, '?hide=type-only'], [{ pretty: 'indented' }, '?pretty=on'],
    [{ hideWhitespace: true, hideTypes: true, pretty: 'folded' }, '?hide=whitespace,type-only&pretty=folded'],
    [{ basePatch: 'e'.repeat(64), hideTypes: true }, `?basePatch=${'e'.repeat(64)}&hide=type-only`]]
  for (const [view, query] of viewed) {
    const path = `/npm/@scope/lib@2.0.0/review/@scope/lib@1.0.0${query}`
    assert.equal(managedRoutePath({ ...route, ...view }), path)
    assert.deepEqual(at(path), { ...route, ...view }, 'its route read back')
  }
  assert.deepEqual(at('/npm/lib@2.0.0/review?pretty=on'), { view: 'npm', packageName: 'lib', packageSpec: '2.0.0', bundleTab: 'review', pretty: 'indented' }, 'with no base')
  assert.equal(managedRoutePath({ ...route, hideWhitespace: false, hideTypes: false, pretty: false }), '/npm/@scope/lib@2.0.0/review/@scope/lib@1.0.0', 'none where off')
  const lenient = at('/npm/@scope/lib@2.0.0/review/@scope/lib@1.0.0?hide=type-only&hide=renames,whitespace&pretty=sideways')
  assert.deepEqual(lenient, { ...route, hideWhitespace: true, hideTypes: true }, 'each `hide` read, what it doesn\'t know left out, not the link refused')
  assert.equal(managedRoutePath(lenient), '/npm/@scope/lib@2.0.0/review/@scope/lib@1.0.0?hide=whitespace,type-only', 'written in its own order')
  assert.equal(managedRoutePath({ ...route, bundleTab: 'compare', compareSpec: '1.0.0', hideWhitespace: true, pretty: 'indented' }), '/npm/@scope/lib@2.0.0/compare/1.0.0', 'Review\'s alone')
})

test('a review\'s diff view, changed, rewrites its URL, and its own links carry it, each to the base as loaded', async t => {
  t.after(() => { Object.assign(prefs, { ignoreWhitespace: false, ignoreTypes: false }); state.bundleSourcePretty = false })
  Object.assign(state, { bundleDetailsTab: 'review', selectedBundle: entry.integrity, bundleSourcePretty: false })
  const page = component()
  page.details = { kind: 'sourcemap', npm: entry.npm, integrity: entry.integrity, json: { version: 3, sources: ['index.js'], sourcesContent: ['new\n'] } }
  page.request = { bundle: entry.integrity, reviewPackage: '@scope/lib', reviewSpec: 'latest' }
  page._key = null
  answer = { reviews: [], teams: TEAMS }
  replaced.length = 0; navigations.length = 0
  page.render()
  for (let turn = 0; turn < 6; turn++) await Promise.resolve()
  const shown = { view: 'npm', packageName: '@scope/lib', packageSpec: '2.0.0', bundleTab: 'review', reviewPackage: '@scope/lib', reviewSpec: '1.0.0' }
  assert.deepEqual(replaced, [shown], 'opened, its exact base, drawn as published')
  prefs.ignoreWhitespace = true; state.bundleSourcePretty = 'folded'
  const viewer = templates(renderReview(page)).find(one => one.strings.some(part => part.includes('@compare-view-change')))
  viewer.values[viewer.strings.findIndex(part => part.includes('@compare-view-change'))]({ stopPropagation() {} })
  assert.deepEqual(replaced.at(-1), { ...shown, hideWhitespace: true, pretty: 'folded' }, 'a setting changed in its viewer, its URL replaced')
  prefs.ignoreTypes = true; state.bundleSourcePretty = false
  page._viewChanged()
  assert.deepEqual(replaced.at(-1), { ...shown, hideWhitespace: true, hideTypes: true })
  await page._navigate('(empty)')
  assert.deepEqual(navigations.at(-1), { view: 'npm', packageName: '@scope/lib', packageSpec: '2.0.0', bundleTab: 'review', hideWhitespace: true, hideTypes: true }, 'its base cleared, drawn alike')
  await page._navigateTo({ view: 'reviews' })
  assert.deepEqual(navigations.at(-1), { view: 'reviews' }, 'My reviews names none')
  const count = replaced.length
  state.bundleDetailsTab = 'code'
  page._viewChanged()
  assert.equal(replaced.length, count, 'no URL of another tab replaced')
})

test('My reviews lists each frozen set and its final verdict, with copy restricted to eligible sets', async () => {
  const page = new DependencyReviewList()
  const partial = { ...review, id: 'partial', publishedAt: 200, coverage: 'partial', checkedFiles: 3, totalFiles: 4, status: 'accept-with-nits', comment: 'One remains.' }
  const full = { ...partial, id: 'full', coverage: 'full', checkedFiles: 4 }
  answer = { reviews: [partial, full], next: { time: 100, id: 'partial' } }
  await page._load()
  assert.equal(page._reviews.length, 2)
  assert.match(text(page._row(partial)), /class="dependency-review-coverage" aria-expanded=false aria-controls=review-details-partial\s+data-tooltip=3 of 4 files checked @click=[^>]*>[^]*>Partial<\/span> · 3\/4<\/button>/u,
    'how much of it was checked, in a line, whole in its tooltip, a button')
  assert.match(text(page._row(partial)), /Accept with nits/u)
  assert.match(text(page._row(full)), /data-tooltip=4 of 4 files checked @click=[^>]*>Full · 4\/4<\/button>/u)
  assert.match(text(page._row(full)), /<a class="dependency-review-title" href=[^>]*><svg class="bundle-code-tree-npm"/u, 'its ecosystem\'s icon before what it is of')
  assert.match(text(page._row({ ...full, patchHash: 'c'.repeat(64), patchSource: { repoId: 7, commit: 'b'.repeat(40), path: 'patches/lib.patch' } })),
    /2\.0\.0 <span class="dependency-review-patched">patch:c{64}<\/span>/u, 'a patched one\'s version tagged by its patch\'s whole hash')
  assert.doesNotMatch(text(page._row(full)), /dependency-review-identity|dependency-review-expand/u, 'each a line, nothing under its title, no toggle of its own')
  // Its details opened, and shut again, by that button.
  const press = () => page._row(full).values.findLast(value => typeof value === 'function' && String(value).includes('_toggleDetails'))()
  press()
  assert.equal(page._expanded.has('full'), true)
  assert.match(text(page._row(full)), /class="dependency-review-coverage" aria-expanded=true [^]*id=review-details-full class="dependency-review-details"/u)
  press()
  assert.equal(page._expanded.has('full'), false)
  assert.equal(managedRoutePath(dependencyReviewRoute(full)), '/npm/@scope/lib@2.0.0/review/@scope/lib@1.0.0')
  answer = { reviews: [{ ...review, id: 'older' }], next: null }
  await page._load(true)
  assert.equal(requests.at(-1)[0].id, 'partial')
  assert.equal(page._reviews.length, 3)
  // Its copy the comment the server's host formats of it alone, none where it formats none.
  assert.match(text(page._row({ ...full, formatted: 'Reviewed: @scope/lib' })), /<dependency-review-copy \.text=Reviewed: @scope\/lib><\/dependency-review-copy>/u)
  const copy = new DependencyReviewCopy()
  for (const none of [undefined, null, '', '  ']) {
    copy.text = none
    assert.equal(text(copy.render()), '', String(none))
  }
  copy.text = 'Reviewed: @scope/lib'
  assert.match(text(copy.render()), /aria-label=Copy dependency review/u)
  const written = []
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: value => { written.push(value); return Promise.resolve() } } } })
  await copy._copy()
  assert.deepEqual([written, copy._copied.state], [['Reviewed: @scope/lib'], 'done'])
  copy.disconnectedCallback()
})

test('a team\'s reviews list those published to it, by whom, by their avatar and name, none to copy nor discard, a page on from the last', async () => {
  const page = new DependencyReviewList()
  page.team = 'team-1'
  page.session = { id: 'u-me', role: 'triage' }
  const full = { ...review, id: 'full', publishedAt: 200, coverage: 'full', checkedFiles: 4, totalFiles: 4, status: 'accept', userLogin: 'grace' }
  answer = { reviews: [full], next: { time: 200, id: 'full' } }
  requests.length = 0
  await page._load()
  assert.deepEqual(requests.at(-1).slice(0, 3), ['team', 'team-1', null])
  const row = text(page._row(full))
  assert.match(row, /class="dependency-review-author"><span class="app-user" data-tooltip=@grace on GitHub><span class="app-user-avatar" aria-hidden="true">G<img src=\/api\/avatar\/alice [^]*<span class="app-user-name">grace</u,
    'one with no name by their avatar and login, the login they reviewed as in its tooltip')
  assert.match(text(page._row({ ...full, userName: 'Grace Hopper' })), /data-tooltip=@grace on GitHub>[^]*<span class="app-user-name">Grace Hopper</u, 'one with a name by it')
  assert.match(text(page._row({ ...full, user: null, userName: null })), /class="dependency-review-author">grace</u, 'one no longer the app\'s user by the login they reviewed as alone')
  assert.match(text(page._row({ ...full, userName: ' ' })), /<span class="app-user-name">grace</u, 'a blank name as none')
  assert.doesNotMatch(text(page._row({ ...full, formatted: 'Reviewed' })), /dependency-review-copy|dependency-review-discard/u, 'copying a dependency review is for one\'s own')
  // The teams it is published to: the others alone, its own told by the list it is in.
  const teams = [{ id: 'team-1', name: 'One' }, { id: 'team-2', name: 'Two' }]
  assert.match(text(page._row({ ...full, teams })), /class="dependency-review-teams" data-tooltip-truncated data-tooltip=also Two>also Two</u)
  assert.doesNotMatch(text(page._row({ ...full, teams: teams.slice(0, 1) })), /dependency-review-teams/u)
  answer = { reviews: [{ ...full, id: 'older', publishedAt: 100 }], next: null }
  await page._load(true)
  assert.deepEqual(requests.at(-1).slice(0, 3), ['team', 'team-1', { time: 200, id: 'full' }])
  const shown = text(page.render())
  assert.match(shown, /class="dependency-review-list is-team"/u)
  assert.doesNotMatch(shown, /My reviews|Drafts/u)
})

test('review lists discard only drafts after confirmation and keep rows on failure', async () => {
  for (const Component of [DependencyReviewList, NpmReview]) {
    const page = Component === NpmReview ? component() : new Component()
    page.session = { id: 'alice', role: 'triage', csrfToken: 'csrf' }
    page._key = 'alice'
    const published = { ...review, id: 'published', publishedAt: 200 }
    page._reviews = [review, published]
    const markup = value => text(page._row ? page._row(value) : renderReviewEntry(page, value))
    assert.match(markup(review), /aria-label="Discard review"/u)
    assert.doesNotMatch(markup(published), /aria-label="Discard review"/u)
    requests.length = 0
    confirmations.length = 0
    discardConfirmation = { confirmed: false }
    await page._discard(review)
    assert.equal(requests.length, 0)
    assert.equal(page._reviews.length, 2)
    assert.equal(confirmations[0].reviewTitle, '@scope/lib 1.0.0 -> 2.0.0')
    discardConfirmation = { confirmed: true }
    answer = new Error('This review changed or was published in another tab.')
    await page._discard(review)
    assert.match(page._error, /changed or was published/u)
    assert.equal(page._reviews.length, 2)
    assert.ok(!page._discarding && !page._saving)
    answer = { ok: true }
    await page._discard(review)
    assert.deepEqual(requests.at(-1).slice(0, 3), ['review', 1, 'csrf'])
    assert.deepEqual(page._reviews, [published])
    if (page instanceof NpmReview) assert.equal(page._shownReview, published, 'discard returns to the last published review')
    const count = requests.length, prompts = confirmations.length
    for (const row of [published, { ...published, revokedAt: 300 }, { ...review, user: 'bob' }]) await page._discard(row)
    page.session.role = 'view'
    await page._discard(review)
    assert.equal(requests.length, count)
    assert.equal(confirmations.length, prompts)
  }
})

test('review lists cancel discard when leaving the page', async () => {
  for (const Component of [DependencyReviewList, NpmReview]) {
    const page = Component === NpmReview ? component() : new Component()
    page.session = { id: 'alice', role: 'triage', csrfToken: 'csrf' }
    page._reviews = [review]
    let resolve
    discardConfirmation = new Promise(done => { resolve = done })
    requests.length = 0
    const pending = page._discard(review)
    page.disconnectedCallback()
    resolve({ confirmed: true })
    await pending
    assert.equal(requests.length, 0)
    assert.deepEqual(page._reviews, [review])
  }
})

test('discard resets the current draft or local revision without changing another comparison or its published source', async () => {
  const other = { ...review, id: 'other', baseVersion: '0.5.0' }, page = component()
  page._reviews.push(other); page._path = 'index.js'
  page._resetEditor(page._path); page._editFile(page._path, { comment: 'Unsaved note' })
  discardConfirmation = { confirmed: true }; answer = { ok: true }; requests.length = 0
  await page._discard(other)
  assert.equal(page._shownReview, review)
  assert.equal(page._editorState(page._path).comment, 'Unsaved note')
  await page._discard(review)
  assert.equal(page._shownReview, null, 'no remaining review opens an empty review')
  assert.equal(page._canEdit, true)
  assert.equal(page._unsaved, false)
  assert.equal(page._editorState(page._path).comment, '')
  assert.equal(requests.length, 2, 'discard does not save dirty notes or create an empty draft')
  const published = { ...review, publishedAt: 200 }
  page._reviews = [published]; page._continue(published.id, published.revision)
  await page._discard(page._activeReview)
  assert.equal(requests.length, 2, 'discarding a local revision must not delete its published source')
  assert.equal(page._shownReview, published)
  assert.deepEqual(page._reviews, [published])
})

test('discard waits for autosave and deletes its latest revision without recreating the draft', async () => {
  const page = component(), pending = Promise.withResolvers()
  page._path = 'index.js'; page._resetEditor(page._path)
  page._editFile(page._path, { comment: 'Saving note' })
  requests.length = 0; answer = pending.promise; discardConfirmation = { confirmed: true }
  const saving = page._saveFile(page._path)
  const discarding = page._discard(review)
  await Promise.resolve()
  assert.equal(requests.length, 1)
  answer = { ok: true }
  pending.resolve({ review: { ...review, revision: 2, entries: [{ ...file, comment: 'Saving note' }] } })
  await Promise.all([saving, discarding])
  assert.deepEqual(requests.at(-1).slice(0, 3), ['review', 2, 'csrf'])
  assert.equal(page._shownReview, null)
  assert.equal(page._unsaved, false)
})

test('the toolbar labels changed drafts, leaves untouched revisions unmarked and keeps Revise secondary', async () => {
  const page = component(), published = { ...review, publishedAt: 200, status: 'request-changes' }
  page.details = { ...entry, kind: 'sourcemap', json: { sources: ['index.js'], sourcesContent: ['new\n'] } }
  page._base = base; page._files = ['index.js']; page._path = 'index.js'
  page._diff = computeBundleDiff(bundleCompareFiles(page._base), bundleCompareFiles(page.details), () => '.')
  const draftBadge = () => /npm-review-summary-actions[^]*?npm-review-badge[^>]*>Draft</u.test(text(renderReview(page)))
  assert.equal(draftBadge(), true, 'saved draft')
  page._reviews = []; page._resetEditor(page._path)
  assert.equal(draftBadge(), false, 'empty review')
  page._editFile(page._path, { status: 'accept' })
  assert.equal(draftBadge(), true, 'edited before its first save')
  page._editFile(page._path, { status: '' })
  assert.equal(draftBadge(), false, 'returned to empty')
  page._reviews = [published]
  assert.match(text(renderReview(page)), /class=npm-review-button[^>]*>Revise review/u)
  assert.doesNotMatch(text(renderReview(page)), /npm-review-primary/u)
  page._continue(published.id, published.revision)
  assert.equal(draftBadge(), false, 'unchanged revision copy')
  page._editFile(page._path, { comment: 'A revised note' })
  assert.equal(draftBadge(), true)
  page._editFile(page._path, { comment: file.comment })
  assert.equal(draftBadge(), false, 'returned to the published file note')
  await page._beginPublish()
  assert.equal(draftBadge(), false)
  page._finalComment = 'A revised final comment'
  assert.equal(draftBadge(), true, 'only the final comment changed')
})

test('the toolbar copies one\'s own published review left of its badge, where the server\'s host formats it', () => {
  const page = component(), published = { ...review, publishedAt: 200, status: 'accept', coverage: 'full', formatted: 'Reviewed: @scope/lib' }
  page.details = { ...entry, kind: 'sourcemap', json: { sources: ['index.js'], sourcesContent: ['new\n'] } }
  page._base = base; page._files = ['index.js']; page._path = 'index.js'
  page._diff = computeBundleDiff(bundleCompareFiles(page._base), bundleCompareFiles(page.details), () => '.')
  const status = () => /<span class="npm-review-status">([^]*?)<\/span><div class="npm-review-progress-block">/u.exec(text(renderReview(page)))?.[1] ?? ''
  page._reviews = [published]
  assert.match(status(), /^<dependency-review-copy \.text=Reviewed: @scope\/lib><\/dependency-review-copy><span class=npm-review-badge published>Published<\/span>$/u)
  page._reviews = [{ ...published, formatted: undefined }]
  assert.match(status(), /<dependency-review-copy \.text=>/u, 'none to copy where it formats none, the button rendering nothing')
  page._reviews = [{ ...published, user: 'someone-else' }]
  assert.doesNotMatch(status(), /dependency-review-copy/u, 'another\'s never')
  page._reviews = [{ ...published, revokedAt: 300 }]
  assert.doesNotMatch(status(), /dependency-review-copy/u, 'nor a revoked one')
  assert.match(status(), />Revoked</u)
  page._reviews = [{ ...review, formatted: 'Reviewed' }]
  assert.doesNotMatch(status(), /dependency-review-copy/u, 'nor a draft')
})

test('only a sole eligible team is selected initially; Publish requires at least one and saved changes', async () => {
  const page = component()
  answer = { reviews: [review], teams: [{ id: 'one', name: 'One' }, { id: 'two', name: 'Two' }] }
  await page._refresh(true)
  assert.deepEqual([...page._selectedTeams], [])
  answer = { reviews: [review], teams: [{ id: 'two', name: 'Two' }] }
  await page._refresh(true)
  assert.deepEqual([...page._selectedTeams], ['two'])
  page._teams = [{ id: 'one', name: 'One' }, { id: 'two', name: 'Two' }]
  page._selectedTeams = new Set()
  requests.length = 0
  await page._publish()
  assert.equal(requests.length, 0)
  page._selectedTeams = new Set(['two'])
  page._editFile(page._file, { comment: 'Unsaved' })
  await page._publish()
  assert.equal(requests.length, 0)
  page._editFile(page._file, { comment: '' })
  page._files = ['index.js', 'second.js', 'package.json']
  page._reviews = [{ ...review, entries: [...review.entries, { ...file, id: 'manifest', file: 'package.json', status: 'accept', comment: '' }] }]
  page._beginPublish()
  assert.equal(page._finalStatus, 'request-changes')
  assert.match(text(renderReviewConfirmation(page, review)), /Partial review/u)
  assert.doesNotMatch(text(renderReviewConfirmation(page, review)), /Only teams|Select at least one team/u, 'nothing said under the teams while one is selected')
  page._selectedTeams = new Set()
  assert.match(text(renderReviewConfirmation(page, review)), /Select at least one team to publish\./u)
  page._selectedTeams = new Set(['two'])
  page._finalStatus = 'accept'
  await page._publish()
  assert.equal(requests.length, 0, 'final verdict cannot override file concerns')
  page._finalStatus = 'request-changes'
  page._finalComment = 'Check the second file too.'
  const published = { ...page._activeReview, publishedAt: 200, revision: 2, status: 'request-changes', coverage: 'partial', checkedFiles: 2, totalFiles: 3, teams: [{ id: 'two', name: 'Two' }] }
  answer = { review: published }
  await page._publish()
  assert.deepEqual(requests[0][1], { action: 'publish', reviewId: 'review', revision: 1, teamIds: ['two'], finalStatus: 'request-changes', finalComment: 'Check the second file too.' })
  assert.equal(page._canEdit, false)
  assert.match(text(renderReviewEntry(page, published)), /Revise in a new draft/u)
  assert.doesNotMatch(text(renderReviewEditor(page)), /<textarea/u, 'no editor for a published set')
  assert.match(text(renderReviewEntry(page, published)), /Publish to more teams/u)
  assert.match(text(renderReviewEntry(page, published)), /Revoke/u)
  assert.doesNotMatch(text(renderReviewEntry(page, { ...published, revokedAt: 300 })), /Publish to more teams/u)
  assert.match(text(renderReviewEntry(page, { ...published, revokedAt: 300 })), /Revoked/u)
})

test('a review without a base compares every package file against an empty package', async () => {
  const page = component()
  page.details = { kind: 'sourcemap', npm: entry.npm,
    json: { version: 3, sources: ['index.js', 'empty.txt', 'image.png'], sourcesContent: ['export const n = 1', '', null] },
    npmBinaries: new Map([['image.png', { digest: 'sha256-image', size: 20 }]]) }
  answer = { reviews: [], teams: TEAMS }
  await page._loadBase('(empty)')
  const empty = page._base
  assert.deepEqual(comparisonsAsked.at(-1), [empty, page.details], 'its files paired as the server pairs them, before it opens')
  assert.deepEqual(page._diff.files.onlyOther.map(row => row.path).toSorted(), ['empty.txt', 'image.png', 'index.js'])
  const diff = computeBundleDiff(bundleCompareFiles(empty), bundleCompareFiles(page.details), () => '.')
  assert.deepEqual(diff.files.onlyOther.map(row => row.path).toSorted(), ['empty.txt', 'image.png', 'index.js'])
  assert.deepEqual(diff.files.onlyBase, [])
  assert.deepEqual(diff.files.changed, [])
  assert.equal(reviewContext(entry, empty).basePackage, null)
})

test('review file kinds distinguish a moved comparison root from a renamed file', () => {
  const page = component()
  const sources = (paths, contents) => ({ kind: 'sourcemap', json: { version: 3, sources: paths, sourcesContent: contents } })
  page._key = null
  page.details = sources(['lib/index.js', 'lib/helper.ts'], ['new entry', 'helper'])
  answer = { reviews: [], teams: TEAMS }
  const old = { ...sources(['index.js', 'helper.js'], ['old entry', 'helper']), ...base }
  page._ensureContext(old, prepareComparison(old, page.details))
  assert.deepEqual(page._files, ['lib/helper.ts', 'lib/index.js'])
  assert.equal(page._diff.files.changed.find(row => row.path === 'lib/helper.ts').renamedFrom, 'lib/helper.js')
  assert.equal(page._diff.files.changed.find(row => row.path === 'lib/index.js').renamedFrom, undefined)
})

test('Review resumes the latest saved base while explicit links and new reviews keep their selected base', async () => {
  const page = component()
  page.details = { kind: 'sourcemap', json: { version: 3, sources: [], sourcesContent: [] } }
  latestRequests.length = 0; loadedBases.length = 0
  latestAnswer = review
  answer = { reviews: [review], teams: TEAMS }
  await page._loadBase('(empty)', true)
  assert.deepEqual(loadedBases, [['@scope/lib', '1.0.0']])
  assert.equal(page._context.baseVersion, '1.0.0')
  assert.equal(page.request.reviewSpec, '1.0.0')
  assert.equal(page.request.resume, undefined)
  assert.equal(latestRequests[0][0].integrity, entry.integrity)
  const direct = component()
  direct.details = page.details
  await direct._loadBase('(empty)')
  assert.equal(latestRequests.length, 1, 'explicit routes do not switch to another review')
  assert.equal(direct._context.basePackage, null)
  latestAnswer = null
  const fresh = component()
  fresh.details = page.details
  await fresh._loadBase('@scope/lib@1.0.0', true)
  assert.equal(fresh._context.baseVersion, '1.0.0', 'with no prior review, keep the base carried from Compare')
  latestAnswer = { ...review, basePackage: null, baseVersion: null, baseIntegrity: null }
  const empty = component()
  empty.details = page.details
  await empty._loadBase('@scope/lib@1.0.0', true)
  assert.equal(empty._context.basePackage, null, 'a saved full-package review overrides Compare’s base too')
})

test('Review resumes the latest review against its base as a patch changes it, however often drawn while that loads', async () => {
  const basePatch = 'e'.repeat(64), page = component(), saved = { ...review, basePatchHash: basePatch }
  page.details = { kind: 'sourcemap', npm: entry.npm, integrity: entry.integrity, json: { version: 3, sources: ['index.js'], sourcesContent: ['new\n'] } }
  page.request = { bundle: entry.integrity, resume: true }
  page._key = null
  latestAnswer = saved
  answer = { reviews: [saved], teams: TEAMS }
  loadedPatches.length = 0; replaced.length = 0
  Object.assign(state, { bundleDetailsTab: 'review', selectedBundle: entry.integrity })
  for (let turn = 0; turn < 30; turn++) {
    page.render()
    await Promise.resolve()
  }
  latestAnswer = null
  Object.assign(state, { bundleDetailsTab: undefined, selectedBundle: undefined, npmReview: undefined })
  assert.deepEqual(loadedPatches, [['@scope/lib', '1.0.0', { hash: basePatch }]])
  assert.equal(page._context.basePatchHash, basePatch)
  assert.equal(page._activeReview?.id, 'review', 'its draft')
  assert.equal(page.request.basePatch, basePatch)
  assert.equal(replaced.at(-1).basePatch, basePatch, 'its URL naming it')
})

test('a review against its base as a patch kept changes it, named by its hash alone (`basePatch`): its base read so, its reviews apart, its base listed twice; one not kept failing under its selectors, which pick another', async () => {
  const basePatch = 'e'.repeat(64), patch = { hash: 'a'.repeat(64), repoId: 7, commit: 'b'.repeat(40), path: 'patches/lib.patch' }
  const route = { view: 'npm', packageName: '@scope/lib', packageSpec: '2.0.0', bundleTab: 'review', reviewPackage: '@scope/lib', reviewSpec: '1.0.0', basePatch }
  assert.equal(managedRoutePath(route), `/npm/@scope/lib@2.0.0/review/@scope/lib@1.0.0?basePatch=${basePatch}`)
  assert.equal(managedRoutePath({ ...route, patch }), `/npm/@scope/lib@2.0.0/review/@scope/lib@1.0.0?patch=${patch.hash}&repo=7&commit=${patch.commit}&path=patches/lib.patch&basePatch=${basePatch}`)
  for (const one of [route, { ...route, patch }]) assert.deepEqual(parseManagedRoute(new URL(managedRoutePath(one), 'https://triage.test')), one, 'its route read back')
  const { reviewPackage: _reviewPackage, reviewSpec: _reviewSpec, ...baseless } = route
  for (const wrong of [{ ...route, basePatch: 'nope' }, { ...route, basePatch: 'btaxlooa6g3kqmodthrgs5zgme' }, baseless]) assert.equal(managedRoutePath(wrong), null, JSON.stringify(wrong))
  assert.equal(parseManagedRoute(new URL(`/npm/lib@2.0.0/review?basePatch=${basePatch}`, 'https://triage.test')), null, 'of no base')
  assert.deepEqual(dependencyReviewRoute({ ...review, basePatchHash: basePatch }).basePatch, basePatch, 'a review against one opens against it')
  assert.equal(reviewTitle({ ...review, basePatchHash: basePatch }), '@scope/lib 1.0.0 (patched) -> 2.0.0')

  const opening = () => {
    const page = component()
    page.details = { kind: 'sourcemap', npm: entry.npm, integrity: entry.integrity, json: { version: 3, sources: ['index.js'], sourcesContent: ['new\n'] } }
    page.request = { bundle: entry.integrity, reviewPackage: '@scope/lib', reviewSpec: '1.0.0', basePatch }
    page._key = null
    return page
  }
  Object.assign(state, { bundleDetailsTab: 'review', selectedBundle: entry.integrity })
  answer = { reviews: [], teams: TEAMS }
  latestAnswer = null
  loadedPatches.length = 0; requests.length = 0
  const page = opening()
  page.render()
  for (let turn = 0; turn < 6; turn++) await Promise.resolve()
  assert.deepEqual(loadedPatches, [['@scope/lib', '1.0.0', { hash: basePatch }]], 'its base as its patch changes it, by its hash alone')
  assert.deepEqual([page._context.baseVersion, page._context.baseIntegrity, page._context.basePatchHash], ['1.0.0', base.integrity, basePatch], 'against its base as npm has it, and its patch')
  assert.equal(state.npmReview.basePatch, basePatch, 'its route keeps it')
  assert.equal(requests[0][0].basePatchHash, basePatch, 'its reviews those against it')
  const picker = label => templates(renderReview(page)).find(one => one.strings[0].includes('<bundle-selector') && one.values.includes(label)).values
  assert.deepEqual(picker('Review base')[0].map(row => [row.id, row.detail ?? '', Boolean(row.detailNote)]), [['@scope/lib@1.0.0', 'patch:eeeee', true], ['@scope/lib@1.0.0 unpatched', '', false]],
    'its base listed twice: as patched, marked, then as npm has it')
  const picked = (label, value) => { navigations.length = 0; picker(label).find(one => typeof one === 'function')({ stopPropagation() {}, detail: { value } }); return navigations[0] }
  const opened = { view: 'npm', packageName: '@scope/lib', packageSpec: '2.0.0', bundleTab: 'review', reviewPackage: '@scope/lib', reviewSpec: '1.0.0' }
  assert.deepEqual([picked('Review base', '@scope/lib@1.0.0 unpatched'), picked('Review base', '@scope/lib@1.0.0'), picked('Version to review', '1.5.0')],
    [opened, { ...opened, basePatch }, { ...opened, packageSpec: '1.5.0', basePatch }], 'its base unpatched; as it is; another version against it still')
  // A review listed against its base otherwise opens against it so: as npm has it, or as another patch changes it.
  navigations.length = 0
  for (const basePatchHash of [null, 'f'.repeat(64)]) await page._openReview({ ...review, id: `listed-${basePatchHash}`, basePatchHash, publishedAt: 200 })
  assert.deepEqual(navigations, [opened, { ...opened, basePatch: 'f'.repeat(64) }], 'each against its own base')

  // Its patch not kept: the reason in place of the comparison, the selectors above it, to pick another.
  patchFailure = 'The patch isn’t kept here.'
  const failing = opening()
  failing.render()
  for (let turn = 0; turn < 6; turn++) await Promise.resolve()
  patchFailure = null
  const shown = text(renderReview(failing))
  assert.match(shown, /label=Review base[^]*label=Version to review[^]*role=alert>The patch isn’t kept here\.[^]*>Retry</u)
  failing._basePatch = null
  assert.doesNotMatch(text(renderReview(failing)), /label=Review base/u, 'any other failure the page\'s alone, as it was')
  Object.assign(state, { bundleDetailsTab: undefined, selectedBundle: undefined, npmReview: undefined })
})

test('a review left while its reviews load, for one whose base\'s patch isn\'t kept, leaves the selectors to pick another', async () => {
  const location = { bundle: entry.integrity, reviewPackage: '@scope/lib', reviewSpec: '1.0.0' }, page = component(), reading = Promise.withResolvers()
  page.details = { kind: 'sourcemap', npm: entry.npm, integrity: entry.integrity, json: { version: 3, sources: ['index.js'], sourcesContent: ['new\n'] } }
  page.request = location
  page._key = null
  answer = reading.promise
  page.render()
  for (let turn = 0; turn < 20; turn++) await Promise.resolve()
  assert.equal(page._loading, true)
  patchFailure = 'The patch isn’t kept here.'
  page.request = { ...location, basePatch: 'e'.repeat(64) }
  page.render()
  reading.reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
  for (let turn = 0; turn < 20; turn++) await Promise.resolve()
  patchFailure = null
  assert.equal(page._baseError, 'The patch isn’t kept here.')
  assert.match(text(renderReview(page)), /label=Review base [^>]*\?disabled=false/u)
  navigations.length = 0
  await page._navigate('(empty)')
  assert.equal(navigations.length, 1)
})

test('a version as a pnpm patch changes it is reviewed as patched: its files the patched ones, its context the patch\'s hash, each change asked with where the patch is, its route keeping the patch but for another version', async () => {
  const patch = { hash: 'a'.repeat(64), repoId: 7, commit: 'b'.repeat(40), path: 'patches/lib.patch' }
  const page = component()
  page.details = { kind: 'sourcemap', npm: entry.npm, json: { version: 3, sources: ['index.js'], sourcesContent: ['unpatched\n'] } }
  page.request = { bundle: entry.integrity, reviewPackage: '@scope/lib', reviewSpec: '1.0.0', patch: { ...patch }, resume: true }
  page._key = null
  Object.assign(state, { bundleDetailsTab: 'review', selectedBundle: entry.integrity })
  answer = { reviews: [], teams: TEAMS }
  latestAnswer = null
  loadedPatches.length = 0; latestRequests.length = 0; requests.length = 0
  assert.match(text(page.render()), /Loading comparison/u)
  for (let at = 0; at < 5; at++) await Promise.resolve()
  assert.deepEqual(loadedPatches, [['@scope/lib', '2.0.0', patch]], 'its files as the patch changes them, read once')
  assert.equal(latestRequests[0][0].patchHash, patch.hash, 'its latest review that of its patch')
  assert.deepEqual(comparisonsAsked.at(-1)[1].npmPatch.patch, patch, 'compared as patched')
  assert.equal(page._context.patchHash, patch.hash)
  assert.deepEqual(page._files, ['index.js', 'patched.js'], 'those the patch adds among its files')
  assert.deepEqual(state.npmReview.patch, patch, 'its route keeps the patch')
  assert.equal(requests[0][0].patchHash, patch.hash, 'its reviews those of the patch')
  assert.deepEqual(page._location('@scope/lib@1.0.0'), { reviewPackage: '@scope/lib', reviewSpec: '1.0.0', patch })
  assert.deepEqual(page._location('@scope/lib@1.0.0', false), { reviewPackage: '@scope/lib', reviewSpec: '1.0.0' }, 'another version\'s, none')
  const shown = text(page.render())
  assert.match(shown, /class="npm-review-patched" data-tooltip=As pnpm’s patch patches\/lib\.patch changes it, read at bbbbbbb>patch:a{64}</u, 'its tag its patch\'s whole hash')
  assert.match(shown, /otherName=@scope\/lib@2\.0\.0 \(patched\)/u)
  // Its version listed twice in the version selector: tagged by its patch's hash's start alone, marked, then as npm has it; the others once, as they open
  // unpatched; unpatched, once.
  const picker = () => templates(renderReview(page)).find(one => one.strings[0].includes('<bundle-selector') && one.values.includes('Version to review')).values
  const versionsShown = () => picker()[0].map(row => [row.id, row.detail ?? '', row.detailNote ?? null])
  const [tag, noted] = ['patch:aaaaa', 'As pnpm’s patch patches/lib.patch changes it']
  page.source = { options: [], choices: [{ id: '2.0.0', name: '@scope/lib@2.0.0', format: 'npm', detail: 'latest' }, { id: '1.0.0', name: '@scope/lib@1.0.0', format: 'npm', detail: '' }] }
  assert.deepEqual(versionsShown(), [['2.0.0', tag, noted], ['2.0.0 unpatched', 'latest', null], ['1.0.0', '', null]], 'its dist-tags on the unpatched one alone')
  // Each picked opens its review against the same base: the unpatched one's without the patch.
  const picked = value => { navigations.length = 0; picker().find(one => typeof one === 'function')({ stopPropagation() {}, detail: { value } }); return navigations[0] }
  const opened = { view: 'npm', packageName: '@scope/lib', packageSpec: '2.0.0', bundleTab: 'review', reviewPackage: '@scope/lib', reviewSpec: '1.0.0' }
  assert.deepEqual([picked('2.0.0 unpatched'), picked('2.0.0'), picked('1.0.0')], [opened, { ...opened, patch }, { ...opened, packageSpec: '1.0.0' }])
  const { _patch: patched } = page
  page._patch = null
  assert.deepEqual(versionsShown(), [['2.0.0', 'latest', null], ['1.0.0', '', null]])
  Object.assign(page, { _patch: patched, source: undefined })
  assert.deepEqual(versionsShown(), [['2.0.0', tag, noted], ['2.0.0 unpatched', '', null]], 'a version not listed, as it is added')
  answer = { review: { ...review, ...page._context, id: 'patched', revision: 1, entries: [{ ...file, id: 'p', file: 'patched.js', status: 'accept', comment: '' }] }, reviews: [], teams: TEAMS }
  requests.length = 0
  await page._setFileStatus('patched.js', 'accept')
  assert.deepEqual(requests[0][0], { ...page._context, patchRepoId: 7, patchCommit: patch.commit, patchPath: patch.path }, 'each change asked with where its patch is')
  assert.equal(reviewTitle(page._context), '@scope/lib 1.0.0 -> 2.0.0 (patched)')
  // Its path left out, looked for at its commit, or its hash alone, as kept: each change asked so, its tag telling where the server read it.
  const { _patch: whole, _patched: served } = page
  const tooltip = () => /class="npm-review-patched" data-tooltip=([^>]*)>/u.exec(text(renderReview(page)))[1]
  for (const [less, asked, told] of [[{ hash: patch.hash, repoId: 7, commit: patch.commit }, { patchRepoId: 7, patchCommit: patch.commit }, 'As pnpm’s patch changes it, read at bbbbbbb'],
    [{ hash: patch.hash }, {}, 'As pnpm’s patch changes it']]) {
    Object.assign(page, { _patch: less, _patched: { ...served, npmPatch: { ...served.npmPatch, patch: less } } })
    assert.deepEqual([page._asked(), tooltip()], [{ ...page._context, ...asked }, told], JSON.stringify(less))
    page._patched = served
    assert.equal(tooltip(), 'As pnpm’s patch patches/lib.patch changes it, read at bbbbbbb', 'as read')
  }
  Object.assign(page, { _patch: whole })
  const route = { view: 'npm', packageName: '@scope/lib', packageSpec: '2.0.0', bundleTab: 'review', reviewPackage: '@scope/lib', reviewSpec: '1.0.0', patch }
  assert.equal(managedRoutePath(route), `/npm/@scope/lib@2.0.0/review/@scope/lib@1.0.0?patch=${patch.hash}&repo=7&commit=${patch.commit}&path=patches/lib.patch`)
  assert.deepEqual(parseManagedRoute(new URL(managedRoutePath(route), 'https://triage.test')), route, 'its route read back')
  // Any path the server reads a patch at (server-managed/npm-patch.ts), as long or as spaced as it may be.
  for (const path of [`patches/${'x'.repeat(900)}.patch`, 'patches/ odd name .patch']) {
    const odd = { ...route, patch: { ...patch, path } }
    assert.deepEqual(parseManagedRoute(new URL(managedRoutePath(odd), 'https://triage.test')), odd, path)
  }
  for (const wrong of [{ ...patch, hash: 'nope' }, { ...patch, repoId: 0 }, { ...patch, commit: 'b' }, { ...patch, path: '../x.patch' }, { ...patch, path: '' },
    { ...patch, path: `${'x'.repeat(1025)}` }, { ...patch, path: 'a\\b.patch' }]) {
    assert.equal(managedRoutePath({ ...route, patch: wrong }), null, JSON.stringify(wrong))
  }
  assert.equal(parseManagedRoute(new URL(`/npm/lib@2.0.0/review?patch=${patch.hash}&repo=7`, 'https://triage.test')), null, 'one naming not where its patch is')
  for (const [less, query] of [[{ hash: patch.hash, repoId: 7, commit: patch.commit }, `patch=${patch.hash}&repo=7&commit=${patch.commit}`], [{ hash: patch.hash }, `patch=${patch.hash}`]]) {
    const short = { ...route, patch: less }
    assert.equal(managedRoutePath(short), `/npm/@scope/lib@2.0.0/review/@scope/lib@1.0.0?${query}`, 'its path left out, or all but its hash')
    assert.deepEqual(parseManagedRoute(new URL(managedRoutePath(short), 'https://triage.test')), short, query)
  }
  for (const wrong of [`commit=${patch.commit}`, 'path=patches/lib.patch', 'repo=7&path=patches/lib.patch']) {
    assert.equal(parseManagedRoute(new URL(`/npm/lib@2.0.0/review?patch=${patch.hash}&${wrong}`, 'https://triage.test')), null, wrong)
  }
  assert.deepEqual(dependencyReviewRoute({ ...review, patchHash: patch.hash, patchSource: { repoId: 7, commit: patch.commit, path: patch.path } }).patch, patch,
    'a patched review opens its patch where it was read')
  // Its repository by its name, in its id's place; a patch pnpm 9 named by an md5, read no more, none.
  const named = { ...route, patch: { ...patch, repoId: 'Org/some.repo-1' } }
  assert.equal(managedRoutePath(named), `/npm/@scope/lib@2.0.0/review/@scope/lib@1.0.0?patch=${patch.hash}&repo=Org/some.repo-1&commit=${patch.commit}&path=patches/lib.patch`)
  assert.deepEqual(parseManagedRoute(new URL(managedRoutePath(named), 'https://triage.test')), named)
  for (const wrong of [{ ...patch, repoId: 'repo' }, { ...patch, repoId: 'org/repo/more' }, { ...patch, hash: 'btaxlooa6g3kqmodthrgs5zgme' }]) {
    assert.equal(managedRoutePath({ ...route, patch: wrong }), null, JSON.stringify(wrong))
  }
  assert.equal(dependencyReviewRoute({ ...review, patchHash: 'btaxlooa6g3kqmodthrgs5zgme', patchSource: { repoId: 7, commit: patch.commit, path: patch.path } }).patch, undefined)
  Object.assign(state, { bundleDetailsTab: undefined, selectedBundle: undefined, npmReview: undefined })
})

test('a late latest-review lookup cannot override a new selection, and a failed lookup is retryable', async () => {
  const page = component()
  page.details = { kind: 'sourcemap', json: { version: 3, sources: [], sourcesContent: [] } }
  let resolve
  latestAnswer = new Promise(done => { resolve = done })
  const loading = page._loadBase('@scope/lib@1.0.0', true)
  await page._loadBase('(empty)')
  resolve(review)
  await loading
  assert.equal(page._context.basePackage, null)
  page._baseKey = null
  latestAnswer = new Error('Could not load your latest review')
  await page._loadBase('(empty)', true)
  assert.match(page._baseError, /Could not load/u)
  assert.equal(page._base, null)
  latestAnswer = null
  page._baseKey = null
  await page._loadBase('(empty)', true)
  assert.equal(page._baseError, null)
  assert.equal(page._context.basePackage, null)
})

test('editing captures the loaded revision, and continuing uses a separate review', async () => {
  const page = component()
  page._resetEditor('index.js')
  page._reviews = [{ ...review, revision: 2 }]
  page._editFile(page._file, { comment: 'An edit against revision one' })
  answer = { review: { ...review, revision: 3 } }
  requests.length = 0
  await page._saveFile(page._file)
  assert.equal(requests[0][1].revision, 1, 'a later refresh cannot silently overwrite a concurrent edit')
  const published = { ...review, publishedAt: 200, revision: 4 }
  page._reviews = [published]
  const continued = { ...review, id: 'new-review', entries: [{ ...file, id: 'new-file' }] }
  requests.length = 0
  await page._change({ action: 'continue', reviewId: 'review', revision: 4 })
  assert.equal(page._canEdit, true)
  assert.equal(requests.length, 0, 'continuing an unchanged review does not save a draft')
  assert.equal(page._reviews.length, 1)
  page._resetEditor('index.js')
  await page._saveFile(page._file)
  assert.equal(requests.length, 0, 'leaving an unchanged note does not save a draft')
  const creating = Promise.withResolvers()
  answer = creating.promise
  page._editFile(page._file, { comment: 'A new note' })
  const saving = page._saveFile(page._file)
  assert.equal(requests[0][1].action, 'continue')
  answer = { review: { ...continued, revision: 2, entries: [{ ...continued.entries[0], comment: 'A new note' }] } }
  creating.resolve({ review: continued })
  await saving
  assert.equal(page._activeReview.id, 'new-review')
  assert.deepEqual(requests[1][1], { action: 'save', reviewId: 'new-review', revision: 1, entryId: 'new-file', file: 'index.js', comment: 'A new note', status: 'request-changes' })
  assert.equal(page._reviews.find(row => row.id === 'review').publishedAt, 200)
})

test('a continuation with only a changed final comment is created at publication, while unchanged copies stay local', async () => {
  const page = component(), source = { ...review, publishedAt: 200, status: 'reject', comment: 'Original summary' }
  page._reviews = [source]; page._files = ['index.js']; page._path = 'index.js'
  await page._change({ action: 'continue', reviewId: source.id, revision: source.revision })
  page._selectedTeams = new Set(['one'])
  await page._beginPublish()
  assert.equal(page._finalStatus, 'reject', 'continuation retains the existing final verdict')
  requests.length = 0
  await page._publish()
  assert.equal(requests.length, 0, 'the identical published review is not duplicated')
  assert.equal(page._unchangedContinuation, true)
  page._finalComment = 'Updated summary'
  const continued = { ...review, id: 'continued', comment: source.comment }, creating = Promise.withResolvers()
  answer = creating.promise
  const publishing = page._publish()
  assert.equal(requests[0][1].action, 'continue')
  answer = { review: { ...continued, publishedAt: 300, status: 'reject', comment: 'Updated summary' } }
  creating.resolve({ review: continued })
  await publishing
  assert.deepEqual(requests[1][1], { action: 'publish', reviewId: 'continued', revision: 1, teamIds: ['one'], finalStatus: 'reject', finalComment: 'Updated summary' })
})

test('a continuation saved but not published stays in the panel as typed, and is published again from there', async () => {
  const page = component(), source = { ...review, publishedAt: 200, status: 'reject', comment: 'Original summary' }
  page._reviews = [source]; page._files = ['index.js']; page._path = 'index.js'
  await page._change({ action: 'continue', reviewId: source.id, revision: source.revision })
  page._selectedTeams = new Set(['one'])
  await page._beginPublish()
  page._finalComment = 'A new note'
  const continued = { ...review, id: 'continued', comment: source.comment }, creating = Promise.withResolvers()
  answer = creating.promise
  const publishing = page._publish()
  answer = new Error('Connection lost')
  creating.resolve({ review: continued })
  await publishing
  assert.deepEqual([page._panel, page._error, page._finalComment, page._canPublish], ['publish', 'Connection lost', 'A new note', true])
  requests.length = 0
  answer = { review: { ...continued, publishedAt: 300, status: 'reject', comment: 'A new note' } }
  await page._publish()
  assert.deepEqual(requests.map(request => request[1]), [{ action: 'publish', reviewId: 'continued', revision: 1, teamIds: ['one'], finalStatus: 'reject', finalComment: 'A new note' }],
    'the draft saved, no other made')
  assert.equal(page._panel, null)
})

test('edits queued while creating a continuation use the new review and file IDs', async () => {
  const page = component(), published = { ...review, publishedAt: 200, revision: 4,
    entries: [file, { ...file, id: 'old-other', file: 'other.js', status: 'accept' }] }
  page._reviews = [published]; page._files = ['index.js', 'other.js']; page._path = 'index.js'
  await page._change({ action: 'continue', reviewId: published.id, revision: published.revision })
  const continued = { ...review, id: 'new-review', entries: [
    { ...file, id: 'new-index' }, { ...file, id: 'new-other', file: 'other.js', status: 'accept' },
  ] }, creating = Promise.withResolvers(), firstSave = Promise.withResolvers()
  requests.length = 0; answer = creating.promise
  const first = page._setFileStatus('index.js', 'accept')
  const second = page._setFileStatus('other.js', 'reject')
  answer = firstSave.promise
  creating.resolve({ review: continued })
  await creating.promise
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(requests[1][1].entryId, 'new-index')
  const saved = { ...continued, revision: 2, entries: [{ ...continued.entries[0], status: 'accept' }, continued.entries[1]] }
  answer = { review: { ...saved, revision: 3, entries: [saved.entries[0], { ...saved.entries[1], status: 'reject' }] } }
  firstSave.resolve({ review: saved })
  await Promise.all([first, second])
  assert.deepEqual(requests[2][1], { action: 'save', reviewId: 'new-review', revision: 2, entryId: 'new-other', file: 'other.js', comment: 'A note', status: 'reject' })
  assert.equal(page._unsaved, false)
  assert.deepEqual(page._reviews.find(row => row.id === published.id).entries, published.entries)
})

test('canceling a continuation save ignores a late creation response', async () => {
  const page = component(), pending = Promise.withResolvers(), published = { ...review, publishedAt: 200 }
  page._reviews = [published]; page._path = 'index.js'
  await page._change({ action: 'continue', reviewId: published.id, revision: published.revision })
  requests.length = 0; answer = pending.promise
  const saving = page._setFileStatus('index.js', 'accept')
  page._cancelSaves()
  pending.resolve({ review: { ...review, id: 'ignored' } })
  await saving
  await pending.promise
  await Promise.resolve()
  assert.equal(requests.length, 1)
  assert.deepEqual(page._reviews, [published])
})

test('loading reviews uses a dismissible toast and no layout-shifting status line', async () => {
  const page = new DependencyReviewList(), pending = Promise.withResolvers()
  answer = pending.promise
  const loading = page._load()
  const toast = loadingToasts.at(-1)
  assert.equal(toast.message, 'Loading reviews…')
  assert.deepEqual(toast.options, { duration: 0 })
  assert.equal(toast.dismissed, false)
  pending.resolve({ reviews: [], next: null })
  await loading
  assert.equal(toast.dismissed, true)
  page._key = JSON.stringify([undefined, undefined])
  assert.doesNotMatch(text(page.render()), /Loading reviews/u)
  const abandoned = Promise.withResolvers()
  answer = abandoned.promise
  const anotherLoad = page._load()
  const nextToast = loadingToasts.at(-1)
  page.disconnectedCallback()
  assert.equal(nextToast.dismissed, true)
  abandoned.resolve({ reviews: [], next: null })
  await anotherLoad
})

test('file navigation preserves unsaved edits and advances their revisions as files are saved', async () => {
  const page = component()
  page._files = ['index.js', 'other.js']
  page._resetEditor('index.js')
  page._editFile(page._file, { comment: 'Keep this unsaved edit' })
  page._selectFile('other.js')
  assert.equal(page._editorState(page._file).dirty, false)
  assert.equal(page._unsaved, true)
  page._editFile(page._file, { status: 'accept' })
  page._selectFile('index.js')
  assert.equal(page._editorState(page._file).comment, 'Keep this unsaved edit')
  answer = { review: { ...review, revision: 2, entries: [{ ...file, comment: page._editorState(page._file).comment }] } }
  await page._saveFile(page._file)
  page._selectFile('other.js')
  assert.equal(page._editorState(page._file).status, 'accept')
  assert.equal(page._editorState(page._file).revision, 2, 'our save advances the revision of our other pending changes')
  page._editFile(page._file, { status: '' })
  assert.equal(page._unsaved, false, 'reverting a restored edit does not leave a stale unsaved marker')
})

test('a failed save preserves the editor and does not move to the next file', async () => {
  const page = component()
  page._files = ['index.js', 'other.js']; page._path = 'index.js'
  page._resetEditor('index.js'); page._editFile(page._file, { comment: 'Do not lose this' })
  answer = new Error('Review changed in another tab')
  await page._saveFile(page._file)
  assert.equal(page._path, 'index.js')
  assert.equal(page._editorState(page._file).comment, 'Do not lose this')
  assert.equal(page._editorState(page._file).dirty, true)
  assert.equal(page._error, 'Review changed in another tab')
})

test('viewing a frozen set never loads or overwrites private unsaved buffers', () => {
  const page = component(), published = { ...review, id: 'published', publishedAt: 200, status: 'request-changes' }
  page._reviews = [review, published]; page._files = ['index.js', 'other.js']; page._path = 'index.js'
  page._resetEditor('index.js'); page._editFile(page._file, { comment: 'Private pending note' })
  page._showPublished(published)
  page._selectFile('other.js'); page._selectFile('index.js')
  assert.equal(page._canEdit, false)
  assert.equal(page._editorState(page._file).comment, 'A note', 'the frozen file shows its saved content')
  assert.equal(page._unsaved, true, 'changing comparison cannot discard a private edit while its frozen file is shown')
  assert.doesNotMatch(text(renderReviewEditor(page)), /<textarea/u)
  assert.match(text(renderReviewEntry(page, published)), /aria-current=true/u)
  assert.match(text(renderReviewEntry(page, review)), /aria-current=false/u)
  assert.doesNotMatch(text(renderReviewEntry(page, review)), />Revoke<|>Revise<|Publish to more teams/u, 'drafts only expose Open and Discard')
  page._resume()
  assert.equal(page._editorState(page._file).comment, 'Private pending note')
  assert.equal(page._canEdit, true)
  assert.match(text(renderReviewEntry(page, review)), /aria-current=true/u)
  assert.match(text(renderReviewEntry(page, published)), /aria-current=false/u)
})

test('opening a specific published list row selects that snapshot even with an active review', async () => {
  const page = component(), published = { ...review, id: 'published', publishedAt: 200 }
  selectReviewOnOpen(published)
  answer = { reviews: [review, published], teams: TEAMS }
  await page._refresh()
  assert.equal(page._shownReview.id, 'published')
  assert.equal(page._canEdit, false)
})

test('version-wide reviews keep bases separate when opening, continuing and sharing', async () => {
  const page = component(), published = { ...review, id: 'earlier-base', baseVersion: '0.8.0', baseIntegrity: 'sha512-earlier', publishedAt: 200 }
  const otherPrivate = { ...review, id: 'other-private', baseVersion: '0.9.0', baseIntegrity: 'sha512-other' }
  page._reviews = [published, otherPrivate, review]
  assert.equal(page._activeReview, review)
  assert.deepEqual(page._ownPublished, [], 'a review for another base does not freeze the current one')
  navigations.length = 0
  await page._openReview(published, true)
  assert.equal(navigations[0].reviewSpec, '0.8.0')
  page._context = { ...context, baseVersion: published.baseVersion, baseIntegrity: published.baseIntegrity }
  answer = { reviews: page._reviews, teams: TEAMS }
  await page._refresh()
  assert.equal(requests.at(-1)[0].allBases, true)
  assert.equal(page._continuation.source, published)
  assert.equal(page._activeReview.publishedAt, null, 'continue starts privately in the selected base')
  const continuation = page._continuation
  requests.length = 0
  const anotherPublished = { ...review, id: 'original-base', publishedAt: 300 }
  page._reviews.push(anotherPublished)
  answer = { review: { ...anotherPublished, revision: 2, teams: [{ id: 'one', name: 'One' }] } }
  await page._change({ action: 'publish', reviewId: anotherPublished.id, revision: 1, teamIds: ['one'] })
  assert.equal(requests.length, 1, 'sharing an older review does not persist the active continuation')
  assert.deepEqual(requests[0][0], context, 'actions use the subject review’s base')
  assert.equal(page._continuation, continuation)
  assert.equal(page._shownReview, continuation.review)
})

test('dense file tree counts verdicts rather than notes and bounds the initial DOM for large packages', () => {
  const entries = [file, { ...file, id: 'note', file: 'other.js', status: null }]
  const states = reviewFileStates(entries)
  assert.equal(states.get('index.js').status, 'request-changes')
  assert.equal(states.has('other.js'), false)
  const files = Array.from({ length: 10000 }, (_, i) => ({ path: `src/file-${String(i).padStart(5, '0')}.js`, kind: 'added' }))
  const page = component()
  page._files = [...files.map(row => row.path), 'index.js', 'other.js']; page._reviews = [{ ...review, entries }]
  const extensions = reviewExtensions(page)
  assert.match(text(extensions.filters), /All 10002/u)
  assert.match(text(extensions.filters), /Unchecked 10001/u)
  const treeView = new BundleCompareCode()
  treeView.base = EMPTY_REVIEW_BASE
  treeView.other = { kind: 'sourcemap', json: { sources: files.map(row => row.path), sourcesContent: files.map(() => '') } }
  treeView.files = { onlyBase: [], onlyOther: files, changed: [] }; treeView.extensions = extensions
  treeView.path = files[0].path
  treeView.willUpdate(new Map([['files']]))
  const rail = () => text(treeView._renderRail(treeView._railState(), treeView.path))
  assert.equal((rail().match(/class=bundle-code-tree-link/gu) ?? []).length, 299)
  treeView._query = 'file-09999'
  assert.match(rail(), /file-09999.js/u)
  assert.doesNotMatch(rail(), /file-00000.js/u)
  treeView._query = ''; treeView.path = files.at(-1).path
  assert.match(rail(), /file-09999.js/u, 'a selected file stays available past the tree page limit')

})


test('verdict selection autosaves in place and keeps other files pending edits', async () => {
  const page = component()
  page._mode = 'diff'; page._files = ['index.js', 'other.js']; page._path = 'index.js'
  page._resetEditor('index.js'); page._editFile(page._file, { comment: 'Pending note on the first file' })
  answer = { review: { ...review, revision: 2, entries: [...review.entries, { ...file, id: 'other', file: 'other.js', status: 'accept', comment: '' }] } }
  requests.length = 0
  await page._setFileStatus('other.js', 'accept')
  assert.equal(requests[0][1].file, 'other.js')
  assert.equal(requests[0][1].status, 'accept')
  assert.equal(page._mode, 'diff')
  assert.equal(page._path, 'index.js', 'saving does not navigate or scroll the whole diff')
  assert.equal(page._editorState('index.js').comment, 'Pending note on the first file')
  assert.equal(page._editorState('index.js').dirty, true)
  assert.equal(page._editorState('other.js').dirty, false)
  answer = new Error('Review changed in another tab')
  await page._setFileStatus('other.js', 'reject')
  assert.equal(page._editorState('other.js').status, 'reject')
  assert.equal(page._editorState('other.js').dirty, true, 'failed autosaves remain available to retry')
})

test('autosaves allow editing and file navigation, preserving newer notes after the response', async () => {
  const page = component(), pending = Promise.withResolvers()
  page._files = ['index.js', 'other.js']; page._path = 'index.js'; page._resetEditor('index.js')
  answer = pending.promise
  const saving = page._setFileStatus('index.js', 'accept-with-nits')
  assert.equal(page._blocked, false)
  page._editFile('index.js', { comment: 'Typed during the save' })
  page._selectFile('other.js')
  assert.equal(page._path, 'other.js')
  pending.resolve({ review: { ...review, revision: 2, entries: [{ ...file, status: 'accept-with-nits' }] } })
  await saving
  assert.equal(page._path, 'other.js')
  page._selectFile('index.js')
  assert.equal(page._editorState(page._file).status, 'accept-with-nits')
  assert.equal(page._editorState(page._file).comment, 'Typed during the save')
  assert.equal(page._editorState(page._file).revision, 2)
  assert.equal(page._editorState(page._file).dirty, true)
})

test('rapid verdict changes save serially with updated revisions, including reverting to Not checked', async () => {
  const first = Promise.withResolvers(), page = component(), second = Promise.withResolvers(), third = Promise.withResolvers()
  page._reviews = []; page._resetEditor('other.js'); requests.length = 0
  answer = first.promise
  const accepting = page._setFileStatus('other.js', 'accept')
  const clearing = page._setFileStatus('other.js', '')
  assert.equal(requests.length, 1)
  assert.equal(page._unsaved, true)
  const created = { ...review, entries: [{ ...file, id: 'other', file: 'other.js', status: 'accept', comment: '' }] }
  answer = second.promise
  first.resolve({ review: created })
  await accepting
  assert.equal(page._editorState(page._file).status, '', 'the earlier save does not revert the latest selection')
  assert.equal(requests.length, 2)
  assert.deepEqual(requests[1][1], { action: 'save', reviewId: 'review', revision: 1, entryId: 'other', file: 'other.js', comment: '', status: null })
  const restoring = page._setFileStatus('other.js', 'accept')
  answer = third.promise
  second.resolve({ review: { ...created, revision: 2, entries: [] } })
  await clearing
  assert.equal(requests[2][1].entryId, null, 'restoring a deleted file review inserts a new row')
  assert.equal(requests[2][1].revision, 2)
  third.resolve({ review: { ...created, revision: 3, entries: [{ ...created.entries[0], id: 'replacement' }] } })
  await restoring
  assert.equal(page._unsaved, false)
  assert.equal(page._editorState(page._file).status, 'accept')
})

test('cycling back to a queued verdict retains the latest selection through every save', async () => {
  const first = Promise.withResolvers(), page = component(), second = Promise.withResolvers(), third = Promise.withResolvers()
  page._resetEditor('index.js'); requests.length = 0
  answer = first.promise
  const accepting = page._setFileStatus('index.js', 'accept')
  const rejecting = page._setFileStatus('index.js', 'reject')
  const restoring = page._setFileStatus('index.js', 'accept')
  const accepted = { ...review, revision: 2, entries: [{ ...file, status: 'accept' }] }
  answer = second.promise
  first.resolve({ review: accepted }); await accepting
  assert.equal(page._editorState('index.js').status, 'accept')
  assert.equal(page._unsaved, true)
  answer = third.promise
  second.resolve({ review: { ...accepted, revision: 3, entries: [{ ...file, status: 'reject' }] } }); await rejecting
  assert.equal(page._editorState('index.js').status, 'accept', 'an intermediate response cannot overwrite the last choice')
  assert.equal(page._editorState('index.js').dirty, true)
  assert.equal(requests[2][1].revision, 3)
  third.resolve({ review: { ...accepted, revision: 4 } }); await restoring
  assert.equal(page._editorState('index.js').status, 'accept')
  assert.equal(page._unsaved, false)
})

test('only saves pending for three seconds block editing, and completion clears the block', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const page = component(), pending = Promise.withResolvers()
  page.details = { ...entry, kind: 'sourcemap', json: { sources: ['index.js'], sourcesContent: ['new\n'] } }
  page._base = EMPTY_REVIEW_BASE; page._target = '@scope/lib@1.0.0'; page._files = ['index.js']
  page._diff = computeBundleDiff(bundleCompareFiles(page._base), bundleCompareFiles(page.details), () => '.')
  const assertSaveUI = blocked => {
    const rendered = text(renderReview(page))
    assert.equal(rendered.includes('Unsaved changes'), blocked)
    assert.equal(rendered.includes('Saving changes…'), blocked)
    assert.match(rendered, new RegExp(`label=Review base[^>]+\\?disabled=${blocked}`, 'u'))
    assert.match(rendered, new RegExp(`label=Version to review[^>]+\\?disabled=${blocked}`, 'u'))
    assert.match(rendered, new RegExp(`aria-label=Clear review base \\?disabled=${blocked}`, 'u'))
    assert.match(rendered, new RegExp(`\\?disabled=${blocked}[^>]*>Finalize review`, 'u'))
  }
  page._resetEditor('index.js'); answer = pending.promise
  page._editFile('index.js', { comment: 'Save this note too' })
  assertSaveUI(false)
  const saving = page._setFileStatus('index.js', 'accept')
  assert.equal(page._unsaved, true, 'data protection still tracks edits during the grace period')
  assertSaveUI(false)
  t.mock.timers.tick(2999)
  assert.equal(page._blocked, false)
  assertSaveUI(false)
  t.mock.timers.tick(1)
  assert.equal(page._blocked, true)
  assertSaveUI(true)
  await page._setFileStatus('index.js', 'reject')
  assert.equal(page._editorState(page._file).status, 'accept', 'edits stop once the slow-save block appears')
  pending.resolve({ review: { ...review, revision: 2, entries: [{ ...file, status: 'accept', comment: 'Save this note too' }] } })
  await saving
  assert.equal(page._blocked, false)
  assertSaveUI(false)
  t.mock.timers.tick(3000)
  assert.equal(page._blocked, false)
})

test('version changes during the grace period save newer notes and navigate only to the latest choice', async () => {
  const first = Promise.withResolvers(), page = component(), second = Promise.withResolvers()
  page._resetEditor('index.js'); answer = first.promise; navigations.length = 0; requests.length = 0
  const saving = page._setFileStatus('index.js', 'accept-with-nits')
  const clearing = page._navigate('(empty)')
  page._editFile('index.js', { comment: 'Typed after choosing another base' })
  const selecting = page._navigate('@scope/lib@0.5.0')
  assert.deepEqual(navigations, [], 'navigation waits without disabling the editor')
  assert.equal(page._blocked, false)
  answer = second.promise
  first.resolve({ review: { ...review, revision: 2, entries: [{ ...file, status: 'accept-with-nits' }] } })
  await saving
  await Promise.resolve()
  assert.equal(requests.length, 2)
  assert.equal(requests[1][1].comment, 'Typed after choosing another base')
  assert.equal(requests[1][1].revision, 2)
  assert.deepEqual(navigations, [])
  second.resolve({ review: { ...review, revision: 3, entries: [{ ...file, status: 'accept-with-nits', comment: 'Typed after choosing another base' }] } })
  await Promise.all([clearing, selecting])
  assert.deepEqual(navigations, [{ view: 'npm', packageName: '@scope/lib', packageSpec: '2.0.0', bundleTab: 'review', reviewPackage: '@scope/lib', reviewSpec: '0.5.0' }])
  assert.equal(page._unsaved, false)
})

test('navigation preserves edits when an autosave fails or the review context changes', async () => {
  for (const outcome of ['failure', 'context-change']) {
    const page = component(), pending = Promise.withResolvers()
    page._resetEditor('index.js'); page._editFile(page._file, { comment: 'Keep this note' }); answer = pending.promise; navigations.length = 0
    const navigating = page._navigateTo({ view: 'reviews' })
    if (outcome === 'failure') pending.reject(new Error('Connection lost'))
    else { page._key = 'another review'; page._cancelSaves(); pending.resolve({ review }) }
    await navigating
    assert.deepEqual(navigations, [])
    assert.equal(page._editorState(page._file).comment, 'Keep this note')
    if (outcome === 'failure') assert.equal(page._error, 'Connection lost')
  }
})

test('fast saves cancel their timer without blocking a newer save', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const first = Promise.withResolvers(), page = component(), second = Promise.withResolvers()
  page._resetEditor('index.js'); answer = first.promise
  const accepting = page._setFileStatus('index.js', 'accept')
  t.mock.timers.tick(2000)
  const rejecting = page._setFileStatus('index.js', 'reject')
  answer = second.promise
  first.resolve({ review: { ...review, revision: 2, entries: [{ ...file, status: 'accept' }] } })
  await accepting
  t.mock.timers.tick(1000)
  assert.equal(page._blocked, false, 'the completed request cannot block its successor')
  second.resolve({ review: { ...review, revision: 3, entries: [{ ...file, status: 'reject' }] } })
  await rejecting
  t.mock.timers.tick(3000)
  assert.equal(page._blocked, false)
})

test('a failed save cancels queued requests and retains the latest edits for retry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const page = component(), pending = Promise.withResolvers()
  page._files = ['index.js', 'other.js']; page._resetEditor('index.js'); requests.length = 0
  answer = pending.promise
  const first = page._setFileStatus('index.js', 'accept')
  const second = page._setFileStatus('other.js', 'reject')
  page._editFile('other.js', { comment: 'Keep this note' })
  t.mock.timers.tick(3000)
  pending.reject(new Error('Connection lost'))
  await Promise.all([first, second])
  assert.equal(requests.length, 1, 'queued requests stop on error')
  assert.equal(page._blocked, false)
  assert.equal(page._error, 'Connection lost')
  assert.equal(page._editorState('index.js').status, 'accept')
  assert.equal(page._editorState('other.js').status, 'reject')
  assert.equal(page._editorState(page._file).comment, 'Keep this note')
  assert.equal(page._unsaved, true)
  t.mock.timers.tick(3000)
  assert.equal(page._blocked, false)
})

test('canceling pending saves clears timers and ignores obsolete responses', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const page = component(), pending = Promise.withResolvers()
  page._resetEditor('index.js'); answer = pending.promise
  const saving = page._setFileStatus('index.js', 'accept')
  page._cancelSaves()
  assert.equal(await saving, null)
  t.mock.timers.tick(3000)
  pending.resolve({ review: { ...review, revision: 2, entries: [{ ...file, status: 'accept' }] } })
  await Promise.resolve()
  assert.equal(page._blocked, false)
  assert.equal(page._activeReview.revision, 1)
})

test('a response never changes the displayed frozen review or discards pending private edits', async () => {
  const page = component(), pending = Promise.withResolvers(), published = { ...review, id: 'published', publishedAt: 200 }
  page._reviews = [review, published]; page._path = 'index.js'; page._resetEditor('index.js')
  answer = pending.promise
  const saving = page._setFileStatus('index.js', 'accept-with-nits')
  page._editFile('index.js', { comment: 'Still private' })
  page._showPublished(published)
  pending.resolve({ review: { ...review, revision: 2, entries: [{ ...file, status: 'accept-with-nits' }] } })
  await saving
  assert.equal(page._shownReview.id, 'published')
  assert.equal(page._shownReview.entries[0].status, 'request-changes')
  page._resume()
  assert.equal(page._editorState(page._file).comment, 'Still private')
  assert.equal(page._editorState(page._file).revision, 2)
})

test('finalization requires at least one checked changed file, not just a note', () => {
  const page = component()
  page._files = ['index.js']
  for (const entries of [[], [{ ...file, status: null }], [{ ...file, file: 'unrelated.js' }]]) {
    page._reviews = [{ ...review, entries }]
    page._beginPublish()
    assert.equal(page._panel, null)
  }
  page._reviews = [review]
  page._beginPublish()
  assert.equal(page._panel, 'publish')
})

test('partial publication requires a package.json verdict and offers the file from confirmation', async () => {
  const page = component()
  page._files = ['index.js', 'package.json', 'other.js']
  page._selectedTeams = new Set(['one'])
  requests.length = 0
  await page._beginPublish()
  assert.equal(page._panel, 'publish')
  assert.equal(page._needsPackageJson, true)
  assert.match(text(renderReviewConfirmation(page, page._activeReview)), />package.json<\/button> before publishing a partial review/u)
  assert.match(text(renderReviewConfirmation(page, page._activeReview)), /type="submit"[^>]+\?disabled=true/u)
  await page._publish()
  assert.equal(requests.length, 0)
  const manifest = { ...file, id: 'manifest', file: 'package.json', status: null, comment: 'Not checked yet.' }
  page._reviews = [{ ...review, entries: [file, manifest] }]
  await page._publish()
  assert.equal(requests.length, 0, 'notes alone do not check package.json')
  page._reviews = [{ ...review, entries: [file, { ...manifest, status: 'accept' }] }]
  assert.equal(page._needsPackageJson, false)
  assert.doesNotMatch(text(renderReviewConfirmation(page, page._activeReview)), /before publishing a partial review/u)
  answer = { review: { ...page._activeReview, publishedAt: 200 } }
  await page._publish()
  assert.equal(requests[0][1].action, 'publish')
})

test('displayed notes render star lists as bullets while the editor keeps the typed text', () => {
  const comment = 'Context\n* Can we make it faster?\n* Preserve compatibility.'
  const rendered = text(reviewNote(comment))
  assert.match(rendered, /<p class="npm-review-note">Context<\/p>/u)
  assert.match(rendered, /<li>Can we make it faster\?<\/li><li>Preserve compatibility\.<\/li>/u)
  assert.doesNotMatch(rendered, /\* Can/u)
  const page = component()
  page._resetEditor('index.js')
  page._editFile(page._file, { comment: comment })
  renderReviewEditor(page)
  assert.equal(page._editorState('index.js').comment, comment)
})

test('only saved nonempty notes on checked files appear in publication and review summaries', async () => {
  const list = new DependencyReviewList(), page = component()
  const saved = { ...review, entries: [
    { ...file, comment: '* First concern\n* Second concern' },
    { ...file, file: 'empty.js', comment: '   ' },
    { ...file, file: 'unchecked.js', status: null, comment: 'Hidden note' },
  ] }
  page._reviews = [saved]; page._files = saved.entries.map(row => row.file)
  page._resetEditor('index.js'); page._editFile('index.js', { comment: 'Unsaved edit' })
  const confirmation = text(renderReviewConfirmation(page, saved))
  assert.match(confirmation, /<li>First concern<\/li><li>Second concern<\/li>/u)
  assert.ok(confirmation.indexOf('Saved file notes') < confirmation.indexOf('Final verdict'))
  assert.doesNotMatch(confirmation, /empty\.js|unchecked\.js|Hidden note|Unsaved edit/u)
  assert.match(text(list._row(saved)), />1 note</u)
  assert.doesNotMatch(text(list._details(saved)), /unchecked\.js|Hidden note/u)
  assert.equal(page._editorState('unchecked.js').comment, '')
  page._selectedReview = saved.id
  assert.doesNotMatch(text(renderReviewEditor(page, 'unchecked.js')), /Hidden note/u)
  page._selectedReview = null
  answer = { review: { ...saved, revision: 2, entries: saved.entries.slice(1) } }
  await page._setFileStatus('index.js', '')
  assert.equal(page._editorState('index.js').comment, '')
  assert.equal(page._unsaved, false)
  assert.doesNotMatch(text(renderReviewConfirmation(page, page._activeReview)), /Saved file notes/u)
  assert.match(text(list._row(page._activeReview)), /No notes/u)
})

test('leaving a note saves its file without changing the active editor, and unchanged notes need no save', async () => {
  const page = component()
  page._files = ['index.js', 'other.js']; page._resetEditor('index.js')
  page._editFile(page._file, { comment: 'Save on blur' })
  assert.doesNotMatch(text(renderReviewEditor(page)), /Save notes|Save &amp; next|Discard changes|Visible only to you until published/u)
  page._selectFile('other.js')
  answer = { review: { ...review, revision: 2, entries: [{ ...file, comment: 'Save on blur' }] } }
  requests.length = 0
  await page._saveFile('index.js')
  assert.equal(requests[0][1].comment, 'Save on blur')
  assert.equal(page._file, 'other.js')
  assert.equal(page._unsaved, false)
  await page._saveFile('index.js')
  assert.equal(requests.length, 1, 'focusing and leaving an unchanged note does not create a save')
})

test('Finalize saves a focused note before opening confirmation with the saved revision', async () => {
  const page = component(), pending = Promise.withResolvers()
  page._files = ['index.js']; page._resetEditor('index.js'); page._editFile(page._file, { comment: 'Save when finalizing' })
  answer = pending.promise; requests.length = 0
  const finalizing = page._beginPublish()
  assert.notEqual(page._panel, 'publish')
  assert.equal(requests[0][1].comment, 'Save when finalizing')
  pending.resolve({ review: { ...review, revision: 2, entries: [{ ...file, comment: 'Save when finalizing' }] } })
  await finalizing
  assert.equal(page._panel, 'publish')
  assert.equal(page._publishRevision, 2)
  assert.equal(page._finalStatus, 'request-changes')
  assert.equal(page._unsaved, false)
})

test('blur followed by Finalize waits for the same save instead of saving the note twice', async () => {
  const page = component(), pending = Promise.withResolvers()
  page._files = ['index.js']; page._resetEditor('index.js'); page._editFile(page._file, { comment: 'Only save once' })
  answer = pending.promise; requests.length = 0
  const blurred = page._saveFile('index.js'), duplicate = page._saveFile('index.js'), finalizing = page._beginPublish()
  assert.equal(requests.length, 1)
  pending.resolve({ review: { ...review, revision: 2, entries: [{ ...file, comment: 'Only save once' }] } })
  await Promise.all([blurred, duplicate, finalizing])
  assert.equal(requests.length, 1)
  assert.equal(page._panel, 'publish')
})

test('Finalize saves all pending notes and uses the resulting verdict limit', async () => {
  const first = Promise.withResolvers(), page = component(), second = Promise.withResolvers()
  page._files = ['index.js', 'other.js']; page._resetEditor('index.js'); page._editFile(page._file, { comment: 'First note' })
  page._selectFile('other.js'); page._editFile(page._file, { comment: 'Second note' }); page._editFile(page._file, { status: 'reject' })
  answer = first.promise; requests.length = 0
  const finalizing = page._beginPublish()
  answer = second.promise
  first.resolve({ review: { ...review, revision: 2, entries: [{ ...file, comment: 'First note' }] } })
  await first.promise
  await Promise.resolve()
  await Promise.resolve()
  assert.notEqual(page._panel, 'publish')
  second.resolve({ review: { ...review, revision: 3, entries: [{ ...file, comment: 'First note' }, { ...file, id: 'other', file: 'other.js', status: 'reject', comment: 'Second note' }] } })
  await finalizing
  assert.equal(requests.length, 2)
  assert.equal(requests[1][1].revision, 2)
  assert.equal(page._file, 'other.js', 'saving other notes does not change the active editor')
  assert.equal(page._publishRevision, 3)
  assert.equal(page._finalStatus, 'reject')
})

test('a failed note save keeps Finalize out of confirmation and can be retried', async () => {
  const page = component()
  page._files = ['index.js']; page._resetEditor('index.js'); page._editFile(page._file, { comment: 'Keep on failure' })
  answer = new Error('Connection lost')
  await page._beginPublish()
  assert.notEqual(page._panel, 'publish')
  assert.equal(page._editorState(page._file).comment, 'Keep on failure')
  assert.equal(page._error, 'Connection lost')
  answer = { review: { ...review, revision: 2, entries: [{ ...file, comment: 'Keep on failure' }] } }
  await page._beginPublish()
  assert.equal(page._panel, 'publish')
})

test('a blank new note does not block finalization or create an empty row', async () => {
  const page = component()
  page._files = ['index.js']; page._resetEditor(null); page._editFile(page._file, { comment: '   ' })
  requests.length = 0
  await page._beginPublish()
  assert.equal(requests.length, 0)
  assert.equal(page._panel, 'publish')
  assert.equal(page._unsaved, false)
})

test('review drawers identify the entire version comparison', () => {
  assert.equal(reviewTitle(context), '@scope/lib 1.0.0 -> 2.0.0')
  assert.equal(reviewTitle({ ...context, basePackage: '@old/lib' }), '@old/lib 1.0.0 -> @scope/lib 2.0.0')
  assert.equal(reviewTitle({ ...context, basePackage: null }), '@scope/lib 2.0.0')
})

test('review automatically uses whole diff below both line and byte limits', () => {
  const reviewViewMode = files => withinComparisonLimits(files, REVIEW_DISPLAY_LIMITS) ? 'diff' : 'code'
  assert.equal(reviewViewMode([{ before: '', after: 'a\n'.repeat(49_999) }]), 'diff')
  assert.equal(reviewViewMode([{ before: 'a\n'.repeat(25_000), after: 'b\n'.repeat(25_000) }]), 'code')
  assert.equal(reviewViewMode([{ before: '', after: 'x'.repeat(2 * 1024 * 1024 - 1) }]), 'diff')
  assert.equal(reviewViewMode([{ before: 'x'.repeat(1024 * 1024), after: 'x'.repeat(1024 * 1024) }]), 'code')
  assert.equal(reviewViewMode([{ before: '', after: 'é'.repeat(1024 * 1024) }]), 'code', 'the limit measures UTF-8 bytes')
  assert.equal(reviewViewMode([{ before: '', after: { format: 'digest', size: 2 * 1024 * 1024 } }]), 'code')
})

test('the Files rail copies the complete diff of text, beside collapsing its folders, whatever its filters show', async () => {
  const page = component()
  page.details = { ...entry, kind: 'sourcemap', json: { sources: ['package.json', 'lib/index.js'], sourcesContent: ['{"version":"2.0.0"}\n', 'export default 2\n'] } }
  page._base = { ...base, kind: 'sourcemap', json: { sources: ['package.json'], sourcesContent: ['{"version":"1.0.0"}\n'] } }
  answer = { reviews: [], teams: TEAMS }
  page._key = null
  page._ensureContext(page._base, prepareComparison(page._base, page.details))
  await Promise.resolve()
  const diff = '--- /dev/null\n+++ b/lib/index.js\n@@ -0,0 +1 @@\n+export default 2\n'
    + '--- a/package.json\n+++ b/package.json\n@@ -1 +1 @@\n-{"version":"1.0.0"}\n+{"version":"2.0.0"}\n'
  page._unchecked = true
  const extensions = reviewExtensions(page)
  assert.equal(extensions.copyDiff(), diff, 'every file, in the tree\'s order, the Unchecked filter on')
  assert.equal(page._unifiedText, diff, 'worked out once asked for, and kept')
  const rail = new BundleCompareCode()
  Object.assign(rail, { base: page._base, other: page.details, files: page._diff.files, extensions, path: 'lib/index.js' })
  rail.willUpdate(new Map([['files']]))
  const head = text(rail._renderRail(rail._railState(), rail.path))
  assert.match(head, /class="bundle-code-rail-actions">\s*<button [^>]*aria-label="Copy complete diff" data-tooltip="Copy complete diff"[^]*aria-label=Collapse folders/u, 'to the left of collapsing folders')
  assert.doesNotMatch(head.match(/bundle-code-copy-diff[^]*?<\/button>/u)[0], /disabled/u, 'whatever the search')
  const written = []
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: value => { written.push(value); return Promise.resolve() } } } })
  const classes = new Set()
  const button = { classList: { add: name => classes.add(name), remove: name => classes.delete(name) } }
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    await rail._copyDiff(button)
    assert.deepEqual([written, [...classes]], [[diff], ['copied']])
    mock.timers.tick(1000)
    assert.deepEqual([...classes], [], 'green a moment')
  } finally { mock.timers.reset() }
  const toasts = loadingToasts.length
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: () => Promise.reject(new Error('Denied')) } } })
  await rail._copyDiff(button)
  assert.deepEqual([loadingToasts.slice(toasts).map(toast => [toast.message, toast.options.kind]), [...classes]],
    [[['Could not copy the diff to the clipboard.', 'error']], []], 'said where the clipboard refuses it')
  rail.extensions = { ...extensions, copyDiff: null }
  assert.doesNotMatch(text(rail._renderRail(rail._railState(), rail.path)), /Copy complete diff/u, 'none where none is given, as in Compare')
})

test('the shared tree keeps review decorations, progress and unchecked filtering', () => {
  const page = component()
  page._files = ['src/a.js', 'src/b.js', 'index.js']; page._path = 'src/b.js'
  page._reviews = [{ ...review, entries: [{ ...file, file: 'src/a.js', status: 'accept' }, { ...file, file: 'src/b.js', status: null }] }]
  const extras = reviewExtensions(page)
  assert.equal(extras.directorySummary({ sourcePath: 'src' }), '1/2')
  assert.match(text(extras.filePrefix('src/a.js')), /accept/u)
  assert.equal(text(extras.fileSuffix('src/b.js')), '')
  assert.match(text(extras.fileSuffix('src/a.js')), /Has notes/u)
  assert.equal(extras.fileLabel('src/a.js'), 'src/a.js, Accept')
  assert.match(text(extras.filters), /Unchecked 2/u)
  page._unchecked = true
  const filtered = reviewExtensions(page)
  assert.equal(filtered.fileFilter('src/a.js'), false)
  assert.equal(filtered.fileFilter('src/b.js'), true, 'a note without a verdict stays unchecked')
  assert.equal(filtered.canSelect(), true)
  page._saveBlocked = true
  assert.equal(filtered.canSelect(), false)
  page._saveBlocked = false; page._panel = 'reviews'
  assert.equal(filtered.canSelect(), false, 'scrolling behind a dialog must not change the selected file')
})
