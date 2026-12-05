import { Buffer } from 'node:buffer'

const UPSTREAM_URL = 'https://registry.npmjs.org/-/npm/v1/security/advisories/bulk'
const RESPONSE_BODY_LIMIT = 4 * 1024 * 1024
export const NPM_ADVISORIES_TIMEOUT_MS = 30_000

export async function fetchNpmAdvisories(body: Buffer, signal: AbortSignal, debug = false): Promise<{ status: number; body: unknown }> {
  let upstream: Response
  try {
    upstream = await fetch(UPSTREAM_URL, {
      method: 'POST',
      // The bulk endpoint requires JSON. No client header is forwarded, so
      // nothing of the client (cookies, auth, UA) reaches the registry.
      headers: { 'content-type': 'application/json', 'accept': 'application/json' },
      // Buffer's ArrayBufferLike doesn't satisfy BodyInit's typing.
      body: new Uint8Array(body),
      signal,
    })
  } catch (err: unknown) {
    if (debug) console.warn('npm-advisories upstream error:', err)
    return { status: 502, body: { error: 'upstream-unreachable' } }
  }
  // Parse rather than trust Content-Type, which Cloudflare strips from some
  // responses and a captive portal can misdeclare.
  const upstreamContentType = upstream.headers.get('content-type') ?? ''
  let buffered: Buffer | null
  try {
    buffered = await readUpstreamBody(upstream)
  } catch (err: unknown) {
    if (debug) console.warn('npm-advisories upstream body error:', err)
    return { status: 502, body: { error: 'upstream-unreachable' } }
  }
  if (buffered === null) {
    if (debug) console.warn(`npm-advisories upstream too large: status=${upstream.status}`)
    return { status: 502, body: { error: 'upstream-too-large', upstreamStatus: upstream.status } }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(buffered.toString('utf8'))
  } catch {
    if (debug) console.warn(`npm-advisories upstream non-JSON: status=${upstream.status} ct=${upstreamContentType || '<none>'} bytes=${buffered.byteLength}`)
    return { status: 502, body: {
      error: 'upstream-not-json',
      upstreamStatus: upstream.status,
      upstreamContentType: upstreamContentType || null,
    } }
  }
  return { status: upstream.status, body: parsed }
}

// The body up to RESPONSE_BODY_LIMIT, else null. The final cancel() frees the
// undici socket on error or overflow, which a locked reader holds until GC.
async function readUpstreamBody(upstream: Response): Promise<Buffer | null> {
  if (!upstream.body) return Buffer.alloc(0)
  const reader = upstream.body.getReader()
  const chunks: Uint8Array[] = []
  let received = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      received += value.byteLength
      if (received > RESPONSE_BODY_LIMIT) return null
      chunks.push(value)
    }
    return Buffer.concat(chunks)
  } finally {
    try { await reader.cancel() } catch {}
  }
}
