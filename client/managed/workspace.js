// The active managed workspace is already filtered by the server. This index
// serves links/cards from those reports only; it never reads local storage.
import { isManagedUiMode, state } from '../state.ts'
import { collectDuplicates } from '../linked-findings.js'
import { dependencyDirectory } from '../dependency-paths.js'
import { findingTitle, inheritReportMeta, isAppFinding, reportEntries } from '@preventive/report'
import { reportCommit } from '../../common/repo-commit.js'
import { dropForeignRepo } from '../../common/finding-repo.js'
import { revalidationLinks } from '../../common/security-links.js'

let workspace = null
export function clearManagedWorkspace() { workspace = null }
export function managedWorkspace() {
  return isManagedUiMode() && workspace?.teamId === state.currentManagedTeam
    && workspace?.userId === state.managedSession?.id && workspace?.role === state.managedSession?.role ? workspace : null
}
// A report's rows as the board holds them (`{ report, managedReportId,
// index, members }`), each finding with what it is shown by.
export function managedReportRows(report) {
  const data = report.data
  const entries = reportEntries(data) ?? []
  const commit = reportCommit(data, report.repo.github)
  const directory = dependencyDirectory([{ groups: [entries.flat().filter(f => f && typeof f === 'object')], tree: data.tree, treeDependencies: data.treeDependencies }])
  return entries.map((entry, index) => {
    const members = (Array.isArray(entry) ? entry : [entry]).filter(f => f && typeof f === 'object').map(f => {
      const finding = { ...dropForeignRepo(f, report.repo.github), _managedReportId: report.id, _reportName: report.filename,
        _repoFallback: report.repo.github, _repoDirectory: report.repo.directory, _repoCommit: commit,
        _source: f.source ?? data.source ?? null, _bundleHashes: data.bundleHashes ?? [], _depsDirectory: directory }
      inheritReportMeta(finding, data)
      finding._analyzer = finding._source ?? finding.type ?? null
      if (!('isApp' in finding)) finding.isApp = isAppFinding(finding, finding._source)
      return finding
    })
    return { report: report.filename, managedReportId: report.id, index, members }
  })
}

export function setManagedWorkspace(teamId, reports) {
  const byId = new Map(), citedBy = new Map(), duplicates = new Map(), links = [], rows = []
  collectDuplicates(reports.links ?? [], duplicates)
  for (const report of reports) {
    const data = report.data
    if (data.source === 'links' && Array.isArray(data.links)) {
      links.push({ id: report.id, name: report.filename, groups: data.links, skipped: 0 })
      collectDuplicates(data.links, duplicates)
      continue
    }
    for (const row of managedReportRows(report)) {
      const { members } = row
      rows.push(row)
      for (const f of members) {
        if (!byId.has(f.id)) byId.set(f.id, [])
        byId.get(f.id).push(row)
      }
      for (const id of revalidationLinks(members).flatMap(([, ...inputs]) => inputs)) {
        if (!citedBy.has(id)) citedBy.set(id, new Set())
        citedBy.get(id).add(row)
      }
    }
  }
  workspace = { teamId, userId: state.managedSession?.id, role: state.managedSession?.role, links, rows, byId, citedBy, duplicates }
  state.linksTick++
  state.findingIndexTick++
}
export function managedRowsForIds(ids) {
  const active = managedWorkspace()
  return [...new Set(ids.flatMap(id => active?.byId.get(id) ?? []))]
}
export function managedRowsCitingIds(ids) {
  const active = managedWorkspace()
  return [...new Set(ids.flatMap(id => [...active?.citedBy.get(id) ?? []]))]
}
export function managedTitleForId(id) {
  for (const row of managedRowsForIds([id])) {
    const title = findingTitle(row.members.find(f => f.id === id))
    if (title) return title
  }
  return ''
}
