// Byte-plane interface for v1.objstore: ./store.ts holds the metadata rows, a
// BlobBackend (./blob-fs.ts, ./blob-vercel.ts) holds the bytes.

import type { Readable, Writable } from 'node:stream'

// The caller must end `writable` (e.g. via pipeline()) before `finalize()`.
// `abort` resolves only once the upload has torn down; the REST layer MUST await
// it before cleanup, or a late chunk could recreate the deleted staging blob.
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

// A missing blob is `unavailable` (503), never 404: the live row was already
// confirmed, so absent bytes are a transient desync the client retries. `detail`
// is a non-sensitive cause tag (e.g. 'fs-enoent') logged for operators.
export type OpenLiveResult =
  | { ok: true; reader: LiveReader }
  | { ok: false; reason: 'unavailable'; detail?: string }

// Every backend MUST keep this order so a crash leaves at most a stranded
// (reaper-cleaned) blob, never a row pointing at nothing: PUT = durable staging
// → promote → DB write; DELETE = DB write, then the reaper GCs the blob.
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
  // Reaper-only, after its grace window, so it can't race a commit's
  // promote→CAS window or an in-flight GET.
  unlinkLive(tag: string, contentHash: string): Promise<void>

  // Reaper enumeration (ids without `.bin`). Tags cover all live / staging state,
  // including residue of whole-workspace deletes the live table no longer lists;
  // `modifiedMs` feeds the GC grace window.
  listWorkspaceTags(): Promise<string[]>
  listLiveBlobs(tag: string): Promise<Array<{ hash: string; modifiedMs: number }>>
  listStagingIds(tag: string): Promise<string[]>
}
