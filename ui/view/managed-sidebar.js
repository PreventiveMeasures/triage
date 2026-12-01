import { displayName } from '../../common/report-display-name.js'
import { formatBytes } from '../scan/metrics.js'
import { shownManagedBundleId } from './managed-bundle-navigation.js'
import { canScanTeamRisk } from '../../common/managed/roles.ts'

export function managedRepositoryPath(item) {
  return item.repoFullName ? `${item.repoFullName}${item.repoDirectory ? `/${item.repoDirectory}` : ''}` : ''
}

export function managedBundleStats(bundle) {
  const summary = bundle.summary
  const parts = []
  if (Number.isSafeInteger(bundle.byteSize) && bundle.byteSize >= 0) parts.push(formatBytes(bundle.byteSize))
  if (summary && [summary.files, summary.lines].every(value => Number.isSafeInteger(value) && value >= 0)) {
    parts.push(`${summary.files.toLocaleString()} files`, `${summary.lines.toLocaleString()} LoC`)
  }
  return parts.join(' · ')
}

// What a team holds, as its landing card counts it: its reports (links
// documents aside), bundles, and repositories, each once however many paths
// link it.
export function managedTeamCounts(team) {
  return { reports: (team.reports ?? []).filter(report => report?.analyzer !== 'links').length, bundles: team.bundles?.length ?? 0,
    repositories: new Set((team.repos ?? []).map(repo => repo.repoId)).size }
}

// A team's repositories, one by each it links (`repos`, its links by name
// and path), with the paths it is linked by, none where it is linked whole,
// and where its code opens: at its one path, else at its root.
export function managedTeamRepositories(team) {
  const repositories = new Map()
  for (const { repoId, fullName, path } of team.repos ?? []) {
    const repository = repositories.get(repoId) ?? { repoId, name: fullName, paths: [] }
    if (path) repository.paths.push(path)
    repositories.set(repoId, repository)
  }
  return [...repositories.values()].map(repository => ({ ...repository, codePath: repository.paths.length === 1 ? repository.paths[0] : '' }))
}

// Whether a team's page shows its tab `tab`, as its header and its landing
// card do: its Dependencies where its reader reviews them in it; its Risk
// where they scan its risk (canScanTeamRisk) and it has repositories for
// that to scan; any other always.
export function managedTeamTabShown(team, session, tab) {
  return tab === 'dependencies' ? team.dependencyReview === true : tab === 'risk' ? canScanTeamRisk(session) && (team.repos ?? []).length > 0 : true
}

// The tab of a team's page a switch to `team` keeps from the team shown: its
// Reports, Bundles, Repositories, Dependencies or Risk, where `team`'s page
// shows it too (managedTeamTabShown); else none, for its Findings (Files
// among them), as for the team shown itself or a page no team's.
export function keptTeamTab(state, team) {
  const kind = /^workspace-(\w+)$/u.exec(state.currentView ?? '')?.[1]
  return state.currentManagedTeam != null && state.currentManagedTeam !== team.id && kind && managedTeamTabShown(team, state.managedSession, kind) ? kind : null
}

// The bundle a team's report is of (its `bundleId`), as the team's catalog
// lists it; null where it names none of the team's.
export function managedReportBundle(team, report) {
  return report.bundleId == null ? null : team.bundles?.find(bundle => bundle.id === report.bundleId) ?? null
}

// Teams as the sidebar and the landing list them: most reports first, then
// most repositories (a team of repositories alone, with no reports yet), and
// otherwise in the catalog's order.
export function sortManagedTeams(teams) {
  return (teams ?? []).map(team => ({ team, counts: managedTeamCounts(team) }))
    .toSorted((a, b) => b.counts.reports - a.counts.reports || b.counts.repositories - a.counts.repositories).map(({ team }) => team)
}

// Filter only the loaded catalogue. Keep the original team for click handlers
// so opening a team still loads all of its reports, not just the search results.
export function filterManagedTeams(teams, query = '') {
  const needle = query.trim().toLowerCase()
  const matches = name => String(name ?? '').toLowerCase().includes(needle)
  return (Array.isArray(teams) ? teams : []).flatMap(team => {
    const reports = (team.reports ?? []).filter(report => matches(report.filename) || matches(displayName(report.filename ?? '')))
    const bundles = (team.bundles ?? []).filter(bundle => matches(bundle.filename))
    return matches(team.name) || reports.length > 0 || bundles.length > 0 ? [{ team, reports, bundles }] : []
  })
}

// Collapse a team whose reports are all one kind: an App team, or one none of
// whose reports open in App mode alone (the catalog's `appReports`). A team
// mixing the two lists its reports. So, deliberately, does a team whose reports
// each open as App while their combined workspace does not: it has App
// findings that fail to combine, which expanded is where it shows. Local
// workspaces keep their own rule.
export function managedTeamCollapses(app, reportCount) {
  return app?.appMode === true || (app?.appReports === 0 && reportCount > 0)
}

// The findings a collapsed team's badge counts: an App team's App findings,
// any other team's rows. Null when the catalog sent none.
export function managedTeamFindings(app) {
  return (app?.appMode ? app.appFindings : app?.findings) ?? null
}

// Which sections of a compact (App) team or workspace are expanded: revealed
// on navigation to the selection inside them, kept through repaints (a user
// can collapse the selected one), and all shown while a search lasts.
export class SectionExpansion {
  expanded = new Map()
  focus = ''
  // Expand `section` of each id, only when the selection (`focus`) moved.
  reveal(focus, ids, section, force) {
    if (!force && focus === this.focus) return
    this.focus = focus
    for (const id of ids) this.sectionsOf(id).add(section)
  }
  sectionsOf(id) {
    if (!this.expanded.has(id)) this.expanded.set(id, new Set())
    return this.expanded.get(id)
  }
  toggle(id, section) {
    const expanded = this.sectionsOf(id)
    if (!expanded.delete(section)) expanded.add(section)
  }
  shown(id, section, compact, search) {
    return !compact || search || this.expanded.get(id)?.has(section) === true
  }
}

// The teams' sections, reset with the account and pruned of teams gone.
export class ManagedTeamSections extends SectionExpansion {
  sync(state, force = false) {
    const owner = JSON.stringify([state.managedSession?.id, state.managedSession?.role, state.managedSession?.csrfToken])
    if (owner !== this.owner) { this.expanded.clear(); this.focus = ''; this.owner = owner }
    const teams = state.managedTeams ?? []
    for (const id of this.expanded.keys()) if (!teams.some(team => team.id === id)) this.expanded.delete(id)
    const bundle = shownManagedBundleId(state)
    const report = ['findings', 'files', 'links'].includes(state.currentView) ? state.currentManagedReport : null
    const section = bundle ? 'bundles' : 'reports'
    const team = teams.find(candidate => candidate.id === state.currentManagedTeam
      && (bundle ? candidate.bundles?.some(b => b.id === bundle) : candidate.reports?.some(r => r.id === report)))
    this.reveal(JSON.stringify([section, bundle || report, team?.id]), team ? [team.id] : [], section, force)
  }
}
