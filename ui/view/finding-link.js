// Per-finding deep links, the headless half (state only, testable without a
// browser). A link carries a finding's identity, never contents or credentials.
import { buildFindingUrl, isLinkableFindingId, isManagedUiMode, knownLinkHint, state, workspacesHoldingReport } from '#client/index.js'
import { managedRouteForIds, managedRoutePath } from '../../common/managed/routes.js'
import { applyFilters, matchesConfirmed, resetFilters, shouldLockConfirmed } from './filters.js'
import { getMergedGroups, getShownGroups, groupKey, groupState, linkableGroups, sortTabs, tabKey } from './group.js'
import { configureRevalidation, isRuledOut } from './format.js'
import { cleanupGraph2 } from './graph/state.js'

// Null for a session-local id, which the next load would hand out again.
// Hints are read synchronously: the clipboard write in the click handler must
// not follow an await, and a miss leaves the receiver's scan to find it.
export function findingLinkFor(finding, { teamOnly = false, reportId: targetReportId } = {}) {
  if (!finding) return null
  const id = tabKey(finding)
  if (!isLinkableFindingId(id)) return null
  if (isManagedUiMode()) {
    const reportId = teamOnly ? null : targetReportId ?? (state.currentView === 'links' ? finding._managedReportId : state.currentManagedReport)
    const path = managedRoutePath(managedRouteForIds({ view: 'findings', teamId: state.currentManagedTeam, reportId, finding: { id } }, state.managedTeams))
    return path ? `${typeof location === 'undefined' ? '' : location.origin}${path}` : null
  }
  const reportName = finding._reportName || state.currentFile || ''
  const workspaceId = state.currentWorkspace || reportWorkspaceFor(reportName)
  return buildFindingUrl({
    id,
    report: state.currentWorkspace ? null : knownLinkHint('report', reportName),
    workspace: knownLinkHint('workspace', workspaceId ?? ''),
  })
}

// A report can belong to several workspaces. Preserve the row the user
// opened; otherwise infer a parent only when membership is unambiguous.
// Rechecking membership also handles reports moved while still open.
export function reportWorkspaceFor(name, preferred = state.currentReportWorkspace || state.currentWorkspace) {
  const holders = workspacesHoldingReport(name)
  if (holders.some((w) => w.id === preferred)) return preferred
  return holders.length === 1 ? holders[0].id : null
}

// By the merged groups the UI renders, the visible copy first (a workspace
// may also hold a hidden, ruled-out one), then those a lens hides.
export function findLoadedFinding(id) {
  for (const groups of [getMergedGroups(), linkableGroups()]) {
    for (const group of groups) {
      const finding = group.find((f) => tabKey(f) === id)
      if (finding) return { group, finding }
    }
  }
  return null
}

// Makes `group` reachable on screen, pointed at `id`, by state alone, and
// returns its gid. Undoes whatever hides it: another view, graph mode, the
// triage bucket, the upstream lens, a ruled-out or folded copy, a filter.
export function unhideFinding(group, id) {
  state.currentView = 'findings'
  if (state.viewMode === 'graph') {
    state.viewMode = 'table'
    cleanupGraph2()
  }
  const bucket = groupState(group).commonTriage
  if (state.viewMode === 'kanban') {
    // Kanban shows every bucket, but a fullscreen column hides the others.
    const expanded = state.kanbanExpandedColumn
    if (expanded !== null && expanded !== (bucket ?? 'untriaged')) state.kanbanExpandedColumn = null
  } else if (bucket !== state.shownTriage) {
    // Guarded: an equal write still wakes every autorun reading it.
    state.shownTriage = bucket
  }
  if (state.upstreamOnly && !group.every((f) => f.isUpstream)) state.upstreamOnly = false
  configureRevalidation(state.showRevalidation, state.upstreamOnly)
  // Following a link explicitly asks to see its target, including a ruled-out
  // finding, a folded tab or a row excluded by the fixed Confirmed view.
  const target = group.find((f) => tabKey(f) === id)
  const needsUnderlying = isRuledOut(target)
    || (shouldLockConfirmed(getShownGroups()) && !matchesConfirmed(group))
    || !sortTabs(group).some((f) => tabKey(f) === id)
  if (needsUnderlying) {
    if (state.currentWorkspace) {
      // A workspace cannot unfold an app-specific verdict. Reveal source
      // findings in the corresponding source lens, then resolve its merged row.
      if (target?.isUpstream) state.upstreamOnly = true
      else state.showRevalidation = false
      configureRevalidation(state.showRevalidation, state.upstreamOnly)
      const revealed = getMergedGroups().find((g) => g.some((f) => tabKey(f) === id))
      if (revealed) return unhideFinding(revealed, id)
    } else state.revalidationDetailed = true
  }
  if (applyFilters([group]).length === 0) {
    const sortBy = state.sortBy
    resetFilters()
    state.sortBy = sortBy
  }
  const gid = groupKey(group)
  if (group.length > 1) state.activeTabByGroup.set(gid, id)
  // The kanban modal is set directly, with no morph, as a card-to-card switch
  // is. The lists have no selection; the nav module's scroll is their signal.
  if (state.viewMode === 'table') state.tableSelectedGid = gid
  else if (state.viewMode === 'focus') state.focusGid = gid
  else if (state.viewMode === 'kanban') state.kanbanPopoverGid = gid
  return gid
}
