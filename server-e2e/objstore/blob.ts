// Byte-plane abstraction for the v1.objstore module: the DB plane
// (./store.ts) holds the metadata rows, a BlobBackend holds the bytes.
// Implementations: ./blob-fs.ts (local FS) and ./blob-vercel.ts (Vercel Blob).
//
// Live blobs are CONTENT-ADDRESSED at `${tag}/${contentHash}.bin`, so they're
// immutable and a row's `content_hash` names its blob. Only the reaper's GC
// unlinks live blobs (deferred so it can't race a commit's promote→CAS
// window or an in-flight GET; see reaper.ts).
//
// Crash-safety contract every backend MUST preserve, so a crash leaves at
// most a stranded (reaper-cleaned) blob, never a row pointing at nothing:
//   PUT commit:  bytes durable in staging → promote → DB write
//   DELETE:      DB write (the reaper GCs the now-unreferenced blob)

import type { Readable, Writable } from 'node:stream'

// Streaming writer for a staging slot. The caller must end `writable`
// (e.g. via pipeline()) before `finalize()`. `abort` resolves only once
// the upload has really torn down: the REST layer MUST await it before
// cleanup, or a late upload chunk could recreate the deleted staging blob.
export type StagingWriter = {
  writable: Writable
  finalize(): Promise<void>
  abort(err: unknown): Promise<void>
}

// `size` is the backend-confirmed byte length (Content-Length + integrity
// check against the row). `close()` releases the fd / fetch reader.
export type LiveReader = {
  stream: Readable
  size: number
  close(): Promise<void>
}

// A missing blob is always `unavailable` (503), never a 404: the REST layer
// has already confirmed the live row, so absent bytes are a transient desync
// the client retries. `detail` is a short non-sensitive cause tag (e.g.
// 'fs-enoent') logged so operators can tell a GC'd blob from a read fault.
export type OpenLiveResult =
  | { ok: true; reader: LiveReader }
  | { ok: false; reason: 'unavailable'; detail?: string }

export type BlobBackend = {
  // FS creates the staging dir; blob stores have no folders (no-op).
  ensureWorkspace(tag: string): Promise<void>

  openStagingWriter(tag: string, stagingId: string): Promise<StagingWriter>

  // Storage-side byte count of the staging slot, or null if it's missing.
  statStaging(tag: string, stagingId: string): Promise<number | null>

  // Promote staging → `${tag}/${contentHash}.bin`; false on any I/O error.
  // The path IS the hash, so a retried/racing promote is an idempotent
  // rewrite. A crash mid-promotion MUST leave no partial live blob.
  promoteStagingToLive(tag: string, stagingId: string, contentHash: string): Promise<boolean>

  // Missing blob → `unavailable`, never a 404 (see OpenLiveResult).
  openLiveReader(tag: string, contentHash: string): Promise<OpenLiveResult>

  // Idempotent: "already gone" MUST count as success (abortPut retries and
  // the reaper race concurrent ops on the same key).
  unlinkStaging(tag: string, stagingId: string): Promise<void>
  unlinkLive(tag: string, contentHash: string): Promise<void>

  // Reaper enumeration. `listWorkspaceTags` returns every tag with any live
  // or staging state (whole-workspace deletes leave residue the live table no
  // longer lists). `listLiveBlobs` carries each blob's last-modified time for
  // the GC grace window. Hashes / staging ids are returned without `.bin`.
  listWorkspaceTags(): Promise<string[]>
  listLiveBlobs(tag: string): Promise<Array<{ hash: string; modifiedMs: number }>>
  listStagingIds(tag: string): Promise<string[]>
}
