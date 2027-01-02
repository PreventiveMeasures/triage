// What server-e2e/sign.ts accepts as signed, and turns down. `verifySaveSigAndCanonical` is here for the save side:
// `handleSave` puts the same pieces together itself, as sync-server.test.js covers.

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { describe, it } from 'node:test'
import { encodeUtf8 } from '../common/utf8.js'
import { computeRevisionIdFromCanonical, verifySaveSigAndCanonical, verifySubscribeSig } from '../server-e2e/sign.ts'
import { b64url, buildSave, buildSubscribe, canonicalSave, makeKp } from './_sync-wire.js'

const NONCE = 'nonce-A-aaaaaaaa'
const kp = await makeKp()
// Signs for the workspace of `kp`, with another key.
const forger = { sk: (await makeKp()).sk, tag: kp.tag }
const { msg: save } = await buildSave(kp, null, 'payload')
const subscribe = await buildSubscribe(kp, null, NONCE)
const loneSurrogate = '\uD83D' // can't be encoded for the canonical bytes
const notStrings = [123, null, undefined, {}, [], true]

async function assertSaveRejected(change, message) {
  assert.deepEqual(await verifySaveSigAndCanonical({ ...save, ...change }), { ok: false, canonical: null }, message)
}

// A bare `false` on some path would invite `if (verifySubscribeSig(…))`, which takes the Promise of every other for a yes.
function verifySubscribe(nonce, change = {}) {
  const verified = verifySubscribeSig({ ...subscribe, ...change }, nonce)
  assert.ok(verified instanceof Promise, 'returns a Promise on every branch')
  return verified
}

describe('verifySaveSigAndCanonical', async () => {
  it('returns ok=true and the exact canonical bytes on a valid save', async () => {
    assert.deepEqual(await verifySaveSigAndCanonical(save), { ok: true, canonical: canonicalSave({ ...save, tag: kp.tag }) })
  })

  // Otherwise the server could promote or demote a revision after the fact.
  it('binds keyframe into the canonical (true → "1", missing → "")', async () => {
    const { msg: keyframe } = await buildSave(kp, null, 'payload', { keyframe: true })
    assert.equal((await verifySaveSigAndCanonical(keyframe)).ok, true)
    await assertSaveRejected({ ...keyframe, keyframe: false })
    await assertSaveRejected({ keyframe: true })
  })

  for (const [name, change] of [
    ['rejects a non-string signature without throwing', { signature: 42 }],
    ['rejects a signature with the wrong byte length (length precheck)', { signature: b64url(new Uint8Array(32)) }],
    ['rejects a workspaceTag whose decoded length is not 32 bytes', { workspaceTag: b64url(new Uint8Array(16)) }],
    ['rejects a workspaceTag containing lone surrogates (canonical encode throws)', { workspaceTag: loneSurrogate }],
    ['rejects a save signed by a different keypair', (await buildSave(forger, null, 'payload')).msg],
  ]) {
    it(name, () => assertSaveRejected(change))
  }

  it('verifySaveSigAndCanonical returns { ok: false, canonical: null } for a non-string workspaceTag', async () => {
    for (const workspaceTag of notStrings) await assertSaveRejected({ workspaceTag }, `workspaceTag=${typeof workspaceTag}/${workspaceTag}`)
  })
})

describe('computeRevisionIdFromCanonical', () => {
  it('returns base64url SHA-256 (43 chars, no padding) of the input', async () => {
    for (const [input, sha256] of [
      ['hello world', 'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9'],
      ['a', 'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb'],
    ]) assert.equal(await computeRevisionIdFromCanonical(encodeUtf8(input)), Buffer.from(sha256, 'hex').toString('base64url'))
  })
})

describe('verifySubscribeSig', async () => {
  it('returns true on a valid subscribe signature', async () => {
    assert.equal(await verifySubscribe(NONCE), true)
  })

  for (const [name, change, nonce = NONCE] of [
    ['returns false for a non-string signature', { signature: null }],
    ['returns false for a signature with wrong byte length', { signature: b64url(new Uint8Array(32)) }],
    // Signed over the string it would be coerced to.
    ['returns false for a non-string non-null `from` (no String() coercion)', await buildSubscribe(kp, 123, NONCE)],
    // Each of these two would be a replay of a captured subscribe.
    ['returns false when signed against a different `from` cursor', { ...await buildSubscribe(kp, 'cursor-A', NONCE), from: 'cursor-B' }],
    ['returns false when verified against a different connection nonce (audit round-9 H2)', {}, 'nonce-B-bbbbbbbb'],
    ['returns false when the subscribe was signed by a different keypair', await buildSubscribe(forger, null, NONCE)],
    ['returns false when workspaceTag contains lone surrogates', { workspaceTag: loneSurrogate }],
  ]) {
    it(name, async () => assert.equal(await verifySubscribe(nonce, change), false))
  }

  it('returns false when no connection nonce is supplied', async () => {
    for (const nonce of [undefined, null]) assert.equal(await verifySubscribe(nonce), false)
  })

  it('verifySubscribeSig returns false for a non-string workspaceTag', async () => {
    for (const workspaceTag of notStrings) assert.equal(await verifySubscribe(NONCE, { workspaceTag }), false, `workspaceTag=${typeof workspaceTag}/${workspaceTag}`)
  })
})

describe('domain separation', () => {
  it('a subscribe signature does NOT verify as a save (and vice versa)', async () => {
    await assertSaveRejected({ signature: subscribe.signature })
    assert.equal(await verifySubscribe(NONCE, { signature: save.signature }), false)
  })
})
