// Filesystem paths + durable-write primitives for the FS blob backend. Async
// (`fs/promises`) so a slow disk can't stall the event loop. Live blobs are
// named by content hash; tag / hash / staging id are base64url (validated in
// store.ts), so no `..` traversal is reachable.

import { mkdir, open, rename, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { errMsg } from '../util.ts'

export function liveFilePath(dir: string, tag: string, contentHash: string): string {
  return join(dir, tag, `${contentHash}.bin`)
}

export function stagingFilePath(dir: string, tag: string, stagingId: string): string {
  return join(dir, tag, '.staging', `${stagingId}.bin`)
}

export async function ensureStagingDir(root: string, tag: string): Promise<void> {
  await mkdir(join(root, tag, '.staging'), { recursive: true })
}

// fsync(staging) → rename(staging → live) → fsync(parent dir), so a crash
// leaves at most a stranded live file (reaper-cleaned). Any failure → false;
// the caller routes through abortPut.
export async function durableRenameStagedToLive(stagingPath: string, livePath: string): Promise<boolean> {
  try {
    let fh = await open(stagingPath, 'r')
    try { await fh.sync() } finally { await fh.close() }
    await rename(stagingPath, livePath)
    try {
      fh = await open(dirname(livePath), 'r')
      try { await fh.sync() } finally { await fh.close() }
    } catch { /* not all FS layers support directory fsync */ }
    return true
  } catch {
    return false
  }
}

// ENOENT is an expected race (reaper / abort); anything else is logged so
// failed deletes don't silently pile up files. Never throws: the DB row drop
// already committed and the reaper retries the stranded file.
export async function unlinkIfExists(filePath: string): Promise<void> {
  try { await unlink(filePath) } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') return
    // Basename only: the full path contains the workspace tag (a public key).
    console.warn(`unlink …/${basename(filePath)} failed:`, code ?? errMsg(err))
  }
}
