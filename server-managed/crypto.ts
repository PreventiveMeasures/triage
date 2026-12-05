// The raw session token lives only in the cookie; the DB keeps its SHA-256, so a
// DB read can't reconstruct a live cookie. No pepper is needed for 256-bit tokens.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

export function randomToken(): string {
  return randomBytes(32).toString('base64url')
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('base64url')
}

// A length mismatch short-circuits: the length of fixed-width tokens isn't a secret.
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  return ab.length === bb.length && timingSafeEqual(ab, bb)
}
