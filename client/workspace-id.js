// Workspace id derived from the 32-byte private key, so a share link can omit
// the id and the recipient re-derives it. UUIDv8-shaped like
// `crypto.randomUUID()`; older workspaces keep their random id.

import { encodeUtf8 } from '../common/utf8.js'

const DOMAIN = 'deepview/workspace-id/v1\n'

export async function deriveWorkspaceIdFromPrivateKey(privateKeyBase64) {
  const secret = Uint8Array.fromBase64(privateKeyBase64)
  const domain = encodeUtf8(DOMAIN)
  const buf = new Uint8Array(domain.length + secret.length)
  buf.set(domain, 0)
  buf.set(secret, domain.length)
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', buf)).subarray(0, 16)
  bytes[6] = (bytes[6] & 0x0f) | 0x80 // version 8
  bytes[8] = (bytes[8] & 0x3f) | 0x80 // RFC 4122 variant
  const s = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`
}
