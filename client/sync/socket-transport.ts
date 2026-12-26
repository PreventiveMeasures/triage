// Shared relay transport, open while any consumer holds an `acquire()`.
// Falls back to SSE+POST when a WebSocket closes before `open`; every
// reconnect tries WS again. `handleMessage` MUST stay synchronous.

import { getCachedSyncPassword, setCachedSyncPassword } from './sync-auth-cache.ts'
import { SseTransport, type WebSocketLike } from './sse-transport.ts'

export type AuthResolver = (context: { retry: boolean }) => Promise<string | null | undefined>

export type SocketTransportDeps = {
  // Empty string is allowed — `setServerUrl(url)` populates later.
  serverUrl: string
  authResolver?: AuthResolver
  // 0 disables the heartbeat (test seam). Defaults: 15 s ping, 5 s pong timeout.
  pingIntervalMs?: number
  pongTimeoutMs?: number
}

type WireMessage = { type?: unknown; [k: string]: unknown }

export type TransportConsumer = {
  // MUST return synchronously (see the header).
  onMessage(msg: WireMessage): void
  // Fires when the server's `challenge` lands; `nonce` is bound into
  // every subsequent signed frame.
  onConnected(nonce: string): void
  // `reason` is a human-readable tag, not a stable identifier.
  onDisconnected(reason: string): void
}

export type AcquireHandle = { release(): void }
export type ConsumerHandle = { remove(): void }

export type SocketTransport = {
  // Socket opens on first acquire, closes on last release. Double-release is a no-op.
  acquire(): AcquireHandle
  // Same URL is a no-op; empty string tears down without reopening.
  setServerUrl(url: string): void
  addConsumer(consumer: TransportConsumer): ConsumerHandle
  // False (no throw) when the socket isn't OPEN.
  send(msg: object): boolean
  // Null before `challenge` / after disconnect. Async signers must
  // capture it and re-check before sending.
  getNonce(): string | null
  // Identity changes whenever the socket swaps (stale-check primitive).
  getSocket(): WebSocketLike | null
  // True while the live socket is the SSE fallback, so consumers can route
  // around its replica-hop fragility (objstore mints tokens over REST).
  isSse(): boolean
  // One flow at a time; concurrent callers coalesce, over a reconnect while it
  // prompts too. True at once when the session is already authenticated. False
  // on cancel, no resolver, or a socket lost mid-flow.
  runAuthFlow(): Promise<boolean>
  // Idempotent. Acquire handles held across `close()` become no-ops.
  close(): void
  // Fail closed on a cross-protocol mismatch: close and refuse to (re)open
  // even while consumers hold acquires. `false` unlocks and reopens if acquired.
  setProtocolLocked(locked: boolean): void
  // Test seam. Pass `0` to `pingMs` to disable.
  setHeartbeatTimings(opts: { pingMs?: number; pongMs?: number }): void
  // Lets the next `runAuthFlow` on this socket silently replay the cached
  // password again (a cache that lands after the flow already gave up).
  resetCachedReplayGuard(): void
}

const INITIAL_RECONNECT_DELAY = 1_000
const MAX_RECONNECT_DELAY = 30_000
const STABLE_CONNECTION_MS = 30_000

// Fired when a mid-life challenge with a new nonce means the server minted
// a fresh session (SSE replica hop); always followed by `onConnected`.
// objstore keys its put-retry on this exact string.
export const SESSION_RESTART_REASON = 'session restarted'

export function createSocketTransport(deps: SocketTransportDeps): SocketTransport {
  let serverUrl = deps.serverUrl
  let pingIntervalMs = deps.pingIntervalMs ?? 15_000
  let pongTimeoutMs = deps.pongTimeoutMs ?? 5_000

  // A real WebSocket or the SseTransport adapter; only the shared subset is used.
  let socket: WebSocketLike | null = null
  let currentIsSse = false
  let connectionNonce: string | null = null
  let acquireCount = 0
  let transportClosed = false
  let protocolLocked = false
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let reconnectDelayMs = INITIAL_RECONNECT_DELAY
  let stableConnectionTimer: ReturnType<typeof setTimeout> | null = null
  let pingIntervalId: ReturnType<typeof setInterval> | null = null
  let pongTimeoutId: ReturnType<typeof setTimeout> | null = null

  let authFlowInFlight: Promise<boolean> | null = null
  // The current server session said `authenticated`. It answers no further
  // `authenticate`, but may still send `gated` for a request made before.
  let authenticated = false
  // Silent replay once per socket, so a wrong cached password doesn't
  // ping-pong `unauthorized` ↔ `authenticate`.
  let cachedPasswordTriedOnThisSocket = false
  let authResponseResolver: ((ok: boolean) => void) | null = null

  const consumers = new Set<TransportConsumer>()

  function canOpen(): boolean {
    return !transportClosed && !protocolLocked && acquireCount > 0 && !!serverUrl
  }

  function clearReconnect(): void {
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null }
  }

  function clearStableConnection(): void {
    if (stableConnectionTimer) { clearTimeout(stableConnectionTimer); stableConnectionTimer = null }
  }

  function scheduleReconnect(): void {
    clearReconnect()
    if (!canOpen()) return
    // Equal jitter spreads retries across clients during a relay outage,
    // while keeping every delay between half and all of the backoff cap.
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      openSocket()
    }, Math.round(reconnectDelayMs * (0.5 + Math.random() * 0.5)))
    reconnectDelayMs = Math.min(reconnectDelayMs * 2, MAX_RECONNECT_DELAY)
  }

  function startHeartbeat(): void {
    stopHeartbeat()
    if (pingIntervalMs <= 0) return
    // No client ping over SSE: every POST forces a server-side stream
    // takeover (and may hop replicas), and the server keeps SSE sessions
    // alive itself. On WS the unanswered pong is the only dead-socket signal.
    if (currentIsSse) return
    pingIntervalId = setInterval(() => {
      // Instance `socket.OPEN`, not global `WebSocket.OPEN`: the SSE fallback
      // may be running because no global `WebSocket` exists.
      if (!socket || socket.readyState !== socket.OPEN) return
      if (pongTimeoutId) return
      send({ type: 'ping' })
      pongTimeoutId = setTimeout(() => {
        pongTimeoutId = null
        console.warn('socket-transport: heartbeat timeout; closing socket')
        try { socket?.close() } catch {}
      }, pongTimeoutMs)
    }, pingIntervalMs)
  }

  function stopHeartbeat(): void {
    if (pingIntervalId) { clearInterval(pingIntervalId); pingIntervalId = null }
    if (pongTimeoutId) { clearTimeout(pongTimeoutId); pongTimeoutId = null }
  }

  function forEachConsumer(hook: keyof TransportConsumer, call: (c: TransportConsumer) => void): void {
    for (const c of consumers) {
      try { call(c) }
      catch (err) { console.warn(`socket-transport: consumer.${hook} threw:`, err) }
    }
  }

  function notifyDisconnected(reason: string): void {
    forEachConsumer('onDisconnected', (c) => c.onDisconnected(reason))
  }

  function notifyConnected(nonce: string): void {
    forEachConsumer('onConnected', (c) => c.onConnected(nonce))
  }

  function dispatchMessage(msg: WireMessage): void {
    forEachConsumer('onMessage', (c) => c.onMessage(msg))
  }

  // MUST REMAIN SYNCHRONOUS — see the header.
  function handleMessage(event: MessageEvent): void {
    let msg: WireMessage
    try {
      const text = typeof event.data === 'string'
        ? event.data
        : new TextDecoder().decode(event.data as ArrayBuffer)
      msg = JSON.parse(text) as WireMessage
    } catch (err) {
      console.warn('socket-transport: dropping malformed wire frame:', err)
      return
    }
    if (!msg || typeof msg !== 'object') return

    if (msg.type === 'pong') {
      if (pongTimeoutId) { clearTimeout(pongTimeoutId); pongTimeoutId = null }
      return
    }
    if (msg.type === 'challenge') {
      if (typeof msg['nonce'] !== 'string') return
      // A new nonce mid-life means the server minted a fresh session (SSE
      // replica hop). Disconnect first so consumers reset their subscribed
      // state and re-subscribe against the new nonce.
      if (connectionNonce != null && connectionNonce !== msg['nonce']) {
        notifyDisconnected(SESSION_RESTART_REASON)
      }
      connectionNonce = msg['nonce']
      authenticated = false
      notifyConnected(connectionNonce)
      return
    }
    // `authenticated` also reaches consumers (triage-sync's "kick deferred sends").
    if (msg.type === 'authenticated') {
      authenticated = true
      settleAuthResponse(true)
      dispatchMessage(msg)
      return
    }
    if (msg.type === 'unauthorized' && msg['kind'] === 'auth-failed') {
      settleAuthResponse(false)
      return
    }

    dispatchMessage(msg)
  }

  function settleAuthResponse(ok: boolean): void {
    if (!authResponseResolver) return
    const r = authResponseResolver
    authResponseResolver = null
    r(ok)
  }

  function send(msg: object): boolean {
    if (!socket || socket.readyState !== socket.OPEN) return false
    try {
      socket.send(JSON.stringify(msg))
      return true
    } catch (err) {
      console.warn('socket-transport: send failed:', err)
      return false
    }
  }

  function attemptAuthenticate(password: string): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      authResponseResolver = resolve
      if (!send({ type: 'authenticate', password })) {
        authResponseResolver = null
        resolve(false)
      }
    })
  }

  function runAuthFlow(): Promise<boolean> {
    if (authFlowInFlight) return authFlowInFlight
    if (!socket || socket.readyState !== socket.OPEN) return Promise.resolve(false)
    if (authenticated) return Promise.resolve(true)
    // Outside the prompt, a socket swap mid-flow bails false.
    let startSocket = socket
    const startUrl = serverUrl
    const promise = (async (): Promise<boolean> => {
      // Yield so `authFlowInFlight = promise` below lands before `finally`
      // can run; otherwise a synchronous bail would leave this settled
      // promise stuck in the slot and wedge every later call.
      await Promise.resolve()
      try {
        const cached = getCachedSyncPassword()
        if (cached != null && !cachedPasswordTriedOnThisSocket) {
          cachedPasswordTriedOnThisSocket = true
          const ok = await attemptAuthenticate(cached)
          if (socket !== startSocket) return false
          if (ok) return true
          // Wrong cache — wipe so the next flow doesn't loop on it.
          try { await setCachedSyncPassword(null) }
          catch (err) { console.warn('socket-transport: failed to clear cached auth password:', err) }
        }
        // `retry=true` after the first attempt surfaces "wrong password" in the UI.
        let firstAttempt = true
        while (true) {
          if (socket !== startSocket || !socket || socket.readyState !== socket.OPEN) return false
          if (!deps.authResolver) return false
          let password: string | null | undefined
          try { password = await deps.authResolver({ retry: !firstAttempt }) }
          catch (err) {
            console.warn('socket-transport: authentication resolver threw:', err)
            return false
          }
          firstAttempt = false
          if (password == null || password === '') return false
          // The prompt can outlast its socket: callers on the new one have joined
          // this flow, so the password goes there, but never to another server.
          if (serverUrl !== startUrl || !socket || socket.readyState !== socket.OPEN) return false
          startSocket = socket
          const ok = await attemptAuthenticate(password)
          if (socket !== startSocket) return false
          if (ok) {
            try { await setCachedSyncPassword(password) }
            catch (err) { console.warn('socket-transport: failed to cache auth password:', err) }
            return true
          }
        }
      } finally {
        authFlowInFlight = null
      }
    })()
    authFlowInFlight = promise
    return promise
  }

  function detachSocket(): void {
    clearStableConnection()
    socket = null
    connectionNonce = null
    authenticated = false
    cachedPasswordTriedOnThisSocket = false
    settleAuthResponse(false)
    stopHeartbeat()
  }

  function teardownCurrentSocket(reason: string): void {
    clearStableConnection()
    if (!socket) return
    const stale = socket
    detachSocket()
    notifyDisconnected(reason)
    try { stale.close() } catch {}
  }

  function openSocket(): void {
    if (!socket) tryOpen(/* sse= */ false)
  }

  // One open attempt. A WS that closes before `open` (or whose constructor
  // throws) re-enters with `sse=true` against the same URL.
  function tryOpen(sse: boolean): void {
    // Re-checked on every re-entry, so a racing close() can't leave an
    // orphan SseTransport POSTing to the server.
    if (!canOpen()) return
    let next: WebSocketLike
    try { next = sse ? new SseTransport(serverUrl) : new WebSocket(serverUrl) }
    catch (err) {
      if (!sse) {
        console.warn('socket-transport: WebSocket constructor failed; trying SSE fallback:', err)
        tryOpen(true)
        return
      }
      console.warn('socket-transport: SSE constructor failed:', err)
      scheduleReconnect()
      return
    }
    socket = next
    currentIsSse = sse
    connectionNonce = null
    cachedPasswordTriedOnThisSocket = false
    let hasOpened = false

    next.addEventListener('open', () => {
      if (socket !== next) return
      hasOpened = true
      // Opening the stream does not prove that subscription DB lookups
      // work. Reset only after a stable connection, so repeated 1011
      // subscription failures retain exponential backoff on WS and SSE.
      clearStableConnection()
      stableConnectionTimer = setTimeout(() => {
        stableConnectionTimer = null
        if (socket === next) reconnectDelayMs = INITIAL_RECONNECT_DELAY
      }, STABLE_CONNECTION_MS)
      stableConnectionTimer.unref?.()
      startHeartbeat()
      // Consumers are notified on `challenge`, which carries the nonce.
    })

    // A replaced socket can still deliver buffered frames (SSE especially);
    // they must not reach consumers that were already told it disconnected.
    next.addEventListener('message', (ev) => {
      if (socket !== next) return
      handleMessage(ev as MessageEvent)
    })

    next.addEventListener('close', (ev) => {
      if (socket !== next) return
      detachSocket()
      // A WS that never opened doesn't work against this server: try SSE in
      // the same open cycle, without telling consumers about a disconnect.
      if (!hasOpened && !sse && !transportClosed && acquireCount > 0) {
        if (typeof fetch === 'undefined') {
          notifyDisconnected('socket closed')
          scheduleReconnect()
          return
        }
        console.warn('socket-transport: WebSocket failed to open; falling back to SSE')
        tryOpen(true)
        return
      }
      // 1001 (server going away) restarts the backoff. `ev` may be missing
      // from test fakes / WS shims.
      const closeCode = (ev as (Event & { code?: number }) | undefined)?.code
      if (closeCode === 1001) reconnectDelayMs = INITIAL_RECONNECT_DELAY
      notifyDisconnected('socket closed')
      scheduleReconnect()
    })

    // `close` follows and owns reconnect.
    next.addEventListener('error', () => {})
  }

  function acquire(): AcquireHandle {
    if (transportClosed) return { release() {} }
    acquireCount += 1
    if (acquireCount === 1) openSocket()
    let released = false
    return {
      release() {
        if (released) return
        released = true
        // `close()` zeroed `acquireCount`; don't drift negative.
        if (transportClosed) return
        acquireCount -= 1
        if (acquireCount === 0) {
          clearReconnect()
          reconnectDelayMs = INITIAL_RECONNECT_DELAY
          teardownCurrentSocket('released')
        }
      },
    }
  }

  function setServerUrl(url: string): void {
    if (url === serverUrl) return
    clearReconnect()
    reconnectDelayMs = INITIAL_RECONNECT_DELAY
    serverUrl = url
    teardownCurrentSocket('serverUrl changed')
    openSocket()
  }

  function addConsumer(consumer: TransportConsumer): ConsumerHandle {
    consumers.add(consumer)
    let removed = false
    return {
      remove() {
        if (removed) return
        removed = true
        consumers.delete(consumer)
      },
    }
  }

  function close(): void {
    if (transportClosed) return
    transportClosed = true
    clearReconnect()
    teardownCurrentSocket('transport closed')
    consumers.clear()
    acquireCount = 0
  }

  function setHeartbeatTimings({ pingMs, pongMs }: { pingMs?: number; pongMs?: number }): void {
    if (typeof pingMs === 'number' && pingMs >= 0) pingIntervalMs = pingMs
    if (typeof pongMs === 'number' && pongMs > 0) pongTimeoutMs = pongMs
    // Restart in place so the new interval takes effect immediately.
    if (pingIntervalId) startHeartbeat()
  }

  function resetCachedReplayGuard(): void {
    cachedPasswordTriedOnThisSocket = false
  }

  function setProtocolLocked(locked: boolean): void {
    if (locked === protocolLocked) return
    protocolLocked = locked
    if (locked) {
      clearReconnect()
      teardownCurrentSocket('protocol-locked')
    } else {
      openSocket()
    }
  }

  return {
    acquire,
    setServerUrl,
    addConsumer,
    send,
    getNonce: () => connectionNonce,
    getSocket: () => socket,
    isSse: () => socket != null && currentIsSse,
    runAuthFlow,
    close,
    setProtocolLocked,
    setHeartbeatTimings,
    resetCachedReplayGuard,
  }
}
