// Pure operations over a triage map, shared by `state.triage` and the sync
// projection. Renders track `map.get(id)`, so writes replace whole entries
// (never mutate one), skip no-op changes, and delete entries left empty.

import type { TriageBucket, TriageEntry } from './state.ts'

export type TriageMap = Map<string, TriageEntry>

// `undefined` clears a field (`Partial` forbids it under
// exactOptionalPropertyTypes).
export type TriagePatch = { [K in keyof TriageEntry]?: TriageEntry[K] | undefined }

function asBucket(v: unknown): TriageBucket | undefined {
  return v === 'inprogress' || v === 'fixed' || v === 'invalid' || v === 'deleted' || v === 'ignored' ? v : undefined
}

// Older peers and stored blobs may still carry the legacy `deleted: true`.
export function bucketOf(entry: TriageEntry | undefined): TriageBucket | undefined {
  if (!entry) return undefined
  return asBucket(entry.triage) ?? (entry.deleted ? 'deleted' : undefined)
}

// Shared ignores and dependency report ignores have independent scopes.
export function allowsReportIgnores(entry: TriageEntry | undefined): boolean {
  const bucket = bucketOf(entry)
  return bucket === undefined || bucket === 'ignored'
}

export function entryIsEmpty(entry: TriageEntry | undefined): boolean {
  if (!entry) return true
  return !entry.color && !bucketOf(entry) && !entry.comment && !entry.fix
    && !entry.ignoredReports?.length
    && entry.flagged === undefined
}

export function isReportIgnored(map: TriageMap, id: string, report: string): boolean {
  const list = map.get(id)?.ignoredReports
  return Array.isArray(list) && list.includes(report)
}

export function isReportIgnoreScoped(entry: TriageEntry | undefined, report: string): boolean {
  return Array.isArray(entry?.scopedIgnoredReports) && entry.scopedIgnoredReports.includes(report)
}

// Sanitizes a wire or legacy entry, or `undefined` when nothing remains. The
// triage/ignore exclusion is left to callers, as it differs per action.
export function normalizeEntry(src: unknown): TriageEntry | undefined {
  if (!src || typeof src !== 'object') return undefined
  const e = src as {
    color?: unknown, triage?: unknown, comment?: unknown,
    fix?: unknown, flagged?: unknown, ignoredReports?: unknown, scopedIgnoredReports?: unknown, deleted?: unknown,
  }
  const out: TriageEntry = {}
  if (typeof e.color === 'string' && e.color) out.color = e.color
  const bucket = asBucket(e.triage) ?? (e.deleted ? 'deleted' : undefined)
  if (bucket) out.triage = bucket
  if (typeof e.comment === 'string' && e.comment) out.comment = e.comment
  if (typeof e.fix === 'string' && e.fix) out.fix = e.fix
  // `false` is an "explicitly unflagged" tombstone, so both are kept.
  if (typeof e.flagged === 'boolean') out.flagged = e.flagged
  if (Array.isArray(e.ignoredReports)) {
    const reports = e.ignoredReports.filter((r): r is string => typeof r === 'string' && r.length > 0)
    if (reports.length > 0) out.ignoredReports = reports
  }
  if (Array.isArray(e.scopedIgnoredReports) && out.ignoredReports) {
    const scoped = [...new Set(e.scopedIgnoredReports.filter((r): r is string => typeof r === 'string' && out.ignoredReports!.includes(r)))]
    if (scoped.length > 0) out.scopedIgnoredReports = scoped
  }
  return entryIsEmpty(out) ? undefined : out
}

function ignoredEqual(a: string[] | undefined, b: string[] | undefined): boolean {
  const la = a ?? [], lb = b ?? []
  if (la.length !== lb.length) return false
  const seen = new Set(la)
  for (const r of lb) if (!seen.has(r)) return false
  return true
}

// Mirrors `triage-changeset.ts`'s `entriesEqual`.
function entriesEqual(a: TriageEntry | undefined, b: TriageEntry | undefined): boolean {
  const ea = a ?? {}, eb = b ?? {}
  return (ea.color ?? '') === (eb.color ?? '')
    && (bucketOf(ea) ?? '') === (bucketOf(eb) ?? '')
    && (ea.comment ?? '') === (eb.comment ?? '')
    && (ea.fix ?? '') === (eb.fix ?? '')
    && ea.flagged === eb.flagged
    && ignoredEqual(ea.ignoredReports, eb.ignoredReports)
    && ignoredEqual(ea.scopedIgnoredReports, eb.scopedIgnoredReports)
}

export function patchEntry(map: TriageMap, id: string, patch: TriagePatch): boolean {
  return setEntry(map, id, { ...map.get(id), ...patch })
}

// Replaces the entry, deleting it when empty; returns whether the map changed.
export function setEntry(map: TriageMap, id: string, entry: unknown): boolean {
  const next = normalizeEntry(entry)
  const cur = map.get(id)
  if (next === undefined) return map.delete(id)
  if (entriesEqual(cur, next)) return false
  map.set(id, next)
  return true
}

export function setReportIgnored(map: TriageMap, id: string, report: string, ignored: boolean, scoped = false): boolean {
  const cur = map.get(id)
  const set = new Set(cur?.ignoredReports ?? [])
  if (ignored) set.add(report)
  else set.delete(report)
  const markers = new Set(cur?.scopedIgnoredReports ?? [])
  if (ignored && scoped) markers.add(report)
  return patchEntry(map, id, { ignoredReports: set.size > 0 ? [...set] : undefined, scopedIgnoredReports: [...markers] })
}
