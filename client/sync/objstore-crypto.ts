// Objstore signing payloads: a byte-for-byte mirror of
// `server-e2e/objstore/sign.ts`. Distinct domains keep a captured signature
// from replaying as another operation.

import { encodeUtf8 } from '../../common/utf8.js'

const PUT_DOMAIN = 'deepview-objstore.v1.put'
const DELETE_DOMAIN = 'deepview-objstore.v1.delete'
const FETCH_DOMAIN = 'deepview-objstore.v1.fetch'
// The REST mints (server-e2e/objstore/rest.ts) bind a client timestamp
// instead of the connection nonce; the server enforces a freshness window
// and a replay cache in its place.
const FETCH_REST_DOMAIN = 'deepview-objstore.v1.fetch-rest'
const PUT_REST_DOMAIN = 'deepview-objstore.v1.put-rest'
const DELETE_REST_DOMAIN = 'deepview-objstore.v1.delete-rest'

// `prevVersion: null` is the "must-not-exist" precondition. Numbers stay
// unstringified; the builders coerce them exactly as the server does.
export type ObjstorePutBeginFields = {
  workspaceTag: string
  resourceTag: string
  prevVersion: number | null
  prevIncarnation: string | null
  expectedLength: number
  contentHash: string
}

export type ObjstoreDeleteFields = {
  workspaceTag: string
  resourceTag: string
  prevVersion: number | null
  prevIncarnation: string | null
}

function intOrEmpty(v: number | null): string {
  return v == null ? '' : String(v)
}

// Newline-joined after the domain prefix: newlines can't occur in base64url
// or integer fields, so no length framing is needed. The WS builders bind
// the per-connection challenge nonce against cross-connection replay.
export function canonicalObjstorePut(fields: ObjstorePutBeginFields, connectionNonce: string): Uint8Array<ArrayBuffer> {
  return encodeUtf8([
    PUT_DOMAIN,
    fields.workspaceTag,
    fields.resourceTag,
    intOrEmpty(fields.prevVersion),
    fields.prevIncarnation ?? '',
    fields.contentHash,
    String(fields.expectedLength),
    connectionNonce,
  ].join('\n'))
}

export function canonicalObjstoreDelete(fields: ObjstoreDeleteFields, connectionNonce: string): Uint8Array<ArrayBuffer> {
  return encodeUtf8([
    DELETE_DOMAIN,
    fields.workspaceTag,
    fields.resourceTag,
    intOrEmpty(fields.prevVersion),
    fields.prevIncarnation ?? '',
    connectionNonce,
  ].join('\n'))
}

export function canonicalObjstoreFetch(workspaceTag: string, resourceTag: string, connectionNonce: string): Uint8Array<ArrayBuffer> {
  return encodeUtf8([FETCH_DOMAIN, workspaceTag, resourceTag, connectionNonce].join('\n'))
}

async function signCanonical(privateKey: CryptoKey, canonical: Uint8Array<ArrayBuffer>): Promise<string> {
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, privateKey, canonical))
  return sig.toBase64({ alphabet: 'base64url', omitPadding: true })
}

export function signObjstorePut(privateKey: CryptoKey, fields: ObjstorePutBeginFields, connectionNonce: string): Promise<string> {
  return signCanonical(privateKey, canonicalObjstorePut(fields, connectionNonce))
}

export function signObjstoreDelete(privateKey: CryptoKey, fields: ObjstoreDeleteFields, connectionNonce: string): Promise<string> {
  return signCanonical(privateKey, canonicalObjstoreDelete(fields, connectionNonce))
}

export function signObjstoreFetch(privateKey: CryptoKey, workspaceTag: string, resourceTag: string, connectionNonce: string): Promise<string> {
  return signCanonical(privateKey, canonicalObjstoreFetch(workspaceTag, resourceTag, connectionNonce))
}

// `ts` is the client's epoch-ms timestamp.
export function canonicalObjstoreFetchRest(workspaceTag: string, resourceTag: string, ts: number): Uint8Array<ArrayBuffer> {
  return encodeUtf8([FETCH_REST_DOMAIN, workspaceTag, resourceTag, String(ts)].join('\n'))
}

export function signObjstoreFetchRest(privateKey: CryptoKey, workspaceTag: string, resourceTag: string, ts: number): Promise<string> {
  return signCanonical(privateKey, canonicalObjstoreFetchRest(workspaceTag, resourceTag, ts))
}

export function canonicalObjstorePutRest(fields: ObjstorePutBeginFields, ts: number): Uint8Array<ArrayBuffer> {
  return encodeUtf8([
    PUT_REST_DOMAIN,
    fields.workspaceTag,
    fields.resourceTag,
    intOrEmpty(fields.prevVersion),
    fields.prevIncarnation ?? '',
    fields.contentHash,
    String(fields.expectedLength),
    String(ts),
  ].join('\n'))
}

export function signObjstorePutBeginRest(privateKey: CryptoKey, fields: ObjstorePutBeginFields, ts: number): Promise<string> {
  return signCanonical(privateKey, canonicalObjstorePutRest(fields, ts))
}

export function canonicalObjstoreDeleteRest(fields: ObjstoreDeleteFields, ts: number): Uint8Array<ArrayBuffer> {
  return encodeUtf8([
    DELETE_REST_DOMAIN,
    fields.workspaceTag,
    fields.resourceTag,
    intOrEmpty(fields.prevVersion),
    fields.prevIncarnation ?? '',
    String(ts),
  ].join('\n'))
}

export function signObjstoreDeleteRest(privateKey: CryptoKey, fields: ObjstoreDeleteFields, ts: number): Promise<string> {
  return signCanonical(privateKey, canonicalObjstoreDeleteRest(fields, ts))
}

// The writer signs this hash into put-begin, so a fetched body that doesn't
// match it proves the relay (or network) tampered with the bytes.
export async function computeContentHash(bytes: Uint8Array): Promise<string> {
  // `digest` rejects SharedArrayBuffer-backed views; callers never pass one.
  const digest = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>)
  return new Uint8Array(digest).toBase64({ alphabet: 'base64url', omitPadding: true })
}
