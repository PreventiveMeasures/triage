import { inheritReportMeta, isAppFinding, reportEntries, revalidateKindOf } from '@preventive/report'
import { collectDuplicates } from '../../client/linked-findings.js'
import { dependencyDirectory, isDependencyFile } from '../../client/dependency-paths.js'
import { hasRevalidateStamp } from '../finding-filters.js'
import { confirmedDefaultOffered, linkedWorkspaceRows, workspaceApp, workspaceAppMetadata, workspaceAppRows } from '../workspace-app.js'
import { mergeReportGroups } from '../workspace-groups.js'

// The same classification as local workspaces, of the complete server-filtered
// published workspace (a team response's reports and `links`), so the sidebar
// opens a team collapsed to its App findings at once.
export function managedTeamAppMetadata(workspace, options = {}) {
  const { reports, duplicatesOf } = viewReports(workspace)
  return workspaceAppMetadata(reports, duplicatesOf, options)
}

// Whether copies of one finding disagree on what the revalidation pass said,
// which takes the App lens off a view of any of the workspace's reports.
export function managedTeamRevalidationConflicted(workspace) {
  return mergeReportGroups(viewReports(workspace).reports).conflicts.size > 0
}

// The IDs of the findings the workspace's basic App view can show, or null.
export function managedTeamAppRows(workspace) {
  const { reports, duplicatesOf } = viewReports(workspace)
  return workspaceAppRows(reports, duplicatesOf)
}

// What a view of the whole workspace offers beside the App view: whether the
// revalidation layer can come off (`drop`), whether its detail stop has rows to
// unfold (`detail`), and whether an upstream lens has ground (`upstream`).
export function managedTeamLens(workspace) {
  const { reports } = viewReports(workspace)
  return lensOf(reports, mergeReportGroups(reports).groups)
}

// One reading of a team's published workspace for all that is asked of it as
// its reports are built, each worked out of the same rows; the costlier answers
// only where asked. `opensAsApp` tells, by index, which reports open as App alone.
export function managedTeamView(workspace) {
  const { reports, duplicatesOf, opensAsApp } = viewReports(workspace)
  const { metadata, rows } = workspaceApp(reports, duplicatesOf, { countFindings: true })
  const app = metadata.appMode ? metadata : { ...metadata, appReports: opensAsApp.filter(Boolean).length }
  let merged = null
  const plain = () => merged ??= mergeReportGroups(reports)
  return { app, rows, opensAsApp, conflicted: () => plain().conflicts.size > 0, lens: () => lensOf(reports, plain().groups),
    findingRows: () => findingRowsOf(reports, linkedWorkspaceRows(plain().groups, duplicatesOf)) }
}

const RULED_OUT = new Set(['refuted', 'unreachable'])

// Whether a finding is upstream code, as ui/view/format.js stampUpstreamFindings stamps it.
const isUpstreamIn = directory => f => f.isUpstream === true || f.isApp === false && !('isUpstream' in f) && isDependencyFile(f.file, directory)

function lensOf(reports, groups) {
  const rows = reports.flatMap(report => report.groups.flat())
  const detail = groups.some(group => {
    const kinds = group.map(revalidateKindOf)
    return kinds.includes('partial') || kinds.includes('revalidation') && kinds.some(kind => kind !== 'revalidation' && !RULED_OUT.has(kind))
  })
  return { drop: rows.some(hasRevalidateStamp), detail, upstream: rows.some(isUpstreamIn(dependencyDirectory(reports))) }
}

// Each row by the IDs its triage speaks for (`ids`, ui/view/group.js
// triageTabs): its own findings, not the upstream code under them, where it has
// any; and of those its App findings' (`app`), which tell the row in another workspace.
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

// Whether one stored report, alone and whole, may be switched to open on Confirmed.
export function managedReportConfirmedDefaultOffered(filename, data) {
  const { reports, duplicatesOf } = viewReports([{ filename, data }])
  return confirmedDefaultOffered(reports, duplicatesOf)
}

const lister = map => id => [...map.get(id) ?? []]

// The workspace's reports as a view holds them (ui/view/ingest.js), with the
// duplicates its links name. A report that opens as an App view on its own
// (switched by a manager, or by its own rows) stamps each of its findings
// `_opensAsApp`, so its team counts none of them as holding it off Confirmed.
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
  const alone = lister(linked)
  const opensAsApp = workspace.map(() => false)
  for (const [at, report] of reports.entries()) {
    const findings = report.groups.flat()
    if (!findings.some(f => f._opensAsApp) && !workspaceAppMetadata([report], alone).appMode) continue
    for (const f of findings) f._opensAsApp = true
    opensAsApp[indices[at]] = true
  }
  return { reports, duplicatesOf: lister(duplicates), opensAsApp }
}
