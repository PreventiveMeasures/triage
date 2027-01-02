// The bus between server instances (`server-e2e/pubsub.ts`), its LISTEN and NOTIFY against an in-process Postgres (PGlite).
import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { startPglite } from './_pglite.js'

import { CHANNEL, createNeonPubSub, createNoopPubSub } from '../server-e2e/pubsub.ts'

const pg = await startPglite()
after(() => pg.close())

// What the pubsub uses of the Neon driver's `Client`, over PGlite. The first `failConnects` connects fail; with `hangConnect` each
// waits, as on a handshake never answered, until `end()` aborts it.
function clients({ failConnects = 0, hangConnect = false } = {}) {
  let connects = 0
  return () => {
    let abortConnect, onNotification, unlisten
    return {
      async connect() {
        connects += 1
        if (connects <= failConnects) throw new Error(`fake connect failure #${connects}`)
        if (hangConnect) await new Promise((_resolve, reject) => { abortConnect = reject })
      },
      async query(text, params) {
        const [, channel] = /^LISTEN\s+(\w+)/u.exec(text) ?? []
        if (!channel) return pg.query(text, params)
        unlisten = await pg.listen(channel, payload => onNotification?.({ channel, payload }))
        return { rows: [] }
      },
      async end() {
        abortConnect?.(new Error('client end()'))
        await unlisten?.()
        onNotification = null
      },
      on(event, listener) { if (event === 'notification') onNotification = listener },
      once() {},
    }
  }
}

const neonPubSub = ({ failConnects, hangConnect, ...options } = {}) =>
  createNeonPubSub({ newClient: clients({ failConnects, hangConnect }), debug: false, ...options })

// An instance that listens until the test ends; `seen` has the messages it was handed.
async function listening(t, options) {
  const ps = neonPubSub(options), seen = []
  t.after(() => ps.stop())
  await ps.start((msg) => { seen.push(msg); return Promise.resolve() })
  return { ps, seen }
}

const notify = payload => pg.query('SELECT pg_notify($1, $2)', [CHANNEL, payload])
// As another instance publishes.
const publishForeign = msg => notify(JSON.stringify({ sender: 'foreign', ...msg }))

describe('createNoopPubSub', () => {
  it('start / publish / stop are all no-ops that resolve immediately', async () => {
    const ps = createNoopPubSub(), seen = []
    await ps.start((msg) => { seen.push(msg); return Promise.resolve() })
    ps.publish({ kind: 'rev', tag: 'tag-A', id: 'id-1' })
    ps.publish({ kind: 'objput', tag: 'tag-A', res: 'res-1' })
    ps.publish({ kind: 'objdel', tag: 'tag-A', res: 'res-1', ver: 7 })
    await delay(10)
    assert.deepEqual(seen, [])
    await ps.stop()
  })
})

describe('createNeonPubSub — LISTEN/NOTIFY round-trip on PGlite', () => {
  it('routes a publish through pg_notify and into the handler', async t => {
    const { ps } = await listening(t), { seen } = await listening(t)
    ps.publish({ kind: 'rev', tag: 'tag-A', id: 'id-1' })
    await t.waitFor(() => assert.equal(seen.length, 1), { interval: 5 })
    assert.deepEqual(seen, [{ kind: 'rev', tag: 'tag-A', id: 'id-1' }])
  })

  it('skips notifications carrying our own sender id (Postgres delivers NOTIFY back to publishers)', async t => {
    const { ps, seen } = await listening(t)
    ps.publish({ kind: 'rev', tag: 'tag-A', id: 'self-1' })
    ps.publish({ kind: 'objput', tag: 'tag-A', res: 'self-res' })
    await delay(50)
    assert.deepEqual(seen, [])
  })

  it('parses all three message kinds; drops malformed payloads', async t => {
    const { seen } = await listening(t)
    const valid = [
      { kind: 'rev', tag: 't', id: 'r1' },
      { kind: 'objput', tag: 't', res: 'p1' },
      { kind: 'objdel', tag: 't', res: 'p1', ver: 3 }, // from an older version, which sends no incarnation
      { kind: 'objdel', tag: 't', res: 'p2', ver: 7, incarnation: 'incarnation-A' },
    ]
    for (const msg of valid) await publishForeign(msg)
    for (const malformed of [
      { kind: 'rev', tag: 't' },
      { kind: 'rev', tag: 't', id: 7 },
      { kind: 'rev', id: 'r' },
      { kind: 'objput', tag: 't' },
      { kind: 'objdel', tag: 't', res: 'r' },
      { kind: 'objdel', tag: 't', res: 'r', ver: 1.5 },
      { kind: 'objdel', tag: 't', res: 'r', ver: 1, incarnation: null },
      { kind: 'objdel', tag: 't', res: 'r', ver: 1, incarnation: 42 },
      { kind: 'objdel', tag: 't', res: 'r', ver: 1, incarnation: '' },
      { kind: 'unknown', tag: 't' },
    ]) await publishForeign(malformed)
    await notify('not-json')
    await t.waitFor(() => assert.ok(seen.length >= 4), { interval: 5 })
    await delay(30)
    assert.deepEqual(seen, valid)
  })

  it('retries `connect` with backoff on transient failure', async t => {
    const { seen } = await listening(t, { failConnects: 2, reconnectBaseMs: 5, reconnectCapMs: 20 })
    await publishForeign({ kind: 'rev', tag: 't', id: 'after-retry' })
    await t.waitFor(() => assert.equal(seen.length, 1), { interval: 5 })
    assert.deepEqual(seen, [{ kind: 'rev', tag: 't', id: 'after-retry' }])
  })

  it('publish dropped silently when client is disconnected (start hasn\'t resolved yet)', () => {
    const ps = neonPubSub()
    assert.doesNotThrow(() => {
      ps.publish({ kind: 'rev', tag: 't', id: 'x' })
      ps.publish({ kind: 'objdel', tag: 't', res: 'r', ver: 1 })
    })
  })

  it("stop is safe to call even when start hasn't resolved", async () => {
    const ps = neonPubSub()
    const starting = ps.start(() => Promise.resolve()).catch(() => {})
    await ps.stop()
    await starting
  })

  it('stop unblocks a hung `c.connect()` by ending the in-flight client', async () => {
    // Else a SIGTERM would hang on a database that never answers the handshake.
    const ps = neonPubSub({ hangConnect: true })
    const starting = ps.start(() => Promise.resolve()).catch(() => {})
    await delay(20)
    const t0 = Date.now()
    await ps.stop()
    const elapsed = Date.now() - t0
    assert.ok(elapsed < 500, `stop should not hang on a stuck connect; took ${elapsed}ms`)
    await starting
  })

  it('stop drains in-flight handler promises before returning', async () => {
    // The server closes its database right after, which a handler still reads.
    const entered = Promise.withResolvers(), ps = neonPubSub()
    let completed = false
    await ps.start(async () => {
      entered.resolve()
      await delay(100)
      completed = true
    })
    await publishForeign({ kind: 'rev', tag: 't', id: 'slow' })
    await entered.promise
    assert.equal(completed, false, 'handler must still be in flight')
    await ps.stop()
    assert.equal(completed, true, 'stop() must await in-flight handlers')
  })

  it('stop kicks the reconnect-backoff sleep out promptly (no `capMs` stall on SIGTERM)', async t => {
    const warn = t.mock.method(console, 'warn', () => {})
    const ps = neonPubSub({ failConnects: 5, reconnectBaseMs: 10_000, reconnectCapMs: 10_000 })
    const starting = ps.start(() => Promise.resolve()).catch(() => {})
    // It says so as it goes to sleep.
    await t.waitFor(() => assert.match(String(warn.mock.calls[0]?.arguments[0]), /retrying in 10000ms/u), { interval: 5 })
    const t0 = Date.now()
    await ps.stop()
    const elapsed = Date.now() - t0
    assert.ok(elapsed < 1_000, `stop should not stall on the backoff sleep; took ${elapsed}ms`)
    await starting
  })
})
