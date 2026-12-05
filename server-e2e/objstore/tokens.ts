// Short-TTL bearer tokens for the v1.objstore REST plane. Minted after a
// signature-verified fetch / put-begin (WS or REST mint) and presented as
// `Authorization: Bearer …` on the HTTP GET / PUT; the workspace seed never
// reaches the byte-transfer request.
//
// Format: `${b64url(payloadJson)}.${b64url(hmac)}`
//   PUT  → { op: 'put', tag, res, sid, len, exp }
//   GET  → { op: 'get', tag, res, ver, inc, exp }
// HMAC-SHA-256 over the base64url payload with a 32-byte secret.
//
// A PUT is effectively single-use: commit drops the staging row its `sid`
// names. A GET is reusable within the TTL, which only ever exposes AEAD
// ciphertext the relay can't read.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { Buffer } from 'node:buffer'

const DEFAULT_TOKEN_TTL_MS = 5 * 60 * 1000

export type PutTokenPayload = {
  op: 'put'
  tag: string
  res: string
  sid: string
  len: number
  exp: number
}

export type GetTokenPayload = {
  op: 'get'
  tag: string
  res: string
  ver: number
  // The live row's incarnation at mint time, so the token can't serve a
  // recreated resource that happens to reach the same version.
  inc: string
  exp: number
}

export type TokenPayload = PutTokenPayload | GetTokenPayload

export type TokenSecret = Uint8Array<ArrayBuffer>

export function newTokenSecret(): TokenSecret {
  // 32 bytes matches HMAC-SHA-256's block / output size.
  return randomBytes(32) as Uint8Array<ArrayBuffer>
}

function b64u(bytes: Buffer | Uint8Array): string {
  return Buffer.from(bytes).toString('base64url')
}

function fromB64u(str: string): Buffer {
  return Buffer.from(str, 'base64url')
}

function hmac(secret: TokenSecret, data: string): Buffer {
  return createHmac('sha256', secret).update(data).digest()
}

export function signToken(secret: TokenSecret, payload: TokenPayload): string {
  const body = b64u(Buffer.from(JSON.stringify(payload), 'utf8'))
  const sig = b64u(hmac(secret, body))
  return `${body}.${sig}`
}

// Parsed payload, or null on any failure (malformed, bad HMAC, expired). One
// reject channel, so the REST handler's 401 reveals nothing about the cause.
export function verifyToken(secret: TokenSecret, token: unknown, now: number = Date.now()): TokenPayload | null {
  if (typeof token !== 'string') return null
  const dot = token.indexOf('.')
  if (dot <= 0 || dot === token.length - 1) return null
  const body = token.slice(0, dot)
  const sig = token.slice(dot + 1)
  let expected: Buffer
  try { expected = hmac(secret, body) } catch { return null }
  let provided: Buffer
  try { provided = fromB64u(sig) } catch { return null }
  // timingSafeEqual throws on a length mismatch. Returning early leaks only
  // the length, which the attacker chose anyway.
  if (provided.byteLength !== expected.byteLength) return null
  if (!timingSafeEqual(provided, expected)) return null
  let parsed: unknown
  try { parsed = JSON.parse(fromB64u(body).toString('utf8')) } catch { return null }
  if (!isValidPayload(parsed)) return null
  if (parsed.exp < now) return null
  return parsed
}

function isValidPayload(v: unknown): v is TokenPayload {
  if (!v || typeof v !== 'object') return false
  const o = v as Record<string, unknown>
  if (typeof o['tag'] !== 'string' || typeof o['res'] !== 'string') return false
  // Safe integers only: an unsafe integer round-trips through IEEE-754 and
  // could spoof equality with a different value (or an ambiguous expiry).
  if (!Number.isSafeInteger(o['exp']) || (o['exp'] as number) < 0) return false
  if (o['op'] === 'put') {
    return typeof o['sid'] === 'string'
      && typeof o['len'] === 'number'
      && Number.isSafeInteger(o['len'])
      && o['len'] >= 0
  }
  if (o['op'] === 'get') {
    return typeof o['ver'] === 'number'
      && Number.isSafeInteger(o['ver'])
      && o['ver'] >= 0
      && typeof o['inc'] === 'string'
  }
  return false
}

export function mintPutToken(
  secret: TokenSecret,
  tag: string, res: string, sid: string, len: number,
  ttlMs: number = DEFAULT_TOKEN_TTL_MS,
): { token: string; exp: number } {
  const exp = Date.now() + ttlMs
  return { token: signToken(secret, { op: 'put', tag, res, sid, len, exp }), exp }
}

export function mintGetToken(
  secret: TokenSecret,
  tag: string, res: string, ver: number, inc: string,
  ttlMs: number = DEFAULT_TOKEN_TTL_MS,
): { token: string; exp: number } {
  const exp = Date.now() + ttlMs
  return { token: signToken(secret, { op: 'get', tag, res, ver, inc, exp }), exp }
}

// Case-insensitive scheme, strict on whitespace shape.
export function extractBearer(header: unknown): string | null {
  if (typeof header !== 'string') return null
  const m = /^Bearer\s+(\S+)\s*$/iu.exec(header)
  return m ? m[1]! : null
}
