import { state } from '#client/index.js'
import { selectBundle } from './bundle-load.js'
import { cleanupGraph2 } from './graph/state.js'
import { render } from './render.js'

// The view `state` names now, drawn in place of a report: of team `teamId`, or of none.
export function showView(teamId = null) {
  state.currentManagedTeam = teamId
  state.currentManagedReport = null
  document.body.classList.remove('report-fullscreen')
  render()
}

// One opened by its route: the sidebar with it, and scrolled to its top.
export function showOpenedView(renderSidebar, teamId = null) {
  state.reports = []
  showView(teamId)
  renderSidebar()
  document.querySelector('#main-content')?.scrollTo({ top: 0 })
}

// An entry its route opens in the bundles view, on `tab`: at the file and lines `route` names,
// compared as `compare` says (state.bundleCompare), its `details` null until read.
export function showOpenedEntry(entry, { entries = [entry], tab, route: { file, filePath, line, endLine }, compare, details, teamId, renderSidebar }) {
  cleanupGraph2()
  state.bundles = entries
  // First, as it clears what is set below.
  selectBundle(entry.integrity, tab)
  if (tab === 'code' && file != null) {
    state.bundleCodeFileRequest = { bundle: entry.integrity, file, ...(line == null ? {} : { line }), ...(endLine == null ? {} : { endLine }) }
  } else if (tab === 'code' && typeof filePath === 'string') {
    state.bundleCodeFileRequest = { bundle: entry.integrity, path: filePath }
  }
  if (compare) state.bundleCompare = compare
  state.bundleDetails = details
  showOpenedView(renderSidebar, teamId)
}
