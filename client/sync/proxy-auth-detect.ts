// Detects an auth proxy that 3xx-redirects to a login page, which the
// transport alone can't tell from "server down". 401/403 and inline login
// pages are deliberately not sniffed (risks mislabelling a 5xx).

import { wsUrlToSseUrl } from './sse-transport.ts'

// Current state, not sticky: it clears as soon as the connection recovers.
let proxyAuthRequiredLatch = false
const listeners = new Set<(required: boolean) => void>()

export function proxyAuthRequired(): boolean {
  return proxyAuthRequiredLatch
}

export function setProxyAuthRequired(next: boolean): void {
  if (proxyAuthRequiredLatch === next) return
  proxyAuthRequiredLatch = next
  if (next) {
    console.warn(
      'triage-sync: the sync relay appears to sit behind an authentication proxy ' +
      '(e.g. Cloudflare Access) and this session is no longer authorised — reconnects ' +
      'are being redirected to the proxy login. Reload the page to sign in again.',
    )
  }
  for (const cb of listeners) {
    try { cb(next) } catch (err) { console.warn('proxyAuthRequired listener:', err) }
  }
}

// Also delivers the current value once, on a microtask. Each subscription
// wraps `cb` so subscribing the same function twice stays independent.
export function onProxyAuthRequired(cb: (required: boolean) => void): () => void {
  const wrapped = (required: boolean) => cb(required)
  listeners.add(wrapped)
  queueMicrotask(() => {
    if (!listeners.has(wrapped)) return
    try { wrapped(proxyAuthRequiredLatch) } catch (err) { console.warn('proxyAuthRequired listener:', err) }
  })
  return () => listeners.delete(wrapped)
}

// The relay never 3xx-redirects `/api/sync*`, so an opaque redirect there can
// only be an intermediary bouncing us to its login. Every inconclusive
// outcome resolves `false`, so a real outage is never reported as proxy auth.
export async function probeProxyAuth(wsUrl: string): Promise<boolean> {
  if (typeof fetch === 'undefined') return false
  if (!wsUrl) return false
  let url: string
  try { url = wsUrlToSseUrl(wsUrl) } catch { return false }
  let res: Response
  try {
    res = await fetch(url, {
      method: 'GET',
      // Surface a 3xx as an `opaqueredirect` response instead of following it.
      redirect: 'manual',
      // Send the proxy's session cookie, so only an expired/absent session redirects.
      credentials: 'same-origin',
      cache: 'no-store',
    })
  } catch {
    return false
  }
  return res.type === 'opaqueredirect'
}
