// Shared SQL + row mapping for the `workspace_revision` chain, used by both
// ./db.ts (SQLite) and ./db-neon.ts (Postgres) so a query edit can't drift
// between backends. Queries are written in `$N` form; SQLite runs them
// through `toSqlitePlaceholders`. Holds no runtime import from either
// backend, so there's no import cycle.

import type { RevisionRow } from './db.ts'

// Postgres BIGINT can arrive from the Neon driver as a string. Coerce to a
// safe integer for parity with SQLite, and throw on anything else: silently
// returning 0 / null would let bogus values feed seq / head / version
// comparisons. `numOrNull`'s null is reserved for SQL NULL.
export function num(v: unknown): number {
  if (typeof v === 'number' && Number.isSafeInteger(v)) return v
  if (typeof v === 'string' && v.length > 0) {
    const n = Number(v)
    if (Number.isSafeInteger(n)) return n
  }
  if (typeof v === 'bigint' && v >= -9_007_199_254_740_991n && v <= 9_007_199_254_740_991n) {
    return Number(v)
  }
  throw new TypeError(`num: expected safe-integer value, got ${typeof v} ${String(v)}`)
}
export function numOrNull(v: unknown): number | null {
  return v == null ? null : num(v)
}

// `keyframe` collapses to a strict 0 / 1 (anything but 1 is 0); `base` is
// null only on the first revision.
export function mapRevisionRow(r: Record<string, unknown>): RevisionRow {
  return {
    base: (r['base'] as string | null) ?? null,
    id: String(r['id']),
    keyframe: numOrNull(r['keyframe']) === 1 ? 1 : 0,
    nonce: String(r['nonce']),
    ciphertext: String(r['ciphertext']),
    signature: String(r['signature']),
  }
}

// node:sqlite's numbered `?N` form supports reuse, matching how the `$N`
// strings reuse e.g. `$1`. No query here has a literal `$` in a string.
export function toSqlitePlaceholders(query: string): string {
  return query.replaceAll(/\$(\d+)/gu, '?$1')
}

export const HEAD_FOR_SQL =
  `SELECT id FROM workspace_revision WHERE workspace_tag = $1 ORDER BY seq DESC LIMIT 1`
export const SEQ_OF_ID_SQL =
  `SELECT seq FROM workspace_revision WHERE workspace_tag = $1 AND id = $2`
export const LAST_KEYFRAME_SEQ_SQL =
  `SELECT MAX(seq) AS s FROM workspace_revision WHERE workspace_tag = $1 AND keyframe = 1`
export const CHAIN_ALL_SQL =
  `SELECT base, id, keyframe, nonce, ciphertext, signature
  FROM workspace_revision WHERE workspace_tag = $1 ORDER BY seq ASC`
export const CHAIN_AFTER_SQL =
  `SELECT base, id, keyframe, nonce, ciphertext, signature
  FROM workspace_revision WHERE workspace_tag = $1 AND seq > $2 ORDER BY seq ASC`
export const CHAIN_FROM_SQL =
  `SELECT base, id, keyframe, nonce, ciphertext, signature
  FROM workspace_revision WHERE workspace_tag = $1 AND seq >= $2 ORDER BY seq ASC`
// Aliased so the column name is stable across drivers; callers only test
// the row's truthiness.
export const REVISION_EXISTS_SQL =
  `SELECT 1 AS one FROM workspace_revision WHERE workspace_tag = $1 AND id = $2`
// Used by the pubsub receiver: NOTIFY caps payloads at ~8 KB, so the bus
// carries only (tag, revisionId) and the row is re-fetched.
export const REVISION_BY_ID_SQL =
  `SELECT base, id, keyframe, nonce, ciphertext, signature
  FROM workspace_revision WHERE workspace_tag = $1 AND id = $2`

// One statement folds the dup check, the head-equals-base check, the
// server-assigned seq and the INSERT; it returns `seq` only when both gates
// pass. Params: $1 tag, $2 id, $3 base, $4 keyframe, $5 nonce,
// $6 ciphertext, $7 signature, $8 created_at.
//
// `nullSafeEq` must be NULL-safe so the first revision (base NULL against an
// empty chain's NULL head) matches. Not exported: it interpolates into SQL,
// and is only ever called with the two literals below.
function buildGatedInsertSql(nullSafeEq: string): string {
  return `INSERT INTO workspace_revision
       (workspace_tag, seq, id, base, keyframe, nonce, ciphertext, signature, created_at)
     SELECT $1,
            COALESCE((SELECT MAX(seq) FROM workspace_revision WHERE workspace_tag = $1), 0) + 1,
            $2, $3, $4, $5, $6, $7, $8
     WHERE NOT EXISTS (SELECT 1 FROM workspace_revision WHERE workspace_tag = $1 AND id = $2)
       AND (SELECT id FROM workspace_revision WHERE workspace_tag = $1 ORDER BY seq DESC LIMIT 1)
           ${nullSafeEq} $3
     RETURNING seq`
}

export const GATED_INSERT_SQL_PG = buildGatedInsertSql('IS NOT DISTINCT FROM')
export const GATED_INSERT_SQL_SQLITE = toSqlitePlaceholders(buildGatedInsertSql('IS'))
