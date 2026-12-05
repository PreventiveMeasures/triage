// Per-connection state for the SSE+POST fallback, mimicking the subset of
// `ws.WebSocket` that setupPeerConnection, the hub and the lifecycle read
// (`readyState` + constants, send / close / terminate / ping,
// `bufferedAmount`, and the message / close / error events), so the shared
// dispatcher can't tell the transports apart. Each session writes to the
// latest POST's response; inbound frames arrive via `receiveMessage`.

import { EventEmitter } from 'node:events'
import type { Buffer } from 'node:buffer'
import type { ServerResponse } from 'node:http'

// TCP keepalive idle delay for the downstream socket. With no client ping, a
// quiet session whose client vanished without a FIN surfaces only when the
// kernel's probes fail (this delay plus the OS probe interval × count). Behind
// a buffering proxy this probes the proxy hop, not the client.
const SOCKET_KEEPALIVE_MS = 30_000

// One SSE event per frame; each line becomes its own `data:` field (the client
// parser rejoins them with `\n`).
function dataLines(text: string): string {
  return text.split('\n').map((l) => `data: ${l}`).join('\n')
}

export class SseSession extends EventEmitter {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3
  // Instance copies so `socket.OPEN` reads as on a `ws.WebSocket`.
  readonly CONNECTING = SseSession.CONNECTING
  readonly OPEN = SseSession.OPEN
  readonly CLOSING = SseSession.CLOSING
  readonly CLOSED = SseSession.CLOSED

  readyState: number = SseSession.OPEN
  private currentRes: ServerResponse | null

  constructor(res: ServerResponse) {
    super()
    this.currentRes = res
    this.wireResponse(res)
  }

  // Only the current response's close / error are session-level signals: a
  // swapped-out response closing (or erroring on its final flush) must not
  // tear down or flag a healthy session.
  private wireResponse(res: ServerResponse): void {
    try { res.socket?.setKeepAlive(true, SOCKET_KEEPALIVE_MS) } catch {}
    res.on('close', () => {
      if (res !== this.currentRes) return
      if (this.readyState === SseSession.CLOSED) return
      this.readyState = SseSession.CLOSED
      this.currentRes = null
      this.emit('close')
    })
    res.on('error', (err: Error) => {
      if (res !== this.currentRes) return
      this.emit('error', err)
    })
  }

  private write(chunk: string): void {
    if (this.readyState !== SseSession.OPEN) return
    try { this.currentRes?.write(chunk) } catch {}
  }

  // Swaps in the latest POST's response. Returns false when the session is
  // no longer open (the caller then handles `res` itself).
  attachResponse(res: ServerResponse): boolean {
    if (this.readyState !== SseSession.OPEN) return false
    const prev = this.currentRes
    this.currentRes = res
    this.wireResponse(res)
    // End the old stream only after the new one is wired so a racing
    // broadcast lands on the new response; `end()` flushes already-written
    // frames before FIN.
    if (prev) { try { prev.end() } catch {} }
    return true
  }

  // The SSE equivalent of `ws`'s `bufferedAmount`, read by the hub's
  // backpressure cap.
  get bufferedAmount(): number {
    return this.currentRes?.writableLength ?? 0
  }

  send(payload: string | Buffer): void {
    this.write(`${dataLines(typeof payload === 'string' ? payload : payload.toString('utf8'))}\n\n`)
  }

  // Named SSE event (e.g. `session` for the continuation token); not part of
  // the WebSocket-shaped surface.
  writeEvent(event: string, data: string): void {
    this.write(`event: ${event}\n${dataLines(data)}\n\n`)
  }

  // SSE has no close code, so a server-initiated close sends a `close` event
  // carrying `{ code, reason }`; the client then skips its reconnect backoff.
  // 'close' is emitted explicitly because wireResponse's listener ignores the
  // later async res-close once readyState is CLOSED; without it the session
  // map and hub subscriptions would leak.
  close(code?: number, reason?: string): void {
    if (this.readyState === SseSession.CLOSED) return
    const res = this.currentRes
    if (this.readyState === SseSession.OPEN && code != null && res) {
      try { res.write(`event: close\ndata: ${JSON.stringify({ code, reason: reason ?? '' })}\n\n`) } catch {}
    }
    this.readyState = SseSession.CLOSING
    if (res) { try { res.end() } catch {} }
    this.currentRes = null
    this.readyState = SseSession.CLOSED
    this.emit('close')
  }

  // Force-tear without flushing, like `ws.terminate()`. Emits 'close'
  // explicitly for the same reason as close().
  terminate(): void {
    if (this.readyState === SseSession.CLOSED) return
    this.readyState = SseSession.CLOSED
    const res = this.currentRes
    this.currentRes = null
    if (res) { try { res.destroy() } catch {} }
    this.emit('close')
  }

  // Keepalive `:` comment (ignored by the client parser) so proxies don't
  // idle-close the stream. Not a liveness probe: a write to a half-open
  // socket just buffers.
  ping(): void {
    this.write(':\n\n')
  }

  // `isBinary=false`: the SSE+POST plane is JSON-only.
  receiveMessage(data: Buffer): void {
    if (this.readyState !== SseSession.OPEN) return
    this.emit('message', data, false)
  }
}
