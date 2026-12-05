// Per-finding triage annotations on a managed server, keyed by finding id alone:
// a finding's triage is shared by every report that carries it. A wire entry is
// null for a cleared one; the client-local `ignoredReports` never rides this wire.
export type TriageBucket = 'inprogress' | 'fixed' | 'invalid' | 'deleted' | 'ignored'

const TRIAGE_BUCKETS: readonly TriageBucket[] = ['inprogress', 'fixed', 'invalid', 'deleted', 'ignored']

// Also the write shape: writes replace the whole entry. `flagged: false` is an
// explicit un-flag tombstone that must round-trip, unlike an absent one.
export type TriageEntryPatch = {
  color?: string
  triage?: TriageBucket
  // Legacy triage history/migration only. New comments use separate records;
  // the managed triage write endpoint rejects this field.
  comment?: string
  fix?: string
  flagged?: boolean
}

// Length caps enforced at the write endpoint so one entry can't balloon a row.
export const MAX_TRIAGE_TEXT = 10_000
export const MAX_TRIAGE_COLOR = 50

// Caps on one write request, which the client batches within; real finding ids
// are 36-char uuids, and the server's default body limit is too small for free text.
export const MAX_TRIAGE_ENTRIES = 200
export const MAX_FINDING_ID = 100
export const MAX_TRIAGE_BODY_BYTES = 262_144

// The most trail events one history read returns (newest first).
export const MAX_TRIAGE_HISTORY = 200

export function isTriageBucket(x: unknown): x is TriageBucket {
  return typeof x === 'string' && (TRIAGE_BUCKETS as readonly string[]).includes(x)
}

// `null` clears the entry; a malformed value is 'invalid' so the endpoint 400s
// rather than store garbage. Null/empty-string fields count as absent; unknown
// keys are ignored.
export function parseTriageEntryPatch(x: unknown): TriageEntryPatch | null | 'invalid' {
  if (x === null) return null
  if (typeof x !== 'object' || Array.isArray(x)) return 'invalid'
  const o = x as Record<string, unknown>
  const out: TriageEntryPatch = {}
  const color = o['color']
  if (color != null) {
    if (typeof color !== 'string' || color.length > MAX_TRIAGE_COLOR) return 'invalid'
    if (color !== '') out.color = color
  }
  const triage = o['triage']
  if (triage != null) {
    if (!isTriageBucket(triage)) return 'invalid'
    out.triage = triage
  }
  for (const key of ['comment', 'fix'] as const) {
    const v = o[key]
    if (v == null) continue
    if (typeof v !== 'string' || v.length > MAX_TRIAGE_TEXT) return 'invalid'
    if (v !== '') out[key] = v
  }
  const flagged = o['flagged']
  if (flagged != null) {
    if (typeof flagged !== 'boolean') return 'invalid'
    out.flagged = flagged
  }
  return out
}
