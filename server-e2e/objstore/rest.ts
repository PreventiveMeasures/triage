// HTTP plane for the v1.objstore extension, under
// `/api/objstore/{workspaceTag}/{resourceTag}`:
//
//   PUT  — raw ciphertext body; `Authorization: Bearer <put-token>` binds
//          (workspaceTag, resourceTag, stagingId, expectedLength). Streams the
//          body to staging, commits (version-CAS, no lock), broadcasts
//          `objstore-put`, replies 200.
//   GET  — `Authorization: Bearer <get-token>` binds (workspaceTag,
//          resourceTag, version, incarnation). A token for a snapshot that's
//          no longer live is a 404.
//   POST — signature-authed token mint; see ./rest-mint.ts.

import type { IncomingMessage, ServerResponse } from 'node:http'
import { pipeline } from 'node:stream/promises'
import { Transform } from 'node:stream'
import { Buffer } from 'node:buffer'
import type { WebSocket } from 'ws'
import {
  type CommitPutResult,
  type Handle,
  MAX_CONTENT_LENGTH,
  abortPut,
  commitPut,
  getLive,
  isValidStagingId,
  isValidTag,
  objectMetaWire,
} from './store.ts'
import type { LiveReader } from './blob.ts'
import { type TokenSecret, extractBearer, verifyToken } from './tokens.ts'
import { deny, denyConflict, sendJson } from './rest-deny.ts'
import { handleRestMint } from './rest-mint.ts'
import { debugId, debugTag, errMsg, errStack } from '../util.ts'

// Upload error codes that mean a server-side fault (500 `io-error`) rather
// than a client abort (400 `aborted`). ENOENT covers the staging dir being
// removed under us. Vercel upload failures carry no `code` → `aborted`.
const IO_FAULT_CODES = new Set(['ENOSPC', 'EACCES', 'EROFS', 'EIO', 'EMFILE', 'ENFILE', 'EDQUOT', 'EPERM', 'ENOENT'])

export type ObjstoreRestDeps = {
  handle: Handle
  secret: TokenSecret
  broadcast: (tag: string, msg: object, except: WebSocket | null) => void
  // Cross-instance pub/sub (no-ops in SQLite mode). objstore-put carries only
  // (tag, resourceTag): receivers re-fetch the live row. objstore-deleted
  // carries the full tuple inline because the row is gone.
  publishObjPut: (tag: string, resourceTag: string) => void
  publishObjDeleted: (tag: string, resourceTag: string, version: number, incarnation: string) => void
  // New-workspace operator gate for the REST put-begin mint; `true` = DENY,
  // which routes the client to its in-band WS put-begin. Default: never deny.
  restPutGate: (workspaceTag: string) => Promise<boolean>
  debug: boolean
}

// A put-token is reusable for its whole TTL, so overlapping PUTs replaying it
// (retry, proxy re-issue) would stream into the SAME staging file and clobber
// each other. This admits one in-flight upload per staging id (per process);
// it is not a commit lock — commits stay lock-free on the version-CAS.
const inFlightSids = new Set<string>()

// Base64url segments; the query is ignored (tokens ride the Authorization
// header because querystring tokens leak via access logs and referer).
const ROUTE_RE = /^\/api\/objstore\/([\w-]+)\/([\w-]+)(?:\?.*)?$/u

export type RouteMatch = { tag: string; resourceTag: string }

export function matchRoute(url: string | undefined): RouteMatch | null {
  if (typeof url !== 'string') return null
  const m = ROUTE_RE.exec(url)
  if (!m) return null
  const [, tag, resourceTag] = m
  if (!isValidTag(tag) || !isValidTag(resourceTag)) return null
  return { tag, resourceTag }
}

// Last-resort catch: log the stack (debug only) and fail the response.
async function guarded(deps: ObjstoreRestDeps, res: ServerResponse, method: string, run: () => Promise<void>): Promise<void> {
  try { await run() }
  catch (err: unknown) {
    if (deps.debug) console.warn(`objstore ${method} error:`, errStack(err))
    if (res.headersSent) res.destroy()
    else deny(res, 500, 'internal')
  }
}

export async function handleRest(deps: ObjstoreRestDeps, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const route = matchRoute(req.url)
  if (!route) { deny(res, 404, 'not-found'); return }
  // POST is signature-authed via its JSON body, so it skips the bearer gate.
  if (req.method === 'POST') {
    await guarded(deps, res, 'POST', () => handleRestMint(deps, req, res, route))
    return
  }
  const token = extractBearer(req.headers['authorization'])
  if (!token) { deny(res, 401, 'unauthorized'); return }
  const payload = verifyToken(deps.secret, token)
  if (!payload) { deny(res, 401, 'unauthorized'); return }
  if (payload.tag !== route.tag || payload.res !== route.resourceTag) {
    deny(res, 401, 'unauthorized'); return
  }
  // Defense in depth: verifyToken only checks `typeof sid`, and a path-bearing
  // sid would escape OBJSTORE_DIR (reachable only with a leaked HMAC secret).
  if (payload.op === 'put' && !isValidStagingId(payload.sid)) {
    deny(res, 401, 'unauthorized'); return
  }
  if (req.method === 'PUT' && payload.op === 'put') {
    await guarded(deps, res, 'PUT', () => handleRestPut(deps, req, res, route, payload))
    return
  }
  if (req.method === 'GET' && payload.op === 'get') {
    await guarded(deps, res, 'GET', () => handleRestGet(deps, res, route, payload))
    return
  }
  deny(res, 405, 'method-not-allowed')
}

async function handleRestPut(
  deps: ObjstoreRestDeps,
  req: IncomingMessage,
  res: ServerResponse,
  route: RouteMatch,
  payload: { sid: string; len: number },
): Promise<void> {
  // Require an explicit Content-Length (no chunked uploads): the client
  // signed the size into put-begin, so a mismatch is rejected before any I/O.
  const lenHeader = req.headers['content-length']
  const declared = typeof lenHeader === 'string' ? Number(lenHeader) : NaN
  if (!Number.isSafeInteger(declared) || declared < 0 || declared > MAX_CONTENT_LENGTH) {
    deny(res, 411, 'length-required'); return
  }
  if (declared !== payload.len) { deny(res, 400, 'length-mismatch'); return }
  await handleRestPutBody(deps, req, res, route, payload, declared)
}

function denyCommitFailure(res: ServerResponse, result: Exclude<CommitPutResult, { ok: true }>): void {
  if (result.reason === 'conflict') {
    denyConflict(res, result.conflict?.version ?? null, result.conflict?.incarnation ?? null)
    return
  }
  if (result.reason === 'no-staging') { deny(res, 410, 'gone'); return }
  if (result.reason === 'io-error') { deny(res, 500, 'io-error'); return }
  // Wire name per the README is `length-mismatch`.
  if (result.reason === 'size-mismatch') { deny(res, 400, 'length-mismatch'); return }
  // Compile-time check that every CommitPutResult reason is handled above.
  const _exhaustive: never = result.reason
  void _exhaustive
  deny(res, 500, 'internal')
}

async function handleRestPutBody(
  deps: ObjstoreRestDeps,
  req: IncomingMessage,
  res: ServerResponse,
  route: RouteMatch,
  payload: { sid: string; len: number },
  declared: number,
): Promise<void> {
  // Cheap precheck so a replayed / expired token can't upload 100 MiB first;
  // commitPut re-checks the row.
  if (!await deps.handle.selectStaging.get(route.tag, route.resourceTag, payload.sid)) {
    deny(res, 410, 'gone'); return
  }
  // `has` + `add` with no await in between are atomic on Node's single
  // thread. The 409 echoes the live version so the client rebases.
  if (inFlightSids.has(payload.sid)) {
    const cur = await getLive(deps.handle, route.tag, route.resourceTag)
    denyConflict(res, cur?.version ?? null, cur?.incarnation ?? null)
    return
  }
  inFlightSids.add(payload.sid)
  try {
    const result = await runUploadAndCommit(deps, route, payload, declared, req, res)
    if (result.handled) return
    if (!result.commit.ok) { denyCommitFailure(res, result.commit); return }
    const row = result.commit.row
    sendJson(res, 200, {
      version: row.version,
      incarnation: row.incarnation,
      contentHash: row.contentHash,
      contentLength: row.contentLength,
    })
    deps.broadcast(route.tag, {
      type: 'objstore-put',
      workspaceTag: route.tag,
      ...objectMetaWire(row),
    }, null)
    // Peers on other instances re-read the (already durable) live row, so
    // they see this version, a newer one, or nothing if a delete raced.
    deps.publishObjPut(route.tag, route.resourceTag)
    if (deps.debug) console.log(`objstore put → ${route.tag.slice(0, 12)}…/${route.resourceTag.slice(0, 8)}… v${row.version}`)
  } finally {
    inFlightSids.delete(payload.sid)
  }
}

// Stream the body into staging, verify size, refresh begun_at, commit.
// `{ handled: true }` means the (error) response was already written.
async function runUploadAndCommit(
  deps: ObjstoreRestDeps,
  route: RouteMatch,
  payload: { sid: string; len: number },
  declared: number,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<{ handled: true } | { handled: false; commit: CommitPutResult }> {
  const fail = async (status: number, reason: string): Promise<{ handled: true }> => {
    await abortPut(deps.handle, route.tag, route.resourceTag, payload.sid)
    deny(res, status, reason)
    return { handled: true }
  }
  const writer = await deps.handle.blob.openStagingWriter(route.tag, payload.sid)
  // Counting inside the pipeline (rather than a parallel 'data' listener)
  // guarantees we count exactly what gets written. Node truncates at
  // Content-Length, but a buggy proxy / hostile client could still overrun.
  let received = 0
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, cb): void {
      received += chunk.byteLength
      if (received > declared) cb(new Error('overrun'))
      else cb(null, chunk)
    },
  })
  try {
    await pipeline(req, counter, writer.writable)
    await writer.finalize()
  } catch (err) {
    // Await the abort so an in-flight remote upload settles before abortPut
    // deletes the staging blob (else a late chunk could recreate it).
    await writer.abort(err)
    const code = (err as NodeJS.ErrnoException)?.code
    const ioFault = code !== undefined && IO_FAULT_CODES.has(code)
    await fail(ioFault ? 500 : 400, ioFault ? 'io-error' : 'aborted')
    // Log the code only: fs error messages embed the full path, which holds
    // the raw workspaceTag (a public key).
    if (deps.debug) console.warn('objstore PUT aborted mid-body:', code ?? '<no-code>')
    return { handled: true }
  }
  if (received !== declared) return fail(400, 'length-mismatch')
  // Confirm the storage-side size too (a writer can silently absorb less).
  // A missing slot (racing reaper / abort) is a server-side fault.
  let onDisk: number | null
  try { onDisk = await deps.handle.blob.statStaging(route.tag, payload.sid) } catch { onDisk = null }
  if (onDisk == null) return fail(500, 'io-error')
  if (onDisk !== payload.len) return fail(400, 'length-mismatch')
  // Restart the staging TTL now the body has landed, so the reaper's
  // conditional delete (`begun_at < staleBefore`) can't match during commit.
  await deps.handle.refreshStagingBegunAt.run(Date.now(), route.tag, route.resourceTag, payload.sid)
  // `observedSize` lets commitPut skip its own stat (one fewer Vercel HEAD).
  const commit = await commitPut(deps.handle, {
    workspaceTag: route.tag, resourceTag: route.resourceTag, stagingId: payload.sid,
    observedSize: onDisk,
  })
  if (!commit.ok) await abortPut(deps.handle, route.tag, route.resourceTag, payload.sid)
  return { handled: false, commit }
}

type GetOpened =
  | { reason: 'ok'; reader: LiveReader }
  | { reason: 'not-found' }
  // `detail`: non-sensitive cause tag (backend sub-reason + hash prefix).
  | { reason: 'unavailable'; detail: string }

// No lock needed: the live blob is content-addressed and immutable, so the
// worst race is the reaper GC'ing a just-superseded hash → `unavailable`
// (503) and a client refetch. Torn or wrong bytes are impossible.
async function openLiveSnapshot(
  deps: ObjstoreRestDeps, route: RouteMatch, payload: { ver: number; inc: string },
): Promise<GetOpened> {
  const live = await deps.handle.selectLiveOne.get(route.tag, route.resourceTag)
  if (!live || live.version !== payload.ver || live.incarnation !== payload.inc) return { reason: 'not-found' }
  // The hash prefix lets an operator check the byte store for this blob.
  const hashTag = `hash=${debugId(live.content_hash)}`
  let opened
  try { opened = await deps.handle.blob.openLiveReader(route.tag, live.content_hash) }
  // Length-cap the error text so a future SDK embedding a signed URL / token
  // fragment in `.message` can't dump it into logs verbatim.
  catch (err) { return { reason: 'unavailable', detail: `open-threw ${hashTag} ${String(errMsg(err)).slice(0, 200)}` } }
  if (!opened.ok) return { reason: 'unavailable', detail: `${opened.detail ?? 'backend'} ${hashTag}` }
  if (opened.reader.size !== live.content_length) {
    await opened.reader.close().catch(() => {})
    return { reason: 'unavailable', detail: `size-mismatch row=${live.content_length} blob=${opened.reader.size} ${hashTag}` }
  }
  return { reason: 'ok', reader: opened.reader }
}

async function handleRestGet(
  deps: ObjstoreRestDeps,
  res: ServerResponse,
  route: RouteMatch,
  payload: { ver: number; inc: string },
): Promise<void> {
  // A superseded / deleted snapshot is a 404, indistinguishable from "never existed".
  const opened = await openLiveSnapshot(deps, route, payload)
  if (opened.reason === 'not-found') { deny(res, 404, 'not-found'); return }
  // Row live but bytes unservable → 503. Logged unconditionally: it's the
  // only server-side trace that tells a permanent loss from a transient fault.
  if (opened.reason === 'unavailable') {
    console.warn(`objstore-get: 503 unavailable ${debugTag(route.tag)}/${route.resourceTag.slice(0, 8)}… v${payload.ver} ${opened.detail}`)
    deny(res, 503, 'unavailable'); return
  }
  res.writeHead(200, {
    'content-type': 'application/octet-stream',
    'content-length': String(opened.reader.size),
  })
  // pipeline (not .pipe) destroys the source if the client aborts, so the
  // fd / fetch reader doesn't leak; a rejection reaches handleRest's catch.
  await pipeline(opened.reader.stream, res)
}
