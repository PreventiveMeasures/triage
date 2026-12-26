// The report's event handlers (ui/view/events.js), over stub elements: each
// click finds its handler by the one selector the element answers to.
import assert from 'node:assert/strict'
import { afterEach, beforeEach, mock, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import './_polyfills.js'
// Before the document stub: Lit would take it for a browser's.
import 'lit'
import { templateText } from './_lit.js'

const calls = []
const called = name => (...args) => { calls.push([name, ...args]) }
const callsOf = name => calls.filter(([call]) => call === name).map(([, ...args]) => args)
const none = names => Object.fromEntries(names.split(' ').map(name => [name, () => {}]))

function host() {
  const listeners = new Map()
  return {
    addEventListener: (type, listener) => { listeners.set(type, [...listeners.get(type) ?? [], listener]) },
    fire: (type, event) => { for (const listener of listeners.get(type) ?? []) listener(event) },
    querySelector: () => null,
    querySelectorAll: () => [],
  }
}
const page = host(), popup = host(), report = host()
const bodyClasses = new Set()
// What the page holds, by the selector asked for.
let onPage = {}
globalThis.document = Object.assign(page, {
  querySelector: selector => selector === '#bundle-source-overlay-slot' ? popup : onPage[selector] ?? null,
  body: { classList: { contains: name => bodyClasses.has(name), add: name => bodyClasses.add(name), remove: name => bodyClasses.delete(name) } },
})
globalThis.window = globalThis
globalThis.CSS = { escape: String }
globalThis.requestAnimationFrame = callback => setTimeout(callback, 0)

let navigates = true
const managedHistory = { active: true, navigate: route => { calls.push(['navigate', route]); return Promise.resolve(navigates) } }
mock.module('../ui/view/managed-history.js', { exports: { managedHistory, createManagedHistory() {} } })
mock.module('../ui/view/dom.js', { exports: { report, dropZone: null, sidebar: null, ...none('downloadBlob makeStackedModalError replaceReport reportSlot showReport') } })
// Each draw, with the state it drew.
mock.module('../ui/view/render.js', { exports: {
  render: () => { calls.push(['render', { ...state }]) },
  ...none('configureReportRevalidation refreshGraph2Sidebar refreshGraph2TopPkgs renderEmptyWorkspace renderTriageLoading'),
} })
mock.module('../ui/view/sidebar.js', { exports: none('ensureClientMode forceManagedMode navigateToAdminPage renderSidebar showStoredBundle') })
mock.module('../ui/view/ingest.js', { exports: {
  BUNDLE_TABS: new Set(), switchToFile: called('switchToFile'), persistLastBundle: called('persistLastBundle'),
  ...none('beginViewNavigation bundleKind currentViewGeneration goHome leaveWorkspace switchToManagedTeam switchToWorkspace switchToWorkspaceContent'),
} })
const { state } = await import('../client/state.ts')
let detailsReady = true, exportAnswer = null
mock.module('../ui/view/lazy-dialogs.js', { exports: { ...await import('../ui/view/lazy-dialogs.js'),
  openExportConfirmDialog: () => Promise.resolve(exportAnswer), openExportViewDialog: called('openExportViewDialog') } })
mock.module('../ui/view/managed-details.js', { exports: { ...await import('../ui/view/managed-details.js'), managedDetailsReady: () => Promise.resolve(detailsReady) } })
mock.module('../ui/view/toast.js', { exports: { hideToast() {}, showToast: called('showToast') } })
const { treeAnchor } = await import('../ui/view/file-counts.js')
const { renderTreeView } = await import('../ui/view/render-files.js')
await import('../ui/view/events.js')

const initial = { ...state }
beforeEach(() => {
  calls.length = 0
  bodyClasses.clear()
  onPage = {}
  navigates = true
})
afterEach(() => { Object.assign(state, initial) })

// A click on an element that is only what `selector` asks for.
function click(on, selector, dataset = {}) {
  const el = { dataset, matches: asked => asked === selector, closest: asked => asked === selector ? el : null }
  const event = { target: el, detail: 1, defaultPrevented: false, composedPath: () => [el], preventDefault() { event.defaultPrevented = true } }
  on.fire('click', event)
  return event
}

// An element on the page under `selector`, telling where it was scrolled to.
function place(selector) {
  onPage[selector] = { scrollIntoView: options => { calls.push(['scrolled', selector, options.block]) } }
}
// The frame a file is revealed in.
const frame = () => delay(5)

const managed = { serverMode: 'managed', localMode: false, currentManagedTeam: 'team-id', currentManagedReport: 'report-id',
  managedTeams: [{ id: 'team-id', slug: 'team', reports: [{ id: 'report-id', slug: 'report' }] }] }

test('the graph\'s Files button selects the file in the table, past a search hiding it', async () => {
  Object.assign(state, { currentView: 'findings', viewMode: 'graph', filesViewMode: 'table', filesSelectedFile: null, filesSearch: 'readme' })
  place('.tree-table-row.selected')
  click(report, '[data-g2-jump-file]', { g2JumpFile: 'src/a.js' })
  await frame()
  const [[drawn]] = callsOf('render')
  assert.deepEqual([drawn.currentView, drawn.filesSelectedFile, drawn.filesSearch], ['files', 'src/a.js', ''])
  assert.deepEqual(callsOf('scrolled'), [['.tree-table-row.selected', 'nearest']])
})

test('the graph\'s Files button scrolls to the file\'s card in the list, its search kept where it shows the file', async () => {
  Object.assign(state, { currentView: 'findings', viewMode: 'graph', filesViewMode: 'list', filesSearch: ' SRC ' })
  const card = `#${treeAnchor('src/a.js')}`
  place(card)
  click(report, '[data-g2-jump-file]', { g2JumpFile: 'src/a.js' })
  await frame()
  assert.deepEqual(callsOf('scrolled'), [[card, 'start']])
  assert.equal(state.filesSearch, ' SRC ')
})

test('the graph\'s Files button selects the file in managed mode before its route draws the tab', async () => {
  Object.assign(state, managed, { currentView: 'findings', viewMode: 'graph', filesViewMode: 'table', filesSelectedFile: null })
  place('.tree-table-row.selected')
  click(report, '[data-g2-jump-file]', { g2JumpFile: 'src/a.js' })
  assert.deepEqual(callsOf('navigate'), [[{ view: 'files', teamSlug: 'team', reportSlug: 'report' }]])
  assert.equal(state.filesSelectedFile, 'src/a.js')
  assert.deepEqual(callsOf('scrolled'), [], 'not until the tab is drawn')
  await frame()
  assert.deepEqual(callsOf('scrolled'), [['.tree-table-row.selected', 'nearest']])
})

for (const [mode, target] of [['table', '.tree-table-row.selected'], ['list', `#${treeAnchor('src/b.js')}`]]) {
  test(`an import's link on the Files tab's ${mode} shows that file, its fragment never followed`, async () => {
    Object.assign(state, managed, { currentView: 'files', filesViewMode: mode, filesSelectedFile: 'src/a.js', filesSearch: 'a.js' })
    const drawn = templateText(renderTreeView({ 'src/a.js': { imports: ['src/b.js', 'node:fs'] }, 'src/b.js': {} }, new Map()))
    assert.deepEqual(drawn.match(/<a [^>]*>/gu)?.map(tag => /data-tree-link=([^ >]*)/u.exec(tag)?.[1]), ['src/b.js'])
    place(target)
    const event = click(report, '[data-tree-link]', { treeLink: 'src/b.js' })
    await frame()
    // In managed mode a followed fragment leaves for the home page (managed-history.js).
    assert.equal(event.defaultPrevented, true)
    const [[shown]] = callsOf('render')
    assert.deepEqual([shown.currentView, shown.filesSelectedFile, shown.filesSearch], ['files', 'src/b.js', ''])
    assert.deepEqual(callsOf('scrolled'), [[target, mode === 'table' ? 'nearest' : 'start']])
  })
}

test('the arrow keys leave the findings behind an open source viewer popup as they are', () => {
  const arrow = () => {
    const event = { key: 'ArrowRight', target: null, defaultPrevented: false, composedPath: () => [], preventDefault() { event.defaultPrevented = true } }
    page.fire('keydown', event)
    return event.defaultPrevented
  }
  for (const view of [{ viewMode: 'kanban', kanbanPopoverGid: 'open' }, { viewMode: 'focus' }]) {
    Object.assign(state, { currentView: 'findings', bundleDetailsTab: 'overview', bundleSourceFile: 'package.json', ...view })
    assert.equal(arrow(), false, `${view.viewMode}: the popup scrolls its code`)
    state.bundleSourceFile = null
    assert.equal(arrow(), true, `${view.viewMode}: closed, they step through the findings`)
  }
})

test('a "Reported by" chip opens its report from the source viewer popup, which closes, as from the Code tab', () => {
  const viewer = { currentView: 'bundles', bundleSourceFile: 'src/a.js', bundleSourceFindingIdx: 0 }
  Object.assign(state, { ...viewer, bundleDetailsTab: 'issues' })
  click(popup, '[data-bundle-issue-report]', { bundleIssueReport: 'other.json' })
  // Drawn away first: a report that can't be read draws nothing over it.
  assert.deepEqual(calls.map(([name, drawn]) => [name, name === 'render' ? drawn.bundleSourceFile : drawn]), [['render', null], ['switchToFile', 'other.json']])
  assert.deepEqual([state.bundleSourceFile, state.bundleSourceFindingIdx], [null, null])

  Object.assign(state, { ...viewer, bundleDetailsTab: 'code' })
  click(report, '[data-bundle-issue-report]', { bundleIssueReport: 'other.json' })
  assert.deepEqual(callsOf('switchToFile'), [['other.json'], ['other.json']])
  assert.equal(state.bundleSourceFile, 'src/a.js', 'the Code tab keeps its file')
})

test('leaving a fullscreen graph leaves fullscreen, whose button goes with the graph', () => {
  const reportGraph = { currentView: 'findings', viewMode: 'graph' }
  const bundleGraph = { currentView: 'bundles', bundleDetailsTab: 'graph', selectedBundle: 'sha512-a' }
  for (const [name, view, leave] of [
    ['Findings', reportGraph, () => click(report, '[data-g2-jump-findings]', { g2JumpFindings: 'src/a.js' })],
    ['Files', reportGraph, () => click(report, '[data-g2-jump-file]', { g2JumpFile: 'src/a.js' })],
    ['another view mode', reportGraph, () => report.fire('view-mode-change', { detail: { kind: 'findings', mode: 'table' } })],
    ['a bundle\'s Findings', bundleGraph, () => click(report, '[data-g2-jump-findings]', { g2JumpFindings: 'src/a.js' })],
    ['a report chip in the popup over it', { ...bundleGraph, bundleSourceFile: 'src/a.js' }, () => click(popup, '[data-bundle-issue-report]', { bundleIssueReport: 'other.json' })],
  ]) {
    Object.assign(state, initial, view)
    bodyClasses.add('report-fullscreen')
    leave()
    assert.equal(bodyClasses.has('report-fullscreen'), false, name)
  }
  Object.assign(state, initial, reportGraph)
  bodyClasses.add('report-fullscreen')
  report.fire('view-mode-change', { detail: { kind: 'findings', mode: 'graph' } })
  assert.equal(bodyClasses.has('report-fullscreen'), true, 'the graph itself keeps it')
})

test('a bundle graph\'s Findings button opens the Issues tab', () => {
  Object.assign(state, { currentView: 'bundles', bundleDetailsTab: 'graph', selectedBundle: 'sha512-a' })
  click(report, '[data-g2-jump-findings]', { g2JumpFindings: 'src/a.js' })
  assert.equal(state.bundleDetailsTab, 'issues')
  assert.deepEqual(callsOf('persistLastBundle'), [['sha512-a', 'issues', { push: true }]])
  assert.equal(callsOf('render').length, 1)
})

test('a finding\'s Code button opens the file as published, whose line it names; a file\'s keeps the pretty-printed view', () => {
  const open = line => {
    Object.assign(state, { currentView: 'findings', bundleDetailsTab: 'overview', selectedBundle: 'sha512-a', bundleDetails: { integrity: 'sha512-a', bundle: {} },
      bundleSourcePretty: 'indented', bundleSourceLockfile: true })
    click(report, '[data-finding-code-bundle]', { findingCodeBundle: 'sha512-a', findingCodeFile: 'package.json', ...line })
    const [[drawn]] = callsOf('render').slice(-1)
    return [drawn.bundleSourceFile, drawn.bundleSourcePretty, drawn.bundleSourceLockfile]
  }
  assert.deepEqual(open({ findingCodeLine: '6' }), ['package.json', false, false])
  assert.deepEqual(open({}), ['package.json', 'indented', true])
})

test('an export says when finding details failed to load; cancelled, it says nothing', async () => {
  const answered = async (answer, ready) => {
    calls.length = 0
    exportAnswer = { fields: null, mode: 'markdown', oneSamplePerGroup: false, ...answer }
    detailsReady = ready
    page.fire('download-requested', {})
    await frame()
    return calls.map(([name]) => name)
  }
  state.reports = [{ fileName: 'a.json', groups: [] }]
  assert.deepEqual(await answered({ confirmed: false, view: false }, false), [])
  assert.deepEqual(await answered({ confirmed: true, view: false }, false), ['showToast'])
  assert.deepEqual(await answered({ confirmed: false, view: true }, false), ['showToast'])
  assert.deepEqual(await answered({ confirmed: false, view: true }, true), ['openExportViewDialog'])
})
