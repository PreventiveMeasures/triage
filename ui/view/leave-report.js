// Pages opening in place of the managed report shown.
import { state } from '#client/index.js'
import { render } from './render.js'

// No report is shown any more, nor its team, unless the page opening is of one.
export function leaveReport(teamId = null) {
  state.currentManagedTeam = teamId
  state.currentManagedReport = null
  document.body.classList.remove('report-fullscreen')
}

// Shows the page opened, already in `state`, from its top.
export function showOpenedPage(renderSidebar, teamId = null) {
  leaveReport(teamId)
  state.reports = []
  render({ animate: false })
  renderSidebar()
  document.querySelector('#main-content')?.scrollTo({ top: 0 })
}
