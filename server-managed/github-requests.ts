import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { GithubApiError, githubUnreachable, throwGithubResponseError } from './github-errors.ts'
import { timed } from './request-timing.ts'

export const GITHUB_API = 'https://api.github.com'
export const API_VERSION = '2022-11-28'
export const USER_AGENT = 'deepview-triage'

export const githubHeaders = (token: string | null) => ({
  ...(token == null ? {} : { authorization: `Bearer ${token}` }), 'accept': 'application/vnd.github+json',
  'user-agent': USER_AGENT, 'x-github-api-version': API_VERSION,
})

// Only outstanding reads: a completed answer (or failure) is never reused.
// Keep transports and credentials separate, including anonymous reads. When
// full, new reads proceed normally rather than waiting for an unrelated one.
const MAX_PENDING_READS = 1000
type PendingRead = { promise: Promise<unknown>; shared: boolean }
const pendingReads = new WeakMap<typeof fetch, Map<string, PendingRead>>()
const requestKey = (request: string) => createHash('sha256').update(request).digest('hex')

// Invalidate installation credentials and access verdicts when GitHub rejects
// a token, including when several callers share the rejected request.
const rejectedTokenListeners = new Set<(token: string, fetchImpl: typeof fetch) => void>()
export function onTokenRejected(listener: (token: string, fetchImpl: typeof fetch) => void): void {
  rejectedTokenListeners.add(listener)
}
function tokenRejected(token: string, fetchImpl: typeof fetch): void {
  for (const listener of rejectedTokenListeners) listener(token, fetchImpl)
}

export async function shareGithubRead<T>(fetchImpl: typeof fetch, request: string, read: () => Promise<T>): Promise<T> {
  let pending = pendingReads.get(fetchImpl)
  if (!pending) { pending = new Map(); pendingReads.set(fetchImpl, pending) }
  // The request includes credentials and query variables. Retain only its hash.
  const key = requestKey(request)
  const held = pending.get(key)
  if (held) {
    held.shared = true
    return structuredClone(await held.promise) as T
  }
  if (pending.size >= MAX_PENDING_READS) return read()
  const entry: PendingRead = { promise: read(), shared: false }
  pending.set(key, entry)
  try {
    const value = await entry.promise
    // Independent objects for coalesced callers, without copying large trees
    // or histories when nobody joined the read.
    return (entry.shared ? structuredClone(value) : value) as T
  } finally { pending.delete(key) }
}

// GETs answered with an ETag are asked again If-None-Match: a 304 doesn't count
// against the rate limit. Held LRU per transport, and in a store beyond this
// process (keepTaggedReadsIn) for fresh serverless instances.
const MAX_TAGGED_READS = 1000
const MAX_TAGGED_BYTES = 32 * 1024 * 1024
const MAX_TAGGED_READ_BYTES = 1024 * 1024
const MAX_STORED_READ_BYTES = 256 * 1024
export type TaggedRead = { etag: string; text: string }
const taggedReads = new WeakMap<typeof fetch, { reads: Map<string, TaggedRead>; bytes: number }>()
const taggedOf = (fetchImpl: typeof fetch) => {
  let tagged = taggedReads.get(fetchImpl)
  if (!tagged) taggedReads.set(fetchImpl, tagged = { reads: new Map(), bytes: 0 })
  return tagged
}
// Installation tokens share one key since the App mints them anew every few
// minutes; GitHub still checks access.
const taggedRequest = (url: string, token: string | null) => JSON.stringify([url, token?.startsWith('ghs_') ? { installation: true } : token])

// http.ts registers the database's. Its failures are ignored.
export interface TaggedStore { read(key: string): Promise<TaggedRead | null>; write(key: string, read: TaggedRead): Promise<void> }
let taggedStore: TaggedStore | null = null
export function keepTaggedReadsIn(store: TaggedStore | null): void { taggedStore = store }
// Another for the reads `work` makes, as of a request that reads and writes its database together.
const taggedStores = new AsyncLocalStorage<TaggedStore>()
export const withTaggedReadsIn = <T>(store: TaggedStore, work: () => Promise<T>): Promise<T> => taggedStores.run(store, work)

function taggedRead(fetchImpl: typeof fetch, request: string): TaggedRead | undefined | Promise<TaggedRead | undefined> {
  const { reads } = taggedOf(fetchImpl)
  const key = requestKey(request)
  const read = reads.get(key)
  if (read) { reads.delete(key); reads.set(key, read); return read }
  const store = taggedStores.getStore() ?? taggedStore
  return store ? storedTaggedRead(fetchImpl, key, store) : undefined
}
async function storedTaggedRead(fetchImpl: typeof fetch, key: string, store: TaggedStore) {
  const stored = await store.read(key).catch(() => null)
  if (!stored || typeof stored.etag !== 'string' || typeof stored.text !== 'string') return undefined
  holdTaggedRead(fetchImpl, key, stored)
  return stored
}

async function keepTaggedRead(fetchImpl: typeof fetch, request: string, etag: string, text: string): Promise<void> {
  const key = requestKey(request)
  holdTaggedRead(fetchImpl, key, { etag, text })
  if (text.length <= MAX_STORED_READ_BYTES) await (taggedStores.getStore() ?? taggedStore)?.write(key, { etag, text }).catch(() => {})
}
function holdTaggedRead(fetchImpl: typeof fetch, key: string, read: TaggedRead) {
  const tagged = taggedOf(fetchImpl)
  const before = tagged.reads.get(key)
  if (before) { tagged.reads.delete(key); tagged.bytes -= before.text.length }
  if (read.text.length > MAX_TAGGED_READ_BYTES) return
  tagged.reads.set(key, read)
  tagged.bytes += read.text.length
  for (const [oldest, held] of tagged.reads) {
    if (tagged.reads.size <= MAX_TAGGED_READS && tagged.bytes <= MAX_TAGGED_BYTES) break
    tagged.reads.delete(oldest)
    tagged.bytes -= held.text.length
  }
}

export const encodedPath = (path: string) => path.split('/').map(encodeURIComponent).join('/')
export const repoApi = (fullName: string) => `${GITHUB_API}/repos/${encodedPath(fullName)}`

// Network, non-2xx and malformed answers become a GithubApiError (401 passes through for
// the caller); redirects fail as `github-moved`, GitHub's answer for renamed or transferred
// repos. Identical GETs share an outstanding read; POSTs opt in only for read-only GraphQL.
export function githubJson(url: string, token: string | null, fetchImpl: typeof fetch, method: 'GET' | 'POST' = 'GET', body?: unknown,
  readOnly = method === 'GET'): Promise<unknown> {
  if (readOnly) return shareGithubRead(fetchImpl, JSON.stringify([url, token, method, body]), () => githubJson(url, token, fetchImpl, method, body, false))
  const request = method === 'GET' && body === undefined ? taggedRequest(url, token) : null
  return timed('gh', async () => {
    const held = request === null ? undefined : taggedRead(fetchImpl, request)
    const tagged = held instanceof Promise ? await held : held
    let res: Response
    const started = Date.now()
    try {
      res = await fetchImpl(url, {
        method,
        signal: AbortSignal.timeout(body === undefined ? 10_000 : 20_000),
        redirect: 'manual',
        headers: {
          ...githubHeaders(token), ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(tagged ? { 'if-none-match': tagged.etag } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    } catch (error) { throw githubUnreachable(error, started) }
    if (res.status === 401 && token) tokenRejected(token, fetchImpl)
    if (res.status === 304 && tagged) return JSON.parse(tagged.text) as unknown
    if (!res.ok) await throwGithubResponseError(res)
    // The body is read within the same timeout, so one cut short is unreachable;
    // only non-JSON is malformed. A 202 (GitHub still working) is never kept.
    const etag = request === null || res.status !== 200 ? null : res.headers?.get('etag') ?? null
    let text: string | null = null, value: unknown
    try {
      if (etag === null) return await res.json()
      text = await res.text()
      value = JSON.parse(text)
    } catch (error) {
      throw error instanceof SyntaxError ? new GithubApiError(502, 'github-malformed') : githubUnreachable(error, started)
    }
    await keepTaggedRead(fetchImpl, request!, etag, text)
    return value
  })
}
