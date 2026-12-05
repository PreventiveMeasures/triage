// The viewer's facts handed to @preventive/report's markdown writer. The set
// is the on-screen one (bucket, filters, merged groups, sort), described as
// export-summary.js does, so the file, its header and the dialog agree.
import { listWorkspaces, state } from '#client/index.js'
import { downloadBlob } from './dom.js'
import { activeFilterDescriptions, exportBucketGroups, exportBucketLabel } from './export-summary.js'
import { activeFilters, applyFilters, applySorting } from './filters.js'
import { commitUrl, commonPrefix, evidenceUrl, findingUrl, hasRevalidateField, hasSeverityCorrection, isModule } from './format.js'
import { activeTabFor, findingRepoTarget, isIgnored, sortTabs, triageEntry, underlyingFindingsShown } from './group.js'
import { writeMarkdown } from '@preventive/report'

// Each group's cases in its card's tab order, so the document's primary case
// is the card's; or only the card's active one.
function visibleGroups(bucket, oneSamplePerGroup) {
  return applySorting(applyFilters(bucket)).map((g) => oneSamplePerGroup ? [activeTabFor(g)] : sortTabs(g))
}

// Links as the card resolves them, and annotations off the triage entry:
// findings carry no `fix` or `comment` field, ever.
const HOOKS = {
  annotation(f) {
    const entry = triageEntry(f)
    const ignored = isIgnored(f)
    if (!entry && !ignored) return null
    return {
      triage: entry?.triage,
      color: entry?.color,
      comment: entry?.comment,
      fix: entry?.fix,
      flagged: entry?.flagged === true,
      ignored,
    }
  },
  location: (f) => findingUrl(f, findingRepoTarget(f)),
  evidence: (row, f, i) => evidenceUrl(row, f, findingRepoTarget(f), i),
  commit: (f) => commitUrl(f.repo?.github, f.commitHash),
  report: (f) => f._reportName ?? null,
}

// The header repo chip's precedence: what EVERY loaded report declares alike,
// else the one repo every own-source finding agrees on, else the URL typed
// into the chip; none for genuinely mixed repos.
function documentRepo(reports, groups) {
  const declared = new Set(reports.map((r) => r.repo ?? null))
  const agreed = declared.size === 1 ? [...declared][0] : null
  if (agreed) return agreed
  const own = new Set()
  for (const g of groups) {
    for (const f of g) if (f.repo?.github && !isModule(f.file)) own.add(f.repo.github)
  }
  if (own.size === 1) return [...own][0]
  if (own.size === 0 && !state.currentWorkspace && state.repoUrl) return state.repoUrl
  return null
}

// `.json` / `.md` / `.codex` say how a report arrived, not what it is called.
function stripReportExtension(name) {
  return name.replace(/\.(?:json|md|codex)$/iu, '')
}

function currentWorkspace() {
  if (!state.currentWorkspace) return null
  return listWorkspaces().find((w) => w.id === state.currentWorkspace) ?? null
}

// The print button's title heuristic.
function documentTitle(reports, workspace) {
  if (workspace) return workspace.name
  const names = reports.map((r) => r.fileName)
  if (names.length === 1) return stripReportExtension(names[0])
  const prefix = commonPrefix(names).replace(/[-_. ]+$/u, '')
  return prefix || `${names.length} reports`
}

// `shipped(f, row)` places evidence in a dependency where its bundle records
// the package; the caller hands it in, so this module loads no view code.
export function reportsToMarkdown({ oneSamplePerGroup = false, shipped = null } = {}) {
  const hooks = shipped ? { ...HOOKS, evidence: (row, f, i) => evidenceUrl(row, f, findingRepoTarget(f), i, (r) => shipped(f, r)) } : HOOKS
  const reports = state.reports
  // The selection in force (the dialog's relaxed copy, else the toolbar's).
  const fields = activeFilters()
  const bucket = exportBucketGroups()
  const groups = visibleGroups(bucket, oneSamplePerGroup)
  const workspace = currentWorkspace()
  // The lens and the layer are named only where they change the document.
  const loaded = reports.flatMap((r) => r.groups ?? [])
  const hasCorrections = loaded.some((g) => g.some(hasSeverityCorrection))
  const hasRevalidation = loaded.some((g) => g.some(hasRevalidateField))
  return writeMarkdown({
    title: documentTitle(reports, workspace),
    workspace: workspace?.name ?? null,
    reports: reports.map((r) => ({ name: r.fileName, source: r.source })),
    repo: documentRepo(reports, groups),
    generatedAt: new Date(),
    view: {
      bucket: exportBucketLabel(),
      severityMode: hasCorrections ? state.severityMode : null,
      revalidation: hasRevalidation ? state.showRevalidation : null,
      // The simplified view folds re-rated rows under the pass's, and the
      // document says so. Null with the layer off.
      revalidationDetail: hasRevalidation && state.showRevalidation !== false
        ? underlyingFindingsShown()
        : null,
    },
    filters: activeFilterDescriptions(fields),
    counts: { included: groups.length, total: bucket.length },
    groups,
  }, hooks)
}

// The print button's heuristic, so a PDF and a markdown of one view share a
// name; characters no filesystem takes become hyphens.
export function targetFilename() {
  const workspace = currentWorkspace()
  const names = state.reports.map((r) => r.fileName)
  let base = ''
  if (workspace) base = workspace.name
  else if (names.length === 1) base = stripReportExtension(names[0])
  else if (names.length > 1) base = stripReportExtension(commonPrefix(names))
  base = base.replaceAll(/[\\/:*?"<>|\p{Cc}]/gu, '-').trim()
  return `${base || 'deepview-report'}.md`
}

export function downloadReportsAsMarkdown(options) {
  if (state.reports.length === 0) return
  const blob = new Blob([reportsToMarkdown(options)], { type: 'text/markdown;charset=utf-8' })
  downloadBlob(blob, targetFilename())
}
