// Ed25519 signature verification for incoming wire messages. The canonical
// payloads match the client's (client/sync-crypto.js) byte for byte:
//   save:      `<domain>\n<pubkey>\n<base>\n<keyframe>\n<nonce>\n<ciphertext>`
//   subscribe: `<domain>\n<pubkey>\n<from>\n<connectionNonce>`
// Binding `keyframe` stops the server promoting / demoting a revision; `from`
// stops a captured subscribe fast-forwarding another peer's cursor; the
// per-socket `connectionNonce` stops replay from another connection. Distinct
// domains keep a save signature from verifying as a subscribe and vice versa.

import { Buffer } from 'node:buffer'
import { encodeUtf8 } from '../common/utf8.js'

const SAVE_DOMAIN = 'deepview-triage-sync.v1.save'
const SUBSCRIBE_DOMAIN = 'deepview-triage-sync.v1.subscribe'

// Fields arrive straight from `JSON.parse`, so every value is `unknown`; the
// verifiers' type checks are the trust boundary.
export type SaveMsg = {
  workspaceTag?: unknown
  base?: unknown
  keyframe?: unknown
  nonce?: unknown
  ciphertext?: unknown
  signature?: unknown
}

export type SubscribeMsg = {
  workspaceTag?: unknown
  from?: unknown
  signature?: unknown
}

// `Uint8Array<ArrayBuffer>` so the bytes pass straight to
// `crypto.subtle.digest` (`BufferSource` rejects SharedArrayBuffer views).
export type VerifyResult =
  | { ok: true; canonical: Uint8Array<ArrayBuffer> }
  | { ok: false; canonical: null }

function fromB64Url(str: string): Uint8Array<ArrayBuffer> {
  // Node's Buffer pool is a regular ArrayBuffer at runtime, so narrowing the
  // type is safe and avoids a copy.
  return Buffer.from(str, 'base64url') as Uint8Array<ArrayBuffer>
}

// `keyframe` is `'1'` only for `=== true`, matching handleSave's storage
// rule; a truthy non-boolean would otherwise make canonical and storage
// disagree. The type checks turn a would-be `String(...)` coercion (bytes no
// client could reproduce) into a clean throw.
export function canonicalSave(
  { workspaceTag, base, keyframe, nonce, ciphertext }: SaveMsg,
): Uint8Array<ArrayBuffer> {
  if (typeof workspaceTag !== 'string') throw new TypeError('canonicalSave: workspaceTag must be string')
  if (typeof nonce !== 'string') throw new TypeError('canonicalSave: nonce must be string')
  if (typeof ciphertext !== 'string') throw new TypeError('canonicalSave: ciphertext must be string')
  if (base != null && typeof base !== 'string') throw new TypeError('canonicalSave: base must be string or null')
  return encodeUtf8([
    SAVE_DOMAIN,
    workspaceTag,
    base ?? '',
    keyframe === true ? '1' : '',
    nonce,
    ciphertext,
  ].join('\n'))
}

function canonicalSubscribe(
  { workspaceTag, from }: SubscribeMsg,
  connectionNonce: string,
): Uint8Array<ArrayBuffer> {
  if (from != null && typeof from !== 'string') throw new TypeError('canonicalSubscribe: from must be string or null')
  return encodeUtf8([SUBSCRIBE_DOMAIN, workspaceTag as string, from ?? '', connectionNonce].join('\n'))
}

// Shared with the objstore verifiers (./objstore/sign.ts).
export async function verifyEd25519(
  pubkeyB64Url: string,
  message: Uint8Array<ArrayBuffer>,
  sigB64Url: string,
): Promise<boolean> {
  const pubkeyBytes = fromB64Url(pubkeyB64Url)
  const sigBytes = fromB64Url(sigB64Url)
  if (pubkeyBytes.length !== 32) return false
  if (sigBytes.length !== 64) return false
  try {
    const key = await crypto.subtle.importKey(
      'raw',
      pubkeyBytes,
      { name: 'Ed25519' },
      false,
      ['verify'],
    )
    return await crypto.subtle.verify('Ed25519', key, sigBytes, message)
  } catch {
    return false
  }
}

// Verifies a save and returns the exact bytes the signature covered. Test
// surface only: handleSave composes the pieces itself so its dup precheck can
// skip the Ed25519 verify on a replayed save (CPU-DoS defense).
export async function verifySaveSigAndCanonical(msg: SaveMsg): Promise<VerifyResult> {
  // `fromB64Url` throws on a non-string, outside verifyEd25519's try/catch;
  // check here so a malformed message is a clean `ok: false`.
  if (typeof msg.workspaceTag !== 'string') return { ok: false, canonical: null }
  if (typeof msg.signature !== 'string') return { ok: false, canonical: null }
  let payload: Uint8Array<ArrayBuffer>
  try { payload = canonicalSave(msg) } catch { return { ok: false, canonical: null } }
  const ok = await verifyEd25519(msg.workspaceTag, payload, msg.signature)
  return ok ? { ok: true, canonical: payload } : { ok: false, canonical: null }
}

// Content-addressed revision id: SHA-256 of the canonical save bytes (the
// same bytes the signature covers), base64url without padding. Mirrors the
// client's `computeRevisionId`.
export async function computeRevisionIdFromCanonical(canonical: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', canonical)
  return Buffer.from(new Uint8Array(digest)).toString('base64url')
}

// `connectionNonce` is the challenge this server issued to the originating
// connection (`Peer.challenge`). `async` so every path returns a Promise: a
// bare `false` beside a Promise invites a caller to treat it as a predicate.
export async function verifySubscribeSig(msg: SubscribeMsg, connectionNonce: unknown): Promise<boolean> {
  // Same `fromB64Url` throw as in verifySaveSigAndCanonical.
  if (typeof msg.workspaceTag !== 'string') return false
  if (typeof msg.signature !== 'string') return false
  if (typeof connectionNonce !== 'string') return false
  let payload: Uint8Array<ArrayBuffer>
  try { payload = canonicalSubscribe(msg, connectionNonce) } catch { return false }
  return await verifyEd25519(msg.workspaceTag, payload, msg.signature)
}
