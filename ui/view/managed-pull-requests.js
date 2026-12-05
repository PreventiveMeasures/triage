import { isManagedUiMode, state } from '#client/index.js'
import { FixCache } from '../../client/managed/pull-request-cache.js'
import { fetchFixes } from './client-managed.js'

const listeners = new Set()
const notifyAll = () => { for (const notify of listeners) notify() }

export const managedFixes = new FixCache({
  context: () => {
    const session = state.managedSession
    return isManagedUiMode() && session?.id && state.currentManagedTeam ? {
      key: JSON.stringify([session.id, session.role, session.csrfToken]),
      teamId: state.currentManagedTeam,
      reportId: state.managedTeams.find(team => team.id === state.currentManagedTeam)?.reports
        .find(report => report.id === state.currentManagedReport && report.visible === false)?.id ?? null,
      teams: state.managedTeams,
    } : null
  },
  fetchWorkspace: fetchFixes,
  changed: notifyAll,
})

export function subscribeFixes(notify) {
  listeners.add(notify)
  return () => listeners.delete(notify)
}

export function resetManagedFixes() {
  managedFixes.reset()
  notifyAll()
}

export function invalidateManagedFixes(teamId) {
  if (state.currentManagedTeam === teamId) resetManagedFixes()
}

// Warm the batch even in views that don't render the issue, asking only for
// links another client's annotation update introduced. A newly linked issue is
// asked for only where the batch lacks it; one replacing another discards the batch.
export function refreshManagedIssueMetadata(teamId, ids, previous) {
  if (state.currentManagedTeam !== teamId) return
  const issues = [...ids].map(id => ({ id, issue: state.managedIssues.get(id) }))
  if (issues.some(({ id, issue }) => previous.has(id) && issue?.url !== previous.get(id).url)) invalidateManagedFixes(teamId)
  for (const { id, issue } of issues) {
    if (issue?.url && !previous.has(id)) managedFixes.read(issue.url, { refreshIfMissing: true })
    if (issue?.autoFix && issue.autoFix !== previous.get(id)?.autoFix) managedFixes.read(issue.autoFix, { refreshIfMissing: true })
    if (issue?.duplicateOf && issue.duplicateOf !== previous.get(id)?.duplicateOf) managedFixes.read(issue.duplicateOf, { refreshIfMissing: true })
  }
  const url = issues.find(({ issue }) => issue?.url)?.issue.url
  if (url) managedFixes.read(url)
}
