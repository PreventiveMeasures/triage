// When triageSync probes for an auth proxy, and how long it keeps the answer,
// end to end but for the server. tests/proxy-auth-detect.test.js has the
// probe itself.
import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { addWorkspace, overSse, resetSync, waitFor } from './_sync-client.js'
import { setProxyAuthRequired } from '../client/sync/proxy-auth-detect.ts'
import { setProxyAuthProbeTimings, triageSync } from '../client/sync/triage-sync.ts'

describe('triage-sync: auth-proxy probe orchestration', () => {
  afterEach(async () => {
    await resetSync()
    setProxyAuthProbeTimings({ initialMs: 6_000, reprobeMs: 30_000 })
    setProxyAuthRequired(false)
  })

  it('latches proxyAuthRequired when an offline connection probes to an opaque redirect, and clears on disable', async (t) => {
    let probes = 0
    overSse(t, (_pathname, init) => {
      if ((init?.method ?? 'GET') === 'GET' && init?.redirect === 'manual') {
        probes++
        return { type: 'opaqueredirect', status: 0 }
      }
      // A session stream that never emits leaves the client offline, as such
      // a redirect does, yet not reconnecting over and over.
      return { ok: true, status: 200, statusText: 'OK', body: new ReadableStream() }
    })
    setProxyAuthProbeTimings({ initialMs: 20 })
    assert.equal(triageSync.proxyAuthRequired, false, 'clean before any probe')
    await addWorkspace([]) // without any, sync is off
    triageSync.setServerUrl('ws://proxy.invalid/api/sync')
    await waitFor(() => triageSync.status === 'offline', 'status reaches offline')
    await waitFor(() => triageSync.proxyAuthRequired === true, 'proxy-auth latched after probe')
    assert.ok(probes >= 1, 'the probe GET actually fired')
    triageSync.setEnabled(false)
    assert.equal(triageSync.proxyAuthRequired, false, 'latch cleared on disable')
  })
})
