// Neon Postgres backend for the v1.objstore tables: the same `Handle` and
// queries as the SQLite `openObjstore` in ./store.ts, in Postgres dialect
// (`db` unset). `@neondatabase/serverless` is an OPTIONAL peer dep loaded
// lazily. The byte plane is passed in: production pairs Neon with Vercel
// Blob; tests may inject a local-FS backend.

import type { BlobBackend } from './blob.ts'
import type { AllStmt, GetStmt, RunStmt } from '../db-stmt.ts'
import type { Handle } from './store.ts'
import { type NeonSql, assertDurableSyncCommit, getRowStmt, num, numOrNull, runStmt } from '../db-neon.ts'

// Two-int32 advisory-lock key, distinct from the workspace_revision DDL key
// (db-neon.ts) so the two bootstraps don't serialize against each other.
const DDL_LOCK_KEY_OBJSTORE = 0x6465_7670 // 'depv'
const DDL_LOCK_KEY_OBJSTORE_SUB = 0x6f62_6a73 // 'objs'

// One statement per element: Neon's HTTP transport has no multi-statement
// exec. The CHECKs guard commitPut's version arithmetic against manual edits
// (`num()` only rejects non-safe integers); SQLite carries identical ones.
const SCHEMA_PG = [
  `CREATE TABLE IF NOT EXISTS workspace_object (
     workspace_tag  TEXT    NOT NULL,
     resource_tag   TEXT    NOT NULL,
     version        BIGINT  NOT NULL CHECK (version >= 0),
     incarnation    TEXT    NOT NULL,
     content_hash   TEXT    NOT NULL,
     content_length BIGINT  NOT NULL CHECK (content_length >= 0),
     signature      TEXT    NOT NULL,
     put_at         BIGINT  NOT NULL,
     PRIMARY KEY (workspace_tag, resource_tag)
   )`,
  `CREATE TABLE IF NOT EXISTS workspace_object_staging (
     workspace_tag    TEXT    NOT NULL,
     resource_tag     TEXT    NOT NULL,
     staging_id       TEXT    NOT NULL,
     prev_version     BIGINT  CHECK (prev_version IS NULL OR prev_version >= 0),
     prev_incarnation TEXT,
     expected_length  BIGINT  NOT NULL CHECK (expected_length >= 0),
     content_hash    TEXT    NOT NULL,
     signature       TEXT    NOT NULL,
     begun_at        BIGINT  NOT NULL,
     PRIMARY KEY (workspace_tag, resource_tag, staging_id)
   )`,
  `CREATE INDEX IF NOT EXISTS workspace_object_staging_begun_at_idx
     ON workspace_object_staging (begun_at)`,
]

type LiveDbRow = {
  resource_tag: string; version: number; incarnation: string; content_hash: string; content_length: number
  signature: string; put_at: number
}

function mapLiveRow(r: Record<string, unknown>): LiveDbRow {
  return {
    resource_tag: String(r['resource_tag']),
    version: num(r['version']),
    incarnation: String(r['incarnation']),
    content_hash: String(r['content_hash']),
    content_length: num(r['content_length']),
    signature: String(r['signature']),
    put_at: num(r['put_at']),
  }
}

// A `RETURNING 1 AS ok` statement: `{ ok: 1 }` iff a row matched.
function returningOkStmt<P extends unknown[]>(sql: NeonSql, query: string): GetStmt<P, { ok: number }> {
  return { get: async (...args: P) => {
    const rows = await sql.query(query, args as readonly unknown[]) as Array<{ ok: number | string }>
    const r = rows[0]
    return r ? { ok: num(r.ok) } : undefined
  } }
}

// Per-statement builders keep `openNeonObjstore` within max-lines-per-function.

function buildInsertStaging(sql: NeonSql): RunStmt<[string, string, string, number | null, string | null, number, string, string, number]> {
  return runStmt(sql, `INSERT INTO workspace_object_staging
         (workspace_tag, resource_tag, staging_id, prev_version, prev_incarnation,
          expected_length, content_hash, signature, begun_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`)
}

type StagingRow = {
  prev_version: number | null
  prev_incarnation: string | null
  expected_length: number
  content_hash: string
  signature: string
  begun_at: number
}

function buildSelectStaging(sql: NeonSql): GetStmt<[string, string, string], StagingRow> {
  return { get: async (tag, resourceTag, stagingId) => {
    const rows = await sql.query(
      `SELECT prev_version, prev_incarnation, expected_length, content_hash, signature, begun_at
       FROM workspace_object_staging
       WHERE workspace_tag = $1 AND resource_tag = $2 AND staging_id = $3`,
      [tag, resourceTag, stagingId],
    ) as Array<Record<string, unknown>>
    const r = rows[0]
    if (!r) return undefined
    return {
      prev_version: numOrNull(r['prev_version']),
      prev_incarnation: r['prev_incarnation'] == null ? null : String(r['prev_incarnation']),
      expected_length: num(r['expected_length']),
      content_hash: String(r['content_hash']),
      signature: String(r['signature']),
      begun_at: num(r['begun_at']),
    }
  } }
}

function buildSelectStagingByWsSid(sql: NeonSql): GetStmt<[string, string], unknown> {
  return getRowStmt(sql, `SELECT 1 AS one FROM workspace_object_staging WHERE workspace_tag = $1 AND staging_id = $2`)
}

function buildRefreshStagingBegunAt(sql: NeonSql): RunStmt<[number, string, string, string]> {
  return runStmt(sql, `UPDATE workspace_object_staging SET begun_at = $1
       WHERE workspace_tag = $2 AND resource_tag = $3 AND staging_id = $4`)
}

function buildDeleteStaging(sql: NeonSql): RunStmt<[string, string, string]> {
  return runStmt(sql, `DELETE FROM workspace_object_staging
       WHERE workspace_tag = $1 AND resource_tag = $2 AND staging_id = $3`)
}

function buildDeleteStagingIfStale(sql: NeonSql): GetStmt<[string, string, string, number], { ok: number }> {
  return returningOkStmt(sql, `DELETE FROM workspace_object_staging
       WHERE workspace_tag = $1 AND resource_tag = $2 AND staging_id = $3 AND begun_at < $4
       RETURNING 1 AS ok`)
}

function buildSelectLive(sql: NeonSql): AllStmt<[string], LiveDbRow> {
  return { all: async (tag) => {
    const rows = await sql.query(
      `SELECT resource_tag, version, incarnation, content_hash, content_length,
              signature, put_at
       FROM workspace_object
       WHERE workspace_tag = $1
       ORDER BY resource_tag ASC`,
      [tag],
    ) as Array<Record<string, unknown>>
    return rows.map(mapLiveRow)
  } }
}

function buildSelectLiveOne(sql: NeonSql): GetStmt<[string, string], LiveDbRow> {
  return { get: async (tag, resourceTag) => {
    const rows = await sql.query(
      `SELECT resource_tag, version, incarnation, content_hash, content_length,
              signature, put_at
       FROM workspace_object
       WHERE workspace_tag = $1 AND resource_tag = $2`,
      [tag, resourceTag],
    ) as Array<Record<string, unknown>>
    const r = rows[0]
    return r ? mapLiveRow(r) : undefined
  } }
}

function buildInsertLiveIfAbsent(sql: NeonSql): GetStmt<[string, string, string, string, number, string, number], { ok: number }> {
  return returningOkStmt(sql, `INSERT INTO workspace_object
         (workspace_tag, resource_tag, version, incarnation, content_hash, content_length,
          signature, put_at)
       VALUES ($1, $2, 1, $3, $4, $5, $6, $7)
       ON CONFLICT (workspace_tag, resource_tag) DO NOTHING
       RETURNING 1 AS ok`)
}

function buildUpdateLiveCAS(sql: NeonSql): GetStmt<[string, string, number, string, number, string, number, number, string], { ok: number }> {
  return returningOkStmt(sql, `UPDATE workspace_object
       SET version        = $3,
           content_hash   = $4,
           content_length = $5,
           signature      = $6,
           put_at         = $7
       WHERE workspace_tag = $1 AND resource_tag = $2 AND version = $8 AND incarnation = $9
       RETURNING 1 AS ok`)
}

function buildDeleteLiveCAS(sql: NeonSql): GetStmt<[string, string, number, string], { ok: number }> {
  return returningOkStmt(sql, `DELETE FROM workspace_object
       WHERE workspace_tag = $1 AND resource_tag = $2 AND version = $3 AND incarnation = $4
       RETURNING 1 AS ok`)
}

function buildListAllStaging(sql: NeonSql): AllStmt<[number], { workspace_tag: string; resource_tag: string; staging_id: string; begun_at: number }> {
  return { all: async (staleBefore) => {
    const rows = await sql.query(
      `SELECT workspace_tag, resource_tag, staging_id, begun_at
       FROM workspace_object_staging
       WHERE begun_at < $1`,
      [staleBefore],
    ) as Array<Record<string, unknown>>
    return rows.map((r) => ({
      workspace_tag: String(r['workspace_tag']),
      resource_tag: String(r['resource_tag']),
      staging_id: String(r['staging_id']),
      begun_at: num(r['begun_at']),
    }))
  } }
}

function buildListLiveTags(sql: NeonSql): AllStmt<[], { workspace_tag: string }> {
  return { all: async () => {
    const rows = await sql.query(
      `SELECT DISTINCT workspace_tag FROM workspace_object`,
      [],
    ) as Array<Record<string, unknown>>
    return rows.map((r) => ({ workspace_tag: String(r['workspace_tag']) }))
  } }
}

function buildCountLive(sql: NeonSql): GetStmt<[string], { c: number }> {
  return { get: async (tag) => {
    const rows = await sql.query(
      `SELECT COUNT(*) AS c FROM workspace_object WHERE workspace_tag = $1`,
      [tag],
    ) as Array<{ c: number | string | bigint }>
    const r = rows[0]
    return r ? { c: num(r.c) } : undefined
  } }
}

export async function openNeonObjstore(connectionString: string, blob: BlobBackend): Promise<Handle> {
  // Imported via the local ../neon-driver.ts wrapper so the peer dep stays
  // optional and tests can mock it; cast through `unknown` because the
  // wrapper re-exports a `@ts-ignore`'d module.
  const mod = (await import('../neon-driver.ts')) as unknown as { neon: (url: string) => NeonSql }
  const sql: NeonSql = mod.neon(connectionString)
  // Checked here too, since this plane can be opened without openNeonDb.
  await assertDurableSyncCommit(sql)
  // One transaction so a mid-batch failure rolls back; the xact-scoped
  // advisory lock serializes concurrent replica boots until COMMIT.
  await sql.transaction([
    sql.query(`SELECT pg_advisory_xact_lock($1, $2)`, [DDL_LOCK_KEY_OBJSTORE, DDL_LOCK_KEY_OBJSTORE_SUB]),
    ...SCHEMA_PG.map((stmt) => sql.query(stmt, [])),
  ])

  return {
    blob,
    insertStaging: buildInsertStaging(sql),
    selectStaging: buildSelectStaging(sql),
    selectStagingByWsSid: buildSelectStagingByWsSid(sql),
    refreshStagingBegunAt: buildRefreshStagingBegunAt(sql),
    deleteStaging: buildDeleteStaging(sql),
    deleteStagingIfStale: buildDeleteStagingIfStale(sql),
    selectLive: buildSelectLive(sql),
    selectLiveOne: buildSelectLiveOne(sql),
    insertLiveIfAbsent: buildInsertLiveIfAbsent(sql),
    updateLiveCAS: buildUpdateLiveCAS(sql),
    deleteLiveCAS: buildDeleteLiveCAS(sql),
    listAllStaging: buildListAllStaging(sql),
    listLiveTags: buildListLiveTags(sql),
    countLive: buildCountLive(sql),
  }
}
