// Canonical bytes + Ed25519 verifiers for the v1.objstore extension.
// Domain prefixes are distinct from triage-sync's so a captured save
// / subscribe signature can't be replayed as a PUT / DELETE / LIST
// / FETCH and vice versa.

import { encodeUtf8 } from '../../common/utf8.js'
import { verifyEd25519 } from '../sign.ts'
import { isValidIncarnation } from './store.ts'

const OBJSTORE_PUT_DOMAIN = 'deepview-objstore.v1.put'
const OBJSTORE_DELETE_DOMAIN = 'deepview-objstore.v1.delete'
const OBJSTORE_FETCH_DOMAIN = 'deepview-objstore.v1.fetch'
// REST domains MUST match the client's *_REST_DOMAIN constants
// (client/sync/objstore-crypto.ts). Distinct from the WS domains so a WS
// signature can't be replayed against the REST mint endpoint.
const OBJSTORE_FETCH_REST_DOMAIN = 'deepview-objstore.v1.fetch-rest'
const OBJSTORE_PUT_REST_DOMAIN = 'deepview-objstore.v1.put-rest'
const OBJSTORE_DELETE_REST_DOMAIN = 'deepview-objstore.v1.delete-rest'

// Wire shapes post-`JSON.parse`: every field is `unknown` until the
// verifier's own type checks (the trust boundary) narrow it.
export type ObjstorePutBeginMsg = {
  workspaceTag?: unknown
  resourceTag?: unknown
  prevVersion?: unknown
  prevIncarnation?: unknown
  expectedLength?: unknown
  contentHash?: unknown
  signature?: unknown
}

export type ObjstoreDeleteMsg = {
  workspaceTag?: unknown
  resourceTag?: unknown
  prevVersion?: unknown
  prevIncarnation?: unknown
  signature?: unknown
}

export type ObjstoreFetchMsg = {
  workspaceTag?: unknown
  resourceTag?: unknown
  signature?: unknown
}

type PutRestFields = {
  workspaceTag: string; resourceTag: string; prevVersion: number | null; prevIncarnation: string | null
  contentHash: string; expectedLength: number
}
type DeleteRestFields = { workspaceTag: string; resourceTag: string; prevVersion: number | null; prevIncarnation: string | null }

// Null prevVersion / prevIncarnation → '', otherwise the decimal / id string
// (byte-identical to the client's encoding).
function orEmpty(v: unknown): string {
  return v == null ? '' : String(v)
}

// Newline-joined fields after the domain prefix (same construction as
// triage-sync's canonicalSave); newlines can't occur in base64url or integer
// fields, so the framing is unambiguous.
//
// WS canonicals bind the per-connection challenge nonce so a captured frame
// can't be replayed on another connection (e.g. a delete whenever versions
// realign, since they restart at 1).
function canonicalObjstorePut(msg: ObjstorePutBeginMsg, connectionNonce: string): Uint8Array<ArrayBuffer> {
  return encodeUtf8([
    OBJSTORE_PUT_DOMAIN,
    msg.workspaceTag as string,
    msg.resourceTag as string,
    orEmpty(msg.prevVersion),
    orEmpty(msg.prevIncarnation),
    msg.contentHash as string,
    String(msg.expectedLength),
    connectionNonce,
  ].join('\n'))
}

function canonicalObjstoreDelete(msg: ObjstoreDeleteMsg, connectionNonce: string): Uint8Array<ArrayBuffer> {
  return encodeUtf8([
    OBJSTORE_DELETE_DOMAIN,
    msg.workspaceTag as string,
    msg.resourceTag as string,
    orEmpty(msg.prevVersion),
    orEmpty(msg.prevIncarnation),
    connectionNonce,
  ].join('\n'))
}

function canonicalObjstoreFetch(msg: ObjstoreFetchMsg, connectionNonce: string): Uint8Array<ArrayBuffer> {
  return encodeUtf8([
    OBJSTORE_FETCH_DOMAIN,
    msg.workspaceTag as string,
    msg.resourceTag as string,
    connectionNonce,
  ].join('\n'))
}

// REST canonicals mirror the WS ones but bind the client epoch-ms `ts` in
// place of the nonce; the REST handler enforces freshness + replay dedup.
function canonicalObjstoreFetchRest(workspaceTag: string, resourceTag: string, ts: number): Uint8Array<ArrayBuffer> {
  return encodeUtf8([
    OBJSTORE_FETCH_REST_DOMAIN,
    workspaceTag,
    resourceTag,
    String(ts),
  ].join('\n'))
}

function canonicalObjstorePutRest(fields: PutRestFields, ts: number): Uint8Array<ArrayBuffer> {
  return encodeUtf8([
    OBJSTORE_PUT_REST_DOMAIN,
    fields.workspaceTag,
    fields.resourceTag,
    orEmpty(fields.prevVersion),
    orEmpty(fields.prevIncarnation),
    fields.contentHash,
    String(fields.expectedLength),
    String(ts),
  ].join('\n'))
}

function canonicalObjstoreDeleteRest(fields: DeleteRestFields, ts: number): Uint8Array<ArrayBuffer> {
  return encodeUtf8([
    OBJSTORE_DELETE_REST_DOMAIN,
    fields.workspaceTag,
    fields.resourceTag,
    orEmpty(fields.prevVersion),
    orEmpty(fields.prevIncarnation),
    String(ts),
  ].join('\n'))
}

// Safe integers only: a value above 2^53-1 isn't exactly representable, so
// it could round-trip differently on receivers and break size comparisons.
function isSafeNonNegativeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
}

function isSafeIntOrNull(v: unknown): boolean {
  return v == null || (typeof v === 'number' && Number.isSafeInteger(v))
}

// The workspaceTag IS the Ed25519 public key. A throw from the canonical
// build (lone surrogate, etc.) is a verify failure, never an escaping exception.
function verifyCanonical(workspaceTag: string, signature: string, build: () => Uint8Array<ArrayBuffer>): Promise<boolean> {
  let payload: Uint8Array<ArrayBuffer>
  try { payload = build() } catch { return Promise.resolve(false) }
  return verifyEd25519(workspaceTag, payload, signature)
}

// Shared tail for the WS verifiers: the universal string checks, then
// build → verify. Each verifier adds only its message-specific gates.
async function verifyObjstoreSig(
  msg: { workspaceTag?: unknown; signature?: unknown },
  connectionNonce: unknown,
  build: (connectionNonce: string) => Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  if (typeof msg.workspaceTag !== 'string') return false
  if (typeof msg.signature !== 'string') return false
  if (typeof connectionNonce !== 'string') return false
  return await verifyCanonical(msg.workspaceTag, msg.signature, () => build(connectionNonce))
}

// prevIncarnation travels as an inseparable pair with prevVersion (both null,
// or a number + a valid id), so a half-pair can't slip a version match past
// the CAS without the matching incarnation.
function validPrevPair(prevVersion: unknown, prevIncarnation: unknown): boolean {
  if (prevVersion == null) return prevIncarnation == null
  return isValidIncarnation(prevIncarnation)
}

export function verifyObjstorePutSig(msg: ObjstorePutBeginMsg, connectionNonce: unknown): Promise<boolean> {
  if (typeof msg.resourceTag !== 'string') return Promise.resolve(false)
  if (typeof msg.contentHash !== 'string') return Promise.resolve(false)
  if (!isSafeIntOrNull(msg.prevVersion)) return Promise.resolve(false)
  if (!validPrevPair(msg.prevVersion, msg.prevIncarnation)) return Promise.resolve(false)
  if (!isSafeNonNegativeInt(msg.expectedLength)) return Promise.resolve(false)
  return verifyObjstoreSig(msg, connectionNonce, (nonce) => canonicalObjstorePut(msg, nonce))
}

export function verifyObjstoreDeleteSig(msg: ObjstoreDeleteMsg, connectionNonce: unknown): Promise<boolean> {
  if (typeof msg.resourceTag !== 'string') return Promise.resolve(false)
  if (!isSafeIntOrNull(msg.prevVersion)) return Promise.resolve(false)
  if (!validPrevPair(msg.prevVersion, msg.prevIncarnation)) return Promise.resolve(false)
  return verifyObjstoreSig(msg, connectionNonce, (nonce) => canonicalObjstoreDelete(msg, nonce))
}

export function verifyObjstoreFetchSig(msg: ObjstoreFetchMsg, connectionNonce: unknown): Promise<boolean> {
  if (typeof msg.resourceTag !== 'string') return Promise.resolve(false)
  return verifyObjstoreSig(msg, connectionNonce, (nonce) => canonicalObjstoreFetch(msg, nonce))
}

// REST verifiers take fields the caller (rest-mint.ts) already parsed and
// range-checked; no socket nonce or stored key is involved.
export function verifyObjstoreFetchRestSig(
  workspaceTag: string, resourceTag: string, ts: number, signature: string,
): Promise<boolean> {
  return verifyCanonical(workspaceTag, signature, () => canonicalObjstoreFetchRest(workspaceTag, resourceTag, ts))
}

export function verifyObjstorePutBeginRestSig(fields: PutRestFields, ts: number, signature: string): Promise<boolean> {
  return verifyCanonical(fields.workspaceTag, signature, () => canonicalObjstorePutRest(fields, ts))
}

export function verifyObjstoreDeleteRestSig(fields: DeleteRestFields, ts: number, signature: string): Promise<boolean> {
  return verifyCanonical(fields.workspaceTag, signature, () => canonicalObjstoreDeleteRest(fields, ts))
}
