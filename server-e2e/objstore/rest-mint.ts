// REST alternative to the WS `objstore-fetch` / `objstore-put-begin` /
// `objstore-delete` handshakes, so these ops survive an SSE replica hop.
// `POST /api/objstore/{tag}/{res}` with JSON `{ op, ts, signature, ... }`: the
// workspaceTag IS the Ed25519 pubkey, so verification is self-contained, and
// a timestamp + replay guard stands in for the connection nonce. fetch/put
// return the same token shapes as the WS path. See server-e2e/README.md
// "REST endpoints & tokens".

import type { IncomingMessage, ServerResponse } from 'node:http'
import { Buffer } from 'node:buffer'

import type { ObjstoreRestDeps, RouteMatch } from './rest.ts'
import { deny, denyConflict, sendJson } from './rest-deny.ts'
import { MAX_CONTENT_LENGTH, beginPut, deleteObject, getLive, isValidContentHash, isValidIncarnation, isValidSignature, objectMetaWire } from './store.ts'
import { mintGetToken, mintPutToken } from './tokens.ts'
import { verifyObjstoreDeleteRestSig, verifyObjstoreFetchRestSig, verifyObjstorePutBeginRestSig } from './sign.ts'
import { createFetchMintGuard } from './fetch-mint-guard.ts'

// One per-process guard for all three ops: their signatures use distinct
// canonical domains, so they can't collide.
const mintGuard = createFetchMintGuard()

// The put-begin body is a few hundred bytes; the cap stops a hostile client
// from streaming an unbounded body into memory.
const MINT_BODY_MAX = 4096

// Parsed JSON body, or null on overflow / read error / parse failure.
async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = []
  let total = 0
  try {
    for await (const chunk of req) {
      const buf = chunk as Buffer
      total += buf.length
      if (total > maxBytes) return null
      chunks.push(buf)
    }
  } catch { return null }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  catch { return null }
}

// Shape-checking the signature up front skips a wasted Ed25519 verify on
// obviously malformed input.
function parseMintAuth(body: object): { ts: number; signature: string } | null {
  const ts = (body as { ts?: unknown }).ts
  const signature = (body as { signature?: unknown }).signature
  if (!Number.isSafeInteger(ts) || (ts as number) < 0) return null
  if (!isValidSignature(signature)) return null
  return { ts: ts as number, signature }
}

// prevVersion/prevIncarnation travel as a null-iff-null pair (matches the WS
// `validPrevPair`); a non-null incarnation must be the wire shape.
function parsePrev(body: object): { prevVersion: number | null; prevIncarnation: string | null } | null {
  const { prevVersion: rawVersion, prevIncarnation: rawIncarnation } = body as { prevVersion?: unknown; prevIncarnation?: unknown }
  if (rawVersion != null && !Number.isSafeInteger(rawVersion)) return null
  const prevVersion = typeof rawVersion === 'number' ? rawVersion : null
  const prevIncarnation = typeof rawIncarnation === 'string' ? rawIncarnation : null
  if ((prevVersion === null) !== (prevIncarnation === null)) return null
  if (prevIncarnation !== null && !isValidIncarnation(prevIncarnation)) return null
  return { prevVersion, prevIncarnation }
}

// The signature rides the JSON body (never a header, cookie or URL), so it
// can't collide with a cookie-based auth proxy. A replayed signature is
// rejected, so client retries must re-sign with a fresh `ts`.
export async function handleRestMint(
  deps: ObjstoreRestDeps, req: IncomingMessage, res: ServerResponse, route: RouteMatch,
): Promise<void> {
  const body = await readJsonBody(req, MINT_BODY_MAX)
  if (!body || typeof body !== 'object') { deny(res, 400, 'bad-request'); return }
  const op = (body as { op?: unknown }).op
  if (op === 'fetch') { await handleRestFetchMint(deps, res, route, body); return }
  if (op === 'put') { await handleRestPutBegin(deps, res, route, body); return }
  if (op === 'delete') { await handleRestDelete(deps, res, route, body); return }
  deny(res, 400, 'bad-request')
}

// Each op verifies the signature BEFORE `mintGuard.admit`, so a bad-sig
// request can't consume replay-cache space. 'stale' / 'replay' are opaque 401s.
async function handleRestFetchMint(
  deps: ObjstoreRestDeps, res: ServerResponse, route: RouteMatch, body: object,
): Promise<void> {
  const auth = parseMintAuth(body)
  if (!auth) { deny(res, 400, 'bad-request'); return }
  if (!await verifyObjstoreFetchRestSig(route.tag, route.resourceTag, auth.ts, auth.signature)) {
    deny(res, 401, 'unauthorized'); return
  }
  if (mintGuard.admit(auth.signature, auth.ts) !== 'ok') { deny(res, 401, 'unauthorized'); return }
  const row = await getLive(deps.handle, route.tag, route.resourceTag)
  if (!row) { deny(res, 404, 'not-found'); return }
  const { token, exp } = mintGetToken(deps.secret, route.tag, route.resourceTag, row.version, row.incarnation)
  sendJson(res, 200, {
    ...objectMetaWire(row),
    urlPath: `/api/objstore/${route.tag}/${route.resourceTag}`,
    token,
    expiresAt: exp,
  })
}

// Mirrors the WS `handlePutBegin`. REST can't see a socket's operator-auth
// state, so the new-workspace gate (password configured AND workspace unseen)
// answers 401 and the client falls back to the in-band WS put-begin.
async function handleRestPutBegin(
  deps: ObjstoreRestDeps, res: ServerResponse, route: RouteMatch, body: object,
): Promise<void> {
  const auth = parseMintAuth(body)
  if (!auth) { deny(res, 400, 'bad-request'); return }
  const expectedLength = (body as { expectedLength?: unknown }).expectedLength
  if (!Number.isSafeInteger(expectedLength) || (expectedLength as number) < 0 || (expectedLength as number) > MAX_CONTENT_LENGTH) {
    deny(res, 400, 'bad-request'); return
  }
  const prev = parsePrev(body)
  if (!prev) { deny(res, 400, 'bad-request'); return }
  const { prevVersion, prevIncarnation } = prev
  const contentHash = (body as { contentHash?: unknown }).contentHash
  if (!isValidContentHash(contentHash)) { deny(res, 400, 'bad-request'); return }

  const fields = {
    workspaceTag: route.tag, resourceTag: route.resourceTag,
    prevVersion, prevIncarnation, contentHash, expectedLength: expectedLength as number,
  }
  if (!await verifyObjstorePutBeginRestSig(fields, auth.ts, auth.signature)) { deny(res, 401, 'unauthorized'); return }
  if (mintGuard.admit(auth.signature, auth.ts) !== 'ok') { deny(res, 401, 'unauthorized'); return }
  if (await deps.restPutGate(route.tag)) { deny(res, 401, 'unauthorized'); return }
  const result = await beginPut(deps.handle, {
    workspaceTag: route.tag, resourceTag: route.resourceTag,
    prevVersion, prevIncarnation, expectedLength: expectedLength as number,
    contentHash, signature: auth.signature,
  })
  if (!result.ok) {
    if (result.reason === 'workspace-full') { deny(res, 403, 'workspace-full'); return }
    denyConflict(res, result.conflict?.version ?? null, result.conflict?.incarnation ?? null); return
  }
  const { token, exp } = mintPutToken(deps.secret, route.tag, route.resourceTag, result.stagingId, expectedLength as number)
  sendJson(res, 200, {
    stagingId: result.stagingId,
    urlPath: `/api/objstore/${route.tag}/${route.resourceTag}`,
    token,
    expiresAt: exp,
  })
}

// Mirrors the WS `handleDelete`. No operator gate: delete is signature-gated,
// idempotent and creates nothing. 200 `{ deletedVersion }` (0 = no-op on a
// missing row with a null precondition), 409 conflict, or 404.
async function handleRestDelete(
  deps: ObjstoreRestDeps, res: ServerResponse, route: RouteMatch, body: object,
): Promise<void> {
  const auth = parseMintAuth(body)
  if (!auth) { deny(res, 400, 'bad-request'); return }
  const prev = parsePrev(body)
  if (!prev) { deny(res, 400, 'bad-request'); return }
  const { prevVersion, prevIncarnation } = prev

  const fields = { workspaceTag: route.tag, resourceTag: route.resourceTag, prevVersion, prevIncarnation }
  if (!await verifyObjstoreDeleteRestSig(fields, auth.ts, auth.signature)) { deny(res, 401, 'unauthorized'); return }
  if (mintGuard.admit(auth.signature, auth.ts) !== 'ok') { deny(res, 401, 'unauthorized'); return }
  const result = await deleteObject(deps.handle, route.tag, route.resourceTag, prevVersion, prevIncarnation)
  if (!result.ok) {
    if (result.reason === 'conflict') { denyConflict(res, result.conflict?.version ?? null, result.conflict?.incarnation ?? null); return }
    deny(res, 404, 'not-found'); return
  }
  sendJson(res, 200, { deletedVersion: result.deletedVersion })
  if (result.deletedVersion === 0) return
  // Fan out to all subscribers, the originator included (`except: null`, like the WS path).
  deps.broadcast(route.tag, { type: 'objstore-deleted', workspaceTag: route.tag, resourceTag: route.resourceTag, version: result.deletedVersion, incarnation: prevIncarnation! }, null)
  deps.publishObjDeleted(route.tag, route.resourceTag, result.deletedVersion, prevIncarnation!)
}
