// Passkey-derived envelope encryption for local data: the WebAuthn `prf`
// extension's per-credential secret is HKDF'd into an AES-GCM-256 key that is
// never persisted, so every unlock needs the authenticator.

import { encodeUtf8 } from '../common/utf8.js'

// "DVE1": tells an envelope apart from legacy plaintext (deflate / gzip).
export const ENVELOPE_MAGIC = new Uint8Array([0x44, 0x56, 0x45, 0x31])
const NONCE_LEN = 12
const KEY_LEN = 32
const KDF_INFO = 'deepview-passkey.v1.content-key'

// WebAuthn at all; only a real register/get can show PRF support (Safari
// silently drops unsupported extensions).
export function isPasskeySupported(): boolean {
  if (typeof window === 'undefined') return false
  if (typeof PublicKeyCredential === 'undefined') return false
  if (typeof navigator === 'undefined' || !navigator.credentials) return false
  return true
}

// PRF support per `getClientCapabilities`, or null when that can't tell.
// A false lets the caller refuse before registering an orphan credential.
export async function probePrfSupport(): Promise<boolean | null> {
  if (typeof PublicKeyCredential === 'undefined') return false
  const getCaps = /** @type {{ getClientCapabilities?: () => Promise<Record<string, boolean>> }} */ (
    /** @type {unknown} */ (PublicKeyCredential)
  ).getClientCapabilities
  if (typeof getCaps !== 'function') return null
  try {
    const caps = await getCaps.call(PublicKeyCredential)
    if (!caps || typeof caps !== 'object') return null
    // The spec's `extension:prf` key, and Chrome's bare `prf`.
    const extPrf = (caps as Record<string, unknown>)['extension:prf']
    const barePrf = (caps as Record<string, unknown>)['prf']
    if (extPrf === true || barePrf === true) return true
    if (extPrf === false || barePrf === false) return false
    return null
  } catch {
    return null
  }
}

function randomBytes(len: number): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(len))
}

// HKDF rather than the raw PRF output, for domain separation (the same
// output can key other protocols under another `info`).
export async function deriveContentKey(prfOutput: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  if (prfOutput.length < 32) {
    throw new Error(`PRF output too short (${prfOutput.length} bytes; need ≥ 32)`)
  }
  const baseKey = await crypto.subtle.importKey(
    'raw', prfOutput as Uint8Array<ArrayBuffer>, 'HKDF', false, ['deriveBits'],
  )
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(),
      info: encodeUtf8(KDF_INFO),
    },
    baseKey,
    KEY_LEN * 8,
  )
  return new Uint8Array(bits)
}

// Non-extractable, so the bytes can't be read back out of the key.
export function importContentKey(rawKey: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw', rawKey as Uint8Array<ArrayBuffer>, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt'],
  )
}

// MAGIC || nonce || ciphertext+tag. The AAD binds an envelope to its context
// (so blobs can't be swapped at rest) and is rebuilt by the reader, not stored.
export async function sealEnvelope(
  key: CryptoKey,
  plaintext: Uint8Array,
  aad: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  const nonce = randomBytes(NONCE_LEN)
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce, additionalData: aad as Uint8Array<ArrayBuffer> },
    key,
    plaintext as Uint8Array<ArrayBuffer>,
  ))
  const out = new Uint8Array(ENVELOPE_MAGIC.length + NONCE_LEN + ct.length)
  out.set(ENVELOPE_MAGIC, 0)
  out.set(nonce, ENVELOPE_MAGIC.length)
  out.set(ct, ENVELOPE_MAGIC.length + NONCE_LEN)
  return out
}

// Throws on missing magic too (callers route legacy plaintext before this),
// so corrupted magic can't silently fall through.
export async function openEnvelope(
  key: CryptoKey,
  bytes: Uint8Array,
  aad: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  if (!hasEnvelopeMagic(bytes)) {
    throw new Error('passkey: missing envelope magic')
  }
  if (bytes.length < ENVELOPE_MAGIC.length + NONCE_LEN + 16) {
    throw new Error('passkey: envelope too short')
  }
  const nonce = bytes.subarray(ENVELOPE_MAGIC.length, ENVELOPE_MAGIC.length + NONCE_LEN) as Uint8Array<ArrayBuffer>
  const ct = bytes.subarray(ENVELOPE_MAGIC.length + NONCE_LEN) as Uint8Array<ArrayBuffer>
  return new Uint8Array(await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: nonce, additionalData: aad as Uint8Array<ArrayBuffer> },
    key,
    ct,
  ))
}

export function hasEnvelopeMagic(bytes: Uint8Array): boolean {
  return bytes.length >= ENVELOPE_MAGIC.length && ENVELOPE_MAGIC.every((byte, i) => bytes[i] === byte)
}

// Registers a resident-key passkey with the `prf` extension. `rpId` is
// explicit so later assertions target the same RP. The PRF salt isn't
// secret; it is stored beside the credentialId. `prfOutput` is null where
// the browser only honors PRF on get (older Safari).
export async function registerPasskey(opts: {
  userName: string
  userId: Uint8Array<ArrayBuffer>
  rpName: string
  rpId: string
  timeoutMs?: number
  signal?: AbortSignal
}): Promise<{ credentialId: string, prfSalt: string, prfOutput: Uint8Array | null }> {
  if (!isPasskeySupported()) throw new Error('passkey: not supported in this environment')
  const challenge = randomBytes(32)
  const prfSalt = randomBytes(32)
  // ES256 (-7) + RS256 (-257).
  const created = await navigator.credentials.create({
    publicKey: {
      challenge,
      rp: { name: opts.rpName, id: opts.rpId },
      user: {
        id: opts.userId,
        name: opts.userName,
        displayName: opts.userName,
      },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 },
      ],
      authenticatorSelection: {
        residentKey: 'required',
        userVerification: 'required',
      },
      extensions: { prf: { eval: { first: prfSalt } } },
      timeout: opts.timeoutMs ?? 120_000,
    },
    ...(opts.signal ? { signal: opts.signal } : {}),
  })
  if (!(created instanceof PublicKeyCredential)) {
    // The browser gave no credential: one missing, not a value of the wrong type.
    // oxlint-disable-next-line unicorn/prefer-type-error
    throw new Error('passkey: registration returned no credential')
  }
  const credentialId = new Uint8Array(created.rawId).toBase64({ alphabet: 'base64url', omitPadding: true })
  // Cast: the DOM types don't describe the prf extension result yet.
  const ext = (created.getClientExtensionResults() as unknown as { prf?: { results?: { first?: ArrayBuffer } } }).prf
  const prfOutput = ext?.results?.first ? new Uint8Array(ext.results.first) : null
  return {
    credentialId,
    prfSalt: prfSalt.toBase64({ alphabet: 'base64url', omitPadding: true }),
    prfOutput,
  }
}

// The PRF output for the stored credential. Throws on cancel or no match
// (both NotAllowedError) and when the authenticator returns no PRF output.
export async function assertPasskey(opts: {
  credentialId: string
  prfSalt: string
  rpId: string
  timeoutMs?: number
  signal?: AbortSignal
}): Promise<Uint8Array> {
  if (!isPasskeySupported()) throw new Error('passkey: not supported in this environment')
  const challenge = randomBytes(32)
  const credentialIdBytes = Uint8Array.fromBase64(opts.credentialId, { alphabet: 'base64url' })
  const prfSaltBytes = Uint8Array.fromBase64(opts.prfSalt, { alphabet: 'base64url' })
  const got = await navigator.credentials.get({
    publicKey: {
      challenge,
      rpId: opts.rpId,
      allowCredentials: [{
        type: 'public-key',
        id: credentialIdBytes,
      }],
      userVerification: 'required',
      extensions: { prf: { eval: { first: prfSaltBytes } } },
      timeout: opts.timeoutMs ?? 120_000,
    },
    ...(opts.signal ? { signal: opts.signal } : {}),
  })
  if (!(got instanceof PublicKeyCredential)) {
    // The browser gave no credential: one missing, not a value of the wrong type.
    // oxlint-disable-next-line unicorn/prefer-type-error
    throw new Error('passkey: assertion returned no credential')
  }
  const ext = (got.getClientExtensionResults() as unknown as { prf?: { results?: { first?: ArrayBuffer } } }).prf
  const first = ext?.results?.first
  if (!first) {
    throw new Error('passkey: authenticator did not return PRF output (extension unsupported)')
  }
  return new Uint8Array(first)
}
