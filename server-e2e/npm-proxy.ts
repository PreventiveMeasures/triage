// Same-origin proxy for the npm registry's bulk advisories endpoint
// (`POST https://registry.npmjs.org/-/npm/v1/security/advisories/bulk`).
// The registry doesn't emit CORS headers for arbitrary callers, so the
// browser can't call it directly; the relay forwards the body verbatim.
// Non-browser callers that omit Origin are allowed, like every /api/* route.

import type { IncomingMessage, ServerResponse } from 'node:http'
import { Buffer } from 'node:buffer'
import { catchRequestError, errStack, writeJsonError } from './util.ts'
import { NPM_ADVISORIES_TIMEOUT_MS, fetchNpmAdvisories } from '../server-common/npm-advisories.ts'

type HasHeaders = { headers: IncomingMessage['headers'] }

export const NPM_ADVISORIES_PATH = '/api/npm-advisories'
// Even a bundle with thousands of pinned versions serialises well under
// this; anything bigger is malformed input or a probe.
const REQUEST_BODY_LIMIT = 1 * 1024 * 1024

export function matchNpmAdvisoriesRoute(url: string | undefined): boolean {
  return typeof url === 'string' && url.split('?', 1)[0] === NPM_ADVISORIES_PATH
}

export type DispatchDeps = {
  isOriginAllowed: (req: HasHeaders) => boolean
  isShuttingDown: () => boolean
  debug: boolean
}

// Returns the in-flight promise (the caller `track`s it so SIGTERM awaits
// it) when the route matched, or null so the caller falls through.
export function dispatchNpmAdvisories(
  req: IncomingMessage,
  res: ServerResponse,
  deps: DispatchDeps,
): Promise<void> | null {
  if (!matchNpmAdvisoriesRoute(req.url)) return null
  if (deps.isShuttingDown()) {
    writeJsonError(res, 503, 'shutting-down', { 'connection': 'close' })
    return Promise.resolve()
  }
  if (!deps.isOriginAllowed(req)) {
    writeJsonError(res, 403, 'origin-denied')
    return Promise.resolve()
  }
  return handleNpmAdvisories(req, res, deps.debug).catch(catchRequestError(res, 'npm-advisories'))
}

// A client disconnect flips `destroyed` before `writableEnded`, and any
// write after that throws ERR_STREAM_DESTROYED.
function canWrite(res: ServerResponse): boolean {
  return !res.writableEnded && !res.destroyed
}

function deny(res: ServerResponse, status: number, reason: string): void {
  if (!canWrite(res)) return
  try { writeJsonError(res, status, reason) } catch {}
}

function writeJsonEnvelope(res: ServerResponse, status: number, body: unknown): void {
  if (!canWrite(res)) return
  try {
    const out = JSON.stringify(body)
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(out) })
    res.end(out)
  } catch {}
}

// Returns null once REQUEST_BODY_LIMIT is exceeded.
async function readRequestBody(req: IncomingMessage): Promise<Buffer | null> {
  const chunks: Buffer[] = []
  let received = 0
  for await (const chunk of req) {
    const buf = chunk as Buffer
    received += buf.byteLength
    if (received > REQUEST_BODY_LIMIT) return null
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}

async function handleNpmAdvisories(req: IncomingMessage, res: ServerResponse, debug: boolean): Promise<void> {
  if (req.method !== 'POST') { deny(res, 405, 'method-not-allowed'); return }
  // One controller covers both a hung upstream and a client that closes
  // mid-fetch (including during the body upload), so a stranded call can't
  // hold the SIGTERM drain open. Listen on `res` close, not `req`: the
  // request's `close` fires as soon as its body is drained, even on success.
  const controller = new AbortController()
  const timer = setTimeout(() => { try { controller.abort() } catch {} }, NPM_ADVISORIES_TIMEOUT_MS)
  const onResClose = (): void => {
    if (!res.writableEnded) controller.abort()
  }
  res.on('close', onResClose)
  try {
    let body: Buffer | null
    try {
      body = await readRequestBody(req)
    } catch (err: unknown) {
      // Mid-upload connection drop: the client is gone, nothing to answer.
      if (debug) console.warn('npm-advisories request body error:', errStack(err))
      return
    }
    if (body === null) {
      // Respond, then destroy: on a keep-alive connection the unread body
      // tail would otherwise be parsed as the start of the next request.
      deny(res, 413, 'payload-too-large')
      try { req.destroy() } catch {}
      return
    }
    const result = await fetchNpmAdvisories(body, controller.signal, debug)
    writeJsonEnvelope(res, result.status, result.body)
  } finally {
    clearTimeout(timer)
    res.off('close', onResClose)
  }
}
