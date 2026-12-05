// Wires the v1.objstore module around a pre-opened storage handle (SQLite or
// Neon): picks the bearer-token secret, starts the orphan reaper, and returns
// the WS handlers, REST deps and a reaper teardown for shutdown (called
// before the shared DB handle closes).

import type { WebSocket } from 'ws'
import type { Handle } from './store.ts'
import { reapOrphans } from './reaper.ts'
import { type ObjstoreHandlers, createObjstoreHandlers } from './handlers.ts'
import { type ObjstoreRestDeps } from './rest.ts'
import { type TokenSecret, newTokenSecret } from './tokens.ts'
import { errStack } from '../util.ts'

export type ObjstoreInitDeps = {
  handle: Handle
  reapIntervalMs: number
  // OBJSTORE_REAP_DISABLED: no boot sweep and no timer, so orphaned blobs and
  // stale staging rows accumulate unless an external job runs GC.
  reapDisabled?: boolean
  send: (socket: WebSocket, msg: object) => void
  broadcast: (tag: string, msg: object, except: WebSocket | null) => void
  // Cross-instance pub/sub: no-ops in SQLite mode, Postgres LISTEN/NOTIFY in
  // Neon mode (see server-e2e/pubsub.ts).
  publishObjPut: (tag: string, resourceTag: string) => void
  publishObjDeleted: (tag: string, resourceTag: string, version: number, incarnation: string) => void
  getNonce: (socket: WebSocket) => string | undefined
  debug: boolean
  // Gate for the first WS put-begin against a workspace the server doesn't
  // know yet: `true` = DENY. Called after sig verify, so the `unauthorized`
  // frame only reaches a legitimate signer. Missing → no gating.
  authGate?: (socket: WebSocket, workspaceTag: string) => Promise<boolean>
  sendUnauthorized?: (socket: WebSocket, ctx: { kind: 'gated'; workspaceTag: string; resourceTag: string }) => void
  // HMAC secret for REST bearer tokens; defaults to a fresh per-process
  // secret. Multi-replica deploys MUST share one (OBJSTORE_TOKEN_SECRET):
  // the WS-to-REST hop isn't pinned to a replica.
  tokenSecret?: TokenSecret
  // The REST put-begin analog of `authGate` (`true` = DENY; the client falls
  // back to the WS put-begin). Missing → never deny.
  restPutGate?: (workspaceTag: string) => Promise<boolean>
}

export type ObjstoreInit = {
  handlers: ObjstoreHandlers
  restDeps: ObjstoreRestDeps
  reap: () => Promise<void>
  startupReap: Promise<void>
  // Cancels the timer AND waits out any in-flight sweep, so shutdown can't
  // close the DB under an outstanding readdir / unlink.
  stopReaper: () => Promise<void>
}

export function initObjstore(deps: ObjstoreInitDeps): ObjstoreInit {
  // The put-begin gate needs both, so authGate alone would silently fail
  // OPEN; reject the lopsided config at boot instead.
  if (deps.authGate && !deps.sendUnauthorized) {
    throw new Error('initObjstore: authGate requires sendUnauthorized (the put-begin gate needs it to emit the unauthorized frame)')
  }
  const handle = deps.handle
  const secret = deps.tokenSecret ?? newTokenSecret()
  const handlers = createObjstoreHandlers({
    handle, secret,
    send: deps.send, broadcast: deps.broadcast,
    publishObjDeleted: deps.publishObjDeleted,
    getNonce: deps.getNonce, debug: deps.debug,
    ...(deps.authGate ? { authGate: deps.authGate } : {}),
    ...(deps.sendUnauthorized ? { sendUnauthorized: deps.sendUnauthorized } : {}),
  })
  const restDeps: ObjstoreRestDeps = {
    handle, secret, broadcast: deps.broadcast,
    publishObjPut: deps.publishObjPut, publishObjDeleted: deps.publishObjDeleted,
    restPutGate: deps.restPutGate ?? (() => Promise.resolve(false)),
    debug: deps.debug,
  }
  // One sweep at a time: startup, periodic and explicit sweeps share the
  // in-flight promise instead of racing readdir / unlink on the same dirs.
  let inFlight: Promise<void> | null = null
  function enqueueSweep(): Promise<void> {
    if (inFlight) return inFlight
    // Keep failures visible to explicit callers; automatic sweeps log them.
    const p = reapOrphans(handle).finally(() => { if (inFlight === p) inFlight = null })
    inFlight = p
    return p
  }
  const drain = async () => { if (inFlight) await inFlight.catch(() => {}) }
  const automaticSweep = () => enqueueSweep().catch(err => console.warn('objstore reaper error:', errStack(err)))
  // Explicit cleanup remains available when automatic sweeps are disabled.
  if (deps.reapDisabled) {
    console.warn('objstore: automatic reaper DISABLED (OBJSTORE_REAP_DISABLED) — use /api/reap or an external cleanup job')
    return { handlers, restDeps, reap: enqueueSweep, startupReap: Promise.resolve(), stopReaper: drain }
  }
  // Awaited before accepting traffic, so a fresh boot doesn't serve
  // workspaces still holding stranded files from a prior crash.
  const startupReap = automaticSweep()
  // Random first delay in [interval, 2×interval) so replicas booted in
  // lock-step don't all sweep the DB + blob store at the same tick.
  let reapTimer: ReturnType<typeof setInterval> | null = null
  const jitterMs = Math.floor(Math.random() * deps.reapIntervalMs)
  const firstTimer = setTimeout(() => {
    void automaticSweep()
    reapTimer = setInterval(automaticSweep, deps.reapIntervalMs)
    reapTimer.unref?.()
  }, deps.reapIntervalMs + jitterMs)
  firstTimer.unref?.()
  return {
    handlers, restDeps, reap: enqueueSweep, startupReap,
    stopReaper: async () => {
      clearTimeout(firstTimer)
      if (reapTimer) clearInterval(reapTimer)
      await drain()
    },
  }
}
