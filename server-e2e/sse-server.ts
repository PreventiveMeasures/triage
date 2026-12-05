// SSE+POST fallback for clients that can't establish a WebSocket upgrade
// (proxies that strip `Upgrade: websocket`, HTTP/1.0 intermediaries). Same
// JSON message protocol as the WS plane; upstream frames ride HTTP POSTs.
//
//   POST /api/sync/sse  body { id?, password?, frames? }
//     → 200 text/event-stream. A fresh session's first event is named
//       `session` and carries the continuation token; the protocol
//       `challenge` frame follows as a default-named `data:` event.
//
// Each POST's response replaces the previous one as the session's downstream.
// An unknown `id` (another replica picked up the POST, or it expired) mints a
// fresh session and the client re-sends its signed subscribes, so any replica
// can serve any POST. POSTs only: a long-lived GET would pin one replica.
//
// The id is a live bearer capability (it inherits the session's operator-auth
// flag), so it rides the body, never the URL, to stay out of access logs. The
// legacy `?id=` query form is still accepted for older client bundles.

import type { IncomingMessage as HttpRequest, ServerResponse } from 'node:http'
import { Buffer } from 'node:buffer'
import type { WebSocket } from 'ws'
import { type PeerConnectionDeps, setupPeerConnection } from './ws-server.ts'
import { SseSession } from './sse-session.ts'
import { errMsg, randomId, writeJsonError } from './util.ts'

export const SSE_OPEN_PATH = '/api/sync/sse'

// Each tick writes a `:` comment to every open downstream so proxies don't
// idle-close it (nginx defaults to ~60s). Sessions are reaped on their
// response `close` (see SseSession's TCP keepalive), not by this sweep; a
// buffering proxy that outlives its client leaves the session to `maxSessions`.
const KEEPALIVE_SWEEP_MS = 30_000

export type SseServerDeps = {
  peerDeps: PeerConnectionDeps
  isShuttingDown: () => boolean
  // Over the cap, a POST that needs a new session gets a 503.
  maxSessions: number
  // Matches the WS `maxPayload` so the SSE plane can't accept frames the WS
  // plane would reject.
  maxBodyBytes: number
  debug: boolean
}

export type SseServer = {
  // True when the request matched the SSE route and was consumed.
  handle: (req: HttpRequest, res: ServerResponse) => boolean
  sessions: () => Iterable<SseSession>
  keepaliveTimer: ReturnType<typeof setInterval>
}

// Every field optional: an empty-body POST is a valid "wake the session" probe.
type SseBody = {
  id?: unknown
  password?: unknown
  frames?: unknown
}

export function installSseServer(deps: SseServerDeps): SseServer {
  const { peerDeps, isShuttingDown, maxSessions, maxBodyBytes, debug } = deps
  const sessions = new Map<string, SseSession>()

  function writeSseHeaders(res: ServerResponse): void {
    // `x-accel-buffering: no` opts out of nginx response buffering, which
    // would otherwise hold events back until its proxy buffer fills.
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-store, no-transform',
      'connection': 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.write('retry: 1000\n\n')
  }

  function createSession(res: ServerResponse, req: HttpRequest): SseSession | null {
    if (sessions.size >= maxSessions) {
      if (debug) console.warn(`sse: refused open — sessions ${sessions.size} >= ${maxSessions}`)
      return null
    }
    writeSseHeaders(res)
    const sid = randomId()
    const session = new SseSession(res)
    sessions.set(sid, session)
    session.on('close', () => { sessions.delete(sid) })
    // Announce the token before setupPeerConnection emits `challenge`, so the
    // client latches the id first.
    session.writeEvent('session', sid)
    setupPeerConnection(session as unknown as WebSocket, req, peerDeps)
    return session
  }

  // Feeds the body through the shared dispatcher as WS-style frames. The
  // client re-sends its cached password on every POST, so a session taken
  // over by another replica re-authenticates without an extra round-trip.
  function dispatchBody(session: SseSession, body: SseBody): void {
    if (typeof body.password === 'string' && body.password.length > 0) {
      session.receiveMessage(Buffer.from(JSON.stringify({ type: 'authenticate', password: body.password }), 'utf8'))
    }
    if (Array.isArray(body.frames)) {
      for (const frame of body.frames) {
        if (frame && typeof frame === 'object') session.receiveMessage(Buffer.from(JSON.stringify(frame), 'utf8'))
      }
    }
  }

  function handlePost(req: HttpRequest, res: ServerResponse, sidFromUrl: string | null): void {
    if (isShuttingDown()) {
      writeJsonError(res, 503, 'shutting-down', { 'connection': 'close' })
      return
    }
    // `content-length` may be absent on chunked requests, so bound the
    // accumulated size the way `maxPayload` bounds a WS frame.
    const chunks: Buffer[] = []
    let total = 0
    let aborted = false
    req.on('data', (chunk: Buffer) => {
      if (aborted) return
      total += chunk.length
      if (total > maxBodyBytes) {
        aborted = true
        if (debug) console.warn(`sse: POST body too large (${total} > ${maxBodyBytes})`)
        writeJsonError(res, 413, 'too-large')
        try { req.destroy() } catch {}
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (aborted) return
      // Re-check: a slow upload can finish after the shutdown close-loop has
      // already iterated, and a session created now would miss its graceful
      // close frame.
      if (isShuttingDown()) {
        writeJsonError(res, 503, 'shutting-down', { 'connection': 'close' })
        return
      }
      let body: SseBody = {}
      if (chunks.length > 0) {
        try {
          const parsed: unknown = JSON.parse(Buffer.concat(chunks, total).toString('utf8'))
          if (parsed && typeof parsed === 'object') body = parsed as SseBody
        } catch (err) {
          if (debug) console.warn('sse: malformed POST body:', errMsg(err))
          writeJsonError(res, 400, 'bad-json')
          return
        }
      }
      // Body `id` wins over the legacy query carrier.
      const sid = parseSid(body.id) ?? sidFromUrl
      // Attach before writing headers: if the attach fails, `res` is still
      // header-free for createSession (no ERR_HTTP_HEADERS_SENT).
      let session: SseSession | null = null
      if (sid) {
        const existing = sessions.get(sid)
        if (existing && existing.readyState === existing.OPEN && existing.attachResponse(res)) {
          writeSseHeaders(res)
          session = existing
        }
      }
      if (!session) {
        session = createSession(res, req)
        if (!session) {
          writeJsonError(res, 503, 'too-many-sessions', { 'connection': 'close' })
          return
        }
      }
      dispatchBody(session, body)
      // No res.end(): the response stays open as the session's downstream
      // until the next POST takes over.
    })
    req.on('error', (err) => {
      if (debug) console.warn('sse: POST stream error:', errMsg(err))
      if (res.headersSent) {
        try { res.destroy() } catch {}
      } else {
        try { writeJsonError(res, 400, 'bad-request') } catch {}
      }
    })
  }

  function handle(req: HttpRequest, res: ServerResponse): boolean {
    if (typeof req.url !== 'string') return false
    const [path, query] = req.url.split('?', 2)
    if (path !== SSE_OPEN_PATH) return false
    if (req.method !== 'POST') {
      // `connection: close` so a probing client can't pipeline more 405s.
      writeJsonError(res, 405, 'method-not-allowed', { 'allow': 'POST', 'connection': 'close' })
      return true
    }
    handlePost(req, res, parseSidQuery(query))
    return true
  }

  // Skipped during shutdown so a tick can't write to a session the close
  // loop is tearing down.
  const keepaliveTimer = setInterval(() => {
    if (isShuttingDown()) return
    for (const session of sessions.values()) {
      try { session.ping() } catch {}
    }
  }, KEEPALIVE_SWEEP_MS)
  keepaliveTimer.unref?.()

  return { handle, sessions: () => sessions.values(), keepaliveTimer }
}

// Lenient shape gate for a continuation token: base64url alphabet, and a wide
// length window so a future randomId-length change can't break old clients.
// An unrecognised sid just gets a fresh session.
function parseSid(v: unknown): string | null {
  return typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/u.test(v) ? v : null
}

// Avoids URLSearchParams (which decodes percent-escapes): a legitimate sid is
// base64url and echoed back unchanged.
function parseSidQuery(query: string | undefined): string | null {
  if (typeof query !== 'string') return null
  for (const part of query.split('&')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    if (part.slice(0, eq) !== 'id') continue
    return parseSid(part.slice(eq + 1))
  }
  return null
}
