// v1.objstore WS message handlers — control plane only. Each message is
// Ed25519-verified against the workspaceTag and the socket's challenge nonce;
// fetch / put-begin then mint the short-TTL bearer token the REST byte plane
// (rest.ts) validates. No in-process lock: commit correctness is commitPut's
// version-CAS and delete is a CAS drop (see store.ts).

import type { WebSocket } from 'ws'
import {
  type Handle,
  MAX_CONTENT_LENGTH,
  type ObjectRow,
  beginPut,
  deleteObject,
  getLive,
  isValidContentHash,
  isValidSignature,
  isValidTag,
  objectMetaWire,
} from './store.ts'
import {
  type ObjstoreDeleteMsg,
  type ObjstoreFetchMsg,
  type ObjstorePutBeginMsg,
  verifyObjstoreDeleteSig,
  verifyObjstoreFetchSig,
  verifyObjstorePutSig,
} from './sign.ts'
import { type TokenSecret, mintGetToken, mintPutToken } from './tokens.ts'
import { debugTag } from '../util.ts'

export type ObjstoreDeps = {
  handle: Handle
  secret: TokenSecret
  send: (socket: WebSocket, msg: object) => void
  broadcast: (tag: string, msg: object, except: WebSocket | null) => void
  // Cross-instance pub/sub. The row is gone post-delete, so the payload
  // carries the full tuple inline.
  publishObjDeleted: (tag: string, resourceTag: string, version: number, incarnation: string) => void
  getNonce: (socket: WebSocket) => string | undefined
  debug: boolean
  // New-workspace gate for the first put-begin (see ObjstoreInitDeps).
  // Absent → no gating.
  authGate?: (socket: WebSocket, workspaceTag: string) => Promise<boolean>
  sendUnauthorized?: (socket: WebSocket, ctx: { kind: 'gated'; workspaceTag: string; resourceTag: string }) => void
}

function urlPathFor(tag: string, resourceTag: string): string {
  return `/api/objstore/${tag}/${resourceTag}`
}

// Verify the signed message against the socket's nonce, then re-check the
// socket is still OPEN: it may have closed during the verify await, and
// replying on a closed socket leaks a half-handshake.
async function verified<M extends { workspaceTag?: unknown }>(
  deps: ObjstoreDeps, socket: WebSocket, msg: M, label: string,
  verify: (m: M, nonce: string) => Promise<boolean>,
): Promise<boolean> {
  const nonce = deps.getNonce(socket)
  if (typeof nonce !== 'string') return false
  if (!await verify(msg, nonce)) {
    if (deps.debug) console.warn(`reject objstore-${label}: bad sig`, debugTag(msg.workspaceTag as string))
    return false
  }
  return socket.readyState === socket.OPEN
}

async function handlePutBegin(deps: ObjstoreDeps, socket: WebSocket, msg: ObjstorePutBeginMsg): Promise<void> {
  if (!isValidTag(msg.workspaceTag) || !isValidTag(msg.resourceTag)) return
  if (!isValidContentHash(msg.contentHash)) return
  if (!isValidSignature(msg.signature)) return
  // Reject non-safe-integers (NaN, 2^53+1, …) before burning an Ed25519 verify.
  if (!Number.isSafeInteger(msg.expectedLength) || (msg.expectedLength as number) < 0 || (msg.expectedLength as number) > MAX_CONTENT_LENGTH) return
  if (msg.prevVersion != null && !Number.isSafeInteger(msg.prevVersion)) return
  if (!await verified(deps, socket, msg, 'put-begin', verifyObjstorePutSig)) return
  const tag = msg.workspaceTag
  const resourceTag = msg.resourceTag
  // Runs AFTER sig verify so `unauthorized` only reaches a legitimate signer.
  if (deps.authGate && deps.sendUnauthorized && await deps.authGate(socket, tag)) {
    if (socket.readyState !== socket.OPEN) return
    if (deps.debug) console.warn(`reject objstore-put-begin: unauthorized (new workspace ${debugTag(tag)})`)
    deps.sendUnauthorized(socket, { kind: 'gated', workspaceTag: tag, resourceTag })
    return
  }
  const prevVersion = typeof msg.prevVersion === 'number' ? msg.prevVersion : null
  // `verifyObjstorePutSig` already enforced the null-iff-null pairing.
  const prevIncarnation = typeof msg.prevIncarnation === 'string' ? msg.prevIncarnation : null
  // beginPut's prev check is only an advisory fast-fail; commitPut's CAS is
  // authoritative.
  const result = await beginPut(deps.handle, {
    workspaceTag: tag, resourceTag, prevVersion, prevIncarnation,
    expectedLength: msg.expectedLength as number,
    contentHash: msg.contentHash as string,
    signature: msg.signature as string,
  })
  if (!result.ok) {
    if (result.reason === 'workspace-full') {
      deps.send(socket, { type: 'objstore-put-error', workspaceTag: tag, resourceTag, reason: 'workspace-full' })
      return
    }
    deps.send(socket, conflictReply('put', tag, resourceTag, result.conflict))
    return
  }
  const { token, exp } = mintPutToken(deps.secret, tag, resourceTag, result.stagingId, msg.expectedLength as number)
  deps.send(socket, {
    type: 'objstore-put-token',
    workspaceTag: tag, resourceTag,
    stagingId: result.stagingId,
    urlPath: urlPathFor(tag, resourceTag),
    token, expiresAt: exp,
  })
}

// Projected through `objectMetaWire` so the frame never leaks `putAt`.
function conflictReply(action: 'put' | 'delete', tag: string, resourceTag: string, current: ObjectRow | null): object {
  return current
    ? { type: 'objstore-conflict', action, workspaceTag: tag, resourceTag, current: objectMetaWire(current) }
    : { type: 'objstore-conflict', action, workspaceTag: tag, resourceTag }
}

async function handleDelete(deps: ObjstoreDeps, socket: WebSocket, msg: ObjstoreDeleteMsg): Promise<void> {
  if (!isValidTag(msg.workspaceTag) || !isValidTag(msg.resourceTag) || !isValidSignature(msg.signature)) return
  if (msg.prevVersion != null && !Number.isSafeInteger(msg.prevVersion)) return
  if (!await verified(deps, socket, msg, 'delete', verifyObjstoreDeleteSig)) return
  const tag = msg.workspaceTag
  const resourceTag = msg.resourceTag
  const prev = typeof msg.prevVersion === 'number' ? msg.prevVersion : null
  const prevIncarnation = typeof msg.prevIncarnation === 'string' ? msg.prevIncarnation : null
  // CAS drop: of racing commits / deletes exactly one wins; the loser gets
  // conflict / not-found and never broadcasts.
  const result = await deleteObject(deps.handle, tag, resourceTag, prev, prevIncarnation)
  if (!result.ok) {
    if (result.reason === 'conflict') deps.send(socket, conflictReply('delete', tag, resourceTag, result.conflict ?? null))
    else deps.send(socket, { type: 'objstore-delete-error', workspaceTag: tag, resourceTag, reason: result.reason })
    return
  }
  deps.send(socket, { type: 'objstore-deleted-ack', workspaceTag: tag, resourceTag, deletedVersion: result.deletedVersion })
  if (result.deletedVersion === 0) return // sentinel: nothing to broadcast
  // Broadcast to ALL subscribers, originator included, so the session's own
  // `onDeleted` fires (symmetric with the REST PUT's `objstore-put` echo).
  // A nonempty delete matched this authenticated incarnation.
  deps.broadcast(tag, { type: 'objstore-deleted', workspaceTag: tag, resourceTag, version: result.deletedVersion, incarnation: prevIncarnation! }, null)
  deps.publishObjDeleted(tag, resourceTag, result.deletedVersion, prevIncarnation!)
  if (deps.debug) console.log(`objstore delete → ${debugTag(tag)}/${resourceTag.slice(0, 8)}…`)
}

async function handleFetch(deps: ObjstoreDeps, socket: WebSocket, msg: ObjstoreFetchMsg): Promise<void> {
  if (!isValidTag(msg.workspaceTag) || !isValidTag(msg.resourceTag) || !isValidSignature(msg.signature)) return
  if (!await verified(deps, socket, msg, 'fetch', verifyObjstoreFetchSig)) return
  const tag = msg.workspaceTag
  const resourceTag = msg.resourceTag
  const row = await getLive(deps.handle, tag, resourceTag)
  if (!row) {
    deps.send(socket, { type: 'objstore-fetch-not-found', workspaceTag: tag, resourceTag })
    return
  }
  const { token, exp } = mintGetToken(deps.secret, tag, resourceTag, row.version, row.incarnation)
  deps.send(socket, {
    type: 'objstore-fetch-token',
    workspaceTag: tag,
    ...objectMetaWire(row),
    urlPath: urlPathFor(tag, resourceTag),
    token, expiresAt: exp,
  })
}

// No per-socket cleanup on disconnect: abandoned staging rows are reaped
// after `STAGING_TTL_MS_DEFAULT`.
export type ObjstoreHandlers = {
  handlePutBegin: (s: WebSocket, m: ObjstorePutBeginMsg) => Promise<void>
  handleDelete: (s: WebSocket, m: ObjstoreDeleteMsg) => Promise<void>
  handleFetch: (s: WebSocket, m: ObjstoreFetchMsg) => Promise<void>
}

export function createObjstoreHandlers(deps: ObjstoreDeps): ObjstoreHandlers {
  return {
    handlePutBegin: (s, m) => handlePutBegin(deps, s, m),
    handleDelete: (s, m) => handleDelete(deps, s, m),
    handleFetch: (s, m) => handleFetch(deps, s, m),
  }
}
