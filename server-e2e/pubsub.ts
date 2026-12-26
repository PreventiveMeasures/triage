// Cross-instance pub/sub, since the hub only reaches local peers. SQLite mode is
// single-process (no-op); Neon mode uses LISTEN/NOTIFY on one long-lived
// `Client`, as the stateless HTTP `neon()` callable can't LISTEN.

import { randomBytes } from 'node:crypto'
import { errStack } from './util.ts'

// Also the SQL identifier we LISTEN on, so it must stay a valid unquoted
// Postgres identifier.
export const CHANNEL = 'triage_bus'

// How long `stop()` waits for the session to close.
const END_GRACE_MS = 1_000

// NOTIFY caps payloads at ~8 KB, so rev / objput are lookup hints (the receiver
// re-fetches the row); objdel inlines its data since the row is gone.
// `incarnation` is optional only for messages from older relay instances.
export type BusMessage =
  | { kind: 'rev'; tag: string; id: string }
  | { kind: 'objput'; tag: string; res: string }
  | { kind: 'objdel'; tag: string; res: string; ver: number; incarnation?: string }

// A failure is logged without stopping the LISTEN loop; a missed broadcast
// is recovered by the chain re-pull on the client's next subscribe.
export type BusHandler = (msg: BusMessage) => Promise<void>

export type PubSub = {
  // Resolves once LISTEN is active. Publishes while disconnected drop.
  start: (onMessage: BusHandler) => Promise<void>
  publish: (msg: BusMessage) => void
  stop: () => Promise<void>
}

export function createNoopPubSub(): PubSub {
  return {
    // eslint-disable-next-line require-await
    start: async () => {},
    publish: () => {},
    // eslint-disable-next-line require-await
    stop: async () => {},
  }
}

// The slice of the driver's pg-compatible `Client` the LISTEN loop uses,
// declared structurally so the peer dep stays optional.
export type NeonClient = {
  connect: () => Promise<void>
  query: (text: string, params?: readonly unknown[]) => Promise<unknown>
  end: () => Promise<void>
  on: {
    (event: 'notification', listener: (msg: { channel: string; payload?: string }) => void): void
    (event: 'error', listener: (err: Error) => void): void
  }
}

export type NeonClientCtor = new (connectionString: string) => NeonClient

export type NeonPubSubDeps = {
  // A factory so the peer dep loads lazily and tests can inject a PGlite shim.
  newClient: () => NeonClient
  debug: boolean
  // Reconnect backoff seed and cap; tests shrink them.
  reconnectBaseMs?: number
  reconnectCapMs?: number
}

type NeonState = {
  newClient: () => NeonClient
  debug: boolean
  baseMs: number
  capMs: number
  // Per-process id stamped on every publish: Postgres delivers NOTIFY back
  // to the publisher, whose local broadcast already happened.
  senderId: string
  // Set once connected but before LISTEN, so the error listener's
  // `state.client === c` gate covers the LISTEN window. Not earlier: ending a
  // client mid-handshake makes the driver throw from a timer.
  client: NeonClient | null
  handler: BusHandler | null
  stopped: boolean
  // The in-flight (re)connect: only one runs at a time. `stop()` doesn't await it,
  // as a blackholed handshake never settles; it ends its own client instead.
  connectAttempt: Promise<void> | null
  attempt: number
  // Wakes a backoff sleep so `stop()` needn't wait up to `capMs`.
  cancelSleep: (() => void) | null
  // Awaited by `stop()`, which runs before the DB handle closes, so no
  // handler is mid-query against a closed DB.
  pendingHandlers: Set<Promise<void>>
}

function dispatchNotification(state: NeonState, n: { channel: string; payload?: string }): void {
  if (n.channel !== CHANNEL) return
  if (typeof n.payload !== 'string') return
  let parsed: { sender?: unknown; kind?: unknown } & Record<string, unknown>
  try { parsed = JSON.parse(n.payload) as typeof parsed }
  catch { return }
  if (parsed.sender === state.senderId) return
  const msg = parseBusMessage(parsed)
  if (!msg) return
  const fn = state.handler
  if (!fn) return
  // Fire-and-forget so a slow handler can't queue notifications behind it.
  const promise: Promise<void> = fn(msg).catch((err) => {
    console.warn('pubsub: handler error:', errStack(err))
  }).finally(() => { state.pendingHandlers.delete(promise) })
  state.pendingHandlers.add(promise)
}

// Never awaited without a limit: the driver's `end()` resolves on the connection's
// 'end' event, which a connection already gone doesn't emit again.
async function endClient(c: NeonClient): Promise<void> {
  try { await c.end() } catch {}
}

// One connect attempt; resolves once LISTEN is registered.
async function tryConnect(state: NeonState): Promise<void> {
  const c = state.newClient()
  try {
    await c.connect()
    if (state.stopped) throw new Error('stopped while connecting')
    state.client = c
    c.on('notification', (n) => dispatchNotification(state, n))
    // Reconnect from a microtask so a notification in progress finishes
    // first; the gate skips errors from clients already replaced. The driver
    // emits two for one abrupt drop, and one without a listener would throw.
    c.on('error', (err) => {
      if (state.debug) console.warn('pubsub: client error:', errStack(err))
      queueMicrotask(() => { if (state.client === c) void reconnect(state) })
    })
    await c.query(`LISTEN ${CHANNEL}`)
  } catch (err) {
    // A racing `stop()` may already have cleared and ended this client.
    if (state.client === c) state.client = null
    void endClient(c)
    throw err
  }
}

async function connectAndListen(state: NeonState): Promise<void> {
  // oxlint-disable-next-line no-unmodified-loop-condition
  while (!state.stopped) {
    try {
      await tryConnect(state)
      state.attempt = 0
      if (state.debug) console.log(`pubsub: LISTEN ${CHANNEL} (sender ${state.senderId})`)
      return
    } catch (err) {
      if (state.stopped) return
      state.attempt += 1
      const delay = Math.min(state.capMs, state.baseMs * 2 ** Math.min(state.attempt - 1, 8))
      console.warn(`pubsub: connect failed (attempt ${state.attempt}), retrying in ${delay}ms:`, errStack(err))
      await cancellableSleep(state, delay)
    }
  }
}

// `settled` guards the timer-vs-cancel race (also satisfies oxlint's
// `no-multiple-resolved`).
function cancellableSleep(state: NeonState, ms: number): Promise<void> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (): void => {
      if (settled) return
      settled = true
      state.cancelSleep = null
      resolve()
    }
    const timer = setTimeout(finish, ms)
    timer.unref?.()
    state.cancelSleep = () => { clearTimeout(timer); finish() }
  })
}

async function reconnect(state: NeonState): Promise<void> {
  if (state.stopped) return
  const old = state.client
  state.client = null
  if (old) void endClient(old)
  // A drop during LISTEN is retried by the attempt itself; one right after it
  // finds the attempt still settling.
  while (state.connectAttempt) await state.connectAttempt
  if (state.stopped || state.client) return
  state.connectAttempt = connectAndListen(state).finally(() => { state.connectAttempt = null })
  await state.connectAttempt
}

// One Client serves both LISTEN and publish (`pg_notify` from the same
// session). Publishes are a best-effort accelerator: the DB is the source of
// truth, and clients catch up via the chain on their next subscribe.
export function createNeonPubSub(deps: NeonPubSubDeps): PubSub {
  const state: NeonState = {
    newClient: deps.newClient, debug: deps.debug,
    baseMs: deps.reconnectBaseMs ?? 1_000,
    capMs: deps.reconnectCapMs ?? 30_000,
    senderId: randomBytes(12).toString('base64url'),
    client: null, handler: null, stopped: false,
    connectAttempt: null, attempt: 0, cancelSleep: null,
    pendingHandlers: new Set(),
  }
  return {
    start: async (onMessage) => {
      state.handler = onMessage
      state.connectAttempt = connectAndListen(state)
      await state.connectAttempt.finally(() => { state.connectAttempt = null })
    },
    publish: (msg) => publish(state, msg),
    stop: async () => {
      state.stopped = true
      // Before the awaits, so a notification arriving during teardown drops.
      state.handler = null
      state.cancelSleep?.()
      // Closes the established session, which first sends what was just published.
      const c = state.client
      state.client = null
      if (c) {
        const { promise: graceOver, resolve } = Promise.withResolvers<void>()
        const timer = setTimeout(resolve, END_GRACE_MS)
        await Promise.race([endClient(c), graceOver])
        clearTimeout(timer)
      }
      if (state.pendingHandlers.size > 0) {
        await Promise.allSettled([...state.pendingHandlers])
      }
    },
  }
}

function publish(state: NeonState, msg: BusMessage): void {
  const c = state.client
  if (!c) {
    if (state.debug) console.warn('pubsub: publish dropped (no client):', msg.kind, msg.tag.slice(0, 12))
    return
  }
  // `pg_notify()` because a bare NOTIFY statement takes no bound params.
  const envelope = JSON.stringify({ sender: state.senderId, ...msg })
  // Fire-and-forget: the local fan-out already happened.
  c.query(`SELECT pg_notify($1, $2)`, [CHANNEL, envelope]).catch((err) => {
    if (state.debug) console.warn('pubsub: publish error:', errStack(err))
  })
}

// Validate a parsed payload; defends against bus poisoning by a peer running
// an older or custom build.
function parseBusMessage(raw: Record<string, unknown>): BusMessage | null {
  const tag = raw['tag']
  const kind = raw['kind']
  if (typeof tag !== 'string') return null
  if (kind === 'rev') {
    const id = raw['id']
    if (typeof id !== 'string') return null
    return { kind: 'rev', tag, id }
  }
  if (kind === 'objput') {
    const res = raw['res']
    if (typeof res !== 'string') return null
    return { kind: 'objput', tag, res }
  }
  if (kind === 'objdel') {
    const res = raw['res']
    const ver = raw['ver']
    if (typeof res !== 'string') return null
    if (typeof ver !== 'number' || !Number.isSafeInteger(ver)) return null
    const incarnation = raw['incarnation']
    if (incarnation === undefined) return { kind: 'objdel', tag, res, ver }
    if (typeof incarnation !== 'string' || incarnation.length === 0) return null
    return { kind: 'objdel', tag, res, ver, incarnation }
  }
  return null
}
