// Objstore content layer: the relay sees only an HMAC of each name (the
// `resourceTag`) and a ChaCha20-Poly1305 blob of `u16BE(nameLen) || name ||
// content`, AAD-bound to (workspaceTag, resourceTag) so blobs can't be moved.

import { chacha20poly1305 } from '@noble/ciphers/chacha.js'
import { encodeUtf8 } from '../../common/utf8.js'
import { deriveSigningKeypair } from './sync-crypto.ts'

const HKDF_CONTENT_INFO = 'deepview-objstore.v1.content'
const HKDF_TAG_INFO = 'deepview-objstore.v1.tag'

// Distinct prefixes keep report and bundle tags (same `tagKey`) disjoint.
const TAG_HMAC_PREFIX = 'objstore-tag\n'
const BUNDLE_TAG_HMAC_PREFIX = 'objstore-bundle-tag\n'

// Fresh random nonce per PUT: nonce reuse breaks ChaCha20-Poly1305.
const AEAD_NONCE_LEN = 12
const AEAD_TAG_LEN = 16

export type ObjstoreKeys = {
  // Sign-only Ed25519 key, the same one triage-sync uses.
  signingKey: CryptoKey
  // Raw ChaCha20-Poly1305 key for @noble/ciphers (WebCrypto support is uneven).
  contentKey: Uint8Array
  // Raw HMAC-SHA-256 key, imported via WebCrypto at use time.
  tagKey: Uint8Array
  // base64url Ed25519 public key — the relay's name for the workspace.
  workspaceTag: string
}

// The signing keypair MUST come from sync-crypto's `deriveSigningKeypair`
// so objstore and triage-sync share one server-facing identity.
export async function deriveObjstoreKeys(privateKeyBase64: string, workspaceId: string): Promise<ObjstoreKeys> {
  const secret = Uint8Array.fromBase64(privateKeyBase64)
  if (secret.length !== 32) {
    throw new Error(`workspace private key must be 32 bytes (got ${secret.length})`)
  }
  const contentKey = await hkdfExpand(secret, HKDF_CONTENT_INFO, 32)
  const tagKey = await hkdfExpand(secret, HKDF_TAG_INFO, 32)
  // Defense in depth: drop the raw secret from the wrapper we hold.
  secret.fill(0)
  const { privateKey: signingKey, publicKeyB64: workspaceTag } = await deriveSigningKeypair(privateKeyBase64, workspaceId)
  return { signingKey, contentKey, tagKey, workspaceTag }
}

// Empty salt is fine (RFC 5869) for uniformly random 32-byte IKM; domain
// separation lives in `info` (pinned by tests/hkdf-info-uniqueness.test.js).
async function hkdfExpand(secret: Uint8Array, info: string, lengthBytes: number): Promise<Uint8Array> {
  const baseKey = await crypto.subtle.importKey('raw', secret as Uint8Array<ArrayBuffer>, 'HKDF', false, ['deriveBits'])
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: encodeUtf8(info) },
    baseKey,
    lengthBytes * 8,
  )
  return new Uint8Array(bits)
}

async function hmacTag(tagKey: Uint8Array, message: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', tagKey as Uint8Array<ArrayBuffer>, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, encodeUtf8(message)))
  return mac.toBase64({ alphabet: 'base64url', omitPadding: true })
}

export async function computeResourceTag(tagKey: Uint8Array, fileName: string): Promise<string> {
  return await hmacTag(tagKey, TAG_HMAC_PREFIX + fileName)
}

// `integrity` is the bundle's sha512 SRI string, deterministic by content.
export async function computeBundleResourceTag(tagKey: Uint8Array, integrity: string): Promise<string> {
  return await hmacTag(tagKey, BUNDLE_TAG_HMAC_PREFIX + integrity)
}

// `u16BE(nameBytes.length) || nameBytes || content`; callers check the u16 cap.
function prefixWithName(nameBytes: Uint8Array, content: Uint8Array): Uint8Array {
  const out = new Uint8Array(2 + nameBytes.length + content.length)
  new DataView(out.buffer).setUint16(0, nameBytes.length, false)
  out.set(nameBytes, 2)
  out.set(content, 2 + nameBytes.length)
  return out
}

// Wire layout: `nonce(12) || ciphertext`.
export function encryptObjstorePayload(
  contentKey: Uint8Array,
  fileName: string,
  content: Uint8Array,
  workspaceTag: string,
  resourceTag: string,
): Uint8Array {
  const nameBytes = encodeUtf8(fileName)
  if (nameBytes.length > 0xffff) {
    throw new Error(`fileName too long: ${nameBytes.length} bytes (max 65535)`)
  }
  const plaintext = prefixWithName(nameBytes, content)
  const nonce = crypto.getRandomValues(new Uint8Array(AEAD_NONCE_LEN))
  const aad = encodeUtf8(`${workspaceTag}\n${resourceTag}`)
  const ciphertext = chacha20poly1305(contentKey, nonce, aad).encrypt(plaintext)
  const out = new Uint8Array(AEAD_NONCE_LEN + ciphertext.length)
  out.set(nonce, 0)
  out.set(ciphertext, AEAD_NONCE_LEN)
  return out
}

// The wire length `encryptObjstorePayload` would produce, without encrypting.
// Recovery uses it as its "same content?" gate once a remote blob's bytes
// are gone: the random nonce makes the content hash unreproducible.
export function objstorePayloadWireLength(fileName: string, contentByteLength: number): number {
  return AEAD_NONCE_LEN + 2 + encodeUtf8(fileName).length + contentByteLength + AEAD_TAG_LEN
}

// The payload's name slot holds a bundle's integrity, so its display name
// rides in a `u16BE(nameLen) || name || bytes` prefix of the content.
export function wrapBundleContent(name: string, content: Uint8Array): Uint8Array {
  const nameBytes = encodeUtf8(name)
  if (nameBytes.length > 0xffff) {
    throw new Error(`bundle name too long: ${nameBytes.length} bytes (max 65535)`)
  }
  return prefixWithName(nameBytes, content)
}

export function unwrapBundleContent(wrapped: Uint8Array): { name: string; content: Uint8Array } {
  if (wrapped.length < 2) {
    throw new Error(`bundle wrapped content truncated: ${wrapped.length} bytes`)
  }
  const dv = new DataView(wrapped.buffer, wrapped.byteOffset, wrapped.byteLength)
  const nameLen = dv.getUint16(0, false)
  if (2 + nameLen > wrapped.length) {
    throw new Error(`bundle wrapped nameLen ${nameLen} overflows ${wrapped.length}`)
  }
  const name = new TextDecoder('utf-8', { fatal: true }).decode(wrapped.subarray(2, 2 + nameLen))
  const content = new Uint8Array(wrapped.subarray(2 + nameLen))
  return { name, content }
}

// Throws on a short payload, AEAD tag/AAD mismatch, or a malformed inner frame.
export function decryptObjstorePayload(
  contentKey: Uint8Array,
  payload: Uint8Array,
  workspaceTag: string,
  resourceTag: string,
): { fileName: string; content: Uint8Array } {
  if (payload.length < AEAD_NONCE_LEN + AEAD_TAG_LEN) {
    throw new Error(`objstore payload too short: ${payload.length} bytes`)
  }
  const nonce = payload.subarray(0, AEAD_NONCE_LEN)
  const ciphertext = payload.subarray(AEAD_NONCE_LEN)
  const aad = encodeUtf8(`${workspaceTag}\n${resourceTag}`)
  const plaintext = chacha20poly1305(contentKey, nonce, aad).decrypt(ciphertext)
  if (plaintext.length < 2) {
    throw new Error(`objstore plaintext truncated: ${plaintext.length} bytes`)
  }
  const dv = new DataView(plaintext.buffer, plaintext.byteOffset, plaintext.byteLength)
  const nameLen = dv.getUint16(0, false)
  if (2 + nameLen > plaintext.length) {
    throw new Error(`objstore plaintext nameLen ${nameLen} overflows ${plaintext.length}`)
  }
  const fileName = new TextDecoder('utf-8', { fatal: true }).decode(plaintext.subarray(2, 2 + nameLen))
  // Copy so the returned content doesn't alias the decrypted buffer.
  return { fileName, content: new Uint8Array(plaintext.subarray(2 + nameLen)) }
}
