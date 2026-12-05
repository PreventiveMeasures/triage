import { chacha20poly1305 } from '@noble/ciphers/chacha.js'
import { decodeUtf8, encodeUtf8 } from '../../common/utf8.js'
import { gunzipBytes, gzipBytes } from '../../common/gzip.js'

// Changesets are sealed with ChaCha20-Poly1305 under an HKDF-derived key,
// via native WebCrypto where available, else `@noble/ciphers`.

const KEY_INFO = 'deepview-triage-sync.v1.content-key'
const SIGN_INFO = 'deepview-triage-sync.v1.sign-key'
const SIGN_DOMAIN = 'deepview-triage-sync.v1.save'
const SUBSCRIBE_DOMAIN = 'deepview-triage-sync.v1.subscribe'
const NONCE_LEN = 12

// PKCS8 prefix for an Ed25519 private key seed (RFC 8410); append the
// 32-byte seed to get a blob WebCrypto's `importKey('pkcs8', …)` accepts.
const ED25519_PKCS8_HEADER = new Uint8Array([
  0x30, 0x2e,
  0x02, 0x01, 0x00,
  0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70,
  0x04, 0x22,
  0x04, 0x20,
])

// Fields the save signature and the revision id cover. `base` is the parent
// revision id, nullish on the first save.
export type SavePayload = {
  publicKeyB64: string
  base: string | number | null | undefined
  keyframe: boolean
  nonceB64: string
  ciphertextB64: string
}

export type SigningKeypair = {
  privateKey: CryptoKey
  publicKey: Uint8Array<ArrayBuffer>
  publicKeyB64: string
}

export type EncryptedJson = {
  nonce: string
  ciphertext: string
}

let webCryptoChaChaCheck: Promise<boolean> | null = null
function detectWebCryptoChaCha(): Promise<boolean> {
  webCryptoChaChaCheck ??= (async (): Promise<boolean> => {
    try {
      await crypto.subtle.importKey(
        'raw',
        new Uint8Array(32),
        { name: 'ChaCha20-Poly1305' },
        false,
        ['encrypt', 'decrypt'],
      )
      return true
    } catch {
      return false
    }
  })()
  return webCryptoChaChaCheck
}

// HKDF-SHA-256: a workspace's base64 private key → 32 bytes under a
// domain-separating `info`.
async function deriveHkdfBits32(privateKeyBase64: string, info: string): Promise<Uint8Array<ArrayBuffer>> {
  const secret = Uint8Array.fromBase64(privateKeyBase64)
  if (secret.length !== 32) {
    throw new Error(`workspace private key must be 32 bytes (got ${secret.length})`)
  }
  const baseKey = await crypto.subtle.importKey(
    'raw',
    secret,
    'HKDF',
    false,
    ['deriveBits'],
  )
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      // Empty salt is fine (RFC 5869) for uniformly random 32-byte IKM;
      // domain separation lives in `info`, distinct per call site (pinned
      // by tests/hkdf-info-uniqueness.test.js).
      salt: new Uint8Array(),
      info: encodeUtf8(info),
    },
    baseKey,
    256,
  )
  return new Uint8Array(bits)
}

// Deterministic, so every client of a workspace agrees without key exchange.
export async function deriveSessionKey(privateKeyBase64: string): Promise<Uint8Array<ArrayBuffer>> {
  return await deriveHkdfBits32(privateKeyBase64, KEY_INFO)
}

// Deterministic Ed25519 keypair shared by every client of the workspace.
// `privateKey` is non-extractable and sign-only; the public key doubles as
// the workspace's server-facing `workspaceTag`.
export async function deriveSigningKeypair(privateKeyBase64: string, workspaceId: string): Promise<SigningKeypair> {
  // The workspaceId suffix keeps signing keys distinct even if two
  // workspaces ever shared a private key (defense-in-depth).
  const seed = await deriveHkdfBits32(privateKeyBase64, `${SIGN_INFO}|${workspaceId}`)
  const pkcs8 = new Uint8Array(ED25519_PKCS8_HEADER.length + 32)
  pkcs8.set(ED25519_PKCS8_HEADER, 0)
  pkcs8.set(seed, ED25519_PKCS8_HEADER.length)
  // WebCrypto can't derive a public key from a seed: read JWK `x` from an
  // extractable probe, dropping `d` (an unzeroable string) at once.
  const probe = await crypto.subtle.importKey(
    'pkcs8',
    pkcs8,
    { name: 'Ed25519' },
    true,
    ['sign'],
  )
  const jwk = await crypto.subtle.exportKey('jwk', probe)
  const publicKeyB64 = jwk.x
  delete jwk.d
  if (publicKeyB64 == null) throw new Error('Ed25519 JWK export returned no public key')
  const publicKey = Uint8Array.fromBase64(publicKeyB64, { alphabet: 'base64url' })
  const privateKey = await crypto.subtle.importKey(
    'pkcs8',
    pkcs8,
    { name: 'Ed25519' },
    false,
    ['sign'],
  )
  // Defense-in-depth: keep the seed out of heap snapshots (the GC may
  // still hold copies; JS has no deterministic erase).
  seed.fill(0)
  pkcs8.fill(0)
  return { privateKey, publicKey, publicKeyB64 }
}

// Newlines can't occur in the fields, so no length framing is needed.
// `keyframe` is signed (strictly `=== true`, as the server's `canonicalSave`)
// so the server can't relabel a save.
function canonicalSavePayload(
  { publicKeyB64, base, keyframe, nonceB64, ciphertextB64 }: SavePayload,
): Uint8Array<ArrayBuffer> {
  return encodeUtf8([
    SIGN_DOMAIN,
    publicKeyB64,
    base == null ? '' : String(base),
    keyframe === true ? '1' : '',
    nonceB64,
    ciphertextB64,
  ].join('\n'))
}

async function signEd25519(privateKey: CryptoKey, message: Uint8Array<ArrayBuffer>): Promise<string> {
  const sig = await crypto.subtle.sign({ name: 'Ed25519' }, privateKey, message)
  return new Uint8Array(sig).toBase64({ alphabet: 'base64url', omitPadding: true })
}

export async function signSavePayload(privateKey: CryptoKey, payload: SavePayload): Promise<string> {
  return await signEd25519(privateKey, canonicalSavePayload(payload))
}

// SHA-256 of the signed bytes, so the server can validate a revision id
// but never assign or alter one.
export async function computeRevisionId(payload: SavePayload): Promise<string> {
  const message = canonicalSavePayload(payload)
  const digest = await crypto.subtle.digest('SHA-256', message)
  return new Uint8Array(digest).toBase64({ alphabet: 'base64url', omitPadding: true })
}

// `from` is the last revision the client applied. The per-socket
// `connectionNonce` stops a captured subscribe replaying on another
// connection; the distinct domain stops save/subscribe cross-replay.
function canonicalSubscribePayload(
  publicKeyB64: string,
  fromBase: string | number | null | undefined,
  connectionNonce: string,
): Uint8Array<ArrayBuffer> {
  const fromStr = fromBase == null ? '' : String(fromBase)
  return encodeUtf8([SUBSCRIBE_DOMAIN, publicKeyB64, fromStr, connectionNonce].join('\n'))
}

export async function signSubscribePayload(
  privateKey: CryptoKey,
  publicKeyB64: string,
  fromBase: string | number | null | undefined,
  connectionNonce: string,
): Promise<string> {
  return await signEd25519(privateKey, canonicalSubscribePayload(publicKeyB64, fromBase, connectionNonce))
}

export async function verifySavePayload(
  publicKey: Uint8Array<ArrayBuffer>,
  payload: SavePayload,
  signatureB64: string,
): Promise<boolean> {
  // Any throw (malformed base64 signature, unencodable field) must read as
  // `false`: a throw would unwind `applyChainToBase` mid-chain instead of
  // taking its skip-and-recover path.
  try {
    const key = await crypto.subtle.importKey(
      'raw',
      publicKey,
      { name: 'Ed25519' },
      false,
      ['verify'],
    )
    const sig = Uint8Array.fromBase64(signatureB64, { alphabet: 'base64url' })
    const message = canonicalSavePayload(payload)
    return await crypto.subtle.verify({ name: 'Ed25519' }, key, sig, message)
  } catch {
    return false
  }
}

// `<tag>|<base>`: stops the server replaying a changeset in another
// workspace or onto another revision history. Uses the wire tag, not the
// UUID, so receivers rebuild it straight from the message header.
export function buildAad(
  workspaceTag: string,
  base: string | number | null | undefined,
): Uint8Array<ArrayBuffer> {
  const baseStr = base == null ? '' : String(base)
  return encodeUtf8(`${workspaceTag}|${baseStr}`)
}

async function encryptBytes(
  keyBytes: Uint8Array<ArrayBuffer>,
  plaintext: Uint8Array<ArrayBuffer>,
  aad: Uint8Array<ArrayBuffer>,
): Promise<{ nonce: Uint8Array<ArrayBuffer>, ciphertext: Uint8Array<ArrayBuffer> }> {
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_LEN))
  if (await detectWebCryptoChaCha()) {
    const cryptoKey = await crypto.subtle.importKey(
      'raw',
      keyBytes,
      { name: 'ChaCha20-Poly1305' },
      false,
      ['encrypt'],
    )
    const ct = new Uint8Array(await crypto.subtle.encrypt(
      { name: 'ChaCha20-Poly1305', iv: nonce, additionalData: aad },
      cryptoKey,
      plaintext,
    ))
    return { nonce, ciphertext: ct }
  }
  const cipher = chacha20poly1305(keyBytes, nonce, aad)
  return { nonce, ciphertext: cipher.encrypt(plaintext) as Uint8Array<ArrayBuffer> }
}

async function decryptBytes(
  keyBytes: Uint8Array<ArrayBuffer>,
  nonce: Uint8Array<ArrayBuffer>,
  ciphertext: Uint8Array<ArrayBuffer>,
  aad: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  if (await detectWebCryptoChaCha()) {
    const cryptoKey = await crypto.subtle.importKey(
      'raw',
      keyBytes,
      { name: 'ChaCha20-Poly1305' },
      false,
      ['decrypt'],
    )
    return new Uint8Array(await crypto.subtle.decrypt(
      { name: 'ChaCha20-Poly1305', iv: nonce, additionalData: aad },
      cryptoKey,
      ciphertext,
    ))
  }
  const cipher = chacha20poly1305(keyBytes, nonce, aad)
  return cipher.decrypt(ciphertext) as Uint8Array<ArrayBuffer>
}

// Plaintext is `<4-byte BE gzip length><gzip bytes><zero pad>`, padded to a
// power of two (min 64) so ciphertext size reveals only a size bucket. The
// length prefix lets the decoder strip the pad before gunzip.
const PAD_FLOOR = 64

// Smallest power of two ≥ max(n, floor); frameAndPad's size guard keeps
// the result ≤ 2^30.
function nextPow2AtLeast(n: number, floor: number): number {
  if (n <= floor) return floor
  return 2 ** (32 - Math.clz32(n - 1))
}

async function frameAndPad(value: unknown): Promise<Uint8Array<ArrayBuffer>> {
  const json = encodeUtf8(JSON.stringify(value))
  const compressed = await gzipBytes(json)
  if (compressed.length > 0x3FFFFFFC) throw new Error('payload too large')
  const target = nextPow2AtLeast(4 + compressed.length, PAD_FLOOR)
  const out = new Uint8Array(target)
  new DataView(out.buffer, out.byteOffset, out.byteLength).setUint32(0, compressed.length, false)
  out.set(compressed, 4)
  return out
}

// Gzip expands up to ~1032:1, so a hostile key holder could otherwise ship
// a ~1 GiB bomb that OOMs every peer. Far above any real changeset; a trip
// throws into `applyChainToBase`'s recover path.
const MAX_DECOMPRESSED_BYTES = 64 * 1024 * 1024

async function unframeAndUngzip(plaintext: Uint8Array<ArrayBuffer>): Promise<unknown> {
  if (plaintext.length < 4) throw new Error('plaintext too short')
  const view = new DataView(plaintext.buffer, plaintext.byteOffset, plaintext.byteLength)
  const len = view.getUint32(0, false)
  if (len + 4 > plaintext.length) throw new Error('length prefix exceeds buffer')
  const compressed = plaintext.subarray(4, 4 + len) as Uint8Array<ArrayBuffer>
  const json = await gunzipBytes(compressed, { maxBytes: MAX_DECOMPRESSED_BYTES })
  return JSON.parse(decodeUtf8(json))
}

// The Poly1305 tag travels appended to `ciphertext`.
export async function encryptJson(
  keyBytes: Uint8Array<ArrayBuffer>,
  value: unknown,
  aad: Uint8Array<ArrayBuffer>,
): Promise<EncryptedJson> {
  const plaintext = await frameAndPad(value)
  const { nonce, ciphertext } = await encryptBytes(keyBytes, plaintext, aad)
  return { nonce: nonce.toBase64(), ciphertext: ciphertext.toBase64() }
}

export async function decryptJson(
  keyBytes: Uint8Array<ArrayBuffer>,
  nonceB64: string,
  ciphertextB64: string,
  aad: Uint8Array<ArrayBuffer>,
): Promise<unknown> {
  const nonce = Uint8Array.fromBase64(nonceB64)
  const ciphertext = Uint8Array.fromBase64(ciphertextB64)
  const plaintext = await decryptBytes(keyBytes, nonce, ciphertext, aad)
  return unframeAndUngzip(plaintext)
}
