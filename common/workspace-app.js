import { revalidateKindOf } from '@preventive/report'
import { activeRevalidateKinds, canLockConfirmed } from './finding-filters.js'
import { mergeReportGroups } from './workspace-groups.js'
import { mergeLinkedWorkspaceGroups } from './linked-workspace-groups.js'

const LOCK = { tabs: appTabs, kindOf: revalidateKindOf, severityMode: 'corrected' }

function appTabs(group) {
  if (group.linkedTabs) return group.linkedTabs
  const app = group.filter((f) => revalidateKindOf(f) === 'revalidation')
  return app.length > 0 ? app : group
}

// Findings imported from another analyzer are App findings by construction; a
// set of nothing but unjudged ones is already its own App view, with no pass to
// fold under, which the Confirmed lock (needing a pass) wouldn't tell.
function onlyUnjudgedImports(groups) {
  const visible = groups.map(appTabs).filter((g) => g.length > 0)
  return visible.length > 0 && visible.every((g) => g.every((f) => f.isApp && f._source && !f._sourcePass && revalidateKindOf(f) === ''))
}

// Evaluate the entire workspace, independent of triage, filters, or the lens
// left active by another report, with the same merge and link rules as the view.
// `countFindings` has a workspace that is not App count its rows too.
export function workspaceAppMetadata(reports, duplicatesOf = () => [], { countFindings = false } = {}) {
  return metadataOf(appView(reports, duplicatesOf), countFindings)
}

// The IDs of the findings a workspace's basic App view can show: the App tabs of
// each row its locked Confirmed shows. Null where it has no such view, or one
// with no outcome to lock, which shows every row.
export function workspaceAppRows(reports, duplicatesOf = () => []) {
  return rowsOf(appView(reports, duplicatesOf))
}

// Both, of one merge of its rows.
export function workspaceApp(reports, duplicatesOf = () => [], { countFindings = false } = {}) {
  const view = appView(reports, duplicatesOf)
  return { metadata: metadataOf(view, countFindings), rows: rowsOf(view) }
}

// Rows merged across reports, then linked, bridged by the tabs the App view draws.
export function linkedWorkspaceRows(groups, duplicatesOf = () => []) {
  return mergeLinkedWorkspaceGroups(groups, duplicatesOf, appTabs)
}

function metadataOf({ linked, app }, countFindings) {
  if (!app) return countFindings ? { appMode: false, findings: linked.length } : { appMode: false }
  return {
    appMode: true,
    appFindings: linked.filter((group) => appTabs(group).some((f) => f.isApp)).length,
  }
}

function rowsOf({ linked, app }) {
  if (!app || onlyUnjudgedImports(linked)) return null
  const kinds = activeRevalidateKinds('confirmed', '')
  const confirmed = (f) => kinds.includes(revalidateKindOf(f) || (f._source && !f._sourcePass ? 'revalidation' : ''))
  const ids = new Set()
  for (const group of linked) if (group.some(confirmed)) for (const f of appTabs(group)) ids.add(f.id)
  return ids
}

// Whether a managed report may be switched to open on Confirmed whatever it
// hides: only where that changes something, a set whose pass has Confirmed rows
// to show but which canLockConfirmed finds no basic App view of its own.
export function confirmedDefaultOffered(reports, duplicatesOf = () => []) {
  const { groups, conflicts } = mergeReportGroups(reports, { hideRuledOut: true })
  if (conflicts.size > 0) return false
  const linked = mergeLinkedWorkspaceGroups(groups, duplicatesOf, appTabs)
  const kinds = activeRevalidateKinds('confirmed', '')
  if (!linked.map(appTabs).some((g) => g.some((f) => kinds.includes(revalidateKindOf(f))))) return false
  return !canLockConfirmed(linked, LOCK)
}

// A workspace's rows as its basic App view merges them, and whether it has one.
function appView(reports, duplicatesOf) {
  const { groups, conflicts } = mergeReportGroups(reports, { hideRuledOut: true })
  const linked = mergeLinkedWorkspaceGroups(groups, duplicatesOf, appTabs)
  const app = conflicts.size === 0
    && (onlyUnjudgedImports(linked) || canLockConfirmed(linked, LOCK))
  return { linked, app }
}
