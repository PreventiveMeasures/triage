// Local-filesystem BlobBackend over the primitives in ./fs.ts. Layout:
//   ${dir}/${workspaceTag}/${contentHash}.bin            — live
//   ${dir}/${workspaceTag}/.staging/${stagingId}.bin     — staging

import { createWriteStream } from 'node:fs'
import { open, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { BlobBackend, OpenLiveResult, StagingWriter } from './blob.ts'
import {
  durableRenameStagedToLive,
  ensureStagingDir,
  liveFilePath,
  stagingFilePath,
  unlinkIfExists,
} from './fs.ts'

function isEnoent(err: unknown): boolean {
  return (err as NodeJS.ErrnoException)?.code === 'ENOENT'
}

// A missing dir (workspace never had state, or already swept) lists as [];
// other errors propagate so the reaper logs them.
async function safeReaddir(dir: string): Promise<string[]> {
  try { return await readdir(dir) } catch (err: unknown) {
    if (isEnoent(err)) return []
    throw err
  }
}

// `fh.createReadStream()` (not the raw-fd form) ties the stream to the
// FileHandle so the fd closes exactly once; the open fd pins the inode, so a
// later unlink can't affect the read. The stat is guarded so it can't leak the fd.
async function fsOpenLiveReader(dir: string, tag: string, contentHash: string): Promise<OpenLiveResult> {
  const path = liveFilePath(dir, tag, contentHash)
  let fh
  try { fh = await open(path, 'r') } catch (err: unknown) {
    if (isEnoent(err)) return { ok: false, reason: 'unavailable', detail: 'fs-enoent' }
    throw err
  }
  let size: number
  try { size = (await fh.stat()).size } catch {
    await fh.close().catch(() => {})
    return { ok: false, reason: 'unavailable', detail: 'fs-stat-failed' }
  }
  const stream = fh.createReadStream()
  let closed = false
  return {
    ok: true,
    reader: {
      stream,
      size,
      // Guard double-close (caller close + stream-end auto-close).
      // eslint-disable-next-line require-await
      close: async () => { if (closed) return; closed = true; stream.destroy() },
    },
  }
}

export function openFsBlobBackend(dir: string): BlobBackend {
  return {
    ensureWorkspace: (tag) => ensureStagingDir(dir, tag),

    // eslint-disable-next-line require-await
    openStagingWriter: async (tag, stagingId): Promise<StagingWriter> => {
      // `flags: 'w'` truncates; safe because staging ids are fresh 16-byte
      // random values, so two begins never share a path.
      const writable = createWriteStream(stagingFilePath(dir, tag, stagingId), { flags: 'w' })
      return {
        writable,
        // No-op: the caller's pipeline() already awaited 'finish'.
        finalize: async () => {},
        // Nothing remote to wait for; the stream tears itself down.
        // eslint-disable-next-line require-await
        abort: async (err) => { writable.destroy(err as Error) },
      }
    },

    statStaging: async (tag, stagingId): Promise<number | null> => {
      try {
        return (await stat(stagingFilePath(dir, tag, stagingId))).size
      } catch (err: unknown) {
        if (isEnoent(err)) return null
        throw err
      }
    },

    promoteStagingToLive: (tag, stagingId, contentHash) =>
      durableRenameStagedToLive(
        stagingFilePath(dir, tag, stagingId),
        liveFilePath(dir, tag, contentHash),
      ),

    openLiveReader: (tag, contentHash) => fsOpenLiveReader(dir, tag, contentHash),

    unlinkStaging: (tag, stagingId) => unlinkIfExists(stagingFilePath(dir, tag, stagingId)),
    unlinkLive: (tag, contentHash) => unlinkIfExists(liveFilePath(dir, tag, contentHash)),

    listWorkspaceTags: () => safeReaddir(dir),

    // Only top-level `.bin` files count: skips the `.staging` dir and any
    // operator-seeded foreign files (the reaper must never unlink those).
    // A blob that vanishes between readdir and stat is already gone; drop it.
    listLiveBlobs: async (tag) => {
      const entries = await safeReaddir(join(dir, tag))
      const out: Array<{ hash: string; modifiedMs: number }> = []
      for (const name of entries) {
        if (name === '.staging' || !name.endsWith('.bin')) continue
        let modifiedMs: number
        try { modifiedMs = (await stat(join(dir, tag, name))).mtimeMs } catch (err: unknown) {
          if (isEnoent(err)) continue
          throw err
        }
        out.push({ hash: name.slice(0, -4), modifiedMs })
      }
      return out
    },

    listStagingIds: async (tag) => {
      const entries = await safeReaddir(join(dir, tag, '.staging'))
      return entries.filter((name) => name.endsWith('.bin')).map((name) => name.slice(0, -4))
    },
  }
}
