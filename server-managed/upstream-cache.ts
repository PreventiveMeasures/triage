import { Buffer } from 'node:buffer'
import { constants } from 'node:fs'
import { mkdir, open, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { gunzip, gzip } from 'node:zlib'
import type { CacheStore, Package } from '@preventive/upstream/advisories.js'
import type { ManagedSql } from './sql.ts'

// Records @preventive/upstream would otherwise keep in its disk cache, shared by every instance:
// repositories' advisory listings and whether npm packages or GitHub repositories are public.
// Upstream stamps and expires values, so rows are never evicted; only public data, so shared across viewers.
export const UPSTREAM_CACHE_SCHEMA = `
CREATE TABLE IF NOT EXISTS managed_upstream_cache (
  cache_key TEXT PRIMARY KEY,
  value     TEXT NOT NULL,
  cached_at INTEGER NOT NULL
) STRICT;
`

export interface UpstreamCacheStore {
  getUpstreamCacheEntry(key: string): Promise<string | null>
  getUpstreamCacheEntries(keys: string[]): Promise<Map<string, string>>
  // Kept entries of `first`, else of `then`, in one statement; `first` says which.
  getFirstUpstreamCacheEntries(first: string[], then: string[]): Promise<{ first: boolean; entries: Map<string, string> }>
  setUpstreamCacheEntry(key: string, value: string, cachedAt: number): Promise<void>
  // In one statement; a key given twice keeps its last value. One with its own `at` is kept at it.
  setUpstreamCacheEntries(entries: [key: string, value: string, at?: number][], cachedAt: number): Promise<void>
  deleteUpstreamCacheEntry(key: string): Promise<void>
  // Deletes entries under `prefix` (no LIKE wildcards) kept before `before`, reading the whole table.
  deleteUpstreamCacheEntries(prefix: string, before: number): Promise<number>
}

export function upstreamCacheMethods(db: ManagedSql): UpstreamCacheStore {
  const get = db.prepare('SELECT value FROM managed_upstream_cache WHERE cache_key = ?')
  const getMany = db.prepare('SELECT cache_key, value FROM managed_upstream_cache WHERE cache_key IN (SELECT value FROM json_each(?))')
  const getFirst = db.prepare(`WITH found AS (SELECT cache_key, value FROM managed_upstream_cache WHERE cache_key IN (SELECT value FROM json_each(?)))
    SELECT cache_key, value, 1 AS in_first FROM found
    UNION ALL SELECT cache_key, value, 0 AS in_first FROM managed_upstream_cache
      WHERE cache_key IN (SELECT value FROM json_each(?)) AND NOT EXISTS (SELECT 1 FROM found)`)
  // A slower concurrent audit cannot replace a newer listing with an older one.
  const insert = (rows: number) => db.prepare(`INSERT INTO managed_upstream_cache (cache_key, value, cached_at) VALUES ${Array.from({ length: rows }, () => '(?, ?, ?)').join(', ')}
    ON CONFLICT (cache_key) DO UPDATE SET value = excluded.value, cached_at = excluded.cached_at
    WHERE managed_upstream_cache.cached_at <= excluded.cached_at`)
  const set = insert(1)
  const remove = db.prepare('DELETE FROM managed_upstream_cache WHERE cache_key = ?')
  const removeMany = db.prepare('DELETE FROM managed_upstream_cache WHERE cache_key LIKE ? AND cached_at < ?')
  // By row count.
  const setMany = new Map<number, ReturnType<ManagedSql['prepare']>>()
  return {
    async getUpstreamCacheEntry(key) {
      const row = await get.get(key) as { value: string } | undefined
      return row?.value ?? null
    },
    async getUpstreamCacheEntries(keys) {
      if (keys.length === 0) return new Map()
      const rows = await getMany.all(JSON.stringify(keys)) as { cache_key: string; value: string }[]
      return new Map(rows.map(row => [row.cache_key, row.value]))
    },
    async getFirstUpstreamCacheEntries(first, then) {
      if (first.length === 0 && then.length === 0) return { first: false, entries: new Map() }
      const rows = await getFirst.all(JSON.stringify(first), JSON.stringify(then)) as { cache_key: string; value: string; in_first: number }[]
      return { first: rows.some(row => Number(row.in_first) === 1), entries: new Map(rows.map(row => [row.cache_key, row.value])) }
    },
    async setUpstreamCacheEntry(key, value, cachedAt) {
      await set.run(key, value, cachedAt)
    },
    async setUpstreamCacheEntries(entries, cachedAt) {
      const rows = [...new Map(entries.map(entry => [entry[0], entry])).values()]
      if (rows.length === 0) return
      let many = setMany.get(rows.length)
      if (!many) setMany.set(rows.length, many = insert(rows.length))
      await many.run(...rows.flatMap(([key, value, at = cachedAt]) => [key, value, at]))
    },
    async deleteUpstreamCacheEntry(key) {
      await remove.run(key)
    },
    async deleteUpstreamCacheEntries(prefix, before) {
      return Number((await removeMany.run(`${prefix}%`, before)).changes)
    },
  }
}

// An audit's cache: listings and public names in the shared store
// (upstreamCache, also read by known-listings.ts), the rest on upstream's disk
// cache where the server has one (off Vercel), else nowhere.
export function auditCache(cacheDir: string | null | undefined, db: UpstreamCacheStore, signal: AbortSignal, debug = false, keys: Iterable<string> = []): CacheStore {
  const kept = upstreamCache(db, signal, debug, keys)
  if (!cacheDir) return kept
  const disk = diskCache(cacheDir)
  return { read: (type, key) => (CACHED_TYPES.has(type) ? kept : disk).read(type, key),
    write: (type, key, value) => (CACHED_TYPES.has(type) ? kept : disk).write(type, key, value) }
}

// Only listings and public names are kept: upstream's other records (npm
// version documents, registries' repository lookups) read as misses and are
// not written.
export const LISTINGS = 'github/advisories'
const PUBLIC_NAMES = 'npm/public'
const PUBLIC_REPOS = 'github/public'
const CACHED_TYPES = new Set([LISTINGS, PUBLIC_NAMES, PUBLIC_REPOS])

// The keys an audit of `packages` reads first: listings of the repositories it knows (`github`
// packages, `soldeer` packages' repositories, every package's with `repoAdvisories`), lowercased
// as upstream asks, and whether each npm package and non-`internal` `github` repository is public.
export function auditedKeys(packages: Iterable<Package>, repoAdvisories: boolean): string[] {
  return [...new Set([...packages].flatMap(pkg => {
    const repo = pkg.ecosystem === 'github' ? pkg.name : pkg.ecosystem === 'soldeer' || repoAdvisories ? pkg.github : undefined
    const asked = pkg.ecosystem === 'npm' ? [`${PUBLIC_NAMES}/${pkg.name}`]
      : pkg.ecosystem === 'github' && pkg.internal !== true ? [`${PUBLIC_REPOS}/${pkg.name.toLowerCase()}`] : []
    return [...asked, ...repo === undefined ? [] : [`${LISTINGS}/${repo.toLowerCase()}`]]
  }))]
}

// The cache is an optimization: a database failure is a miss, never a failed
// audit. Once `signal` aborts, the request's database work is over and the
// store is left alone, though upstream may still be reading.
export function upstreamCache(db: UpstreamCacheStore, signal: AbortSignal, debug = false, keys: Iterable<string> = []): CacheStore {
  // Upstream reads keys one (or eight) at a time and a request's queries share one connection
  // (Neon), so the first read fetches all of `keys` at once; others, or all if that fails, alone.
  const batched = new Set(keys)
  let batch: Promise<Map<string, string> | null> | undefined
  const readBatch = () => batch ??= db.getUpstreamCacheEntries([...batched]).catch((error: unknown) => {
    if (debug) console.warn('managed: upstream cache read failed:', error)
    return null
  })
  return {
    async read(type, key) {
      if (!CACHED_TYPES.has(type) || signal.aborted) return null
      const cacheKey = `${type}/${key}`
      try {
        const found = batched.has(cacheKey) ? await readBatch() : null
        const value = found ? found.get(cacheKey) ?? null : await db.getUpstreamCacheEntry(cacheKey)
        return value === null ? null : JSON.parse(value) as unknown
      } catch (error) {
        if (debug) console.warn('managed: upstream cache read failed:', error)
        return null
      }
    },
    async write(type, key, value) {
      if (!CACHED_TYPES.has(type) || signal.aborted) return
      try { await db.setUpstreamCacheEntry(`${type}/${key}`, JSON.stringify(value), Date.now()) } catch (error) {
        if (debug) console.warn('managed: upstream cache write failed:', error)
      }
    },
  }
}

// The path upstream's cachePath gives `file` under `dir`: `@babel+core@7.29.7.tgz`,
// a capital as `!` and the letter, a Windows device name's first letter escaped.
export function upstreamCachePath(root: string, dir: string, file: string): string {
  const name = encodeURIComponent(file.replaceAll(/[!A-Z]/gu, char => `!${char.toLowerCase()}`))
    .replaceAll('%40', '@').replaceAll('%2F', '+')
    .replace(/^(?=(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$))./u, char => `%${char.codePointAt(0)!.toString(16).toUpperCase()}`)
  return join(root, dir, name)
}

// A kept file, where it is a regular file of at most `max` bytes, checked on
// the file as opened (a FIFO or device would block or never end), and read
// to the size it had then.
export async function readKeptFile(path: string, max: number): Promise<Uint8Array | null> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch(() => null)
  if (!handle) return null
  try {
    const stats = await handle.stat()
    if (!stats.isFile() || stats.size > max) return null
    const bytes = Buffer.allocUnsafe(stats.size)
    for (let at = 0; at < bytes.length;) {
      const { bytesRead } = await handle.read(bytes, at, bytes.length - at, at)
      if (bytesRead === 0) return null
      at += bytesRead
    }
    return bytes
  } catch { return null }
  finally { await handle.close() }
}

// `bytes` kept at `path`, written whole beside it first and then moved in, so a
// reader finds the old file or the new one, never part of one; a failure
// keeps nothing.
let tmpSeq = 0
export async function keepFile(path: string, bytes: Uint8Array) {
  const tmp = `${path}.${process.pid}.${++tmpSeq}.tmp`
  try {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(tmp, bytes)
    await rename(tmp, path)
  } catch { await rm(tmp, { force: true }).catch(() => {}) }
}

const gunzipAsync = promisify(gunzip)
const gzipAsync = promisify(gzip)

// What keepJson kept, or null where nothing readable within `limit` bytes is.
export async function readKeptJson(path: string, limit: number): Promise<{ etag: string; json: Record<string, unknown> } | null> {
  const bytes = await readKeptFile(path, limit)
  if (!bytes) return null
  const object = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
  try {
    const kept: unknown = JSON.parse((await gunzipAsync(bytes, { maxOutputLength: limit + 1024 })).toString('utf8'))
    return object(kept) && typeof kept['etag'] === 'string' && object(kept['json']) ? { etag: kept['etag'], json: kept['json'] } : null
  } catch { return null }
}

// `body`, an upstream's JSON object as it wrote it, kept with its `etag`.
export async function keepJson(path: string, etag: string, body: Buffer) {
  await keepFile(path, await gzipAsync(Buffer.concat([Buffer.from(`{"etag":${JSON.stringify(etag)},"json":`), body, Buffer.from('}')])))
}

// Upstream's disk cache at `root` (setCacheDir), JSON only, in the files
// upstream itself uses (`key.json`, or `key.json.gz` where it gzips), read
// within its MAX_BYTES.
const GZIPPED = new Set([LISTINGS, 'npm/versions', 'rubysec/index', 'rubysec/advisories'])
const KEPT_BYTES = 512 * 1024 * 1024
const utf8 = new TextDecoder('utf-8', { fatal: true })
function diskCache(root: string): CacheStore {
  const pathOf = (type: string, key: string) => upstreamCachePath(root, type, GZIPPED.has(type) ? `${key}.json.gz` : `${key}.json`)
  return {
    async read(type, key) {
      const bytes = await readKeptFile(pathOf(type, key), KEPT_BYTES)
      try { return bytes && JSON.parse(utf8.decode(GZIPPED.has(type) ? await gunzipAsync(bytes, { maxOutputLength: KEPT_BYTES }) : bytes)) as unknown } catch { return null }
    },
    async write(type, key, value) {
      if (value instanceof Uint8Array) return
      const json = Buffer.from(JSON.stringify(value))
      await keepFile(pathOf(type, key), GZIPPED.has(type) ? await gzipAsync(json) : json)
    },
  }
}

// A repository's last kept listing, however old, for when GitHub can't be
// reached: `at`, when it was kept, and `cache`, a read-only store serving it as
// fresh so upstream uses it rather than ask GitHub. Null where none is readable.
export async function lastListing(db: UpstreamCacheStore, repo: string, debug = false): Promise<{ at: number; cache: CacheStore } | null> {
  const key = repo.toLowerCase()
  let kept: { at?: unknown } | null
  try {
    const value = await db.getUpstreamCacheEntry(`${LISTINGS}/${key}`)
    kept = value === null ? null : JSON.parse(value)
  } catch (error) {
    if (debug) console.warn('managed: kept listing read failed:', error)
    return null
  }
  const at = kept?.at
  if (typeof at !== 'number') return null
  return { at, cache: {
    read: (type, name) => Promise.resolve(type === LISTINGS && name === key ? { ...kept, at: Date.now() } : null),
    write: () => Promise.resolve(),
  } }
}
