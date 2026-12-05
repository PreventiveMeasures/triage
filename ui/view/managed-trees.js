import { state } from '#client/index.js'
import { store } from '@rray/frontend/state-management'
import { fetchTeamTrees } from './client-managed.js'
import { showToast } from './toast.js'

// A team's report trees are fetched apart, once its graph or Files shows,
// and kept on each report's entry.
let pending = null

const wantsTree = report => report._managedReportId && !report.tree && report.treeFiles > 0

export function wantsManagedTrees(reports) {
  return reports.some(wantsTree)
}

// Asks for the team's trees once per loaded reports array, then `loaded(ok)`.
// True while they are asked for; false where there are none to ask for.
// store() normalizes the array's identity, as a reactive render can wrap it.
export function loadManagedTrees(loaded) {
  const reports = store(state.reports), teamId = state.currentManagedTeam
  if (!teamId || !wantsManagedTrees(reports)) return false
  if (pending === reports) return true
  pending = reports
  // The same workspace its reports were read as: a hidden report's preview.
  const reportId = state.managedTeams.find(team => team.id === teamId)?.reports
    .find(report => report.id === state.currentManagedReport && report.visible === false)?.id ?? null
  void readTrees(reports, teamId, reportId, loaded)
  return true
}

async function readTrees(reports, teamId, reportId, loaded) {
  const trees = await fetchTeamTrees(teamId, { reportId })
  if (pending === reports) pending = null
  if (store(state.reports) !== reports || state.currentManagedTeam !== teamId) return
  if (!trees) {
    showToast('Could not load the report files. Please try again.')
    loaded(false)
    return
  }
  // One the server holds none for has none to ask for again.
  for (const report of reports.filter(wantsTree)) report.tree = trees.get(report._managedReportId) ?? {}
  loaded(true)
}
