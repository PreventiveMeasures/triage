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

// A team's reports its sidebar, Reports tab and counts list: not a
// `"type": "dependencies"` one that shows its reader no findings, whose
// `dependencies` rows serve Risk alone.
export function managedListedReports(team) {
  return (team.reports ?? []).filter(report => report?.type !== 'dependencies' || report.findings !== 0)
}

// Links documents aside; each repository once however many paths link it.
export function managedTeamCounts(team) {
  return { reports: managedListedReports(team).filter(report => report?.analyzer !== 'links').length, bundles: team.bundles?.length ?? 0,
    repositories: new Set((team.repos ?? []).map(repo => repo.repoId)).size }
}

// A team's repositories with the paths linking them (none where linked whole);
// the code opens at its one path, else at its root.
export function managedTeamRepositories(team) {
  const repositories = new Map()
  for (const { repoId, fullName, path, ...link } of team.repos ?? []) {
    const repository = repositories.get(repoId) ?? { repoId, name: fullName, paths: [], told: {}, toldWeeks: {}, toldStasis: {} }
    if (path) repository.paths.push(path)
    if (link.lastCommit !== undefined) repository.told[path ?? ''] = link.lastCommit
    if (link.commitWeeks !== undefined) repository.toldWeeks[path ?? ''] = link.commitWeeks
    if (link.stasisConfigs !== undefined) repository.toldStasis[path ?? ''] = link.stasisConfigs
    repositories.set(repoId, repository)
  }
  return [...repositories.values()].map(repository => ({ ...repository, codePath: repository.paths.length === 1 ? repository.paths[0] : '' }))
}

export function managedTeamTabShown(team, session, tab) {
  return tab === 'dependencies' ? team.dependencyReview === true : tab === 'risk' ? canScanTeamRisk(session) && (team.repos ?? []).length > 0 : true
}

// The `workspace-*` tab a switch to another team keeps, where that team shows it too.
export function keptTeamTab(state, team) {
  const kind = /^workspace-(\w+)$/u.exec(state.currentView ?? '')?.[1]
  return state.currentManagedTeam != null && state.currentManagedTeam !== team.id && kind && managedTeamTabShown(team, state.managedSession, kind) ? kind : null
}

export function managedReportBundle(team, report) {
  return report.bundleId == null ? null : team.bundles?.find(bundle => bundle.id === report.bundleId) ?? null
}

// Most reports first, then most repositories, else the catalog's order.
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
    const reports = managedListedReports(team).filter(report => matches(report.filename) || matches(displayName(report.filename ?? '')))
    const bundles = (team.bundles ?? []).filter(bundle => matches(bundle.filename))
    return matches(team.name) || reports.length > 0 || bundles.length > 0 ? [{ team, reports, bundles }] : []
  })
}

// Collapse a team whose reports are all one kind: App, or none App. A team
// whose reports each open as App while their combination does not stays
// expanded on purpose: that is where its App findings that fail to combine show.
export function managedTeamCollapses(app, reportCount) {
  return app?.appMode === true || (app?.appReports === 0 && reportCount > 0)
}

// A collapsed team's badge count, or null when the catalog sent none.
export function managedTeamFindings(app) {
  return (app?.appMode ? app.appFindings : app?.findings) ?? null
}

// Expanded sections of compact (App) teams or workspaces: revealed on
// navigation to a selection inside, kept through repaints (a user can collapse
// the selected one), and all shown while a search lasts.
export class SectionExpansion {
  expanded = new Map()
  focus = ''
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
