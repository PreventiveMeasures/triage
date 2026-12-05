// Neon Postgres backend for `workspace_revision`: the same `Handle` as the
// SQLite `openDb` in ./db.ts (with `db` unset), Postgres dialect on the wire.
// `@neondatabase/serverless` is an optional peer dep, loaded lazily in
// `openNeonDb` so a SQLite-only deployment never needs it. Uses
// `sql.query(text, params)` throughout: the queries are composed strings, and
// the 0.x function-call form was removed in the driver's 1.0.

import type { AllStmt, GetStmt, RunStmt } from './db-stmt.ts'
import { type CommitResult, type Handle, type RevisionInsert, type RevisionRow, isUniqueViolation } from './db.ts'
import {
  CHAIN_AFTER_SQL, CHAIN_ALL_SQL, CHAIN_FROM_SQL, GATED_INSERT_SQL_PG, HEAD_FOR_SQL,
  LAST_KEYFRAME_SEQ_SQL, REVISION_BY_ID_SQL, REVISION_EXISTS_SQL, SEQ_OF_ID_SQL,
  mapRevisionRow, num, numOrNull,
} from './db-revision-sql.ts'

// Re-exported for the objstore Neon plane (./objstore/store-neon.ts).
export { num, numOrNull }

// Minimal structural type for the `neon()` callable (the peer dep's own
// types may be absent). `transaction` pipelines `BEGIN; …; COMMIT` in one
// round-trip, so a batch applies atomically. It is typed against the query
// promise so passing a non-query promise is a compile error, not an opaque
// driver rejection.
type NeonQueryPromise = ReturnType<NeonQueryCall>
type NeonQueryCall = (queryText: string, params?: readonly unknown[]) => Promise<unknown[]>
export type NeonSql = {
  query: NeonQueryCall
  transaction: (queries: NeonQueryPromise[]) => Promise<unknown[][]>
}

// Two-int32 key for `pg_advisory_xact_lock`: the same on every replica so
// concurrent boots converge on one DDL run, and distinct from the objstore
// bootstrap's key so the two don't serialize against each other.
const DDL_LOCK_KEY_REVISION = 0x6465_7670 // 'depv'
const DDL_LOCK_KEY_REVISION_SUB = 0x7273_6e72 // 'rsnr'

// Levels that preserve the ack-implies-durable contract (SQLite uses
// `synchronous = FULL`). Only `off` is rejected: it skips the primary's WAL
// fsync, so a crash right after an ack can lose the committed row.
const DURABLE_SYNC_COMMIT_LEVELS = new Set(['local', 'on', 'remote_write', 'remote_apply'])

export async function assertDurableSyncCommit(sql: NeonSql): Promise<void> {
  const rows = await sql.query(`SHOW synchronous_commit`, []) as Array<{ synchronous_commit?: unknown }>
  const level = String(rows[0]?.synchronous_commit ?? '').trim().toLowerCase()
  if (!DURABLE_SYNC_COMMIT_LEVELS.has(level)) {
    throw new Error(
      `Neon endpoint has synchronous_commit='${level}' — refuses to start because server acks ` +
      `imply durable commit; configure the Postgres role / project to use 'local', 'on' (default), ` +
      `'remote_write', or 'remote_apply'.`,
    )
  }
}

// One statement per element: Neon's HTTP transport has no multi-statement
// exec. BIGINT so long-lived workspaces can't overflow `seq` / `created_at`.
// STRICT-equivalent typing is Postgres' default, but the keyframe CHECK is
// still needed (as on SQLite): a direct `keyframe = 2` write would coerce to
// 0 and diverge from the signed canonical. No separate (workspace_tag, id)
// index: Postgres' UNIQUE constraint already builds one.
const SCHEMA_PG = [
  `CREATE TABLE IF NOT EXISTS workspace_revision (
     workspace_tag TEXT NOT NULL,
     seq BIGINT NOT NULL,
     id TEXT NOT NULL,
     base TEXT,
     keyframe SMALLINT NOT NULL DEFAULT 0 CHECK (keyframe IN (0, 1)),
     nonce TEXT NOT NULL,
     ciphertext TEXT NOT NULL,
     signature TEXT NOT NULL,
     created_at BIGINT NOT NULL,
     PRIMARY KEY (workspace_tag, seq),
     UNIQUE (workspace_tag, id)
   )`,
]

// Statement builders for queries whose positional args map straight to
// `$1..$N` and whose rows need no coercion; shared with store-neon.ts.
export function runStmt<P extends unknown[]>(sql: NeonSql, query: string): RunStmt<P> {
  return { run: async (...args: P) => { await sql.query(query, args as readonly unknown[]) } }
}

// `undefined` on an empty result, matching the SQLite `wrapGet` contract.
export function getRowStmt<P extends unknown[], T>(sql: NeonSql, query: string): GetStmt<P, T> {
  return { get: async (...args: P) => (await sql.query(query, args as readonly unknown[]) as T[])[0] }
}

function buildSeqOfId(sql: NeonSql): GetStmt<[string, string], { seq: number }> {
  return { get: async (tag, id) => {
    const rows = await sql.query(SEQ_OF_ID_SQL, [tag, id]) as Array<{ seq: number | string }>
    const seq = numOrNull(rows[0]?.seq)
    return seq == null ? undefined : { seq }
  } }
}

function buildLastKeyframeSeq(sql: NeonSql): GetStmt<[string], { s: number | null }> {
  return { get: async (tag) => {
    const rows = await sql.query(LAST_KEYFRAME_SEQ_SQL, [tag]) as Array<{ s: number | string | null }>
    const r = rows[0]
    return r ? { s: numOrNull(r.s) } : undefined
  } }
}

function buildChain<P extends unknown[]>(sql: NeonSql, query: string): AllStmt<P, RevisionRow> {
  return { all: async (...args: P) => {
    const rows = await sql.query(query, args as readonly unknown[]) as Array<Record<string, unknown>>
    return rows.map(mapRevisionRow)
  } }
}

function buildRevisionById(sql: NeonSql): GetStmt<[string, string], RevisionRow> {
  return { get: async (tag, id) => {
    const rows = await sql.query(REVISION_BY_ID_SQL, [tag, id]) as Array<Record<string, unknown>>
    const r = rows[0]
    return r ? mapRevisionRow(r) : undefined
  } }
}

// Atomic commit with NO advisory lock. The gated INSERT reads head and
// MAX(seq) from one READ COMMITTED statement snapshot, so a cross-replica
// racer either computes the same seq and hits the (workspace_tag, seq) PK
// (→ recovery → stale-base) or sees the advanced head and inserts nothing
// (→ stale-base); never a fork. PGlite is single-connection, so this
// argument still lacks a real two-connection Postgres test.
function tryCommitNeon(sql: NeonSql): (input: RevisionInsert) => Promise<CommitResult> {
  return async ({ tag, id, base, keyframe, nonce, ciphertext, signature }) => {
    let results: unknown[][]
    try {
      results = await sql.transaction([
        sql.query(
          GATED_INSERT_SQL_PG,
          [tag, id, base ?? null, keyframe === true ? 1 : 0, nonce, ciphertext, signature, Date.now()],
        ),
        // Read AFTER the INSERT: without a lock, reads taken before it could
        // miss a concurrent duplicate and misreport a retransmit as stale-base.
        sql.query(REVISION_EXISTS_SQL, [tag, id]),
        sql.query(HEAD_FOR_SQL, [tag]),
      ])
    } catch (err) {
      // A racer (or an admin INSERT) landed our seq or id first. Refetch and
      // report like the SQLite path, so the originator gets a catch-up
      // instead of a raw driver rejection.
      if (!isUniqueViolation(err)) throw err
      const dupRows = await sql.query(REVISION_EXISTS_SQL, [tag, id]) as Array<unknown>
      if (dupRows.length > 0) return { kind: 'inserted' }
      const headRows = await sql.query(HEAD_FOR_SQL, [tag]) as Array<{ id: string }>
      return { kind: 'stale-base', head: headRows[0]?.id ?? null }
    }
    const [insertRows, dupRows, headRows] = results as [unknown[], unknown[], Array<{ id: string }>]
    if (insertRows.length > 0) return { kind: 'inserted' }
    if (dupRows.length > 0) return { kind: 'duplicate' }
    return { kind: 'stale-base', head: headRows[0]?.id ?? null }
  }
}

export async function openNeonDb(connectionString: string): Promise<Handle> {
  // Via ./neon-driver.ts rather than the bare specifier so tests can
  // `mock.module` it (the optional peer dep may not resolve). Cast through
  // `unknown`: the wrapper re-exports a `@ts-ignore`'d module.
  const mod = (await import('./neon-driver.ts')) as unknown as { neon: (url: string) => NeonSql }
  const sql: NeonSql = mod.neon(connectionString)
  await assertDurableSyncCommit(sql)
  // One pipelined transaction so a mid-batch network failure rolls back, and
  // a transaction-scoped advisory lock so concurrent replica boots serialize
  // (`IF NOT EXISTS` then makes the second a no-op).
  await sql.transaction([
    sql.query(`SELECT pg_advisory_xact_lock($1, $2)`, [DDL_LOCK_KEY_REVISION, DDL_LOCK_KEY_REVISION_SUB]),
    ...SCHEMA_PG.map((stmt) => sql.query(stmt, [])),
  ])

  // `db` and `gatedInsert` are SQLite-only; the gated INSERT lives inside
  // tryCommitNeon's transaction.
  return {
    headFor: getRowStmt<[string], { id: string }>(sql, HEAD_FOR_SQL),
    seqOfId: buildSeqOfId(sql),
    lastKeyframeSeq: buildLastKeyframeSeq(sql),
    chainAll: buildChain<[string]>(sql, CHAIN_ALL_SQL),
    chainAfterSeq: buildChain<[string, number]>(sql, CHAIN_AFTER_SQL),
    chainFromSeq: buildChain<[string, number]>(sql, CHAIN_FROM_SQL),
    revisionExists: getRowStmt<[string, string], unknown>(sql, REVISION_EXISTS_SQL),
    revisionById: buildRevisionById(sql),
    tryCommit: tryCommitNeon(sql),
    // The serverless HTTP client is stateless — nothing to close.
    close: async () => {},
  }
}
