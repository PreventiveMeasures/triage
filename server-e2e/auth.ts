// Operator-side password gate (config.json). When configured, the FIRST
// action against a never-before-seen workspace tag requires a connection
// that completed the `authenticate { password }` handshake.
//
// Passwords are compared as HMAC-SHA-256 digests under a per-process random
// key: fixed 32-byte digests leak no length, and any timing variance reveals
// only HMAC bytes useless without the key. The raw password isn't retained.

import type { WebSocket } from 'ws'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { PeerRegistry } from './peer.ts'

// Server → client `unauthorized` frame context. Clients MUST switch on
// `kind` rather than infer from field presence.
export type UnauthorizedContext =
  | { kind: 'gated'; workspaceTag: string; base: string | null }       // workspace-save gated
  | { kind: 'gated'; workspaceTag: string; resourceTag: string }       // objstore-put-begin gated
  | { kind: 'auth-failed' }                                             // authenticate-failed

export type AuthenticateMsg = { password?: unknown }

export type Auth = {
  // True iff the gate is configured AND this socket hasn't authenticated.
  requiresAuth(socket: WebSocket): boolean
  // Socket-less predicate for the REST put-begin gate (a REST request can
  // never be operator-authorized).
  passwordConfigured: boolean
  handleAuthenticate(socket: WebSocket, msg: AuthenticateMsg): void
  sendUnauthorized(socket: WebSocket, ctx: UnauthorizedContext): void
}

// Caps the bytes a peer can make us HMAC per frame (`authenticate` bypasses
// the per-socket inflight cap).
const MAX_AUTH_PASSWORD_LEN = 4096

export function createAuth(deps: {
  peers: PeerRegistry
  password: string | null
  send: (socket: WebSocket, msg: object) => void
  debug: boolean
}): Auth {
  const { peers, password, send, debug } = deps
  const PASSWORD_HMAC_KEY = new Uint8Array(randomBytes(32))
  const hmac = (value: string): Uint8Array<ArrayBuffer> =>
    new Uint8Array(createHmac('sha256', PASSWORD_HMAC_KEY).update(value, 'utf8').digest())
  // `null` (password absent or empty) means no gate.
  const CONFIGURED_PASSWORD_HMAC = password ? hmac(password) : null

  function isAuthorized(socket: WebSocket): boolean {
    return peers.get(socket)?.authorized === true
  }
  function markAuthorized(socket: WebSocket): void {
    const peer = peers.get(socket)
    if (peer) peer.authorized = true
  }
  function requiresAuth(socket: WebSocket): boolean {
    return CONFIGURED_PASSWORD_HMAC != null && !isAuthorized(socket)
  }
  function sendUnauthorized(socket: WebSocket, ctx: UnauthorizedContext): void {
    send(socket, { type: 'unauthorized', ...ctx })
  }
  function handleAuthenticate(socket: WebSocket, msg: AuthenticateMsg): void {
    if (typeof msg.password !== 'string' || msg.password.length === 0 || msg.password.length > MAX_AUTH_PASSWORD_LEN) return
    // The SSE plane re-sends `authenticate` on every POST; `authenticated` is
    // needed once per transition, and re-emitting it would re-fire the
    // client's deferred-send hook on every flush.
    if (isAuthorized(socket)) return
    // Without a gate any password succeeds, so a client can cache and replay
    // it on reconnect regardless of server config.
    if (CONFIGURED_PASSWORD_HMAC == null) {
      markAuthorized(socket)
      send(socket, { type: 'authenticated' })
      return
    }
    if (!timingSafeEqual(hmac(msg.password), CONFIGURED_PASSWORD_HMAC)) {
      if (debug) console.warn('authenticate: wrong password')
      sendUnauthorized(socket, { kind: 'auth-failed' })
      return
    }
    markAuthorized(socket)
    if (debug) console.log('authenticate: success')
    send(socket, { type: 'authenticated' })
  }

  return { requiresAuth, passwordConfigured: CONFIGURED_PASSWORD_HMAC != null, handleAuthenticate, sendUnauthorized }
}
