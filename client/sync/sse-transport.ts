// SSE+POST fallback exposing the `WebSocket` subset socket-transport.ts uses
// (not EventSource: GET-only, own reconnect loop). The session id is a bearer
// capability, so it travels in the POST body, never the URL (proxy logs).

export type WebSocketLike = {
  readonly CONNECTING: 0
  readonly OPEN: 1
  readonly CLOSING: 2
  readonly CLOSED: 3
  readyState: number
  send(data: string): void
  close(): void
  addEventListener(event: 'open' | 'message' | 'close' | 'error', listener: (ev: Event | MessageEvent) => void): void
}

// ws(s)→http(s), query stripped: the http(s) base at the WS upgrade path.
// The SSE (`/sse`) and REST-save (`/save`) planes are siblings of that path.
function wsUrlToHttpBase(wsUrl: string): string {
  let httpScheme: string
  let rest: string
  if (wsUrl.startsWith('wss://')) { httpScheme = 'https://'; rest = wsUrl.slice(6) }
  else if (wsUrl.startsWith('ws://')) { httpScheme = 'http://'; rest = wsUrl.slice(5) }
  else if (wsUrl.startsWith('https://')) { httpScheme = 'https://'; rest = wsUrl.slice(8) }
  else if (wsUrl.startsWith('http://')) { httpScheme = 'http://'; rest = wsUrl.slice(7) }
  else throw new Error(`sse-transport: unsupported URL scheme: ${wsUrl}`)
  const queryIx = rest.indexOf('?')
  if (queryIx >= 0) rest = rest.slice(0, queryIx)
  return `${httpScheme}${rest}`
}

export function wsUrlToSseUrl(wsUrl: string): string {
  return `${wsUrlToHttpBase(wsUrl)}/sse`
}

// Session-independent, so a save in SSE mode doesn't take over the event-stream.
export function wsUrlToSaveUrl(wsUrl: string): string {
  return `${wsUrlToHttpBase(wsUrl)}/save`
}

const FLUSH_DELAY_MS = 100

// Cap on waiting for the previous POST to settle; past it the next POST goes
// out anyway (its arrival is the server's takeover signal).
const FLUSH_MAX_WAIT_MS = 5_000

// The server writes a `:` keepalive every 30 s, so a live stream that
// delivers nothing for this long (wedged proxy, dropped NAT mapping) is dead
// without ever EOFing. 2.5× the sweep absorbs a dropped keepalive + jitter.
let downstreamTimeoutMs = 75_000

// Test-only knob.
export function setSseDownstreamTimeoutMs(ms: number): void {
  downstreamTimeoutMs = typeof ms === 'number' && ms > 0 ? ms : 75_000
}

// Streaming SSE parser; keeps an incomplete trailing block for the next call.
class SseParser {
  private buf = ''
  parse(chunk: string): Array<{ event: string; data: string }> {
    this.buf += chunk
    const events: Array<{ event: string; data: string }> = []
    let sep
    while ((sep = this.buf.indexOf('\n\n')) >= 0) {
      const block = this.buf.slice(0, sep)
      this.buf = this.buf.slice(sep + 2)
      let event = ''
      const dataLines: string[] = []
      for (const line of block.split('\n')) {
        if (line.startsWith(':')) continue  // SSE comment (server keepalive)
        if (line.startsWith('event:')) { event = line.slice(6).trim(); continue }
        if (line.startsWith('data:')) { dataLines.push(line.slice(5).replace(/^ /u, '')); continue }
        // `retry:` etc. are ignored: socket-transport owns reconnect.
      }
      if (dataLines.length === 0) continue
      events.push({ event, data: dataLines.join('\n') })
    }
    return events
  }
}

type PendingFrame = { type: string; [k: string]: unknown }

export class SseTransport extends EventTarget implements WebSocketLike {
  static readonly CONNECTING = 0 as const
  static readonly OPEN = 1 as const
  static readonly CLOSING = 2 as const
  static readonly CLOSED = 3 as const
  readonly CONNECTING = SseTransport.CONNECTING
  readonly OPEN = SseTransport.OPEN
  readonly CLOSING = SseTransport.CLOSING
  readonly CLOSED = SseTransport.CLOSED

  readyState: number = SseTransport.CONNECTING

  private readonly baseUrl: string
  private sessionId: string | null = null
  // Sent on every POST so a takeover replica re-authenticates without a round-trip.
  private cachedPassword: string | null = null
  private outbound: PendingFrame[] = []
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  // Concurrent POSTs are disallowed; the next flush waits on this (capped).
  private inFlightPost: Promise<void> | null = null
  // One flush waits at a time; it sends whatever queued up meanwhile.
  private flushWaiting = false
  // Superseded readers keep draining until the server ends them; shutdown
  // cancels them all so a hung response can't fire events past CLOSED.
  private readonly activeReaders = new Set<ReadableStreamDefaultReader<Uint8Array>>()
  private readonly fetchAbort = new AbortController()
  // Bumped when a POST is issued, before its fetch, so a reader can tell
  // whether it is still the live downstream (seq === postSeq) or superseded.
  private postSeq = 0
  // HTTP response bodies can drain out of POST order. Once a successor
  // has delivered a frame, an older response must not roll state back.
  private lastDispatchedSeq = 0
  private downstreamWatchdog: ReturnType<typeof setTimeout> | null = null

  constructor(wsUrl: string) {
    super()
    this.baseUrl = wsUrlToSseUrl(wsUrl)
    // An empty POST opens the session before any consumer frames arrive.
    this.scheduleFlush(/* now= */ true)
  }

  send(data: string): void {
    if (this.readyState === SseTransport.CLOSED) {
      throw new Error('sse-transport: send on closed transport')
    }
    let frame: PendingFrame
    try { frame = JSON.parse(data) as PendingFrame }
    catch (err) { throw new Error(`sse-transport: send received non-JSON payload: ${(err as Error).message}`, { cause: err }) }
    // `authenticate` isn't sent as a frame: its password rides every POST
    // body (the server re-synthesises the frame from `body.password`).
    if (frame.type === 'authenticate' && typeof frame['password'] === 'string') {
      this.cachedPassword = frame['password']
    } else {
      this.outbound.push(frame)
    }
    this.scheduleFlush()
  }

  close(): void { this.shutdown() }

  private scheduleFlush(now: boolean = false): void {
    if (this.readyState === SseTransport.CLOSED) return
    if (this.flushTimer != null) {
      if (!now) return
      clearTimeout(this.flushTimer)
    }
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      void this.flush()
    }, now ? 0 : FLUSH_DELAY_MS)
  }

  private armDownstreamWatchdog(): void {
    if (this.readyState === SseTransport.CLOSED) return
    if (this.downstreamWatchdog != null) clearTimeout(this.downstreamWatchdog)
    this.downstreamWatchdog = setTimeout(() => {
      this.downstreamWatchdog = null
      if (this.readyState === SseTransport.CLOSED) return
      console.warn('sse-transport: no downstream activity within the liveness window; reconnecting')
      this.shutdown()
    }, downstreamTimeoutMs)
    // Don't keep a Node event loop alive (browser timer ids are numbers).
    this.downstreamWatchdog.unref?.()
  }

  private async flush(): Promise<void> {
    if (this.readyState === SseTransport.CLOSED || this.flushWaiting) return
    if (this.inFlightPost) {
      this.flushWaiting = true
      const timer = new Promise<void>((resolve) => { setTimeout(resolve, FLUSH_MAX_WAIT_MS) })
      await Promise.race([this.inFlightPost.catch(() => {}), timer])
      this.flushWaiting = false
    }
    if (this.readyState === SseTransport.CLOSED) return
    const frames = this.outbound
    this.outbound = []
    const body: { id?: string; password?: string; frames?: PendingFrame[] } = {}
    if (this.sessionId != null) body.id = this.sessionId
    if (this.cachedPassword != null) body.password = this.cachedPassword
    if (frames.length > 0) body.frames = frames
    // Issuing a POST opens a fresh downstream, so it refreshes the watchdog
    // before the first byte lands (covers the takeover gap).
    const seq = ++this.postSeq
    this.armDownstreamWatchdog()
    const post = (async (): Promise<void> => {
      let res: Response
      try {
        res = await fetch(this.baseUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          credentials: 'same-origin',
          signal: this.fetchAbort.signal,
        })
      } catch (err) {
        // Quiet when shutdown aborted us; otherwise the outer transport reconnects.
        if (this.readyState !== SseTransport.CLOSED) {
          console.warn('sse-transport: POST failed:', err)
        }
        this.shutdown()
        return
      }
      if (!res.ok) {
        if (this.readyState !== SseTransport.CLOSED) {
          console.warn(`sse-transport: POST ${res.status} ${res.statusText}; closing`)
        }
        this.shutdown()
        return
      }
      const stream = res.body
      if (!stream) {
        this.shutdown()
        return
      }
      // Read the body in the background so this POST settles on headers,
      // releasing the next flush.
      void this.consumeStream(stream, seq)
    })()
    this.inFlightPost = post
    post.finally(() => { if (this.inFlightPost === post) this.inFlightPost = null })
  }

  private async consumeStream(stream: ReadableStream<Uint8Array>, seq: number): Promise<void> {
    const reader = stream.getReader()
    this.activeReaders.add(reader)
    const parser = new SseParser()
    const decoder = new TextDecoder()
    let reachedEof = false
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) { reachedEof = true; break }
        if (this.readyState === SseTransport.CLOSED) return
        // Any byte (keepalives included) proves the live downstream alive.
        // A superseded reader must not refresh it, or it could mask a dead
        // live stream.
        if (seq === this.postSeq) this.armDownstreamWatchdog()
        const events = parser.parse(decoder.decode(value, { stream: true }))
        for (const ev of events) this.dispatchOrderedEvent(ev, seq)
      }
      if (this.readyState !== SseTransport.CLOSED) {
        const tail = decoder.decode()
        if (tail.length > 0) {
          for (const ev of parser.parse(tail)) this.dispatchOrderedEvent(ev, seq)
        }
      }
      // A bare EOF on the live downstream is a silent death (server restart,
      // proxy drop) nothing else would notice; on a superseded reader it is
      // the normal takeover.
      if (reachedEof && this.readyState !== SseTransport.CLOSED && seq === this.postSeq) {
        console.warn('sse-transport: live downstream closed without a close frame; reconnecting')
        this.shutdown()
      }
    } catch (err) {
      // Same split: a superseded reader can error (RST) on takeover.
      if (this.readyState !== SseTransport.CLOSED && seq === this.postSeq) {
        console.warn('sse-transport: stream read failed:', err)
        this.shutdown()
      }
    } finally {
      this.activeReaders.delete(reader)
      try { reader.releaseLock() } catch {}
    }
  }

  private dispatchOrderedEvent(ev: { event: string; data: string }, seq: number): void {
    if (this.readyState === SseTransport.CLOSED) return
    if (seq < this.lastDispatchedSeq) {
      // Do not silently lose an ack or apply an old inventory/lineage.
      // Reconnect runs a complete subscription and retries pending saves;
      // socket-transport also invalidates the prior generation's work.
      this.shutdown()
      return
    }
    this.lastDispatchedSeq = seq
    this.dispatchEvent_(ev)
  }

  private dispatchEvent_(ev: { event: string; data: string }): void {
    if (ev.event === 'session') {
      this.sessionId = ev.data
      if (this.readyState === SseTransport.CONNECTING) {
        this.readyState = SseTransport.OPEN
        this.dispatchEvent(new Event('open'))
      }
      return
    }
    if (ev.event === 'close') {
      // Server-initiated graceful close; forward `{code, reason}` so the
      // outer transport can skip reconnect backoff on 1001, as for WS.
      let code: number | undefined
      let reason: string | undefined
      try {
        const parsed = JSON.parse(ev.data) as { code?: unknown; reason?: unknown }
        if (typeof parsed.code === 'number') code = parsed.code
        if (typeof parsed.reason === 'string') reason = parsed.reason
      } catch {}
      this.shutdown(code, reason)
      return
    }
    if (ev.event === '' || ev.event === 'message') {
      if (this.readyState !== SseTransport.OPEN) return
      this.dispatchEvent(new MessageEvent('message', { data: ev.data }))
    }
  }

  // A plain `Event` with `code`/`reason` attached: `CloseEvent` is missing
  // in some Node test envs.
  private shutdown(code?: number, reason?: string): void {
    if (this.readyState === SseTransport.CLOSED) return
    this.readyState = SseTransport.CLOSING
    if (this.flushTimer != null) { clearTimeout(this.flushTimer); this.flushTimer = null }
    if (this.downstreamWatchdog != null) { clearTimeout(this.downstreamWatchdog); this.downstreamWatchdog = null }
    try { this.fetchAbort.abort() } catch {}
    for (const reader of this.activeReaders) {
      try { reader.cancel().catch(() => {}) } catch {}
    }
    this.activeReaders.clear()
    this.readyState = SseTransport.CLOSED
    const event: Event & { code?: number; reason?: string } = new Event('close')
    if (code != null) event.code = code
    if (reason != null) event.reason = reason
    this.dispatchEvent(event)
  }
}
