// Metadata plane for the v1.objstore protocol extension (SQLite here, Neon in
// ./store-neon.ts). Shares server-e2e/db.ts's DatabaseSync but owns its tables:
//   workspace_object         — one row per LIVE resource (no tombstones: new
//                              subscribers must not learn a deleted resource
//                              ever existed).
//   workspace_object_staging — one row per IN-FLIGHT upload, so a restart
//                              between begin and commit can be reaped.
// Bytes live in a BlobBackend (./blob.ts), content-addressed, so commit is a
// plain version compare-and-set on the row — no lock. Commit/delete order
// leaves at most a stranded blob after a crash, never a row pointing at nothing:
//   PUT commit:  durable staging → promote → DB CAS
//   DELETE:      DB row drop (the reaper GCs the unreferenced blob)

import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { type BlobBackend } from './blob.ts'
import { openFsBlobBackend } from './blob-fs.ts'
import { stagingFilePath } from './fs.ts'
import { type AllStmt, type GetStmt, type RunStmt, wrapAll, wrapGet, wrapRun } from '../db-stmt.ts'
import { errMsg, randomId } from '../util.ts'

// 1h, comfortably over a 50 MiB upload on a slow line. Staging rows older than
// this are reaped; it's also the live-blob GC grace window.
export const STAGING_TTL_MS_DEFAULT = 60 * 60 * 1000

// STRICT enforces column types but not value ranges, so the CHECKs stop a
// manual `SET version = -1` from corrupting commitPut's version arithmetic.
// Mirrors the Neon schema in store-neon.ts.
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS workspace_object (
    workspace_tag  TEXT    NOT NULL,
    resource_tag   TEXT    NOT NULL,
    version        INTEGER NOT NULL CHECK (version >= 0),
    incarnation    TEXT    NOT NULL,
    content_hash   TEXT    NOT NULL,
    content_length INTEGER NOT NULL CHECK (content_length >= 0),
    signature      TEXT    NOT NULL,
    put_at         INTEGER NOT NULL,
    PRIMARY KEY (workspace_tag, resource_tag)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS workspace_object_staging (
    workspace_tag    TEXT    NOT NULL,
    resource_tag     TEXT    NOT NULL,
    staging_id       TEXT    NOT NULL,
    prev_version     INTEGER CHECK (prev_version IS NULL OR prev_version >= 0),
    prev_incarnation TEXT,
    expected_length  INTEGER NOT NULL CHECK (expected_length >= 0),
    content_hash    TEXT    NOT NULL,
    signature       TEXT    NOT NULL,
    begun_at        INTEGER NOT NULL,
    PRIMARY KEY (workspace_tag, resource_tag, staging_id)
  ) STRICT;

  CREATE INDEX IF NOT EXISTS workspace_object_staging_begun_at_idx
    ON workspace_object_staging (begun_at);
`

// One LIVE row. `putAt` is a server-only debug column the wire never carries
// (see `objectMetaWire`).
export type ObjectRow = {
  resourceTag: string
  version: number
  // Minted on each first write and kept across version bumps. A delete +
  // recreate gets a FRESH incarnation, so the commit CAS can tell a stale
  // `prev` from a recreated resource at the same version number.
  incarnation: string
  contentHash: string
  contentLength: number
  signature: string
  putAt: number
}

export type BeginPutInput = {
  workspaceTag: string
  resourceTag: string
  // The (version, incarnation) the client believes is live; both null for a
  // first write. Always an inseparable pair.
  prevVersion: number | null
  prevIncarnation: string | null
  expectedLength: number
  contentHash: string
  signature: string
}

// `filePath` (the on-disk staging path) is set only for FS-backed handles;
// production never reads it, tests use it to write fixture bytes.
export type BeginPutResult =
  | { ok: true; stagingId: string; filePath?: string }
  | { ok: false; reason: 'conflict'; conflict: ObjectRow | null }
  | { ok: false; reason: 'workspace-full' }

export type CommitPutInput = {
  workspaceTag: string
  resourceTag: string
  stagingId: string
  // Staging size the caller already observed for THIS stagingId after its
  // upload finished; lets commitPut skip its own stat (one fewer Vercel HEAD).
  observedSize?: number
}

export type CommitPutResult =
  | { ok: true; row: ObjectRow }
  | { ok: false; reason: 'no-staging' | 'size-mismatch' | 'io-error' | 'conflict'; conflict?: ObjectRow }

export type DeleteResult =
  | { ok: true; deletedVersion: number }
  | { ok: false; reason: 'not-found' | 'conflict'; conflict?: ObjectRow }

// SELECT row shape (snake_case); `rowFromDb` maps it to `ObjectRow`.
type DbRow = {
  resource_tag: string; version: number; incarnation: string; content_hash: string; content_length: number
  signature: string; put_at: number
}

// Prepared statements + the byte-plane backend, held for process lifetime.
// No in-process mutex: correctness rests on the commit/delete version-CAS,
// immutable content-addressed blobs, and the reaper's grace window +
// conditional staging delete — all of which hold across replicas too.
export type Handle = {
  // SQLite only (unset on Neon); test fixture SQL goes through it.
  db?: DatabaseSync
  blob: BlobBackend
  // FS backend root, for tests computing canonical paths. Unset otherwise.
  dir?: string
  insertStaging: RunStmt<[string, string, string, number | null, string | null, number, string, string, number]>
  selectStaging: GetStmt<[string, string, string], {
    prev_version: number | null
    prev_incarnation: string | null
    expected_length: number
    content_hash: string
    signature: string
    begun_at: number
  }>
  selectStagingByWsSid: GetStmt<[string, string], unknown>
  refreshStagingBegunAt: RunStmt<[number, string, string, string]>
  deleteStaging: RunStmt<[string, string, string]>
  // (tag, res, sid, staleBefore): deletes the row IFF `begun_at < staleBefore`,
  // returning `{ ok: 1 }` only if a row was removed. A concurrent
  // `refreshStagingBegunAt` makes the predicate fail atomically.
  deleteStagingIfStale: GetStmt<[string, string, string, number], { ok: number }>
  selectLive: AllStmt<[string], DbRow>
  selectLiveOne: GetStmt<[string, string], DbRow>
  // Commit CAS, one per commit: `insertLiveIfAbsent` for a first write
  // (version 1 IF ABSENT), `updateLiveCAS` for a re-upload (bump IFF the
  // version + incarnation still match). `{ ok: 1 }` iff we won; undefined →
  // a racer got there first (caller → conflict).
  insertLiveIfAbsent: GetStmt<[string, string, string, string, number, string, number], { ok: number }>
  updateLiveCAS: GetStmt<[string, string, number, string, number, string, number, number, string], { ok: number }>
  // Drops the row only while (version, incarnation) still match, so a stale
  // delete can't destroy a row a concurrent commit just bumped.
  deleteLiveCAS: GetStmt<[string, string, number, string], { ok: number }>
  // `[staleBefore]`: only rows with `begun_at < staleBefore`, so the sweep
  // uses the begun_at index and is O(stale rows).
  listAllStaging: AllStmt<[number], { workspace_tag: string; resource_tag: string; staging_id: string; begun_at: number }>
  listLiveTags: AllStmt<[], { workspace_tag: string }>
  countLive: GetStmt<[string], { c: number }>
}

// SQLite-backed Handle with `db` guaranteed, so SQLite-coupled call sites
// (shutdown plumbing, SQLite tests) need no non-null assertion.
export type SqliteHandle = Handle & { db: DatabaseSync }

// Caps live resources per workspace so a seed holder can't grow
// `workspace_object` without bound. Checked at beginPut for NEW resources only;
// not atomic with the insert, so concurrent begins may overshoot slightly
// (a soft policy bound, not a security invariant).
export const MAX_RESOURCES_PER_WORKSPACE = 100

// Per-upload byte cap, shared by the WS and REST planes.
export const MAX_CONTENT_LENGTH = 100 * 1024 * 1024

const TAG_RE = /^[\w-]+$/u
const CONTENT_HASH_RE = /^[\w-]{43}$/u   // 32 raw bytes → 43 b64url chars (no padding)
const SIG_RE = /^[\w-]{86}$/u            // 64 raw bytes → 86 b64url chars (no padding)
const STAGING_ID_RE = /^[\w-]{22}$/u     // 16 raw bytes → 22 b64url chars (no padding)
const MAX_TAG_LEN = 256

// Strict wire-shape gates: a malformed value means a buggy client or a
// fuzzer, so it's dropped before anything is stored.
export function isValidTag(s: unknown): s is string {
  return typeof s === 'string' && s.length > 0 && s.length <= MAX_TAG_LEN && TAG_RE.test(s)
}
export function isValidContentHash(s: unknown): s is string {
  return typeof s === 'string' && CONTENT_HASH_RE.test(s)
}
export function isValidSignature(s: unknown): s is string {
  return typeof s === 'string' && SIG_RE.test(s)
}
// The `randomId()` shape. Also checked on reaper path construction so a
// tampered row's `staging_id` can't steer an unlink outside OBJSTORE_DIR.
export function isValidStagingId(s: unknown): s is string {
  return typeof s === 'string' && STAGING_ID_RE.test(s)
}
// Incarnations are `randomId()`s too, so they share the staging-id shape.
export function isValidIncarnation(s: unknown): s is string {
  return typeof s === 'string' && STAGING_ID_RE.test(s)
}

function rowFromDb(r: DbRow): ObjectRow {
  return {
    resourceTag: r.resource_tag, version: r.version, incarnation: r.incarnation, contentHash: r.content_hash,
    contentLength: r.content_length, signature: r.signature, putAt: r.put_at,
  }
}

// The live-row fields every objstore wire frame carries (never `putAt`); one
// projection so the emit sites can't drift.
export type ObjectMetaWire = {
  resourceTag: string; version: number; incarnation: string; contentHash: string; contentLength: number; signature: string
}
export function objectMetaWire(row: ObjectRow): ObjectMetaWire {
  return {
    resourceTag: row.resourceTag, version: row.version, incarnation: row.incarnation, contentHash: row.contentHash,
    contentLength: row.contentLength, signature: row.signature,
  }
}

// SQLite + local-FS pairing (the only one the single-process SQLite plane
// supports). Takes the FS root as a string so test fixtures stay simple. The
// caller owns `db`, so the Handle has no close().
export function openObjstore(db: DatabaseSync, dir: string): SqliteHandle {
  // Eagerly, so the reaper's startup sweep over an empty root doesn't ENOENT.
  mkdirSync(dir, { recursive: true })
  db.exec(SCHEMA)
  // `CREATE TABLE IF NOT EXISTS … STRICT` doesn't upgrade an existing
  // non-STRICT table, and losing strict typing opens an operator-attack path.
  for (const name of ['workspace_object', 'workspace_object_staging']) {
    const meta = db.prepare(`SELECT strict FROM pragma_table_list WHERE schema = 'main' AND name = ?`).get(name) as { strict: number } | undefined
    if (meta && meta.strict !== 1) throw new Error(`${name} is non-STRICT — migrate before booting`)
  }
  return {
    db,
    blob: openFsBlobBackend(dir),
    dir,
    insertStaging: wrapRun(db.prepare(`
      INSERT INTO workspace_object_staging
        (workspace_tag, resource_tag, staging_id, prev_version, prev_incarnation,
         expected_length, content_hash, signature, begun_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)),
    selectStaging: wrapGet(db.prepare(`
      SELECT prev_version, prev_incarnation, expected_length, content_hash, signature, begun_at
      FROM workspace_object_staging
      WHERE workspace_tag = ? AND resource_tag = ? AND staging_id = ?
    `)),
    // By (ws, sid) only: the staging filename doesn't carry resource_tag.
    selectStagingByWsSid: wrapGet(db.prepare(
      `SELECT 1 FROM workspace_object_staging WHERE workspace_tag = ? AND staging_id = ?`,
    )),
    refreshStagingBegunAt: wrapRun(db.prepare(
      `UPDATE workspace_object_staging SET begun_at = ? WHERE workspace_tag = ? AND resource_tag = ? AND staging_id = ?`,
    )),
    deleteStaging: wrapRun(db.prepare(`
      DELETE FROM workspace_object_staging
      WHERE workspace_tag = ? AND resource_tag = ? AND staging_id = ?
    `)),
    deleteStagingIfStale: wrapGet(db.prepare(`
      DELETE FROM workspace_object_staging
      WHERE workspace_tag = ? AND resource_tag = ? AND staging_id = ? AND begun_at < ?
      RETURNING 1 AS ok
    `)),
    selectLive: wrapAll(db.prepare(`
      SELECT resource_tag, version, incarnation, content_hash, content_length,
             signature, put_at
      FROM workspace_object
      WHERE workspace_tag = ?
      ORDER BY resource_tag ASC
    `)),
    selectLiveOne: wrapGet(db.prepare(`
      SELECT resource_tag, version, incarnation, content_hash, content_length,
             signature, put_at
      FROM workspace_object
      WHERE workspace_tag = ? AND resource_tag = ?
    `)),
    // Bind order: (tag, res, incarnation, hash, len, sig, put_at); version is 1.
    insertLiveIfAbsent: wrapGet(db.prepare(`
      INSERT INTO workspace_object
        (workspace_tag, resource_tag, version, incarnation, content_hash, content_length,
         signature, put_at)
      VALUES (?, ?, 1, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace_tag, resource_tag) DO NOTHING
      RETURNING 1 AS ok
    `)),
    // Bind order: (tag, res, nextVersion, hash, len, sig, put_at,
    // expectedVersion, expectedIncarnation).
    updateLiveCAS: wrapGet(db.prepare(`
      UPDATE workspace_object
      SET version        = ?3,
          content_hash   = ?4,
          content_length = ?5,
          signature      = ?6,
          put_at         = ?7
      WHERE workspace_tag = ?1 AND resource_tag = ?2 AND version = ?8 AND incarnation = ?9
      RETURNING 1 AS ok
    `)),
    deleteLiveCAS: wrapGet(db.prepare(`
      DELETE FROM workspace_object
      WHERE workspace_tag = ? AND resource_tag = ? AND version = ? AND incarnation = ?
      RETURNING 1 AS ok
    `)),
    listAllStaging: wrapAll(db.prepare(`
      SELECT workspace_tag, resource_tag, staging_id, begun_at
      FROM workspace_object_staging
      WHERE begun_at < ?
    `)),
    listLiveTags: wrapAll(db.prepare(`
      SELECT DISTINCT workspace_tag FROM workspace_object
    `)),
    countLive: wrapGet(db.prepare(`
      SELECT COUNT(*) AS c FROM workspace_object WHERE workspace_tag = ?
    `)),
  }
}

export async function getLive(handle: Handle, tag: string, resourceTag: string): Promise<ObjectRow | null> {
  const row = await handle.selectLiveOne.get(tag, resourceTag)
  return row ? rowFromDb(row) : null
}

export async function listLive(handle: Handle, tag: string): Promise<ObjectRow[]> {
  const rows = await handle.selectLive.all(tag)
  return rows.map(rowFromDb)
}

// Checks the precondition, mints a staging id and inserts the staging row.
// The prev check is ADVISORY (a fast-fail so the client rebases before
// uploading); commitPut's CAS is authoritative.
export async function beginPut(handle: Handle, input: BeginPutInput): Promise<BeginPutResult> {
  const live = await getLive(handle, input.workspaceTag, input.resourceTag)
  const liveVersion = live?.version ?? null
  const liveIncarnation = live?.incarnation ?? null
  // Incarnation must match too, or a stale `prev` could align with a
  // recreated resource's version.
  if (liveVersion !== input.prevVersion || liveIncarnation !== input.prevIncarnation) {
    return { ok: false, reason: 'conflict', conflict: live }
  }
  // Re-uploads don't change the resource count, so only new ones are capped.
  if (!live) {
    const count = await handle.countLive.get(input.workspaceTag)
    if ((count?.c ?? 0) >= MAX_RESOURCES_PER_WORKSPACE) {
      return { ok: false, reason: 'workspace-full' }
    }
  }
  const stagingId = randomId()
  await handle.blob.ensureWorkspace(input.workspaceTag)
  await handle.insertStaging.run(
    input.workspaceTag,
    input.resourceTag,
    stagingId,
    input.prevVersion,
    input.prevIncarnation,
    input.expectedLength,
    input.contentHash,
    input.signature,
    Date.now(),
  )
  return handle.dir === undefined
    ? { ok: true, stagingId }
    : { ok: true, stagingId, filePath: stagingFilePath(handle.dir, input.workspaceTag, stagingId) }
}

// Verifies the staged size, promotes the staging blob to its content-addressed
// live path, then commits via the version CAS: exactly one of N racing commits
// wins, the losers get `conflict` and rebase. Each PUT has its own hash, so a
// loser's promoted blob is merely unreferenced and the GC reclaims it.
//
// Accepted tradeoff: an upload taking longer than the staging TTL from begin
// can have its row reaped mid-body → `no-staging` (REST 410). Shorter uploads
// stay safe: begun_at is still fresh, and the REST layer refreshes it after
// the body to cover this commit.
export async function commitPut(handle: Handle, input: CommitPutInput): Promise<CommitPutResult> {
  const staging = await handle.selectStaging.get(input.workspaceTag, input.resourceTag, input.stagingId)
  if (!staging) return { ok: false, reason: 'no-staging' }
  // A failed / missing stat (racing abort or reaper unlink, EIO, backend
  // down) is a server-side `io-error`, not a client length mismatch.
  let stagedSize: number | null | undefined = input.observedSize
  if (stagedSize === undefined) {
    try { stagedSize = await handle.blob.statStaging(input.workspaceTag, input.stagingId) }
    catch { return { ok: false, reason: 'io-error' } }
    if (stagedSize == null) return { ok: false, reason: 'io-error' }
  }
  // Last line of defense: a truncated upload must NEVER be promoted to live.
  if (stagedSize !== staging.expected_length) return { ok: false, reason: 'size-mismatch' }
  // Early-out so a known loser skips the promote; the CAS below decides.
  const live = await getLive(handle, input.workspaceTag, input.resourceTag)
  const liveVersion = live?.version ?? null
  const liveIncarnation = live?.incarnation ?? null
  if (liveVersion !== staging.prev_version || liveIncarnation !== staging.prev_incarnation) {
    // The caller routes through abortPut to clean up staging.
    return { ok: false, reason: 'conflict', ...(live ? { conflict: live } : {}) }
  }
  // The path IS the hash, so a retried / racing promote rewrites identical bytes.
  if (!await handle.blob.promoteStagingToLive(input.workspaceTag, input.stagingId, staging.content_hash)) {
    return { ok: false, reason: 'io-error' }
  }
  const nextVersion = (liveVersion ?? 0) + 1
  // A first write mints a fresh incarnation; a re-upload keeps the matched
  // one (the pre-check guarantees it's non-null there).
  const committedIncarnation = staging.prev_version == null ? randomId() : staging.prev_incarnation!
  const putAt = Date.now()
  // Catch a DB transient (Neon 5xx, network) so it becomes an `io-error` the
  // caller cleans up via abortPut, rather than escaping past that cleanup.
  let won: { ok: number } | undefined
  try {
    if (staging.prev_version == null) {
      won = await handle.insertLiveIfAbsent.get(
        input.workspaceTag,
        input.resourceTag,
        committedIncarnation,
        staging.content_hash,
        staging.expected_length,
        staging.signature,
        putAt,
      )
    } else {
      won = await handle.updateLiveCAS.get(
        input.workspaceTag,
        input.resourceTag,
        nextVersion,
        staging.content_hash,
        staging.expected_length,
        staging.signature,
        putAt,
        staging.prev_version,
        committedIncarnation,
      )
    }
  } catch (err) {
    console.warn('commitPut version-CAS failed:', errMsg(err))
    // The just-promoted blob is unreferenced; the GC reclaims it.
    return { ok: false, reason: 'io-error' }
  }
  if (!won) {
    // A racer won the CAS; re-read so the client can rebase off the current row.
    const current = await getLive(handle, input.workspaceTag, input.resourceTag)
    return { ok: false, reason: 'conflict', ...(current ? { conflict: current } : {}) }
  }
  // Staging cleanup only AFTER the CAS, so a crash before it leaves the
  // staging blob for a retry. (FS: rename already removed the file → ENOENT no-op.)
  await handle.blob.unlinkStaging(input.workspaceTag, input.stagingId)
  await handle.deleteStaging.run(input.workspaceTag, input.resourceTag, input.stagingId)
  return {
    ok: true,
    row: {
      resourceTag: input.resourceTag,
      version: nextVersion,
      incarnation: committedIncarnation,
      contentHash: staging.content_hash,
      contentLength: staging.expected_length,
      signature: staging.signature,
      putAt,
    },
  }
}

// Idempotent: deleting a missing row / blob is a no-op.
export async function abortPut(handle: Handle, tag: string, resourceTag: string, stagingId: string): Promise<void> {
  await handle.blob.unlinkStaging(tag, stagingId)
  await handle.deleteStaging.run(tag, resourceTag, stagingId)
}

// A null precondition on a missing row succeeds with the `deletedVersion = 0`
// sentinel (retried DELETEs are idempotent; the broadcast path skips it).
//
// The drop is a (version, incarnation) CAS, so racing commits / deletes
// resolve to exactly one winner with no lost update. Only the row is dropped:
// the reaper's grace-window GC reclaims the blob, so the delete can't race a
// commit's promote→CAS window or an in-flight GET.
export async function deleteObject(
  handle: Handle, tag: string, resourceTag: string, prevVersion: number | null, prevIncarnation: string | null,
): Promise<DeleteResult> {
  const live = await getLive(handle, tag, resourceTag)
  if (!live) {
    if (prevVersion == null) return { ok: true, deletedVersion: 0 }
    return { ok: false, reason: 'not-found' }
  }
  if (live.version !== prevVersion || live.incarnation !== prevIncarnation) return { ok: false, reason: 'conflict', conflict: live }
  const removed = await handle.deleteLiveCAS.get(tag, resourceTag, live.version, live.incarnation)
  if (removed) return { ok: true, deletedVersion: live.version }
  // A racing commit/delete moved or removed the row after our read.
  const current = await getLive(handle, tag, resourceTag)
  if (!current) return { ok: false, reason: 'not-found' }
  return { ok: false, reason: 'conflict', conflict: current }
}
