// Same-origin gate: an Origin header, when present, must match the server's
// own host. Not required, as same-origin fetches and non-browser clients may
// omit it; browser WebSocket handshakes always send it (RFC 6455).
//
// X-Forwarded-* is trusted only with `trustProxy` (default: loopback binds),
// else a page on a public bind could forge X-Forwarded-Host to match its Origin.

import type { IncomingMessage as HttpRequest } from 'node:http'

export const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost'])

type HasHeaders = { headers: HttpRequest['headers'] }

export type OriginGate = {
  trustProxy: boolean
  isOriginAllowed(req: HasHeaders): boolean
}

function firstHeaderValue(v: string | string[] | undefined): string | null {
  if (typeof v === 'string') return v.split(',')[0]!.trim() || null
  if (Array.isArray(v) && v.length > 0) return String(v[0]).trim() || null
  return null
}

export function createOriginGate(host: string, trustProxyEnv: string | undefined): OriginGate {
  const trustProxy = trustProxyEnv == null
    ? LOOPBACK_HOSTS.has(host)
    : trustProxyEnv === '1' || trustProxyEnv.toLowerCase() === 'true'

  function expectedOrigin(req: HasHeaders): string | null {
    const xfHost = trustProxy ? firstHeaderValue(req.headers['x-forwarded-host']) : null
    const xfProto = trustProxy ? firstHeaderValue(req.headers['x-forwarded-proto']) : null
    const hostHeader = xfHost ?? firstHeaderValue(req.headers['host'])
    return hostHeader ? `${xfProto ?? 'http'}://${hostHeader}` : null
  }

  function isOriginAllowed(req: HasHeaders): boolean {
    const origin = firstHeaderValue(req.headers['origin'])
    // No Host to compare against denies.
    return origin == null || origin === expectedOrigin(req)
  }

  return { trustProxy, isOriginAllowed }
}
