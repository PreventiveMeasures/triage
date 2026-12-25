// Built team workspaces (team-reports.ts) in object storage, for the instances of a deployment that
// hold none in memory: each would read every one of the team's reports again. A copy's key comes from
// the data keys of all its reports, so once any of them is deleted nothing opens the copy, though its
// bytes stay till they are reaped. What it was built from names it, so none is ever out of date.
import { Buffer } from 'node:buffer'
import { createHash, hkdfSync } from 'node:crypto'
import { Readable } from 'node:stream'
import { promisify } from 'node:util'
import { brotliDecompress } from 'node:zlib'
import { type StorageKey, decryptStorageStream, encryptStorageStream } from '../server-common/storage-crypto.ts'
import { readBytes } from './blob-store.ts'
import { encodeBrotli } from './brotli.ts'
import { ENCRYPTED_CACHE_PREFIX, type RawObjectStorage, deleteObjects } from './object-storage.ts'
import { type StorageDb, unwrapDataKey } from './storage-db.ts'

const PREFIX = `${ENCRYPTED_CACHE_PREFIX}team-workspaces/`
// Removed this long after it was written, whether or not it is still read.
export const TEAM_WORKSPACE_KEPT_MS = 3 * 86_400_000
const WRITE_MS = 180_000
const REAP_MS = 150_000
// Decoded this much at a time: each part is a trip to zlib's thread, and the
// whole reports run to tens of megabytes.
const DECODED_CHUNK_BYTES = 1024 * 1024

const decompress = promisify(brotliDecompress)

// `opening`: what a workspace's readers may see, and its catalog summary
// (team-workspace-cache.ts); the others as they are answered.
export type StoredWorkspacePart = 'opening' | 'lite' | 'reports' | 'trees'
export interface TeamWorkspaceStorage {
  // A part of the workspace `key` names, of the reports `ids`; null where it
  // isn't kept, or one of them has no data key, as a deleted one hasn't.
  read(key: string, ids: readonly string[], part: StoredWorkspacePart): Promise<Buffer | null>
  write(key: string, ids: readonly string[], parts: Readonly<Record<StoredWorkspacePart, Buffer>>): Promise<void>
  // Removes those written before TEAM_WORKSPACE_KEPT_MS ago; how many objects.
  reap(signal?: AbortSignal): Promise<number>
}

// `deployment` names the code that builds them: another's are never read, as
// it may build or encode a workspace otherwise.
export function createTeamWorkspaceStorage(raw: RawObjectStorage, db: Pick<StorageDb, 'getStorageRows'>, master: StorageKey, deployment: string): TeamWorkspaceStorage {
  const pathOf = (key: string, part: StoredWorkspacePart) => `${PREFIX}${createHash('sha256').update(JSON.stringify([deployment, key])).digest('hex')}/${part}.json.br`
  async function withKey<T>(ids: readonly string[], use: (key: Buffer) => Promise<T>): Promise<T | null> {
    if (ids.length === 0) return null
    const rows = new Map((await db.getStorageRows('report', ids)).map(row => [row.id, row]))
    if (!ids.every(id => rows.get(id)?.dataKey)) return null
    const dataKeys = ids.map(id => unwrapDataKey(master, 'report', rows.get(id)!))
    const joined = Buffer.concat(dataKeys)
    const key = Buffer.from(hkdfSync('sha256', joined, '', 'deepview.team-workspace.v1', 32))
    for (const bytes of [joined, ...dataKeys]) bytes.fill(0)
    try { return await use(key) } finally { key.fill(0) }
  }
  return {
    read: (key, ids, part) => withKey(ids, async dataKey => {
      const path = pathOf(key, part), stored = await raw.open(path)
      if (!stored) return null
      return decompress(await readBytes(await decryptStorageStream(stored.stream, dataKey, path)), { chunkSize: DECODED_CHUNK_BYTES })
    }),
    async write(key, ids, parts) {
      await withKey(ids, async dataKey => {
        for (const [part, body] of Object.entries(parts) as [StoredWorkspacePart, Buffer][]) {
          const bytes = await encodeBrotli(body), path = pathOf(key, part)
          const encrypted = encryptStorageStream(Readable.from([bytes]), dataKey, path, bytes.length)
          try { await raw.put(path, encrypted, AbortSignal.timeout(WRITE_MS), undefined, bytes.length) } finally { encrypted.destroy() }
        }
      })
    },
    async reap(stopping) {
      if (stopping?.aborted) return 0
      const timeout = AbortSignal.timeout(REAP_MS)
      try { return await deleteObjects(raw, PREFIX, stopping ? AbortSignal.any([stopping, timeout]) : timeout, Date.now() - TEAM_WORKSPACE_KEPT_MS) }
      catch (error) { if (stopping?.aborted) return 0; throw error }
    },
  }
}
