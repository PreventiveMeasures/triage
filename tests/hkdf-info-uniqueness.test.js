// Every key of a workspace comes from its one 32-byte private key, by HKDF with an empty salt. That is fine for a uniformly
// random key (RFC 5869), but leaves it to the info strings alone to keep the keys apart. Two checks: the strings as they
// stand in the source, and the keys that come out.

import './_polyfills.js'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createPrivateKey, createPublicKey } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'

const { deriveSessionKey, deriveSigningKeypair } = await import('../client/sync/sync-crypto.ts')
const { deriveObjstoreKeys } = await import('../client/sync/objstore-content-crypto.ts')

const PRIVATE_KEY = Buffer.from('0001020304050607080910111213141516171819202122232425262728293031', 'hex').toString('base64')

const literals = (file, regex) => Array.from(readFileSync(new URL(`../client/sync/${file}`, import.meta.url), 'utf8').matchAll(regex), (m) => m[1])

// The public half of the Ed25519 key with this seed.
function publicKeyOf(seed) {
  const key = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed])
  return createPublicKey(createPrivateKey({ key, format: 'der', type: 'pkcs8' })).export({ format: 'jwk' }).x
}

describe('HKDF info-string uniqueness (RFC 5869 §3.1 — empty salt with uniform IKM)', () => {
  // A new one has to be added here, and a changed one is a v2 of the protocol.
  it('source-level: every HKDF info string is pairwise-distinct + matches the expected canonical set', () => {
    const domains = ['sync-crypto.ts', 'objstore-content-crypto.ts'].flatMap((file) => literals(file, /'(deepview-[\w.-]+)'/gu))
    assert.deepEqual(domains.toSorted(), [
      'deepview-objstore.v1.content',
      'deepview-objstore.v1.tag',
      'deepview-triage-sync.v1.content-key',
      'deepview-triage-sync.v1.save', // this and `subscribe` are what signatures start with
      'deepview-triage-sync.v1.sign-key', // followed by `|${workspaceId}`
      'deepview-triage-sync.v1.subscribe',
    ])
    // Reports and bundles share the tag key, and are told apart by what goes before the name in the HMAC. Neither of these
    // may begin with the other, or a name could be made up to get the tag of one of the other kind.
    assert.deepEqual(literals('objstore-content-crypto.ts', /'(objstore-[\w-]+\\n)'/gu).toSorted(), ['objstore-bundle-tag\\n', 'objstore-tag\\n'])
  })

  it('behavioral: four distinct keys derived from one IKM are pairwise byte-different', async () => {
    const { contentKey, tagKey } = await deriveObjstoreKeys(PRIVATE_KEY, 'workspace-A')
    const { publicKeyB64 } = await deriveSigningKeypair(PRIVATE_KEY, 'workspace-A')
    // The signing seed isn't given out, so they are compared by the public key each makes as a seed.
    const publicKeys = [await deriveSessionKey(PRIVATE_KEY), contentKey, tagKey].map(publicKeyOf)
    assert.equal(new Set([...publicKeys, publicKeyB64]).size, 4, `some of these are the same: ${[...publicKeys, publicKeyB64]}`)
  })

  it('behavioral: signing keypair is per-workspaceId (workspaceId suffix in info string is load-bearing)', async () => {
    const [a, b] = await Promise.all(['workspace-A', 'workspace-B'].map((id) => deriveSigningKeypair(PRIVATE_KEY, id)))
    assert.notEqual(a.publicKeyB64, b.publicKeyB64)
  })

  // Who got the workspace by a share link may have it under another id, and has to read the same blobs.
  it('behavioral: objstore content+tag keys are bound to privateKey ONLY, not workspaceId (peers sharing the key converge regardless of local workspaceId label)', async () => {
    const [a, b] = await Promise.all(['workspace-A', 'workspace-B'].map((id) => deriveObjstoreKeys(PRIVATE_KEY, id)))
    assert.deepEqual(a.contentKey, b.contentKey)
    assert.deepEqual(a.tagKey, b.tagKey)
  })
})
