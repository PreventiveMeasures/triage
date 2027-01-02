// The v1 formulas, written out by hand. If one of these fails, what changed is the protocol: that takes a v2, not a new
// expectation here.

import './_polyfills.js'
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { Buffer } from 'node:buffer'
import { encodeUtf8 } from '../common/utf8.js'

const { computeRevisionId, buildAad, verifySavePayload } = await import('../client/sync/sync-crypto.ts')

const payload = { publicKeyB64: 'pk', base: null, keyframe: false, nonceB64: 'n', ciphertextB64: 'c' }

const zeros = (length) => Buffer.alloc(length).toString('base64url')

async function sha256b64url(str) {
  return Buffer.from(await crypto.subtle.digest('SHA-256', encodeUtf8(str))).toString('base64url')
}

describe('triage-sync v1 canonical formulas (golden)', () => {
  it('save canonical: <domain>\\n<pk>\\n<base>\\n<keyframe>\\n<nonce>\\n<ciphertext>', async () => {
    const expected = await sha256b64url('deepview-triage-sync.v1.save\npk\nbase-fixture\n\nn\nc')
    assert.equal(await computeRevisionId({ ...payload, base: 'base-fixture' }), expected)
  })

  it('save canonical: null base encodes as "" and keyframe=true encodes as "1"', async () => {
    assert.equal(await computeRevisionId({ ...payload, keyframe: true }), await sha256b64url('deepview-triage-sync.v1.save\npk\n\n1\nn\nc'))
  })

  // As the server stores it: were the two to differ on what a keyframe is, peers would get a revision whose signature
  // doesn't verify.
  it('save canonical: keyframe is STRICT === true, not truthy', async () => {
    assert.equal(await computeRevisionId({ ...payload, keyframe: 1 }), await sha256b64url('deepview-triage-sync.v1.save\npk\n\n\nn\nc'))
  })

  it('AAD: `<workspaceTag>|<base>` with empty string for null base', () => {
    assert.deepEqual(buildAad('TAG', null), encodeUtf8('TAG|'))
    assert.deepEqual(buildAad('TAG', 'rev-id'), encodeUtf8('TAG|rev-id'))
  })
})

// The relay or a peer could send any of these, and a throw would leave a chain half applied.
describe('verifySavePayload — must not throw on malformed inputs', () => {
  for (const [name, signature, change] of [
    ['returns false on a malformed (non-base64) signature string', '!!!not-base64!!!'],
    ['returns false on a non-string signature', 42],
    ['returns false on a signature whose decoded length is wrong', zeros(16)],
    ['returns false when canonical payload encoding throws (lone surrogate)', zeros(64), { ciphertextB64: '\uD83D' }],
  ]) {
    it(name, async () => assert.equal(await verifySavePayload(new Uint8Array(32), { ...payload, ...change }, signature), false))
  }
})
