// Workspace share links: id, name and 32-byte private key, password-encrypted
// and base64url-encoded into `#share=…`. The wire is `{ v:1, n, k }`, plus
// `i` when the id isn't the one derived from the key (sync needs both sides
// to share the id).

import { decodeUtf8, encodeUtf8 } from '../common/utf8.js'
import {
  decryptWithPasswordOrThrow,
  encryptWithPassword,
} from './password-crypto.js'
import { deriveWorkspaceIdFromPrivateKey } from './workspace-id.js'

// `privateKeyBase64` uses the default alphabet, like `workspace.privateKey`.
export async function encodeShareLink({ id, name, privateKeyBase64, password }) {
  if (typeof id !== 'string' || !id) throw new TypeError('encodeShareLink: id required')
  if (typeof name !== 'string' || !name) throw new TypeError('encodeShareLink: name required')
  if (typeof privateKeyBase64 !== 'string' || !privateKeyBase64) {
    throw new TypeError('encodeShareLink: privateKey required')
  }
  if (typeof password !== 'string' || !password) {
    throw new TypeError('encodeShareLink: password required')
  }
  const derivedId = await deriveWorkspaceIdFromPrivateKey(privateKeyBase64)
  const payload = derivedId === id
    ? { v: 1, n: name, k: privateKeyBase64 }
    : { v: 1, i: id, n: name, k: privateKeyBase64 }
  const wire = await encryptWithPassword(encodeUtf8(JSON.stringify(payload)), password)
  return wire.toBase64({ alphabet: 'base64url', omitPadding: true })
}

export async function decodeShareLink({ encoded, password }) {
  if (typeof encoded !== 'string' || !encoded) {
    throw new Error('malformed share link')
  }
  if (typeof password !== 'string' || !password) {
    throw new TypeError('decodeShareLink: password required')
  }
  let bytes
  try {
    bytes = Uint8Array.fromBase64(encoded, { alphabet: 'base64url' })
  } catch {
    throw new Error('malformed share link')
  }
  const plaintext = await decryptWithPasswordOrThrow(bytes, password, {
    malformedMsg: 'malformed share link',
    wrongPasswordMsg: 'wrong password or corrupt link',
  })
  // Post-decrypt failures report the same error as a wrong password, so
  // messages can't confirm a password against a crafted ciphertext.
  try {
    return await parsePlaintextPayload(plaintext)
  } catch (err) {
    throw new Error('wrong password or corrupt link', { cause: err })
  }
}

async function parsePlaintextPayload(plaintext) {
  const parsed = JSON.parse(decodeUtf8(plaintext))
  if (typeof parsed?.n !== 'string' || typeof parsed.k !== 'string' || !parsed.n || !parsed.k) {
    throw new Error('shape')
  }
  // Length caps keep a crafted link from planting huge strings in storage.
  if (parsed.i !== undefined && (typeof parsed.i !== 'string' || !parsed.i || parsed.i.length > 256)) {
    throw new Error('shape')
  }
  if (parsed.n.length > 1024) {
    throw new Error('shape')
  }
  // Sync asserts a 32-byte key; reject a bad one here instead.
  if (Uint8Array.fromBase64(parsed.k).length !== 32) {
    throw new Error('shape')
  }
  const id = parsed.i ?? await deriveWorkspaceIdFromPrivateKey(parsed.k)
  return { id, name: parsed.n, privateKeyBase64: parsed.k }
}

// `location.search` is dropped so unrelated query params don't leak.
export function buildShareUrl(encoded) {
  if (typeof location === 'undefined') return `#share=${encoded}`
  return `${location.origin}${location.pathname}#share=${encoded}`
}

// Hash only (`#share=…`, possibly `&`-joined with other params): in the query
// string the payload would ride in `Referer` headers.
export function extractShareEncoded(hash) {
  const raw = typeof hash === 'string' ? hash : (typeof location === 'undefined' ? '' : location.hash)
  if (!raw) return null
  for (const part of raw.replace(/^#/u, '').split('&')) {
    const eq = part.indexOf('=')
    if (eq >= 0 && part.slice(0, eq) === 'share') return part.slice(eq + 1) || null
  }
  return null
}
