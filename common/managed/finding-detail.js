import { findingTitle, reportEntries, revalidateKindOf } from '@preventive/report'
import { managedTeamView } from './team-app.js'
import { liteName } from './lite-name.js'

// A finding's detail: what its popup, the views besides the board and an
// export read, and the board does not. A team's reports are first sent without
// it, the board drawn from them, and their findings filled in later.
export const FINDING_DETAIL_FIELDS = Object.freeze([
  'description', 'evidence', 'impact', 'reproduction', 'recommendation', 'confidenceReason', 'revalidateVerdict', 'revalidateRecommendation',
  'fileHash', 'exportName', 'methodName',
  'severityReason', 'commitHash', 'auditedCommit', 'detectedAt', 'committedAt', 'dateCreated', 'status', 'branch', 'pocStatus', 'parent', 'slug', 'reportPath',
  'category', 'discoveredIn', 'effort', 'exportsMode', 'location',
])
const DETAIL = new Set(FINDING_DETAIL_FIELDS)
// A finding without its detail. One without a title of its own keeps as its
// description as much of its findingTitle as a card shows.
function liteFinding(finding) {
  if (!finding || typeof finding !== 'object' || Array.isArray(finding)) return finding
  const lite = Object.fromEntries(Object.entries(finding).filter(([key]) => !DETAIL.has(key)))
  const titled = typeof finding.title === 'string' && finding.title.trim() !== ''
  const title = titled ? '' : findingTitle(finding)
  if (title) lite.description = liteName(title)
  return lite
}

const isPass = finding => revalidateKindOf(finding) === 'revalidation'

// A report's data, its findings without their detail. With `fold`, an entry
// holding the revalidation pass's row is sent as the pass's rows alone, as App
// mode shows it; with `shown` (workspaceAppRows' IDs), those alone are sent.
export function liteReportData(data, { fold = false, shown = null } = {}) {
  const key = Array.isArray(data?.findings) ? 'findings' : Array.isArray(data?.groups) ? 'groups' : null
  if (!key) return data
  if (shown) {
    const kept = entry => (Array.isArray(entry) ? entry : [entry]).filter(finding => shown.has(finding?.id))
    return { ...data, [key]: data[key].map(kept).filter(entry => entry.length > 0).map(entry => entry.map(liteFinding)) }
  }
  const entries = data[key].map(entry => {
    if (!Array.isArray(entry)) return liteFinding(entry)
    const folded = fold && entry.length > 1 && entry.some(isPass) ? entry.filter(isPass) : entry
    return folded.map(liteFinding)
  })
  return { ...data, [key]: entries }
}

const rows = data => (reportEntries(data) ?? []).flat().length

// A team's reports as its board is first sent them: where the App view locks
// Confirmed, only its rows (`folded: 'app'`); else, where nothing contradicts
// the revalidation pass, entries folded under their App rows (`folded: 'rows'`).
export function liteWorkspace(reports, links, view = managedTeamView(Object.assign(reports.map(({ filename, data, confirmedDefault }) => ({ filename, data, confirmedDefault })), { links }))) {
  const shown = view.rows
  const fold = shown !== null || !view.conflicted()
  const lite = reports.map(report => ({ ...report, data: liteReportData(report.data, { fold, shown }) }))
  if (!fold || !lite.some((report, index) => rows(report.data) < rows(reports[index].data))) return { reports: lite, folded: false, lens: null }
  return { reports: lite, folded: shown ? 'app' : 'rows', lens: view.lens() }
}
