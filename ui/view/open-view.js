import { state } from '#client/index.js'
import { render } from './render.js'

// The view `state` names now, drawn in place of a report: of team `teamId`, or of none.
export function showView(teamId = null) {
  state.currentManagedTeam = teamId
  state.currentManagedReport = null
  document.body.classList.remove('report-fullscreen')
  render({ animate: false })
}

// One opened by its route: the sidebar with it, and scrolled to its top.
export function showOpenedView(renderSidebar, teamId = null) {
  state.reports = []
  showView(teamId)
  renderSidebar()
  document.querySelector('#main-content')?.scrollTo({ top: 0 })
}
