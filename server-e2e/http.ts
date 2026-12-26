// HTTP plane: the config probe, SSE+POST fallback, REST save, npm advisories
// proxy, objstore REST, static UI bundle, and the WebSocket upgrade gate. The
// WS *connection* handler is wired on `wss` separately (./ws-server.ts).

import { type IncomingMessage as HttpRequest, type Server, type ServerResponse, createServer } from 'node:http'
import { Buffer } from 'node:buffer'
import { fileURLToPath } from 'node:url'
import type { WebSocketServer } from 'ws'
import { CONFIG_PATH, type ServerInfo } from '../common/server-info.ts'
import { type ObjstoreRestDeps, handleRest, matchRoute } from './objstore/rest.ts'
import { SSE_OPEN_PATH, type SseServer } from './sse-server.ts'
import { dispatchNpmAdvisories } from './npm-proxy.ts'
import { loadStatic } from './static.ts'
import { catchRequestError, writeJsonError } from './util.ts'

// `/api/*` is reserved for backend traffic so a fronting proxy can route
// `/api/*` here and `/*` to the static UI bundle with a single location block.
export const WS_UPGRADE_PATH = '/api/sync'
// SSE-mode alternative to the in-band `workspace-save` frame: a save POSTed
// here commits + broadcasts without taking over the client's SSE event-stream.
const SAVE_REST_PATH = '/api/sync/save'

const NOT_FOUND_BODY = JSON.stringify({ error: 'not-found' })

type HasHeaders = { headers: HttpRequest['headers'] }

// Strips `?…` so clients can carry build / debug tags; otherwise exact match
// (`/api/sync/` with a trailing slash doesn't pass).
function pathOf(url: string | undefined): string | undefined {
  return url?.split('?', 1)[0]
}

export type HttpServerDeps = {
  wss: WebSocketServer
  restDeps: ObjstoreRestDeps
  // Served at GET /api/config so a client can detect the protocol without a
  // sync connection (the WS connect frame stays the source of truth).
  serverInfo: ServerInfo
  sseServer: SseServer
  isOriginAllowed: (req: HasHeaders) => boolean
  isShuttingDown: () => boolean
  track: (promise: Promise<unknown>) => void
  handleSaveRest: (req: HttpRequest, res: ServerResponse) => Promise<void>
  restPutIdleTimeoutMs: number
  debug: boolean
  // False serves only the API and never reads `out/`, for hosts that serve
  // the UI themselves.
  ui?: boolean
}

// Slow-loris guard: a client trickling its body would otherwise hold the
// connection (and, for an objstore PUT, a staging fd) indefinitely.
function abortWhenIdle(req: HttpRequest, ms: number, debug: boolean, label: string): void {
  const { socket } = req
  req.setTimeout(ms, () => {
    if (debug) console.warn(`${label} idle ${ms}ms → abort`)
    // The socket too: a reader that stopped early detached it from `req`.
    try { req.destroy(new Error('idle-timeout')) } catch {}
    socket.destroy()
  })
}

// `POST /api/sync/save`. Returns the in-flight promise for `track` when the
// route matched (a gate rejection yields a settled one), or null otherwise.
function dispatchSaveRest(
  req: HttpRequest, res: ServerResponse,
  deps: Pick<HttpServerDeps, 'handleSaveRest' | 'isOriginAllowed' | 'isShuttingDown' | 'restPutIdleTimeoutMs' | 'debug'>,
): Promise<void> | null {
  if (pathOf(req.url) !== SAVE_REST_PATH) return null
  if (req.method !== 'POST') {
    writeJsonError(res, 405, 'method-not-allowed', { 'allow': 'POST', 'connection': 'close' })
    return Promise.resolve()
  }
  if (deps.isShuttingDown()) {
    writeJsonError(res, 503, 'shutting-down', { 'connection': 'close' })
    return Promise.resolve()
  }
  if (!deps.isOriginAllowed(req)) {
    writeJsonError(res, 403, 'origin-denied')
    return Promise.resolve()
  }
  abortWhenIdle(req, deps.restPutIdleTimeoutMs, deps.debug, 'sync-save REST')
  return deps.handleSaveRest(req, res).catch(catchRequestError(res, 'sync-save REST'))
}

export function createHttpServer(deps: HttpServerDeps): Server {
  const { wss, restDeps, sseServer, serverInfo, isOriginAllowed, isShuttingDown, track, restPutIdleTimeoutMs, debug, ui = true } = deps
  const handleStatic = ui ? loadStatic(fileURLToPath(new URL('../out', import.meta.url)), serverInfo.deepviewScanServer ?? null) : () => false

  const httpServer = createServer((req: HttpRequest, res: ServerResponse) => {
    const path = pathOf(req.url)
    if (path === CONFIG_PATH) {
      if (req.method !== 'GET') {
        writeJsonError(res, 405, 'method-not-allowed', { allow: 'GET' })
        return
      }
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify(serverInfo))
      return
    }
    if (path === SSE_OPEN_PATH) {
      if (!isOriginAllowed(req)) {
        writeJsonError(res, 403, 'origin-denied')
        return
      }
      // sseServer owns its own shutdown / session-cap gates.
      if (sseServer.handle(req, res)) return
    }
    const saveP = dispatchSaveRest(req, res, deps)
    if (saveP) { track(saveP); return }
    const npmP = dispatchNpmAdvisories(req, res, { isOriginAllowed, isShuttingDown, debug })
    if (npmP) { track(npmP); return }
    if (matchRoute(req.url) != null) {
      // A request on an existing keep-alive socket after shutdown began could
      // otherwise start work the drain misses and run against the closed DB.
      // The 503 tells the client to retry against another replica.
      if (isShuttingDown()) {
        writeJsonError(res, 503, 'shutting-down', { 'connection': 'close' })
        return
      }
      // The bearer token is the auth, but a hostile origin holding a leaked
      // token still carries its own Origin header.
      if (!isOriginAllowed(req)) {
        writeJsonError(res, 403, 'origin-denied')
        return
      }
      if (req.method === 'PUT' || req.method === 'POST') {
        abortWhenIdle(req, restPutIdleTimeoutMs, debug, `REST ${req.method}`)
      }
      track(handleRest(restDeps, req, res).catch(catchRequestError(res, 'REST')))
      return
    }
    if (handleStatic(req, res)) return
    writeJsonError(res, 404, 'not-found', { 'connection': 'close' })
  })

  installUpgradeHandler(httpServer, wss, isOriginAllowed)

  return httpServer
}

function installUpgradeHandler(httpServer: Server, wss: WebSocketServer, isOriginAllowed: HttpServerDeps['isOriginAllowed']): void {
  httpServer.on('upgrade', (req, socket, head) => {
    // Node took its own listeners off: a client that resets a rejected upgrade
    // would otherwise raise an uncaught error. `ws` listens on an accepted one.
    socket.on('error', () => {})
    // Closed once the response is sent: these sockets have no timeout, and one
    // whose client keeps its side open would hold up a shutdown.
    const reject = (response: string): void => { socket.end(response, () => { socket.destroy() }) }
    // Combined deployments must not let a managed share capability enter the
    // unscoped sync transport, which bypasses the normal HTTP router.
    if (req.headers['x-deepview-share'] !== undefined) {
      reject('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
      return
    }
    // Reject with a normal HTTP response so a misconfigured client sees the
    // body instead of ECONNRESET.
    if (pathOf(req.url) !== WS_UPGRADE_PATH) {
      reject(
        'HTTP/1.1 404 Not Found\r\n' +
        'Content-Type: application/json\r\n' +
        `Content-Length: ${Buffer.byteLength(NOT_FOUND_BODY)}\r\n` +
        'Connection: close\r\n\r\n' +
        NOT_FOUND_BODY,
      )
      return
    }
    // Browser WS handshakes always carry Origin (RFC 6455), so this stops any
    // tab from opening a session to a 127.0.0.1 relay. Non-browser clients
    // omit it and are allowed (the network is their trust boundary).
    if (!isOriginAllowed(req)) {
      reject(
        'HTTP/1.1 403 Forbidden\r\n' +
        'Content-Type: application/json\r\n' +
        'Content-Length: 26\r\n' +
        'Connection: close\r\n\r\n' +
        '{"error":"origin-denied"}\n',
      )
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => { wss.emit('connection', ws, req) })
  })
}
