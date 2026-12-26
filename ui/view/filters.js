import { automaticFixFor, managedIssueFor } from './managed-issues.js'
import { isPlaceholderNpmPackage, state } from '#client/index.js'
import { SEVERITY_ORDER, displayedSeverity, findingText, isModule, isRevalidation, isRuledOut, prettyModel, revalidateKind } from './format.js'
import { drawnTabs, getMergedGroups, primaryTab, tabKey, triageEntry, underlyingFindingsShown } from './group.js'
import { NOT_REVALIDATED_FILTER, activeRevalidateKinds, canLockConfirmed, defaultConfidenceFloor as confidenceFloor, confidenceOnScale, confirmedCoverage, confirmedIsDefault, rangeApplies } from '../../common/finding-filters.js'
export { rangeApplies } from '../../common/finding-filters.js'
import { reportDuplicateIds } from './report-duplicates.js'
import { ignoresOwnRepo } from '../../common/finding-repo.js'
import { npmPackageAt } from '../../common/bundle-pkg-of.js'

// Dropdown stand-ins for "no value", each a distinct control character so
// they can't collide with a real name or couple two dropdowns. Escaped: a
// literal NUL makes git treat the file as binary.
export const NULL_ANALYZER_SENTINEL = '\u0000'
export const NO_REPO_SENTINEL = '\u0001'
export const NULL_MODEL_SENTINEL = '\u0002'

// The pretty name, so vendor-prefixed spellings of one model are one option.
export function modelOfFinding(f) {
  return prettyModel(f.model) || null
}

// `undefined` for no selection, `null` for the no-value bucket.
export function runFilterValue(value, sentinel) {
  return value === '' ? undefined : value === sentinel ? null : value
}

const analyzerOf = (f) => f._analyzer ?? null
// The pass's own row has no Model: it answers to the Validation model, so a
// model the pass ran on can be asked for what IT found in the scans beneath.
const analyzerMatches = (f, want) => want === undefined || analyzerOf(f) === want
const modelMatches = (f, want) => want === undefined || (!isRevalidation(f) && modelOfFinding(f) === want)

// Per tab, so Analyzer + Model mean "SOME finding carries this pair".
function matchesRunFilters(f) {
  const F = activeFilters()
  return analyzerMatches(f, runFilterValue(F.filterAnalyzer, NULL_ANALYZER_SENTINEL))
    && modelMatches(f, runFilterValue(F.filterModel, NULL_MODEL_SENTINEL))
}

// Only the pass's own row has a validation model.
function matchesValidationModel(f) {
  const want = runFilterValue(activeFilters().filterValidationModel, NULL_MODEL_SENTINEL)
  return want === undefined || (isRevalidation(f) && modelOfFinding(f) === want)
}

// Per column, how many of `groups` (whole rows) each value would show under
// the other columns' selection, as matchesRunRow would.
export function runFilterCounts(groups) {
  const F = activeFilters()
  const wantA = runFilterValue(F.filterAnalyzer, NULL_ANALYZER_SENTINEL)
  const wantM = runFilterValue(F.filterModel, NULL_MODEL_SENTINEL)
  const counts = { analyzers: new Map(), models: new Map(), validationModels: new Map() }
  const count = (map, values) => { for (const value of values) map.set(value, (map.get(value) ?? 0) + 1) }
  for (const g of groups) {
    const validated = g.some(matchesValidationModel)
    const paired = g.some(matchesRunFilters)
    const analyzers = new Set()
    const models = new Set()
    const validationModels = new Set()
    for (const f of g) {
      const pass = isRevalidation(f)
      if (validated && modelMatches(f, wantM)) analyzers.add(analyzerOf(f))
      if (validated && !pass && analyzerMatches(f, wantA)) models.add(modelOfFinding(f))
      if (paired && pass) validationModels.add(modelOfFinding(f))
    }
    count(counts.analyzers, analyzers)
    count(counts.models, models)
    count(counts.validationModels, validationModels)
  }
  return counts
}

// A single validation model is a choice when some row has no pass.
export function runFiltersOffered(groups, { analyzers, models, validationModels }) {
  return analyzers.size > 1 || models.size > 1 || validationModels.size > 1
    || (validationModels.size === 1 && groups.some((g) => !g.some(isRevalidation)))
}

// The tab a row should open on under the dropdown's selection.
export function matchesRunTab(f) {
  const F = activeFilters()
  return (Boolean(F.filterAnalyzer || F.filterModel) && matchesRunFilters(f))
    || (Boolean(F.filterValidationModel) && matchesValidationModel(f))
}

// Asked separately of the row: the pass's row is the only one with a
// Validation model and without a Model.
function matchesRunRow(group) {
  const F = activeFilters()
  if (F.filterValidationModel && !group.some(matchesValidationModel)) return false
  return !(F.filterAnalyzer || F.filterModel) || group.some(matchesRunFilters)
}

// A DeepView App finding describes its report's app even when its code lives
// in a dependency, so it takes the report's repo; others their own first,
// unless it names the package they advise against.
export function repoOfFinding(f) {
  const reportRepo = typeof f._repoFallback === 'string' && f._repoFallback ? f._repoFallback : null
  if (f.isApp && !(f._source ?? f.source) && reportRepo) return reportRepo
  if (!ignoresOwnRepo(f, reportRepo) && typeof f.repo?.github === 'string' && f.repo.github) return f.repo.github
  return reportRepo
}

export function repositoryFilterValues(groups) {
  return new Set(groups.flatMap((group) => group.map(repoOfFinding)))
}

// Every `filter*` field and its "no filter" value, in reset order.
const FILTER_DEFAULTS = {
  filterSeverities: new Set(), filterColors: new Set(), filterSources: new Set(),
  filterAnalyzer: '', filterModel: '', filterValidationModel: '', filterRepo: '',
  filterConfMin: 0, filterConfMax: 10,
  filterInclude: '', filterIncludeNegate: false,
  filterComment: '', filterIssue: '', filterFix: '', filterFlagged: '', filterDuplicates: '', filterCrossContext: '', filterAppStacked: '', filterSecurity: '',
  // Deep links and graph jumps reset so their target is on screen.
  filterRevalidate: '', filterPartial: '',
}
const FILTER_FIELDS = Object.keys(FILTER_DEFAULTS)

export function resetFilters() {
  for (const key of FILTER_FIELDS) state[key] = FILTER_DEFAULTS[key] instanceof Set ? new Set() : FILTER_DEFAULTS[key]
  // The opening sort is derived later from the whole merged view: reports
  // ingest one at a time, and an early one must not decide it.
  state.sortBy = 'severity'
}

// The export dialog relaxes a copy without changing what the app shows.
export function cloneFilterFields() {
  const out = {}
  for (const key of FILTER_FIELDS) {
    const v = state[key]
    out[key] = v instanceof Set ? new Set(v) : v
  }
  return out
}

// While set, the predicates read `filter*` values from here instead of
// `state`. Set and cleared by hand by print alone, which holds it across a
// render and the browser's print dialog.
let filterOverride = null

export function setFilterOverride(fields) { filterOverride = fields }
export function clearFilterOverride() { filterOverride = null }
export function withFilterOverride(fields, fn) {
  setFilterOverride(fields)
  try {
    return fn()
  } finally {
    clearFilterOverride()
  }
}

// Read once per predicate call, so a pass can't mix two selections.
export function activeFilters() {
  return filterOverride ?? state
}

// Its stamp, else `revalidation` for a product import whose producer ran no
// pass of its own: never put before a pass, it stands, and Confirmed keeps
// it. Only the filter reads this; the dropdown offers the real values.
export function filterRevalidateKind(f) {
  return revalidateKind(f) || (f._source && !f._sourcePass ? 'revalidation' : '')
}

// What Not revalidated keeps. The whole row, not its drawn tabs: a stamp on
// any copy means the pass looked at the issue.
export function isUnrevalidatedGroup(group) {
  return group.every((f) => filterRevalidateKind(f) === '')
}

// Not revalidated asks the whole row, so a re-examined row can't ride in on
// one unstamped tab beneath its pass row.
function matchesOutcomeRow(group) {
  return activeFilters().filterRevalidate !== NOT_REVALIDATED_FILTER.value || isUnrevalidatedGroup(group)
}

export function matchesConfirmed(group) {
  const kinds = activeRevalidateKinds('confirmed', '')
  return group.some((f) => kinds.includes(filterRevalidateKind(f)))
}

// 'confirmed' when Confirmed hides no finding the default range shows, else ''.
// Asked of findings, not rows, and only by the pass's own values: a set of
// nothing but imports has no dropdown to clear the filter with.
export function defaultRevalidateFilter(groups, confMin) {
  const visible = groups.map(drawnTabs).filter((g) => g.length > 0)
  return confirmedIsDefault(visible, confMin, confirmedCoverage(groups, drawnTabs, revalidateKind), revalidateKind) ? 'confirmed' : ''
}

export function defaultConfidenceFloor(groups) {
  return confidenceFloor(groups, drawnTabs)
}

// Basic App view fixes the outcome to Confirmed only where it is the opening
// default and covers every non-LOW row the 6–10 range would show.
export function shouldLockConfirmed(groups) {
  if (state.showRevalidation === false || state.upstreamOnly || underlyingFindingsShown()) return false
  return canLockConfirmed(groups, { tabs: drawnTabs, kindOf: revalidateKind, severityMode: state.severityMode })
}

// The confidence block (an outcome, else the range) as a fresh load of the
// shown `groups` opens it.
function openingFilters(groups) {
  const floor = defaultConfidenceFloor(groups)
  return { filterConfMin: floor, filterConfMax: 10, filterRevalidate: defaultRevalidateFilter(groups, floor), filterPartial: '' }
}

export function applyOpeningFilters(groups, { resetSort = true } = {}) {
  Object.assign(state, openingFilters(groups))
  if (resetSort) state.sortBy = priorityApplies(groups) ? 'priority-desc' : 'severity'
}

// The opening filters over every status on the board, the range at 0—10
// where render.js drops it. Asked of the board as it is now.
function kanbanOpening(groups) {
  const drawn = groups.map(drawnTabs).filter((g) => g.length > 0)
  const opening = openingFilters(groups)
  if (drawn.length === 0 || !rangeApplies(drawn)) opening.filterConfMin = 0
  return opening
}

// For a team link, only when repository and severities are ALL the board is
// filtered by, so the link names the view exactly or not at all.
export function linkedFilters() {
  if (state.filterRepo === NO_REPO_SENTINEL || (!state.filterRepo && state.filterSeverities.size === 0)) return null
  // The search's negation is nothing without a search.
  const opening = ['filterConfMin', 'filterConfMax', 'filterRevalidate', 'filterPartial']
  for (const key of FILTER_FIELDS) {
    if (opening.includes(key) || key === 'filterRepo' || key === 'filterSeverities' || key === 'filterIncludeNegate') continue
    if (state[key] instanceof Set ? state[key].size > 0 : state[key] !== '') return null
  }
  const opens = kanbanOpening(getMergedGroups())
  if (opening.some((key) => state[key] !== opens[key])) return null
  return {
    ...(state.filterRepo ? { repo: state.filterRepo } : {}),
    ...(state.filterSeverities.size > 0 ? { severities: [...state.filterSeverities] } : {}),
  }
}

// A repository the board has no choice for is left out rather than emptying it.
export function applyLinkedFilters(filters) {
  const sortBy = state.sortBy
  const groups = getMergedGroups()
  resetFilters()
  Object.assign(state, kanbanOpening(groups), { sortBy })
  if (filters?.repo && repositoryFilterValues(applyScopeFilters(groups)).has(filters.repo)) state.filterRepo = filters.repo
  if (filters?.severities?.length > 0) state.filterSeverities = new Set(filters.severities)
}

// Only when every row can be ordered. A row with App entries needs a priority
// on one of them (a source copy can't vouch for it), or, with none explicit
// in the row, a ruled-out App entry's implicit 0.
export function priorityApplies(groups) {
  if (!Array.isArray(groups) || groups.length === 0) return false
  return groups.every((group) => {
    if (priorityForGroup(group) === undefined) return false
    const app = group.filter((f) => f.isApp)
    if (app.length === 0) return true
    const rowHasExplicit = group.some((f) => f.priority !== undefined)
    return app.some((f) => f.priority !== undefined
      || (!rowHasExplicit && isRuledOut(f)))
  })
}

// The first explicit one, else 0 for a row with a ruled-out finding.
export function priorityForGroup(group) {
  const explicit = group.find((f) => f.priority !== undefined)
  if (explicit) return explicit.priority
  return group.some(isRuledOut) ? 0 : undefined
}

// The source and confidence / outcome selectors: the scope for the
// second-row counts and the repository choices.
function matchesScopeFilters(f) {
  const F = activeFilters()
  // One side picked restricts to it; none or both is no filter.
  if (F.filterSources.size === 1) {
    const allowOwn = F.filterSources.has('own')
    if (allowOwn && isModule(f.file)) return false
    if (!allowOwn && !isModule(f.file)) return false
  }
  // An outcome replaces the confidence range: asking for the refuted findings
  // asks for all of them.
  if (F.filterRevalidate) {
    const kinds = activeRevalidateKinds(F.filterRevalidate, F.filterPartial)
    return !kinds || kinds.includes(filterRevalidateKind(f))
  }
  // A ruled-out row reads as 0: a refuted 10 must not float its group over a
  // floor its surviving rows can't meet. A max of 10 means no cap.
  const conf = isRuledOut(f) ? 0 : confidenceOnScale(f)
  if (conf === undefined) {
    if (F.filterConfMin > 0) return false
  } else {
    if (conf < F.filterConfMin) return false
    if (F.filterConfMax < 10 && conf > F.filterConfMax) return false
  }
  return true
}

// Worked out once per query rather than per finding.
let searchQuery = { raw: '', inc: '', idWords: [] }
function searchOf(raw) {
  if (searchQuery.raw !== raw) {
    const inc = raw.toLowerCase()
    searchQuery = { raw, inc, idWords: inc.length >= 6 ? inc.split(/\s+/u).filter(word => word.length >= 6) : [] }
  }
  return searchQuery
}

// Per-tab predicate: one matching tab keeps the whole group (applyFilters).
export function matchesFilters(f) {
  return matchesEntryFilters(f) && matchesRunFilters(f)
}

// All but the `<analyzer-select>` dimensions, which a row holding a pass row
// asks as a whole.
function matchesEntryFilters(f) {
  if (!matchesScopeFilters(f)) return false
  const F = activeFilters()
  const { inc, idWords } = searchOf(F.filterInclude)
  // An unmarked tab's color is `'none'`.
  if (F.filterSeverities.size > 0 && !F.filterSeverities.has(displayedSeverity(f, state.severityMode))) return false
  if (F.filterColors.size > 0 && !F.filterColors.has(triageEntry(f)?.color ?? 'none')) return false
  if (F.filterRepo && repoOfFinding(f) !== (F.filterRepo === NO_REPO_SENTINEL ? null : F.filterRepo)) return false
  if (inc) {
    // The triage comment and fix are out of findingText's reach.
    const entry = triageEntry(f)
    const hit = findingText(f).includes(inc)
      || (entry?.comment ?? '').toLowerCase().includes(inc)
      || (entry?.fix ?? '').toLowerCase().includes(inc)
      // Short words still search text, but must not match incidental ID fragments.
      || idWords.some(word => f.id?.toLowerCase().includes(word))
    return F.filterIncludeNegate ? !hit : hit
  }
  return true
}

const triState = (mode, has) => !mode || (mode === 'with') === has()

// Group-level, not per tab: 'without' must mean NO tab carries it, the exact
// complement of 'with'.
const ANNOTATION_FILTERS = [
  ['filterComment', (f) => Boolean(triageEntry(f)?.comment)],
  ['filterIssue', (f) => Boolean(managedIssueFor(f))],
  ['filterFix', (f) => Boolean(triageEntry(f)?.fix || automaticFixFor(f))],
  ['filterFlagged', (f) => triageEntry(f)?.flagged === true],
]
function matchesAnnotationFilters(group) {
  const F = activeFilters()
  return ANNOTATION_FILTERS.every(([key, has]) => triState(F[key], () => group.some(has)))
}

// By filter, whether some finding of the groups carries its annotation.
export function annotationsPresent(groups) {
  return Object.fromEntries(ANNOTATION_FILTERS.map(([key, has]) => [key, groups.some((g) => g.some(has))]))
}

// The stamped npm package, else the one its dependency path names, past
// pnpm's `.pnpm` store.
function npmPackageOfFinding(f) {
  const npm = f?.package?.npm
  if (typeof npm?.name === 'string' && npm.name && !isPlaceholderNpmPackage(npm)) return npm.name
  const file = typeof f?.file === 'string' ? f.file : ''
  return npmPackageAt(file) ?? /(?:^|\/)(?:dependencies|vendor)\/(@[^/]+\/[^/]+|[^/]+)(?:\/|$)/u.exec(file)?.[1] ?? null
}

// The two filters below are offered in different modes.
function appLensActive() {
  return state.showRevalidation !== false && !state.upstreamOnly
}

// Visible findings spanning repositories or npm packages; an unknown context
// is not a second one.
export function isCrossContextGroup(group) {
  if (appLensActive()) return false
  const visible = drawnTabs(group)
  if (visible.length < 2) return false
  const repos = new Set()
  const packages = new Set()
  for (const f of visible) {
    const repo = repoOfFinding(f)
    if (repo) repos.add(repo)
    const pkg = npmPackageOfFinding(f)
    if (pkg) packages.add(pkg)
  }
  return repos.size > 1 || packages.size > 1
}

// More than one App finding, counted off the row itself: the drawn tabs may
// fold two App findings with different stamps into one pass.
export function isAppStackedGroup(group) {
  if (!appLensActive() || drawnTabs(group).length === 0) return false
  return group.filter((f) => f.isApp).length > 1
}

// `isSecurity` covers whole original rows, so a hidden tab still classifies its row.
function isSecurityGroup(group) { return group.some((f) => f.isSecurity === true) }

export function hasSecurityContrast(groups) {
  return groups.some(isSecurityGroup) && groups.some((g) => !isSecurityGroup(g))
}

// The rows counts and repository choices are read from: each row's visible
// tabs, as App mode's folded findings must not contribute values.
export function applyScopeFilters(groups) {
  return scopeRows(groups).map(drawnTabs)
}

export function scopeRows(groups) {
  return groups.filter((g) => g.some(matchesScopeFilters) && matchesOutcomeRow(g))
}

// Per-tab filters via `g.some`, then the group-level ones. A row holding a
// pass row asks the `<analyzer-select>` dimensions of the whole row: the Model
// asked for is a scan beneath the pass, which need not match the other filters.
export function applyFilters(groups) {
  const F = activeFilters()
  const duplicatesMode = !state.currentWorkspace && F.filterDuplicates
  const duplicateIds = duplicatesMode ? reportDuplicateIds() : null
  return groups.filter((g) => (g.some(isRevalidation) ? g.some(matchesEntryFilters) : g.some(matchesFilters)) && matchesRunRow(g)
    && matchesOutcomeRow(g)
    && matchesAnnotationFilters(g)
    && triState(duplicatesMode, () => g.some((f) => duplicateIds.has(tabKey(f))))
    && triState(F.filterCrossContext, () => isCrossContextGroup(g))
    && triState(F.filterAppStacked, () => isAppStackedGroup(g))
    && triState(F.filterSecurity, () => isSecurityGroup(g)))
}

// `critical: true` findings without a confidence join the 10 bucket, above
// real 10s either way; valueless findings go to the far end.
function confidenceSorter(dir) {
  const missing = dir === 'desc' ? -1 : 11
  return (pa, pb) => {
    const aCrit = pa.confidence == null && pa.critical === true
    const bCrit = pb.confidence == null && pb.critical === true
    const va = pa.confidence ?? (aCrit ? 10 : missing)
    const vb = pb.confidence ?? (bCrit ? 10 : missing)
    return (dir === 'desc' ? vb - va : va - vb)
      || (aCrit === bCrit ? 0 : aCrit ? -1 : 1)
      || pa.file.localeCompare(pb.file)
  }
}

// A finding without a line (some importers write '?') comes first: NaN would
// compare equal to every other, leaving those around it out of order.
const lineOrder = (pa, pb) => (parseInt(pa.line, 10) || 0) - (parseInt(pb.line, 10) || 0)

// Comparators over each group's primary tab.
const confDescCmp = confidenceSorter('desc')
const SORTERS = {
  severity: (pa, pb) =>
    (SEVERITY_ORDER[displayedSeverity(pb, state.severityMode)] || 0) - (SEVERITY_ORDER[displayedSeverity(pa, state.severityMode)] || 0)
    || confDescCmp(pa, pb)
    || lineOrder(pa, pb),
  'confidence-desc': confDescCmp,
  'confidence-asc':  confidenceSorter('asc'),
  file: (pa, pb) => pa.file.localeCompare(pb.file) || lineOrder(pa, pb),
}
const PRIORITY_SORTS = { 'priority-desc': 'desc', 'priority-asc': 'asc' }

// The sort key is resolved once per group, not per comparison: primaryTab
// re-sorts a multi-tab group's tabs on every call.
const sortedBy = (groups, key, cmp) => groups.map((g) => ({ p: key(g), g })).toSorted(cmp).map((x) => x.g)
const sortByPrimary = (groups, cmp) => sortedBy(groups, primaryTab, (a, b) => cmp(a.p, b.p))

// An unrecognised `state.sortBy` keeps insertion order.
export function applySorting(groups) {
  const dir = Object.hasOwn(PRIORITY_SORTS, state.sortBy) ? PRIORITY_SORTS[state.sortBy] : null
  if (dir) {
    // Valueless rows last.
    const missing = dir === 'desc' ? -1 : 11
    return sortedBy(groups, priorityForGroup, (a, b) => {
      const va = a.p ?? missing
      const vb = b.p ?? missing
      return (dir === 'desc' ? vb - va : va - vb)
        || primaryTab(a.g).file.localeCompare(primaryTab(b.g).file)
    })
  }
  const cmp = SORTERS[state.sortBy]
  return cmp ? sortByPrimary(groups, cmp) : [...groups]
}
