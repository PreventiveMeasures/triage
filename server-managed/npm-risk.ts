// What calls for a look at an npm version, as risk tells it (risk/), for the
// managed viewer: risk is asked on the server alone, its records kept where
// each belongs by its type (risk/npm/registry.js, assess.js):
//
// - `risk/npm/assessments`, what of an assessment holds whatever the time,
//   and `risk/npm/summaries`, the same without its files' stamps: a public
//   package's in the public npm cache, as its pretty-printed files are
//   (storage-payload.ts PUBLIC_CACHE), by a hash of its key; a private one's
//   in this instance's memory alone.
// - `risk/npm/versions`, what a version's document says, which npm never
//   changes once published: a public package's in the database's upstream
//   cache table, shared by every instance; a private one's in memory.
// - `risk/npm/downloads`, a package's downloads a day, which risk tells as
//   kept for a week: a public package's in the database too, so that another
//   instance, or this one restarted, asks npm's downloads API, which answers
//   some 40 lookups a minute, none of them again that week, each removed a
//   day past it (npm-kept.ts pruneKept); a private one's in memory.
// - `risk/npm/packages`, `risk/npm/old-versions`, `risk/npm/public` and
//   `risk/npm/advisories`, which risk asks again after an hour: a public
//   package's in memory and in the database too, read from memory first, so
//   that a cold instance, as a serverless one starts, reads no whole document
//   of npm's again that one before it read within the hour; by a hash of
//   their type and key, as a dependency's spec runs to any length, each
//   removed a day on, and one past 256 KiB as JSON (a package's deprecated
//   versions, its messages and all, run long) in memory alone. A private
//   one's in memory.
// - `npm/tarballs`: none asked, as tarballs are read as the viewer's loads
//   read them, kept where they keep them (npm-loads.ts loadNpmTarball), and
//   an assessment kept needs none.
// - Upstream's own, as risk asks a version's repository's advisories (its
//   listing, `github/advisories`, and `npm/public`): `upstream`, the caller's
//   store of them (known-listings.ts), else none.
//
// What memory keeps is held to 2,000 records and 64 MiB as JSON, the first
// kept going first.
//
// A cache failure is a miss, never a failed assessment. Packages' documents
// are read as every other npm document here is, within their bounds and
// shared budget (npm-packages.ts readNpmPackument), and tarballs as the
// viewer's loads read them, bounded as they arrive and among the loads made
// at once. Assessments made at once are bounded as those loads are, each
// unpacking up to two tarballs: one past them is refused as busy.
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import type { Client } from '@preventive/upstream/github.js'
import type { CacheStore } from '@preventive/upstream/npm.js'
import { DEFAULT_MINIMUM_RELEASE_AGE, type Finding, type NpmAssessment, assessNpm, npmMalware, npmPackument, npmReadyDownload, npmReadyDownloads } from '../risk/index.js'
import { readBytes } from './blob-store.ts'
import { CacheMissError, type CacheStorage } from './cache-storage.ts'
import { npmVersionStore, pruneKept } from './npm-kept.ts'
import { loadNpmTarball } from './npm-loads.ts'
import { NpmPackageError, type NpmVersionDocument, npmTokenReads, readNpmPackument, readNpmTaggedPackument, readNpmVersion } from './npm-packages.ts'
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
// What of a public package is kept in the database by its key, and for how
// long its downloads are: risk's week, and a day more.
const IN_DATABASE = new Set(['risk/npm/versions', 'risk/npm/downloads'])
const IN_NPM_CACHE = new Set(['risk/npm/assessments', 'risk/npm/summaries'])
const DOWNLOADS_KEPT_MS = 8 * 24 * 60 * 60_000
// What of a public package risk asks again after an hour, kept in memory and
// in the database (HOURLY_PREFIX), each a day, none past HOURLY_LENGTH as
// JSON there.
const HOURLY = new Set(['risk/npm/packages', 'risk/npm/old-versions', 'risk/npm/public', 'risk/npm/advisories'])
const HOURLY_PREFIX = 'risk/hourly/'
const HOURLY_KEPT_MS = 24 * 60 * 60_000
const HOURLY_LENGTH = 256 * 1024
const databaseKey = (type: string, key: string) => HOURLY.has(type) ? `${HOURLY_PREFIX}${digest(type, key)}` : `${type}/${key}`

export interface NpmRiskStores {
  db: UpstreamCacheStore
  npmCache?: CacheStorage | undefined
  upstream?: CacheStore | undefined
  debug?: boolean | undefined
}

// A cache that reads and writes many of a type at once too, as risk's
// readying of downloads asks (npmReadyDownloads), and reads records of any
// types at once, as risk reads a package's record and its versions'
// (registry.js npmPackageFacts): one read and one write of the database each,
// not one a key, as a request's queries take turns on its connection
// (db-neon.ts).
export interface NpmRiskCache extends CacheStore {
  readEach(entries: [type: string, key: string][]): Promise<unknown[]>
  readMany(type: string, keys: string[]): Promise<Map<string, unknown>>
  writeMany(type: string, entries: [key: string, value: unknown][]): Promise<void>
}

// Risk's cache for one package: `isPublic` whether anyone can read it, so
// that what is kept of it can be shared.
export function npmRiskCache({ db, npmCache, upstream, debug }: NpmRiskStores, isPublic: boolean): NpmRiskCache {
  const warn = (what: string, error: unknown) => { if (debug) console.warn(`managed: risk cache ${what} failed:`, error) }
  // The rows under `prefix` kept `keptMs` before `at` removed, as rows under
  // it are written (pruneKept).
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

// A version's tarball as the viewer's loads read it (npm-loads.ts), its bytes
// held to the integrity its reader's document names: given up on, and the
// load released, once `signal` aborts, the load going on for its other
// readers, so that a reader gone holds no assessment's place.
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

// The version `doc` names assessed against `old`'s, where given, each as the
// reader's readNpmVersion read it, or against the one risk picks of its
// versions (`'pick'`, assessNpm `oldVersion: true`), its document read as the
// open version's is where its tarball is wanted: trusted however new and however few
// download it where a team lists its scope (`teamScoped`), its own packages;
// else held to risk's minimum release age and flagged as unpopular. A new
// dependency on a package of a scope a team lists (`ownScope`, asked once a
// scope) is told no tier nor age, as an own package. Its
// documents are read with npm's token where the reader may have it
// (`privileged`, as readNpmVersion), its dependencies' without; what is kept
// of it is shared only where neither version is private, and OSV is asked of
// its advisories only where it isn't, a private package's name never sent to
// OSV, as it never is to Socket (http.ts); with `github`, its repository's
// too where it isn't private (assessNpm `github`). A `spare` one, no
// reader waiting on it, is made only within MAX_SPARE_ASSESSMENTS, and tells
// its dependencies without asking npm of their packages (assessNpm
// `dependencies`), nor its advisories, which a scan asks of a lockfile's
// packages at once (repository-risk.ts), nor its files' stamps.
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
  return bounded(spare, () => assessNpm(doc.name, doc.version, { oldVersion: old === 'pick' ? true : old?.version ?? null, fromEmpty,
    minimumReleaseAge: teamScoped ? 0 : DEFAULT_MINIMUM_RELEASE_AGE,
    popularity: !teamScoped, cache: npmRiskCache(stores, !doc.private && !given?.private), signal, dependencies: !spare, advisories: !spare, files: !spare, osv: !doc.private,
    github: doc.private ? null : github, owned,
    packument: async (name, { authorized, etag }) => {
      const read = await readNpmTaggedPackument(name, privileged && authorized, signal, { etag })
      return read === 'unchanged' ? npmPackument(undefined, etag ?? null) : read && npmPackument(read.json, read.etag)
    },
    tarball: async (_name, version) => tarballOf(await documentOf(version), signal) }))
}

// The malware finding npmRisk would tell of the version `doc` names, alone
// (risk npmMalware): its package taken down by npm, and npm's advisories of
// malware naming it, OSV's too where it isn't private, read and kept as
// npmRisk reads and keeps them, but its repository's, which a caller wanting
// them asks itself (as http.ts npmAdvisories does); none of its tarball nor
// its dependencies read, so none of the assessments' places taken. Its
// package's whole document as `packument` reads it, where given, as for its
// reader (`privileged`) it would be read: a caller reading it too reads it
// once. Null where none tells of any; an NpmRiskError where npm has no such
// version, nor malware explaining one removed, or can't be asked.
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

// A version npm has no document of, as risk tells one npm removed, as it
// removes every one it finds malware in (assessNpm): its package taken down
// by npm, as a scan's (`spare`), and its advisories of malware, npm's and,
// where anyone can read its package, OSV's, which alone has some of those
// npm removed (nx's), a private package's name never sent to OSV. Its
// package's document read anonymously, else with npm's token alone where
// that reads more for this reader (`privileged`, npmTokenReads), and kept as
// a private package's is; no
// tarball read, nothing of the version being left. Spare, within
// MAX_SPARE_ASSESSMENTS as a scan's others are. An NpmRiskError where
// nothing tells of it.
export function npmRiskRemoved(name: string, version: string,
  { teamScoped, privileged, signal, ...stores }: NpmRiskStores & { teamScoped: boolean; privileged: boolean; signal: AbortSignal }): Promise<NpmAssessment> {
  return bounded(true, async () => {
    const open = await readNpmPackument(name, false, signal)
    return assessNpm(name, version, { minimumReleaseAge: teamScoped ? 0 : DEFAULT_MINIMUM_RELEASE_AGE, popularity: false, downloads: false, dependencies: false,
      osv: open !== null, cache: npmRiskCache(stores, false), signal,
      packument: (read, { authorized }) => read === name
        ? open || !npmTokenReads(name, privileged && authorized) ? Promise.resolve(open) : readNpmPackument(name, true, signal, { anonymous: false })
        : readNpmPackument(read, privileged && authorized, signal),
      tarball: () => Promise.reject(new NpmPackageError(502, 'upstream-invalid')) })
  })
}

// What a scan readies before assessing its packages (repository-risk.ts):
// their downloads, as risk asks them, kept where a public package's are
// (npmRiskCache), so that their assessments wait on npm's downloads API for
// none. At once, those kept and unscoped ones, in bulk, all public, as only a
// scoped package can be private; each other one on its own
// (npmReadyScanDownload), kept only where npm counts some, which it does of
// public packages alone: a private one's none, as of one it has no such
// package of, isn't kept where public ones are, for its assessment to ask
// its own where private ones are.
export const npmReadyScanDownloads = (names: string[], ready: (name: string) => void, stores: NpmRiskStores, signal: AbortSignal) =>
  npmReadyDownloads(names, ready, { cache: npmRiskCache(stores, true), signal })
export function npmReadyScanDownload(name: string, stores: NpmRiskStores, signal: AbortSignal) {
  const cache = npmRiskCache(stores, true)
  const counted = (value: unknown) => !(value && typeof value === 'object' && 'none' in value)
  return npmReadyDownload(name, { cache: { read: cache.read, write: (type, key, value) => counted(value) ? cache.write(type, key, value) : Promise.resolve() }, signal })
}
