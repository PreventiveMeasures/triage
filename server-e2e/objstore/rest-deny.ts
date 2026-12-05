// JSON response helpers for the objstore REST plane (./rest.ts +
// ./rest-mint.ts). Failures use one `{ error: <reason> }` envelope; reasons
// are documented in server-e2e/README.md. Unauthenticated callers only ever
// see 400/401/404, which gives a probe nothing it couldn't already enumerate.

import type { ServerResponse } from 'node:http'

export function sendJson(res: ServerResponse, status: number, body: object): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

export function deny(res: ServerResponse, status: number, body: string): void {
  sendJson(res, status, { error: body })
}

// Carries the live version/incarnation so a 409'd PUT / put-begin can rebase
// instead of retrying blindly (the WS plane's `objstore-conflict` analog).
export function denyConflict(res: ServerResponse, currentVersion: number | null, currentIncarnation: string | null): void {
  sendJson(res, 409, { error: 'conflict', currentVersion, currentIncarnation })
}
