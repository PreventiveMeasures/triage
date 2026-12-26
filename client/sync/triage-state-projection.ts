// Bridges the live `state.triage` map and sync's id→entry state in both
// directions. Every write goes through `triage-entry.ts`'s whole-entry
// replace, which the UI's per-id re-render depends on.

import { syncHost } from './host.ts'
import { type TriagePatch, allowsReportIgnores, bucketOf, isReportIgnoreScoped, normalizeEntry, patchEntry, setEntry, setReportIgnored } from '../triage-entry.ts'
import type { Conflict, ConflictProperty, TriageStateMap } from './triage-changeset.ts'

// The full triage the next save represents: `baseState` overlaid with the
// live entries for `ids`. Ids outside `ids` (reports this client doesn't
// have loaded) must be kept, or the next changeset would delete them.
export function effectiveLocalState(baseState: TriageStateMap, ids: Set<string> | Iterable<string>): TriageStateMap {
  // Null prototype: a `__proto__` own key in baseState must not hit
  // Object.prototype's setter and pollute later lookups.
  const out: TriageStateMap = Object.assign(Object.create(null), baseState)
  const state = syncHost().state
  const idsSet: Set<string> = ids instanceof Set ? ids : new Set(ids)
  for (const id of idsSet) {
    // A fresh copy (never aliasing live state); empty entries are dropped.
    const entry = normalizeEntry(state.triage.get(id))
    if (entry) out[id] = entry
    else delete out[id]
  }
  return out
}

// Fill missing local fields of ids entering scope from `baseState` (else the
// next save would delete them from the chain). Local wins; differing values
// come back as conflicts.
export function hydrateStateFromBaseState(baseState: TriageStateMap, ids: Iterable<string>): Conflict[] {
  const state = syncHost().state
  const conflicts: Conflict[] = []
  const reconcile = (id: string, property: ConflictProperty, local: string | undefined, imported: string, patch: TriagePatch) => {
    if (local === undefined) patchEntry(state.triage, id, patch)
    else if (local !== imported) conflicts.push({ id, property, local, imported })
  }
  for (const id of ids) {
    const entry = baseState[id]
    if (!entry || typeof entry !== 'object') continue
    const cur = state.triage.get(id)

    if (entry.color) reconcile(id, 'color', cur?.color, entry.color, { color: entry.color })
    const triageNext = bucketOf(entry)
    if (triageNext) reconcile(id, 'triage', bucketOf(cur), triageNext, { triage: triageNext })
    if (entry.comment) reconcile(id, 'comment', cur?.comment, entry.comment, { comment: entry.comment })
    if (entry.fix) reconcile(id, 'fix', cur?.fix, entry.fix, { fix: entry.fix })

    // Both `true` and `false` are real values, so a peer's stale `true`
    // can't silently re-flag a locally un-flagged entry (or vice versa).
    if (typeof entry.flagged === 'boolean') {
      const local = cur?.flagged
      if (local === undefined) patchEntry(state.triage, id, { flagged: entry.flagged })
      else if (local !== entry.flagged) {
        conflicts.push({
          id, property: 'flagged',
          local: local ? 'flagged' : 'not flagged',
          imported: entry.flagged ? 'flagged' : 'not flagged',
        })
      }
    }

    // Dependency report ignores coexist with shared ignored. For the other
    // statuses retain the mutex and existing local-wins hydration semantics.
    const triageEffectivelySet = !allowsReportIgnores(entry) || !allowsReportIgnores(cur)
    if (triageEffectivelySet || !Array.isArray(entry.ignoredReports)) continue
    for (const r of entry.ignoredReports) {
      if (typeof r !== 'string') continue
      if ((cur?.ignoredReports?.length ?? 0) > 0 && !cur?.ignoredReports?.includes(r)) continue
      setReportIgnored(state.triage, id, r, true, isReportIgnoreScoped(entry, r))
    }
  }
  return conflicts
}

// `decisions` is keyed `${id}:${property}`. The resolver dialog is async, so
// an 'imported' choice is skipped when the local value changed meanwhile
// (that fresh edit wins). `baseState` is the chain's.
export function applyHydrationDecisions(
  conflicts: Conflict[],
  decisions: { [key: string]: 'local' | 'imported' },
  baseState: TriageStateMap,
): void {
  const state = syncHost().state
  for (const c of conflicts) {
    const key = `${c.id}:${c.property}`
    if (decisions[key] !== 'imported') continue
    if (currentLocalValue(c.id, c.property) !== c.local) continue
    if (c.property === 'color') {
      patchEntry(state.triage, c.id, { color: c.imported })
    } else if (c.property === 'comment') {
      patchEntry(state.triage, c.id, { comment: c.imported })
    } else if (c.property === 'fix') {
      patchEntry(state.triage, c.id, { fix: c.imported })
    } else if (c.property === 'triage') {
      // Report ignores lost to the local bucket return with the chain's.
      const base = normalizeEntry(baseState[c.id])
      if (!allowsReportIgnores(state.triage.get(c.id)) && allowsReportIgnores(base)) {
        patchEntry(state.triage, c.id, { ignoredReports: base?.ignoredReports, scopedIgnoredReports: base?.scopedIgnoredReports })
      }
      if (c.imported === 'inprogress' || c.imported === 'fixed' || c.imported === 'invalid' || c.imported === 'deleted' || c.imported === 'ignored') {
        // Mutex — clear the id's per-report ignore alongside the bucket.
        patchEntry(state.triage, c.id, { triage: c.imported, ...(c.imported === 'ignored' ? {} : { ignoredReports: undefined }) })
      } else {
        patchEntry(state.triage, c.id, { triage: undefined })
      }
    } else if (c.property === 'flagged') {
      // 'not flagged' becomes the explicit `false` tombstone, so adopting a
      // peer's un-flag still propagates onward.
      patchEntry(state.triage, c.id, {
        flagged: c.imported === 'flagged' ? true : c.imported === 'not flagged' ? false : undefined,
      })
    }
  }
}

function currentLocalValue(id: string, property: ConflictProperty): string {
  const entry = syncHost().state.triage.get(id)
  if (property === 'color') return entry?.color ?? ''
  if (property === 'triage') return bucketOf(entry) ?? ''
  if (property === 'comment') return entry?.comment ?? ''
  if (property === 'fix') return entry?.fix ?? ''
  if (property === 'flagged') return entry?.flagged === true ? 'flagged' : entry?.flagged === false ? 'not flagged' : ''
  return ''
}

// Replace in-scope live entries. Only shared ignored can coexist with
// dependency report ignores; other buckets win over stale report ignores.
// Out-of-scope entries remain untouched.
export function applyToReactiveState(targetState: TriageStateMap, ids: Set<string> | Iterable<string>): void {
  const state = syncHost().state
  const idsSet: Set<string> = ids instanceof Set ? ids : new Set(ids)
  for (const id of idsSet) {
    const entry = targetState[id]
    const ignoredReports = allowsReportIgnores(entry) ? entry?.ignoredReports : undefined
    setEntry(state.triage, id, { ...entry, ignoredReports })
  }
}
