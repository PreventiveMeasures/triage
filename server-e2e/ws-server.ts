// WebSocket runtime: the per-connection handler (Peer setup, message
// dispatch, close/error) and the server-driven heartbeat sweep. The SSE+POST
// fallback (./sse-server.ts) drives `setupPeerConnection` with an
// `SseSession` adapter, so both transports share one dispatcher.

import type { WebSocket, WebSocketServer } from 'ws'
import { Buffer } from 'node:buffer'
import type { IncomingMessage as HttpRequest } from 'node:http'
import { decodeUtf8 } from '../common/utf8.js'
import type { SaveErrorReason } from '../common/save-error-reason.ts'
import type { ServerInfo } from '../common/server-info.ts'
import { Peer, type PeerRegistry } from './peer.ts'
import { errMsg, errStack, randomId } from './util.ts'
import type { SaveMsg, SubscribeMsg } from './sign.ts'
import type { AuthenticateMsg } from './auth.ts'
import type { ObjstoreHandlers } from './objstore/handlers.ts'
import type { ObjstoreDeleteMsg, ObjstoreFetchMsg, ObjstorePutBeginMsg } from './objstore/sign.ts'

// Wire message post-`JSON.parse`; handlers narrow each field themselves.
type IncomingMessage = {
  type?: unknown
  [k: string]: unknown
}

export type PeerConnectionDeps = {
  peers: PeerRegistry
  // Emitted as the `server-info` frame right after the challenge.
  serverInfo: ServerInfo
  send: (socket: WebSocket, msg: object) => void
  unsubscribeAll: (socket: WebSocket) => void
  handleSave: (socket: WebSocket, msg: SaveMsg) => Promise<void>
  handleSubscribe: (socket: WebSocket, msg: SubscribeMsg) => Promise<void>
  handleAuthenticate: (socket: WebSocket, msg: AuthenticateMsg) => void
  sendSaveError: (socket: WebSocket, workspaceTag: string, base: string | null, reason: SaveErrorReason) => void
  objstore: ObjstoreHandlers
  track: (promise: Promise<unknown>) => void
  isShuttingDown: () => boolean
  maxInflightPerSocket: number
  debug: boolean
}

export type WsServerDeps = PeerConnectionDeps & {
  wss: WebSocketServer
  heartbeatIntervalMs: number
}

// `decodeUtf8` is fatal on invalid UTF-8 (`Buffer.toString` would substitute
// U+FFFD and let mangled bytes reach signature verification).
function parseFrame(data: Buffer): IncomingMessage | null {
  try {
    const msg: unknown = JSON.parse(decodeUtf8(data))
    return msg && typeof msg === 'object' ? msg as IncomingMessage : null
  } catch { return null }
}

// `socket` is a real `ws` WebSocket or an `SseSession` cast to one; only the
// subset both expose is used.
export function setupPeerConnection(socket: WebSocket, req: HttpRequest, deps: PeerConnectionDeps): void {
  const {
    peers, serverInfo, send, unsubscribeAll, handleSave, handleSubscribe, handleAuthenticate,
    sendSaveError, objstore, track, isShuttingDown, maxInflightPerSocket, debug,
  } = deps
  if (debug) console.log(`connect from ${req.socket.remoteAddress}`)
  const peer = new Peer(randomId())
  peers.set(socket, peer)
  socket.on('pong', () => { peer.alive = true })
  // The challenge must be frame #0: clients and tests read it positionally,
  // and every `workspace-subscribe` signature binds it (blocking replay of a
  // captured subscribe from another connection).
  send(socket, { type: 'challenge', nonce: peer.challenge })
  send(socket, { type: 'server-info', ...serverInfo })
  // Frames are deliberately NOT serialized per socket: each spawns its own
  // tracked handler, so multi-workspace clients multiplex without
  // head-of-line blocking. Correctness rests on the gated-INSERT commit
  // (db.ts) and the objstore version CAS, not an in-process lock; the fan-out
  // is capped by `maxInflightPerSocket`.
  socket.on('message', (data: Buffer, isBinary: boolean) => {
    // `wss.close()` stops new connections, but open sockets keep sending; a
    // handler spawned now could miss the drain and hit the closed DB.
    if (isShuttingDown()) return
    // The protocol is JSON over text frames.
    if (isBinary) return
    const parsed = parseFrame(data)
    if (!parsed) return
    // `ping` and `authenticate` are synchronous and bypass the inflight cap,
    // so a saturated socket stays alive and can still complete the handshake.
    if (parsed.type === 'ping') {
      send(socket, { type: 'pong' })
      return
    }
    if (parsed.type === 'authenticate') {
      handleAuthenticate(socket, parsed as AuthenticateMsg)
      return
    }
    if (peer.inflight >= maxInflightPerSocket) {
      if (debug) console.warn(`drop message: socket inflight ${peer.inflight} >= ${maxInflightPerSocket}`)
      // A typed `busy` NACK clears the client's pending save immediately
      // instead of leaving it hanging. It may overtake an earlier save's
      // `stale-base` reply; the client correlates on `base`.
      const { workspaceTag, base } = parsed as SaveMsg
      if (parsed.type === 'workspace-save' && typeof workspaceTag === 'string') {
        const baseField = typeof base === 'string' ? base : null
        // The only emit site outside a handler's try/catch: keep a taxonomy
        // throw from escaping to ws's emitter.
        try {
          sendSaveError(socket, workspaceTag, baseField, 'busy')
        } catch (err) {
          console.warn('Handler error (type=workspace-save):', errStack(err))
        }
      }
      return
    }
    peer.inflight += 1
    const handler = (async () => {
      try {
        if (parsed.type === 'workspace-save') await handleSave(socket, parsed as SaveMsg)
        else if (parsed.type === 'workspace-subscribe') await handleSubscribe(socket, parsed as SubscribeMsg)
        // Objstore control plane; bytes ride the REST plane via minted tokens.
        else if (parsed.type === 'objstore-put-begin') await objstore.handlePutBegin(socket, parsed as ObjstorePutBeginMsg)
        else if (parsed.type === 'objstore-delete') await objstore.handleDelete(socket, parsed as ObjstoreDeleteMsg)
        else if (parsed.type === 'objstore-fetch') await objstore.handleFetch(socket, parsed as ObjstoreFetchMsg)
      } catch (err) {
        const typeStr = typeof parsed.type === 'string' ? parsed.type : '<unknown>'
        console.warn(`Handler error (type=${typeStr}):`, errStack(err))
      } finally {
        peer.inflight -= 1
      }
    })()
    track(handler)
  })
  socket.on('close', () => {
    // `ws` holds the socket strongly well past close, so drop the Peer
    // explicitly (after unsubscribeAll has read its tags).
    unsubscribeAll(socket)
    peers.delete(socket)
  })
  socket.on('error', (err: Error) => { console.warn('Socket error:', errMsg(err)) })
}

// Returns the heartbeat timer so shutdown can clear it.
export function installWsServer(deps: WsServerDeps): { heartbeatTimer: ReturnType<typeof setInterval> } {
  const { wss, peers, heartbeatIntervalMs } = deps

  wss.on('connection', (socket: WebSocket, req) => {
    setupPeerConnection(socket, req, deps)
  })

  // Two-tick liveness: a socket that hasn't ponged since the previous tick is
  // terminated. Idle sockets (dead tabs, NAT drops, hostile clients) would
  // otherwise pin an FD for the hours-long kernel TCP keepalive.
  // `ping` / `terminate` throw on a CLOSING socket; its close event cleans up.
  const heartbeatTimer = setInterval(() => {
    for (const ws of wss.clients) {
      const peer = peers.get(ws)
      if (peer?.alive === false) {
        try { ws.terminate() } catch {}
        continue
      }
      if (peer) peer.alive = false
      try { ws.ping() } catch {}
    }
  }, heartbeatIntervalMs)
  heartbeatTimer.unref?.()

  return { heartbeatTimer }
}
