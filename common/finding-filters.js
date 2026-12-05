// What the confidence range, the Confirmed outcome and a workspace's basic
// App view mean for a set of rows. Pure: the view passes its current lens
// (filters.js), and the managed server classifies team workspaces with it.
import { displayedSeverity, revalidateKindOf } from '@preventive/report'

// `tabKey` identifies an individual tab (= finding) across the view.
export function tabKey(f) { return f.id ?? String(f._id) }

// Any stamp but `revalidation`, which names the pass's own row and judges nothing.
export function hasRevalidateStamp(f) {
  const kind = revalidateKindOf(f)
  return kind !== '' && kind !== 'revalidation'
}

// The toolbar's answers to "did the pass leave this standing", yes to no. The
// pass's own `revalidation` row and `partial` both answer yes; `unknown` answers
// nothing, so it gets no option.
export const REVALIDATE_FILTERS = [
  { value: 'confirmed', label: 'Confirmed', kinds: ['confirmed', 'partial', 'revalidation'] },
  { value: 'unreachable', label: 'Unreachable', kinds: ['unreachable'] },
  { value: 'refuted', label: 'Refuted', kinds: ['refuted'] },
]

// The rows the pass never looked at: asked of the whole row, which qualifies
// only when none of its findings carries an outcome (filters.js matchesOutcomeRow),
// as one stamped copy means the pass looked at that issue.
export const NOT_REVALIDATED_FILTER = { value: 'unrevalidated', label: 'Not revalidated', kinds: [''] }

const OUTCOME_OPTIONS = [...REVALIDATE_FILTERS, NOT_REVALIDATED_FILTER]

// The option one dropdown value names, or undefined.
export function revalidateFilterOption(value) {
  return OUTCOME_OPTIONS.find((o) => o.value === value)
}

// Null when the value names no option, which filters.js reads as no filter
// rather than hiding every finding.
export function revalidateFilterKinds(value) {
  return revalidateFilterOption(value)?.kinds ?? null
}

// How finely Confirmed is drawn: a chip inside the Confirmed option, as "how
// completely" only has an answer once "did this survive" is Confirmed.
export const PARTIAL_MODES = ['', 'exclude', 'only']

// The kinds an outcome selection matches with the partial mode applied: it
// narrows what Confirmed reaches (`exclude`: full confirmations only, not the
// pass row alone), and bites on no other option, so callers can pass it through.
export function activeRevalidateKinds(value, partialMode) {
  const kinds = revalidateFilterKinds(value)
  if (!kinds?.includes('partial')) return kinds
  if (partialMode === 'only') return ['partial']
  if (partialMode === 'exclude') return ['confirmed']
  return kinds
}

// A finding's place on the 0—10 confidence scale, or undefined. `critical: true`
// (not `severity`) stands in for a top score, as does any import: its producer
// emits no confidence, and an unscored finding would disable the range for all.
export function confidenceOnScale(f) {
  if (f.confidence !== undefined) return f.confidence
  if (f.critical === true || f._source) return 10
  return undefined
}

// Whether a finding puts itself on the scale rather than ride an import's stand-in.
const scoresItself = (f) => f.confidence !== undefined || f.critical === true

// Whether the confidence range is a live control over these on-screen rows:
// every row has a place on the scale (else lifting off 0 silently drops some),
// and some row scores itself (a set of unscored imports is all 10s).
export function rangeApplies(groups) {
  return groups.every((g) => g.every((f) => confidenceOnScale(f) !== undefined))
    && groups.some((g) => g.some(scoresItself))
}

// Whether any of a group's rows clears the confidence floor (filters.js
// matchesFilters), a row the pass knocked down reading as 0.
function showsAtConfidence(g, min, kindOf) {
  return g.some((f) => {
    const conf = ['refuted', 'unreachable'].includes(kindOf(f)) ? 0 : confidenceOnScale(f)
    return conf === undefined ? min === 0 : conf >= min
  })
}

// The confidence floor a freshly-loaded set opens on: the lowest of 6, 7, 8
// that fits ~25 groups, never above the best-scored row, then lowered while a
// lower step reveals nothing new. 0 where nothing carries a confidence.
export function defaultConfidenceFloor(groups, tabs) {
  // Source tabs folded under their App tab must not lower the opening floor.
  const visible = groups.map(tabs).filter((g) => g.length > 0)
  if (!visible.some((g) => g.some((f) => confidenceOnScale(f) !== undefined))) return 0
  const countAtMin = (min) => visible.reduce((n, g) =>
    n + (g.some((f) => (confidenceOnScale(f) ?? -1) >= min) ? 1 : 0), 0)
  let base = countAtMin(6) <= 25 ? 6 : countAtMin(7) <= 25 ? 7 : 8
  while (base > 0 && countAtMin(base) === 0) base--
  while (base > 0 && countAtMin(base - 1) === countAtMin(base)) base--
  return base
}

// The floor the default view really applies: none where the range control is
// disabled (rangeApplies), as render.js then resets the bounds to 0—10.
function effectiveFloor(groups, confMin) {
  return rangeApplies(groups) ? confMin : 0
}

// The findings Confirmed may hide at no cost: those represented by Confirmed
// rows, explicitly ruled out, or of a report that opens as an App view on its
// own (`_opensAsApp`, whose own view hides them too). Read before `tabs` folds.
export function confirmedCoverage(groups, tabs, kindOf) {
  // Ruled-out copies removed before rows were merged still vouch for their ids.
  const covered = new Set(groups.ruledOutIds ?? [])
  const confirmed = activeRevalidateKinds('confirmed', '')
  for (const raw of groups) {
    for (const f of raw) {
      if (['refuted', 'unreachable'].includes(kindOf(f)) || f._opensAsApp === true) covered.add(tabKey(f))
    }
  }
  for (const raw of groups) {
    const g = tabs(raw)
    if (g.length === 0) continue
    if (!g.some((f) => confirmed.includes(
      kindOf(f) || (f._source && !f._sourcePass ? 'revalidation' : '')))) continue
    // Folded source copies, and App findings' `revalidateInputs`, are represented
    // by the App row, so a duplicate source-only row elsewhere isn't a cost.
    for (const f of raw) {
      covered.add(tabKey(f))
      if (f.isApp && Array.isArray(f.revalidateInputs)) {
        for (const id of f.revalidateInputs) if (id) covered.add(id)
      }
    }
  }
  return covered
}

// Whether a set opens on Confirmed: Confirmed reaches something on screen,
// and hides no finding the opening range `confMin` would show. A range
// that shows nothing (its ruled-out rows read as 0) hides nothing Confirmed
// would, so it doesn't hold the view on an empty list.
export function confirmedIsDefault(visible, confMin, covered, kindOf) {
  const floor = effectiveFloor(visible, confMin)
  const shown = visible.filter((g) => showsAtConfidence(g, floor, kindOf))
  const kinds = new Set(activeRevalidateKinds('confirmed', ''))
  if (!visible.some((g) => g.some((f) => kinds.has(kindOf(f))))) return false
  return shown.every((g) => g.every((f) => covered.has(tabKey(f))))
}

// The same coverage test evaluates a workspace's basic App view without the
// reader's current lens: the view and the managed server pass the lens to use.
export function canLockConfirmed(groups, { tabs, kindOf, severityMode }) {
  const visible = groups.map(tabs).filter((g) => g.length > 0)
  const covered = confirmedCoverage(groups, tabs, kindOf)
  if (!confirmedIsDefault(visible, defaultConfidenceFloor(groups, tabs), covered, kindOf)) return false
  const floor = effectiveFloor(visible, 6)
  return visible.every((g) => !showsAtConfidence(g, floor, kindOf)
    || !g.some((f) => displayedSeverity(f, severityMode) !== 'low')
    || g.every((f) => covered.has(tabKey(f))))
}
