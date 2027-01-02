// Gzip expands up to ~1032:1, so `client/sync/sync-crypto.ts` caps what a peer's changeset may decompress to, and a bomb fails there
// rather than exhaust the tab's memory. Without a cap (local, trusted bytes) the read takes another path.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { gunzipBytes, gzipBytes } from '../common/gzip.js'

describe('gunzipBytes maxBytes cap', () => {
  it('uncapped round-trip is unchanged', async () => {
    const data = new Uint8Array(1024).fill(7)
    assert.deepEqual(await gunzipBytes(await gzipBytes(data)), data)
  })

  it('capped read yields identical bytes when within budget', async () => {
    // Large enough to come in several chunks, which the capped path joins itself.
    const data = new Uint8Array(1024 * 1024)
    for (let i = 0; i < data.length; i++) data[i] = i % 251
    const gz = await gzipBytes(data)
    assert.deepEqual(await gunzipBytes(gz, { maxBytes: 2 * 1024 * 1024 }), data)
  })

  it('rejects a payload expanding past the cap (decompression bomb)', async () => {
    const bomb = await gzipBytes(new Uint8Array(8 * 1024 * 1024))
    assert.ok(bomb.length < 64 * 1024, `bomb is small on the wire (${bomb.length}B)`)
    await assert.rejects(gunzipBytes(bomb, { maxBytes: 1024 * 1024 }), /decompressed size exceeds/u)
  })

  it('cap exactly at the decompressed size passes (boundary)', async () => {
    const data = new Uint8Array(4096).fill(3)
    const gz = await gzipBytes(data)
    assert.deepEqual(await gunzipBytes(gz, { maxBytes: 4096 }), data)
  })
})
