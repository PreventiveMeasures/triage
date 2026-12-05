// WS fan-out hub: the subscriber registry plus backpressure-aware send /
// broadcast. Local-only by design: callers that also need cross-instance
// fan-out publish to the pubsub bus alongside (./pubsub.ts).

import type { WebSocket } from 'ws'
import { Buffer } from 'node:buffer'
import type { PeerRegistry } from './peer.ts'

export type Hub = {
  // Buffer broadcasts during async subscription snapshots. The returned
  // release flushes them after the snapshot/chain replies, preserving order.
  pauseBroadcasts(socket: WebSocket): () => void
  subscribe(socket: WebSocket, tag: string): void
  unsubscribeAll(socket: WebSocket): void
  send(socket: WebSocket, msg: object): void
  sendRaw(socket: WebSocket, payload: string): void
  // `except` is the WS originator (no echo); REST-originated broadcasts
  // pass null and reach every subscriber.
  broadcast(tag: string, msg: object, except: WebSocket | null): void
  // Relays an already-serialised remote-instance event; no `except`, since
  // the originator is on another instance.
  broadcastLocalRaw(tag: string, payload: string): void
}

export function createHub(deps: { peers: PeerRegistry; maxBufferedBytes: number; debug: boolean }): Hub {
  const { peers, maxBufferedBytes, debug } = deps
  // The per-socket reverse index lives on `Peer.tags`.
  const subscribers = new Map<string, Set<WebSocket>>()
  const paused = new WeakMap<WebSocket, { depth: number; payloads: string[]; bytes: number }>()

  function pauseBroadcasts(socket: WebSocket): () => void {
    const pending = paused.get(socket) ?? { depth: 0, payloads: [], bytes: 0 }
    pending.depth++
    paused.set(socket, pending)
    let released = false
    return () => {
      if (released) return
      released = true
      if (--pending.depth > 0 || paused.get(socket) !== pending) return
      paused.delete(socket)
      for (const payload of pending.payloads) sendRaw(socket, payload)
      pending.payloads.length = 0
    }
  }

  function subscribe(socket: WebSocket, tag: string): void {
    let set = subscribers.get(tag)
    if (!set) { set = new Set(); subscribers.set(tag, set) }
    set.add(socket)
    peers.get(socket)?.tags.add(tag)
  }

  function unsubscribeAll(socket: WebSocket): void {
    const pending = paused.get(socket)
    if (pending) pending.payloads.length = 0
    paused.delete(socket)
    const tags = peers.get(socket)?.tags
    if (!tags) return
    for (const tag of tags) {
      const set = subscribers.get(tag)
      if (!set) continue
      set.delete(socket)
      if (set.size === 0) subscribers.delete(tag)
    }
  }

  function send(socket: WebSocket, msg: object): void {
    sendRaw(socket, JSON.stringify(msg))
  }

  function sendRaw(socket: WebSocket, payload: string): void {
    if (socket.readyState !== socket.OPEN) return
    // A slow / blackholed peer accumulates unsent bytes without bound, and
    // ping/pong alone would keep it alive; drop and terminate past the cap.
    if (socket.bufferedAmount > maxBufferedBytes) {
      if (debug) console.warn(`drop broadcast: socket buffered ${socket.bufferedAmount}B > cap`)
      try { socket.terminate() } catch {}
      return
    }
    // readyState can flip to CLOSING after the check; a throw here would
    // abort the broadcast loop for every later subscriber.
    try { socket.send(payload) } catch {}
  }

  function broadcast(tag: string, msg: object, except: WebSocket | null): void {
    const set = subscribers.get(tag)
    // Stringify once for all subscribers (multi-MB ciphertexts × N).
    if (set) fanOut(set, JSON.stringify(msg), except)
  }

  function broadcastLocalRaw(tag: string, payload: string): void {
    const set = subscribers.get(tag)
    if (set) fanOut(set, payload, null)
  }

  function fanOut(set: Set<WebSocket>, payload: string, except: WebSocket | null): void {
    const payloadBytes = Buffer.byteLength(payload)
    // Snapshot: a socket closing mid-loop runs `unsubscribeAll`, mutating `set`.
    for (const s of [...set]) {
      if (s === except) continue
      const pending = paused.get(s)
      if (!pending) { sendRaw(s, payload); continue }
      pending.bytes += payloadBytes
      if (pending.bytes > maxBufferedBytes) {
        // Snapshot waits must obey the same memory bound as socket writes.
        pending.payloads.length = 0
        paused.delete(s)
        try { s.terminate() } catch {}
        continue
      }
      pending.payloads.push(payload)
    }
  }

  return { pauseBroadcasts, subscribe, unsubscribeAll, send, sendRaw, broadcast, broadcastLocalRaw }
}
