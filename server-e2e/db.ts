// SQLite-backed revision storage. Two columns identify a revision:
//   `seq`  monotonic per workspace_tag, server-assigned at insert; drives
//          chain ordering and `from`-cutoff filtering.
//   `id`   SHA-256 of the canonical save bytes, base64url. Client and server
//          derive it from the same input, so the server can't relabel
//          revisions; UNIQUE (workspace_tag, id) makes retransmits idempotent.
// `base` is the previous revision's `id` (null for a workspace's first).
// `keyframe` (0 / 1) is covered by the signature, so the stored value always
// matches the signed canonical; keyframes are catch-up roots for from=null.
//
// `node:sqlite` is synchronous; the Handle wraps each statement so call sites
// `await` uniformly across backends.

import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { type AllStmt, type GetStmt, wrapAll, wrapGet } from './db-stmt.ts'
import {
  CHAIN_AFTER_SQL, CHAIN_ALL_SQL, CHAIN_FROM_SQL, GATED_INSERT_SQL_SQLITE, HEAD_FOR_SQL,
  LAST_KEYFRAME_SEQ_SQL, REVISION_BY_ID_SQL, REVISION_EXISTS_SQL, SEQ_OF_ID_SQL,
  mapRevisionRow, toSqlitePlaceholders,
} from './db-revision-sql.ts'

// STRICT enforces column types but not value ranges: `keyframe = 2` would be
// accepted and then coerced to 0 by mapRevisionRow, diverging from the signed
// canonical. The CHECK closes that (the Neon schema has the same one).
// Shared by CREATE TABLE and the migrateAddKeyframeCheck rebuild so the two
// can't drift.
const WORKSPACE_REVISION_DEF = `(
    workspace_tag TEXT NOT NULL,
    seq INTEGER NOT NULL,
    id TEXT NOT NULL,
    base TEXT,
    keyframe INTEGER NOT NULL DEFAULT 0 CHECK (keyframe IN (0, 1)),
    nonce TEXT NOT NULL,
    ciphertext TEXT NOT NULL,
    signature TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (workspace_tag, seq),
    UNIQUE (workspace_tag, id)
  ) STRICT`

const WORKSPACE_REVISION_TAG_ID_INDEX = `CREATE INDEX IF NOT EXISTS workspace_revision_tag_id_idx
    ON workspace_revision (workspace_tag, id)`

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS workspace_revision ${WORKSPACE_REVISION_DEF};

  ${WORKSPACE_REVISION_TAG_ID_INDEX};
`

// `keyframe` stays the stored 0 / 1 here; the wire layer converts it to a
// strict boolean.
export type RevisionRow = {
  base: string | null
  id: string
  keyframe: number
  nonce: string
  ciphertext: string
  signature: string
}

export type RevisionInsert = {
  tag: string
  id: string
  base: string | null
  keyframe: boolean
  nonce: string
  ciphertext: string
  signature: string
}

// `duplicate`: the id is already in the chain (a retransmit). `stale-base`:
// the head moved past the caller's base; the caller sends a catch-up.
export type CommitResult =
  | { kind: 'inserted' }
  | { kind: 'duplicate' }
  | { kind: 'stale-base'; head: string | null }

// `db` and `gatedInsert` are SQLite-only; the Neon backend leaves them unset.
// `gatedInsert` lives on the Handle (not in a closure) so white-box tests can
// wrap `.get` to inject commit failures.
export type Handle = {
  db?: DatabaseSync
  headFor: GetStmt<[string], { id: string }>
  seqOfId: GetStmt<[string, string], { seq: number }>
  lastKeyframeSeq: GetStmt<[string], { s: number | null }>
  chainAll: AllStmt<[string], RevisionRow>
  chainAfterSeq: AllStmt<[string, number], RevisionRow>
  chainFromSeq: AllStmt<[string, number], RevisionRow>
  revisionExists: GetStmt<[string, string], unknown>
  revisionById: GetStmt<[string, string], RevisionRow>
  gatedInsert?: GetStmt<[string, string, string | null, number, string, string, string, number], { seq: number }>
  tryCommit: (input: RevisionInsert) => Promise<CommitResult>
  close: () => Promise<void>
}

// `db` guaranteed set, so SQLite-coupled call sites (`openObjstore`) need no
// assertion and a Neon Handle can't be routed into them.
export type SqliteHandle = Handle & { db: DatabaseSync }

export function openDb(path: string): SqliteHandle {
  mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  // Close on a failed open so the file / WAL locks don't linger until exit.
  try {
    return openDbInner(db)
  } catch (err) {
    try { db.close() } catch {}
    throw err
  }
}

function openDbInner(db: DatabaseSync): SqliteHandle {
  db.exec('PRAGMA journal_mode = WAL;')
  // FULL, not NORMAL: `workspace-save-ack` goes out right after the commit,
  // and NORMAL only fsyncs at checkpoint, so a power loss could drop a row
  // the client was told committed.
  db.exec('PRAGMA synchronous = FULL;')
  db.exec('PRAGMA foreign_keys = ON;')
  db.exec(SCHEMA)
  // `CREATE TABLE IF NOT EXISTS … STRICT` is a no-op on an existing table, so
  // a pre-STRICT deployment would keep accepting mis-typed rows (e.g. text in
  // `keyframe`) that poison every later verify. Refuse to boot instead.
  const meta = db.prepare(
    `SELECT strict FROM pragma_table_list WHERE schema = 'main' AND name = 'workspace_revision'`,
  ).get() as { strict: number } | undefined
  if (meta && meta.strict !== 1) {
    throw new Error('workspace_revision is non-STRICT — migrate via rename+create+copy before booting')
  }
  // Inspect the columns rather than `try { ALTER } catch {}`, which would
  // swallow real failures (disk full, corruption) as "already exists".
  const columns = db.prepare(`PRAGMA table_info(workspace_revision)`).all() as Array<{ name: string }>
  if (!columns.some((c) => c.name === 'keyframe')) {
    db.exec(`ALTER TABLE workspace_revision ADD COLUMN keyframe INTEGER NOT NULL DEFAULT 0 CHECK (keyframe IN (0, 1))`)
  }
  // A keyframe column predating the CHECK can't gain it via ALTER. SQLite
  // folds an ALTER-added column's CHECK into the stored CREATE text, so this
  // test matches both creation paths.
  const ddl = (db.prepare(
    `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'workspace_revision'`,
  ).get() as { sql: string } | undefined)?.sql ?? ''
  if (!/CHECK\s*\(\s*keyframe\s+IN\b/iu.test(ddl)) {
    migrateAddKeyframeCheck(db)
  }
  const prepare = (query: string) => db.prepare(toSqlitePlaceholders(query))
  const chainStmt = <P extends unknown[]>(query: string): AllStmt<P, RevisionRow> => {
    const raw = wrapAll<P, Record<string, unknown>>(prepare(query))
    return { all: async (...args: P) => (await raw.all(...args)).map(mapRevisionRow) }
  }
  const rawRevisionById = wrapGet<[string, string], Record<string, unknown>>(prepare(REVISION_BY_ID_SQL))
  const handle: SqliteHandle = {
    db,
    headFor: wrapGet<[string], { id: string }>(prepare(HEAD_FOR_SQL)),
    seqOfId: wrapGet<[string, string], { seq: number }>(prepare(SEQ_OF_ID_SQL)),
    lastKeyframeSeq: wrapGet<[string], { s: number | null }>(prepare(LAST_KEYFRAME_SEQ_SQL)),
    chainAll: chainStmt<[string]>(CHAIN_ALL_SQL),
    chainAfterSeq: chainStmt<[string, number]>(CHAIN_AFTER_SQL),
    chainFromSeq: chainStmt<[string, number]>(CHAIN_FROM_SQL),
    revisionExists: wrapGet<[string, string], unknown>(prepare(REVISION_EXISTS_SQL)),
    revisionById: { get: async (tag, id) => {
      const row = await rawRevisionById.get(tag, id)
      return row ? mapRevisionRow(row) : undefined
    } },
    gatedInsert: wrapGet<
      [string, string, string | null, number, string, string, string, number],
      { seq: number }
    >(db.prepare(GATED_INSERT_SQL_SQLITE)),
    tryCommit: (input) => commitRevisionSqlite(handle, input),
    // Async so a sync throw from `db.close()` becomes a rejection.
    // eslint-disable-next-line require-await
    close: async () => { db.close() },
  }
  return handle
}

// Rebuild the table to add the keyframe CHECK (create + copy + drop +
// rename) in ONE transaction: if any row violates the CHECK, the copy fails,
// the rebuild rolls back and the original table survives; openDb then
// surfaces the error. No foreign key references this table, so the DROP
// can't cascade.
function migrateAddKeyframeCheck(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec(`CREATE TABLE workspace_revision_new ${WORKSPACE_REVISION_DEF}`)
    db.exec(
      `INSERT INTO workspace_revision_new
         (workspace_tag, seq, id, base, keyframe, nonce, ciphertext, signature, created_at)
       SELECT workspace_tag, seq, id, base, keyframe, nonce, ciphertext, signature, created_at
       FROM workspace_revision`,
    )
    db.exec('DROP TABLE workspace_revision')
    db.exec('ALTER TABLE workspace_revision_new RENAME TO workspace_revision')
    db.exec(WORKSPACE_REVISION_TAG_ID_INDEX)
    db.exec('COMMIT')
  } catch (err) {
    try { db.exec('ROLLBACK') } catch {}
    throw err
  }
}

export async function headFor(handle: Handle, tag: string): Promise<string | null> {
  const row = await handle.headFor.get(tag)
  return row?.id ?? null
}

// With no base id, or one the server doesn't know (DB reset, malicious peer),
// the client has no anchor: serve from the latest keyframe (it replaces all
// earlier state), or the full chain if there is none yet.
export async function chainFrom(handle: Handle, tag: string, fromId: string | null): Promise<RevisionRow[]> {
  if (fromId != null) {
    const row = await handle.seqOfId.get(tag, fromId)
    if (row) return handle.chainAfterSeq.all(tag, row.seq)
  }
  const kf = await handle.lastKeyframeSeq.get(tag)
  if (kf?.s != null) return handle.chainFromSeq.all(tag, kf.s)
  return handle.chainAll.all(tag)
}

export async function revisionExists(handle: Handle, tag: string, id: string): Promise<boolean> {
  return Boolean(await handle.revisionExists.get(tag, id))
}

const UNIQUE_VIOLATION_CODES = new Set(['23505', 'SQLITE_CONSTRAINT_UNIQUE', 'SQLITE_CONSTRAINT_PRIMARYKEY'])
// Message shapes as a fallback in case a driver upgrade drops or renames
// `code`: SQLite (both phrasings across releases) and Postgres.
const UNIQUE_VIOLATION_MESSAGES = [
  'UNIQUE constraint failed',
  'PRIMARY KEY must be unique',
  'duplicate key value violates unique constraint',
]

// PK / UNIQUE violation on the revision INSERT: recoverable (a racer landed
// our seq or id first).
export function isUniqueViolation(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  const code = (err as { code?: string }).code
  if (code !== undefined && UNIQUE_VIOLATION_CODES.has(code)) return true
  return UNIQUE_VIOLATION_MESSAGES.some((m) => err.message.includes(m))
}

export function commitRevision(handle: Handle, input: RevisionInsert): Promise<CommitResult> {
  // A rejection, not a sync TypeError, for a hand-built Handle; tests and
  // alerts match on this message.
  if (typeof handle.tryCommit !== 'function') {
    return Promise.reject(new Error('commitRevision: handle not opened via openDb'))
  }
  return handle.tryCommit(input)
}

// One gated INSERT, no in-process lock. `node:sqlite` runs the statement to
// completion without yielding, so its head check and MAX(seq) read one
// snapshot: a racer either computes the same seq and hits the PK (→ recovery
// → stale-base) or sees the new head and inserts nothing (→ stale-base).
// The unique-violation catch backstops the unsupported multi-connection case.
export async function commitRevisionSqlite(
  handle: Handle,
  { tag, id, base, keyframe, nonce, ciphertext, signature }: RevisionInsert,
): Promise<CommitResult> {
  // Thrown inside `async`, so a hand-built or Neon Handle gets a rejection.
  const gatedInsert = handle.gatedInsert
  if (!gatedInsert) {
    throw new Error('commitRevisionSqlite: handle not opened via openDb')
  }
  // Strict `=== true`, matching canonicalSave: a truthy non-boolean must not
  // store as 1 when the signature covered ''.
  const keyframeCol = keyframe === true ? 1 : 0
  const baseNorm = base ?? null
  try {
    const inserted = await gatedInsert.get(tag, id, baseNorm, keyframeCol, nonce, ciphertext, signature, Date.now())
    if (inserted) return { kind: 'inserted' }
    // A gate failed: the dup gate takes precedence over the base gate.
    if (await handle.revisionExists.get(tag, id)) return { kind: 'duplicate' }
    const headRow = await handle.headFor.get(tag)
    return { kind: 'stale-base', head: headRow?.id ?? null }
  } catch (err) {
    if (!isUniqueViolation(err)) throw err
    // If our id is in the chain, report `inserted` so peers still get the
    // broadcast: we can't tell "we inserted but the driver reported a
    // violation" from "a sibling committed the same id", and clients dedup
    // by content-addressed id either way.
    if (await handle.revisionExists.get(tag, id)) return { kind: 'inserted' }
    const newHeadRow = await handle.headFor.get(tag)
    return { kind: 'stale-base', head: newHeadRow?.id ?? null }
  }
}
