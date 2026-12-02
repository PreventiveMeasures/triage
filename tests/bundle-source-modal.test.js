import assert from 'node:assert/strict'
import { beforeEach, mock, test } from 'node:test'
import './_polyfills.js'
import { Bundle } from '@exodus/stasis-core/bundle'
import { langForPath } from '../common/code-language.js'
import { createBundleMetadata, parseBundleMetadata } from '../common/bundle-metadata.js'
import { autorun } from '@rray/frontend/state-management'
import { bundleWhy } from '../ui/view/bundle-why.js'
import { buildGraph } from '../ui/view/graph/data.js'
import { buildSizeFlow, layoutSizeFlow } from '../ui/view/graph/size-flow-model.js'
import { guarded, isGuard, templates } from './_lit.js'

// Keep the real modal and bundle source rendering without unrelated page
// navigation, tooltip listeners, or asynchronous syntax highlighting.
mock.module('../ui/view/render.js', { namedExports: { render() {} } })
mock.module('../ui/view/dom.js', { namedExports: { report: null } })
mock.module('../ui/view/scan-navigation.js', { namedExports: { canScanBundle: () => false, openScan() {} } })
// Compare's own bundle is loaded in the browser; render its tabs' elements here.
mock.module('../ui/view/compare-load.js', { exports: { withCompare: template => template() } })
mock.module('../ui/view/ingest.js', { namedExports: { bundleKind: name => name.endsWith('.br') ? 'stasis' : null } })
mock.module('../ui/view/tooltip.js', { namedExports: { hideTooltip() {}, installPageTooltips() {}, installShadowTooltipListener() {}, showTooltip() {} } })
// Dialogs have separate rendering tests; capture why requests without browser-only dependencies.
const openedWhy = []
mock.module('../ui/view/lazy-dialogs.js', { exports: { ...await import('../ui/view/lazy-dialogs.js'),
  openAdvisoryDetailsDialog() {}, openNpmCompareAdvisoriesDialog() {}, openWhyDialog: props => openedWhy.push(props) } })
const highlightCalls = []
// What the highlighter answers for a text: nothing, but where a test colors it.
let highlightAs = () => null
mock.module('../ui/view/prism-highlight.js', { namedExports: { langForPath, langForTag: () => null, highlight: (content, lang) => { highlightCalls.push({ content, lang }); return Promise.resolve(highlightAs(content)) } } })
mock.module('lit/directives/repeat.js', { namedExports: { repeat: (items, key, template) => {
  assert.equal(new Set(items.map(key)).size, items.length, 'repeat keys must distinguish every rendered row')
  return items.map(template)
} } })
const { state } = await import('../client/state.ts')
const { graph2 } = await import('../ui/view/graph/state.js')
const npmPackage = await import('../ui/view/npm-package.js')
mock.module('../ui/view/npm-package.js', { namedExports: { ...npmPackage, npmVersionList: () => ({ status: 'ready', versions: [] }),
  npmCompareSource: () => ({ choices: [], options: [] }) } })
const { buildBundleGraphData, renderBundleSourceModal, renderBundlesList, renderIssuesGroupedByFile, renderNpmOpening } = await import('../ui/view/render-bundle.js')

function renderText(value) {
  if (Array.isArray(value)) return value.map(renderText).join('')
  if (isGuard(value)) return renderText(guarded(value))
  if (value?.strings) return value.strings.map((text, index) => text + renderText(value.values[index])).join('')
  return typeof value === 'string' || typeof value === 'number' ? String(value) : ''
}

beforeEach(() => {
  openedWhy.length = 0
  highlightCalls.length = 0
  state.currentView = 'findings'
  state.bundleDetailsTab = 'overview'
  state.bundleSourceFile = 'src/main.js'
  state.bundleSourceFindingIdx = null
  state.bundleOverviewFilesSort = 'name'
  state.bundleOverviewPackagesSort = 'size'
  state.bundleDetails = null
})

test('losing security access removes the advisory tab and restores Overview', t => {
  const previous = { managedSession: state.managedSession, managedTeams: state.managedTeams, currentManagedTeam: state.currentManagedTeam }
  t.after(() => Object.assign(state, previous))
  const entry = { managedId: 'bundle-id', name: 'bundle.br', integrity: 'advisory-access' }
  const team = { id: 'team', permissions: { security: true }, bundles: [{ id: entry.managedId }] }
  Object.assign(state, { managedSession: { role: 'view' }, managedTeams: [team], currentManagedTeam: team.id,
    selectedBundle: entry.integrity, bundles: [entry], bundleDetailsTab: 'advisories' })
  assert.match(renderText(renderBundlesList([entry])), /data-bundle-tab="advisories"/u)
  assert.equal(state.bundleDetailsTab, 'advisories')
  team.permissions.security = false
  const text = renderText(renderBundlesList([entry]))
  assert.doesNotMatch(text, /data-bundle-tab="advisories"|Failed to fetch advisories/u)
  assert.equal(state.bundleDetailsTab, 'overview')
})

test('npm Review tab shows where the reader reviews dependencies in some team, as their session or a team of theirs says', t => {
  const previous = { managedSession: state.managedSession, managedTeams: state.managedTeams }
  t.after(() => Object.assign(state, previous))
  const entry = { name: 'lib@1.0.0', integrity: 'npm-review-tabs', npm: { name: 'lib', version: '1.0.0' } }
  Object.assign(state, { selectedBundle: entry.integrity, bundles: [entry], bundleDetailsTab: 'review' })
  for (const [session, teams, shown] of [
    [null, [{ dependencyReview: true }], false],
    [{ role: 'admin' }, [], false],
    [{ role: 'triage' }, [{ dependencyReview: false }], false],
    [{ role: 'triage' }, [{ dependencyReview: 'true' }], false],
    [{ role: 'view' }, [{ dependencyReview: true }], true],
    [{ role: 'triage' }, [{}, { dependencyReview: true }], true],
    [{ role: 'view', publicShare: true }, [{ dependencyReview: true }], false],
    // An admin reviews in teams they aren't in, which their session says.
    [{ role: 'admin', dependencyReview: true }, [], true],
    [{ role: 'triage', dependencyReview: 'true' }, [], false],
    [{ role: 'view', publicShare: true, dependencyReview: true }, [], false],
  ]) {
    Object.assign(state, { managedSession: session, managedTeams: teams })
    assert.equal(/data-bundle-tab="review"/u.test(renderText(renderBundlesList([entry]))), shown)
  }
})

test('an npm version has a Search tab, searching its text files as a bundle\'s Search does', t => {
  const previous = { currentView: state.currentView, selectedBundle: state.selectedBundle, bundles: state.bundles, bundleDetails: state.bundleDetails,
    bundleDetailsTab: state.bundleDetailsTab, bundleSourceFile: state.bundleSourceFile, bundleSearchQuery: state.bundleSearchQuery,
    bundleSearchRegex: state.bundleSearchRegex, bundleSearchCase: state.bundleSearchCase }
  t.after(() => Object.assign(state, previous))
  const entry = { name: 'lib@1.0.0', integrity: 'npm-search-tab', npm: { name: 'lib', version: '1.0.0' } }
  const details = { ...entry, kind: 'sourcemap', json: { version: 3, sources: ['index.js', 'lib/util.js', 'logo.png'], sourcesContent: ['const needle = 1\n', 'needle()\n', null] },
    npmBinaries: new Map([['logo.png', { size: 3, digest: 'sha256-logo' }]]) }
  Object.assign(state, { currentView: 'bundles', selectedBundle: entry.integrity, bundles: [entry], bundleDetails: details, bundleDetailsTab: 'search',
    bundleSourceFile: null, bundleSearchQuery: '', bundleSearchRegex: false, bundleSearchCase: false })
  const hint = renderText(renderBundlesList([entry]))
  assert.match(hint, /data-bundle-tab="search" aria-selected=true/u, 'in its tab strip, kept open')
  assert.match(hint, /Search across every file of this version\./u)
  state.bundleSearchQuery = 'needle'
  const found = renderText(renderBundlesList([entry]))
  assert.deepEqual([...found.matchAll(/class="bundle-search-file-name mono"\s+data-bundle-view-source=(\S+)/gu)].map(m => m[1]), ['index.js', 'lib/util.js'],
    'its text files, one that isn\'t aside')
  state.bundleDetails = { ...details, json: { version: 3, sources: ['logo.png'], sourcesContent: [null] } }
  assert.match(renderText(renderBundlesList([entry])), /This version has no text files to search\./u, 'one whose files are all binary has files, none of them text')
})

test('an npm version opening shows its header at once, its version and tabs waiting for it, and its body says what opens', t => {
  const previous = { managedSession: state.managedSession, managedTeams: state.managedTeams, currentView: state.currentView, selectedBundle: state.selectedBundle,
    bundles: state.bundles, bundleDetails: state.bundleDetails, bundleDetailsTab: state.bundleDetailsTab }
  t.after(() => Object.assign(state, previous))
  Object.assign(state, { managedSession: { role: 'view' }, managedTeams: [{ dependencyReview: true }] })
  const at = (template, binding) => template.values[template.strings.findIndex(part => part.endsWith(binding))]
  const tabsOf = view => templates(view).filter(template => template.strings.some(part => part.includes('role="tab"')))
  const selectOf = view => templates(view).find(template => template.strings.some(part => part.includes('<npm-version-select')))

  const opening = renderNpmOpening({ name: 'lodash', spec: '4.18.1', tab: 'code' })
  const text = renderText(opening)
  assert.match(text, /<span class="bundles-slide-breadcrumb">\s*<button type="button" @click=>npm<\/button>/u, 'the way back to the lookup page works meanwhile')
  assert.match(text, /<div class="bundles-slide-name"[^>]*>lodash<\/div>/u)
  assert.equal(at(selectOf(opening), '.version='), '4.18.1')
  assert.equal(at(selectOf(opening), '.list='), null, 'no versions to switch to until it opens')
  assert.deepEqual(tabsOf(opening).map(tab => [at(tab, 'data-bundle-tab="'), at(tab, 'aria-selected='), at(tab, '?disabled=')]),
    [['treemap', 'false', true], ['code', 'true', true], ['search', 'false', true], ['compare', 'false', true], ['review', 'false', true], ['overview', 'false', true]],
    'the tabs it will have, the one its route names open')
  assert.match(text, /<div class=\s*\?inert= aria-busy= @click=><div class="bundles-slide-placeholder" role="status">Opening lodash@4\.18\.1…<\/div><\/div>\s*<\/div>$/u)
  const latest = renderNpmOpening({ name: 'lodash', spec: null, tab: 'overview' })
  assert.equal(at(selectOf(latest), '.version='), 'latest')
  assert.match(renderText(latest), /Opening lodash…/u)

  // Opened, it renders through the same templates, so its header stays put.
  const entry = { name: 'lodash@4.18.1', integrity: 'npm-opening', npm: { name: 'lodash', version: '4.18.1' } }
  Object.assign(state, { currentView: 'bundles', selectedBundle: entry.integrity, bundles: [entry], bundleDetails: null, bundleDetailsTab: 'code' })
  const opened = renderBundlesList([entry])
  assert.equal(templates(opened)[0].strings, templates(opening)[0].strings)
  assert.equal(selectOf(opened).strings, selectOf(opening).strings)
  assert.ok(at(selectOf(opened), '.list='), 'its versions to switch to')
  assert.deepEqual(tabsOf(opened).map(tab => [at(tab, 'data-bundle-tab="'), at(tab, '?disabled=')]),
    [['treemap', false], ['code', false], ['search', false], ['compare', false], ['review', false], ['overview', false]])
})

test('Compare and Review receive the same header chip renderer and file metadata source', t => {
  const previous = { managedSession: state.managedSession, managedTeams: state.managedTeams }
  t.after(() => Object.assign(state, previous))
  const entry = { name: 'lib@2.0.0', integrity: 'npm-shared-chips', npm: { name: 'lib', version: '2.0.0' } }
  const details = { ...entry, kind: 'sourcemap', json: { version: 3, sources: ['index.js'], sourcesContent: ['new\n'] }, sourceSizes: [] }
  Object.assign(state, { managedSession: { role: 'triage' }, managedTeams: [{ dependencyReview: true }],
    selectedBundle: entry.integrity, bundles: [entry], bundleDetails: details })
  const sourceFor = tab => {
    state.bundleDetailsTab = tab
    const result = templates(renderBundlesList([entry])).find(template => template.strings[0].includes(tab === 'review' ? '<npm-review ' : '<bundle-compare '))
    assert.ok(result)
    return result.values.find(value => typeof value?.badges === 'function')
  }
  const compare = sourceFor('compare'), review = sourceFor('review')
  assert.equal(typeof compare.badges, 'function')
  assert.equal(review.badges, compare.badges, 'new header chips automatically use the same rendering path')
  assert.equal(review.files, compare.files)
  assert.equal(review.reviewVerdictLimit, compare.reviewVerdictLimit)
})

test('managed bundles have no Issues tab, and an Issues selection restores Overview', t => {
  const previous = { serverMode: state.serverMode, localMode: state.localMode }
  t.after(() => Object.assign(state, previous))
  for (const [serverMode, localMode, shown] of [['managed', false, false], ['managed', true, true], ['standalone', true, true]]) {
    const entry = { name: 'issues.map', integrity: 'issues-tab-hash' }
    Object.assign(state, { serverMode, localMode, selectedBundle: entry.integrity, bundles: [entry], bundleDetailsTab: 'issues' })
    const text = renderText(renderBundlesList([entry]))
    assert.equal(/data-bundle-tab="issues"/u.test(text), shown)
    assert.equal(/data-bundle-tab="overview"/u.test(text), true)
    assert.equal(state.bundleDetailsTab, shown ? 'issues' : 'overview')
  }
})

test('a managed bundle without dependency packages keeps an open Advisories tab, as a link or bundle switch opens it', async t => {
  const previous = { managedSession: state.managedSession, serverMode: state.serverMode, localMode: state.localMode }
  t.after(() => Object.assign(state, previous))
  const entry = { managedId: 'own-only', name: 'own-only.br', integrity: 'sha512-own-only' }
  const full = { integrity: entry.integrity, kind: 'stasis', size: 3, bundle: new Bundle({
    modules: new Map([['.', { name: 'app', version: '1.0.0', files: { 'app.js': 'app' } }]]),
  }) }
  // Managed bundles open with their metadata already parsed: no load window keeps the tab.
  // (The entry makes it managed; details without its id leave the audit unrequested.)
  const details = parseBundleMetadata(await createBundleMetadata(full), entry.integrity)
  Object.assign(state, { serverMode: 'managed', localMode: false, managedSession: { role: 'admin' },
    selectedBundle: entry.integrity, bundles: [entry], bundleDetails: details })
  for (const [tab, shown] of [['advisories', true], ['overview', false]]) {
    state.bundleDetailsTab = tab
    assert.equal(/data-bundle-tab="advisories"/u.test(renderText(renderBundlesList([entry]))), shown)
    assert.equal(state.bundleDetailsTab, tab)
  }
})

test('switching to a sourcemap keeps the open Advisories tab', t => {
  const previous = { managedSession: state.managedSession }
  t.after(() => Object.assign(state, previous))
  const entry = { managedId: 'map-id', name: 'app.map', integrity: 'sha512-map' }
  const details = { integrity: entry.integrity, kind: 'sourcemap', json: { version: 3, sources: [] }, sourceSizes: [] }
  Object.assign(state, { managedSession: { role: 'admin' }, selectedBundle: entry.integrity, bundles: [entry], bundleDetails: details, bundleDetailsTab: 'advisories' })
  const text = renderText(renderBundlesList([entry]))
  assert.match(text, /data-bundle-tab="advisories"/u)
  assert.match(text, /Advisories are only available for stasis bundles/u)
  assert.equal(state.bundleDetailsTab, 'advisories')
})

test('without a second bundle, an open Compare tab stays rather than falling back to Overview', () => {
  const entry = { name: 'only.map', integrity: 'sha512-only' }
  Object.assign(state, { selectedBundle: entry.integrity, bundles: [entry] })
  for (const [tab, shown] of [['compare', true], ['overview', false]]) {
    state.bundleDetailsTab = tab
    assert.equal(/data-bundle-tab="compare"/u.test(renderText(renderBundlesList([entry]))), shown)
    assert.equal(state.bundleDetailsTab, tab)
  }
})

test('unattached managed bundle headers return to Manage Bundles before the bundle identity', t => {
  const previous = { serverMode: state.serverMode, localMode: state.localMode }
  const previousDocument = globalThis.document
  const document = new EventTarget()
  globalThis.document = document
  t.after(() => {
    Object.assign(state, previous)
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
  })
  const events = []
  document.addEventListener('managed-admin-navigate', event => events.push(event.detail))
  for (const [serverMode, localMode, managedId, repoId, shown] of [
    ['managed', false, 'bundle-id', null, true],
    ['managed', false, 'bundle-id', 7, false],
    ['managed', true, 'bundle-id', null, false],
    ['standalone', true, undefined, null, false],
  ]) {
    const entry = { name: 'unattached.map', integrity: 'breadcrumb-hash', managedId, repoId }
    Object.assign(state, { serverMode, localMode, selectedBundle: entry.integrity, bundles: [entry] })
    const view = renderBundlesList([entry])
    const header = renderText(view).match(/<header class="bundles-slide-bar">(.*?)<\/header>/su)[1]
    assert.equal(header.includes('bundles-slide-breadcrumb'), shown)
    if (!shown) continue
    assert.ok(header.indexOf('>Bundles</button>') < header.indexOf('bundles-slide-icon'))
    assert.match(header, /<span aria-hidden="true">&gt;<\/span>/u)
    const breadcrumb = view.values.find(value => value?.strings?.some(string => string.includes('bundles-slide-breadcrumb')))
    breadcrumb.values.find(value => typeof value === 'function')()
  }
  assert.deepEqual(events, [{ view: 'manage-bundles' }])
})

test('extensionless Stasis sources use recorded formats in tree, filtered tree, header, and modal', () => {
  const path = 'node_modules/example/bin/example'
  const content = 'const example = require("example")'
  const entry = { name: 'formats.stasis', integrity: 'sha512-format-language' }
  const bundle = Bundle.parse(new Bundle({
    modules: new Map([['node_modules/example', { name: 'example', version: '1.0.0', files: { 'bin/example': content } }]]),
    formats: new Map([[path, 'commonjs']]),
  }).serialize())
  Object.assign(state, { currentView: 'bundles', bundleDetailsTab: 'code', bundleSourceFile: path,
    bundleCodeSearchMode: 'files', selectedBundle: entry.integrity, bundles: [entry],
    bundleDetails: { kind: 'stasis', integrity: entry.integrity, size: 123, bundle } })
  for (const query of ['', 'bin/example']) {
    state.bundleCodeSearchQuery = query
    const markup = renderText(renderBundlesList([entry]))
    assert.match(markup.match(/<aside class="bundle-code-rail">(.*?)<\/aside>/su)[1], /data-file-type=js/u)
    assert.match(markup.match(/<header class="bundle-code-main-bar">(.*?)<\/header>/su)[1], /data-file-type=js/u)
    assert.match(markup, /<code class=language-javascript>/u)
  }
  assert.deepEqual(highlightCalls, [{ content, lang: 'javascript' }])
  state.currentView = 'findings'
  state.bundleDetailsTab = 'overview'
  assert.match(renderText(renderBundleSourceModal()), /<code class=language-javascript>/u)
})

test('the source popup shows loading through a cold open and metadata upgrade, then displays the file', () => {
  for (const details of [null, { metadataOnly: true }]) {
    state.bundleDetails = details
    const markup = renderText(renderBundleSourceModal())
    assert.match(markup, /aria-busy=true/u)
    assert.match(markup, /role="status">Loading source…/u)
    assert.match(markup, /src\/main\.js/u, 'keep the requested path visible while loading')
    assert.match(markup, /aria-label="Close source viewer"/u)
    assert.doesNotMatch(markup, /Source content not bundled|Failed to load source/u)
  }
  state.bundleDetails = { kind: 'sourcemap', json: { sources: ['src/main.js'], sourcesContent: ['export const ready = true'] } }
  const markup = renderText(renderBundleSourceModal())
  assert.match(markup, /aria-busy=false/u)
  assert.match(markup, /export const ready = true/u)
  assert.doesNotMatch(markup, /Loading source|Source content not bundled/u)
})

test('plain sources stay in text nodes Chromium paints, and a line too wide to lay out wraps in a block of its own', () => {
  // The source as the popup's `<code>` holds it, and its text nodes.
  const code = content => {
    state.bundleDetails = { kind: 'sourcemap', json: { sources: ['src/main.js'], sourcesContent: [content] } }
    return templates(renderBundleSourceModal()).find(t => t.strings.at(-1).includes('</code></pre>')).values.at(-1)
  }
  const textNodes = value => Array.isArray(value) ? value.flatMap(textNodes) : value?.strings ? textNodes(value.values) : [value]
  const small = 'x'.repeat(2 ** 20)
  assert.ok(code(small) === small, 'a source of up to 2^20 characters stays one text node')
  // A line past the 2^21 characters Chromium paints in one run, with an
  // emoji across the first 2^20, and a line past 2^25 / 15 characters.
  const first = 'const short = 1\n'
  const painted = `${'a'.repeat(2 ** 20 - first.length - 1)}😀${'b'.repeat(1_100_000)}\n`
  const wide = `${'c'.repeat(Math.floor(2 ** 25 / 15) + 1)}\n`
  const content = `${first}${painted}${wide}const tail = 2`
  const parts = code(content)
  const nodes = textNodes(parts)
  assert.ok(nodes.join('') === content, 'the text nodes hold the source')
  assert.ok(nodes.every(node => node.length <= 2 ** 20), 'no text node over 2^20 characters')
  assert.ok(nodes.some(node => node.startsWith('😀')), 'a surrogate pair stays in one text node')
  const blocks = parts.filter(part => typeof part !== 'string')
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].strings.join(''), '<span class="bundle-source-long-line"></span>')
  assert.ok(textNodes(blocks[0]).join('') === wide, 'the block holds the line and its line break')
  // A line of 2^25 / 15 characters fits.
  assert.ok(code(`${first}${wide.slice(1)}`).every(part => typeof part === 'string'))
})

test('plain sources show control characters as boxes, a CRLF as the line end it is', () => {
  state.bundleDetails = { kind: 'sourcemap', json: { sources: ['src/main.js'], sourcesContent: ['const a = "\u001B[0m"\r\nconst b = 1\rconst c = 2\n'] } }
  const markup = renderText(renderBundleSourceModal())
  const code = markup.slice(markup.indexOf('<code'), markup.indexOf('</code>'))
  assert.equal(code.replace(/^<code[^>]*>/u, ''),
    'const a = "<span class="code-control" data-tooltip=U+001B ESCAPE>ESC</span>[0m"\r\nconst b = 1<span class="code-control" data-tooltip=U+000D CARRIAGE RETURN>CR</span>const c = 2\n')
})

test('only a loaded bundle without the file content shows the missing-source message', () => {
  for (const sourcesContent of [[], [null]]) {
    state.bundleDetails = { kind: 'sourcemap', json: { sources: ['src/main.js'], sourcesContent } }
    const markup = renderText(renderBundleSourceModal())
    assert.match(markup, /Source content not bundled/u)
    assert.match(markup, /aria-busy=false/u)
    assert.doesNotMatch(markup, /Loading source/u)
  }
})

test('bundle read failures and failed source upgrades end loading with a distinct error', () => {
  for (const details of [{ error: 'Could not read bundle' }, { metadataOnly: true, sourceError: 'Could not fetch sources' }]) {
    state.bundleDetails = details
    const markup = renderText(renderBundleSourceModal())
    assert.match(markup, /role="status">Failed to load source:/u)
    assert.ok(markup.includes(details.error || details.sourceError))
    assert.match(markup, /aria-busy=false/u)
    assert.doesNotMatch(markup, /Loading source|Source content not bundled/u)
  }
})

test('closing during loading keeps the popup closed after sources arrive', () => {
  state.bundleSourceFile = null
  assert.equal(renderText(renderBundleSourceModal()), '')
  state.bundleDetails = { kind: 'sourcemap', json: { sources: ['src/main.js'], sourcesContent: ['ready'] } }
  assert.equal(renderText(renderBundleSourceModal()), '')
})

test('Code renders Composer and Soldeer package rows with physical tooltips alongside Cargo and npm', () => {
  const entry = { name: 'mixed.stasis', integrity: 'sha512-composer-code' }
  const bundle = Bundle.parse(new Bundle({ modules: new Map([
    ['.', { name: 'app', files: { 'index.PHP': 'own', 'views/main.phtml': 'view' } }],
    ['vendor/org/package', { name: 'org/package', version: '1.2.3', files: { 'src/main.php': 'main' } }],
    ['vendor/org/dirs', { name: 'org/dirs', version: 'dev-main', ecosystem: 'composer', files: { 'src/main.php': 'main', 'lib/helper.php': 'helper' } }],
    ['vendor/org/root', { name: 'org/root', ecosystem: 'composer', files: { 'main.php': 'main' } }],
    ['vendor/ahash', { name: 'ahash', version: '0.8.12', ecosystem: 'cargo', files: { 'src/lib.rs': 'lib' } }],
    ['dependencies/@openzeppelin-contracts-5.2.0', { name: '@openzeppelin-contracts', version: '5.2.0', ecosystem: 'soldeer', files: { 'contracts/Token.sol': 'contract Token {}' } }],
    ['node_modules/dep', { name: 'dep', version: '1.0.0', files: { 'index.js': 'dep' } }],
  ]) }).serialize())
  state.currentView = 'bundles'
  state.bundleDetailsTab = 'code'
  state.bundleSourceFile = 'index.PHP'
  state.bundleCodeSearchMode = 'files'
  state.bundleCodeSearchQuery = ''
  state.selectedBundle = entry.integrity
  state.bundles = [entry]
  state.bundleDetails = { kind: 'stasis', integrity: entry.integrity, size: 123, bundle }
  const markup = renderText(renderBundlesList([entry]))
  const rail = markup.match(/<aside class="bundle-code-rail">(.*?)<\/aside>/su)[1]
  assert.equal(rail.match(/class="bundle-code-tree-composer"/gu).length, 3, 'vendor, of Composer and Cargo packages, takes neither\'s icon')
  assert.equal(rail.match(/class="bundle-code-tree-cargo"/gu).length, 1)
  assert.equal(rail.match(/class="bundle-code-tree-npm"/gu).length, 2, 'node_modules and its package')
  const soldeerRows = rail.match(/<summary\b[^>]*>.*?<\/summary>/gsu).filter(row => row.includes('class="bundle-code-tree-soldeer"') && row.includes('bundle-code-tree-package-name'))
  assert.equal(rail.match(/class="bundle-code-tree-soldeer"/gu).length, 2, 'dependencies and its package')
  assert.equal(soldeerRows.length, 1)
  assert.match(soldeerRows[0], /class="bundle-code-tree-package-name">@openzeppelin-contracts<\/span><span class="bundle-code-tree-package-version">- 5\.2\.0<\/span>/u)
  assert.match(soldeerRows[0], /data-tooltip=dependencies\/@openzeppelin-contracts-5\.2\.0\s+data-tooltip-placement=right-start>/u)
  assert.match(rail, /data-bundle-view-source=dependencies\/@openzeppelin-contracts-5\.2\.0\/contracts\/Token\.sol/u)
  const composerRows = rail.match(/<summary\b[^>]*>.*?<\/summary>/gsu).filter(row => row.includes('class="bundle-code-tree-composer"')).join('')
  assert.match(composerRows, /class="bundle-code-tree-package-name">org\/package<\/span><span class="bundle-code-tree-package-version">- 1\.2\.3<\/span>/u)
  assert.match(composerRows, /class="bundle-code-tree-package-name">org\/dirs<\/span><span class="bundle-code-tree-package-version">- dev-main<\/span>/u)
  assert.match(composerRows, /data-tooltip=vendor\/org\/package\/src\s+data-tooltip-placement=right-start>/u)
  assert.match(composerRows, /data-tooltip=vendor\/org\/dirs\s+data-tooltip-placement=right-start>/u)
  assert.match(composerRows, /data-tooltip=vendor\/org\/root\s+data-tooltip-placement=right-start>/u)
  assert.doesNotMatch(composerRows, /data-tooltip=vendor\/org\/(?:dirs|root)\/src[\s>]/u)
  assert.equal(rail.match(/data-file-type=php/gu).length, 6)
  assert.match(rail, /data-bundle-view-source=vendor\/org\/package\/src\/main\.php/u)
})

test('Code retains the dependencies row for bundles containing only multiple Soldeer packages', () => {
  const entry = { name: 'soldeer.stasis', integrity: 'sha512-soldeer-code' }
  state.currentView = 'bundles'
  state.bundleDetailsTab = 'code'
  state.bundleCodeSearchMode = 'files'
  state.bundleCodeSearchQuery = ''
  state.selectedBundle = entry.integrity
  state.bundles = [entry]
  for (const checkout of ['', 'packages/app/']) {
    const bundle = Bundle.parse(new Bundle({ modules: new Map([
      [`${checkout}dependencies/foo-1.0.0`, { name: 'foo', version: '1.0.0', ecosystem: 'soldeer', files: { 'src/Foo.sol': 'contract Foo {}' } }],
      [`${checkout}dependencies/bar-2.0.0`, { name: 'bar', version: '2.0.0', ecosystem: 'soldeer', files: { 'src/Bar.sol': 'contract Bar {}' } }],
    ]) }).serialize())
    state.bundleSourceFile = `${checkout}dependencies/foo-1.0.0/src/Foo.sol`
    state.bundleDetails = { kind: 'stasis', integrity: entry.integrity, size: 123, bundle }
    const rail = renderText(renderBundlesList([entry])).match(/<aside class="bundle-code-rail">(.*?)<\/aside>/su)[1]
    assert.ok(rail.includes(`data-tooltip=${checkout}dependencies>`), 'keep the shared container visible in the tree')
    assert.equal(rail.match(/class="bundle-code-tree-soldeer"/gu).length, 3, 'dependencies and its two packages')
    assert.ok(rail.includes(`data-bundle-view-source=${checkout}dependencies/foo-1.0.0/src/Foo.sol`))
    assert.ok(rail.includes(`data-bundle-view-source=${checkout}dependencies/bar-2.0.0/src/Bar.sol`))
  }
})

test('Code search marks each match in its rail row and keeps far matches in view', t => {
  t.after(() => Object.assign(state, { bundleCodeSearchMode: 'files', bundleCodeSearchQuery: '' }))
  const entry = { name: 'search.stasis', integrity: 'sha512-code-search-marks' }
  const content = `const Needle = needle\n${'x'.repeat(50)} <needle>\n        indented(needle)\nnope`
  const bundle = Bundle.parse(new Bundle({ modules: new Map([
    ['node_modules/pkg', { name: 'pkg', version: '1.0.0', files: { 'index.js': content } }],
  ]) }).serialize())
  Object.assign(state, { currentView: 'bundles', bundleDetailsTab: 'code', selectedBundle: entry.integrity, bundles: [entry],
    bundleSourceFile: 'node_modules/pkg/index.js', bundleCodeSearchMode: 'code', bundleCodeSearchQuery: 'needle',
    bundleDetails: { kind: 'stasis', integrity: entry.integrity, size: 123, bundle } })
  const rail = renderText(renderBundlesList([entry])).match(/<aside class="bundle-code-rail">(.*?)<\/aside>/su)[1]
  const rows = [...rail.matchAll(/<span class="bundle-code-search-hit-text mono">(.*?)<\/span>\s*<\/button>/gsu)].map(m => m[1])
  const mark = text => `<mark class="bundle-search-mark">${text}</mark>`
  assert.deepEqual(rows, [
    `const ${mark('Needle')} = ${mark('needle')}`,
    `<span class="bundle-search-clip">…</span>${'x'.repeat(10)} <${mark('needle')}>`,
    `        indented(${mark('needle')})`,
  ])
})

test('Code and Search tab code search list own source before dependencies', t => {
  const previous = { bundleCodeSearchMode: state.bundleCodeSearchMode, bundleCodeSearchQuery: state.bundleCodeSearchQuery,
    bundleSearchQuery: state.bundleSearchQuery, bundleSearchRegex: state.bundleSearchRegex, bundleSearchCase: state.bundleSearchCase }
  t.after(() => Object.assign(state, previous))
  const entry = { name: 'order.stasis', integrity: 'sha512-own-source-first' }
  // Own code (root source and the `packages/ui` workspace) sorts after both dependencies, so path order
  // alone would list dependencies first.
  const bundle = Bundle.parse(new Bundle({ modules: new Map([
    ['.', { name: 'app', version: '1.0.0', files: { 'src/app.js': 'needle()', 'zz/own.js': 'needle' } }],
    ['packages/ui', { name: 'ui', version: '1.0.0', files: { 'index.js': 'needle' } }],
    ['node_modules/dep', { name: 'dep', version: '1.0.0', files: { 'index.js': 'needle' } }],
    ['lib/vendor/log', { name: 'log', version: '1.0.0', files: { 'needle.rs': 'needle' } }],
  ]) }).serialize())
  Object.assign(state, { currentView: 'bundles', selectedBundle: entry.integrity, bundles: [entry], bundleSourceFile: 'src/app.js',
    bundleCodeSearchMode: 'code', bundleCodeSearchQuery: 'needle', bundleSearchQuery: 'needle', bundleSearchRegex: false, bundleSearchCase: false,
    bundleDetails: { kind: 'stasis', integrity: entry.integrity, size: 123, bundle } })
  const expected = ['packages/ui/index.js', 'src/app.js', 'zz/own.js', 'lib/vendor/log/needle.rs', 'node_modules/dep/index.js']
  state.bundleDetailsTab = 'code'
  const rail = renderText(renderBundlesList([entry])).match(/<aside class="bundle-code-rail">(.*?)<\/aside>/su)[1]
  assert.deepEqual([...rail.matchAll(/class="bundle-code-search-file-name"\s+data-bundle-view-source=(\S+)/gu)].map(m => m[1]), expected)
  state.bundleDetailsTab = 'search'
  const search = renderText(renderBundlesList([entry]))
  assert.deepEqual([...search.matchAll(/class="bundle-search-file-name mono"\s+data-bundle-view-source=(\S+)/gu)].map(m => m[1]), expected)
})

test('Largest lists the rail\'s files by size, filters them by path, and stops at 1000', t => {
  t.after(() => Object.assign(state, { bundleCodeSearchMode: 'files', bundleCodeSearchQuery: '' }))
  const entry = { name: 'largest.stasis', integrity: 'sha512-largest-files' }
  const filler = Object.fromEntries(Array.from({ length: 1001 }, (_, i) => [`gen/f${String(i).padStart(4, '0')}.js`, 'x']))
  const bundle = Bundle.parse(new Bundle({ modules: new Map([
    ['.', { name: 'app', version: '1.0.0', files: { 'src/big.js': 'x'.repeat(3000), 'src/mid.js': 'x'.repeat(200), 'src/tie.js': 'x'.repeat(200), ...filler } }],
    ['node_modules/dep', { name: 'dep', version: '1.0.0', files: { 'index.js': 'x'.repeat(2500) } }],
  ]) }).serialize())
  Object.assign(state, { currentView: 'bundles', bundleDetailsTab: 'code', selectedBundle: entry.integrity, bundles: [entry],
    bundleSourceFile: 'src/mid.js', bundleCodeSearchMode: 'largest', bundleCodeSearchQuery: '',
    bundleDetails: { kind: 'stasis', integrity: entry.integrity, size: 123, bundle } })
  const rail = () => renderText(renderBundlesList([entry])).match(/<aside class="bundle-code-rail">(.*?)<\/aside>/su)[1]
  const rows = text => [...text.matchAll(/data-bundle-view-source=(\S+)/gu)].map(m => m[1])
  let text = rail()
  assert.deepEqual(rows(text).slice(0, 5), ['src/big.js', 'node_modules/dep/index.js', 'src/mid.js', 'src/tie.js', 'gen/f0000.js'], 'largest first, ties by path')
  assert.equal(rows(text).length, 1000)
  assert.match(text, /1,000 largest of 1,005 files/u)
  assert.match(text, /<span class="bundle-code-largest-size">2\.9 KiB<\/span>/u)
  assert.equal([...text.matchAll(/aria-current=true/gu)].length, 1, 'the open file is marked')
  state.bundleCodeSearchQuery = 'SRC/'
  text = rail()
  assert.deepEqual(rows(text), ['src/big.js', 'src/mid.js', 'src/tie.js'])
  assert.match(text, /3 files by size/u)
  state.bundleCodeSearchQuery = 'nothing-like-this'
  assert.match(rail(), /No files match\./u)
})

test('the source viewer marks the line a search result opened, only in that bundle and file', t => {
  t.after(() => { state.bundleSourceTargetLine = null })
  const entry = { name: 'target.stasis', integrity: 'sha512-target-line' }
  const bundle = Bundle.parse(new Bundle({ modules: new Map([
    ['.', { name: 'app', version: '1.0.0', files: { 'src/app.js': 'one\ntwo needle\nthree', 'src/other.js': 'a\nb' } }],
  ]) }).serialize())
  Object.assign(state, { currentView: 'bundles', bundleDetailsTab: 'code', selectedBundle: entry.integrity, bundles: [entry],
    bundleSourceFile: 'src/app.js', bundleDetails: { kind: 'stasis', integrity: entry.integrity, size: 123, bundle } })
  const marked = () => templates(renderBundlesList([entry]))
    .filter(part => part.strings.join('').includes('data-line='))
    .filter(part => /\bis-target\b/u.test(part.values[0])).map(part => part.values[1])
  for (const [target, lines] of [
    [{ bundle: entry.integrity, path: 'src/app.js', line: 2 }, [2]],
    [{ bundle: entry.integrity, path: 'src/other.js', line: 2 }, []],
    [{ bundle: 'sha512-another-bundle', path: 'src/app.js', line: 2 }, []],
    [null, []],
  ]) {
    state.bundleSourceTargetLine = target
    assert.deepEqual(marked(), lines, JSON.stringify(target))
  }
})

test('Code package tooltips include recorded identities and counts even while filtering', () => {
  const entry = { name: 'npm.stasis', integrity: 'sha512-package-tooltip' }
  const bundle = Bundle.parse(new Bundle({ modules: new Map([
    ['node_modules/alias', { name: 'actual-package', version: '1.2.3', files: {
      'package.json': JSON.stringify({ repository: 'org/actual-package' }), 'index.js': 'index', 'lib/helper.js': 'helper',
    } }],
  ]) }).serialize())
  Object.assign(state, { currentView: 'bundles', bundleDetailsTab: 'code', selectedBundle: entry.integrity, bundles: [entry],
    bundleSourceFile: 'node_modules/alias/index.js', bundleCodeSearchMode: 'files', bundleCodeSearchQuery: '',
    bundleDetails: { kind: 'stasis', integrity: entry.integrity, size: 123, bundle } })
  for (const query of ['', 'index.js']) {
    state.bundleCodeSearchQuery = query
    const rail = renderText(renderBundlesList([entry])).match(/<aside class="bundle-code-rail">(.*?)<\/aside>/su)[1]
    const pkg = rail.match(/<summary\b[^>]*>.*?<\/summary>/gsu).find(row => row.includes('class="bundle-code-tree-npm"') && row.includes('bundle-code-tree-package-name'))
    for (const attr of ['data-tooltip-package=actual-package', 'data-tooltip-version=1.2.3', 'data-tooltip-files=3', 'data-tooltip-repo=org/actual-package']) assert.ok(pkg.includes(attr), attr)
    assert.match(pkg, /data-tooltip=node_modules\/alias\s+data-tooltip-placement=right-start>/u)
  }
})

test('Code package tooltips show the commit a recorded repository pins, as its files do', () => {
  const entry = { name: 'commit.stasis', integrity: 'sha512-package-commit' }
  const commit = 'c'.repeat(40)
  const bundle = Bundle.parse(new Bundle({ modules: new Map([
    ['node_modules/pinned', { name: 'pinned', version: '1.0.0', repo: { github: 'org/mono', directory: 'packages/pinned', commit }, files: { 'index.js': 'pinned' } }],
    ['node_modules/manifest', { name: 'manifest', version: '1.0.0', files: { 'package.json': JSON.stringify({ repository: 'org/manifest' }), 'index.js': 'manifest' } }],
  ]) }).serialize())
  Object.assign(state, { currentView: 'bundles', bundleDetailsTab: 'code', selectedBundle: entry.integrity, bundles: [entry],
    bundleSourceFile: 'node_modules/pinned/index.js', bundleCodeSearchMode: 'files', bundleCodeSearchQuery: '',
    bundleDetails: { kind: 'stasis', integrity: entry.integrity, size: 123, bundle } })
  const html = renderText(renderBundlesList([entry]))
  const rows = html.match(/<aside class="bundle-code-rail">(.*?)<\/aside>/su)[1].match(/<summary\b[^>]*>/gsu)
  const row = name => rows.find(summary => summary.includes(`data-tooltip-package=${name}`))
  assert.ok(row('pinned').includes('data-tooltip-repo=org/mono/packages/pinned'))
  assert.ok(row('pinned').includes(`data-tooltip-commit=${commit}`), 'the package names its commit')
  assert.ok(row('manifest').includes('data-tooltip-repo=org/manifest'))
  assert.doesNotMatch(row('manifest'), /data-tooltip-commit=\S/u, 'a captured package.json pins no commit')
  const header = html.match(/<header class="bundle-code-main-bar">(.*?)<\/header>/su)[1]
  assert.ok(header.includes(`data-tooltip-commit=${commit}`), 'its file links at the same commit')
  const rail = html.match(/<aside class="bundle-code-rail">(.*?)<\/aside>/su)[1]
  const root = rail.match(/<summary\b(?:(?!<\/summary>).)*?node_modules\s*<\/span>/su)?.[0] ?? ''
  assert.match(root, /<svg class="bundle-code-tree-npm"/u, 'node_modules itself has npm\'s icon, as each package in it does')
})

test('Code file header links a file to GitHub after copy where its package or bundle names a repository', () => {
  const entry = { name: 'github.stasis', integrity: 'sha512-file-github' }
  const bundle = Bundle.parse(new Bundle({ modules: new Map([
    ['.', { name: 'app', version: '1.0.0', files: { 'src/index.js': 'app' } }],
    ['node_modules/dep', { name: 'dep', version: '1.2.3', repo: { github: 'org/mono', directory: 'packages/dep' }, files: { 'index.js': 'dep' } }],
    ['node_modules/unplaced', { name: 'unplaced', version: '1.0.0', repo: { github: 'org/unplaced' }, files: { 'index.js': 'unplaced' } }],
    ['node_modules/no-repo', { name: 'no-repo', version: '1.0.0', files: { 'index.js': 'no-repo' } }],
  ]) }).serialize())
  bundle.repo = { github: 'org/app', directory: '' }
  Object.assign(state, { currentView: 'bundles', bundleDetailsTab: 'code', selectedBundle: entry.integrity, bundles: [entry],
    bundleCodeSearchMode: 'files', bundleCodeSearchQuery: '', bundleDetails: { kind: 'stasis', integrity: entry.integrity, size: 123, bundle } })
  const header = file => {
    state.bundleSourceFile = file
    return renderText(renderBundlesList([entry])).match(/<header class="bundle-code-main-bar">(.*?)<\/header>/su)[1]
  }
  const dep = header('node_modules/dep/index.js')
  assert.match(dep, /data-copy-path=node_modules\/dep\/index\.js[^>]*>.*?<\/button>\s*<a\s+class="bundle-code-github-link"/su, 'the link follows the copy button')
  for (const attr of ['href=https://github.com/org/mono/blob/HEAD/packages/dep/index.js', 'aria-label="Open on GitHub"', 'data-tooltip=packages/dep/index.js',
    'data-tooltip-repo=org/mono', 'data-tooltip-package=dep', 'data-tooltip-ecosystem=npm', 'data-tooltip-version=1.2.3']) assert.ok(dep.includes(attr), attr)
  assert.match(dep, /<span hidden data-tooltip-package-icon><svg class="bundle-code-tree-npm"/u, 'the tooltip shows the package icon, not GitHub')
  const own = header('src/index.js')
  assert.ok(own.includes('href=https://github.com/org/app/blob/HEAD/src/index.js'))
  assert.doesNotMatch(own, /data-tooltip-package=\S|data-tooltip-package-icon/u, 'own files name no package')
  assert.ok(header('node_modules/unplaced/index.js').includes('href=https://github.com/org/unplaced/blob/HEAD/index.js'), 'an unknown directory is the root')
  assert.ok(!header('node_modules/no-repo/index.js').includes('bundle-code-github-link'), 'no repository shows no link')
})

test('Code file header offers the files importing the open one after copy and GitHub, each opening on its import\'s line', () => {
  const entry = { name: 'importers.stasis', integrity: 'sha512-code-importers' }
  const bundle = new Bundle({ repo: { github: 'org/app', commit: 'c'.repeat(40) },
    modules: new Map([['.', { name: 'app', version: '1.0.0', files: { 'src/a.js': '// a\nimport "./lib.js"\n', 'src/lib.js': 'export {}\n', 'src/entry.js': 'import "./a.js"\n' } }]]),
    entries: new Set(['src/entry.js']),
    imports: new Map([['node, import', new Map([['src/a.js', new Map([['./lib.js', 'src/lib.js']])], ['src/entry.js', new Map([['./a.js', 'src/a.js']])],
      ['outside.js', new Map([['./src/lib.js', 'src/lib.js']])]])]]) })
  Object.assign(state, { currentView: 'bundles', bundleDetailsTab: 'code', selectedBundle: entry.integrity, bundles: [entry],
    bundleCodeSearchMode: 'files', bundleCodeSearchQuery: '', bundleDetails: { kind: 'stasis', integrity: entry.integrity, size: 123, bundle } })
  const header = file => {
    state.bundleSourceFile = file
    return renderText(renderBundlesList([entry])).match(/<header class="bundle-code-main-bar">(.*?)<\/header>/su)[1]
  }
  const lib = header('src/lib.js')
  assert.match(lib, /data-copy-path=src\/lib\.js.*?class="bundle-code-github-link".*?<\/a>\s*<button type="button" class="bundle-code-importers-toggle" popovertarget="bundle-code-importers"/su,
    'after the copy button and the GitHub link')
  assert.match(lib, /aria-label=Imported by 2 files data-tooltip=Imported by 2 files>.*?<span class="bundle-code-importers-count">2<\/span>/su)
  assert.match(lib, /data-bundle-view-source=src\/a\.js data-bundle-view-line=2><svg class="source-file-icon" data-file-type=js[^]*?<\/svg><span class="bundle-code-importers-path mono">src\/a\.js<\/span>.*?\.\/lib\.js/su,
    'its file\'s icon and path, opening on the line it imports it on')
  assert.match(lib, /<span class="bundle-code-importers-item is-absent"[^>]*data-tooltip=outside\.js · not in this bundle>/u, 'one the bundle doesn\'t hold, listed')
  assert.match(header('src/entry.js'), /aria-label=Imported by no file · an entry point /u)
  state.bundleDetails = { kind: 'sourcemap', integrity: entry.integrity, size: 123, json: { version: 3, sources: ['src/lib.js'], sourcesContent: ['x'] } }
  assert.ok(!header('src/lib.js').includes('bundle-code-importers'), 'none where nothing records imports')
})

test('Code offers a managed bundle\'s minified code pretty-printed, after the wrap toggle, before the stats, which keep room for its copy\'s', () => {
  const minified = `${'var a=1;'.repeat(200)}\n`
  const sources = { 'dist/app.min.js': minified, 'src/index.js': 'export const a = 1\n' }
  const header = (entry, file) => {
    Object.assign(state, { currentView: 'bundles', bundleDetailsTab: 'code', selectedBundle: entry.integrity, bundles: [entry], bundleSourceFile: file,
      bundleCodeSearchMode: 'files', bundleCodeSearchQuery: '', bundleSourcePretty: false,
      bundleDetails: { kind: 'sourcemap', integrity: entry.integrity, size: 123, json: { version: 3, sources: Object.keys(sources), sourcesContent: Object.values(sources) } } })
    return renderText(renderBundlesList([entry])).match(/<header class="bundle-code-main-bar">(.*?)<\/header>/su)[1]
  }
  const managed = { name: 'app.map', integrity: 'sha512-pretty-managed', managedId: 'b1' }
  const offered = header(managed, 'dist/app.min.js')
  assert.match(offered, /data-bundle-source-pretty[^>]*aria-pressed=false[^>]*aria-label="Pretty-print"/su)
  assert.match(offered, /data-bundle-source-wrap.*data-bundle-source-pretty.*bundle-code-main-stats/su, 'wrap, pretty-print, then the lines and size')
  assert.match(offered, /<span class="bundle-code-main-stats"><span class="bundle-code-main-stats-room" aria-hidden="true">2 lines · 1\.6 KiB<\/span><span>2 lines · 1\.6 KiB<\/span><\/span>/u,
    'room kept for the stats as the file has them, which a copy\'s are shown in')
  const readable = header(managed, 'src/index.js')
  assert.ok(!readable.includes('data-bundle-source-pretty'), 'readable code is not offered it')
  assert.match(readable, /<span class="bundle-code-main-stats"><span>2 lines · 19 B<\/span><\/span>/u, 'nor room kept')
})

test('Code offers a lockfile in the lockfile viewer, last before the stats, which show its packages in place of its text once read', async t => {
  t.after(() => { state.bundleSourceLockfile = false })
  const integrity = 'sha512-Tpp60P6IUJDTuOq/5Z8cdskzJujfwqfOTkrwIwj7IRISpnkJnT6SyJ4PCPnGMoFjC9ddhal5KVIYtAt97ix05A=='
  const lockfile = `${JSON.stringify({ name: 'app', version: '1.0.0', lockfileVersion: 3, requires: true, packages: {
    '': { name: 'app', version: '1.0.0', dependencies: { ms: '2.0.0' } },
    'node_modules/ms': { version: '2.0.0', resolved: 'https://registry.npmjs.org/ms/-/ms-2.0.0.tgz', integrity },
  } }, null, 2)}\n`
  const sources = { 'package-lock.json': lockfile, 'broken/package-lock.json': '{\n', 'src/index.js': 'export const a = 1\n' }
  const entry = { name: 'app.map', integrity: 'sha512-lockfile-view' }
  const code = (file, on) => {
    Object.assign(state, { currentView: 'bundles', bundleDetailsTab: 'code', selectedBundle: entry.integrity, bundles: [entry], bundleSourceFile: file,
      bundleCodeSearchMode: 'files', bundleCodeSearchQuery: '', bundleSourceLockfile: on,
      bundleDetails: { kind: 'sourcemap', integrity: entry.integrity, size: 123, json: { version: 3, sources: Object.keys(sources), sourcesContent: Object.values(sources) } } })
    const text = renderText(renderBundlesList([entry]))
    return { header: text.match(/<header class="bundle-code-main-bar">(.*?)<\/header>/su)[1], body: text.match(/<div class="bundle-code-main-body">(.*)/su)[1] }
  }
  const offered = code('package-lock.json', false)
  assert.match(offered.header, /data-bundle-source-wrap.*data-bundle-source-lockfile aria-pressed=false aria-busy=\s+aria-label="View lockfile" data-tooltip=View lockfile>.*bundle-code-main-stats/su,
    'wrap, View lockfile, then the lines and size')
  assert.doesNotMatch(offered.body, /<lockfile-graph/u)
  assert.ok(!code('src/index.js', true).header.includes('data-bundle-source-lockfile'), 'other files are not offered it')

  const reading = code('package-lock.json', true)
  assert.match(reading.header, /data-bundle-source-lockfile aria-pressed=true aria-busy=true\s+aria-label="View lockfile" data-tooltip=Reading the lockfile…>/u)
  assert.doesNotMatch(reading.body, /<lockfile-graph/u, 'its text while it is read')
  await import('../ui/view/lockfile-read.js')
  await new Promise(resolve => { setTimeout(resolve, 0) })
  const read = code('package-lock.json', true)
  assert.match(read.body, /^\s*<lockfile-graph/u, 'its packages once read')
  assert.doesNotMatch(read.header, /data-bundle-source-wrap|bundle-code-issue-step/u, 'nothing of the text but its stats')
  assert.match(read.header, /data-bundle-source-lockfile aria-pressed=true aria-busy=\s.*<span class="bundle-code-main-stats"><span>21 lines · /su)

  code('broken/package-lock.json', true)
  await new Promise(resolve => { setTimeout(resolve, 0) })
  const broken = code('broken/package-lock.json', true)
  assert.match(broken.header, /data-bundle-source-lockfile aria-pressed=true aria-busy=\s+aria-label="View lockfile" data-tooltip=Couldn't read the lockfile: \S/u)
  assert.doesNotMatch(broken.body, /<lockfile-graph/u, 'its text where it can\'t be read')
})

test('a dropped lockfile opens alone, in the Code pane with no file tree or history and a close, on its packages', async t => {
  const { readDroppedLockfile } = await import('../ui/view/lockfile-drop.js')
  const { renderDroppedLockfile } = await import('../ui/view/render-bundle.js')
  t.after(() => { Object.assign(state, { bundleSourceLockfile: false, droppedLockfile: null, currentView: 'findings' }) })
  const integrity = 'sha512-Tpp60P6IUJDTuOq/5Z8cdskzJujfwqfOTkrwIwj7IRISpnkJnT6SyJ4PCPnGMoFjC9ddhal5KVIYtAt97ix05A=='
  const text = `${JSON.stringify({ name: 'app', version: '1.0.0', lockfileVersion: 3, requires: true, packages: {
    '': { name: 'app', version: '1.0.0', dependencies: { ms: '2.0.0' } },
    'node_modules/ms': { version: '2.0.0', resolved: 'https://registry.npmjs.org/ms/-/ms-2.0.0.tgz', integrity },
  } }, null, 2)}\n`
  const file = new File([text], 'package-lock (1).json')
  const dropped = await readDroppedLockfile({ lockfile: file, manifest: null }, f => f.name.replace(/ \(\d+\)(?=\.[^.]*$)/u, ''))
  Object.assign(state, { currentView: 'lockfile', droppedLockfile: dropped, bundleSourceLockfile: true, bundleSourceFile: null })
  const shown = () => renderText(renderDroppedLockfile(state.droppedLockfile))
  const reading = shown()
  assert.match(reading, /^<div class="bundle-code-view is-single-file">\s*<div class="bundle-code-main"><header class="bundle-code-main-bar">/u)
  assert.doesNotMatch(reading, /bundle-code-rail|bundle-code-splitter|data-bundle-code-history|bundle-code-terminal/u, 'no file tree, history or terminal')
  assert.match(reading, /<span class="bundle-code-main-path mono"[^>]*>package-lock\.json<\/span>/u, 'named as it was saved')
  assert.match(reading, /data-bundle-source-lockfile aria-pressed=true aria-busy=true/u, 'its packages asked for first')
  await import('../ui/view/lockfile-read.js')
  await new Promise(resolve => { setTimeout(resolve, 0) })
  const read = shown()
  assert.match(read, /<div class="bundle-code-main-body">\s*<lockfile-graph/u, 'its packages once read')
  assert.match(read, /<span class="bundle-code-main-stats"><span>21 lines · [^<]+<\/span><\/span>\s*<button type="button" class="bundle-code-close" data-dropped-lockfile-close aria-label="Close"/u,
    'a close last, after its stats')
  state.bundleSourceLockfile = false
  const asText = shown()
  assert.doesNotMatch(asText, /<lockfile-graph/u)
  assert.match(asText, /data-bundle-source-wrap.*data-bundle-source-lockfile aria-pressed=false/su, 'its text a toggle away')
})

test('Code offers JSON pretty-printed in any bundle, its toggle with a third state, folded, where that saves enough of its lines; a package.json folded only once it is', t => {
  t.after(() => { state.bundleSourcePretty = false })
  const text = `${JSON.stringify({ items: Array.from({ length: 5 }, (_, id) => ({ id, name: `item ${id}` })) })}\n`
  const entry = { name: 'app.map', integrity: 'sha512-pretty-json' }
  const code = (pretty, file = 'data.json') => {
    Object.assign(state, { currentView: 'bundles', bundleDetailsTab: 'code', selectedBundle: entry.integrity, bundles: [entry], bundleSourceFile: file,
      bundleCodeSearchMode: 'files', bundleCodeSearchQuery: '', bundleSourcePretty: pretty,
      bundleDetails: { kind: 'sourcemap', integrity: entry.integrity, size: 123, json: { version: 3, sources: ['data.json', 'package.json'], sourcesContent: [text, text] } } })
    return renderText(renderBundlesList([entry]))
  }
  assert.match(code(false), /data-bundle-source-pretty= aria-pressed=false[^>]*data-tooltip=Pretty-print>/u, 'a local bundle\'s, on next')
  const indented = code('indented')
  assert.match(indented, /data-bundle-source-pretty=folds aria-pressed=true[^>]*data-tooltip=Pretty-printed, each value on a line of its own\. Press to fold/u, 'told it folds next')
  assert.match(indented, /<span class="bundle-code-main-stats">[^]*<span>25 lines · /u, 'its copy shown, each value on a line of its own')
  const folded = code('folded')
  assert.match(folded, /data-bundle-source-pretty= aria-pressed=true[^>]*data-tooltip=Pretty-printed, what fits on a line folded onto it\./u)
  assert.match(folded, /<span class="bundle-code-main-stats">[^]*<span>10 lines · /u, 'folded, an item to a line')
  assert.match(code('indented', 'package.json'), /data-bundle-source-pretty= aria-pressed=true[^>]*data-tooltip=Pretty-printed, each value on a line of its own\. Press to show as published\./u,
    'a package.json not folded next')
  assert.match(code('folded', 'package.json'), /<span class="bundle-code-main-stats">[^]*<span>10 lines · /u, 'but folded once the toggle is')
})

test('Code colors a JSON file\'s folded copy as it is, never with its indented copy\'s colors', async t => {
  t.after(() => { state.bundleSourcePretty = false; highlightAs = () => null })
  highlightAs = content => `<span>${content}</span>`
  const text = '{"a":1,"b":[1,2]}\n'
  const entry = { name: 'app.map', integrity: 'sha512-pretty-json-colors' }
  // The code drawn: its colors where they have come, else its text.
  const code = pretty => {
    Object.assign(state, { currentView: 'bundles', bundleDetailsTab: 'code', selectedBundle: entry.integrity, bundles: [entry], bundleSourceFile: 'data.json',
      bundleCodeSearchMode: 'files', bundleCodeSearchQuery: '', bundleSourcePretty: pretty,
      bundleDetails: { kind: 'sourcemap', integrity: entry.integrity, size: 123, json: { version: 3, sources: ['data.json'], sourcesContent: [text] } } })
    const body = templates(renderBundlesList([entry])).find(template => template.strings.at(-1).includes('</code></pre>')).values.at(-1)
    return typeof body === 'string' ? body : body.values[0]
  }
  const colored = async pretty => {
    code(pretty)
    await new Promise(resolve => { setTimeout(resolve, 0) })
    return code(pretty)
  }
  const folded = '{ "a": 1, "b": [1, 2] }\n', indented = '{\n  "a": 1,\n  "b": [\n    1,\n    2\n  ]\n}\n'
  assert.equal(await colored('indented'), `<span>${indented}</span>`)
  assert.equal(code('folded'), folded, 'its text, while its own colors come')
  assert.equal(await colored('folded'), `<span>${folded}</span>`)
  assert.equal(await colored('indented'), `<span>${indented}</span>`, 'and back')
  assert.equal(await colored(false), `<span>${text}</span>`, 'the file as published, colored apart')
})

test('the source popup and the Search tab\'s source offer a managed bundle\'s minified code pretty-printed, after the wrap toggle', () => {
  const minified = `${'var a=1;'.repeat(200)}\n`
  const sources = { 'dist/app.min.js': minified, 'src/index.js': 'export const a = 1\n' }
  const managed = { name: 'app.map', integrity: 'sha512-pretty-popup', managedId: 'b2' }
  const open = (tab, file) => Object.assign(state, { currentView: tab ? 'bundles' : 'findings', bundleDetailsTab: tab ?? 'overview', selectedBundle: managed.integrity,
    bundles: [managed], bundleSourceFile: file, bundleSearchQuery: '', bundleSourcePretty: false,
    bundleDetails: { kind: 'sourcemap', integrity: managed.integrity, size: 123, json: { version: 3, sources: Object.keys(sources), sourcesContent: Object.values(sources) } } })
  const bar = markup => markup.match(/<header class="bundle-source-bar">(.*?)<\/header>/su)[1]
  for (const [where, shown] of [['popup', () => renderBundleSourceModal()], ['search', () => renderBundlesList([managed])]]) {
    open(where === 'search' ? 'search' : null, 'dist/app.min.js')
    const offered = bar(renderText(shown()))
    assert.match(offered, /data-bundle-source-wrap.*data-bundle-source-pretty[^>]*aria-pressed=false[^>]*aria-label="Pretty-print"/su, where)
    open(where === 'search' ? 'search' : null, 'src/index.js')
    assert.ok(!bar(renderText(shown())).includes('data-bundle-source-pretty'), `${where}: readable code is not offered it`)
  }
})

test('the source popup offers its file in the Code tab wherever its bundle has one to open', t => {
  const previous = { serverMode: state.serverMode, localMode: state.localMode, bundles: state.bundles, selectedBundle: state.selectedBundle }
  t.after(() => Object.assign(state, previous))
  const local = { name: 'app.map', integrity: 'sha512-open-in-code' }
  const managed = { name: 'app.map', integrity: 'sha512-open-in-code', managedId: 'b3' }
  const details = { kind: 'sourcemap', integrity: local.integrity, size: 12, json: { version: 3, sources: ['src/main.js'], sourcesContent: ['export {}\n'] } }
  const bar = markup => markup.match(/<header class="bundle-source-bar">(.*?)<\/header>/su)?.[1] ?? ''
  const offered = () => bar(renderText(renderBundleSourceModal())).includes('data-action="bundle-source-open-code"')
  for (const [serverMode, localMode, entry, view, listed, shown, why] of [
    ['standalone', true, local, 'bundles', true, true, 'over the bundle view\'s tabs, as the Treemap'],
    ['managed', false, managed, 'bundles', true, true, 'a managed bundle\'s too'],
    ['standalone', true, local, 'findings', true, true, 'a finding\'s Code, its local bundle listed'],
    ['standalone', true, local, 'files', false, false, 'a bundle the sidebar doesn\'t list has no Code tab to open'],
    ['managed', false, managed, 'findings', true, false, 'no managed route from another view'],
  ]) {
    Object.assign(state, { serverMode, localMode, currentView: view, bundleDetailsTab: 'treemap', selectedBundle: entry.integrity,
      bundles: listed ? [entry] : [], bundleSourceFile: 'src/main.js', bundleDetails: details })
    assert.equal(offered(), shown, why)
  }
  // Code and Search show the file in place, their bar without it.
  Object.assign(state, { serverMode: 'standalone', localMode: true, currentView: 'bundles', bundleDetailsTab: 'search', bundles: [local], bundleSearchQuery: '' })
  assert.equal(renderText(renderBundleSourceModal()), '')
  const search = bar(renderText(renderBundlesList([local])))
  assert.ok(search.includes('aria-label="Close source viewer"'), 'the Search tab\'s source bar')
  assert.ok(!search.includes('bundle-source-open-code'))
})

test('Code own files in a managed bundle without a stamp link to its stored repository and directory', () => {
  const bundle = Bundle.parse(new Bundle({ modules: new Map([['.', { name: 'app', version: '1.0.0', files: { 'src/index.js': 'app' } }]]) }).serialize())
  const stored = { repoId: 7, repoFullName: 'org/app', repoDirectory: 'apps/web' }
  const header = entry => {
    Object.assign(state, { currentView: 'bundles', bundleDetailsTab: 'code', selectedBundle: entry.integrity, bundles: [entry], bundleSourceFile: 'src/index.js',
      bundleCodeSearchMode: 'files', bundleCodeSearchQuery: '', bundleDetails: { kind: 'stasis', integrity: entry.integrity, size: 123, bundle } })
    return renderText(renderBundlesList([entry])).match(/<header class="bundle-code-main-bar">(.*?)<\/header>/su)[1]
  }
  const managed = header({ name: 'managed.stasis', integrity: 'sha512-managed-github', managedId: 'b1', ...stored })
  assert.ok(managed.includes('href=https://github.com/org/app/blob/HEAD/apps/web/src/index.js'), 'the stored location fills in the missing stamp')
  assert.ok(managed.includes('data-tooltip=apps/web/src/index.js'))
  assert.ok(!header({ name: 'unattached.stasis', integrity: 'sha512-unattached-github', managedId: 'b2', ...stored, repoId: null }).includes('bundle-code-github-link'), 'an unattached bundle has no stored repository')
  assert.ok(!header({ name: 'local.stasis', integrity: 'sha512-local-github', ...stored }).includes('bundle-code-github-link'), 'only managed bundles have one')
})

test('the Code file link tooltip shows cached tags only beside the repository they were cached for', () => {
  const commit = 'c'.repeat(40)
  const bundle = Bundle.parse(new Bundle({ repo: { github: 'upstream/app', commit },
    modules: new Map([['.', { name: 'app', version: '1.0.0', files: { 'src/index.js': 'app' } }]]) }).serialize())
  const details = { subject: 'Release', authorName: 'Alice', authorLogin: null, authoredAt: 1, committedAt: 2 }
  const tooltip = github => {
    const entry = { name: 'tagged.stasis', integrity: `sha512-tagged-${github}`, managedId: 'b1', repoId: 7, repoFullName: github, repoDirectory: '',
      commitInfo: { sha: commit, github, tags: ['v1.0.0'], details } }
    Object.assign(state, { currentView: 'bundles', bundleDetailsTab: 'code', selectedBundle: entry.integrity, bundles: [entry], bundleSourceFile: 'src/index.js',
      bundleCodeSearchMode: 'files', bundleCodeSearchQuery: '', bundleDetails: { kind: 'stasis', integrity: entry.integrity, size: 123, bundle } })
    const header = renderText(renderBundlesList([entry])).match(/<header class="bundle-code-main-bar">(.*?)<\/header>/su)[1]
    assert.ok(header.includes('data-tooltip-repo=upstream/app'), 'the link follows the stamp')
    return JSON.parse(header.match(/data-tooltip-commit-info=(\{.*?\})\s/su)[1])
  }
  assert.deepEqual(tooltip('upstream/app').tags, ['v1.0.0'])
  assert.deepEqual(tooltip('fork/app'), { tags: [], title: 'Release', authorName: 'Alice', authorLogin: null, date: 2 },
    'a fork\'s tags never show beside the upstream link; the commit details do')
})

test('bundle Overview displays origin links from full contents and cached managed metadata', async () => {
  const entry = { name: 'app.stasis.code.br', integrity: 'sha512-origin' }
  const commit = '0123456789abcdef'.repeat(3).slice(0, 40)
  const full = { integrity: entry.integrity, kind: 'stasis', size: 123, bundle: new Bundle({
    repo: { github: 'org/repo', directory: 'packages/app', commit }, package: { npm: { name: '@org/app', version: '1.2.3' } },
    modules: new Map([['.', { name: 'app', version: '1.2.3', files: { 'src/a.js': 'a', 'src/b.js': 'b' } }]]),
  }) }
  const cached = parseBundleMetadata(await createBundleMetadata(full), entry.integrity)
  state.selectedBundle = entry.integrity
  state.bundles = [entry]
  for (const [details, managedId] of [[full, undefined], [cached, 'managed-bundle']]) {
    state.bundleDetails = details
    const markup = renderText(renderBundlesList([{ ...entry, managedId }]))
    assert.match(markup, /<dt>GitHub<\/dt><dd class="bundle-origin-row">\s*<a class="bundle-origin-link" href=https:\/\/github\.com\/org\/repo/u)
    assert.match(markup, /<dt>npm<\/dt><dd class="bundle-origin-row">\s*<a class="bundle-origin-link" href=https:\/\/www\.npmjs\.com\/package\/@org\/app\/v\/1\.2\.3/u)
    const githubRow = markup.match(/<dt>GitHub<\/dt><dd class="bundle-origin-row">(.*?)<\/dd>/su)[1]
    assert.ok(githubRow.includes(`href=https://github.com/org/repo/tree/${commit}/packages/app/src`))
    assert.match(markup, /<dt>Prefix<\/dt><dd class="mono">src\/<\/dd>/u)
    assert.ok(githubRow.includes(`href=https://github.com/org/repo/commit/${commit}`))
    assert.match(githubRow, /<span>0123456<\/span>/u)
    assert.match(githubRow, /class="bundle-origin-link bundle-commit-link"/u)
    assert.doesNotMatch(markup, /<dt>Commit<\/dt>/u)
    assert.match(markup, /target="_blank" rel="noopener noreferrer"/u)
  }
  for (const details of [null, { ...full, integrity: 'previous' }, { ...full, error: 'broken' }, { ...full, bundle: new Bundle() }]) {
    state.bundleDetails = details
    const markup = renderText(renderBundlesList([entry]))
    assert.match(markup, /<dt>Name<\/dt><dd>app\.stasis\.code\.br<\/dd>/u)
    assert.doesNotMatch(markup, /<dt>GitHub<\/dt>|<dt>npm<\/dt>/u)
  }
})

test('a managed bundle Overview puts its cached tags after the commit and gives the commit link its details', async () => {
  const entry = { name: 'app.stasis.code.br', integrity: 'sha512-tagged', managedId: 'managed-tagged' }
  const commit = 'c'.repeat(40)
  const full = { integrity: entry.integrity, kind: 'stasis', size: 123, bundle: new Bundle({
    repo: { github: 'org/repo', commit }, modules: new Map([['.', { name: 'app', version: '1', files: { 'src/a.js': 'a' } }]]),
  }) }
  Object.assign(state, { currentView: 'bundles', bundleDetailsTab: 'overview', selectedBundle: entry.integrity, bundles: [entry],
    bundleDetails: parseBundleMetadata(await createBundleMetadata(full), entry.integrity) })
  const commitInfo = { sha: commit, github: 'org/repo', tags: ['v1.0.0'], details: { subject: 'Release', authorName: 'Alice', authorLogin: null, authoredAt: 1, committedAt: 2 } }
  const githubRow = info => renderText(renderBundlesList([{ ...entry, commitInfo: info }])).match(/<dt>GitHub<\/dt><dd class="bundle-origin-row">(.*?)<\/dd>/su)[1]
  const tagged = githubRow(commitInfo)
  assert.match(tagged, /class="bundle-origin-link bundle-commit-link"[^>]*>.*?<\/a>\s*<span class="bundle-origin-tags"><a class="bundle-origin-link bundle-tag-link" href=https:\/\/github\.com\/org\/repo\/releases\/tag\/v1\.0\.0 target="_blank" rel="noopener noreferrer">.*?<span>v1\.0\.0<\/span><\/a><\/span>/su,
    'GitHub: repository, commit, then its tags in a box of their own')
  const many = githubRow({ ...commitInfo, tags: Array.from({ length: 30 }, (_, i) => `pkg-${i}@1.0.0`) })
  assert.equal(many.match(/<span class="bundle-origin-tags">/gu).length, 1, 'many tags share one wrapping box')
  assert.equal(many.match(/bundle-tag-link/gu).length, 30)
  assert.ok(tagged.includes(`data-tooltip=${commit} data-tooltip-icon="commit" data-tooltip-commit-info=${JSON.stringify({ tags: [], title: 'Release', authorName: 'Alice', authorLogin: null, date: 2 })}`),
    'the commit link tooltip shows the details; its row shows the tags')
  for (const info of [null, { ...commitInfo, sha: 'd'.repeat(40) }]) {
    const plain = githubRow(info)
    assert.doesNotMatch(plain, /bundle-tag-link|data-tooltip-commit-info=\S/u, 'only the recorded commit takes catalog details')
    assert.match(plain, /bundle-commit-link/u)
  }
})

test('a managed bundle Overview shows its catalogue entry before its metadata arrives', () => {
  const commit = 'c'.repeat(40)
  const entry = { name: 'app.stasis.code.br', integrity: 'sha512-catalogue', managedId: 'managed-catalogue', size: 2048,
    repoId: 7, repoFullName: 'org/repo', repoDirectory: 'packages/app', summary: { files: 3, codeFiles: 2, lines: 12, commit },
    commitInfo: { sha: commit, github: 'org/repo', tags: ['v1.0.0'], details: null } }
  Object.assign(state, { currentView: 'bundles', bundleDetailsTab: 'overview', selectedBundle: entry.integrity, bundles: [entry], bundleDetails: null })
  const markup = renderText(renderBundlesList([entry]))
  const githubRow = markup.match(/<dt>GitHub<\/dt><dd class="bundle-origin-row">(.*?)<\/dd>/su)[1]
  assert.ok(githubRow.includes(`href=https://github.com/org/repo/tree/${commit}/packages/app`))
  assert.ok(githubRow.includes(`href=https://github.com/org/repo/commit/${commit}`))
  assert.ok(githubRow.includes('href=https://github.com/org/repo/releases/tag/v1.0.0'))
  assert.match(markup, /<dt>Size<\/dt><dd>2\.0 KiB<\/dd>/u)
  assert.match(markup, /<dt>Directory<\/dt><dd class="mono">\/packages\/app<\/dd>/u)
  assert.doesNotMatch(markup, /bundle-overview-files|bundles-overview-col/u, 'its files wait for the metadata')
  const unstamped = { ...entry, summary: { files: 3, codeFiles: 2, lines: 12 } }
  state.bundles = [unstamped]
  assert.doesNotMatch(renderText(renderBundlesList([unstamped])), /<dt>GitHub<\/dt>/u, 'a summary without a commit has no stamped repository to stand in for')
})

test('bundle Overview lists entries on the left and puts Size under Sources for local and managed metadata', async () => {
  const entry = { name: 'app.stasis.code.br', integrity: 'sha512-entries' }
  const full = { integrity: entry.integrity, kind: 'stasis', size: 123, bundle: new Bundle({
    entries: new Set(['src/main.js', 'src/worker.js']),
    modules: new Map([['.', { name: 'app', version: '1', files: {
      'src/main.js': 'main', 'src/worker.js': 'worker', 'src/helper.js': 'helper',
    } }]]),
  }) }
  const cached = parseBundleMetadata(await createBundleMetadata(full), entry.integrity)
  state.selectedBundle = entry.integrity
  state.bundles = [entry]
  for (const [details, managedId] of [[full, undefined], [cached, 'managed-bundle']]) {
    state.bundleDetails = details
    const markup = renderText(renderBundlesList([{ ...entry, managedId }]))
    const firstMeta = markup.match(/<dl class="bundles-detail-meta">(.*?)<\/dl>/su)[1]
    assert.match(firstMeta, /<dt>Prefix<\/dt><dd class="mono">src\/<\/dd>/u)
    const points = firstMeta.match(/<dt>Entries<\/dt><dd class="mono">(.*?)<\/dd>/su)[1]
    assert.match(points, /data-bundle-view-source=src\/main\.js>main\.js<\/button>/u)
    assert.match(points, /data-bundle-view-source=src\/worker\.js>worker\.js<\/button>/u)
    assert.doesNotMatch(points, /helper/u)
    assert.match(markup, /<dt>Sources<\/dt><dd>3<\/dd>\s*<dt>Size<\/dt><dd>123 B<\/dd>/u)
    assert.doesNotMatch(firstMeta, /<dt>Size<\/dt>/u)
  }
  // A single entry gets the singular label.
  state.bundleDetails = { ...full, bundle: new Bundle({ entries: new Set(['src/main.js']), modules: full.bundle.modules }) }
  const single = renderText(renderBundlesList([entry])).match(/<dl class="bundles-detail-meta">(.*?)<\/dl>/su)[1]
  assert.match(single, /<dt>Entry<\/dt><dd class="mono">.*data-bundle-view-source=src\/main\.js>main\.js<\/button>/su)
  assert.doesNotMatch(single, /<dt>Entries<\/dt>/u)
})

test('bundles without entry-point metadata keep their counts and Size without inventing entries', () => {
  const entry = { name: 'app.stasis.code.br', integrity: 'sha512-no-entries' }
  const legacy = Bundle.parse(JSON.stringify({ version: 0, config: { scope: 'node_modules' },
    sources: { 'node_modules/dep/a.js': 'dep' }, formats: {}, imports: {} }))
  state.selectedBundle = entry.integrity
  state.bundles = [entry]
  for (const fields of [
    { kind: 'stasis', bundle: new Bundle() },
    { kind: 'stasis', bundle: legacy },
    { kind: 'sourcemap', json: { version: 3, sources: ['src/main.js'], sourcesContent: ['main'] } },
  ]) {
    state.bundleDetails = { ...fields, integrity: entry.integrity, size: 200 }
    const markup = renderText(renderBundlesList([entry]))
    assert.doesNotMatch(markup, /<dt>Entr(?:y|ies)<\/dt>/u)
    assert.match(markup, /<dt>Sources<\/dt><dd>\d<\/dd>\s*<dt>Size<\/dt><dd>200 B<\/dd>/u)
  }
})

test('bundle Overview shows the unpacked total of every file beside Size for local and managed bundles', async () => {
  const entry = { name: 'app.stasis.code.br', integrity: 'sha512-unpacked' }
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe])
  const full = { integrity: entry.integrity, kind: 'stasis', size: 999, bundle: Bundle.parse(new Bundle({
    modules: new Map([['.', { name: 'app', version: '1', files: {
      'src/main.js': 'export default 1\n',
      'assets': JSON.stringify(['icon.svg', 'logo.png']),
      'assets/icon.svg': '<svg/>',
      'assets/logo.png': png.toString('base64'),
    } }]]),
    formats: new Map([['src/main.js', 'module'], ['assets', 'directory'], ['assets/icon.svg', 'resource'], ['assets/logo.png', 'resource:base64']]),
  }).serialize()) }
  const cached = parseBundleMetadata(await createBundleMetadata(full), entry.integrity)
  state.selectedBundle = entry.integrity
  state.bundles = [entry]
  for (const details of [full, cached]) {
    state.bundleDetails = details
    // 17 B of source, plus the 6 B SVG and the 7 B its base64 PNG decodes to.
    for (const managedId of [undefined, 'managed-bundle']) {
      assert.match(renderText(renderBundlesList([{ ...entry, managedId }])), /<dt>Size<\/dt><dd>999 B<\/dd>\s*<dt>Unpacked<\/dt><dd>30 B<\/dd>/u)
    }
  }
  // Sourcemap sources left without content have no size to add.
  const json = { version: 3, sources: ['src/a.js', 'src/b.js', 'src/missing.js'], sourcesContent: ['1234', '😀', null] }
  for (const managedId of [undefined, 'managed-map']) {
    state.bundleDetails = { integrity: entry.integrity, kind: 'sourcemap', size: 50, json }
    assert.match(renderText(renderBundlesList([{ ...entry, managedId }])), /<dt>Size<\/dt><dd>50 B<\/dd>\s*<dt>Unpacked<\/dt><dd>8 B<\/dd>/u)
    state.bundleDetails = { integrity: entry.integrity, kind: 'sourcemap', size: 50, json: { ...json, sourcesContent: [] } }
    assert.doesNotMatch(renderText(renderBundlesList([{ ...entry, managedId }])), /<dt>Unpacked<\/dt>/u)
    // Larger sizes read in KiB and MiB, as the sidebar and scan page give them.
    state.bundleDetails = { integrity: entry.integrity, kind: 'sourcemap', size: 4_827_136, json: { version: 3, sources: ['src/a.js'], sourcesContent: ['x'.repeat(2048)] } }
    assert.match(renderText(renderBundlesList([{ ...entry, managedId }])), /<dt>Size<\/dt><dd>4\.6 MiB<\/dd>\s*<dt>Unpacked<\/dt><dd>2\.0 KiB<\/dd>/u)
  }
})

test('the Overview Files header offers Name and Size ordering for local and cached managed bundles', async () => {
  const entry = { name: 'app.stasis.code.br', integrity: 'sha512-file-order' }
  const full = { integrity: entry.integrity, kind: 'stasis', size: 123, bundle: new Bundle({
    modules: new Map([['.', { name: 'app', version: '1', files: {
      'src/z.js': '123456', 'src/b.js': '123', 'src/a.js': '😀', 'src/c.js': '123',
    } }]]),
  }) }
  const cached = parseBundleMetadata(await createBundleMetadata(full), entry.integrity)
  state.selectedBundle = entry.integrity
  state.bundles = [entry]
  for (const [details, managedId] of [[full, undefined], [cached, 'managed-bundle']]) {
    state.bundleDetails = details
    for (const [sort, expected] of [
      ['name', ['a.js', 'b.js', 'c.js', 'z.js']],
      ['size', ['z.js', 'a.js', 'b.js', 'c.js']],
    ]) {
      state.bundleOverviewFilesSort = sort
      const markup = renderText(renderBundlesList([{ ...entry, managedId }]))
      const header = markup.match(/<header class="bundles-overview-col-head">\s*<span class="bundles-overview-col-title">Files (.*?)<\/header>/su)[1]
      assert.match(header, /role="group" aria-label="File order"/u)
      assert.match(header, new RegExp(`aria-pressed=${sort === 'name'}[^>]*>Name<`, 'u'))
      assert.match(header, new RegExp(`aria-pressed=${sort === 'size'}[^>]*>Size<`, 'u'))
      const files = markup.match(/<ul class="bundles-sources-list">(.*?)<\/ul>/su)[1]
      assert.deepEqual([...files.matchAll(/class="bundles-source-path"[^>]*>(.*?)<\/span>/gu)].map(match => match[1]), expected)
      assert.match(files, /data-bundle-view-source=src\/a\.js/u)
    }
  }
})

test('Overview Size ordering puts known zero-byte sourcemap files before unknown sizes', () => {
  const entry = { name: 'app.map', integrity: 'sha512-map-file-order' }
  state.selectedBundle = entry.integrity
  state.bundleDetails = { integrity: entry.integrity, kind: 'sourcemap', size: 123, json: {
    version: 3, sources: ['src/missing.js', 'src/empty.js', 'src/full.js'], sourcesContent: [null, '', 'content'],
  } }
  state.bundleOverviewFilesSort = 'size'
  const markup = renderText(renderBundlesList([entry]))
  const files = markup.match(/<ul class="bundles-sources-list">(.*?)<\/ul>/su)[1]
  assert.deepEqual([...files.matchAll(/class="bundles-source-path"[^>]*>(.*?)<\/span>/gu)].map(match => match[1]), ['full.js', 'empty.js', 'missing.js'])
})

test('the Overview Packages header sorts by total bytes or displayed name independently of Files', async () => {
  const entry = { name: 'app.stasis.code.br', integrity: 'sha512-package-order' }
  const full = { integrity: entry.integrity, kind: 'stasis', size: 123, bundle: new Bundle({
    modules: new Map([
      ['vendor/zeta', { name: 'zeta', version: '1', files: { 'a.rs': '1234', 'b.rs': '5678' } }],
      ['vendor/beta', { name: 'beta', version: '1', files: { 'a.rs': '😀' } }],
      ['vendor/aaa', { name: 'aaa', version: '1', files: { 'a.rs': 'a' } }],
      ['vendor/alpha', { name: 'alpha', version: '1', files: { 'a.rs': 'abcd' } }],
    ]),
  }) }
  const cached = parseBundleMetadata(await createBundleMetadata(full), entry.integrity)
  const sourcemap = { integrity: entry.integrity, kind: 'sourcemap', size: 123, json: {
    version: 3,
    sources: ['node_modules/zeta/a.js', 'node_modules/zeta/b.js', 'node_modules/beta/a.js', 'node_modules/aaa/a.js', 'node_modules/alpha/a.js'],
    sourcesContent: ['1234', '5678', '😀', 'a', 'abcd'],
  } }
  state.selectedBundle = entry.integrity
  state.bundles = [entry]
  for (const [details, managedId] of [[full, undefined], [cached, 'managed-bundle'], [sourcemap, undefined]]) {
    state.bundleDetails = details
    for (const [sort, expected] of [
      ['size', ['zeta', 'alpha', 'beta', 'aaa']],
      ['name', ['aaa', 'alpha', 'beta', 'zeta']],
    ]) {
      state.bundleOverviewPackagesSort = sort
      const markup = renderText(renderBundlesList([{ ...entry, managedId }]))
      const header = markup.match(/<header class="bundles-overview-col-head">\s*<span class="bundles-overview-col-title">Packages (.*?)<\/header>/su)[1]
      assert.match(header, /role="group" aria-label="Package order"/u)
      assert.match(header, new RegExp(`aria-pressed=${sort === 'name'}[^>]*>Name<`, 'u'))
      assert.match(header, new RegExp(`aria-pressed=${sort === 'size'}[^>]*>Size<`, 'u'))
      const packages = markup.match(/<ul class="bundles-dist-list">(.*?)<\/ul>/su)[1]
      assert.deepEqual([...packages.matchAll(/class="bundles-dist-pkg"[^>]*>(.*?)<\/(?:span|button)>/gu)].map(match => match[1]), expected)
      assert.equal(state.bundleOverviewFilesSort, 'name')
    }
  }
})

test('Overview and graph classify ordinary directories directly as Own source while preserving packages', async () => {
  const entry = { name: 'app.stasis.code.br', integrity: 'sha512-own-source' }
  const full = { integrity: entry.integrity, kind: 'stasis', size: 123, bundle: new Bundle({
    modules: new Map([
      ['.', { name: 'app', version: '1', files: { 'src/main.js': '1', 'lib/util.js': '2', 'index.js': '3' } }],
      ['node_modules/dep', { name: 'dep', version: '1', files: { 'index.js': '12345678' } }],
      ['packages/shared', { name: 'shared', version: '1', files: { 'index.js': '1234' } }],
    ]),
  }) }
  const cached = parseBundleMetadata(await createBundleMetadata(full), entry.integrity)
  const sourcemap = { integrity: entry.integrity, kind: 'sourcemap', size: 123, json: {
    version: 3,
    sources: ['src/main.js', 'lib/util.js', 'index.js', 'node_modules/dep/index.js', 'node_modules/shared/index.js'],
    sourcesContent: ['1', '2', '3', '12345678', '1234'],
  } }
  state.selectedBundle = entry.integrity
  state.bundles = [entry]
  for (const [details, managedId] of [[full, undefined], [cached, 'managed-bundle'], [sourcemap, undefined]]) {
    state.bundleDetails = details
    const workspace = details === sourcemap ? 'shared' : 'packages/shared'
    for (const sort of ['name', 'size']) {
      state.bundleOverviewPackagesSort = sort
      const markup = renderText(renderBundlesList([{ ...entry, managedId }]))
      assert.match(markup, /Packages <span class="bundles-overview-col-count">3<\/span>/u)
      const distribution = markup.match(/<ul class="bundles-dist-list">(.*?)<\/ul>/su)[1]
      assert.deepEqual([...distribution.matchAll(/class="bundles-dist-pkg"[^>]*>(.*?)<\/(?:span|button)>/gu)].map(match => match[1]), ['Own source', 'dep', workspace])
      assert.match(distribution, /class="bundles-dist-size">3 B<\/span>/u)
    }
    const graph = buildBundleGraphData(details)
    assert.deepEqual(new Set(graph.files.map(graph.options.pkgOf)), new Set(['__own__', 'dep', workspace]))
    assert.deepEqual(graph.ownSourceFiles, new Set(['src/main.js', 'lib/util.js', 'index.js']))
    assert.deepEqual(graph.ownSourcePackages, new Set(details === sourcemap ? ['__own__'] : ['__own__', workspace]))
  }
})

test('full and metadata-only bundle graphs preserve multiple own entry packages separately from own source', async () => {
  const full = { integrity: 'sunflower-entries', kind: 'stasis', size: 123, bundle: new Bundle({
    entries: new Set(['apps/web/index.js', 'apps/cli/index.js', 'node_modules/dep/index.js']),
    modules: new Map([
      ['.', { name: 'app', files: { 'src/helper.js': 'helper' } }],
      ['apps/web', { name: 'web', files: { 'index.js': 'web' } }],
      ['apps/cli', { name: 'cli', files: { 'index.js': 'cli' } }],
      ['packages/shared', { name: 'shared', files: { 'index.js': 'shared' } }],
      ['node_modules/dep', { name: 'dep', version: '1', files: { 'index.js': 'dep' } }],
    ]),
    imports: new Map([['node,import', new Map([
      ['apps/web/index.js', new Map([['shared', 'packages/shared/index.js']])],
      ['apps/cli/index.js', new Map([['shared', 'packages/shared/index.js']])],
      ['packages/shared/index.js', new Map([['web', 'apps/web/index.js']])],
    ])]]),
  }) }
  const cached = parseBundleMetadata(await createBundleMetadata(full), full.integrity)
  for (const details of [full, cached]) {
    const prep = buildBundleGraphData(details)
    assert.deepEqual(prep.ownSourcePackages, new Set(['__own__', 'apps/web', 'apps/cli', 'packages/shared']))
    assert.deepEqual(prep.entryPackages, new Set(['apps/web', 'apps/cli', 'dep']))
    assert.ok(prep.layerRoots.roots.includes('__own__'), 'being a traversal root alone does not make a package an entry')
  }
})

test('bundle graph metadata preserves separate physical installs after stripping display paths', async () => {
  const dirs = ['checkout/node_modules/dep', 'checkout/node_modules/parent/node_modules/dep', 'checkout/node_modules/.pnpm/dep@2.0.0/node_modules/dep']
  const full = { integrity: 'flow-package-instances', kind: 'stasis', size: 123, bundle: new Bundle({
    modules: new Map(dirs.map((dir, i) => [dir, { name: 'dep', version: i < 2 ? '1.0.0' : '2.0.0', files: { 'index.js': 'x'.repeat(i + 1), 'helper.js': 'helper' } }])),
  }) }
  const cached = parseBundleMetadata(await createBundleMetadata(full), full.integrity)
  for (const details of [full, cached]) {
    const prep = buildBundleGraphData(details)
    for (const [file, original] of prep.strippedToOrig) {
      const directory = original.slice(0, original.lastIndexOf('/'))
      assert.notEqual(file, original, 'the common checkout prefix is stripped')
      assert.equal(prep.options.pkgOf(file), 'dep')
      assert.deepEqual(prep.options.packageInfoOf(file), { directory, version: dirs.indexOf(directory) < 2 ? '1.0.0' : '2.0.0' })
    }
  }
  const sourcemap = buildBundleGraphData({ kind: 'sourcemap', integrity: 'flow-no-versions', json: { sources: ['node_modules/dep/index.js'], sourcesContent: ['x'] } })
  assert.equal(sourcemap.options.packageInfoOf('index.js'), undefined, 'do not invent a version for sourcemaps')
})

function flowFromBundle(details, packages = false) {
  const prep = buildBundleGraphData(details)
  assert.ok(prep, 'source paths without embedded contents must still open a graph')
  const graph = buildGraph(prep.treeData, prep.files, prep.ownCounts, prep.transitiveCounts,
    prep.severitySets, prep.colorSets, prep.fileFindings, prep.options)
  graph.flowEntries = prep.flowEntries
  graph.ownSourceFiles = prep.ownSourceFiles
  for (const node of graph.nodes) node.origFile = prep.strippedToOrig.get(node.file)
  return { prep, model: buildSizeFlow(graph, { packages }) }
}

test('Size flow preserves unknown sourcemap sources in full and metadata-only graphs', async t => {
  const previousLayout = graph2.bundleLayout
  t.after(() => { graph2.bundleLayout = previousLayout })
  graph2.bundleLayout = 'flow'
  for (const [content, total] of [
    [{ sourcesContent: ['abc', null, ''] }, { size: 3, missing: 1 }],
    [{ sourcesContent: ['abc'] }, { size: 3, missing: 2 }],
    [{}, { size: 0, missing: 3 }],
  ]) {
    const full = { kind: 'sourcemap', integrity: `flow-unsized-${total.missing}`, size: 123, json: {
      version: 3, sources: ['checkout/entry.js', 'checkout/node_modules/dep/index.js', 'checkout/empty.js'], ...content,
    } }
    const cached = parseBundleMetadata(await createBundleMetadata(full), full.integrity)
    for (const details of [full, cached]) { for (const packages of [false, true]) {
      const { prep, model } = flowFromBundle(details, packages)
      assert.deepEqual(prep.files, ['entry.js', 'node_modules/dep/index.js', 'empty.js'])
      assert.deepEqual(model.total, total)
      assert.equal(model.omittedFiles, 0)
      assert.equal(model.inferred, true)
      assert.equal(model.roots.length, packages ? 2 : 3)
      assert.equal(layoutSizeFlow(model).nodes.length, packages ? 2 : 3, 'even an entirely unknown-sized graph remains visible')
      if (total.missing === 1) assert.equal(prep.treeData['empty.js'].size, 0, 'an empty source has a known zero-byte size')
    } }
  }
})

test('Size flow preserves imports through unsized Stasis source while excluding resources and directories', async t => {
  const previousLayout = graph2.bundleLayout
  t.after(() => { graph2.bundleLayout = previousLayout })
  graph2.bundleLayout = 'flow'
  const full = { kind: 'stasis', integrity: 'flow-unsized-stasis', size: 123, bundle: new Bundle({
    config: { scope: 'full' }, entries: new Set(['index.js']),
    modules: new Map([
      ['.', { name: 'app', files: { 'index.js': 'app', 'missing.js': null, 'empty.js': '', 'asset.svg': '<svg/>', 'image.png': 'AQID', 'bad.bin': '%%%bad', assets: '["asset.svg"]' } }],
      ['node_modules/dep', { name: 'dep', version: '1.0.0', files: { 'index.js': 'depdep' } }],
    ]),
    formats: new Map([['missing.js', 'commonjs'], ['asset.svg', 'resource'], ['image.png', 'resource:base64'], ['bad.bin', 'resource:base64'], ['assets', 'directory']]),
    imports: new Map([['node,import', new Map([
      ['index.js', new Map(['missing.js', 'empty.js', 'asset.svg', 'image.png', 'bad.bin', 'assets'].map(file => [file, file]))],
      ['missing.js', new Map([['dep', 'node_modules/dep/index.js']])],
    ])]]),
  }) }
  const cached = parseBundleMetadata(await createBundleMetadata(full), full.integrity)
  for (const details of [full, cached]) { for (const packages of [false, true]) {
    const { prep, model } = flowFromBundle(details, packages)
    assert.deepEqual(new Set(prep.files), new Set(['index.js', 'missing.js', 'empty.js', 'node_modules/dep/index.js']))
    assert.deepEqual(prep.treeData['index.js'].imports, ['missing.js', 'empty.js'])
    assert.deepEqual(model.total, { size: 9, missing: 1 })
    assert.equal(model.omittedFiles, 0)
    assert.equal(model.files.get('missing.js').size, null)
    assert.ok(!model.files.get('missing.js').virtual, 'a source with unknown size remains a real file')
    assert.ok(model.byId.has(packages ? 'p:dep' : 'f:node_modules/dep/index.js'), 'unsized intermediates must not disconnect their dependencies')
  } }
})

test('Overview package and file sizes, and the Code file header, read in KiB from 1,024 bytes', () => {
  const entry = { name: 'sizes.stasis', integrity: 'sha512-sizes' }
  const bundle = Bundle.parse(new Bundle({ modules: new Map([
    ['.', { name: 'app', version: '1', files: { 'src/main.js': 'x' } }],
    ['node_modules/dep', { name: 'dep', version: '1', files: { 'index.js': 'y'.repeat(3000) } }],
  ]) }).serialize())
  Object.assign(state, { selectedBundle: entry.integrity, bundles: [entry], bundleDetails: { kind: 'stasis', integrity: entry.integrity, size: 123, bundle } })
  const overview = renderText(renderBundlesList([entry]))
  // 3,000 bytes is 2.93 KiB; a 1-byte file stays in bytes.
  assert.match(overview, /class="bundles-dist-size">2\.9 KiB<\/span>/u)
  assert.match(overview, /class="bundles-dist-size">1 B<\/span>/u)
  assert.match(overview, /data-tooltip="?dep: 2\.9 KiB/u)
  assert.match(overview, /class="bundles-source-size">2\.9 KiB<\/span>/u)
  Object.assign(state, { currentView: 'bundles', bundleDetailsTab: 'code', bundleSourceFile: 'node_modules/dep/index.js', bundleCodeSearchMode: 'files', bundleCodeSearchQuery: '' })
  const header = renderText(renderBundlesList([entry])).match(/<header class="bundle-code-main-bar">(.*?)<\/header>/su)[1]
  assert.match(header, /1 line · 2\.9 KiB/u)
})

test('Overview and graph retain a sourcemap package identity when its entire directory prefix is stripped', () => {
  const entry = { name: 'dep.map', integrity: 'sha512-single-dependency' }
  state.selectedBundle = entry.integrity
  state.bundleDetails = { integrity: entry.integrity, kind: 'sourcemap', size: 123, json: {
    version: 3, sources: ['node_modules/@scope/dep/index.js', 'node_modules/@scope/dep/helper.js'], sourcesContent: ['dep', 'helper'],
  } }
  const markup = renderText(renderBundlesList([entry]))
  const distribution = markup.match(/<ul class="bundles-dist-list">(.*?)<\/ul>/su)[1]
  assert.match(distribution, />@scope\/dep<\/span>/u)
  assert.doesNotMatch(distribution, /Own source/u)
  const graph = buildBundleGraphData(state.bundleDetails)
  assert.deepEqual(graph.files, ['index.js', 'helper.js'])
  assert.equal(graph.options.pkgOf('index.js'), '@scope/dep')
})

test('Overview package names preserve row grouping in why without requiring advisory access', async t => {
  const previous = { managedSession: state.managedSession, managedTeams: state.managedTeams, currentManagedTeam: state.currentManagedTeam }
  t.after(() => Object.assign(state, previous))
  const entry = { name: 'app.stasis', integrity: 'why-overview', managedId: 'bundle-id' }
  const full = { ...entry, kind: 'stasis', size: 123, bundle: new Bundle({ modules: new Map([
    ['.', { name: 'app', files: { 'index.js': 'app', 'src/index.js': 'own' } }],
    ['node_modules/dep', { name: 'dep', version: '1.0.0', files: { 'index.js': 'one' } }],
    ['node_modules/parent/node_modules/dep', { name: 'dep', version: '2.0.0', files: { 'index.js': 'two' } }],
    ['node_modules/alias', { name: 'real-name', version: '1', files: { 'index.js': 'alias' } }],
    ['vendor/dep', { name: 'dep', ecosystem: 'cargo', version: '3', files: { 'main.rs': 'cargo' } }],
    ['packages/workspace', { name: '@app/workspace', files: { 'index.js': 'workspace' } }],
    ['packages/dep', { name: 'dep', version: '1.0.0', files: { 'index.js': 'workspace dep' } }],
    ['vendor/rand', { name: 'rand', ecosystem: 'cargo', version: '0.8.0', files: { 'main.rs': 'rand' } }],
    ['vendor/rand-0.7.3', { name: 'rand', ecosystem: 'cargo', version: '0.7.3', files: { 'main.rs': 'old rand' } }],
  ]) }) }
  const cached = { ...parseBundleMetadata(await createBundleMetadata(full), entry.integrity), managedId: entry.managedId }
  Object.assign(state, { currentView: 'bundles', selectedBundle: entry.integrity, bundles: [entry],
    managedSession: { role: 'view' }, currentManagedTeam: 'team',
    managedTeams: [{ id: 'team', permissions: { security: false }, bundles: [{ id: entry.managedId }] }] })
  for (const details of [full, cached]) {
    state.bundleDetails = details
    const view = renderBundlesList([entry])
    assert.doesNotMatch(renderText(view), /data-bundle-tab="advisories"/u)
    const buttons = templates(view).filter(template => template.strings.some(s => s.includes('class="bundles-dist-pkg" aria-haspopup="dialog"')))
    assert.equal(buttons.length, 7, 'own-source rows stay text and npm versions share one package link')
    for (const button of buttons) button.values.find(value => typeof value === 'function')()
    const opened = openedWhy.splice(0)
    assert.deepEqual(opened.map(props => props.packageKey).toSorted(), ['@app/workspace', 'cargo:dep', 'cargo:rand', 'cargo:rand', 'dep', 'dep', 'real-name'])
    const expected = new Map([
      ['dep', ['node_modules/dep', 'node_modules/parent/node_modules/dep']],
      ['alias', ['node_modules/alias']], ['vendor/dep', ['vendor/dep']], ['packages/workspace', ['packages/workspace']],
      ['packages/dep', ['packages/dep']], ['vendor/rand', ['vendor/rand']], ['vendor/rand-0.7.3', ['vendor/rand-0.7.3']],
    ])
    for (const props of opened) {
      assert.equal(props.version, undefined)
      assert.equal(props.reason, undefined, 'overview uses the whole bundle')
      assert.equal(props.isCurrent(), true)
      const graph = bundleWhy(props.details, props)
      assert.deepEqual(graph.targets, expected.get(props.packageGroup), 'the popup selects exactly the installations represented by the clicked row')
    }
    const props = opened[0]
    let current
    const dispose = autorun(() => { current = props.isCurrent() })
    try {
      assert.equal(current, true, 'reactive wrappers do not invalidate the current bundle')
      for (const [key, replacement] of [['currentView', 'findings'], ['selectedBundle', 'different-bundle'],
        ['bundleDetails', null], ['currentManagedTeam', 'other-team'], ['managedSession', null], ['currentWorkspace', 'other-workspace']]) {
        const original = state[key]
        state[key] = replacement
        assert.equal(current, false, `close on ${key} change`)
        state[key] = original
        assert.equal(current, true)
      }
    } finally { dispose() }
  }
})

test('sourcemap package labels stay text when dependency metadata is unavailable', () => {
  const entry = { name: 'app.map', integrity: 'why-sourcemap' }
  Object.assign(state, { currentView: 'bundles', selectedBundle: entry.integrity, bundles: [entry], bundleDetails: {
    kind: 'sourcemap', integrity: entry.integrity, size: 10,
    json: { version: 3, sources: ['node_modules/dep/index.js'], sourcesContent: ['dep'] },
  } })
  const markup = renderText(renderBundlesList([entry]))
  assert.match(markup, /<span class="bundles-dist-pkg"[^>]*>dep<\/span>/u)
  assert.doesNotMatch(markup, /<button[^>]*class="bundles-dist-pkg"/u)
})

test('aggregate issue badges respect shared-ignore scope for the same finding id', t => {
  const id = 'shared-ignore-issue-badge'
  const previous = state.triage.get(id)
  t.after(() => previous === undefined ? state.triage.delete(id) : state.triage.set(id, previous))
  const dependency = { id, file: 'node_modules/pkg/index.js', isApp: false, severity: 'high', line: 1, description: 'Shared issue' }
  const own = { ...dependency, file: 'src/index.js' }
  const app = { ...dependency, isApp: true }
  for (const kind of ['bundle', 'package', 'repository']) {
    state.triage.set(id, { triage: 'ignored', ignoredReports: ['dependency.json'] })
    for (const finding of [dependency, own, app]) {
      const text = renderText(renderIssuesGroupedByFile(new Map([[finding.file, [finding]]]), { kind }))
      assert.match(text, /Shared issue/u, `${kind}: the issue remains visible`)
      if (finding === dependency) assert.doesNotMatch(text, /bundle-issues-finding-triage/u, `${kind}: dependency ignores are per report`)
      else assert.match(text, /triage-ignored>Ignored<\/span>/u, `${kind}: App/own shared ignore is shown`)
    }
    state.triage.set(id, { triage: 'fixed' })
    const text = renderText(renderIssuesGroupedByFile(new Map([[dependency.file, [dependency]]]), { kind }))
    assert.match(text, /triage-fixed>FIXED<\/span>/u, `${kind}: other shared statuses still apply to dependencies`)
  }
})

test('the bundle graph offers Issues when every matched finding sits outside the shown triage bucket', async t => {
  const { saveFile, deleteFile } = await import('../client/storage.js')
  const { ensureBundleFindingsIndexed } = await import('../client/bundle-finding-index.js')
  const previous = state.shownTriage
  t.after(() => { state.shownTriage = previous; graph2.bundleIssues = false })
  const file = 'src/fixed.js', hash = 'hash-graph-fixed-only', id = 'graph-fixed-only'
  const name = `${id}.json`
  await saveFile(name, JSON.stringify({ findings: [{ id, file, fileHash: hash, severity: 'high', description: 'Fixed already' }] }))
  t.after(async () => { await deleteFile(name); state.triage.delete(id) })
  await ensureBundleFindingsIndexed()
  state.triage.set(id, { triage: 'fixed' })
  const details = { kind: 'sourcemap', integrity: id, fileHashes: new Map([[file, hash]]),
    json: { version: 3, sources: [file], sourcesContent: ['source'] } }
  graph2.bundleIssues = true
  state.shownTriage = null
  const live = buildBundleGraphData(details)
  assert.equal(live.hasIssues, true, 'the Issues row (and its status filter) stays reachable')
  assert.equal(live.fileFindings.size, 0, 'the live bucket has nothing to draw')
  state.shownTriage = 'fixed'
  assert.equal([...buildBundleGraphData(details).fileFindings.values()].flat().length, 1, 'the fixed bucket draws the finding')
})

test('the bundle graph offers Issues when the selected scope has no findings but the bundle does', async t => {
  const { saveFile, deleteFile } = await import('../client/storage.js')
  const { ensureBundleFindingsIndexed } = await import('../client/bundle-finding-index.js')
  const previous = { reason: graph2.bundleReason, reasonFor: graph2.bundleReasonFor }
  t.after(() => { graph2.bundleReason = previous.reason; graph2.bundleReasonFor = previous.reasonFor; graph2.bundleIssues = false })
  const hash = 'hash-graph-other-scope', id = 'graph-other-scope'
  const name = `${id}.json`
  await saveFile(name, JSON.stringify({ findings: [{ id, file: 'src/build.js', fileHash: hash, severity: 'high', description: 'Only in the build scope' }] }))
  t.after(async () => { await deleteFile(name) })
  await ensureBundleFindingsIndexed()
  const bundle = Bundle.parse(new Bundle({
    modules: new Map([['.', { name: 'app', version: '1.0.0', files: { 'src/run.js': 'run()', 'src/build.js': 'build()' } }]]),
    reason: { run: ['src/run.js'], build: ['src/build.js'] },
  }).serialize())
  const details = { kind: 'stasis', integrity: id, bundle, fileHashes: new Map([['src/run.js', 'hash-graph-run-scope'], ['src/build.js', hash]]) }
  graph2.bundleReasonFor = id
  for (const issues of [false, true]) {
    graph2.bundleIssues = issues
    graph2.bundleReason = 'reason:run'
    const scoped = buildBundleGraphData(details)
    assert.equal(graph2.bundleReason, 'reason:run', 'the run scope stays selected')
    assert.deepEqual(scoped.files, ['run.js'], 'only the run scope is drawn (display prefix stripped)')
    assert.equal(scoped.hasIssues, true, `Issues ${issues ? 'on' : 'off'}: the switch stays while the scope has no findings`)
    assert.equal(scoped.fileFindings.size, 0, 'nothing in the run scope to draw')
  }
})

test('the bundle graph filters by an entry point in place of a reason', t => {
  const previous = { bundleReason: graph2.bundleReason, bundleReasonFor: graph2.bundleReasonFor }
  t.after(() => { Object.assign(graph2, previous) })
  const files = ['a', 'b', 'shared', 'only-b'].map(name => `src/${name}.js`)
  const details = { kind: 'stasis', integrity: 'graph-entry-scope', bundle: Bundle.parse(new Bundle({
    modules: new Map([['.', { name: 'app', version: '1.0.0', files: Object.fromEntries(files.map(path => [path, `${path}()`])) }]]),
    entries: new Set(['src/a.js', 'src/b.js']),
    imports: new Map([['default', new Map([
      ['src/a.js', new Map([['./shared', 'src/shared.js']])],
      ['src/b.js', new Map([['./shared', 'src/shared.js'], ['./only-b', 'src/only-b.js']])],
    ])]]),
  }).serialize()) }
  Object.assign(graph2, { bundleReasonFor: details.integrity, bundleReason: 'entry:src/a.js' })
  const scoped = buildBundleGraphData(details)
  assert.deepEqual(scoped.files, ['a.js', 'shared.js'], 'the files the entry point reaches (display prefix stripped)')
  assert.deepEqual(scoped.reasons, [{ id: 'entry:src/a.js', label: 'src/a.js' }, { id: 'entry:src/b.js', label: 'src/b.js' }])
  assert.equal(buildBundleGraphData(details).files, scoped.files, 'an unchanged scope hands the canvas the same files')
  graph2.bundleReason = 'entry:src/shared.js'
  assert.equal(buildBundleGraphData(details).files.length, files.length, 'a file that is no entry point filters nothing')
  assert.equal(graph2.bundleReason, null)
})

test('same-ID App and dependency findings remain selectable in package and bundle triage views', async t => {
  const { saveFile, deleteFile } = await import('../client/storage.js')
  const { ensureBundleFindingsIndexed, findingsForFileHash } = await import('../client/bundle-finding-index.js')
  const { renderPackagesView } = await import('../ui/view/render-packages.js')
  const previous = { shownTriage: state.shownTriage, selectedPackage: state.selectedPackage }
  t.after(() => { Object.assign(state, previous); graph2.bundleIssues = false })
  state.selectedPackage = null
  for (const reverse of [false, true]) {
    const pkg = `aggregate-scope-${reverse}`
    const file = `node_modules/${pkg}/a.js`, hash = `hash-${pkg}`
    const dep = { id: pkg, file, fileHash: hash, isApp: false, severity: 'high', description: 'Scope regression',
      package: { npm: { name: pkg, version: '1.0.0' } } }
    const app = { ...dep, isApp: true }
    const name = `${pkg}.json`
    await saveFile(name, JSON.stringify({ findings: reverse ? [dep, app] : [app, dep] }))
    t.after(async () => { await deleteFile(name); state.triage.delete(pkg) })
    await ensureBundleFindingsIndexed()
    state.triage.set(pkg, { triage: 'ignored' })
    const details = { kind: 'sourcemap', integrity: pkg, fileHashes: new Map([[file, hash]]),
      json: { version: 3, sources: [file], sourcesContent: ['source'] } }
    for (const triage of [null, 'ignored']) {
      state.shownTriage = triage
      assert.ok(renderText(renderPackagesView()).includes(`data-select-package=${pkg}`), `package remains visible in ${triage ?? 'live'}`)
      graph2.bundleIssues = false
      const hidden = buildBundleGraphData(details)
      assert.equal(hidden.hasIssues, true, 'matched findings offer the Issues switch')
      assert.equal(hidden.fileFindings.size, 0, 'findings stay off the graph until Issues is on')
      graph2.bundleIssues = true
      const graph = buildBundleGraphData(details)
      assert.equal([...graph.fileFindings.values()].flat().length, 1, `graph keeps the matching scope in ${triage ?? 'live'}`)
    }
    const markup = renderText(renderIssuesGroupedByFile(new Map([[file, findingsForFileHash(hash)]]), { kind: 'package', bucketKey: pkg }))
    assert.equal((markup.match(/class="bundle-issues-finding"/gu) ?? []).length, 2)
    assert.equal((markup.match(/triage-ignored>Ignored/gu) ?? []).length, 1)
  }
})

// Each `guard` a render holds, its dependencies by where it stands: the
// source gutter's, or the Code rail's tree.
function guardedParts(value) {
  const found = new Map()
  for (const part of templates(value)) {
    for (const held of part.values) {
      if (!Array.isArray(held?.values?.[0]) || typeof held.values[1] !== 'function') continue
      const where = part.strings.join('')
      found.set(where.includes('bundle-source-lineno-col') ? 'gutter' : where.includes('bundle-code-rail-body') ? 'tree' : where, held.values[0])
    }
  }
  return found
}
// Whether Lit's guard keeps what it drew: the same dependencies, each one.
const kept = (before, after) => before.length === after.length && before.every((dependency, i) => dependency === after[i])

test('the Code tab draws its gutter and tree again only where what they show changed', t => {
  t.after(() => Object.assign(state, { bundleSourceTargetLine: null, bundleSourceFindingIdx: null, bundleCodeSearchMode: 'files', bundleCodeSearchQuery: '' }))
  const entry = { name: 'guard.stasis', integrity: 'sha512-guarded-views' }
  const bundle = Bundle.parse(new Bundle({ modules: new Map([
    ['.', { name: 'app', version: '1.0.0', files: { 'src/app.js': 'one\ntwo\nthree', 'src/other.js': 'a\nb\nc', 'lib/long.js': 'a\nb\nc\nd' } }],
  ]) }).serialize())
  Object.assign(state, { currentView: 'bundles', bundleDetailsTab: 'code', selectedBundle: entry.integrity, bundles: [entry],
    bundleSourceFile: 'src/app.js', bundleCodeSearchMode: 'files', bundleCodeSearchQuery: '', bundleSourceTargetLine: null, bundleSourceFindingIdx: null,
    bundleDetails: { kind: 'stasis', integrity: entry.integrity, size: 123, bundle } })
  const first = guardedParts(renderBundlesList([entry]))
  assert.deepEqual([...first.keys()].toSorted(), ['gutter', 'tree'])
  let next = guardedParts(renderBundlesList([entry]))
  assert.ok(kept(first.get('gutter'), next.get('gutter')), 'nothing changed: the gutter stays')
  assert.ok(kept(first.get('tree'), next.get('tree')), 'nothing changed: the tree stays')
  state.bundleSourceTargetLine = { bundle: entry.integrity, path: 'src/app.js', line: 2 }
  next = guardedParts(renderBundlesList([entry]))
  assert.ok(!kept(first.get('gutter'), next.get('gutter')), 'a line marked draws the gutter again')
  assert.ok(kept(first.get('tree'), next.get('tree')), 'the tree shows no line')
  state.bundleSourceTargetLine = null
  state.bundleSourceFile = 'src/other.js'
  next = guardedParts(renderBundlesList([entry]))
  assert.ok(kept(first.get('gutter'), next.get('gutter')), 'as many lines, none marked: the gutter is the same')
  assert.ok(!kept(first.get('tree'), next.get('tree')), 'another file open draws the tree again')
  state.bundleSourceFile = 'lib/long.js'
  assert.ok(!kept(first.get('gutter'), guardedParts(renderBundlesList([entry])).get('gutter')), 'more lines draw the gutter again')
  state.bundleCodeSearchQuery = 'other'
  const filtered = guardedParts(renderBundlesList([entry])).get('tree')
  assert.ok(kept(filtered, guardedParts(renderBundlesList([entry])).get('tree')), 'the same filter keeps its tree')
  state.bundleCodeSearchQuery = 'app'
  assert.ok(!kept(filtered, guardedParts(renderBundlesList([entry])).get('tree')), 'another filter draws the tree again')
})

test('Code search lists its first files\' first hits where the bundle search stopped short of them', t => {
  t.after(() => Object.assign(state, { bundleCodeSearchMode: 'files', bundleCodeSearchQuery: '' }))
  const entry = { name: 'capped.stasis', integrity: 'sha512-code-search-capped' }
  const bundle = Bundle.parse(new Bundle({ modules: new Map([
    ['.', { name: 'app', version: '1.0.0', files: { 'src/a.js': Array.from({ length: 6000 }, () => 'needle').join('\n'), 'src/b.js': 'needle\nneedle' } }],
  ]) }).serialize())
  Object.assign(state, { currentView: 'bundles', bundleDetailsTab: 'code', selectedBundle: entry.integrity, bundles: [entry],
    bundleSourceFile: 'src/b.js', bundleCodeSearchMode: 'code', bundleCodeSearchQuery: 'needle',
    bundleDetails: { kind: 'stasis', integrity: entry.integrity, size: 123, bundle } })
  for (let i = 0; i < 2; i++) {
    const rail = renderText(renderBundlesList([entry])).match(/<aside class="bundle-code-rail">(.*?)<\/aside>/su)[1]
    assert.match(rail, /22 hits in 2 files/u)
  }
})

test('the Overview orders its files again when their sizes change', () => {
  const entry = { name: 'sizes.map', integrity: 'sha512-map-sizes-change' }
  state.selectedBundle = entry.integrity
  state.bundleDetails = { integrity: entry.integrity, kind: 'sourcemap', size: 123, sourceSizes: [1, 3, 2], json: {
    version: 3, sources: ['src/a.js', 'src/b.js', 'src/c.js'], sourcesContent: ['a', 'b', 'c'],
  } }
  state.bundleOverviewFilesSort = 'size'
  const files = () => [...renderText(renderBundlesList([entry])).match(/<ul class="bundles-sources-list">(.*?)<\/ul>/su)[1]
    .matchAll(/class="bundles-source-path"[^>]*>(.*?)<\/span>/gu)].map(match => match[1])
  assert.deepEqual(files(), ['b.js', 'c.js', 'a.js'])
  state.bundleDetails.sourceSizes = [3, 1, 2]
  assert.deepEqual(files(), ['a.js', 'c.js', 'b.js'])
  state.bundleOverviewFilesSort = 'name'
  assert.deepEqual(files(), ['a.js', 'b.js', 'c.js'])
})

test('the bundle graph hands the canvas the same files while neither its reason nor its focus changes', t => {
  t.after(() => { graph2.focusedPkg = null })
  graph2.focusedPkg = null
  const details = { integrity: 'sha512-graph-files-kept', kind: 'stasis', size: 1, bundle: new Bundle({ modules: new Map([
    ['.', { name: 'app', version: '1.0.0', files: { 'src/a.js': 'a', 'src/b.js': 'b' } }],
    ['node_modules/dep', { name: 'dep', version: '1.0.0', files: { 'index.js': 'dep' } }],
  ]) }) }
  const all = buildBundleGraphData(details).files
  assert.equal(buildBundleGraphData(details).files, all)
  graph2.focusedPkg = 'dep'
  const focused = buildBundleGraphData(details).files
  assert.deepEqual(focused, ['node_modules/dep/index.js'])
  assert.equal(buildBundleGraphData(details).files, focused)
  graph2.focusedPkg = null
  assert.equal(buildBundleGraphData(details).files, all)
})
