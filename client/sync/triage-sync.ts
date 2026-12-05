import type { State } from '../state.ts'
import { type SyncHostWorkspace, onSyncHostInstalled } from './host.ts'
import { RECOVERABLE_SAVE_ERROR_REASONS } from '../../common/save-error-reason.ts'
import { applyChangeset, changesetEmpty, collectChainConflicts, computeChangeset, rebaseLocalState, statesEqual } from './triage-changeset.ts'
import type { Changeset, Conflict, TriageStateMap } from './triage-changeset.ts'
import { applyHydrationDecisions, applyToReactiveState, effectiveLocalState, hydrateStateFromBaseState } from './triage-state-projection.ts'
import { dropPersistedSession, loadAllSessionsResult, loadPersistedSession, mutateAllSessions, onPersistenceDegraded, persistenceDegraded, prunePersistedSessions, setPersistenceDegraded } from './triage-session-store.ts'
import { type ServerInfo, parseServerInfo } from './server-mode.ts'
import { loadCachedSyncPasswordFromStorage, setCachedSyncPassword } from './sync-auth-cache.ts'
import { type AcquireHandle } from './socket-transport.ts'
import { getSharedTransport, setSharedAuthResolver } from './sync-transport.ts'
import { wsUrlToSaveUrl } from './sse-transport.ts'
import { onProxyAuthRequired, probeProxyAuth, proxyAuthRequired, setProxyAuthRequired } from './proxy-auth-detect.ts'
import {
  type SavePayload,
  buildAad,
  computeRevisionId,
  decryptJson,
  deriveSessionKey,
  deriveSigningKeypair,
  encryptJson,
  signSavePayload,
  signSubscribePayload,
  verifySavePayload,
} from './sync-crypto.ts'

// Re-exported for existing test imports.
export { applyChangeset, mutateAllSessions }

// Late-bound host accessors, set by `onSyncHostInstalled` at the bottom of
// this file; until then the `triageSync` methods are inert.
let state!: State
let listWorkspaces!: () => SyncHostWorkspace[]
let saveTriage!: () => Promise<unknown>
let getSecureItem!: (key: string) => string | null
let setSecureItem!: (key: string, value: string) => Promise<void>

// Triage sync: per-workspace changesets on a signed, encrypted revision
// chain. `notify()`, called at the tail of saveTriage, is the only mutation
// hook. Each session holds `baseState` (last server-acknowledged) and
// `localState` (base + unsynced edits); the wire carries only changesets,
// `{ id: entry | null }` with null dropping the id.
//
//   → workspace-save       { workspaceTag, base, keyframe?, nonce, ciphertext, signature }
//   → workspace-subscribe  { workspaceTag, from, signature }
//   ← workspace-subscribed { workspaceTag }  (only now do broadcasts reach us)
//   ← workspace-save-ack   { workspaceTag, base, id }
//   ← workspace-state      { workspaceTag, revisions: [{ base, id, keyframe, nonce, ciphertext, signature }] }
//
// `workspaceTag` is the Ed25519 public key derived from the workspace's key
// and id; only key holders can sign saves. A signed `keyframe` save carries
// full state and roots `from=null` catch-ups. One request is in flight per
// session; every ack or chain rebases the unsynced overlay onto the new base,
// and a chain arriving with a save pending re-sends it against the new base.

// ─────────── types ───────────

type PendingSave = {
  base: string | null
  id: string
  changeset: Changeset
  keyframe: boolean
}

// One workspace's per-tab sync state. All session mutations happen
// on the singleton entries in the `sessions` map; handlers that
// await across boundaries `sessionIsLive(session)` before mutating
// world state.
type Session = {
  workspaceId: string
  workspaceTag: string | null
  signingKey: CryptoKey | null
  verifyingKey: Uint8Array<ArrayBuffer> | null
  ids: Set<string>
  baseRevision: string | null
  // IDs authenticated and incorporated into this base, including complete
  // catch-ups and our acknowledged saves. Delayed duplicates have no protocol
  // expiry, so retain them through reconnects; resetting the base or closing
  // the workspace releases them. Only IDs are retained, never revision bodies.
  appliedRevisions: Set<string>
  baseState: TriageStateMap
  // Distinguishes an acknowledged empty baseline from a first-time sync.
  // Keep this knowledge when recovery resets the revision cursor.
  hasBase: boolean
  savesSinceKeyframe: number
  localState: TriageStateMap
  pending: PendingSave | null
  pendingSave: boolean
  key: Uint8Array<ArrayBuffer> | null
  encrypting: boolean
  receiving: boolean
  generation: number
  subscribed: boolean
  subscribeAcked: boolean
  resyncAttempted: boolean
  // One full-state-push reset per recovery cycle after a `stale-base` error
  // whose catch-up failed to clear `pending`; the next one is terminal.
  // Re-armed on ack, applied chains and reconnects, NOT by `dismissError`
  // (bounds a hostile relay's amplification).
  staleResetAttempted: boolean
  consecutiveFailures: number
  error: string | null
  keyDerivationGen?: number
  // Retries a save shed with `busy`: an idle client would otherwise never
  // flush the re-armed `pendingSave`.
  busyRetryTimer: ReturnType<typeof setTimeout> | null
  // `ensureSubscription` callers awaiting the objstore inventory of the NEXT
  // `workspace-subscribed` ack (always fresh: a peer may have changed it).
  objstoreResourceWaiters: Array<(rows: object[]) => void>
}

type StatusListener = (status: SyncStatus) => void

// 'attach': a report joined a workspace whose chain has triage for it.
// 'chain': a received chain disagrees with the user's unsynced overlay.
export type ConflictResolverContext = 'attach' | 'chain'
type ConflictResolver = (
  conflicts: Conflict[],
  baseState: TriageStateMap,
  context: ConflictResolverContext,
) => Promise<{ [key: string]: 'local' | 'imported' } | null | undefined>

// Prompts for the operator password the server requires before a new
// workspace's first save. `retry`: the previous password was wrong. A null
// result cancels, leaving `pendingSave` armed for the next edit or retry.
export type AuthenticationResolver = (context: { retry: boolean }) => Promise<string | null | undefined>

export type SyncStatus = 'off' | 'offline' | 'connecting' | 'online' | 'error'

// Incoming wire fields are unknown until narrowed.
type WireRevision = {
  base?: unknown
  id?: unknown
  keyframe?: unknown
  nonce?: unknown
  ciphertext?: unknown
  signature?: unknown
}
type WireMessage = {
  type?: unknown
  workspaceTag?: unknown
  base?: unknown
  id?: unknown
  nonce?: unknown
  revisions?: unknown
  reason?: unknown
  // `unauthorized`: 'gated' (blocked first action) or 'auth-failed'.
  kind?: unknown
  resourceTag?: unknown
  // `workspace-subscribed`: the objstore inventory, opaque here.
  resources?: unknown
}

export type SessionInfo = {
  workspaceId: string
  workspaceTag: string | null
  baseRevision: string | null
  pending: { base: string | null, keyframe: boolean } | null
  pendingSave: boolean
  keyReady: boolean
  encrypting: boolean
  tracked: number
  savesSinceKeyframe: number
  error: string | null
}

// Only removed at load: the URL is no longer persisted.
const LEGACY_URL_KEY = 'deepview.triageSyncUrl'
// The user's persisted on/off toggle, default on.
const USER_ENABLED_KEY = 'deepview.sync.userEnabled'
const SESSION_ID_RE = /^\d+$/u

let redraw: () => void = () => {}

// Null: no dialog, local wins.
let hydrationConflictResolver: ConflictResolver | null = null

let serverUrl = ''
let userEnabled = true
// Set by the sidebar while its status button is hidden; not persisted.
let forcedOff = false

// The socket is shared with objstore and refcounted: this module holds one
// acquire while `isActive()`.
const transport = getSharedTransport()
let transportAcquire: AcquireHandle | null = null

// A keyframe (full state) is sent once this many non-keyframe revisions have
// been applied since the last; `from=null` catch-ups start at the latest one.
let keyframeInterval = 100

// Consecutive encrypt/sign failures before a session reports an error.
const maxConsecutiveFailures = 5

// The `busy` NACK is per-socket backpressure, so a fixed cadence suffices.
let busyRetryDelayMs = 2_000

// Gated on workspace count, not open sessions, so switching workspaces keeps
// the socket warm while deleting the last one releases it.
function isActive(): boolean {
  return userEnabled && !forcedOff && Boolean(serverUrl) && hasWorkspaces()
}

// False until the host installs `listWorkspaces`.
function hasWorkspaces(): boolean {
  try { return listWorkspaces().length > 0 } catch { return false }
}

const statusListeners = new Set<StatusListener>()
// A subscriber registered after the `server-info` frame gets its last value.
type ServerInfoListener = (info: ServerInfo) => void
const serverInfoListeners = new Set<ServerInfoListener>()
let lastServerInfo: ServerInfo | null = null
function handleServerInfoFrame(wire: unknown): void {
  const info = parseServerInfo(wire)
  if (info == null) return
  lastServerInfo = info
  for (const fn of serverInfoListeners) {
    try { fn(info) } catch (err) { console.warn('Triage sync: onServerInfo listener failed:', err) }
  }
}
function currentStatus(): SyncStatus {
  if (!isActive()) return 'off'
  for (const session of sessions.values()) {
    if (session.error) return 'error'
  }
  const sock = transport.getSocket()
  if (!sock || sock.readyState !== WebSocket.OPEN) return 'offline'
  // Only the subscribe ack proves peers' changes will reach us; in SSE mode
  // saves keep succeeding over REST without one.
  for (const session of sessions.values()) {
    if (!session.subscribeAcked) return 'connecting'
  }
  return 'online'
}
let lastEmittedStatus: SyncStatus = 'off'
function emitStatusIfChanged(): void {
  const status = currentStatus()
  if (status === lastEmittedStatus) return
  lastEmittedStatus = status
  // Before the listeners, so the proxy-auth latch matches what they render.
  reconcileProxyAuthWatch(status)
  for (const fn of statusListeners) {
    try { fn(status) } catch (err) { console.warn('Triage sync status listener:', err) }
  }
}

// ─────────── auth-proxy (e.g. Cloudflare Access) detection ───────────
//
// A login proxy redirecting every reconnect looks like a silent outage.
// After the connection stays in trouble for a while, probe the relay origin;
// a hit latches `proxyAuthRequired` (a "reload to sign in" prompt) until the
// connection recovers.
let proxyAuthInitialDelayMs = 6_000
let proxyAuthReprobeMs = 30_000
let proxyAuthProbeTimer: ReturnType<typeof setTimeout> | null = null
let proxyAuthProbeInFlight = false
// Bumped by `cancelProxyAuthProbe`, so a superseded in-flight probe can't
// latch against a connection or endpoint that has moved on.
let proxyAuthProbeGen = 0

function inConnectionTrouble(status: SyncStatus): boolean {
  return status === 'offline' || status === 'connecting'
}

function cancelProxyAuthProbe(): void {
  proxyAuthProbeGen += 1
  if (proxyAuthProbeTimer != null) { clearTimeout(proxyAuthProbeTimer); proxyAuthProbeTimer = null }
}

function armProxyAuthProbe(delayMs: number): void {
  cancelProxyAuthProbe()
  proxyAuthProbeTimer = setTimeout(() => {
    proxyAuthProbeTimer = null
    void runProxyAuthProbe()
  }, delayMs)
  // Node only: the timer alone must not keep the event loop alive.
  proxyAuthProbeTimer.unref?.()
}

async function runProxyAuthProbe(): Promise<void> {
  if (proxyAuthProbeInFlight) return
  if (!isActive() || !inConnectionTrouble(currentStatus())) return
  const gen = proxyAuthProbeGen
  proxyAuthProbeInFlight = true
  let detected = false
  try { detected = await probeProxyAuth(serverUrl) }
  catch { detected = false }
  finally { proxyAuthProbeInFlight = false }
  // Superseded: whoever superseded us owns the latch.
  if (proxyAuthProbeGen !== gen) return
  if (!isActive() || !inConnectionTrouble(currentStatus())) {
    setProxyAuthRequired(false)
    return
  }
  if (detected) {
    // Not re-armed: re-probing would only re-raise the prompt.
    setProxyAuthRequired(true)
    return
  }
  // Re-probe slowly: a proxy session may expire during an unrelated outage.
  armProxyAuthProbe(proxyAuthReprobeMs)
}

function reconcileProxyAuthWatch(status: SyncStatus): void {
  if (inConnectionTrouble(status)) {
    // Once per trouble episode, even while the status flaps.
    if (proxyAuthProbeTimer == null && !proxyAuthProbeInFlight && !proxyAuthRequired()) {
      armProxyAuthProbe(proxyAuthInitialDelayMs)
    }
  } else {
    cancelProxyAuthProbe()
    setProxyAuthRequired(false)
  }
}

// Test-only.
export function setProxyAuthProbeTimings(opts: { initialMs?: number, reprobeMs?: number } = {}): void {
  if (typeof opts.initialMs === 'number' && opts.initialMs >= 0) proxyAuthInitialDelayMs = opts.initialMs
  if (typeof opts.reprobeMs === 'number' && opts.reprobeMs >= 0) proxyAuthReprobeMs = opts.reprobeMs
}
// Non-zero while applying remote state, so its saveTriage isn't sent back.
let suppressNotify = 0
// By workspaceId; inbound messages are routed by `workspaceTag`.
const sessions = new Map<string, Session>()

function getSessionByTag(tag: string): Session | null {
  for (const session of sessions.values()) {
    if (session.workspaceTag === tag) return session
  }
  return null
}

// Handlers must re-check this after every await: a closed session's
// handler would otherwise keep writing for a torn-down workspace.
function sessionIsLive(session: Session): boolean {
  return sessions.get(session.workspaceId) === session
}

// One timer per session. It sends only if the save is still wanted and
// nothing else is in flight.
function armBusyRetry(session: Session): void {
  if (session.busyRetryTimer != null) return
  session.busyRetryTimer = setTimeout(() => {
    session.busyRetryTimer = null
    if (!sessionIsLive(session)) return
    if (session.error || session.pending || !session.pendingSave) return
    session.pendingSave = false
    trySendSave(session)
  }, busyRetryDelayMs)
  session.busyRetryTimer.unref?.()
}

function clearBusyRetry(session: Session): void {
  if (session.busyRetryTimer != null) {
    clearTimeout(session.busyRetryTimer)
    session.busyRetryTimer = null
  }
}

// Zero the raw content key so a heap snapshot after close can't recover it.
function wipeSessionKey(session: Session): void {
  session.appliedRevisions.clear()
  clearBusyRetry(session)
  if (session.key) {
    try { session.key.fill(0) } catch {}
    session.key = null
  }
  session.signingKey = null
  session.verifyingKey = null
  // No further ack is coming: resolve inventory waiters rather than hang.
  for (const w of session.objstoreResourceWaiters.splice(0)) { try { w([]) } catch {} }
}

// ─────────── pure state / changeset helpers ───────────

// Only the workspace's own reports, so each chain syncs its own findings.
function buildWorkspaceIds(workspaceId: string): Set<string> {
  const ids = new Set<string>()
  const ws = listWorkspaces().find((w) => w.id === workspaceId)
  if (!ws) return ids
  const memberFiles = new Set(ws.reports ?? [])
  for (const r of state.reports as Array<{ fileName: string, groups: Array<Array<{ id?: string, _id?: string | number }>> }>) {
    if (!memberFiles.has(r.fileName)) continue
    for (const g of r.groups) {
      for (const f of g) {
        const k = f.id ?? String(f._id)
        if (!SESSION_ID_RE.test(k)) ids.add(k)
      }
    }
  }
  return ids
}

// Hydrates state.* from baseState for ids that just entered scope; callers
// either show the conflicts or let local win.
function refreshSessionIds(session: Session): { conflicts: Conflict[], hydrated: boolean } {
  const newIds = buildWorkspaceIds(session.workspaceId)
  const newlyAdded = [...newIds].filter((id) => !session.ids.has(id))
  const conflicts = newlyAdded.length > 0 ? hydrateStateFromBaseState(session.baseState, newlyAdded) : []
  session.ids = newIds
  return { conflicts, hydrated: newlyAdded.length > 0 }
}

// ─────────── per-workspace session persistence ───────────

// After secure-storage hydrates (e.g. a sibling tab changed the blob). An
// emptied blob leaves the degraded latch alone: only a successful save
// proves a failed write's cause resolved.
function handleSecureStorageHydrated(): void {
  const r = loadAllSessionsResult()
  if (r.kind === 'unknown-version') setPersistenceDegraded(true)
  else if (r.kind === 'v1' || r.kind === 'legacy') setPersistenceDegraded(false)
  // A freshly hydrated password gets one replay attempt on this socket.
  loadCachedSyncPasswordFromStorage()
  transport.resetCachedReplayGuard()
}

function persistSession(target: Session): void {
  if (!target || !serverUrl) return
  // Captured: the server may change before the lock is granted.
  const url = serverUrl
  const generation = target.generation
  const snapshot = {
    serverUrl: url,
    baseRevision: target.baseRevision,
    savesSinceKeyframe: target.savesSinceKeyframe ?? 0,
    baseState: target.baseState,
    ...(target.baseRevision === null && target.hasBase ? { hasBase: true } : {}),
  }
  // Fire-and-forget; Web Locks is FIFO, so the latest state wins.
  mutateAllSessions((all) => {
    if (!sessionIsLive(target) || target.generation !== generation || serverUrl !== url) return false
    all[target.workspaceId] = snapshot
    return undefined
  }).catch((err) => { console.warn('Triage sync: persistSession lock failed:', err) })
}

// Derives the content key and signing keypair from the workspace's current
// private key (re-read, so a retry picks up a re-imported key).
function kickKeyDerivation(session: Session): void {
  const ws = listWorkspaces().find((w) => w.id === session.workspaceId)
  if (!ws) {
    session.error = 'workspace no longer exists'
    emitStatusIfChanged()
    return
  }
  // Only the latest kick may commit, or an older one could pin stale keys.
  const gen = (session.keyDerivationGen ?? 0) + 1
  session.keyDerivationGen = gen
  ;(async () => {
    try {
      const [key, kp] = await Promise.all([
        deriveSessionKey(ws.privateKey),
        deriveSigningKeypair(ws.privateKey, session.workspaceId),
      ])
      if (sessions.get(session.workspaceId) !== session) return
      if (session.keyDerivationGen !== gen) return
      session.key = key
      session.signingKey = kp.privateKey
      session.verifyingKey = kp.publicKey
      session.workspaceTag = kp.publicKeyB64
      if (transport.getSocket()?.readyState !== WebSocket.OPEN) {
        // The first acquire opens the socket.
        applyActive()
        return
      }
      trySendSubscribe(session)
      trySendSave(session)
      emitStatusIfChanged()
    } catch (err) {
      console.warn('Triage sync: key derivation failed:', err)
      // Non-recoverable without keys. Tests match the message prefix.
      if (sessions.get(session.workspaceId) === session && session.keyDerivationGen === gen) {
        session.error = `key derivation failed: ${err instanceof Error ? err.message : String(err)}`
        emitStatusIfChanged()
      }
    }
  })()
}

// ─────────── transport / wire ───────────

function send(msg: unknown): boolean {
  return transport.send(msg as object)
}

// In SSE mode, saves go to the REST save plane (an in-band SSE POST reopens
// the stream), its answer fed through the normal message path. The 401
// new-workspace gate or a transport error falls back in-band, which is
// idempotent: a committed save replays to a duplicate-id ack.
function dispatchSave(session: Session, wireMsg: { [k: string]: unknown }): void {
  if (!transport.isSse()) { send(wireMsg); return }
  const generation = session.generation
  const pending = session.pending
  const isCurrent = (): boolean => sessionIsLive(session) && session.generation === generation && session.pending === pending
  postSaveRest(wireMsg, isCurrent).then((fallBack) => {
    if (fallBack && isCurrent()) send(wireMsg)
    return null
  }).catch(() => { if (isCurrent()) send(wireMsg) })
}

// True when the caller should fall back to the in-band frame.
async function postSaveRest(wireMsg: { [k: string]: unknown }, isCurrent: () => boolean): Promise<boolean> {
  if (!serverUrl) return true
  let url: string
  try { url = wsUrlToSaveUrl(serverUrl) } catch { return true }
  let res: Response
  try {
    res = await globalThis.fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(wireMsg),
      signal: AbortSignal.timeout(30_000),
    })
  } catch { return true }  // offline / network error → in-band (idempotent)
  if (!isCurrent()) return false
  const tag = wireMsg['workspaceTag']
  const base = (wireMsg['base'] ?? null) as string | null
  if (res.status === 401) return true  // new-workspace gate → in-band (runs the auth flow)
  if (res.ok) {
    let body: { id?: unknown } | null = null
    try { body = await res.json() as { id?: unknown } } catch { return true }
    if (!isCurrent()) return false
    if (!body || typeof body.id !== 'string') return true
    onTransportMessage({ type: 'workspace-save-ack', workspaceTag: tag, base, id: body.id }, isCurrent)
    return false
  }
  if (res.status === 409) {
    let body: { revisions?: unknown } | null = null
    try { body = await res.json() as { revisions?: unknown } } catch { return true }
    if (!isCurrent()) return false
    const revisions = body && Array.isArray(body.revisions) ? body.revisions : []
    // State, then the error, as on the WS path. A catch-up that clears
    // `pending` makes the error a no-op; an empty one (chain gone) leads to
    // the one-shot full-state reset.
    onTransportMessage({ type: 'workspace-state', workspaceTag: tag, revisions }, isCurrent)
    onTransportMessage({ type: 'workspace-save-error', workspaceTag: tag, base, reason: 'stale-base' }, isCurrent)
    return false
  }
  if (res.status === 413) {
    onTransportMessage({ type: 'workspace-save-error', workspaceTag: tag, base, reason: 'too-large' }, isCurrent)
    return false
  }
  return true  // 400 / 5xx / unexpected → in-band fallback
}

// Once per session per socket, so broadcasts reach us even with nothing to
// push. `force` re-subscribes from the current base to fetch a gap-filling
// catch-up chain.
function trySendSubscribe(session: Session, force = false): void {
  if (!sessionIsLive(session) || !isActive()) return
  const sock = transport.getSocket()
  if (!sock || sock.readyState !== WebSocket.OPEN) return
  if (!force && session.subscribed) return
  if (!session.signingKey || !session.workspaceTag) return
  // The signature binds the connection's challenge nonce; `onConnected`
  // re-kicks once it arrives.
  const startNonce = transport.getNonce()
  if (startNonce == null) return
  const fromBase = session.baseRevision
  const startSocket = sock
  const signingKey = session.signingKey
  const workspaceTag = session.workspaceTag
  const generation = session.generation
  ;(async () => {
    try {
      const signature = await signSubscribePayload(signingKey, workspaceTag, fromBase, startNonce)
      if (sessions.get(session.workspaceId) !== session) return
      if (session.generation !== generation) return
      // A key rotation nulls the session's keys, not these captured copies.
      if (session.workspaceTag !== workspaceTag) return
      // Signed for the old nonce; `onConnected` re-kicks after a reconnect.
      if (transport.getSocket() !== startSocket || transport.getNonce() !== startNonce) return
      session.subscribed = true
      send({
        type: 'workspace-subscribe',
        workspaceTag,
        from: fromBase,
        signature,
      })
    } catch (err) {
      console.warn('Triage sync: subscribe sign failed:', err)
    }
  })()
}

// A call while a save is encrypting or in flight raises `pendingSave`, which
// that save drains when it completes.
function trySendSave(session: Session): void {
  if (!sessionIsLive(session) || !isActive()) return
  // No auto-retry after an error (e.g. a deterministic `too-large`):
  // recovery is explicit via `dismissError()`.
  if (session.error) return
  if (session.pending || session.encrypting || session.receiving) {
    session.pendingSave = true
    return
  }
  if (!session.key || !session.signingKey || !session.workspaceTag) {
    // Keys aren't derived yet: send once they are.
    session.pendingSave = true
    return
  }
  // Catches membership changes that bypassed the listener.
  refreshSessionIds(session)
  // Before the socket gate, so localState is current even offline.
  session.localState = effectiveLocalState(session.baseState, session.ids)
  const sock = transport.getSocket()
  if (!sock || sock.readyState !== WebSocket.OPEN) return
  // A keyframe diffs against an empty base, so it applies standalone.
  const isKeyframe = (session.savesSinceKeyframe ?? 0) >= keyframeInterval
  const sourceBase: TriageStateMap = isKeyframe ? Object.create(null) : session.baseState
  const changeset = computeChangeset(sourceBase, session.localState)
  // Even an empty keyframe is sent: it heals peers that applied a revision
  // we rejected.
  if (changesetEmpty(changeset) && !isKeyframe) return
  const sentBase = session.baseRevision
  const sessionKey = session.key
  const signingKey = session.signingKey
  const workspaceTag = session.workspaceTag
  const generation = session.generation
  session.encrypting = true
  ;(async () => {
    try {
      const aad = buildAad(workspaceTag, sentBase)
      const { nonce, ciphertext } = await encryptJson(sessionKey, changeset, aad)
      // Signing `keyframe` too stops the server relabeling a revision.
      const payload: SavePayload = {
        publicKeyB64: workspaceTag,
        base: sentBase,
        keyframe: isKeyframe,
        nonceB64: nonce,
        ciphertextB64: ciphertext,
      }
      const signature = await signSavePayload(signingKey, payload)
      // The server echoes this content address in its ack.
      const revisionId = await computeRevisionId(payload)
      // A base that moved during encryption makes the ciphertext stale: requeue.
      if (sessions.get(session.workspaceId) !== session) return
      if (session.generation !== generation) return
      if (session.workspaceTag !== workspaceTag) return
      if (session.baseRevision !== sentBase || session.receiving) {
        session.pendingSave = true
        return
      }
      session.pending = { base: sentBase, id: revisionId, changeset, keyframe: isKeyframe }
      session.pendingSave = false
      const wireMsg: { [k: string]: unknown } = {
        type: 'workspace-save',
        workspaceTag,
        base: sentBase,
        nonce,
        ciphertext,
        signature,
      }
      if (isKeyframe) wireMsg['keyframe'] = true
      dispatchSave(session, wireMsg)
      session.consecutiveFailures = 0
      if (session.error) {
        session.error = null
        emitStatusIfChanged()
      }
    } catch (err) {
      console.warn('Triage sync: encrypt/sign failed:', err)
      // Repeated failures usually mean a corrupt key: stop and report it.
      if (sessionIsLive(session) && session.generation === generation) {
        session.consecutiveFailures = (session.consecutiveFailures ?? 0) + 1
        if (session.consecutiveFailures >= maxConsecutiveFailures) {
          session.error = `encrypt/sign failed: ${err instanceof Error ? err.message : String(err)}`
          emitStatusIfChanged()
        }
      }
    } finally {
      if (sessionIsLive(session) && session.generation === generation) {
        session.encrypting = false
        if (!session.error && session.pendingSave && !session.pending && !session.receiving) {
          session.pendingSave = false
          trySendSave(session)
        }
      }
    }
  })()
}

// Each revision must continue from the current base, verify its signature,
// match its content address and decrypt; the first that fails stops the
// apply (false). Earlier revisions keep their effect, but the cursor never
// passes an unauthenticated one; `handleChain` owns recovery. Verification
// failures make the next save a keyframe, healing peers that applied it.
async function applyChainToBase(session: Session, revisions: WireRevision[], isCurrent: () => boolean, knownRevisions: ReadonlySet<string>): Promise<boolean> {
  for (const rev of revisions) {
    if (!rev || typeof rev !== 'object') continue
    // A re-subscribe's chain may start with revisions already applied.
    if (typeof rev.id === 'string' && (rev.id === session.baseRevision || session.appliedRevisions.has(rev.id) || knownRevisions.has(rev.id))) continue
    // Without a base, a keyframe (full state) is also an entry point.
    const expected = session.baseRevision
    const isKeyframe = rev.keyframe === true
    const ok = expected == null
      ? (rev.base == null || isKeyframe)
      : rev.base === expected
    if (!ok) {
      console.warn(`Triage sync: chain base mismatch (expected ${expected}, got ${rev.base})`)
      return false
    }
    if (typeof rev.signature !== 'string' || typeof rev.nonce !== 'string'
      || typeof rev.ciphertext !== 'string' || typeof rev.id !== 'string') {
      console.warn('Triage sync: revision missing signature/nonce/ciphertext/id; resyncing')
      session.savesSinceKeyframe = keyframeInterval
      return false
    }
    if (!session.workspaceTag || !session.verifyingKey || !session.key) return false
    const revBase = typeof rev.base === 'string' ? rev.base : null
    const payload: SavePayload = {
      publicKeyB64: session.workspaceTag,
      base: revBase,
      keyframe: isKeyframe,
      nonceB64: rev.nonce,
      ciphertextB64: rev.ciphertext,
    }
    const ok2 = await verifySavePayload(
      session.verifyingKey,
      payload,
      rev.signature,
    )
    if (!isCurrent()) return false
    if (!ok2) {
      console.warn('Triage sync: revision signature did not verify; resyncing')
      session.savesSinceKeyframe = keyframeInterval
      return false
    }
    // A mismatched id means the relay relabeled the revision.
    const expectedId = await computeRevisionId(payload)
    if (!isCurrent()) return false
    if (rev.id !== expectedId) {
      console.warn('Triage sync: revision id does not match content hash; resyncing')
      session.savesSinceKeyframe = keyframeInterval
      return false
    }
    let changeset: Changeset
    try {
      const aad = buildAad(session.workspaceTag, revBase)
      changeset = (await decryptJson(session.key, rev.nonce, rev.ciphertext, aad)) as Changeset
    } catch (err) {
      console.warn('Triage sync: decrypt failed; resyncing', err)
      session.savesSinceKeyframe = keyframeInterval
      return false
    }
    if (!isCurrent()) return false
    const applyTo: TriageStateMap = isKeyframe ? Object.create(null) : session.baseState
    session.baseState = applyChangeset(applyTo, changeset ?? {})
    session.baseRevision = rev.id
    session.appliedRevisions.add(rev.id)
    if (session.pending?.id === rev.id) session.pending = null
    if (isKeyframe) session.savesSinceKeyframe = 0
    // Capped: past the threshold the next save is a keyframe anyway.
    else session.savesSinceKeyframe = Math.min((session.savesSinceKeyframe ?? 0) + 1, keyframeInterval)
  }
  return true
}

// Replays the user's overlay (local wins) on the new baseState. The caller
// must capture it BEFORE mutating baseState: computed afterwards it would
// discard every remote change. `decisions` apply the user's 'imported'
// conflict picks.
async function applyOverlayAndPersist(
  session: Session,
  overlay: Changeset,
  conflicts: Conflict[] = [],
  decisions: { [key: string]: 'local' | 'imported' } | null = null,
): Promise<void> {
  if (!sessionIsLive(session)) return
  const generation = session.generation
  session.localState = applyChangeset(session.baseState, overlay)
  suppressNotify++
  try {
    applyToReactiveState(session.localState, session.ids)
    if (decisions && conflicts.length > 0) {
      applyHydrationDecisions(conflicts.filter(({ id }) => session.ids.has(id)), decisions)
      session.localState = effectiveLocalState(session.baseState, session.ids)
    }
    // Before saveTriage's await, narrowing the crash window in which state.*
    // is fresh but the persisted base is stale (replayed as a new save).
    persistSession(session)
    await saveTriage()
  } finally {
    suppressNotify--
  }
  if (!sessionIsLive(session) || session.generation !== generation) return
  // notify() was suppressed: pick up edits made during the await.
  session.localState = effectiveLocalState(session.baseState, session.ids)
  redraw()
  // Other open workspaces sharing a changed finding push it under their tag.
  for (const other of sessions.values()) {
    if (other !== session) trySendSave(other)
  }
}

// Refreshes `session.localState` and returns the overlay (state.* minus
// baseState). Call before mutating baseState.
function captureOverlay(session: Session): Changeset {
  refreshSessionIds(session)
  session.localState = effectiveLocalState(session.baseState, session.ids)
  return computeChangeset(session.baseState, session.localState)
}

async function handleAck(session: Session, msg: WireMessage): Promise<void> {
  const generation = session.generation
  // Fold the acknowledged pending changeset into baseState.
  if (
    session.pending
    && msg.base === session.pending.base
    && typeof msg.id === 'string' && msg.id === session.pending.id
  ) {
    // Also catches edits made after the pending save was sent.
    captureOverlay(session)
    const local = session.localState
    const applyTo: TriageStateMap = session.pending.keyframe ? Object.create(null) : session.baseState
    session.baseState = applyChangeset(applyTo, session.pending.changeset)
    session.baseRevision = msg.id
    session.hasBase = true
    session.appliedRevisions.add(msg.id)
    session.savesSinceKeyframe = session.pending.keyframe
      ? 0
      : Math.min((session.savesSinceKeyframe ?? 0) + 1, keyframeInterval)
    session.pending = null
    session.staleResetAttempted = false
    // Against the acknowledged state: the user may have undone the pending
    // edit while awaiting the ack.
    await applyOverlayAndPersist(session, computeChangeset(session.baseState, local))
    if (!sessionIsLive(session) || session.generation !== generation) return
    if (session.pendingSave || !statesEqual(session.localState, session.baseState)) {
      session.pendingSave = false
      trySendSave(session)
    }
    return
  }
  if (session.pending) {
    const ackIdHint = typeof msg.id === 'string' ? msg.id.slice(0, 8) : String(msg.id)
    console.warn(`Triage sync: ack mismatch (pending ${session.pending.base}/${session.pending.id.slice(0, 8)}, ack ${msg.base}/${ackIdHint})`)
    return
  }
  // A late ack whose changeset is gone: a fresh save draws the catch-up chain
  // (with our committed revision) through the stale-base path.
  if (msg.id !== session.baseRevision) {
    const ackIdHint = typeof msg.id === 'string' ? msg.id.slice(0, 8) : String(msg.id)
    console.warn(`Triage sync: late ack for base=${msg.base} id=${ackIdHint}…; pending was already cleared`)
    session.pendingSave = true
    trySendSave(session)
  }
}

async function handleChain(session: Session, revisions: unknown): Promise<void> {
  if (!Array.isArray(revisions) || !session.key) return
  if (revisions.length === 0) {
    // An empty answer to gap recovery means we're at the head: resume held
    // edits. A pending save stays for a following stale-base error.
    if (session.resyncAttempted) {
      session.resyncAttempted = false
      if (!session.pending) {
        session.pendingSave = false
        trySendSave(session)
      }
    }
    return
  }
  const generation = session.generation
  const workspaceTag = session.workspaceTag
  const isCurrent = (): boolean => sessionIsLive(session)
    && session.generation === generation && session.workspaceTag === workspaceTag
  session.receiving = true
  try {
    captureOverlay(session)
    const oldBaseState = session.baseState
    const pending = session.pending
    const beforeBaseRevision = session.baseRevision
    // Verify into a private candidate: edits during the awaits still see the
    // old base. It stages only new IDs, so a stale candidate can't poison
    // duplicate tracking.
    const candidate = { ...session, appliedRevisions: new Set<string>() }
    const ok = await applyChainToBase(candidate, revisions as WireRevision[], isCurrent, session.appliedRevisions)
    if (!isCurrent()) return
    const advanced = candidate.baseRevision !== beforeBaseRevision
    if (advanced) {
      // Once our own save (echoed through SSE) is in the verified chain, only
      // edits since it are unsynced.
      const overlayBase = pending && candidate.pending === null
        ? applyChangeset(pending.keyframe ? Object.create(null) : oldBaseState, pending.changeset)
        : oldBaseState
      // Re-read after crypto and again after the dialog, same baseline.
      captureOverlay(session)
      const overlay = computeChangeset(overlayBase, session.localState)
      const preserveKnownState = beforeBaseRevision === null && !(pending && candidate.pending === null)
      const preserveKnownIds = preserveKnownState
        ? new Set([...Object.keys(overlayBase), ...(session.hasBase ? session.ids : [])])
        : undefined
      if (preserveKnownIds) {
        // A reset cursor doesn't make an older snapshot authoritative over
        // known values or absences.
        for (const id of preserveKnownIds) overlay[id] = session.localState[id] ?? null
      }
      const conflicts = collectChainConflicts(overlay, overlayBase, candidate.baseState, preserveKnownIds)
        .filter(({ id }) => session.ids.has(id))
      let decisions: { [key: string]: 'local' | 'imported' } | null = null
      if (conflicts.length > 0 && hydrationConflictResolver) {
        try {
          decisions = (await hydrationConflictResolver(conflicts, candidate.baseState, 'chain')) ?? null
        } catch (err) {
          console.warn('Triage sync: chain-conflict resolver failed:', err)
        }
        if (!isCurrent()) return
      }
      captureOverlay(session)
      const merged = rebaseLocalState(overlayBase, session.localState, candidate.baseState, preserveKnownIds)
      session.baseRevision = candidate.baseRevision
      session.hasBase = true
      for (const id of candidate.appliedRevisions) session.appliedRevisions.add(id)
      session.baseState = candidate.baseState
      session.savesSinceKeyframe = candidate.savesSinceKeyframe
      if (session.pending) session.pendingSave = true
      session.pending = null
      // Even a partial prefix, or the next catch-up reads its unprojected
      // values as local deletions.
      await applyOverlayAndPersist(session, computeChangeset(session.baseState, merged), conflicts, decisions)
      if (!isCurrent()) return
    } else {
      session.savesSinceKeyframe = candidate.savesSinceKeyframe
    }
    if (!ok) {
      // Hold saves until the missing suffix arrives: re-subscribe once, then
      // reset to a full state push.
      session.pendingSave = false
      if (!session.resyncAttempted) {
        session.resyncAttempted = true
        trySendSubscribe(session, true)
        return
      }
      console.warn('Triage sync: catch-up also broke continuity; full state push')
      session.baseRevision = null
      session.appliedRevisions.clear()
      session.savesSinceKeyframe = keyframeInterval
      session.pending = null
      session.resyncAttempted = false
      session.pendingSave = true
      persistSession(session)
      redraw()
      return
    }
    session.resyncAttempted = false
    session.staleResetAttempted = false
    // Duplicate revisions must not cancel a newer pending save.
    if (!statesEqual(session.localState, session.baseState)) session.pendingSave = true
  } finally {
    if (isCurrent()) {
      session.receiving = false
      if (session.pendingSave && !session.pending && !session.error) {
        session.pendingSave = false
        trySendSave(session)
      }
    }
  }
}

async function handleMessage(wire: WireMessage): Promise<void> {
  if (wire.type === 'server-info') { handleServerInfoFrame(wire); return }
  // The socket is now authorized: resume sessions the gate deferred.
  if (wire.type === 'authenticated') {
    for (const session of sessions.values()) {
      trySendSubscribe(session)
      trySendSave(session)
    }
    return
  }
  // The transport consumes `auth-failed`; other kinds are ignored.
  if (wire.type === 'unauthorized') {
    if (wire.kind === 'gated') {
      // objstore handles gating with a resourceTag; the auth flow runs anyway.
      if (typeof wire.workspaceTag === 'string') {
        const session = getSessionByTag(wire.workspaceTag)
        if (session && typeof wire.resourceTag !== 'string') handleUnauthorizedForSave(session, wire)
      }
      transport.runAuthFlow().catch((err) => { console.warn('Triage sync: auth flow failed:', err) })
    }
    return
  }
  // Unknown tags belong to closed or never-opened sessions.
  if (typeof wire.workspaceTag !== 'string') return
  const session = getSessionByTag(wire.workspaceTag)
  if (!session) return
  if (wire.type === 'workspace-save-ack') {
    await handleAck(session, wire)
  } else if (wire.type === 'workspace-state') {
    await handleChain(session, wire.revisions)
  } else if (wire.type === 'workspace-save-error') {
    handleSaveError(session, wire)
  } else if (wire.type === 'workspace-subscribed') {
    session.subscribeAcked = true
    // An ack without `resources` has no inventory, which is not an empty
    // one: leave the waiters for an ack that has.
    if (Array.isArray(wire.resources)) {
      const rows = wire.resources as object[]
      for (const w of session.objstoreResourceWaiters.splice(0)) { try { w(rows) } catch {} }
    }
    emitStatusIfChanged()
  }
}

// A new workspace's save was gated pending authentication. The base check
// keeps a stale frame from clobbering a fresh pending save.
function handleUnauthorizedForSave(session: Session, wire: WireMessage): void {
  if (!session.pending) return
  if (typeof wire.base !== 'string' && wire.base !== null) return
  if (wire.base !== session.pending.base) return
  session.pending = null
  session.pendingSave = true
}

// The base check keeps a stale error from clobbering a fresh pending save.
// The reason is reduced to a short token so a relay can't inject text.
const SAVE_ERROR_REASON_RE = /^[\w-]+$/u
function handleSaveError(session: Session, wire: WireMessage): void {
  if (!session.pending) return
  if (typeof wire.base !== 'string' && wire.base !== null) return
  if (wire.base !== session.pending.base) return
  const rawReason = wire.reason
  const reason = typeof rawReason === 'string' && rawReason.length > 0 && rawReason.length <= 64 && SAVE_ERROR_REASON_RE.test(rawReason)
    ? rawReason
    : 'rejected'
  session.pending = null
  if ((RECOVERABLE_SAVE_ERROR_REASONS as ReadonlySet<string>).has(reason)) {
    session.pendingSave = true
    armBusyRetry(session)
    return
  }
  // `stale-base` with `pending` still armed: the preceding catch-up was empty
  // (chain gone) or didn't apply (rebuilt past our base). Reset to a keyframe
  // push from base=null, keeping baseState as the merge baseline. Safe even if
  // misdiagnosed: the server only roots a null-base save on an empty chain.
  if (reason === 'stale-base' && !session.staleResetAttempted) {
    session.staleResetAttempted = true
    console.warn('Triage sync: stale-base catch-up did not apply (server chain gone or rebuilt past our base); full state push')
    session.baseRevision = null
    session.appliedRevisions.clear()
    session.savesSinceKeyframe = keyframeInterval
    session.pendingSave = false
    session.resyncAttempted = false
    persistSession(session)
    redraw()
    trySendSave(session)
    return
  }
  session.consecutiveFailures = (session.consecutiveFailures ?? 0) + 1
  session.error = `server rejected save: ${reason}`
  emitStatusIfChanged()
}

// ─────────── connection lifecycle ───────────

// Handlers await, so they run serially or they would interleave on
// session state. Errors are logged so one bad message can't break the chain.
let messageQueue: Promise<void> = Promise.resolve()
let transportGeneration = 0

function onTransportMessage(msg: { type?: unknown; [k: string]: unknown }, isCurrent: () => boolean = () => true): void {
  const generation = transportGeneration
  const session = typeof msg['workspaceTag'] === 'string' ? getSessionByTag(msg['workspaceTag']) : null
  // A tagged frame belongs to the session present at receipt, never one
  // opened later while an earlier handler is awaiting a dialog or storage.
  if (typeof msg['workspaceTag'] === 'string' && !session) return
  const sessionGeneration = session?.generation
  messageQueue = messageQueue.then(() => {
    if (!isCurrent() || transportGeneration !== generation || (session && (!sessionIsLive(session) || session.generation !== sessionGeneration))) return
    return handleMessage(msg as WireMessage)
  }).catch((err) => {
    console.warn('Triage sync handler error:', err)
  })
}

function onTransportConnected(_nonce: string): void {
  for (const session of sessions.values()) {
    // Work from the old connection was invalidated by generation; an
    // encryption started on this one keeps its send slot.
    session.pending = null
    session.pendingSave = false
    trySendSubscribe(session)
    trySendSave(session)
  }
  emitStatusIfChanged()
}

function onTransportDisconnected(_reason: string): void {
  transportGeneration++
  messageQueue = Promise.resolve()
  // Pending requests died with the socket. `pendingSave` is always raised:
  // the reconnect's trySendSave decides from fresh state whether to send.
  for (const session of sessions.values()) {
    session.generation++
    session.encrypting = false
    session.receiving = false
    session.pending = null
    session.subscribed = false
    session.subscribeAcked = false
    session.resyncAttempted = false
    session.staleResetAttempted = false
    session.pendingSave = true
    clearBusyRetry(session)
  }
  emitStatusIfChanged()
}

transport.addConsumer({
  onMessage: onTransportMessage,
  onConnected: onTransportConnected,
  onDisconnected: onTransportDisconnected,
})

// Holds the transport acquire exactly while `isActive()`.
function applyActive(): void {
  if (isActive()) {
    if (!transportAcquire) transportAcquire = transport.acquire()
  } else if (transportAcquire) {
    transportAcquire.release()
    transportAcquire = null
  }
}

// ─────────── public API ───────────

// A setter, not an import, so client/ doesn't depend on ui/.
export function setRedraw(fn: () => void): void {
  redraw = typeof fn === 'function' ? fn : () => {}
}

// The UI's conflict dialog: resolves to `{ '<id>:<property>': 'local' |
// 'imported' }`, or null to keep every local value.
export function setHydrationConflictResolver(fn: ConflictResolver | null): void {
  hydrationConflictResolver = typeof fn === 'function' ? fn : null
}

// Without a resolver a gated save stays pending.
export function setAuthenticationResolver(fn: AuthenticationResolver | null): void {
  setSharedAuthResolver(fn)
}

// Test-only knobs.
export function setHeartbeatTimings(opts: { pingMs?: number, pongMs?: number } = {}): void {
  transport.setHeartbeatTimings(opts)
}

export function setKeyframeInterval(n: number): void {
  if (typeof n === 'number' && n >= 1) keyframeInterval = n
}

export function setBusyRetryDelay(ms: number): void {
  if (typeof ms === 'number' && ms >= 0) busyRetryDelayMs = ms
}

// Test-only: resolves once every message received so far has been handled,
// including an ack's persistence and its follow-up save of later edits.
export function messagesHandled(): Promise<void> {
  return messageQueue
}

// A session left without keys by its error re-derives them, or it would
// look online while never syncing.
function clearSessionErrorForRetry(session: Session): void {
  const hadError = session.error != null
  session.error = null
  session.consecutiveFailures = 0
  if (hadError && (!session.key || !session.signingKey)) {
    kickKeyDerivation(session)
  }
}

// Unlike a disconnect, deactivation doesn't raise `pendingSave`.
function deactivateSession(session: Session): void {
  session.generation++
  session.receiving = false
  session.pending = null
  session.pendingSave = false
  session.encrypting = false
  session.subscribed = false
  session.subscribeAcked = false
  session.resyncAttempted = false
  session.staleResetAttempted = false
  clearBusyRetry(session)
}

// After `userEnabled` / `forcedOff` changed.
function applyEnabledChange(): void {
  if (isActive()) {
    for (const session of sessions.values()) clearSessionErrorForRetry(session)
  } else {
    transportGeneration++
    messageQueue = Promise.resolve()
    for (const session of sessions.values()) deactivateSession(session)
  }
  applyActive()
  emitStatusIfChanged()
}

export const triageSync = {
  setServerUrl(url: string | null | undefined): void {
    const next = (url ?? '').trim()
    // Re-renders pass the current URL; retrying is `dismissError` / `setEnabled`.
    if (next === serverUrl) return
    const prev = serverUrl
    transportGeneration++
    messageQueue = Promise.resolve()
    serverUrl = next
    cancelProxyAuthProbe()
    setProxyAuthRequired(false)
    // Turning sync off keeps the persisted bases for turning it back on.
    if (next) prunePersistedSessions(next)
    // Only a switch between two servers drops the password: boot's initial
    // set and an off/on toggle must keep it.
    if (prev && next && prev !== next) {
      setCachedSyncPassword(null).catch((err) => {
        console.warn('Triage sync: failed to drop cached auth password on server change:', err)
      })
    }
    transport.setServerUrl(next)
    // Revision IDs are per server: restore each session's state for the new
    // one. localState rebuilds from state.*, so unsynced edits survive.
    for (const session of sessions.values()) {
      deactivateSession(session)
      const restored = next ? loadPersistedSession(session.workspaceId, next) : null
      session.baseRevision = restored?.baseRevision ?? null
      session.appliedRevisions.clear()
      session.baseState = restored?.baseState ?? Object.create(null)
      session.hasBase = restored?.hasBase === true || session.baseRevision !== null || Object.keys(session.baseState).length > 0
      session.savesSinceKeyframe = restored?.savesSinceKeyframe ?? 0
      session.localState = effectiveLocalState(session.baseState, session.ids)
      clearSessionErrorForRetry(session)
    }
    applyActive()
    emitStatusIfChanged()
  },

  setEnabled(value: boolean): void {
    const next = Boolean(value)
    if (next === userEnabled) return
    userEnabled = next
    // Best effort: the in-memory value applies either way.
    setSecureItem(USER_ENABLED_KEY, next ? '1' : '0').catch((err: unknown) => {
      console.warn('Triage sync: could not persist user-enabled:', err)
    })
    applyEnabledChange()
  },

  isEnabled(): boolean { return userEnabled },

  setForcedOff(value: boolean): void {
    const next = Boolean(value)
    if (next === forcedOff) return
    forcedOff = next
    applyEnabledChange()
  },

  getServerUrl(): string { return serverUrl },

  get connected(): boolean { return transport.getSocket()?.readyState === WebSocket.OPEN },

  get status(): SyncStatus { return currentStatus() },

  // Fires only when the status actually changes.
  onStatusChange(listener: StatusListener): () => void {
    statusListeners.add(listener)
    return () => statusListeners.delete(listener)
  },

  onServerInfo(listener: (info: ServerInfo) => void): () => void {
    serverInfoListeners.add(listener)
    if (lastServerInfo != null) { try { listener(lastServerInfo) } catch {} }
    return () => serverInfoListeners.delete(listener)
  },

  // Fail-closed on a protocol mismatch: keeps the SHARED socket closed even
  // while objstore holds acquires (`setForcedOff` pauses only this plane).
  setProtocolLocked(locked: boolean): void {
    transport.setProtocolLocked(locked)
  },

  // Called at the tail of saveTriage().
  notify(): void {
    if (suppressNotify > 0) return
    for (const session of sessions.values()) trySendSave(session)
  },

  // objstore never subscribes itself: it opens a workspace only with this
  // token, proof of the backing sync subscribe (null for an unknown
  // workspace). `resources` is the inventory from the NEXT subscribe ack; an
  // open session re-subscribes so it is current.
  ensureSubscription(workspaceId: string): { workspaceId: string; workspaceTag: string | null; resources: Promise<object[]> } | null {
    const existed = sessions.has(workspaceId)
    triageSync.openSession(workspaceId)
    const session = sessions.get(workspaceId)
    if (!session) return null
    const resources = new Promise<object[]>((resolve) => { session.objstoreResourceWaiters.push(resolve) })
    if (existed) trySendSubscribe(session, true)
    // `workspaceTag` is null until a new session's keys are derived.
    return { workspaceId, workspaceTag: session.workspaceTag, resources }
  },

  // Additive and idempotent; switching workspaces closes the old one first.
  openSession(workspaceId: string): void {
    if (!workspaceId) return
    if (sessions.has(workspaceId)) return
    const ws = listWorkspaces().find((w) => w.id === workspaceId)
    if (!ws) return
    const ids = buildWorkspaceIds(workspaceId)
    // Persisted for this server, so the first round-trip is a delta.
    const restored = loadPersistedSession(workspaceId, serverUrl)
    const restoredBaseState = restored?.baseState ?? Object.create(null)
    // Gap-fill state.* (local wins) BEFORE computing localState: a missing
    // local value would otherwise read as a deletion and wipe a peer's triage.
    hydrateStateFromBaseState(restoredBaseState, ids)
    const newSession: Session = {
      workspaceId,
      workspaceTag: null,
      signingKey: null,
      verifyingKey: null,
      ids,
      baseRevision: restored?.baseRevision ?? null,
      appliedRevisions: new Set(),
      baseState: restoredBaseState,
      hasBase: restored?.hasBase === true || restored?.baseRevision != null || Object.keys(restoredBaseState).length > 0,
      savesSinceKeyframe: restored?.savesSinceKeyframe ?? 0,
      localState: effectiveLocalState(restoredBaseState, ids),
      pending: null,
      pendingSave: false,
      key: null,
      encrypting: false,
      receiving: false,
      generation: 0,
      // Sent on this socket; the server may silently drop it, so only
      // `subscribeAcked` means we're a peer.
      subscribed: false,
      subscribeAcked: false,
      // A gap-filling re-subscribe was tried; the next break resets.
      resyncAttempted: false,
      staleResetAttempted: false,
      consecutiveFailures: 0,
      // Non-recoverable until `dismissError()`.
      error: null,
      busyRetryTimer: null,
      objstoreResourceWaiters: [],
    }
    sessions.set(workspaceId, newSession)
    kickKeyDerivation(newSession)
    applyActive()
    emitStatusIfChanged()
  },

  // No argument closes every session.
  closeSession(workspaceId?: string | null): void {
    if (workspaceId == null) {
      for (const s of sessions.values()) wipeSessionKey(s)
      sessions.clear()
    } else {
      const s = sessions.get(workspaceId)
      if (s) wipeSessionKey(s)
      sessions.delete(workspaceId)
    }
    // No `applyActive()`: the socket stays warm across a workspace switch.
    emitStatusIfChanged()
  },

  // Re-scopes a session to reports loaded since it opened and syncs newly
  // in-scope triage. Never opens a session, so a missing `openSession`
  // shows up instead of being masked.
  refreshSession(workspaceId: string): void {
    const session = sessions.get(workspaceId)
    if (!session) {
      console.debug('triage-sync: refreshSession bail — no session for', workspaceId, '(caller must openSession first)')
      return
    }
    refreshAndPropagate(session)
  },

  sessionInfo(workspaceId: string): SessionInfo | null {
    const session = sessions.get(workspaceId)
    if (!session) return null
    return {
      workspaceId: session.workspaceId,
      workspaceTag: session.workspaceTag,
      baseRevision: session.baseRevision,
      pending: session.pending && { base: session.pending.base, keyframe: session.pending.keyframe },
      pendingSave: session.pendingSave,
      keyReady: session.key !== null,
      encrypting: session.encrypting,
      tracked: session.ids.size,
      savesSinceKeyframe: session.savesSinceKeyframe ?? 0,
      error: session.error ?? null,
    }
  },

  get openSessions(): SessionInfo[] {
    return [...sessions.keys()].map((id) => this.sessionInfo(id)).filter((info): info is SessionInfo => info !== null)
  },

  // User retry after an error; no argument retries every session. Missing
  // keys are re-derived, or the retry would look fine but never sync.
  dismissError(workspaceId?: string | null): void {
    const ids = workspaceId == null ? [...sessions.keys()] : [workspaceId]
    let changed = false
    for (const id of ids) {
      const session = sessions.get(id)
      if (!session || !session.error) continue
      session.error = null
      session.consecutiveFailures = 0
      changed = true
      if (!session.key || !session.signingKey) {
        kickKeyDerivation(session)
      } else if (transport.getSocket()?.readyState === WebSocket.OPEN) {
        trySendSubscribe(session)
        trySendSave(session)
      }
    }
    if (changed) emitStatusIfChanged()
  },

  // The persisted-sessions blob can't be written (e.g. an unknown version),
  // so sync state won't survive a reload.
  get persistenceDegraded(): boolean { return persistenceDegraded() },
  // Also fires once on subscribe with the current value.
  onPersistenceDegraded(cb: (degraded: boolean) => void): () => void { return onPersistenceDegraded(cb) },

  // Reconnects are redirected to a login proxy; a reload signs in again.
  get proxyAuthRequired(): boolean { return proxyAuthRequired() },
  // Also fires once on subscribe with the current value.
  onProxyAuthRequired(cb: (required: boolean) => void): () => void { return onProxyAuthRequired(cb) },
}

// Boot wiring needs the host, installed before any `triageSync.*` call.
onSyncHostInstalled((host) => {
  state = host.state
  listWorkspaces = host.listWorkspaces
  saveTriage = host.saveTriage
  getSecureItem = host.getSecureItem
  setSecureItem = host.setSecureItem

  host.onSecureStorageHydrated(handleSecureStorageHydrated)

  // The server URL is not persisted (a per-origin default primes it), so
  // purge any URL stored by old builds.
  try {
    localStorage.removeItem(LEGACY_URL_KEY)
    const savedEnabled = getSecureItem(USER_ENABLED_KEY)
    if (savedEnabled === '0') userEnabled = false
    applyActive()
  } catch {}

  // Registered before prunePersistedSessions so a deletion during init is
  // still handled.
  host.onWorkspaceDeleted((workspaceId) => {
    const doomed = sessions.get(workspaceId)
    if (doomed) clearBusyRetry(doomed)
    const removed = sessions.delete(workspaceId)
    dropPersistedSession(workspaceId).catch((err) => {
      console.warn('Triage sync: dropPersistedSession lock failed:', err)
    })
    // Even without a session: deleting the last workspace closes the socket.
    applyActive()
    if (removed) emitStatusIfChanged()
  })

  // A rotated privateKey orphans the session's keys, tag and persisted base:
  // tear them down and reopen under the new identity.
  host.onWorkspacePrivateKeyChanged((workspaceId) => {
    const oldSession = sessions.get(workspaceId)
    if (!oldSession) {
      dropPersistedSession(workspaceId).catch((err) => {
        console.warn('Triage sync: dropPersistedSession lock failed:', err)
      })
      return
    }
    // Disarm synchronously so edits during the wipe below don't save under
    // the orphan tag. The entry stays in `sessions` until it is reopened.
    oldSession.signingKey = null
    oldSession.key = null
    oldSession.verifyingKey = null
    oldSession.workspaceTag = null
    deactivateSession(oldSession)
    // Else an in-flight derivation under the old key would still commit.
    oldSession.keyDerivationGen = (oldSession.keyDerivationGen ?? 0) + 1
    // openSession reads the persisted base without the lock: wait for the
    // wipe or it restores the old identity's base.
    ;(async () => {
      await dropPersistedSession(workspaceId)
      sessions.delete(workspaceId)
      triageSync.openSession(workspaceId)
      emitStatusIfChanged()
    })().catch((err) => {
      // Don't strand the disarmed entry, which would silently stop syncing.
      console.warn('Triage sync: privateKey rotation IIFE failed:', err)
      sessions.delete(workspaceId)
      emitStatusIfChanged()
    })
  })

  host.onReportMembershipChanged((workspaceId) => {
    // Open even an unvisited workspace so the attached report's triage
    // reaches peers.
    triageSync.openSession(workspaceId)
    const session = sessions.get(workspaceId)
    if (!session) return
    refreshAndPropagate(session)
  })

  // Drop persisted entries whose workspace was deleted while away.
  prunePersistedSessions()
})

// Refresh a session's ids, hydrate state.* from baseState for newly in-scope
// ids, and propagate. Without the hydration, the next save would delete every
// such id whose triage never reached state.*.
function refreshAndPropagate(session: Session): void {
  const generation = session.generation
  const { conflicts, hydrated } = refreshSessionIds(session)
  ;(async () => {
    if (conflicts.length === 0) {
      if (hydrated) await saveTriage()
      else trySendSave(session)
      return
    }
    let decisions: { [key: string]: 'local' | 'imported' } | null | undefined = null
    if (hydrationConflictResolver) {
      try {
        decisions = await hydrationConflictResolver(conflicts, session.baseState, 'attach')
      } catch (err) {
        console.warn('Triage sync: hydration conflict resolver failed:', err)
      }
    }
    if (!sessionIsLive(session) || session.generation !== generation) return
    if (decisions) applyHydrationDecisions(conflicts.filter(({ id }) => session.ids.has(id)), decisions)
    await saveTriage()
  })().catch((err) => { console.warn('Triage sync: refreshAndPropagate failed:', err) })
}
