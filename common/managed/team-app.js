import { inheritReportMeta, isAppFinding, reportEntries, revalidateKindOf } from '@preventive/report'
import { collectDuplicates } from '../../client/linked-findings.js'
import { dependencyDirectory, isDependencyFile } from '../../client/dependency-paths.js'
import { hasRevalidateStamp } from '../finding-filters.js'
import { confirmedDefaultOffered, linkedWorkspaceRows, workspaceApp, workspaceAppMetadata, workspaceAppRows } from '../workspace-app.js'
import { mergeReportGroups } from '../workspace-groups.js'

// The same classification as local workspaces, using only the complete,
// server-filtered published workspace: the reports of one team response and
// its `links`. The managed server classifies each team before sending its
// catalog, so the sidebar opens a team collapsed to its App findings at once.
// The server backfills finding IDs before building these envelopes.
export function managedTeamAppMetadata(workspace, options = {}) {
  const { reports, duplicates } = viewReports(workspace)
  return workspaceAppMetadata(reports, id => [...duplicates.get(id) ?? []], options)
}

// Whether copies of one finding in the workspace disagree on what the
// revalidation pass said, which takes the App lens off a view of it
// (ui/view/render.js configureReportRevalidation). Asked of all its rows, so
// that a view of any of its reports holds none either.
export function managedTeamRevalidationConflicted(workspace) {
  return mergeReportGroups(viewReports(workspace).reports).conflicts.size > 0
}

// The IDs of the findings the workspace's basic App view can show
// (common/workspace-app.js workspaceAppRows), or null.
export function managedTeamAppRows(workspace) {
  const { reports, duplicates } = viewReports(workspace)
  return workspaceAppRows(reports, id => [...duplicates.get(id) ?? []])
}

// What a view of the whole workspace offers beside the App view
// (ui/view/render.js), told by all its rows: whether the revalidation layer
// can come off (`drop`), whether its detail stop has rows to unfold
// (`detail`), and whether an upstream lens has ground (`upstream`).
export function managedTeamLens(workspace) {
  const { reports } = viewReports(workspace)
  return lensOf(reports, mergeReportGroups(reports).groups)
}

// One reading of a team's published workspace for all that is asked of it as
// its reports are built (server-managed/team-reports.ts), each worked out of
// the same rows: its classification (managedTeamAppMetadata, its findings
// counted, and of a team not App, how many of its reports open in App mode on
// their own), the rows its App view shows (managedTeamAppRows), and, asked
// only where wanted, whether copies contradict the pass
// (managedTeamRevalidationConflicted) and what its rows offer the toolbar
// (managedTeamLens), and its rows' triage members (`findingRows`). With it,
// which of the workspace's reports open as App views on their own
// (`opensAsApp`, by its index), which its view is told beside each report
// (server-managed/team-reports.ts).
export function managedTeamView(workspace) {
  const { reports, duplicates, opensAsApp } = viewReports(workspace)
  const duplicatesOf = id => [...duplicates.get(id) ?? []]
  const { metadata, rows } = workspaceApp(reports, duplicatesOf, { countFindings: true })
  const app = metadata.appMode ? metadata : { ...metadata, appReports: opensAsApp.filter(Boolean).length }
  let merged = null
  const plain = () => merged ??= mergeReportGroups(reports)
  return { app, rows, opensAsApp, conflicted: () => plain().conflicts.size > 0, lens: () => lensOf(reports, plain().groups),
    findingRows: () => findingRowsOf(reports, linkedWorkspaceRows(plain().groups, duplicatesOf)) }
}

const RULED_OUT = new Set(['refuted', 'unreachable'])

// Whether a finding is upstream code, as a view stamps it
// (ui/view/format.js stampUpstreamFindings), `directory` its reports'
// dependency directory.
const isUpstreamIn = directory => f => f.isUpstream === true || f.isApp === false && !('isUpstream' in f) && isDependencyFile(f.file, directory)

function lensOf(reports, groups) {
  const rows = reports.flatMap(report => report.groups.flat())
  const detail = groups.some(group => {
    const kinds = group.map(revalidateKindOf)
    return kinds.includes('partial') || kinds.includes('revalidation') && kinds.some(kind => kind !== 'revalidation' && !RULED_OUT.has(kind))
  })
  return { drop: rows.some(hasRevalidateStamp), detail, upstream: rows.some(isUpstreamIn(dependencyDirectory(reports))) }
}

// Each of the workspace's rows, as its findings view merges them and none
// left out, by the IDs of the findings its triage speaks for (`ids`,
// ui/view/group.js triageTabs): its own, not the upstream code under them,
// where it has any of its own; and of those, its App findings' (`app`), by
// which the same row is told in another workspace. A row of none, none.
function findingRowsOf(reports, groups) {
  const upstream = isUpstreamIn(dependencyDirectory(reports))
  const idsOf = findings => [...new Set(findings.map(f => f.id).filter(id => typeof id === 'string'))]
  return groups.flatMap(group => {
    const own = group.filter(f => !upstream(f))
    const members = own.length > 0 ? own : group
    const ids = idsOf(members)
    return ids.length > 0 ? [{ ids, app: idsOf(members.filter(f => f.isApp)) }] : []
  })
}

// Whether one stored report, alone and whole, may be switched to open on
// Confirmed (common/workspace-app.js confirmedDefaultOffered), asked as it
// is uploaded and of one uploaded before (server-managed/report-opening.ts).
// Its findings' IDs are backfilled first, as a team's are.
export function managedReportConfirmedDefaultOffered(filename, data) {
  const { reports, duplicates } = viewReports([{ filename, data }])
  return confirmedDefaultOffered(reports, id => [...duplicates.get(id) ?? []])
}

// The workspace's reports as a view holds them (ui/view/ingest.js), with the
// duplicates its links name.
//
// A report that opens as an App view on its own stamps each of its findings
// `_opensAsApp`, and no other finding is, whatever its report wrote: one a
// manager switched to open on Confirmed (`confirmedDefault`), and one whose
// rows make it one, asked of it alone with the links the workspace has, not
// its link reports' (common/workspace-app.js workspaceAppMetadata). Its team
// counts none of them as holding it off Confirmed
// (common/finding-filters.js confirmedCoverage): a report that opens on
// Confirmed alone does so in its team too, whatever floor or range the
// team's other rows give it. `opensAsApp` tells which, by the workspace's
// index; a links document is none.
function viewReports(workspace) {
  const duplicates = new Map(), indices = [], linked = new Map(), reports = []
  collectDuplicates(workspace.links ?? [], duplicates)
  collectDuplicates(workspace.links ?? [], linked)
  for (const [index, { filename, data, confirmedDefault }] of workspace.entries()) {
    if (data.source === 'links' && Array.isArray(data.links)) {
      collectDuplicates(data.links, duplicates)
      continue
    }
    const entries = (reportEntries(data) ?? []).map(entry => Array.isArray(entry) ? entry : [entry])
    const judged = new Set(entries.flat().filter(hasRevalidateStamp).map(f => f.source ?? data.source ?? null))
    const groups = entries.map(group => group.map(f => {
      const finding = { ...f, _source: f.source ?? data.source ?? null, _opensAsApp: confirmedDefault === true }
      inheritReportMeta(finding, data)
      if (!('isApp' in finding)) finding.isApp = isAppFinding(finding, finding._source)
      finding._sourcePass = judged.has(finding._source)
      return finding
    }))
    reports.push({ fileName: filename, groups, treeDependencies: data.treeDependencies ?? null })
    indices.push(index)
  }
  const alone = id => [...linked.get(id) ?? []]
  const opensAsApp = workspace.map(() => false)
  for (const [at, report] of reports.entries()) {
    const findings = report.groups.flat()
    if (!findings.some(f => f._opensAsApp) && !workspaceAppMetadata([report], alone).appMode) continue
    for (const f of findings) f._opensAsApp = true
    opensAsApp[indices[at]] = true
  }
  return { reports, duplicates, opensAsApp }
}
