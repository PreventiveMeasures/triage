// Objstore client: signed control frames on triage-sync's socket, bytes over
// REST with minted bearer tokens. Callers MUST NOT run two ops for one name
// concurrently: replies are matched by `type` + `resourceTag`.

import {
  type ObjstoreDeleteFields,
  type ObjstorePutBeginFields,
  computeContentHash,
  signObjstoreDelete,
  signObjstoreDeleteRest,
  signObjstoreFetch,
  signObjstoreFetchRest,
  signObjstorePut,
  signObjstorePutBeginRest,
} from './objstore-crypto.ts'
import {
  type ObjstoreKeys,
  computeBundleResourceTag,
  computeResourceTag,
  decryptObjstorePayload,
  encryptObjstorePayload,
  unwrapBundleContent,
  wrapBundleContent,
} from './objstore-content-crypto.ts'
import {
  type AcquireHandle,
  type ConsumerHandle,
  SESSION_RESTART_REASON,
  type SocketTransport,
  createSocketTransport,
} from './socket-transport.ts'

export { type ObjstoreKeys, deriveObjstoreKeys } from './objstore-content-crypto.ts'

// Operator password prompt (same shape as triage-sync's). `retry: true`
// means the previous attempt failed; null/undefined cancels.
export type ObjstoreAuthResolver = (context: { retry: boolean }) => Promise<string | null | undefined>

// Server-emitted row metadata (subscribe snapshot, fetch tokens, broadcasts).
type ObjectMeta = {
  resourceTag: string
  version: number
  incarnation: string
  contentHash: string
  contentLength: number
  signature: string
}

// `resourceTag` is the opaque wire HMAC; `contentLength` is the CIPHERTEXT
// length, not the plaintext's.
export type Listing = {
  resourceTag: string
  version: number
  incarnation: string
  contentLength: number
}

// Optimistic-concurrency precondition: `null` = "must not exist", else the
// exact (version, incarnation) observed. The incarnation stops a stale
// version matching a recreated row at the same number.
export type ObjstorePrev = { version: number; incarnation: string } | null

export type PutResult =
  | { ok: true; meta: { version: number; incarnation: string; contentLength: number } }
  | { ok: false; reason: 'conflict'; current: { version: number; incarnation: string } | null }
  | { ok: false; reason: 'workspace-full' }
  // The operator gate on a workspace's first action, and auth didn't pass.
  | { ok: false; reason: 'unauthorized' }

export type DeleteResult =
  | { ok: true; deletedVersion: number }
  | { ok: false; reason: 'conflict'; current: { version: number; incarnation: string } | null }
  | { ok: false; reason: 'not-found' }

export type FetchResult = { content: Uint8Array; version: number; incarnation: string }
export type FetchBundleResult = { name: string; content: Uint8Array; version: number; incarnation: string }
// The payload's embedded name is a report fileName or a bundle integrity,
// told apart by which tag derivation reproduces the requested tag.
export type FetchByTagResult =
  | { kind: 'report'; fileName: string; content: Uint8Array; version: number; incarnation: string }
  | { kind: 'bundle'; integrity: string; name: string; content: Uint8Array; version: number; incarnation: string }

// `incarnation` tells a delete + re-upload (version restarting at 1) apart
// from a stale echo of the lineage already held.
export type ObjstorePutEvent = { resourceTag: string; version: number; incarnation: string; contentLength: number }

export type ObjstoreClientDeps = {
  // The relay's WebSocket URL (`ws://host:port/api/sync`).
  serverUrl: string
  // Origin (no path) for the REST data plane.
  httpOrigin: string
  // Per-WS-op timeout (default 10 s).
  requestTimeoutMs?: number
  // Operator password prompt; auth is per socket, so it covers every
  // workspace on it. Omitted → a gated put returns `unauthorized`.
  // Ignored when `transport` is given.
  authResolver?: ObjstoreAuthResolver
  // A shared transport this client doesn't own (`close()` won't close it).
  // Omitted → a private transport (tests use this for isolation).
  transport?: SocketTransport
}

export type ObjstoreSession = {
  put(opts: { fileName: string; content: Uint8Array; prev: ObjstorePrev }): Promise<PutResult>
  // Null on not-found; throws if the payload's embedded name isn't `fileName`.
  fetch(fileName: string): Promise<FetchResult | null>
  // For tags whose name isn't known locally yet (e.g. a peer's upload).
  fetchByTag(resourceTag: string): Promise<FetchByTagResult | null>
  delete(fileName: string, prev: ObjstorePrev): Promise<DeleteResult>
  // Served from the live inventory, not a wire request.
  list(): Promise<Listing[]>
  // Fire for every commit/delete in the workspace, this session's included.
  onPut(handler: (event: ObjstorePutEvent) => void): () => void
  onDeleted(handler: (event: { resourceTag: string; version: number }) => void): () => void
  // Bundles are keyed by sha512 integrity; their display name rides in the content.
  putBundle(opts: { integrity: string; name: string; content: Uint8Array; prev: ObjstorePrev }): Promise<PutResult>
  fetchBundle(integrity: string): Promise<FetchBundleResult | null>
  deleteBundle(integrity: string, prev: ObjstorePrev): Promise<DeleteResult>
  close(): void
}

// Proof that triage-sync holds the subscribe this client rides, so an
// unsubscribed op is unrepresentable. `workspaceTag` is null only while the
// minting session still derives keys.
export type WorkspaceSubscription = {
  readonly workspaceId: string
  readonly workspaceTag: string | null
  readonly resources: Promise<readonly unknown[]>
}

export type ObjstoreClient = {
  openWorkspace(keys: ObjstoreKeys, subscription: WorkspaceSubscription): Promise<ObjstoreSession>
  close(): void
}

type WireMessage = { type?: unknown; workspaceTag?: unknown; resourceTag?: unknown; [k: string]: unknown }

// Enough for a bulk recovery to ride out a few SSE replica hops, few enough
// that a flapping socket surfaces its error.
const MAX_SESSION_RESTART_RETRIES = 5

// A relay drops, with no reply, what one socket sends beyond its in-flight cap
// (64 by default), and discovery asks for up to 100 objects at once.
const MAX_WS_FETCHES = 16

// A REST GET can race a commit (404) or blob propagation lag (503): re-mint
// with backoff. A truly absent resource fails the mint, so this never loops.
const REST_RACE_MAX_ATTEMPTS = 6
const REST_RACE_BACKOFF_BASE_MS = 25
const REST_RACE_BACKOFF_CAP_MS = 500

type SessionState = {
  workspaceTag: string
  signingKey: CryptoKey
  contentKey: Uint8Array
  tagKey: Uint8Array
  putHandlers: Set<(event: ObjstorePutEvent) => void>
  deletedHandlers: Set<(event: { resourceTag: string; version: number }) => void>
  // Rollback watermark: the highest version seen per tag within its
  // current incarnation (a new incarnation restarts at v1).
  seenVersions: Map<string, { incarnation: string; version: number }>
  connected: boolean
  // Ops await this before signing (signatures bind the connection nonce);
  // re-armed on disconnect so an op during a reconnect waits, not fails.
  connectedPromise: Promise<void>
  resolveConnected: () => void
  rejectConnected: (err: Error) => void
  // What the relay holds, by resourceTag: seeded from subscribe snapshots,
  // kept current by our own results and by broadcasts.
  inventory: Map<string, { version: number; incarnation: string; contentLength: number }>
  inventorySeeded: boolean
  // Resolves on the first seed, so an early `list()` isn't empty.
  listedPromise: Promise<void>
  resolveListed: () => void
  rejectListed: (err: Error) => void
  closed: boolean
}

// Resolve a server-supplied urlPath: only the exact route shape, then an
// origin re-check as defense-in-depth against encoding tricks.
function validateObjstoreUrlPath(urlPath: string, httpOrigin: string): string {
  if (!/^\/api\/objstore\/[\w-]+\/[\w-]+$/u.test(urlPath)) {
    throw new TypeError(`objstore: urlPath rejected (unexpected shape): ${JSON.stringify(urlPath)}`)
  }
  const expectedOrigin = new URL(httpOrigin).origin
  const url = new URL(urlPath, expectedOrigin)
  if (url.origin !== expectedOrigin) {
    throw new TypeError(`objstore: urlPath origin mismatch — expected ${expectedOrigin}, got ${url.origin}`)
  }
  return url.href
}
export const __test__ = { validateObjstoreUrlPath, isObjectMeta, isSafeNonNegativeInt, MAX_SESSION_RESTART_RETRIES }

export function createObjstoreClient(deps: ObjstoreClientDeps): ObjstoreClient {
  const timeoutMs = deps.requestTimeoutMs ?? 10_000
  const httpOriginParsed = new URL(deps.httpOrigin).origin

  // One transport `acquire()` is held per open workspace session.
  const ownsTransport = deps.transport === undefined
  const transport: SocketTransport = deps.transport ?? createSocketTransport(
    deps.authResolver === undefined
      ? { serverUrl: deps.serverUrl }
      : { serverUrl: deps.serverUrl, authResolver: deps.authResolver },
  )
  let clientClosed = false

  const sessionsByTag = new Map<string, SessionState>()
  const acquiresByTag = new Map<string, AcquireHandle>()

  // Shared across sessions; predicates match on `workspaceTag`.
  const waiters: Array<{ predicate: (m: WireMessage) => boolean; resolve: (m: WireMessage) => void; reject: (err: Error) => void }> = []

  function noteVersion(state: SessionState, tag: string, incarnation: string, version: number): void {
    const prev = state.seenVersions.get(tag)
    if (!prev || prev.incarnation !== incarnation || version > prev.version) {
      state.seenVersions.set(tag, { incarnation, version })
    }
  }

  function makeConnectedDeferred(state: Partial<SessionState>): void {
    state.connectedPromise = new Promise<void>((resolve, reject) => {
      state.resolveConnected = resolve
      state.rejectConnected = reject
    })
    // Not every path awaits it; don't report rejections as unhandled.
    state.connectedPromise.catch(() => {})
  }

  function makeListedDeferred(state: Partial<SessionState>): void {
    state.listedPromise = new Promise<void>((resolve, reject) => {
      state.resolveListed = resolve
      state.rejectListed = reject
    })
    state.listedPromise.catch(() => {})
  }

  // Defense-in-depth: no key material left in our wrappers after close.
  function wipeKeys(state: SessionState): void {
    try { state.contentKey.fill(0) } catch {}
    try { state.tagKey.fill(0) } catch {}
  }

  // Unblock anything still awaiting the session's gates.
  function rejectGates(state: SessionState, message: string): void {
    try { state.rejectConnected(new Error(message)) } catch {}
    try { state.rejectListed(new Error(message)) } catch {}
  }

  // Replace the inventory with a subscribe snapshot (advancing the rollback
  // watermark) and, on re-seeds, emit the put/delete events it implies.
  function seedInventory(state: SessionState, resources: ObjectMeta[]): void {
    const previous = new Map(state.inventory)
    const notifyChanges = state.inventorySeeded
    state.inventorySeeded = true
    state.inventory.clear()
    for (const m of resources) {
      // Overlapping subscription queries can finish out of order. Keep
      // newer metadata already received for this incarnation, including
      // through a broadcast or an earlier row in this snapshot.
      const known = state.inventory.get(m.resourceTag) ?? previous.get(m.resourceTag)
      const current = known?.incarnation === m.incarnation && known.version >= m.version
        ? known
        : { version: m.version, incarnation: m.incarnation, contentLength: m.contentLength }
      state.inventory.set(m.resourceTag, current)
      noteVersion(state, m.resourceTag, current.incarnation, current.version)
    }
    state.resolveListed()
    if (!notifyChanges) return
    // Presence listens to put/delete events, so reconnect-only changes
    // must reach those consumers as well as the list() cache.
    for (const [resourceTag, old] of previous) {
      const current = state.inventory.get(resourceTag)
      if (current?.incarnation === old.incarnation) continue
      // Recreation starts at v1; consumers must forget the old lineage's
      // version before processing the put below, just as for live deletes.
      if (!current) state.seenVersions.delete(resourceTag)
      for (const h of state.deletedHandlers) { try { h({ resourceTag, version: old.version }) } catch {} }
    }
    for (const [resourceTag, current] of state.inventory) {
      const old = previous.get(resourceTag)
      if (old?.version === current.version && old.incarnation === current.incarnation) continue
      const event = { resourceTag, version: current.version, incarnation: current.incarnation, contentLength: current.contentLength }
      for (const h of state.putHandlers) { try { h(event) } catch {} }
    }
  }

  // Malformed rows are dropped, not fatal.
  function parseResources(raw: unknown): ObjectMeta[] {
    if (!Array.isArray(raw)) return []
    const out: ObjectMeta[] = []
    for (const entry of raw) {
      if (isObjectMeta(entry as WireMessage | undefined)) out.push(toObjectMeta(entry as WireMessage))
    }
    return out
  }

  function awaitListed(state: SessionState): Promise<void> {
    let t: ReturnType<typeof setTimeout>
    return new Promise<void>((resolve, reject) => {
      t = setTimeout(() => reject(new Error(`objstore: inventory not seeded (no subscribe ack) after ${timeoutMs}ms`)), timeoutMs)
      state.listedPromise.then(resolve, reject)
    }).finally(() => clearTimeout(t))
  }

  // Sends `msg` and waits for the reply. Earlier frames aren't kept: one that
  // matches answered a request that already timed out.
  function request(msg: object, predicate: (m: WireMessage) => boolean): Promise<WireMessage> {
    return new Promise((resolve, reject) => {
      const w: typeof waiters[number] = {
        predicate,
        resolve: () => {},
        reject: (err) => {
          clearTimeout(t)
          const idx = waiters.indexOf(w)
          if (idx >= 0) waiters.splice(idx, 1)
          reject(err)
        },
      }
      const t = setTimeout(() => w.reject(new Error(`objstore: response timeout after ${timeoutMs}ms`)), timeoutMs)
      w.resolve = (m) => { clearTimeout(t); resolve(m) }
      waiters.push(w)
      if (!transport.send(msg)) w.reject(new Error('objstore: socket not open'))
    })
  }

  // So in-flight requests fail fast instead of waiting out the timeout.
  function failPendingWaiters(reason: string): void {
    for (const w of waiters.splice(0)) {
      try { w.reject(new Error(`objstore: ${reason}`)) } catch {}
    }
  }

  // MUST REMAIN SYNCHRONOUS: handlers and waiters run in wire order.
  function onTransportMessage(msg: WireMessage): void {
    // Consume reconnect snapshots in wire order before later broadcasts.
    // The token remains the fallback for an ack preceding session creation.
    if (msg.type === 'workspace-subscribed' && typeof msg.workspaceTag === 'string') {
      const state = sessionsByTag.get(msg.workspaceTag)
      if (state && Array.isArray(msg['resources'])) seedInventory(state, parseResources(msg['resources']))
      return
    }
    if (msg.type === 'objstore-put' && typeof msg.workspaceTag === 'string' && isObjectMeta(msg)) {
      const state = sessionsByTag.get(msg.workspaceTag)
      if (!state) return
      const meta = toObjectMeta(msg)
      const current = state.inventory.get(meta.resourceTag)
      // A subscription snapshot can already include a later commit than
      // a broadcast buffered during its lookup. Do not replay an older
      // version over that snapshot (or a newer PUT response).
      if (current?.incarnation === meta.incarnation && current.version > meta.version) return
      noteVersion(state, meta.resourceTag, meta.incarnation, meta.version)
      state.inventory.set(meta.resourceTag, { version: meta.version, incarnation: meta.incarnation, contentLength: meta.contentLength })
      const putEvent = { resourceTag: meta.resourceTag, version: meta.version, incarnation: meta.incarnation, contentLength: meta.contentLength }
      for (const h of state.putHandlers) { try { h(putEvent) } catch {} }
      return
    }
    if (msg.type === 'objstore-deleted' && typeof msg.workspaceTag === 'string' && typeof msg.resourceTag === 'string' && typeof msg['version'] === 'number') {
      const state = sessionsByTag.get(msg.workspaceTag)
      if (!state) return
      const tag = msg.resourceTag
      const version = msg['version']
      // A tombstone may arrive after a snapshot/put of a new incarnation,
      // including after waiting in the subscription's broadcast buffer.
      // Missing incarnation retains compatibility with older relays.
      const incarnation = msg['incarnation']
      if (incarnation !== undefined) {
        if (typeof incarnation !== 'string' || incarnation.length === 0) return
        const current = state.inventory.get(tag) ?? state.seenVersions.get(tag)
        if (current && (incarnation !== current.incarnation || current.version > version)) return
        // With no current row, still deliver an echo after our own delete
        // acknowledgment has cleared the inventory and rollback watermark.
      }
      // The next PUT starts a new lineage at v1: not a rollback.
      state.seenVersions.delete(tag)
      state.inventory.delete(tag)
      const ev = { resourceTag: tag, version }
      for (const h of state.deletedHandlers) { try { h(ev) } catch {} }
      return
    }

    // First matching waiter wins; the rest are triage-sync's frames or late replies.
    for (let i = 0; i < waiters.length; i++) {
      if (waiters[i]!.predicate(msg)) {
        const w = waiters[i]!
        waiters.splice(i, 1)
        w.resolve(msg)
        return
      }
    }
  }

  function onTransportConnected(): void {
    for (const state of sessionsByTag.values()) {
      if (state.closed || state.connected) continue
      state.connected = true
      state.resolveConnected()
    }
  }

  function onTransportDisconnected(reason: string): void {
    failPendingWaiters(reason)
    for (const state of sessionsByTag.values()) {
      if (state.closed || !state.connected) continue
      state.connected = false
      makeConnectedDeferred(state)
    }
  }

  const consumerHandle: ConsumerHandle = transport.addConsumer({
    onMessage: onTransportMessage,
    onConnected: onTransportConnected,
    onDisconnected: onTransportDisconnected,
  })

  const buildObjstoreUrl = (urlPath: string) => validateObjstoreUrlPath(urlPath, httpOriginParsed)

  // In SSE mode tokens are minted by POSTing to the resource's own REST
  // route (server-e2e/objstore/rest.ts): independent of the session, so a
  // replica hop can't interrupt it.
  function postMint(workspaceTag: string, resourceTag: string, body: object): Promise<Response> {
    return globalThis.fetch(buildObjstoreUrl(`/api/objstore/${workspaceTag}/${resourceTag}`), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  }

  function requireNonce(): string {
    const nonce = transport.getNonce()
    if (!nonce) throw new Error('objstore: socket not open')
    return nonce
  }

  // Signs again when a new challenge arrives meanwhile: the server drops a
  // frame signed for the old one without a reply.
  async function signForSocket(sign: (nonce: string) => Promise<string>): Promise<string> {
    while (true) {
      const nonce = requireNonce()
      const signature = await sign(nonce)
      if (transport.getNonce() === nonce) return signature
    }
  }

  // REST mint in SSE mode, else the WS handshake. A REST `unauthorized`
  // (operator gate, or stale ts / replay) falls back to WS: nonce-bound,
  // and it runs the operator auth flow.
  function restOrWs<T extends { kind: string }>(rest: () => Promise<T>, ws: () => Promise<T>): Promise<T> {
    if (!transport.isSse()) return ws()
    return rest().then((outcome) => outcome.kind === 'unauthorized' ? ws() : outcome)
  }

  type PutBeginOutcome =
    | { kind: 'token'; urlPath: string; token: string }
    | { kind: 'conflict'; current: { version: number; incarnation: string } | null }
    | { kind: 'workspace-full' }
    | { kind: 'unauthorized' }

  // On a `gated` reply, runs the operator auth flow and retries once, signed
  // anew: the socket may have been re-challenged behind the prompt.
  async function wsPutBegin(state: SessionState, resourceTag: string, fields: ObjstorePutBeginFields): Promise<PutBeginOutcome> {
    let reply: WireMessage
    let attemptedAuth = false
    while (true) {
      const signature = await signForSocket((nonce) => signObjstorePut(state.signingKey, fields, nonce))
      // Pin on `kind: 'gated'` so the `auth-failed` reply from our own
      // in-flight `authenticate` can't satisfy this predicate.
      reply = await request({ type: 'objstore-put-begin', ...fields, signature }, (m) =>
        m.workspaceTag === state.workspaceTag && m.resourceTag === resourceTag && (
          // Older relays don't echo `contentHash`. Another one's token is for
          // a timed-out attempt, whose ciphertext differs.
          (m.type === 'objstore-put-token' && (m['contentHash'] === undefined || m['contentHash'] === fields.contentHash)) ||
          m.type === 'objstore-put-error' ||
          m.type === 'objstore-conflict' ||
          (m.type === 'unauthorized' && m['kind'] === 'gated')
        ),
      )
      if (reply.type !== 'unauthorized') break
      if (attemptedAuth) break
      attemptedAuth = true
      const authed = await transport.runAuthFlow()
      if (!authed) break
    }
    if (reply.type === 'unauthorized') return { kind: 'unauthorized' }
    if (reply.type === 'objstore-put-error') {
      if (reply['reason'] === 'workspace-full') return { kind: 'workspace-full' }
      throw new Error(`objstore: put-error reason='${String(reply['reason'])}'`)
    }
    if (reply.type === 'objstore-conflict') return { kind: 'conflict', current: parseConflictCurrent(reply) }
    if (typeof reply['urlPath'] !== 'string' || typeof reply['token'] !== 'string') {
      throw new TypeError('objstore: malformed put-token (missing urlPath/token)')
    }
    return { kind: 'token', urlPath: reply['urlPath'], token: reply['token'] }
  }

  async function restPutBegin(state: SessionState, resourceTag: string, fields: ObjstorePutBeginFields, contentHash: string): Promise<PutBeginOutcome> {
    const ts = Date.now()
    const signature = await signObjstorePutBeginRest(state.signingKey, fields, ts)
    const res = await postMint(state.workspaceTag, resourceTag, {
      op: 'put', ts, signature,
      prevVersion: fields.prevVersion, prevIncarnation: fields.prevIncarnation,
      expectedLength: fields.expectedLength, contentHash,
    })
    if (res.status === 401) return { kind: 'unauthorized' }
    if (res.status === 403) return { kind: 'workspace-full' }
    if (res.status === 409) return { kind: 'conflict', current: await parseRestConflict(res) }
    if (!res.ok) throw await restFailure(res, 'REST put-begin')
    let mint: unknown
    try { mint = await res.json() } catch { throw new TypeError('objstore: put-mint JSON parse failed') }
    const m = mint as { urlPath?: unknown; token?: unknown } | null
    if (!m || typeof m !== 'object' || typeof m.urlPath !== 'string' || typeof m.token !== 'string') {
      throw new TypeError('objstore: malformed put-mint (missing urlPath/token)')
    }
    return { kind: 'token', urlPath: m.urlPath, token: m.token }
  }

  // An SSE replica hop re-challenges and rejects in-flight waits; replay `op`
  // (it re-signs). Every op is replay-safe: a put commits only on the REST
  // PUT, and a replayed delete finds the object already gone.
  async function withSessionRestartRetry<T>(state: SessionState, op: () => Promise<T>): Promise<T> {
    // The message `failPendingWaiters` builds from the transport's reason.
    const restartMessage = `objstore: ${SESSION_RESTART_REASON}`
    for (let retries = 0; ; retries++) {
      try {
        return await op()
      } catch (err) {
        if (
          retries < MAX_SESSION_RESTART_RETRIES
          && !state.closed
          && err instanceof Error
          && err.message === restartMessage
        ) {
          continue
        }
        throw err
      }
    }
  }

  function _rawPut(state: SessionState, opts: { resourceTag: string; bytes: Uint8Array; prev: ObjstorePrev }): Promise<RawPutResult> {
    return withSessionRestartRetry(state, () => _rawPutOnce(state, opts))
  }

  async function _rawPutOnce(state: SessionState, opts: { resourceTag: string; bytes: Uint8Array; prev: ObjstorePrev }): Promise<RawPutResult> {
    await state.connectedPromise
    if (state.closed) throw new Error('objstore: session closed')
    const contentHash = await computeContentHash(opts.bytes)
    const fields: ObjstorePutBeginFields = {
      workspaceTag: state.workspaceTag,
      resourceTag: opts.resourceTag,
      prevVersion: opts.prev?.version ?? null,
      prevIncarnation: opts.prev?.incarnation ?? null,
      expectedLength: opts.bytes.byteLength,
      contentHash,
    }
    const outcome = await restOrWs(
      () => restPutBegin(state, opts.resourceTag, fields, contentHash),
      () => wsPutBegin(state, opts.resourceTag, fields),
    )
    if (outcome.kind === 'unauthorized') return { ok: false, reason: 'unauthorized' }
    if (outcome.kind === 'workspace-full') return { ok: false, reason: 'workspace-full' }
    if (outcome.kind === 'conflict') return { ok: false, reason: 'conflict', current: outcome.current }
    const res = await globalThis.fetch(buildObjstoreUrl(outcome.urlPath), {
      method: 'PUT',
      headers: {
        // No `content-length`: browsers forbid setting it; fetch computes it.
        'authorization': `Bearer ${outcome.token}`,
        'content-type': 'application/octet-stream',
      },
      body: opts.bytes as Uint8Array<ArrayBuffer>,
    })
    if (!res.ok) {
      if (res.status === 409 || res.status === 410) {
        // 410 (staging row reaped) has no live version to report.
        const current = res.status === 409 ? await parseRestConflict(res) : null
        return { ok: false, reason: 'conflict', current }
      }
      throw await restFailure(res, 'REST PUT')
    }
    let ack: unknown
    try { ack = await res.json() }
    catch { throw new TypeError('objstore: PUT ack JSON parse failed') }
    // The ack's `version` is relay-controlled and feeds the rollback
    // watermark, so it gets the same safe-integer gate as `isObjectMeta`.
    if (!ack || typeof ack !== 'object'
      || !isSafeNonNegativeInt((ack as { version?: unknown }).version)
      || typeof (ack as { incarnation?: unknown }).incarnation !== 'string'
      || typeof (ack as { contentHash?: unknown }).contentHash !== 'string'
      || !isSafeNonNegativeInt((ack as { contentLength?: unknown }).contentLength)) {
      throw new TypeError('objstore: PUT ack malformed (missing/invalid version/incarnation/contentHash/contentLength)')
    }
    const meta = ack as { version: number; incarnation: string; contentHash: string; contentLength: number }
    // The server must echo exactly what we signed.
    if (meta.contentHash !== contentHash || meta.contentLength !== opts.bytes.byteLength) {
      throw new Error(`objstore: PUT ack mismatch — server returned contentHash=${meta.contentHash.slice(0, 16)}… length=${meta.contentLength}, client signed ${contentHash.slice(0, 16)}… length=${opts.bytes.byteLength}`)
    }
    return { ok: true, meta }
  }

  // `unauthorized` only comes from the REST mint (stale ts / replay).
  type FetchTokenOutcome =
    | { kind: 'token'; urlPath: string; token: string; meta: ObjectMeta }
    | { kind: 'not-found' }
    | { kind: 'unauthorized' }

  let wsFetches = 0
  const wsFetchQueue: Array<() => void> = []
  async function wsFetchToken(state: SessionState, resourceTag: string): Promise<FetchTokenOutcome> {
    if (wsFetches < MAX_WS_FETCHES) wsFetches++
    else await new Promise<void>((resolve) => { wsFetchQueue.push(resolve) })
    try {
      if (state.closed) throw new Error('objstore: session closed')
      return await wsFetchTokenNow(state, resourceTag)
    } finally {
      // The next in line takes over this one's place.
      const next = wsFetchQueue.shift()
      if (next) next()
      else wsFetches--
    }
  }

  async function wsFetchTokenNow(state: SessionState, resourceTag: string): Promise<FetchTokenOutcome> {
    const signature = await signForSocket((nonce) => signObjstoreFetch(state.signingKey, state.workspaceTag, resourceTag, nonce))
    const reply = await request({ type: 'objstore-fetch', workspaceTag: state.workspaceTag, resourceTag, signature }, (m) =>
      m.workspaceTag === state.workspaceTag && m.resourceTag === resourceTag && (
        m.type === 'objstore-fetch-token' ||
        m.type === 'objstore-fetch-not-found'
      ),
    )
    if (reply.type === 'objstore-fetch-not-found') return { kind: 'not-found' }
    if (typeof reply['urlPath'] !== 'string' || typeof reply['token'] !== 'string' || !isObjectMeta(reply)) {
      throw new TypeError('objstore: malformed fetch-token (missing urlPath / token / metadata)')
    }
    return { kind: 'token', urlPath: reply['urlPath'], token: reply['token'], meta: toObjectMeta(reply) }
  }

  async function restFetchToken(state: SessionState, resourceTag: string): Promise<FetchTokenOutcome> {
    const ts = Date.now()
    const signature = await signObjstoreFetchRest(state.signingKey, state.workspaceTag, resourceTag, ts)
    const res = await postMint(state.workspaceTag, resourceTag, { op: 'fetch', ts, signature })
    if (res.status === 404) return { kind: 'not-found' }
    if (res.status === 401) return { kind: 'unauthorized' }
    if (!res.ok) throw await restFailure(res, 'REST fetch-mint')
    let mint: unknown
    try { mint = await res.json() } catch { throw new TypeError('objstore: fetch-mint JSON parse failed') }
    const m = mint as WireMessage | null
    if (!m || typeof m !== 'object' || typeof m['urlPath'] !== 'string' || typeof m['token'] !== 'string' || !isObjectMeta(m)) {
      throw new TypeError('objstore: malformed fetch-mint (missing urlPath / token / metadata)')
    }
    return { kind: 'token', urlPath: m['urlPath'], token: m['token'], meta: toObjectMeta(m) }
  }

  async function _rawFetch(state: SessionState, resourceTag: string): Promise<{ bytes: Uint8Array; meta: ObjectMeta } | null> {
    for (let attempt = 0; attempt < REST_RACE_MAX_ATTEMPTS; attempt++) {
      const r = await withSessionRestartRetry(state, () => _rawFetchOnce(state, resourceTag))
      if (r.kind === 'ok') return r.value
      if (r.kind === 'not-found') return null
      // Backoff 25, 50, 100, 200, 400 ms before re-minting.
      if (attempt + 1 < REST_RACE_MAX_ATTEMPTS) {
        const delay = Math.min(REST_RACE_BACKOFF_CAP_MS, REST_RACE_BACKOFF_BASE_MS * 2 ** attempt)
        await new Promise<void>((resolve) => { setTimeout(resolve, delay) })
      }
    }
    return null
  }

  async function _rawFetchOnce(state: SessionState, resourceTag: string): Promise<
    | { kind: 'ok'; value: { bytes: Uint8Array; meta: ObjectMeta } }
    | { kind: 'not-found' }
    | { kind: 'retry' }
  > {
    await state.connectedPromise
    if (state.closed) throw new Error('objstore: session closed')
    const tok = await restOrWs(
      () => restFetchToken(state, resourceTag),
      () => wsFetchToken(state, resourceTag),
    )
    if (tok.kind === 'not-found') return { kind: 'not-found' }
    if (tok.kind === 'unauthorized') throw new Error('objstore: fetch-mint unauthorized')
    const meta = tok.meta
    const res = await globalThis.fetch(buildObjstoreUrl(tok.urlPath), {
      method: 'GET',
      headers: { 'authorization': `Bearer ${tok.token}` },
    })
    if (!res.ok) {
      // Transient races (see REST_RACE_MAX_ATTEMPTS).
      if (res.status === 404 || res.status === 503) return { kind: 'retry' }
      throw await restFailure(res, 'REST GET')
    }
    const bytes = new Uint8Array(await res.arrayBuffer())
    // The writer signed this hash, so a mismatch proves tampering.
    const actualHash = await computeContentHash(bytes)
    if (actualHash !== meta.contentHash) {
      throw new Error(`objstore: contentHash mismatch — expected ${meta.contentHash.slice(0, 16)}…, got ${actualHash.slice(0, 16)}…`)
    }
    return { kind: 'ok', value: { bytes, meta } }
  }

  // `unauthorized` only comes from the REST mint (stale ts / replay):
  // delete has no operator gate.
  type DeleteOutcome =
    | { kind: 'ok'; deletedVersion: number }
    | { kind: 'conflict'; current: { version: number; incarnation: string } | null }
    | { kind: 'not-found' }
    | { kind: 'unauthorized' }

  async function wsDelete(state: SessionState, fields: ObjstoreDeleteFields): Promise<DeleteOutcome> {
    const signature = await signForSocket((nonce) => signObjstoreDelete(state.signingKey, fields, nonce))
    const reply = await request({ type: 'objstore-delete', ...fields, signature }, (m) =>
      m.workspaceTag === state.workspaceTag && m.resourceTag === fields.resourceTag && (
        m.type === 'objstore-deleted-ack' ||
        m.type === 'objstore-delete-error' ||
        m.type === 'objstore-conflict'
      ),
    )
    if (reply.type === 'objstore-deleted-ack') {
      if (typeof reply['deletedVersion'] !== 'number') throw new TypeError('objstore: malformed deleted-ack (deletedVersion not a number)')
      return { kind: 'ok', deletedVersion: reply['deletedVersion'] }
    }
    if (reply.type === 'objstore-conflict') return { kind: 'conflict', current: parseConflictCurrent(reply) }
    if (reply['reason'] === 'not-found') return { kind: 'not-found' }
    throw new Error(`objstore: delete-error reason='${String(reply['reason'])}'`)
  }

  async function restDelete(state: SessionState, resourceTag: string, fields: ObjstoreDeleteFields): Promise<DeleteOutcome> {
    const ts = Date.now()
    const signature = await signObjstoreDeleteRest(state.signingKey, fields, ts)
    const res = await postMint(state.workspaceTag, resourceTag, { op: 'delete', ts, signature, prevVersion: fields.prevVersion, prevIncarnation: fields.prevIncarnation })
    if (res.status === 401) return { kind: 'unauthorized' }
    if (res.status === 404) return { kind: 'not-found' }
    if (res.status === 409) return { kind: 'conflict', current: await parseRestConflict(res) }
    if (!res.ok) throw await restFailure(res, 'REST delete')
    let ack: unknown
    try { ack = await res.json() } catch { throw new TypeError('objstore: delete-ack JSON parse failed') }
    if (!ack || typeof ack !== 'object' || typeof (ack as { deletedVersion?: unknown }).deletedVersion !== 'number') {
      throw new TypeError('objstore: malformed delete-ack (deletedVersion not a number)')
    }
    return { kind: 'ok', deletedVersion: (ack as { deletedVersion: number }).deletedVersion }
  }

  function _rawDelete(state: SessionState, resourceTag: string, prev: ObjstorePrev): Promise<RawDeleteResult> {
    return withSessionRestartRetry(state, () => _rawDeleteOnce(state, resourceTag, prev))
  }

  async function _rawDeleteOnce(state: SessionState, resourceTag: string, prev: ObjstorePrev): Promise<RawDeleteResult> {
    await state.connectedPromise
    if (state.closed) throw new Error('objstore: session closed')
    const fields: ObjstoreDeleteFields = { workspaceTag: state.workspaceTag, resourceTag, prevVersion: prev?.version ?? null, prevIncarnation: prev?.incarnation ?? null }
    const outcome = await restOrWs(
      () => restDelete(state, resourceTag, fields),
      () => wsDelete(state, fields),
    )
    if (outcome.kind === 'ok') return { ok: true, deletedVersion: outcome.deletedVersion }
    if (outcome.kind === 'conflict') return { ok: false, reason: 'conflict', current: outcome.current }
    if (outcome.kind === 'not-found') return { ok: false, reason: 'not-found' }
    // Unreachable: the WS fallback never returns 'unauthorized'.
    throw new Error('objstore: delete unauthorized')
  }

  // The PUT signature is valid for every historical version, so without this
  // watermark a relay could serve a stale-but-signed copy. Scoped to the
  // incarnation so a delete + recreate (restarting at v1) still reads.
  function assertFreshOrLater(state: SessionState, tag: string, incarnation: string, version: number): void {
    const last = state.seenVersions.get(tag)
    if (last && last.incarnation === incarnation && version < last.version) {
      throw new Error(`objstore: version-rollback rejected — fetched v${version} for an incarnation we've already seen at v${last.version}`)
    }
  }

  async function openWorkspace(keys: ObjstoreKeys, subscription: WorkspaceSubscription): Promise<ObjstoreSession> {
    if (clientClosed) throw new Error('objstore: client closed')
    if (!subscription || typeof subscription.workspaceId !== 'string') {
      throw new Error('objstore: openWorkspace requires a WorkspaceSubscription (triageSync.ensureSubscription) — the client must not open a session for a tag with no backing sync subscribe')
    }
    const workspaceTag = keys.workspaceTag
    if (subscription.workspaceTag != null && subscription.workspaceTag !== workspaceTag) {
      throw new Error('objstore: openWorkspace — WorkspaceSubscription is for a different workspace than these keys')
    }
    if (sessionsByTag.has(workspaceTag)) {
      throw new Error(`objstore: workspace ${workspaceTag.slice(0, 8)}… is already open on this client`)
    }
    // Private key copies: `close()` wipes them, and callers reuse `keys`.
    const state: Partial<SessionState> = {
      workspaceTag,
      signingKey: keys.signingKey,
      contentKey: new Uint8Array(keys.contentKey),
      tagKey: new Uint8Array(keys.tagKey),
      putHandlers: new Set(),
      deletedHandlers: new Set(),
      seenVersions: new Map(),
      inventory: new Map(),
      inventorySeeded: false,
      connected: false,
      closed: false,
    }
    makeConnectedDeferred(state)
    makeListedDeferred(state)
    sessionsByTag.set(workspaceTag, state as SessionState)
    const full = state as SessionState

    // A snapshot that never arrives just leaves `list()` to time out.
    void (async () => {
      let rows: readonly unknown[]
      try { rows = await subscription.resources } catch { return }
      if (!full.closed && !full.inventorySeeded) seedInventory(full, parseResources(rows))
    })()

    const acquireHandle = transport.acquire()
    acquiresByTag.set(workspaceTag, acquireHandle)

    // `onConnected` isn't replayed for an already-live socket.
    if (transport.getNonce()) {
      full.connected = true
      full.resolveConnected()
    }

    let openTimeout: ReturnType<typeof setTimeout> | undefined
    try {
      await new Promise<void>((resolve, reject) => {
        openTimeout = setTimeout(() => {
          reject(new Error(`objstore: connect timeout after ${timeoutMs}ms`))
        }, timeoutMs)
        full.connectedPromise.then(resolve, reject)
      })
    } catch (err) {
      clearTimeout(openTimeout)
      // Roll back so a retried openWorkspace works.
      sessionsByTag.delete(workspaceTag)
      acquiresByTag.delete(workspaceTag)
      full.closed = true
      wipeKeys(full)
      acquireHandle.release()
      throw err
    }
    clearTimeout(openTimeout)

    async function rawPutAndMap(resourceTag: string, ciphertext: Uint8Array, prev: ObjstorePrev): Promise<PutResult> {
      const raw = await _rawPut(full, { resourceTag, bytes: ciphertext, prev })
      if (raw.ok) {
        // A `prev: null` success created a fresh row, possibly over a deleted
        // incarnation whose broadcast we missed: restart the watermark.
        if (prev == null) full.seenVersions.delete(resourceTag)
        noteVersion(full, resourceTag, raw.meta.incarnation, raw.meta.version)
        full.inventory.set(resourceTag, { version: raw.meta.version, incarnation: raw.meta.incarnation, contentLength: raw.meta.contentLength })
        return { ok: true, meta: { version: raw.meta.version, incarnation: raw.meta.incarnation, contentLength: raw.meta.contentLength } }
      }
      if (raw.reason === 'workspace-full') return { ok: false, reason: 'workspace-full' }
      if (raw.reason === 'unauthorized') return { ok: false, reason: 'unauthorized' }
      if (raw.current) noteVersion(full, resourceTag, raw.current.incarnation, raw.current.version)
      return { ok: false, reason: 'conflict', current: raw.current }
    }

    async function put(opts: { fileName: string; content: Uint8Array; prev: ObjstorePrev }): Promise<PutResult> {
      const resourceTag = await computeResourceTag(full.tagKey, opts.fileName)
      const ciphertext = encryptObjstorePayload(full.contentKey, opts.fileName, opts.content, workspaceTag, resourceTag)
      return await rawPutAndMap(resourceTag, ciphertext, opts.prev)
    }

    async function fetch(fileName: string): Promise<FetchResult | null> {
      const resourceTag = await computeResourceTag(full.tagKey, fileName)
      const raw = await _rawFetch(full, resourceTag)
      if (!raw) return null
      assertFreshOrLater(full, resourceTag, raw.meta.incarnation, raw.meta.version)
      const { fileName: decoded, content } = decryptObjstorePayload(full.contentKey, raw.bytes, workspaceTag, resourceTag)
      if (decoded !== fileName) {
        throw new Error(`objstore: fileName-binding mismatch — requested '${fileName}', payload encoded '${decoded}'`)
      }
      noteVersion(full, resourceTag, raw.meta.incarnation, raw.meta.version)
      return { content, version: raw.meta.version, incarnation: raw.meta.incarnation }
    }

    async function fetchByTag(resourceTag: string): Promise<FetchByTagResult | null> {
      const raw = await _rawFetch(full, resourceTag)
      if (!raw) return null
      assertFreshOrLater(full, resourceTag, raw.meta.incarnation, raw.meta.version)
      const { fileName: embeddedName, content } = decryptObjstorePayload(full.contentKey, raw.bytes, workspaceTag, resourceTag)
      const expectedReport = await computeResourceTag(full.tagKey, embeddedName)
      if (expectedReport === resourceTag) {
        noteVersion(full, resourceTag, raw.meta.incarnation, raw.meta.version)
        return { kind: 'report', fileName: embeddedName, content, version: raw.meta.version, incarnation: raw.meta.incarnation }
      }
      const expectedBundle = await computeBundleResourceTag(full.tagKey, embeddedName)
      if (expectedBundle === resourceTag) {
        const { name, content: bundleContent } = unwrapBundleContent(content)
        noteVersion(full, resourceTag, raw.meta.incarnation, raw.meta.version)
        return { kind: 'bundle', integrity: embeddedName, name, content: bundleContent, version: raw.meta.version, incarnation: raw.meta.incarnation }
      }
      throw new Error('objstore: fetchByTag — decrypted name does not derive back to the requested resourceTag under either the report or bundle tag scheme (relay or workspace member produced a non-round-trippable tag-name pair)')
    }

    async function rawDeleteAndMap(resourceTag: string, prev: ObjstorePrev): Promise<DeleteResult> {
      const raw = await _rawDelete(full, resourceTag, prev)
      if (raw.ok) {
        full.seenVersions.delete(resourceTag)
        full.inventory.delete(resourceTag)
        return raw
      }
      if (raw.reason === 'not-found') return { ok: false, reason: 'not-found' }
      if (raw.current) noteVersion(full, resourceTag, raw.current.incarnation, raw.current.version)
      return { ok: false, reason: 'conflict', current: raw.current }
    }

    async function deleteByName(fileName: string, prev: ObjstorePrev): Promise<DeleteResult> {
      const resourceTag = await computeResourceTag(full.tagKey, fileName)
      return await rawDeleteAndMap(resourceTag, prev)
    }

    async function list(): Promise<Listing[]> {
      await awaitListed(full)
      if (full.closed) throw new Error('objstore: session closed')
      return [...full.inventory.entries()].map(([resourceTag, m]) => ({
        resourceTag, version: m.version, incarnation: m.incarnation, contentLength: m.contentLength,
      }))
    }

    async function putBundle(opts: { integrity: string; name: string; content: Uint8Array; prev: ObjstorePrev }): Promise<PutResult> {
      const resourceTag = await computeBundleResourceTag(full.tagKey, opts.integrity)
      const wrapped = wrapBundleContent(opts.name, opts.content)
      const ciphertext = encryptObjstorePayload(full.contentKey, opts.integrity, wrapped, workspaceTag, resourceTag)
      return await rawPutAndMap(resourceTag, ciphertext, opts.prev)
    }

    async function fetchBundle(integrity: string): Promise<FetchBundleResult | null> {
      const resourceTag = await computeBundleResourceTag(full.tagKey, integrity)
      const raw = await _rawFetch(full, resourceTag)
      if (!raw) return null
      assertFreshOrLater(full, resourceTag, raw.meta.incarnation, raw.meta.version)
      const { fileName: decoded, content: wrapped } = decryptObjstorePayload(full.contentKey, raw.bytes, workspaceTag, resourceTag)
      if (decoded !== integrity) {
        throw new Error(`objstore: bundle-integrity binding mismatch — requested '${integrity}', payload encoded '${decoded}'`)
      }
      const { name, content } = unwrapBundleContent(wrapped)
      noteVersion(full, resourceTag, raw.meta.incarnation, raw.meta.version)
      return { name, content, version: raw.meta.version, incarnation: raw.meta.incarnation }
    }

    async function deleteBundle(integrity: string, prev: ObjstorePrev): Promise<DeleteResult> {
      const resourceTag = await computeBundleResourceTag(full.tagKey, integrity)
      return await rawDeleteAndMap(resourceTag, prev)
    }

    return {
      put,
      fetch,
      fetchByTag,
      delete: deleteByName,
      list,
      putBundle,
      fetchBundle,
      deleteBundle,
      onPut(handler) { full.putHandlers.add(handler); return () => { full.putHandlers.delete(handler) } },
      onDeleted(handler) { full.deletedHandlers.add(handler); return () => { full.deletedHandlers.delete(handler) } },
      close() {
        if (full.closed) return
        full.closed = true
        // Later broadcasts for this tag are dropped (no session to route to).
        sessionsByTag.delete(workspaceTag)
        wipeKeys(full)
        rejectGates(full, 'objstore: session closed')
        const handle = acquiresByTag.get(workspaceTag)
        acquiresByTag.delete(workspaceTag)
        handle?.release()
      },
    }
  }

  function close(): void {
    if (clientClosed) return
    clientClosed = true
    for (const state of sessionsByTag.values()) {
      state.closed = true
      wipeKeys(state)
      rejectGates(state, 'objstore: client closed')
    }
    sessionsByTag.clear()
    for (const handle of acquiresByTag.values()) handle.release()
    acquiresByTag.clear()
    consumerHandle.remove()
    if (ownsTransport) transport.close()
  }

  return { openWorkspace, close }
}

type RawPutResult =
  | { ok: true; meta: { version: number; incarnation: string; contentHash: string; contentLength: number } }
  | { ok: false; reason: 'conflict'; current: { version: number; incarnation: string } | null }
  | { ok: false; reason: 'workspace-full' }
  | { ok: false; reason: 'unauthorized' }

type RawDeleteResult =
  | { ok: true; deletedVersion: number }
  | { ok: false; reason: 'conflict'; current: { version: number; incarnation: string } | null }
  | { ok: false; reason: 'not-found' }

async function restFailure(res: Response, label: string): Promise<Error> {
  let body = ''
  try { body = await res.text() } catch {}
  return new Error(`objstore: ${label} failed ${res.status} ${body.slice(0, 200)}`)
}

// The live row from a WS `objstore-conflict` reply, if well-formed.
function parseConflictCurrent(reply: WireMessage): ObjectMeta | null {
  const current = reply['current'] as WireMessage | undefined
  return isObjectMeta(current) ? toObjectMeta(current) : null
}

// The live row from a REST 409 body; null when malformed (relay-controlled,
// and it feeds the rollback watermark).
async function parseRestConflict(res: Response): Promise<{ version: number; incarnation: string } | null> {
  try {
    const body = (await res.json()) as { currentVersion?: unknown; currentIncarnation?: unknown }
    if (isSafeNonNegativeInt(body.currentVersion)
      && typeof body.currentIncarnation === 'string') {
      return { version: body.currentVersion, incarnation: body.currentIncarnation }
    }
  } catch {}
  return null
}

// The trust boundary for every relay-controlled number that feeds the
// rollback watermark (unsigned by the writer): e.g. `1e999` → Infinity
// would make every later fetch look like a rollback.
function isSafeNonNegativeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
}

function isObjectMeta(m: WireMessage | undefined): m is WireMessage {
  if (!m || typeof m !== 'object') return false
  return typeof m['resourceTag'] === 'string'
    && isSafeNonNegativeInt(m['version'])
    && typeof m['incarnation'] === 'string'
    && typeof m['contentHash'] === 'string'
    && isSafeNonNegativeInt(m['contentLength'])
    && typeof m['signature'] === 'string'
}

// Pre-condition: `isObjectMeta(m)`.
function toObjectMeta(m: WireMessage): ObjectMeta {
  return {
    resourceTag: m['resourceTag'] as string,
    version: m['version'] as number,
    incarnation: m['incarnation'] as string,
    contentHash: m['contentHash'] as string,
    contentLength: m['contentLength'] as number,
    signature: m['signature'] as string,
  }
}
