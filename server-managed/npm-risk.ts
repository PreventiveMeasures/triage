// What calls for a look at an npm version, as risk tells it, asked on the server alone. A public package's
// records are shared (assessments and summaries in the public npm cache, others in the database or memory
// by type); a private one's stay in this instance's memory. A cache failure is a miss, never a failure.
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import type { Client } from '@preventive/upstream/github.js'
import type { CacheStore } from '@preventive/upstream/npm.js'
import { DEFAULT_MINIMUM_RELEASE_AGE, type Finding, type NpmAssessment, NpmRiskError, assessNpm, npmMalware, npmPackument, npmReadyDownload, npmReadyDownloads } from '../risk/index.js'
import { readBytes } from './blob-store.ts'
import { CacheMissError, type CacheStorage } from './cache-storage.ts'
import { npmVersionStore, pruneKept } from './npm-kept.ts'
import { loadNpmTarball } from './npm-loads.ts'
import { NPM_REGISTRY, NpmPackageError, type NpmVersionDocument, askUpstream, npmTokenReads, readNpmPackument, readNpmTaggedPackument, readNpmVersion } from './npm-packages.ts'
import { npmPackageScope } from '../common/managed/npm-packages.js'
import type { UpstreamCacheStore } from './upstream-cache.ts'

const MEMORY_ENTRIES = 2000
// As npm-loads.ts MAX_ACTIVE_LOADS.
const MAX_ACTIVE_ASSESSMENTS = 4
// Of them, those no reader waits on (`spare`), such as a scan's: the rest are
// left for readers.
export const MAX_SPARE_ASSESSMENTS = 2
let assessing = 0
// What memory holds at most, by its records' length as JSON: the first kept
// go first past it, and a record past an eighth of it isn't kept at all.
const MEMORY_LENGTH = 64 * 1024 * 1024
let memoryLength = 0
const memory = new Map<string, { value: unknown; length: number }>()
function forget(key: string) {
  const kept = memory.get(key)
  if (!kept) return
  memory.delete(key)
  memoryLength -= kept.length
}
function remember(key: string, value: unknown) {
  forget(key)
  const length = JSON.stringify(value)?.length ?? 0
  if (length > MEMORY_LENGTH / 8) return
  memory.set(key, { value, length })
  memoryLength += length
  while (memory.size > MEMORY_ENTRIES || memoryLength > MEMORY_LENGTH) forget(memory.keys().next().value!)
}

const digest = (type: string, key: string) => createHash('sha256').update(`${type}\0${key}`).digest('hex')
const hashed = (type: string, key: string) => `risk/${digest(type, key)}`
// What of a public package is kept in the database by its key (npm's downloads API answers some 40
// lookups a minute), and for how long its downloads are: risk's week, and a day more.
const IN_DATABASE = new Set(['risk/npm/versions', 'risk/npm/downloads'])
const IN_NPM_CACHE = new Set(['risk/npm/assessments', 'risk/npm/summaries'])
const DOWNLOADS_KEPT_MS = 8 * 24 * 60 * 60_000
// What of a public package risk asks again after an hour, kept in memory and
// in the database (HOURLY_PREFIX), each a month since it was last asked, as npm
// then tells whether it changed; none past HOURLY_LENGTH as JSON there.
const HOURLY = new Set(['risk/npm/packages', 'risk/npm/old-versions', 'risk/npm/public', 'risk/npm/advisories'])
const HOURLY_PREFIX = 'risk/hourly/'
const HOURLY_KEPT_MS = 30 * 24 * 60 * 60_000
const HOURLY_LENGTH = 256 * 1024
const databaseKey = (type: string, key: string) => HOURLY.has(type) ? `${HOURLY_PREFIX}${digest(type, key)}` : `${type}/${key}`

export interface NpmRiskStores {
  db: UpstreamCacheStore
  npmCache?: CacheStorage | undefined
  upstream?: CacheStore | undefined
  debug?: boolean | undefined
}

// A cache that also reads and writes many records at once, as risk readies downloads and reads a
// package's record with its versions': one database read and write each, not one a key, as a
// request's queries take turns on its connection (db-neon.ts).
export interface NpmRiskCache extends CacheStore {
  readEach(entries: [type: string, key: string][]): Promise<unknown[]>
  readMany(type: string, keys: string[]): Promise<Map<string, unknown>>
  writeMany(type: string, entries: [key: string, value: unknown][]): Promise<void>
}

// Risk's cache for one package: `isPublic` whether anyone can read it, so
// that what is kept of it can be shared.
export function npmRiskCache({ db, npmCache, upstream, debug }: NpmRiskStores, isPublic: boolean): NpmRiskCache {
  const warn = (what: string, error: unknown) => { if (debug) console.warn(`managed: risk cache ${what} failed:`, error) }
  const prune = (prefix: string, keptMs: number, at: number) => pruneKept(db, prefix, keptMs, at, error => { warn('prune', error) })
  const memoryKey = (type: string, key: string) => `${isPublic ? '' : 'private\0'}${type}\0${key}`
  // Whether a record of `type` is read of the database: unless it is one
  // kept in memory too (HOURLY) and there.
  const ofDatabase = (type: string, key: string) => isPublic && (IN_DATABASE.has(type) || HOURLY.has(type) && !memory.has(memoryKey(type, key)))
  // A record as the database keeps it, read: an hourly one kept in memory
  // too, for the next to ask.
  const readOf = (type: string, key: string, row: string | null | undefined) => {
    const value: unknown = row == null ? null : JSON.parse(row)
    if (value !== null && HOURLY.has(type)) remember(memoryKey(type, key), value)
    return value
  }
  const cache: NpmRiskCache = {
    async readEach(entries) {
      const asked = new Set(entries.flatMap(([type, key], i) => ofDatabase(type, key) ? [i] : []))
      let rows = new Map<string, string>()
      if (asked.size > 0) {
        try { rows = await db.getUpstreamCacheEntries([...asked].map(i => databaseKey(...entries[i]!))) } catch (error) { warn('read', error) }
      }
      return Promise.all(entries.map(([type, key], i) => {
        if (!asked.has(i)) return cache.read(type, key)
        try { return readOf(type, key, rows.get(databaseKey(type, key))) } catch (error) { warn('read', error); return null }
      }))
    },
    async readMany(type, keys) {
      const values = await cache.readEach(keys.map(key => [type, key]))
      return new Map(keys.map((key, i) => [key, values[i]]))
    },
    async writeMany(type, entries) {
      if (!isPublic || !IN_DATABASE.has(type)) { for (const [key, value] of entries) await cache.write(type, key, value); return }
      const at = Date.now()
      try { await db.setUpstreamCacheEntries(entries.map(([key, value]) => [`${type}/${key}`, JSON.stringify(value)]), at) } catch (error) { warn('write', error); return }
      if (type === 'risk/npm/downloads') await prune(`${type}/`, DOWNLOADS_KEPT_MS, at)
    },
    async read(type, key) {
      if (!type.startsWith('risk/')) return type === 'npm/tarballs' ? null : await upstream?.read(type, key) ?? null
      try {
        if (isPublic && IN_NPM_CACHE.has(type) && npmCache) return JSON.parse((await readBytes(await npmCache.open(hashed(type, key)))).toString('utf8'))
        if (ofDatabase(type, key)) return readOf(type, key, await db.getUpstreamCacheEntry(databaseKey(type, key)))
      } catch (error) { if (!(error instanceof CacheMissError)) warn('read', error); return null }
      return memory.get(memoryKey(type, key))?.value ?? null
    },
    async write(type, key, value) {
      if (!type.startsWith('risk/')) { if (type !== 'npm/tarballs') await upstream?.write(type, key, value); return }
      if (isPublic && HOURLY.has(type)) remember(memoryKey(type, key), value)
      try {
        if (isPublic && IN_NPM_CACHE.has(type) && npmCache) { await npmCache.put(hashed(type, key), Buffer.from(JSON.stringify(value))); return }
        if (isPublic && IN_DATABASE.has(type)) {
          const at = Date.now()
          await db.setUpstreamCacheEntry(databaseKey(type, key), JSON.stringify(value), at)
          if (type === 'risk/npm/downloads') await prune(`${type}/`, DOWNLOADS_KEPT_MS, at)
          return
        }
        if (isPublic && HOURLY.has(type)) {
          const json = JSON.stringify(value)
          if (json.length > HOURLY_LENGTH) return
          const at = Date.now()
          await db.setUpstreamCacheEntry(databaseKey(type, key), json, at)
          await prune(HOURLY_PREFIX, HOURLY_KEPT_MS, at)
          return
        }
      } catch (error) { warn('write', error); return }
      remember(memoryKey(type, key), value)
    },
  }
  return cache
}

// A version's tarball as the viewer's loads read it, held to the integrity its reader's document
// names; given up on and released once `signal` aborts (the load going on for its other readers),
// so that a reader gone holds no assessment's place.
async function tarballOf(doc: NpmVersionDocument | undefined, signal: AbortSignal): Promise<Uint8Array> {
  if (!doc) throw new NpmPackageError(502, 'upstream-invalid')
  signal.throwIfAborted()
  const load = loadNpmTarball(doc)
  let onAbort = () => {}
  const aborted = new Promise<never>((_, reject) => { onAbort = () => reject(signal.reason); signal.addEventListener('abort', onAbort, { once: true }) })
  try { return await Promise.race([load.result, aborted]) } finally {
    signal.removeEventListener('abort', onAbort)
    load.release()
  }
}

// What a team's own package (`teamScoped`) is trusted in: however new or unpopular.
const trusting = (teamScoped: boolean) => ({ minimumReleaseAge: teamScoped ? 0 : DEFAULT_MINIMUM_RELEASE_AGE, popularity: !teamScoped })
// What a `spare` assessment asks nothing of npm of, and tells none of.
const SPARE = { dependencies: false, advisories: false, files: false }

// The version `doc` names assessed against `old`, or the one risk picks (`'pick'`). A team's own scope
// (`teamScoped`, `ownScope`) is trusted however new or unpopular. What is kept is shared only where neither
// version is private, whose name is never sent to OSV. A `spare` one asks npm of no dependencies, advisories nor stamps.
export function npmRisk(doc: NpmVersionDocument, old: NpmVersionDocument | 'pick' | null,
  { teamScoped, ownScope = () => Promise.resolve(false), fromEmpty = false, privileged, signal, spare = false, github = null, ...stores }: NpmRiskStores & { teamScoped: boolean;
    ownScope?: (scope: string) => Promise<boolean>; fromEmpty?: boolean; privileged: boolean; signal: AbortSignal; spare?: boolean; github?: Client | null }): Promise<NpmAssessment> {
  const scopes = new Map<string, Promise<boolean>>()
  const owned = (name: string) => {
    const scope = npmPackageScope(name)
    if (scope === null) return false
    if (!scopes.has(scope)) scopes.set(scope, ownScope(scope))
    return scopes.get(scope)!
  }
  const given = old === 'pick' ? null : old
  // The one picked, read as the viewer reads a version, kept a day where public.
  const documentOf = async (version: string) => [doc, given].find(read => read?.version === version)
    ?? await readNpmVersion(doc.name, version, privileged, signal, npmVersionStore(stores.db, stores.debug)) ?? undefined
  return bounded(spare, () => assessNpm(doc.name, doc.version, { oldVersion: old === 'pick' ? true : old?.version ?? null, fromEmpty, ...trusting(teamScoped), ...spare && SPARE,
    cache: npmRiskCache(stores, !doc.private && !given?.private), signal, osv: !doc.private,
    github: doc.private ? null : github, owned,
    packument: async (name, { authorized, etag }) => {
      const read = await readNpmTaggedPackument(name, privileged && authorized, signal, { etag })
      return read === 'unchanged' ? npmPackument(undefined, etag ?? null) : read && npmPackument(read.json, read.etag)
    },
    tarball: async (_name, version) => tarballOf(await documentOf(version), signal) }))
}

// Whether npm answers anyone that a package's whole document is still the one tagged `etag`, one
// changed (or gone) left unread, so none counts to the documents read at once.
async function unchanged(name: string, etag: string, signal: AbortSignal): Promise<boolean> {
  let status = 0
  await askUpstream(`${NPM_REGISTRY}/${name}`, { headers: { accept: 'application/json', 'if-none-match': etag }, limit: 0, signal, absent: [200, 304, 401, 403, 404],
    answered: res => { status = res.status } })
  return status === 304
}

// A public version as npmRisk assesses a `spare` one against the one risk picks, told of what is kept
// alone, npm asked only whether the package's document is still the one kept: null where more would be
// read, as of one changed or removed, or where its `integrity`, if given, isn't npm's. It holds no
// document nor tarball, so takes no assessment's place. Throws where npm doesn't answer.
export async function npmRiskAsKept(name: string, version: string,
  { teamScoped, integrity, signal, ...stores }: NpmRiskStores & { teamScoped: boolean; integrity?: string | undefined; signal: AbortSignal }): Promise<NpmAssessment | null> {
  const cache = npmRiskCache(stores, true)
  const anew = () => Promise.reject(new NpmRiskError('not-kept'))
  try {
    if (integrity !== undefined) {
      const kept = await cache.read('risk/npm/versions', `${name}@${version}`) as { dist?: { integrity?: unknown } } | null
      if (!integrity.split(/\s+/u).some(each => each === kept?.dist?.integrity)) return null
    }
    const told = await assessNpm(name, version, { oldVersion: true, ...trusting(teamScoped), ...SPARE, keptOnly: true, cache, signal, tarball: anew,
      packument: async (_, { etag }) => etag !== undefined && await unchanged(name, etag, signal) ? npmPackument(undefined, etag) : anew() })
    return told.removed ? null : told
  } catch (error) {
    if (error instanceof NpmRiskError && !signal.aborted) return null
    throw error
  }
}

// The GitHub repository each of `versions` names, by `name@version`, null where it names none, of
// those risk keeps what npm says of, as it does for good once it has assessed one.
export async function npmKeptRepositories(versions: string[], stores: NpmRiskStores): Promise<Map<string, string | null>> {
  const kept = await npmRiskCache(stores, true).readMany('risk/npm/versions', versions)
  return new Map([...kept].flatMap(([key, fact]) => {
    const repo = fact && typeof fact === 'object' && 'repo' in fact ? fact.repo : undefined
    return typeof repo === 'string' || repo === null ? [[key, repo] as const] : []
  }))
}

// The malware finding npmRisk would tell of `doc`'s version alone (risk npmMalware), reading neither
// tarball nor dependencies, so taking no assessment's place. `packument`, where given, reads its
// package's document, so a caller reading it too reads it once. Null where none tells of any.
export function npmRiskMalware(doc: NpmVersionDocument, { privileged, signal, packument, ...stores }: NpmRiskStores & { privileged: boolean; signal: AbortSignal;
  packument?: () => Promise<Record<string, unknown> | null> }): Promise<Finding | null> {
  return npmMalware(doc.name, doc.version, { cache: npmRiskCache(stores, !doc.private), signal, osv: !doc.private,
    packument: (name, { authorized }) => packument && name === doc.name && authorized ? packument() : readNpmPackument(name, privileged && authorized, signal) })
}

// An assessment made within MAX_ACTIVE_ASSESSMENTS, a `spare` one within
// MAX_SPARE_ASSESSMENTS, all across the server; one past them refused as
// busy (`npm-busy`).
async function bounded(spare: boolean, assess: () => Promise<NpmAssessment>): Promise<NpmAssessment> {
  if (assessing >= (spare ? MAX_SPARE_ASSESSMENTS : MAX_ACTIVE_ASSESSMENTS)) throw new NpmPackageError(429, 'npm-busy')
  assessing++
  try { return await assess() } finally { assessing-- }
}

// A version npm has no document of, as it removes every one it finds malware in: its package taken
// down and its malware advisories, npm's and, for a public package, OSV's (which alone has some npm
// removed). Its document read anonymously, else with npm's token where that reads more; spare.
export function npmRiskRemoved(name: string, version: string,
  { teamScoped, privileged, signal, ...stores }: NpmRiskStores & { teamScoped: boolean; privileged: boolean; signal: AbortSignal }): Promise<NpmAssessment> {
  return bounded(true, async () => {
    const open = await readNpmPackument(name, false, signal)
    return assessNpm(name, version, { ...trusting(teamScoped), popularity: false, downloads: false, dependencies: false,
      osv: open !== null, cache: npmRiskCache(stores, false), signal,
      packument: (read, { authorized }) => read === name
        ? open || !npmTokenReads(name, privileged && authorized) ? Promise.resolve(open) : readNpmPackument(name, true, signal, { anonymous: false })
        : readNpmPackument(read, privileged && authorized, signal),
      tarball: () => Promise.reject(new NpmPackageError(502, 'upstream-invalid')) })
  })
}

// What a scan readies before assessing its packages: their downloads, kept where a public package's are.
// Unscoped ones (all public) in bulk; each scoped one alone, kept only where npm counts some, as it does
// of public packages alone, so a private one's assessment asks its own.
export const npmReadyScanDownloads = (names: string[], ready: (name: string) => void, stores: NpmRiskStores, signal: AbortSignal) =>
  npmReadyDownloads(names, ready, { cache: npmRiskCache(stores, true), signal })
export function npmReadyScanDownload(name: string, stores: NpmRiskStores, signal: AbortSignal) {
  const cache = npmRiskCache(stores, true)
  const counted = (value: unknown) => !(value && typeof value === 'object' && 'none' in value)
  return npmReadyDownload(name, { cache: { read: cache.read, write: (type, key, value) => counted(value) ? cache.write(type, key, value) : Promise.resolve() }, signal })
}
