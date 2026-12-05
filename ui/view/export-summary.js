// What an export will contain under the active filters, for the confirm
// dialog and the markdown header alike: the shown triage bucket's findings,
// counted in groups over the merged set, as the toolbar's "X of Y" is.
import { state } from '#client/index.js'
import { NO_REPO_SENTINEL, NULL_ANALYZER_SENTINEL, NULL_MODEL_SENTINEL, applyFilters, clearFilterOverride, cloneFilterFields, setFilterOverride } from './filters.js'
import { SEVERITIES, revalidateFilterKinds, revalidateFilterOption } from './format.js'
import { getMergedGroups, groupState } from './group.js'
import { COLOR_LABELS, SEVERITY_LABELS, TRIAGE_LABELS } from '@preventive/report'

// key, label, field, the no-value sentinel and its words.
const PICKS = [
  ['analyzer', 'Analyzer', 'filterAnalyzer', NULL_ANALYZER_SENTINEL, '(none)'],
  ['model', 'Model', 'filterModel', NULL_MODEL_SENTINEL, '(none)'],
  ['validationModel', 'Validation model', 'filterValidationModel', NULL_MODEL_SENTINEL, '(none)'],
  ['repo', 'Repository', 'filterRepo', NO_REPO_SENTINEL, '(no repo)'],
]

// Tri-states ('with' / 'without'): key, label, field, and the rows they keep or drop.
const ROW_FILTERS = [
  ['duplicates', 'Duplicates', 'filterDuplicates', 'rows linked to other reports'],
  ['cross-context', 'Context', 'filterCrossContext', 'rows across multiple repos or packages'],
  ['app-stacked', 'App stack', 'filterAppStacked', 'rows with multiple App findings'],
  ['security', 'Security', 'filterSecurity', 'security-related rows'],
]

// The partial switch applies only inside the option whose kinds take
// partial rows (Confirmed).
function revalidateValue(value, partial) {
  const label = revalidateFilterOption(value)?.label ?? value
  if (!revalidateFilterKinds(value)?.includes('partial')) return label
  if (partial === 'exclude') return `${label} (full only)`
  if (partial === 'only') return `${label} (partial only)`
  return label
}

// `{ key, label, value, clear }` per filter that actually narrows the
// export, in toolbar order. `fields` is `state` or the confirm dialog's
// relaxed copy; `clear` is the patch dropping the filter from such a copy.
export function activeFilterDescriptions(fields = state) {
  const out = []
  if (fields.filterSeverities.size > 0) {
    out.push({ key: 'severity', label: 'Severity', value: SEVERITIES.filter((s) => fields.filterSeverities.has(s)).map((s) => SEVERITY_LABELS[s] ?? s).join(', '), clear: { filterSeverities: new Set() } })
  }
  if (fields.filterColors.size > 0) {
    out.push({ key: 'marks', label: 'Marks', value: [...fields.filterColors].map((c) => COLOR_LABELS[c] ?? c).join(', '), clear: { filterColors: new Set() } })
  }
  // Only a single picked side filters.
  if (fields.filterSources.size === 1) {
    out.push({ key: 'source', label: 'Source', value: fields.filterSources.has('own') ? 'Sources only' : 'Dependencies only', clear: { filterSources: new Set() } })
  }
  for (const [key, label, field, sentinel, none] of PICKS) {
    if (fields[field]) out.push({ key, label, value: fields[field] === sentinel ? none : fields[field], clear: { [field]: '' } })
  }
  // An outcome naming no option filters nothing (matchesFilters).
  if (revalidateFilterKinds(fields.filterRevalidate)) {
    out.push({
      key: 'revalidate',
      label: 'Revalidation',
      value: revalidateValue(fields.filterRevalidate, fields.filterPartial),
      clear: { filterRevalidate: '', filterPartial: '' },
    })
  }
  // An outcome replaces the range, so then the bounds narrow nothing.
  if (!fields.filterRevalidate && (fields.filterConfMin > 0 || fields.filterConfMax < 10)) {
    let value
    if (fields.filterConfMin > 0 && fields.filterConfMax < 10) value = `${fields.filterConfMin}–${fields.filterConfMax}`
    else if (fields.filterConfMin > 0) value = `≥ ${fields.filterConfMin}`
    else value = `≤ ${fields.filterConfMax}`
    out.push({ key: 'confidence', label: 'Confidence', value, clear: { filterConfMin: 0, filterConfMax: 10 } })
  }
  // Left set, the negate flag would invert the next search.
  if (fields.filterInclude) {
    out.push({
      key: 'search',
      label: fields.filterIncludeNegate ? 'Excluding' : 'Search',
      value: `"${fields.filterInclude}"`,
      clear: { filterInclude: '', filterIncludeNegate: false },
    })
  }
  for (const [field, noun] of [['filterComment', 'comment'], ['filterIssue', 'issue'], ['filterFix', 'fix'], ['filterFlagged', 'flag']]) {
    const v = fields[field]
    if (v) out.push({ key: `annotation:${noun}`, label: 'Annotation', value: `${v === 'with' ? 'With' : 'Without'} ${noun}`, clear: { [field]: '' } })
  }
  for (const [key, label, field, rows] of ROW_FILTERS) {
    // Duplicates is report-only.
    if (!fields[field] || (key === 'duplicates' && state.currentWorkspace)) continue
    out.push({ key, label, value: `${fields[field] === 'with' ? 'Only' : 'Exclude'} ${rows}`, clear: { [field]: '' } })
  }
  return out
}

// Over the merged set, so a workspace's cross-report duplicates export as one
// finding with several cases, as the views show them.
export function exportBucketGroups() {
  return getMergedGroups().filter((g) => groupState(g).commonTriage === state.shownTriage)
}

// Null for the live findings.
export function exportBucketLabel() {
  return state.shownTriage ? (TRIAGE_LABELS[state.shownTriage] ?? state.shownTriage) : null
}

// `fields` is installed as an override only for the count, so `state` is
// never written.
export function exportSelectionSummary(mode, fields = cloneFilterFields()) {
  const bucket = exportBucketGroups()
  const total = bucket.length
  setFilterOverride(fields)
  let included
  try {
    included = applyFilters(bucket).length
  } finally {
    clearFilterOverride()
  }
  return {
    included,
    total,
    excluded: total - included,
    fields,
    filters: activeFilterDescriptions(fields),
    bucketLabel: exportBucketLabel(),
    // Printing the focus view prints its one card, though the counts describe
    // the queue; the markdown always takes the whole filtered set.
    focusedOnly: mode === 'print' && state.viewMode === 'focus',
  }
}
