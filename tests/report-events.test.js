// The report's event handlers (ui/view/events.js), over stub elements: each
// click finds its handler by the one selector the element answers to.
import assert from 'node:assert/strict'
import { afterEach, beforeEach, mock, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import './_polyfills.js'
// Before the document stub: Lit would take it for a browser's.
import 'lit'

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
  place('#tree-src_a_js')
  click(report, '[data-g2-jump-file]', { g2JumpFile: 'src/a.js' })
  await frame()
  assert.deepEqual(callsOf('scrolled'), [['#tree-src_a_js', 'start']])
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
