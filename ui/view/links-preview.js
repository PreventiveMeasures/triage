// Loads a finding's report row for an in-place Links preview, leaving the Links
// file and loaded reports unchanged.
import { computeLinkHint, ensureTriageLoaded, isManagedUiMode, loadRepoUrlFor, readFile, reportRowsForFindingIds, state, workspacesHoldingReport } from '#client/index.js'
import { securityStampOptions } from './security-stamp.js'
import { reportCommit } from '../../common/repo-commit.js'
import { dropForeignRepo } from '../../common/finding-repo.js'
import { managedReportRows } from '../../client/managed/workspace.js'
import { store } from '@rray/frontend/state-management'
import { inheritReportMeta, isAppFinding, loadFindings, repoDirectory, reportEntries, reportRepoGithub, stampSecurityGroups } from '@preventive/report'

let preview = null
let generation = 0

// The Links view's preview, or another page's (`host`, openFindingPreview)
// while that page is shown.
export function getLinksPreview() {
  if (preview?.host) return preview.host.isConnected ? preview : null
  return state.currentView === 'links' && preview?.owner === state.currentLinks ? preview : null
}

export function closeLinksPreview() {
  generation++
  preview = null
}

// A managed report's finding in its row, on `host`, which renders it in its `finding-preview` slot
// (render.js mountFindingPreview) till closed or left. False where the report lacks it.
// A host of the current team (a team's Risk tab) has its issues and Fix links read, as the team's views do.
export function openFindingPreview(host, { report, id }) {
  const row = managedReportRows(report).find(each => each.members.some(f => f.id === id))
  if (!row) return false
  const teamId = host.team, ticket = ++generation
  preview = { host, group: row.members }
  state.focusCodeStack = []
  state.focusCodeAt = 0
  state.activeTabByGroup.set(row.members[0].id, id)
  if (teamId && teamId === state.currentManagedTeam) {
    void import('./managed-triage.js').then(({ readPreviewAnnotations }) => readPreviewAnnotations(teamId, report.id, row.members.map(f => f.id),
      () => ticket === generation && state.currentManagedTeam === teamId))
  }
  return true
}

export async function openLinksPreview(id, reportName, rowIndex, managedReportId) {
  if (state.currentView !== 'links' || !state.currentLinks) return
  // Use the canonical reactive wrapper from the outset. StateElement
  // lazily wraps nested state on its first tracked read; retaining the raw
  // object here would then mistake the card's first render for navigation.
  const owner = store(state.currentLinks)
  const ticket = ++generation
  preview = { owner, id, reportName, group: null, error: '' }
  state.focusCodeStack = []
  state.focusCodeAt = 0
  const active = () => ticket === generation && state.currentView === 'links' && state.currentLinks === owner
  try {
    if (isManagedUiMode()) {
      const row = reportRowsForFindingIds([id]).find(candidate => candidate.report === reportName && (!managedReportId || candidate.managedReportId === managedReportId) && (rowIndex == null || candidate.index === Number(rowIndex)))
      if (!row) throw new Error('This finding is no longer in the report.')
      preview = { owner, id, reportName, group: row.members.map(f => ({ ...f })), error: '' }
      state.activeTabByGroup.set(row.members[0].id, id)
      return
    }
    const parsed = await loadFindings(await readFile(reportName))
    if (!active()) return
    const rows = (reportEntries(parsed?.data) ?? []).map((entry) => Array.isArray(entry) ? entry : [entry])
    const includesFinding = (row) => row?.some((f) => String(f?.id) === id)
    const row = includesFinding(rows[rowIndex]) ? rows[rowIndex] : rows.find(includesFinding)
    if (!row) throw new Error('This finding is no longer in the report.')
    const { data } = parsed
    const repoFallback = reportRepoGithub(data) ?? loadRepoUrlFor(reportName)
    const group = row.filter((f) => f?.id).map((finding) => {
      const filled = {
        ...dropForeignRepo(finding, repoFallback),
        _reportName: reportName,
        _repoFallback: repoFallback,
        _repoDirectory: repoDirectory(data?.repo),
        _repoCommit: reportCommit(data, reportRepoGithub(data)),
        _bundleHashes: data.bundleHashes ?? [],
        _source: finding.source ?? data.source ?? null,
      }
      inheritReportMeta(filled, data)
      filled._analyzer = filled._source ?? filled.type ?? null
      // The card's tab strip splits on it, as for a loaded report.
      if (!('isApp' in filled)) filled.isApp = isAppFinding(filled, filled._source)
      return filled
    })
    // Prime the same hints as report navigation for the card's Copy link.
    await Promise.all([
      ensureTriageLoaded(),
      computeLinkHint('report', reportName),
      ...workspacesHoldingReport(reportName).map((w) => computeLinkHint('workspace', w.id)),
    ])
    if (active()) {
      // Loaded rows holding an id, or citing one among their revalidation inputs.
      const names = (f, ids) => ids.includes(f.id) || (Array.isArray(f.revalidateInputs) && f.revalidateInputs.some((input) => ids.includes(input)))
      stampSecurityGroups([group], securityStampOptions([group], (ids) => [
        ...reportRowsForFindingIds(ids),
        ...state.reports.flatMap((r) => r.groups ?? [])
          .filter((members) => members.some((f) => names(f, ids))).map((members) => ({ members })),
      ]))
      preview.group = group
      state.activeTabByGroup.set(group[0].id, id)
    }
  } catch (err) {
    if (active()) preview.error = err.message || 'Unable to load this finding.'
  }
}
