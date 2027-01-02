// The detector of an auth proxy (e.g. Cloudflare Access) before the sync
// relay, which turns a connection stuck offline into "reload to sign in"; and
// triageSync handing its latch to the UI. When it probes is in
// tests/proxy-auth-orchestration.test.js.
import './_polyfills.js'
import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { onProxyAuthRequired, probeProxyAuth, proxyAuthRequired, setProxyAuthRequired } from '../client/sync/proxy-auth-detect.ts'
import { triageSync } from '../client/sync/triage-sync.ts'

describe('proxy-auth-detect: probeProxyAuth', () => {
  for (const [name, fetch, expected] of [
    ['reports true on an opaque-redirect response (a relay-origin redirect to a login proxy)', () => Promise.resolve({ type: 'opaqueredirect', status: 0 }), true],
    ['reports false on an ordinary (non-redirect) response — a real outage is not proxy auth', () => Promise.resolve({ type: 'basic', status: 405 }), false],
    ['reports false when fetch throws (offline / DNS failure / CORS)', () => Promise.reject(new TypeError('Failed to fetch')), false],
    ['reports false when fetch is unavailable', undefined, false],
  ]) {
    it(name, async (t) => {
      t.mock.property(globalThis, 'fetch', fetch)
      assert.equal(await probeProxyAuth('ws://test.invalid/api/sync'), expected)
    })
  }

  it('probes the relay /sse HTTP URL with a no-store, manual-redirect GET', async (t) => {
    const { mock } = t.mock.method(globalThis, 'fetch', () => Promise.resolve({ type: 'basic', status: 405 }))
    await probeProxyAuth('wss://app.example/api/sync')
    assert.deepEqual(mock.calls.map((call) => call.arguments), [
      ['https://app.example/api/sync/sse', { method: 'GET', redirect: 'manual', cache: 'no-store', credentials: 'same-origin' }],
    ])
  })

  it('reports false for an empty URL without calling fetch', async (t) => {
    const { mock } = t.mock.method(globalThis, 'fetch', () => Promise.resolve({ type: 'opaqueredirect' }))
    assert.equal(await probeProxyAuth(''), false)
    assert.equal(mock.callCount(), 0)
  })
})

describe('proxy-auth-detect: required latch', () => {
  afterEach(() => { setProxyAuthRequired(false) })

  it('starts false', () => {
    assert.equal(proxyAuthRequired(), false)
  })

  // Subscribing delivers the current value on a microtask, so not within the
  // tests that never await.
  it('setProxyAuthRequired flips the latch and fires listeners only on a real change', () => {
    const seen = []
    const off = onProxyAuthRequired((v) => seen.push(v))
    setProxyAuthRequired(true)
    setProxyAuthRequired(true)
    setProxyAuthRequired(false)
    assert.deepEqual(seen, [true, false])
    assert.equal(proxyAuthRequired(), false)
    off()
  })

  it('onProxyAuthRequired fires once on subscribe with the current value', async () => {
    setProxyAuthRequired(true)
    const seen = []
    const off = onProxyAuthRequired((v) => seen.push(v))
    await delay(0)
    assert.deepEqual(seen, [true])
    off()
  })

  it('unsubscribe stops further notifications', () => {
    const seen = []
    onProxyAuthRequired((v) => seen.push(v))()
    setProxyAuthRequired(true)
    assert.deepEqual(seen, [], 'no events after unsubscribe')
  })
})

describe('triage-sync: proxyAuthRequired wiring', () => {
  afterEach(() => { setProxyAuthRequired(false) })

  it('exposes the detector latch via triageSync.proxyAuthRequired', () => {
    assert.equal(triageSync.proxyAuthRequired, false)
    setProxyAuthRequired(true)
    assert.equal(triageSync.proxyAuthRequired, true)
  })

  it('triageSync.onProxyAuthRequired delegates to the detector listeners', async () => {
    const seen = []
    const off = triageSync.onProxyAuthRequired((v) => seen.push(v))
    await delay(0)
    setProxyAuthRequired(true)
    assert.deepEqual(seen, [false, true])
    off()
  })
})
