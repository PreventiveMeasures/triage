// Vercel Blob Private Storage BlobBackend, paired with the Neon DB plane for
// multi-replica deployments. `@vercel/blob` is an OPTIONAL peer dep, loaded
// lazily so a SQLite/FS deployment never imports it. Pathnames mirror the FS
// layout so the reaper logic is identical:
//   ${tag}/${contentHash}.bin               — live
//   ${tag}/.staging/${stagingId}.bin        — staging
// All blobs are `access: 'private'`: every read/write needs the token.
//
// Commit order: put(staging) → copy(staging → live) → DB version-CAS →
// del(staging). Vercel's copy is atomic per blob, so a crash leaves at most a
// stranded unreferenced live blob or staging blob, both reaper-cleaned.

import { PassThrough, Readable } from 'node:stream'
import type { BlobBackend, OpenLiveResult, StagingWriter } from './blob.ts'
import { errMsg } from '../util.ts'
import { type VercelBlobSdk, isNotFound, loadVercelBlobSdk } from '../../server-common/vercel-blob.ts'

type ListedBlob = { pathname: string; uploadedAt?: Date | string | number | undefined }

function liveBlobPath(tag: string, contentHash: string): string {
  return `${tag}/${contentHash}.bin`
}
function stagingBlobPath(tag: string, stagingId: string): string {
  return `${tag}/.staging/${stagingId}.bin`
}

// SDK `uploadedAt` → epoch-ms. A missing / unparseable value fails CLOSED to
// "just now": the grace window is the only GC guard during a commit's
// promote→CAS gap, so reading it as ancient could reap an in-flight commit's blob.
function uploadedAtMs(uploadedAt: Date | string | number | undefined): number {
  if (uploadedAt == null) return Date.now()
  if (typeof uploadedAt === 'number') return Number.isFinite(uploadedAt) ? uploadedAt : Date.now()
  const t = new Date(uploadedAt).getTime()
  return Number.isFinite(t) ? t : Date.now()
}

// `${prefix}${id}.bin` → id. Anything else (foreign file, deeper sub-prefix)
// → null, so the reaper never touches pathnames it didn't write.
function childId(pathname: string, prefix: string): string | null {
  if (!pathname.startsWith(prefix) || !pathname.endsWith('.bin')) return null
  const id = pathname.slice(prefix.length, -4)
  return id.includes('/') ? null : id
}

// Walk every page of a list() call. Bounded so a driver returning
// `hasMore: true` forever can't spin; 10k pages × 1000 is far past the
// per-workspace resource cap.
async function listAll(
  sdk: VercelBlobSdk,
  opts: { prefix?: string; mode?: 'expanded' | 'folded'; token: string },
): Promise<{ blobs: ListedBlob[]; folders: string[] }> {
  const blobs: ListedBlob[] = []
  const folders: string[] = []
  let cursor: string | undefined
  for (let i = 0; i < 10_000; i++) {
    const callOpts: Parameters<VercelBlobSdk['list']>[0] = { token: opts.token }
    if (opts.prefix !== undefined) callOpts.prefix = opts.prefix
    if (opts.mode !== undefined) callOpts.mode = opts.mode
    if (cursor !== undefined) callOpts.cursor = cursor
    const page = await sdk.list(callOpts)
    for (const b of page.blobs) blobs.push({ pathname: b.pathname, uploadedAt: b.uploadedAt })
    if (page.folders) folders.push(...page.folders)
    if (!page.hasMore) return { blobs, folders }
    if (!page.cursor) {
      console.warn('vercel-blob list: hasMore=true with no cursor; stopping')
      return { blobs, folders }
    }
    cursor = page.cursor
  }
  console.warn('vercel-blob list: exceeded 10k pages; returning partial result')
  return { blobs, folders }
}

// Per-method builders keep `openVercelBlobBackend` within max-lines-per-function.

function buildOpenStagingWriter(sdk: VercelBlobSdk, token: string): BlobBackend['openStagingWriter'] {
  // eslint-disable-next-line require-await
  return async (tag, stagingId): Promise<StagingWriter> => {
    // The REST pipeline writes into `pt`; the SDK's `put` reads from it and
    // finishes the upload at EOF.
    const pt = new PassThrough()
    const ac = new AbortController()
    const putPromise = sdk.put(stagingBlobPath(tag, stagingId), pt, {
      access: 'private',
      // Staging ids are random, and `inFlightSids` (rest.ts) blocks concurrent
      // writes to one sid; this only lets a retry overwrite.
      allowOverwrite: true,
      contentType: 'application/octet-stream',
      token,
      // Stream the body instead of letting the SDK buffer up to 100 MiB.
      multipart: true,
      abortSignal: ac.signal,
    })
    // Handle an early rejection (abort before finalize); finalize() still
    // awaits `putPromise` itself and sees the original rejection.
    putPromise.catch(() => {})
    return {
      writable: pt,
      finalize: async () => { await putPromise },
      // Must await the put settling: otherwise a cancelled upload can keep
      // running and recreate the staging blob after the caller deleted it.
      abort: async (err) => {
        // Destroying the source alone doesn't cancel on every SDK version;
        // the AbortSignal is the documented cancel surface.
        pt.destroy(err as Error)
        try { ac.abort(err) } catch {}
        // BlobRequestAbortedError is the expected settlement; log anything
        // else (quota, service down), which would otherwise be lost.
        try { await putPromise }
        catch (settle: unknown) {
          const settleErr = settle as { name?: unknown; message?: unknown }
          if (settleErr?.name !== 'BlobRequestAbortedError') {
            console.warn(`vercel-blob put settled with non-abort error after cancel: ${String(settleErr?.name ?? '<unknown>')} ${String(settleErr?.message ?? '').slice(0, 200)}`)
          }
        }
      },
    }
  }
}

function buildStatStaging(sdk: VercelBlobSdk, token: string): BlobBackend['statStaging'] {
  return async (tag, stagingId): Promise<number | null> => {
    try {
      return (await sdk.head(stagingBlobPath(tag, stagingId), { token })).size
    } catch (err) {
      if (isNotFound(err, sdk)) return null
      throw err
    }
  }
}

function buildPromoteStagingToLive(sdk: VercelBlobSdk, token: string): BlobBackend['promoteStagingToLive'] {
  return async (tag, stagingId, contentHash): Promise<boolean> => {
    try {
      // `copy` is atomic: no partial destination. `allowOverwrite` because a
      // retried/racing promote rewrites the same hash-named path with
      // identical bytes; without it Vercel rejects with BlobAccessError.
      await sdk.copy(stagingBlobPath(tag, stagingId), liveBlobPath(tag, contentHash), {
        access: 'private',
        allowOverwrite: true,
        token,
        contentType: 'application/octet-stream',
        // Short CDN TTL for any read path that bypasses get()'s useCache: false.
        cacheControlMaxAge: 60,
      })
    } catch (err) {
      console.warn('vercel-blob promote: copy failed:', errMsg(err))
      return false
    }
    // The staging blob is deleted by the caller only AFTER the DB write, so a
    // crash in between leaves it for a retry.
    return true
  }
}

function buildOpenLiveReader(sdk: VercelBlobSdk, token: string): BlobBackend['openLiveReader'] {
  return async (tag, contentHash): Promise<OpenLiveResult> => {
    const path = liveBlobPath(tag, contentHash)
    let res
    // `useCache: false`: the CDN could have cached a 404 from before the copy landed.
    try { res = await sdk.get(path, { access: 'private', useCache: false, token }) } catch (err) {
      // Not-found here is a transient "row live, bytes gone" (racing GC or
      // propagation lag) → `unavailable`/503 like FS ENOENT, never a 404.
      if (isNotFound(err, sdk)) return { ok: false, reason: 'unavailable', detail: 'vercel-get-not-found' }
      throw err
    }
    if (res == null) return { ok: false, reason: 'unavailable', detail: 'vercel-get-null' }
    // 304 can't happen without If-None-Match; never stream a null body.
    if (res.statusCode !== 200 || res.stream == null) {
      return { ok: false, reason: 'unavailable', detail: `vercel-get-status-${res.statusCode}` }
    }
    // `@vercel/blob@2.x` private streaming get() reports size 0/null and no
    // content-length; fall back to head() for the true size.
    let size: number | null | undefined = res.blob?.size
    if (size == null || size === 0) {
      try {
        const h = await sdk.head(path, { token })
        size = (h as { size?: number })?.size
      } catch (headErr) {
        // Blob GC'd between get() and head(): same transient as above.
        if (isNotFound(headErr, sdk)) return { ok: false, reason: 'unavailable', detail: 'vercel-head-not-found' }
        throw headErr
      }
    }
    if (size == null) return { ok: false, reason: 'unavailable', detail: 'vercel-no-size' }
    // The REST layer pipes a Node Readable; the SDK returns a web stream.
    const nodeStream = Readable.fromWeb(res.stream as Parameters<typeof Readable.fromWeb>[0])
    return {
      ok: true,
      reader: {
        stream: nodeStream,
        size,
        // Destroying the wrapper also cancels the web stream reader; close()
        // may run after the stream already finished.
        // eslint-disable-next-line require-await
        close: async () => {
          try { nodeStream.destroy() } catch {}
        },
      },
    }
  }
}

function buildUnlink(sdk: VercelBlobSdk, token: string, op: 'staging' | 'live', toPath: (tag: string, id: string) => string): (tag: string, id: string) => Promise<void> {
  return async (tag, id) => {
    try { await sdk.del(toPath(tag, id), { token }) } catch (err) {
      if (isNotFound(err, sdk)) return
      // Don't propagate: the DB row drop already committed, and the reaper
      // picks up the stranded blob on its next sweep.
      console.warn(`vercel-blob unlink ${op} failed:`, errMsg(err))
    }
  }
}

// Workspace tags = top-level folders; folder names carry a trailing slash.
function buildListWorkspaceTags(sdk: VercelBlobSdk, token: string): BlobBackend['listWorkspaceTags'] {
  return async (): Promise<string[]> => {
    const { folders } = await listAll(sdk, { mode: 'folded', token })
    return folders
      .map((f) => (f.endsWith('/') ? f.slice(0, -1) : f))
      .filter((tag) => tag.length > 0)
  }
}

function buildListStagingIds(sdk: VercelBlobSdk, token: string): BlobBackend['listStagingIds'] {
  return async (tag) => {
    const prefix = `${tag}/.staging/`
    const { blobs } = await listAll(sdk, { prefix, token })
    const out: string[] = []
    for (const b of blobs) {
      const id = childId(b.pathname, prefix)
      if (id != null) out.push(id)
    }
    return out
  }
}

// `folded` mode rolls `.staging/` up into a folder entry; without it every
// staging blob would be listed as a live blob.
function buildListLiveBlobs(sdk: VercelBlobSdk, token: string): BlobBackend['listLiveBlobs'] {
  return async (tag) => {
    const prefix = `${tag}/`
    const { blobs } = await listAll(sdk, { prefix, mode: 'folded', token })
    const out: Array<{ hash: string; modifiedMs: number }> = []
    for (const b of blobs) {
      const hash = childId(b.pathname, prefix)
      if (hash != null) out.push({ hash, modifiedMs: uploadedAtMs(b.uploadedAt) })
    }
    return out
  }
}

export type VercelBlobBackendOptions = {
  // Read/write token (BLOB_READ_WRITE_TOKEN), passed explicitly so boot
  // config stays single-sourced in server-e2e/index.ts.
  token: string
  // Test seam: a stub of the @vercel/blob module (default: dynamic import).
  sdk?: VercelBlobSdk
}

export async function openVercelBlobBackend(opts: VercelBlobBackendOptions): Promise<BlobBackend> {
  const sdk: VercelBlobSdk = opts.sdk ?? (await loadVercelBlobSdk())
  const { token } = opts
  return {
    // eslint-disable-next-line require-await
    ensureWorkspace: async () => {},
    openStagingWriter: buildOpenStagingWriter(sdk, token),
    statStaging: buildStatStaging(sdk, token),
    promoteStagingToLive: buildPromoteStagingToLive(sdk, token),
    openLiveReader: buildOpenLiveReader(sdk, token),
    unlinkStaging: buildUnlink(sdk, token, 'staging', stagingBlobPath),
    unlinkLive: buildUnlink(sdk, token, 'live', liveBlobPath),
    listWorkspaceTags: buildListWorkspaceTags(sdk, token),
    listLiveBlobs: buildListLiveBlobs(sdk, token),
    listStagingIds: buildListStagingIds(sdk, token),
  }
}
