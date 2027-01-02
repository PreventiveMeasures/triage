// Fixtures of the objstore storage tests (server-e2e/objstore/): a store to drive, and the states a crash or a slow upload leaves.
import { createHash } from 'node:crypto'
import { appendFileSync, mkdtempSync, rmSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { beginPut, commitPut, openObjstore } from '../server-e2e/objstore/store.ts'
import { liveFilePath, stagingFilePath } from '../server-e2e/objstore/fs.ts'
import { sqliteQuery } from './_sqlite.js'

export const SIGNATURE = 'a'.repeat(86)
// Of the shape staging ids and incarnations share.
export const RANDOM_ID = 'a'.repeat(22)
// Past both the staging TTL and the GC's grace window, an hour each.
export const TWO_HOURS = 2 * 60 * 60 * 1000

// A content hash, its bytes' name in the store: one per `seed`, so a test gives each payload its own.
export const chash = seed => createHash('sha256').update(String(seed)).digest('base64url')

export function fakeBegin(over = {}) {
  const resourceTag = over.resourceTag ?? 'res-1'
  return {
    workspaceTag: 'ws-1', resourceTag, prevVersion: null, prevIncarnation: null,
    expectedLength: 16, contentHash: chash(resourceTag), signature: SIGNATURE, ...over,
  }
}

// The precondition of a PUT over the live `row`.
export const onto = row => ({ prevVersion: row.version, prevIncarnation: row.incarnation })

// `n` tags, in the order a store lists them.
export const tags = n => Array.from({ length: n }, (_, i) => `r-${String(i).padStart(4, '0')}`)

// A blob as if written two hours ago. Sweeping with no grace instead is not enough: an mtime can be a little ahead of Date.now().
export function ageBlob(path) {
  const time = (Date.now() - TWO_HOURS) / 1000
  utimesSync(path, time, time)
}

// `handle` as the tests drive it. `query` runs SQL against its metadata; `write` puts a body in staging, as a file under `objDir`
// unless given.
export function storeFixture(handle, { objDir, query, write }) {
  write ??= (tag, stagingId, bytes) => appendFileSync(stagingFilePath(objDir, tag, stagingId), bytes)
  // A PUT up to its commit, its body 16 zeros unless given; the refusal, where it is not let begin.
  async function stage(over = {}, bytes = Buffer.alloc(16)) {
    const input = fakeBegin({ expectedLength: bytes.length, ...over })
    const begun = await beginPut(handle, input)
    if (!begun.ok) return begun
    const { workspaceTag, resourceTag } = input, { stagingId } = begun
    await write(workspaceTag, stagingId, bytes)
    return {
      ok: true, stagingId, path: stagingFilePath(objDir, workspaceTag, stagingId),
      commit: (as = {}) => commitPut(handle, { workspaceTag, resourceTag, stagingId, ...as }),
    }
  }
  return {
    handle, objDir, query, write, stage,
    async put(over, bytes) {
      const staged = await stage(over, bytes)
      return staged.ok ? staged.commit() : staged
    },
    livePath: (contentHash, tag = 'ws-1') => liveFilePath(objDir, tag, contentHash),
    // A delete that leaves what a crash before its clean-up would.
    dropRow: (resourceTag = 'res-1', tag = 'ws-1') => query('DELETE FROM workspace_object WHERE workspace_tag = $1 AND resource_tag = $2', [tag, resourceTag]),
    backdate: stagingId => query('UPDATE workspace_object_staging SET begun_at = $1 WHERE staging_id = $2', [Date.now() - TWO_HOURS, stagingId]),
    stagingRow: async stagingId => (await query('SELECT * FROM workspace_object_staging WHERE staging_id = $1', [stagingId]))[0],
  }
}

// A store over SQLite and a directory of the test's own. `reopen()` closes it and opens its files again, as a restart does.
export function openStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'triage-objstore-')), objDir = join(dir, 'objstore')
  let db
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })
  const open = () => {
    db?.close()
    db = new DatabaseSync(join(dir, 'data.db'))
    return { ...storeFixture(openObjstore(db, objDir), { objDir, query: sqliteQuery(db) }), reopen: open }
  }
  return open()
}
