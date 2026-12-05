// Per-connection server state, one `Peer` per accepted socket. The close
// handler deletes it explicitly because `ws` keeps the socket strongly
// referenced well past close.

import type { WebSocket } from 'ws'

export class Peer {
  // Issued in the `challenge` frame and bound into every
  // `workspace-subscribe` signature, blocking cross-connection replay.
  readonly challenge: string
  // Set by the `authenticate` handshake; bypasses the new-workspace gate.
  authorized = false
  // Heartbeat liveness: the sweep clears it after each ping, a pong sets it.
  alive = true
  // In-flight async handlers, capped by MAX_INFLIGHT_PER_SOCKET.
  inflight = 0
  // Subscribed tags: the reverse index used to detach on close.
  readonly tags = new Set<string>()
  constructor(challenge: string) { this.challenge = challenge }
}

export type PeerRegistry = WeakMap<WebSocket, Peer>
