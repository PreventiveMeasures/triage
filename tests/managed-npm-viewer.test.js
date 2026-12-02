import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { beforeEach, mock, test } from 'node:test'
import { bundleFileSizes, bundleSourcesAsMap } from '../common/bundle-sources.js'
import { managedRoutePath } from '../common/managed/routes.js'
import { createManagedHistory } from '../ui/view/managed-history.js'
import { beginViewNavigation } from '../ui/view/view-navigation.js'
import { browserAt } from './_managed-browser.js'
import { templateText as text } from './_lit.js'
import { holdVersion, riskAnswer } from './_npm-risk.js'

const state = {}
const renders = [], requests = [], riskRequests = [], versionRequests = []
let answer = null, riskHeld = false, versionsAnswer = () => Promise.resolve({ versions: [] })
const riskSignals = [], versionSignals = []
mock.module('../client/index.js', { exports: {
  state, isManagedUiMode: () => true, ensureBundleFindingsIndexed() {}, hasBundleFileHashes() {},
  readBundle() {}, readBundleIndex() {}, recordBundleFileHashes() {}, saveBundleIndex() {},
} })
mock.module('../ui/view/render.js', { exports: { render() { renders.push(Date.now()) } } })
mock.module('../ui/view/graph/state.js', { exports: { cleanupGraph2() {}, graph2: {} } })
mock.module('../ui/view/client-managed.js', { exports: {
  fetchNpmPackage(name, version) { requests.push([name, version]); return answer(name, version) },
  fetchNpmVersions(name, { signal } = {}) { versionRequests.push(name); versionSignals.push(signal); return versionsAnswer(name, signal) },
  fetchNpmTags: () => Promise.resolve({ tags: [] }),
  fetchNpmRisk(name, version, otherVersion, { signal } = {}) {
    riskRequests.push([name, version, otherVersion])
    riskSignals.push(signal)
    // Held, where a test asks, till its signal gives it up.
    return riskHeld ? new Promise((resolve, reject) => { signal?.addEventListener('abort', () => reject(signal.reason)) }) : Promise.resolve(riskAnswer(name, version, otherVersion))
  },
  fetchBundleContents() {}, fetchBundleMetadata() {},
  // What pretty-source.js and rename-diff.js ask of it, as npm-package.js opens a review drawn as its URL names.
  fetchPrettyBundleChanges() {}, fetchPrettyBundleFile() {}, fetchPrettyNpmChanges() {}, fetchPrettyNpmFile() {}, fetchPrettyNpmFiles() {},
  fetchBundleRenameDiff() {}, fetchBundleRenameDiffs() {}, fetchNpmRenameDiff() {}, fetchNpmRenameDiffs() {},
} })
const { forgetNpmSearch, loadNpmVersion, npmCompareSource, npmDependenciesColumn, npmDeprecation, npmOverviewExtras, npmPackageData, npmPackageDetails, npmPackageEntries, npmPackageEntry, npmOverviewMeta, npmAge, npmPackageRoute, npmPublished, npmPublishedOn, npmRangeVersion, npmRecentRelease, npmRecentSearches, npmVersionList, openNpmRoute, parseNpmPackageInput, searchNpm } = await import('../ui/view/npm-package.js')
const { npmEntryFile } = await import('../ui/view/npm-entries.js')
const { npmDependencies, npmDependencyChanges } = await import('../risk/npm/dependencies.js')
const { npmRisk } = await import('../ui/view/npm-risk.js')
const { npmInstallScripts, packageJsonInstallScripts } = await import('../risk/npm/install-scripts.js')

const data = {
  name: '@scope/pkg', version: '1.2.3', private: false, integrity: 'sha512-pkg', tarballSize: 99,
  manifest: { main: './lib/index', description: 'A package' },
  files: [['README.md', 6, '# pkg\n'], ['lib/index.js', 10, 'module.x=1'], ['logo.png', 4, null], ['package.json', 2, '{}']],
}

let session = 0
beforeEach(() => {
  beginViewNavigation()
  requests.length = 0
  versionRequests.length = 0
  riskRequests.length = 0
  riskSignals.length = 0
  versionSignals.length = 0
  riskHeld = false
  answer = () => Promise.resolve(data)
  versionsAnswer = () => Promise.resolve({ versions: [] })
  // A session of its own each, so nothing kept from another test answers.
  state.managedSession = { id: `session-${++session}`, role: 'view' }
  Object.assign(state, { currentView: 'findings', bundles: [], bundleDetails: null, selectedBundle: null, bundleDetailsTab: 'overview',
    bundleSourceFile: null, bundleCodeFileRequest: null, npmLookup: { input: '', error: null }, npmOpening: null, reports: [], currentManagedTeam: 'team' })
  globalThis.document = { body: { classList: { remove() {} } }, querySelector: () => null }
})

test('package input takes a name, a version or tag, or an npmjs.com link', () => {
  assert.deepEqual(parseNpmPackageInput(' lodash '), { name: 'lodash', spec: null })
  assert.deepEqual(parseNpmPackageInput('lodash@4.17.21'), { name: 'lodash', spec: '4.17.21' })
  assert.deepEqual(parseNpmPackageInput('@babel/core@next'), { name: '@babel/core', spec: 'next' })
  assert.deepEqual(parseNpmPackageInput('@babel/core'), { name: '@babel/core', spec: null })
  assert.deepEqual(parseNpmPackageInput('https://www.npmjs.com/package/@babel/core/v/7.24.0'), { name: '@babel/core', spec: '7.24.0' })
  assert.deepEqual(parseNpmPackageInput('https://npmjs.com/package/lodash?activeTab=code'), { name: 'lodash', spec: null })
  for (const bad of ['', '@babel', 'lodash@^4', 'a b', '../x', 'https://example.com/package/lodash', null]) assert.equal(parseNpmPackageInput(bad), null, String(bad))
})

test('Dependencies list every kind by name, and an alias opens the package it names; one npm doesn\'t install from the registry, none', () => {
  assert.deepEqual(npmDependencies({
    dependencies: { zod: '^3.0.0', alias: 'npm:@scope/real@^1.0.0', bare: 'npm:other', local: 'file:../x', abi: 'git+https://github.com/ethereumjs/ethereumjs-abi.git' },
    peerDependencies: { react: '>=18', zod: '^3.0.0' },
    optionalDependencies: { fsevents: '^2.0.0', ws: 'github:web3-js/WebSocket-Node#polyfill/globalThis' },
  }), [
    { name: 'abi', range: 'git+https://github.com/ethereumjs/ethereumjs-abi.git', kind: null, opens: null },
    { name: 'alias', range: 'npm:@scope/real@^1.0.0', kind: null, opens: '@scope/real' },
    { name: 'bare', range: 'npm:other', kind: null, opens: 'other' },
    { name: 'fsevents', range: '^2.0.0', kind: 'optional', opens: 'fsevents' },
    { name: 'local', range: 'file:../x', kind: null, opens: null },
    { name: 'react', range: '>=18', kind: 'peer', opens: 'react' },
    { name: 'ws', range: 'github:web3-js/WebSocket-Node#polyfill/globalThis', kind: 'optional', opens: null },
    { name: 'zod', range: '^3.0.0', kind: null, opens: 'zod' },
    { name: 'zod', range: '^3.0.0', kind: 'peer', opens: 'zod' },
  ])
  assert.deepEqual(npmDependencies({}), [])
})

test('the Overview flags a dependency from elsewhere than the registry, and one nothing of the version imports, in its column and beside its count', async () => {
  const manifest = { dependencies: { 'ethereumjs-abi': 'git+https://github.com/ethereumjs/ethereumjs-abi.git', 'ethereumjs-util': '^5.1.1', touch: '^3.1.0' },
    peerDependencies: { react: '>=18' } }
  const entry = npmPackageEntry({ ...data, name: 'eth-sig-util', version: '1.4.2', manifest })
  const details = holdVersion(npmPackageDetails(entry, { ...data, files: [['index.js', 60, 'const abi = require(\'ethereumjs-abi\')\nconst util = require(\'ethereumjs-util\')']] }), npmRisk)
  assert.doesNotMatch(text(npmDependenciesColumn(entry)), /npm-dependency-flag/u, 'none until the server\'s risk arrives')
  await setImmediate()
  const rows = text(npmDependenciesColumn(entry)).split('<li>').slice(1)
  assert.match(rows[0], /^<div class="bundles-source-row npm-dependency-row is-resource"><span class="npm-dependency-name"><span class="bundles-source-path"[^>]*>ethereumjs-abi<\/span><span class=npm-dependency-flag is-source data-tooltip=From GitHub, not npm's registry: git\+https:\/\/github\.com\/ethereumjs\/ethereumjs-abi\.git>non-registry<\/span><\/span>/u,
    'its flag after its name, opening nothing')
  assert.doesNotMatch(rows[1], /npm-dependency-flag/u, 'ethereumjs-util')
  assert.match(rows[2], /data-npm-dependency=react[^]*>react<\/span><\/span>\s*<span class="npm-dependency-kind">peer</u, 'a peer one isn\'t asked about')
  assert.match(rows[3], /data-npm-dependency=touch[^]*>touch<\/span><span class=npm-dependency-flag is-unimported data-tooltip=Nothing of 1\.4\.2 imports it[^>]*>unimported</u)
  const fact = /<dt>Dependencies<\/dt>([^]*)$/u.exec(text(npmOverviewExtras(entry, null, details)))[1]
  assert.match(fact, /npm-sized is-medium>4<\/span><span class="npm-extension is-warn npm-dependency-check"\s+data-tooltip=From elsewhere than npm's registry: ethereumjs-abi git\+https:\/\/github\.com\/ethereumjs\/ethereumjs-abi\.git>\s*<span>Non-registry<\/span><span class="npm-extension-count">1<\/span>/u)
  assert.match(fact, /data-tooltip=Imported by nothing of 1\.4\.2: touch \^3\.1\.0>\s*<span>Unimported<\/span><span class="npm-extension-count">1</u)
  assert.doesNotMatch(text(npmOverviewExtras(npmPackageEntry({ ...data, manifest: { dependencies: { zod: '^3.0.0' } } }))), /npm-dependency-check/u)
})

test('two versions differ in the dependencies they name and the ranges they ask for', () => {
  assert.deepEqual(npmDependencyChanges(
    { dependencies: { kept: '^1.0.0', moved: '^1.0.0', gone: '^1.0.0' }, peerDependencies: { react: '>=17' } },
    { dependencies: { kept: '^1.0.0', moved: '^2.0.0', fresh: '^1.0.0' }, peerDependencies: { react: '>=18' }, optionalDependencies: { gone: '^1.0.0' } },
  ), {
    removed: [{ key: '\0gone', name: 'gone', kind: null, range: '^1.0.0', opens: 'gone' }],
    added: [{ key: '\0fresh', name: 'fresh', kind: null, range: '^1.0.0', opens: 'fresh' }, { key: 'optional\0gone', name: 'gone', kind: 'optional', range: '^1.0.0', opens: 'gone' }],
    changed: [{ key: '\0moved', name: 'moved', kind: null, from: '^1.0.0', to: '^2.0.0', opens: 'moved' }, { key: 'peer\0react', name: 'react', kind: 'peer', from: '>=17', to: '>=18', opens: 'react' }],
  })
})

test('a range names the version it takes the lowest of, where it names one', () => {
  for (const [range, version] of [['1.2.3', '1.2.3'], ['^1.2.3', '1.2.3'], ['~1.2.3-beta.1', '1.2.3-beta.1'], ['=v1.0.0', '1.0.0'], ['npm:other@^2.0.0', '2.0.0'],
    ['npm:@scope/other@3.1.0', '3.1.0'], ['>=17', null], ['^1.2', null], ['1.x', null], ['*', null], ['latest', null], ['>=1.0.0 <2', null]]) {
    assert.equal(npmRangeVersion(range), version, range)
  }
})

test('Compare offers the package\'s other versions, read once a session, and loads them as versions', async () => {
  let release
  versionsAnswer = () => new Promise(resolve => { release = () => resolve({ versions: ['1.2.3', '1.2.2', '1.0.0'], distTags: { latest: '1.2.3', old: '1.0.0', gone: '9.9.9' },
    times: { '1.2.3': '2026-04-02T21:01:20.458Z', '1.0.0': '2020-01-31T00:00:00.000Z' } }) })
  const entry = npmPackageEntry(data)
  const pending = npmCompareSource(entry)
  assert.equal(pending.pending, true)
  assert.deepEqual(pending.options, [])
  assert.deepEqual(pending.choices.map(choice => choice.id), ['1.2.3'], 'its own side offers the version shown meanwhile')
  npmCompareSource(entry)
  assert.deepEqual(versionRequests, ['@scope/pkg'], 'one listing while it loads')
  release()
  await setImmediate()
  const source = npmCompareSource(entry)
  assert.equal(source.pending, false)
  assert.deepEqual(source.options, [
    { id: '1.2.2', name: '@scope/pkg@1.2.2', displayLabel: '1.2.2', format: 'npm', detail: '' },
    { id: '1.0.0', name: '@scope/pkg@1.0.0', displayLabel: '1.0.0', format: 'npm', detail: 'old', date: '2020-01-31' },
  ], 'newest first, the version shown left out, each with the day it was published where the registry says')
  assert.deepEqual(source.choices.map(choice => [choice.id, choice.detail]), [['1.2.3', 'latest'], ['1.2.2', ''], ['1.0.0', 'old']],
    'its own side offers every version, its own among them')
  assert.equal(source.name('sha512-pkg'), '@scope/pkg@1.2.3')
  assert.equal(source.name('1.0.0'), '@scope/pkg@1.0.0')
  answer = (name, version) => Promise.resolve({ ...data, version, integrity: `sha512-${version}` })
  const other = await source.load('1.0.0')
  assert.equal(other.integrity, 'sha512-1.0.0')
  assert.equal(await source.load('1.0.0').then(details => details === other), true, 'kept for the session')
  assert.deepEqual(requests, [['@scope/pkg', '1.0.0']])
  assert.deepEqual(source.dependencies(npmPackageDetails(entry, data), other), { removed: [], added: [], changed: [] })
  // A new session or role lists and loads afresh.
  state.managedSession = { ...state.managedSession, role: 'triage' }
  assert.equal(npmVersionList('@scope/pkg').status, 'loading')
  await source.load('1.0.0')
  assert.equal(requests.length, 2)
})

test('a version that fails to list says so, without a picker of nothing, and is asked again later, on a repaint due then', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 })
  versionsAnswer = () => Promise.reject(new Error('down'))
  npmVersionList('@scope/pkg')
  await setImmediate()
  const source = npmCompareSource(npmPackageEntry(data))
  assert.equal(source.error, "Couldn't list the versions of @scope/pkg.")
  assert.deepEqual(source.options, [])
  renders.length = 0
  t.mock.timers.tick(9_999)
  assert.equal(npmVersionList('@scope/pkg').status, 'error', 'not on every render')
  assert.equal(versionRequests.length, 1)
  assert.deepEqual(renders, [])
  t.mock.timers.tick(1)
  assert.deepEqual(renders, [1_010_000], 'a page left open repaints when the retry is due')
  assert.equal(npmVersionList('@scope/pkg').status, 'loading')
  await setImmediate()
  // Failing again, it waits twice as long.
  renders.length = 0
  t.mock.timers.tick(19_999)
  assert.deepEqual(renders, [])
  assert.equal(npmVersionList('@scope/pkg').status, 'error')
  versionsAnswer = () => Promise.resolve({ versions: ['1.2.3', '1.0.0'] })
  t.mock.timers.tick(1)
  assert.equal(renders.length, 1)
  assert.equal(npmVersionList('@scope/pkg').status, 'loading')
  await setImmediate()
  assert.deepEqual(npmCompareSource(npmPackageEntry(data)).options.map(option => option.id), ['1.0.0'])
  assert.equal(versionRequests.length, 3)
})

test('a version\'s versions, and its risk where the route names it exactly, are asked beside it, not once it has come', async () => {
  let release = null
  answer = () => new Promise(resolve => { release = () => resolve(data) })
  const opening = openNpmRoute({ view: 'npm', packageName: '@scope/pkg', packageSpec: '1.2.3', bundleTab: 'overview' }, () => true, () => {})
  await setImmediate()
  assert.deepEqual(requests, [['@scope/pkg', '1.2.3']])
  assert.deepEqual(versionRequests, ['@scope/pkg'], 'its versions asked while it loads')
  assert.deepEqual(riskRequests, [['@scope/pkg', '1.2.3', null]], 'and its risk')
  release()
  await opening
  npmVersionList('@scope/pkg')
  npmRisk({ name: '@scope/pkg', version: '1.2.3' })
  assert.deepEqual([versionRequests.length, riskRequests.length], [1, 1], 'its render taking them up, not asking again')
  assert.deepEqual([versionSignals[0].aborted, riskSignals[0].aborted], [false, false], 'nor giving them up once the version opened')
  for (const [packageName, packageSpec, bundleTab] of [['tagged', 'next', 'overview'], ['latest', null, 'overview'], ['treemapped', '1.0.0', 'treemap']]) {
    answer = () => Promise.resolve({ ...data, name: packageName, integrity: `sha512-${packageName}` })
    await openNpmRoute({ view: 'npm', packageName, packageSpec, bundleTab }, () => true, () => {})
    assert.equal(versionRequests.at(-1), packageName, `${packageName}: its versions`)
  }
  assert.equal(riskRequests.length, 1, 'not the risk of a version a dist-tag or none names, which only the server resolves, nor on a tab that reads none')
  // A route left before its version opens gives its versions and risk up,
  // the server reading and making only a few at once, and keeps no failure
  // of them.
  riskHeld = true
  versionsAnswer = (name, signal) => new Promise((resolve, reject) => { signal?.addEventListener('abort', () => reject(signal.reason)) })
  let current = true
  answer = () => new Promise(resolve => { release = () => resolve({ ...data, name: 'left', integrity: 'sha512-left' }) })
  const leaving = openNpmRoute({ view: 'npm', packageName: 'left', packageSpec: '2.0.0', bundleTab: 'overview' }, () => current, () => {})
  await setImmediate()
  assert.deepEqual([riskRequests.at(-1), riskSignals.at(-1).aborted, versionRequests.at(-1), versionSignals.at(-1).aborted], [['left', '2.0.0', null], false, 'left', false])
  current = false
  release()
  assert.equal(await leaving, false)
  assert.deepEqual([riskSignals.at(-1).aborted, versionSignals.at(-1).aborted], [true, true])
  await setImmediate()
  riskHeld = false
  versionsAnswer = () => Promise.resolve({ versions: [] })
  const asked = [riskRequests.length, versionRequests.length]
  npmRisk({ name: 'left', version: '2.0.0' })
  npmVersionList('left')
  assert.deepEqual([riskRequests.length, versionRequests.length], [asked[0] + 1, asked[1] + 1], 'asked again when next wanted')
})

test('a Compare link opens the version with the one it compares with', async () => {
  const route = await openNpmRoute({ view: 'npm', packageName: '@scope/pkg', packageSpec: '1.2.3', bundleTab: 'compare', compareSpec: '1.0.0', compareMode: 'code' }, () => true, () => {})
  assert.deepEqual(state.bundleCompare, { bundle: 'sha512-pkg', target: '1.0.0', mode: 'code' })
  assert.equal(managedRoutePath(route), '/npm/@scope/pkg@1.2.3/compare/1.0.0/code')
  const treemap = await openNpmRoute({ view: 'npm', packageName: '@scope/pkg', packageSpec: '1.2.3', bundleTab: 'treemap' }, () => true, () => {})
  assert.equal(managedRoutePath(treemap), '/npm/@scope/pkg@1.2.3/treemap')
  assert.deepEqual(state.bundleCompare, { bundle: 'sha512-pkg', target: '1.0.0', mode: 'code' }, 'kept while another tab of the version is open')
  const back = await openNpmRoute({ view: 'npm', packageName: '@scope/pkg', packageSpec: '1.2.3', bundleTab: 'compare' }, () => true, () => {})
  assert.equal(managedRoutePath(back), '/npm/@scope/pkg@1.2.3/compare/1.0.0/code', 'and Compare opens with it again')
  answer = () => Promise.resolve({ ...data, version: '2.0.0', integrity: 'sha512-other' })
  await openNpmRoute({ view: 'npm', packageName: '@scope/pkg', packageSpec: '2.0.0' }, () => true, () => {})
  assert.equal(state.bundleCompare, null, 'not by another version')
})

test('a review link draws its diff as its URL names, what it doesn\'t name off, and ends on a route naming it alike; another tab\'s link changes none', async t => {
  const { prefs } = await import('../ui/view/bundle-compare-prefs.js')
  t.after(() => { Object.assign(prefs, { ignoreWhitespace: false, ignoreTypes: false }); state.bundleSourcePretty = false })
  const review = { view: 'npm', packageName: '@scope/pkg', packageSpec: '1.2.3', bundleTab: 'review', reviewPackage: '@scope/pkg', reviewSpec: '1.0.0' }
  const opened = await openNpmRoute({ ...review, hideWhitespace: true, pretty: 'folded' }, () => true, () => {})
  assert.deepEqual([prefs.ignoreWhitespace, prefs.ignoreTypes, state.bundleSourcePretty], [true, false, 'folded'])
  assert.equal(managedRoutePath(opened), '/npm/@scope/pkg@1.2.3/review/@scope/pkg@1.0.0?hide=whitespace&pretty=folded')
  assert.deepEqual(state.npmReview, { bundle: 'sha512-pkg', reviewPackage: '@scope/pkg', reviewSpec: '1.0.0' }, 'the review asked for keeps none of it')
  prefs.ignoreTypes = true
  const plain = await openNpmRoute(review, () => true, () => {})
  assert.deepEqual([prefs.ignoreWhitespace, prefs.ignoreTypes, state.bundleSourcePretty], [false, false, false], 'a link naming none, all off')
  assert.equal(managedRoutePath(plain), '/npm/@scope/pkg@1.2.3/review/@scope/pkg@1.0.0')
  Object.assign(prefs, { ignoreWhitespace: true }); state.bundleSourcePretty = 'indented'
  await openNpmRoute({ ...review, bundleTab: 'compare', compareSpec: '1.0.0' }, () => true, () => {})
  assert.deepEqual([prefs.ignoreWhitespace, state.bundleSourcePretty], [true, 'indented'])
})

test('Code opens on what main names, resolved as require would', () => {
  const paths = ['index.js', 'lib/index.js', 'lib/util.cjs', 'esm/index.mjs']
  assert.deepEqual(npmPackageEntries({ main: './lib/index' }, paths), ['lib/index.js', 'index.js'])
  assert.deepEqual(npmPackageEntries({ main: 'lib/util', module: 'esm/index.mjs' }, paths), ['lib/util.cjs', 'esm/index.mjs', 'index.js'])
  assert.deepEqual(npmPackageEntries({ main: 'lib/' }, paths), ['lib/index.js', 'index.js'])
  assert.deepEqual(npmPackageEntries({}, ['a.js']), [])
  // The Overview's entry points resolve as Code does.
  const files = new Set(paths)
  assert.equal(npmEntryFile('./lib/util', files), 'lib/util.cjs')
  assert.equal(npmEntryFile('esm/index', files), 'esm/index.mjs')
  assert.equal(npmEntryFile('./missing', files), undefined)
})

test('a version shows as a bundle of its files, sized by their bytes, text alone as source', () => {
  const entry = npmPackageEntry(data)
  assert.deepEqual(entry, { integrity: 'sha512-pkg', kind: 'sourcemap', name: '@scope/pkg@1.2.3', size: 99,
    npm: { name: '@scope/pkg', version: '1.2.3', private: false, published: null, manifest: data.manifest } })
  assert.equal(entry.managedId, undefined, 'never read through the bundle routes')
  assert.equal(npmPackageEntry({ ...data, published: '2025-01-01T00:00:00.000Z' }).npm.published, '2025-01-01T00:00:00.000Z', 'when it was published, where the server had that')
  const details = npmPackageDetails(entry, data)
  assert.deepEqual([...bundleSourcesAsMap(details).keys()], ['README.md', 'lib/index.js', 'package.json'])
  assert.deepEqual([...bundleFileSizes(details)], [['README.md', 6], ['lib/index.js', 10], ['logo.png', 4], ['package.json', 2]])
  const withDigest = npmPackageDetails(entry, { ...data, files: [['logo.png', 4, null, 'sha256-x'], ['old.png', 2, null]] })
  assert.deepEqual([...withDigest.npmBinaries], [['logo.png', { size: 4, digest: 'sha256-x' }]], 'a binary with no digest has nothing to compare by')
  assert.deepEqual(details.npmEntries, ['lib/index.js'])
  assert.deepEqual(npmPackageRoute(entry, 'code', { file: 2, line: 3 }),
    { view: 'npm', packageName: '@scope/pkg', packageSpec: '1.2.3', bundleTab: 'code', file: 2, line: 3 })
  assert.equal(npmPackageRoute({ integrity: 'x' }), null)
})

test('opening a version shows it in the bundle view, and its route names the exact version', async () => {
  const rendered = []
  const route = await openNpmRoute({ view: 'npm', packageName: '@scope/pkg', packageSpec: null, bundleTab: 'code', file: 2, line: 4 }, () => true,
    () => rendered.push([state.currentView, state.npmOpening]))
  assert.deepEqual(requests, [['@scope/pkg', 'latest']])
  assert.equal(state.currentView, 'bundles')
  assert.equal(state.selectedBundle, 'sha512-pkg')
  assert.equal(state.bundleDetailsTab, 'code')
  assert.deepEqual(state.bundleCodeFileRequest, { bundle: 'sha512-pkg', file: 2, line: 4 })
  assert.equal(state.currentManagedTeam, null)
  assert.equal(state.bundles[0].npm.version, '1.2.3')
  assert.equal(managedRoutePath(route), '/npm/@scope/pkg@1.2.3/code/2#L4')
  assert.deepEqual(rendered, [['npm', { name: '@scope/pkg', spec: null, tab: 'code' }], ['bundles', null]],
    'its header shows meanwhile, on the tab its route names')
  // Another tab of the version shown keeps it, without asking again.
  const details = state.bundleDetails
  const overview = await openNpmRoute({ view: 'npm', packageName: '@scope/pkg', packageSpec: '1.2.3', bundleTab: 'overview' }, () => true, () => {})
  assert.equal(requests.length, 1)
  assert.equal(state.bundleDetails, details)
  assert.equal(managedRoutePath(overview), '/npm/@scope/pkg@1.2.3')
  answer = () => Promise.resolve({ ...data, version: '2.0.0', integrity: 'sha512-other' })
  rendered.length = 0
  await openNpmRoute({ view: 'npm', packageName: '@scope/pkg', packageSpec: '2.0.0' }, () => true, () => rendered.push([state.currentView, state.npmOpening]))
  assert.deepEqual(rendered, [['bundles', null]], 'another version keeps the one shown until it opens')
})

test('a version that fails to open leaves the lookup page saying why', async () => {
  answer = () => Promise.reject(Object.assign(new Error('No such package version, or it is not available to you.'), { status: 404 }))
  const route = await openNpmRoute({ view: 'npm', packageName: 'missing', packageSpec: '1.0.0', bundleTab: 'overview' }, () => true, () => {})
  assert.deepEqual(route, { view: 'npm' })
  assert.equal(state.currentView, 'npm')
  assert.deepEqual(state.npmLookup, { input: 'missing@1.0.0', error: 'No such package version, or it is not available to you.' })
  assert.equal(state.npmOpening, null)
  // A navigation that moved on meanwhile takes nothing over.
  state.currentView = 'findings'
  assert.equal(await openNpmRoute({ view: 'npm', packageName: 'missing', bundleTab: 'overview' }, () => false, () => {}), false)
  assert.equal(state.currentView, 'npm')
  assert.deepEqual(state.npmOpening, { name: 'missing', spec: null, tab: 'overview' }, 'only the page it showed while opening')
  answer = () => Promise.reject(new DOMException('Managed session changed', 'AbortError'))
  assert.equal(await openNpmRoute({ view: 'npm', packageName: 'missing', bundleTab: 'overview' }, () => true, () => {}), false)
})

test('the lookup page keeps what it was last asked for', async () => {
  state.npmLookup = { input: 'lodash', error: 'old' }
  assert.deepEqual(await openNpmRoute({ view: 'npm' }, () => true, () => {}), { view: 'npm' })
  assert.equal(state.currentView, 'npm')
  assert.deepEqual(state.npmLookup, { input: 'lodash', error: null })
})

test('history commits a dist-tag link at the version it opened', async () => {
  const { browser, entries } = browserAt('/npm/@scope/pkg/code')
  const nav = createManagedHistory(browser)
  await nav.start((route, isCurrent) => route.view === 'npm' ? openNpmRoute(route, isCurrent, () => {}) : true)
  assert.equal(browser.location.pathname, '/npm/@scope/pkg@1.2.3/code')
  await nav.navigate({ view: 'npm' })
  assert.equal(browser.location.pathname, '/npm')
  await browser.move(-1)
  assert.equal(browser.location.pathname, '/npm/@scope/pkg@1.2.3/code')
  assert.equal(requests.length, 1, 'a version read in this session opens again without asking')
  assert.equal(entries.length, 2)
})

test('what the server keeps about a package comes with a version, ready without asking; the rest is asked for', async () => {
  const socket = { name: '@scope/pkg', version: '1.2.3', socket: null }, stats = { name: '@scope/pkg', downloads: null, github: null }
  answer = () => Promise.resolve({ ...data, known: { stats, socket } })
  await loadNpmVersion('@scope/pkg', '1.2.3')
  const asked = []
  const ask = kind => () => { asked.push(kind); return Promise.resolve({}) }
  assert.deepEqual(npmPackageData('stats', '@scope/pkg', ask('stats'), answered => ({ figures: answered.downloads })), { status: 'ready', figures: null })
  assert.deepEqual(npmPackageData('socket', '@scope/pkg@1.2.3', ask('socket'), answered => ({ socket: answered.socket })), { status: 'ready', socket: null })
  assert.equal(npmPackageData('advisories', '@scope/pkg', ask('advisories'), answered => answered).status, 'loading')
  assert.deepEqual(asked, ['advisories'])
})

test('a private version is asked for each time it opens, as access may be lost meanwhile', async () => {
  answer = () => Promise.resolve({ ...data, private: true })
  const { browser } = browserAt('/npm/@scope/pkg@1.2.3')
  const nav = createManagedHistory(browser)
  await nav.start((route, isCurrent) => route.view === 'npm' ? openNpmRoute(route, isCurrent, () => {}) : true)
  assert.equal(state.bundles[0].npm.private, true)
  await nav.navigate({ view: 'npm' })
  // The team listing its scope dropped the reader since.
  answer = () => Promise.reject(Object.assign(new Error('No such package version, or it is not available to you.'), { status: 404 }))
  await browser.move(-1)
  assert.equal(requests.length, 2)
  assert.equal(state.currentView, 'npm')
  assert.equal(state.npmLookup.error, 'No such package version, or it is not available to you.')
})

test('a search kept once it opens: newest first, for its user alone, each removable, ten at most', async t => {
  const stored = new Map()
  globalThis.localStorage = { getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, String(value)) }
  t.after(() => { delete globalThis.localStorage })
  const open = (name, spec = null) => openNpmRoute({ view: 'npm', packageName: name, packageSpec: spec }, () => true, () => {})
  const search = async (input, name, spec = null) => { searchNpm(input); await open(name, spec) }
  await search(' @scope/pkg@1.2.3 ', '@scope/pkg', '1.2.3')
  await search('https://www.npmjs.com/package/lodash', 'lodash')
  assert.deepEqual(npmRecentSearches(), ['lodash', '@scope/pkg@1.2.3'], 'as it opens, newest first')
  await open('react')
  assert.deepEqual(npmRecentSearches(), ['lodash', '@scope/pkg@1.2.3'], 'a version opened otherwise, as a dependency, is no search')
  answer = () => Promise.reject(new Error('Not found'))
  await search('missing', 'missing')
  assert.deepEqual(npmRecentSearches(), ['lodash', '@scope/pkg@1.2.3'], 'nor one that fails to open')
  answer = () => Promise.resolve(data)
  await search('@scope/pkg@1.2.3', '@scope/pkg', '1.2.3')
  assert.deepEqual(npmRecentSearches(), ['@scope/pkg@1.2.3', 'lodash'], 'searched again, it comes first, once')
  forgetNpmSearch('lodash')
  assert.deepEqual(npmRecentSearches(), ['@scope/pkg@1.2.3'])
  const user = state.managedSession
  state.managedSession = { id: 'someone-else', role: 'view' }
  assert.deepEqual(npmRecentSearches(), [], 'another user signed in here has their own')
  for (let i = 0; i < 12; i++) await search(`pkg-${i}`, `pkg-${i}`)
  assert.deepEqual(npmRecentSearches(), Array.from({ length: 10 }, (_, i) => `pkg-${11 - i}`))
  state.managedSession = user
  assert.deepEqual(npmRecentSearches(), ['@scope/pkg@1.2.3'])
  stored.set(`deepview.npm.recent.${user.id}`, '{not json')
  assert.deepEqual(npmRecentSearches(), [], 'a list that does not read is none')
})

test('install scripts run in npm\'s order, node-gyp\'s where a binding.gyp has no install script of its own', () => {
  const manifest = { installScripts: { postinstall: 'node setup.js', preinstall: 'echo hi' } }
  assert.deepEqual(npmInstallScripts(manifest), [['preinstall', 'echo hi'], ['postinstall', 'node setup.js']])
  const gyp = new Set(['binding.gyp', 'package.json'])
  assert.deepEqual(npmInstallScripts({}, gyp), [['install', 'node-gyp rebuild']])
  assert.deepEqual(npmInstallScripts({ installScripts: { install: 'prebuild-install' } }, gyp), [['install', 'prebuild-install']])
  assert.deepEqual(npmInstallScripts({ installScripts: { preinstall: 'x' } }, gyp), [['preinstall', 'x']], 'a preinstall of its own stops it too')
  assert.deepEqual(npmInstallScripts({}), [])
})

test('a package.json\'s install scripts read past a byte order mark, as npm reads them', () => {
  const json = '{"scripts":{"postinstall":"node setup.js","test":"t"}}\n'
  assert.deepEqual(packageJsonInstallScripts(json), [['postinstall', 'node setup.js']])
  assert.deepEqual(packageJsonInstallScripts(`\uFEFF${json}`), [['postinstall', 'node setup.js']])
  assert.deepEqual(packageJsonInstallScripts('{not json'), [], 'none where it isn\'t one')
})

test('npm\'s placeholder deprecation reads as its first sentence; any other message as written', () => {
  const placeholder = 'Package no longer supported. Contact Support at https://www.npmjs.com/support for more info.'
  assert.equal(npmDeprecation(placeholder), 'Package no longer supported.')
  assert.equal(npmDeprecation(` ${placeholder.replace('. ', '.  ')}\n`), 'Package no longer supported.', 'spacing aside')
  assert.equal(npmDeprecation('Use @scope/next instead. Contact Support at https://www.npmjs.com/support for more info.'),
    'Use @scope/next instead. Contact Support at https://www.npmjs.com/support for more info.', 'an author\'s own message is not trimmed')
  assert.equal(npmDeprecation('Package no longer supported.'), 'Package no longer supported.')
  const entry = npmPackageEntry({ ...data, manifest: { ...data.manifest, deprecated: placeholder } })
  assert.match(text(npmOverviewMeta(entry)), /<dt>Deprecated<\/dt><dd class="npm-deprecated">Package no longer supported\.<\/dd>/u, 'as the Overview lists it')
})

test('a version\'s publish date reads with how long ago it was: days, then months, then years', () => {
  const now = Date.parse('2026-10-10T12:00:00Z')
  assert.equal(npmPublished('2026-10-10T08:00:00Z', now), 'Oct 10, 2026 · today')
  assert.equal(npmPublished('2026-10-03T12:00:00Z', now), 'Oct 3, 2026 · 7 days ago')
  assert.equal(npmPublished('2026-04-02T21:01:20Z', now), 'Apr 2, 2026 · 6 months ago')
  assert.equal(npmPublished('2021-02-20T15:42:16Z', now), 'Feb 20, 2021 · 5 years ago')
})

test('a version under two weeks old is flagged where its date shows, unless a team lists its scope', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-12T12:00:00Z') })
  // 11 days old, then just over 14.
  const times = { '1.2.3': '2026-10-01T00:00:00Z', '1.2.2': '2026-09-28T11:00:00Z', '1.0.0': '2020-01-31T00:00:00Z' }
  versionsAnswer = name => Promise.resolve({ versions: ['1.2.3', '1.2.2', '1.0.0'], distTags: { latest: '1.2.3' }, times, teamScoped: name === '@team/pkg' })
  const entry = npmPackageEntry({ ...data, published: times['1.2.3'] })
  assert.doesNotMatch(text(npmOverviewMeta(entry)), /npm-recent/u, 'nothing flagged until the list says whether a team lists its scope')
  await setImmediate()
  assert.match(text(npmOverviewMeta(entry)), /<dt>Published<\/dt><dd><span class="npm-recent">Oct 1, 2026 · 11 days ago<\/span>/u, 'no tooltip, as it says it all')
  const source = npmCompareSource(entry)
  assert.deepEqual(source.choices.map(choice => [choice.id, choice.dateWarning ?? null]), [['1.2.3', '11 days ago'], ['1.2.2', null], ['1.0.0', null]],
    'the pickers flag its date, how long ago in its tooltip')
  const select = new (customElements.get('npm-version-select'))()
  Object.assign(select, { name: '@scope/pkg', version: '1.0.0', list: npmVersionList('@scope/pkg') })
  const options = select.render().values.find(value => Array.isArray(value))
  assert.deepEqual(options.map(option => [option.value, option.secondary, option.secondaryWarning ?? null]),
    [['1.2.3', '2026-10-01', '11 days ago'], ['1.2.2', '2026-09-28', null], ['1.0.0', '2020-01-31', null]], 'as the header\'s does')

  const team = npmPackageEntry({ ...data, name: '@team/pkg', published: times['1.2.3'] })
  npmVersionList('@team/pkg')
  await setImmediate()
  assert.doesNotMatch(text(npmOverviewMeta(team)), /npm-recent/u, 'a team\'s own release')
  assert.ok(npmCompareSource(team).choices.every(choice => !choice.dateWarning))
  assert.equal(npmRecentRelease({ status: 'error' }, times['1.2.3']), false, 'nor where the list can\'t be had')
})

test('a recent version\'s age reads in minutes, then hours, then days, and the day it was published in full', () => {
  const now = Date.parse('2026-10-12T12:00:00Z')
  assert.equal(npmAge('2026-10-12T11:59:40Z', now), '0 minutes ago')
  assert.equal(npmAge('2026-10-12T11:15:00Z', now), '45 minutes ago')
  assert.equal(npmAge('2026-10-12T07:00:00Z', now), '5 hours ago')
  assert.equal(npmAge('2026-10-11T11:00:00Z', now), '1 day ago')
  assert.equal(npmAge('2026-10-01T00:00:00Z', now), '11 days ago')
  assert.equal(npmPublishedOn('2026-10-01T00:00:00Z'), 'Published on Oct 1, 2026')
})

test('an author\'s and a publisher\'s npm accounts are green where they publish one of npm\'s most downloaded packages, else yellow', () => {
  const manifest = { author: 'Sindre Sorhus', authorAccount: 'sindresorhus', publisher: 'someone-new', knownAccounts: ['sindresorhus'] }
  const facts = text(npmOverviewMeta(npmPackageEntry({ ...data, manifest })))
  assert.match(facts, /<dt>Author<\/dt><dd class="bundle-origin-row"><a class=bundle-origin-link npm-account is-known href=https:\/\/www\.npmjs\.com\/~sindresorhus\s+data-tooltip=Publishes one of npm's most downloaded packages[^>]*><span>Sindre Sorhus</u)
  assert.match(facts, /<dt>Publisher<\/dt><dd class="bundle-origin-row"><a class=bundle-origin-link npm-account is-unknown [^>]*data-tooltip=Unknown publisher[^>]*><span>~someone-new</u)
})

test('a CI npm trusts to publish is named in grey where no provenance names it', () => {
  const facts = (manifest, provenanceNamesBuilder) => text(npmOverviewMeta(npmPackageEntry({ ...data, manifest }), { provenanceNamesBuilder }))
  assert.match(facts({ trustedPublisher: 'GitHub Actions' }), /<dt>Publisher<\/dt><dd class="npm-trusted-publisher">GitHub Actions<\/dd>/u)
  assert.match(facts({ trustedPublisher: 'GitHub Actions', provenance: true }, false), /<dt>Publisher<\/dt>/u, 'though npm lists provenance, where none read names it')
  assert.doesNotMatch(facts({ trustedPublisher: 'GitHub Actions', provenance: true }, true), /<dt>Publisher<\/dt>/u, 'its provenance names it')
})

test('an entry point the server found binary wears no license icon, whatever its name', () => {
  const entry = npmPackageEntry({ ...data, manifest: { main: 'LICENSE', types: 'index.d.ts' } })
  const icons = files => [...text(npmOverviewExtras(entry, null, npmPackageDetails(entry, { ...data, files }))).matchAll(/data-file-type="?([\w-]+)/gu)].map(m => m[1])
  assert.deepEqual(icons([['LICENSE', 4, null, 'sha512-x'], ['index.d.ts', 1, 'x']]), ['generic', 'ts'])
  assert.deepEqual(icons([['LICENSE', 3, 'MIT'], ['index.d.ts', 1, 'x']]), ['license', 'ts'], 'the same name as text')
})

test('a version asked for again while it is read, private or not, is read once between them; one that may be given up reads its own; another session reads it anew', async () => {
  const held = Promise.withResolvers()
  answer = (name, version) => held.promise.then(() => ({ ...data, private: true, name, version }))
  const [one, two] = [loadNpmVersion('@scope/private', '1.0.0'), loadNpmVersion('@scope/private', '1.0.0')]
  const given = loadNpmVersion('@scope/private', '1.0.0', { signal: new AbortController().signal })
  assert.equal(requests.length, 2, 'one between them, one of its own')
  held.resolve()
  assert.equal((await one).entry.integrity, (await two).entry.integrity)
  await given
  // Read, a private one not kept: read again when next asked.
  answer = (name, version) => Promise.resolve({ ...data, private: true, name, version })
  await loadNpmVersion('@scope/private', '1.0.0')
  assert.equal(requests.length, 3)
  // Asked meanwhile in another session: read anew.
  const later = Promise.withResolvers()
  answer = (name, version) => later.promise.then(() => ({ ...data, private: true, name, version }))
  const before = loadNpmVersion('@scope/private', '1.0.0')
  state.managedSession = { id: 'another', role: 'view' }
  const after = loadNpmVersion('@scope/private', '1.0.0')
  later.resolve()
  await Promise.all([before, after])
  assert.equal(requests.length, 5)
})

