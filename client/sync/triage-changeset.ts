// Pure triage-changeset algebra: diff, apply, equality, rebase and the
// three-way conflict scan. No module state or I/O.

import type { TriageEntry } from './host.ts'
import { allowsReportIgnores, bucketOf, normalizeEntry } from '../triage-entry.ts'

export type ConflictProperty = 'color' | 'triage' | 'comment' | 'fix' | 'flagged'

export type Conflict = {
  id: string
  property: ConflictProperty
  local: string
  imported: string
}

export type TriageStateMap = { [id: string]: TriageEntry | undefined }
export type Changeset = { [id: string]: TriageEntry | null | undefined }

type Normalizer = (entry: TriageEntry | null | undefined) => string

// Every "no value" shape normalizes to '', so a side that merely lacks a
// property never conflicts with one that has it.
function stringField(field: 'color' | 'comment' | 'fix'): Normalizer {
  return (entry) => {
    const value = entry?.[field]
    return typeof value === 'string' ? value : ''
  }
}

const CONFLICT_PROPERTIES: ReadonlyArray<{ name: ConflictProperty, norm: Normalizer }> = [
  { name: 'color', norm: stringField('color') },
  { name: 'triage', norm: (entry) => bucketOf(entry ?? undefined) ?? '' },
  { name: 'comment', norm: stringField('comment') },
  { name: 'fix', norm: stringField('fix') },
  // `false` (explicitly unflagged) is a real value that can disagree with a
  // stale `true`; '' is reserved for unset.
  { name: 'flagged', norm: (entry) => entry?.flagged === true ? 'flagged' : entry?.flagged === false ? 'not flagged' : '' },
]

// Three-way conflicts (against `oldBaseState`) between the overlay and the
// chain's new baseState, so an unset on one side isn't lost to a change on
// the other. Only overlay ids are checked; overlay `null` = user deleted.
export function collectChainConflicts(
  overlay: Changeset,
  oldBaseState: TriageStateMap,
  newBaseState: TriageStateMap,
  preserveKnownIds?: ReadonlySet<string>,
): Conflict[] {
  const conflicts: Conflict[] = []
  for (const id of Object.keys(overlay)) {
    for (const { name, norm } of CONFLICT_PROPERTIES) {
      const oldVal = norm(oldBaseState[id])
      const localVal = norm(overlay[id])
      const chainVal = norm(newBaseState[id])
      const localChanged = localVal !== oldVal || preserveKnownIds?.has(id)
      const chainChanged = chainVal !== oldVal
      if (localChanged && chainChanged && localVal !== chainVal) {
        conflicts.push({ id, property: name, local: localVal, imported: chainVal })
      }
    }
  }
  return conflicts
}

// Set equality: peers may order the same report names differently.
function ignoredReportsEqual(a: unknown, b: unknown): boolean {
  const la: string[] = Array.isArray(a) ? a : []
  const lb: string[] = Array.isArray(b) ? b : []
  if (la.length !== lb.length) return false
  const seen = new Set(la)
  for (const r of lb) if (!seen.has(r)) return false
  return true
}

function entriesEqual(a: TriageEntry, b: TriageEntry): boolean {
  // Legacy `deleted: true` compares as the 'deleted' bucket.
  const triageA = a.triage ?? (a.deleted ? 'deleted' : '')
  const triageB = b.triage ?? (b.deleted ? 'deleted' : '')
  return a.color === b.color
    && triageA === triageB
    && (a.comment ?? '') === (b.comment ?? '')
    && (a.fix ?? '') === (b.fix ?? '')
    && a.flagged === b.flagged
    && ignoredReportsEqual(a.ignoredReports, b.ignoredReports)
    && ignoredReportsEqual(a.scopedIgnoredReports, b.scopedIgnoredReports)
}

export function statesEqual(a: TriageStateMap, b: TriageStateMap): boolean {
  const ids = new Set([...Object.keys(a), ...Object.keys(b)])
  for (const id of ids) {
    if (!entriesEqual(a[id] ?? {}, b[id] ?? {})) return false
  }
  return true
}

function rebaseIgnoredReports(base: string[] = [], local: string[] = [], remote: string[] = []): string[] {
  const before = new Set(base)
  const current = new Set(local)
  const merged = new Set(remote)
  for (const report of before) if (!current.has(report)) merged.delete(report)
  for (const report of current) if (!before.has(report)) merged.add(report)
  return [...merged]
}

// Replay only fields the local user changed, so peer edits to other fields
// survive. After an anchor reset (`preserveKnownIds`), known values and local
// clears stay as local intent until conflicts are resolved.
export function rebaseLocalState(base: TriageStateMap, local: TriageStateMap, remote: TriageStateMap, preserveKnownIds?: ReadonlySet<string>): TriageStateMap {
  const out: TriageStateMap = Object.assign(Object.create(null), remote)
  for (const id of new Set([...Object.keys(base), ...Object.keys(local), ...(preserveKnownIds ?? [])])) {
    const preserveEntry = preserveKnownIds?.has(id)
    const before = normalizeEntry(base[id]) ?? {}
    const current = normalizeEntry(local[id]) ?? {}
    const merged = { ...normalizeEntry(remote[id]) }
    for (const field of ['color', 'comment', 'fix', 'flagged'] as const) {
      if (before[field] !== current[field] || preserveEntry) {
        // Assign through a patch so TS retains each field's value type.
        Object.assign(merged, { [field]: current[field] })
      }
    }
    // Shared ignored and dependency report ignores are independent. Other
    // buckets retain the mutex; conflicts between those and ignores keep the
    // local choice. Merge independent report additions/removals per report.
    if (preserveEntry || before.triage !== current.triage || !ignoredReportsEqual(before.ignoredReports, current.ignoredReports)) {
      const independentIgnores = !preserveEntry && allowsReportIgnores(current) && allowsReportIgnores(merged)
      const reports = independentIgnores
        ? rebaseIgnoredReports(before.ignoredReports, current.ignoredReports, merged.ignoredReports)
        : current.ignoredReports ?? []
      if (!independentIgnores || before.triage !== current.triage) {
        if (current.triage === undefined) delete merged.triage
        else merged.triage = current.triage
      }
      if (reports.length === 0) delete merged.ignoredReports
      else merged.ignoredReports = reports
    }
    // Classification is monotonic for retained report ignores; keep either
    // peer's marker while normalizing away markers for removed scopes.
    merged.scopedIgnoredReports = [...new Set([...(current.scopedIgnoredReports ?? []), ...(merged.scopedIgnoredReports ?? [])])]
    const entry = normalizeEntry(merged)
    if (entry) out[id] = entry
    else delete out[id]
  }
  return out
}

// `null` in the changeset deletes the id.
export function applyChangeset(baseState: TriageStateMap, changeset: Changeset): TriageStateMap {
  // Null prototype: a peer-sent `__proto__` key must become an inert own
  // property, not hit Object.prototype's setter and pollute later lookups.
  const out: TriageStateMap = Object.assign(Object.create(null), baseState)
  for (const [id, entry] of Object.entries(changeset)) {
    if (entry === null) delete out[id]
    else if (entry !== undefined) out[id] = entry
  }
  return out
}

export function computeChangeset(base: TriageStateMap, target: TriageStateMap): Changeset {
  // Null prototype for the same `__proto__` reason as `applyChangeset`.
  const changeset: Changeset = Object.create(null)
  const ids = new Set([...Object.keys(base), ...Object.keys(target)])
  for (const id of ids) {
    const b = base[id] ?? {}
    const t = target[id] ?? {}
    if (!entriesEqual(b, t)) changeset[id] = target[id] ?? null
  }
  return changeset
}

export function changesetEmpty(cs: Changeset): boolean {
  for (const _ in cs) return false
  return true
}
