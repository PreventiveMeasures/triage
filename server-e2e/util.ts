// Small cross-cutting helpers shared by the triage-sync and objstore planes.

import { randomBytes } from 'node:crypto'
import type { OutgoingHttpHeaders, ServerResponse } from 'node:http'

// Truncate a base64url tag for `DEBUG=1` logging. A full workspaceTag
// is an Ed25519 public key; operator logs shouldn't carry it verbatim.
export function debugTag(s: string): string { return `${s.slice(0, 12)}…` }

// Truncated blob / staging id for logs. Tolerates a non-string so a
// diagnostic path can't itself throw on bad input.
export function debugId(s: unknown): string {
  return typeof s === 'string' ? `${s.slice(0, 12)}…` : '<no-id>'
}

// 16 random bytes → 22 base64url chars. `isValidStagingId` in
// objstore/store.ts validates exactly this shape.
export function randomId(): string { return randomBytes(16).toString('base64url') }

// Pass these as a separate `console.*` argument, not in a template literal:
// a non-Error throw is returned unchanged so console renders it structurally
// instead of as `[object Object]`.
export function errMsg(err: unknown): unknown { return (err as Error)?.message ?? err }
export function errStack(err: unknown): unknown { return (err as Error)?.stack ?? err }

export function writeJsonError(res: ServerResponse, status: number, error: string, headers: OutgoingHttpHeaders = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', ...headers })
  res.end(JSON.stringify({ error }))
}

// Call before answering a request whose body may be left partly unread. A reader
// that stops early detaches `req` from its socket, which then stays paused:
// on keep-alive it would serve nothing more, yet never time out.
export function closeAfterResponse(res: ServerResponse): void { res.setHeader('connection', 'close') }

// Last-resort catch for a request handler's promise: log, then end the
// response so the TCP socket doesn't dangle.
export function catchRequestError(res: ServerResponse, label: string): (err: unknown) => void {
  return (err) => {
    console.warn(`${label} handler error:`, errStack(err))
    if (res.headersSent) { try { res.destroy() } catch {} }
    else { try { writeJsonError(res, 500, 'internal') } catch {} }
  }
}
