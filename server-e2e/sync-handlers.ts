// Triage-sync protocol handlers: `workspace-save` (over WS and REST) and
// `workspace-subscribe`.

import type { IncomingMessage, ServerResponse } from 'node:http'
import { Buffer } from 'node:buffer'
import type { WebSocket } from 'ws'
import { SAVE_ERROR_REASONS, type SaveErrorReason } from '../common/save-error-reason.ts'
import { type Handle, type RevisionRow, chainFrom, commitRevision, revisionExists } from './db.ts'
import { type SaveMsg, type SubscribeMsg, canonicalSave, computeRevisionIdFromCanonical, verifyEd25519, verifySubscribeSig } from './sign.ts'
import { MAX_CIPHERTEXT_LEN, MAX_FIELD_LEN, validCiphertextShape, validNonce, validTagSigBase } from './validation.ts'
import { closeAfterResponse, debugTag } from './util.ts'
import type { UnauthorizedContext } from './auth.ts'

type WireRevision = {
  base: string | null
  id: string
  keyframe: boolean
  nonce: string
  ciphertext: string
  signature: string
}

type SubscriptionLookup = { resume: () => void }

// Result of the shared save pipeline, rendered per transport (WS frames or
// REST JSON + status).
type SaveOutcome =
  | { kind: 'rejected' }                                   // malformed / bad sig → WS drop / REST 400
  | { kind: 'ack'; id: string; base: string | null }       // committed → save-ack / 200
  | { kind: 'duplicate'; id: string; base: string | null } // replay → ack-only / 200
  | { kind: 'too-large'; base: string | null }             // ciphertext over cap → save-error / 413
  | { kind: 'unauthorized'; base: string | null }          // new-workspace gate → unauthorized / 401
  | { kind: 'stale-base'; base: string | null; revisions: WireRevision[] } // conflict → state+error / 409

// Matches the WS maxPayload: headroom above MAX_CIPHERTEXT_LEN (2 MiB) so the
// pipeline's size policy, not the reader, decides `too-large`.
const SAVE_BODY_MAX = 4 * 1024 * 1024

// Null on overflow, read error or bad JSON.
async function readSaveBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let total = 0
  try {
    for await (const chunk of req) {
      const buf = chunk as Buffer
      total += buf.length
      if (total > SAVE_BODY_MAX) return null
      chunks.push(buf)
    }
  } catch { return null }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  catch { return null }
}

function respondJson(res: ServerResponse, status: number, obj: object): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(obj))
}

export type SyncHandlersDeps = {
  handle: Handle
  send: (socket: WebSocket, msg: object) => void
  broadcast: (tag: string, msg: object, except: WebSocket | null) => void
  // Cross-instance fan-out (a no-op under SQLite).
  publishRevision: (tag: string, revisionId: string) => void
  subscribe: (socket: WebSocket, tag: string) => void
  pauseBroadcasts: (socket: WebSocket) => () => void
  getNonce: (socket: WebSocket) => string | undefined
  requiresAuth: (socket: WebSocket) => boolean
  // The REST plane's socket-less analog of `requiresAuth`.
  passwordConfigured: boolean
  sendUnauthorized: (socket: WebSocket, ctx: UnauthorizedContext) => void
  workspaceExists: (tag: string) => Promise<boolean>
  // Objstore inventory wire rows for the `workspace-subscribed` ack.
  objstoreResources: (tag: string) => Promise<object[]>
  debug: boolean
}

export type SyncHandlers = {
  handleSave: (socket: WebSocket, msg: SaveMsg) => Promise<void>
  // `POST /api/sync/save`: the same pipeline as `handleSave`, as JSON.
  handleSaveRest: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  handleSubscribe: (socket: WebSocket, msg: SubscribeMsg) => Promise<void>
  // Also used by the dispatcher's inflight-cap `busy` NACK.
  sendSaveError: (socket: WebSocket, workspaceTag: string, base: string | null, reason: SaveErrorReason) => void
}

export function createSyncHandlers(deps: SyncHandlersDeps): SyncHandlers {
  const { handle, send, broadcast, publishRevision, subscribe, pauseBroadcasts, getNonce, requiresAuth, passwordConfigured, sendUnauthorized, workspaceExists, objstoreResources, debug } = deps
  // Only the newest lookup for a socket/tag may publish a snapshot.
  // Versions cannot order different object incarnations (or deletions).
  const subscriptionLookups = new WeakMap<WebSocket, Map<string, SubscriptionLookup>>()

  function sendSaveError(
    socket: WebSocket,
    workspaceTag: string,
    base: string | null,
    reason: SaveErrorReason,
  ): void {
    // Runtime check too: an unknown reason is a wire break the client would
    // silently coerce to `'rejected'`, so fail fast instead.
    if (!SAVE_ERROR_REASONS.has(reason)) {
      throw new Error(`sendSaveError: reason '${reason}' is not in SAVE_ERROR_REASONS — update common/save-error-reason.ts`)
    }
    send(socket, { type: 'workspace-save-error', workspaceTag, base, reason })
  }

  // The DB stores `keyframe` as 0 / 1; the wire contract is strict `=== true`.
  function chainForWire(revisions: RevisionRow[]): WireRevision[] {
    return revisions.map((r) => ({ ...r, keyframe: r.keyframe === 1 }))
  }

  // Transport-agnostic save pipeline. `except` is the originating WS socket, or
  // null for REST, where the originator's echo on its own stream is an
  // idempotent no-op on the client.
  async function commitSave(msg: SaveMsg, authRequired: () => boolean, except: WebSocket | null): Promise<SaveOutcome> {
    // `base` null is the chain-root marker.
    if (!validTagSigBase(msg.workspaceTag, MAX_FIELD_LEN) || !validNonce(msg.nonce, MAX_FIELD_LEN) || !validCiphertextShape(msg.ciphertext) || !validTagSigBase(msg.signature, MAX_FIELD_LEN) || (msg.base != null && !validTagSigBase(msg.base, MAX_FIELD_LEN))) return { kind: 'rejected' }
    // The id and the signature check use the same canonical bytes. The dup
    // precheck runs before the Ed25519 verify so a flood of replayed saves
    // can't burn verify CPU.
    let canonical: Uint8Array<ArrayBuffer>
    try { canonical = canonicalSave(msg) } catch { return { kind: 'rejected' } }
    const id = await computeRevisionIdFromCanonical(canonical)
    const tag = msg.workspaceTag
    const baseNorm = msg.base ?? null
    if (await revisionExists(handle, tag, id)) {
      if (debug) console.log(`save (precheck dup ${id.slice(0, 8)}…) → ack-only`)
      return { kind: 'duplicate', id, base: baseNorm }
    }
    if (!await verifyEd25519(tag, canonical, msg.signature)) {
      if (debug) console.warn('reject save: bad signature', debugTag(tag))
      return { kind: 'rejected' }
    }
    // After sig verify, so the explicit error only reaches a legit signer;
    // without it an oversized save would hang in the client's pending slot.
    if (msg.ciphertext.length > MAX_CIPHERTEXT_LEN) {
      if (debug) console.warn(`reject save: ciphertext too large (${msg.ciphertext.length} > ${MAX_CIPHERTEXT_LEN})`)
      return { kind: 'too-large', base: baseNorm }
    }
    // The TOCTOU against the commit is an accepted soft-policy race: a racer
    // still needs a valid signature (holds the seed). Asked again after the
    // lookup: `unauthorized` behind an `authenticated` would prompt once more.
    if (authRequired() && !await workspaceExists(tag) && authRequired()) {
      if (debug) console.warn(`reject save: unauthorized (new workspace ${debugTag(tag)})`)
      return { kind: 'unauthorized', base: baseNorm }
    }
    // Saving never subscribes the sender: a replayed captured frame would
    // attach any connection. `=== true` is what canonicalSave signed.
    const keyframe = msg.keyframe === true
    const commit = await commitRevision(handle, {
      tag, id, base: baseNorm, keyframe,
      nonce: msg.nonce, ciphertext: msg.ciphertext, signature: msg.signature,
    })
    if (commit.kind === 'duplicate') {
      if (debug) console.log(`save (duplicate id ${id.slice(0, 8)}…) → ack-only`)
      return { kind: 'duplicate', id, base: baseNorm }
    }
    if (commit.kind === 'stale-base') {
      // A commit racing this read only makes the catch-up fresher. It can be
      // empty when the client's base is from a chain this deployment no
      // longer has; the client then re-pushes full state at base=null.
      const revisions = chainForWire(await chainFrom(handle, tag, baseNorm))
      if (debug) console.log(`save (stale base ${baseNorm} vs head ${commit.head}) → chain ${revisions.length}`)
      return { kind: 'stale-base', base: baseNorm, revisions }
    }
    if (debug) console.log(`save${keyframe ? ' [keyframe]' : ''} → revision ${id.slice(0, 8)}… for ${debugTag(tag)}`)
    broadcast(tag, {
      type: 'workspace-state',
      workspaceTag: tag,
      revisions: [{
        base: baseNorm,
        id,
        keyframe,
        nonce: msg.nonce,
        ciphertext: msg.ciphertext,
        signature: msg.signature,
      }],
    }, except)
    publishRevision(tag, id)
    return { kind: 'ack', id, base: baseNorm }
  }

  // `rejected` drops silently. Any other outcome passed tag validation, so
  // the string cast is sound.
  async function handleSave(socket: WebSocket, msg: SaveMsg): Promise<void> {
    const outcome = await commitSave(msg, () => requiresAuth(socket), socket)
    if (outcome.kind === 'rejected') return
    const tag = msg.workspaceTag as string
    if (outcome.kind === 'unauthorized') { sendUnauthorized(socket, { kind: 'gated', workspaceTag: tag, base: outcome.base }); return }
    if (outcome.kind === 'too-large') { sendSaveError(socket, tag, outcome.base, 'too-large'); return }
    if (outcome.kind === 'stale-base') {
      // State first (its handler clears pending), then the typed error.
      send(socket, { type: 'workspace-state', workspaceTag: tag, revisions: outcome.revisions })
      sendSaveError(socket, tag, outcome.base, 'stale-base')
      return
    }
    // ack | duplicate
    send(socket, { type: 'workspace-save-ack', workspaceTag: tag, base: outcome.base, id: outcome.id })
  }

  // A REST request can't be operator-authorized, so a new workspace with a
  // password configured gets 401, routing the client to the in-band frame.
  async function handleSaveRest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readSaveBody(req)
    if (!body || typeof body !== 'object') { closeAfterResponse(res); respondJson(res, 400, { reason: 'bad-request' }); return }
    const outcome = await commitSave(body as SaveMsg, () => passwordConfigured, null)
    if (outcome.kind === 'ack' || outcome.kind === 'duplicate') { respondJson(res, 200, { ok: true, id: outcome.id }); return }
    if (outcome.kind === 'stale-base') { respondJson(res, 409, { reason: 'stale-base', revisions: outcome.revisions }); return }
    if (outcome.kind === 'too-large') { respondJson(res, 413, { reason: 'too-large' }); return }
    if (outcome.kind === 'unauthorized') { respondJson(res, 401, { reason: 'unauthorized' }); return }
    respondJson(res, 400, { reason: 'bad-request' })
  }

  async function handleSubscribe(socket: WebSocket, msg: SubscribeMsg): Promise<void> {
    // Shape-gate before encoding / decoding, so huge strings can't force
    // O(n) work per subscribe ahead of the 32/64-byte key / sig checks.
    if (!validTagSigBase(msg.workspaceTag, MAX_FIELD_LEN) || !validTagSigBase(msg.signature, MAX_FIELD_LEN) || (msg.from != null && !validTagSigBase(msg.from, MAX_FIELD_LEN))) return
    // This socket's challenge is bound into the signature, blocking
    // cross-connection replay.
    const nonce = getNonce(socket)
    if (typeof nonce !== 'string') return
    const ok = await verifySubscribeSig(msg, nonce)
    if (!ok) {
      if (debug) console.warn('reject subscribe: bad signature', debugTag(msg.workspaceTag))
      return
    }
    // If the socket closed during the verify, its unsubscribeAll already ran;
    // subscribing now would leak the dead socket in the subscriber set.
    if (socket.readyState !== socket.OPEN) {
      if (debug) console.warn('reject subscribe: socket closed mid-verify', debugTag(msg.workspaceTag))
      return
    }
    const tag = msg.workspaceTag
    const lookups = subscriptionLookups.get(socket) ?? new Map<string, SubscriptionLookup>()
    subscriptionLookups.set(socket, lookups)
    const previous = lookups.get(tag)
    const resume = pauseBroadcasts(socket)
    const lookup = { resume }
    lookups.set(tag, lookup)
    // Pause for the replacement before releasing its predecessor, so buffered
    // broadcasts can't overtake the new snapshot and a hung obsolete read can't
    // keep the socket paused. Release is idempotent; the old finally re-calls it.
    previous?.resume()
    try {
      subscribe(socket, tag)
      // The `workspace-subscribed` ack seeds the client's objstore inventory.
      // A lookup failure must not become an empty inventory (clients read
      // absent resources as deletions), so it closes the socket instead.
      const resources = await objstoreResources(tag)
      if (socket.readyState !== socket.OPEN || lookups.get(tag) !== lookup) return
      // A lying `from` only shrinks the client's own catch-up.
      const fromId = typeof msg.from === 'string' ? msg.from : null
      const revisions = chainForWire(await chainFrom(handle, tag, fromId))
      if (socket.readyState !== socket.OPEN || lookups.get(tag) !== lookup) return
      if (debug) console.log(`subscribe ${debugTag(tag)} from=${fromId?.slice(0, 8) ?? 'null'} → chain ${revisions.length}`)
      send(socket, { type: 'workspace-subscribed', workspaceTag: tag, resources })
      send(socket, { type: 'workspace-state', workspaceTag: tag, revisions })
    } catch (err) {
      if (lookups.get(tag) !== lookup) return
      if (debug) console.warn('subscribe: snapshot lookup failed', debugTag(tag), err)
      socket.close(1011, 'subscription unavailable')
    } finally {
      if (lookups.get(tag) === lookup) lookups.delete(tag)
      resume()
    }
  }

  return { handleSave, handleSaveRest, handleSubscribe, sendSaveError }
}
