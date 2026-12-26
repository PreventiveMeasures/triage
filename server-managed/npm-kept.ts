// What the npm viewer, the code viewer and risk scans keep in the database (managed_upstream_cache)
// so none asks again on every read, after a restart or on another instance. Each store prunes its own
// expired rows as it writes (pruneKept). An optimization: a failure reads as a miss, and writes nothing.
import { createHash } from 'node:crypto'
import { isObject } from '../common/managed/finding-values.js'
import { databaseOf } from './batched-cache.ts'
import { type NpmPublishTimeStore, type NpmVersionStore, VERSION_KEPT_MS } from './npm-packages.ts'
import type { KeptPatch } from './npm-patch.ts'
import { perOwner } from './queue.ts'
import type { UpstreamCacheStore } from './upstream-cache.ts'

// A value kept by key, as JSON, `at` when it was.
export interface KeptStore<T> {
  read(key: string): Promise<{ at: number; value: T } | null>
  // Those of `keys` kept, by key, in one read of the database.
  readMany(keys: string[]): Promise<Map<string, { at: number; value: T }>>
  // Those of `first` kept; where none is, those of `then`, in one read of the
  // database (`first` whether they are `first`'s).
  readFirst(first: string[], then: string[]): Promise<{ first: boolean; found: Map<string, { at: number; value: T }> }>
  write(key: string, value: T, at: number): Promise<void>
  // As many as WRITE_ROWS a write of the database.
  writeMany(entries: [key: string, value: T][], at: number): Promise<void>
  // Removes what is kept by `key`.
  remove(key: string): Promise<void>
}

// When each database last had the rows under each prefix removed.
const PRUNE_EVERY_MS = 60 * 60_000
const pruned = perOwner(() => new Map<string, number>())
// Who sees each database's prunes through (its app, which waits for them before closing it, and on
// serverless keeps its invocation alive till they settle), as a write doesn't wait for one.
const pruneOwners = new WeakMap<UpstreamCacheStore, (prune: Promise<unknown>) => void>()
export function ownKeptPrunes(db: UpstreamCacheStore, own: (prune: Promise<unknown>) => void) {
  pruneOwners.set(databaseOf(db), own)
}

// Removes the rows under `prefix` kept `keptMs` before `at`, at most once an hour a database, each
// run handed to the database's owner. A failure is `warn`ed of, and removes nothing.
export function pruneKept(db: UpstreamCacheStore, prefix: string, keptMs: number, at: number, warn: (error: unknown) => void): Promise<void> {
  const database = databaseOf(db), times = pruned(database)
  if (at - (times.get(prefix) ?? -Infinity) < PRUNE_EVERY_MS) return Promise.resolve()
  times.set(prefix, at)
  const prune = (async () => { try { await db.deleteUpstreamCacheEntries(prefix, at - keptMs) } catch (error) { warn(error) } })()
  pruneOwners.get(database)?.(prune)
  return prune
}

const WRITE_ROWS = 100

// Values of `type`, each read for `keptMs` after it was kept.
function keptStore<T>(db: UpstreamCacheStore, type: string, keptMs: number, debug: boolean): KeptStore<T> {
  const warn = (what: string, error: unknown) => { if (debug) console.warn(`managed: kept ${type} ${what} failed:`, error) }
  // Kept for good (Infinity): none removed.
  const prune = (at: number) => keptMs === Infinity ? Promise.resolve() : pruneKept(db, `${type}/`, keptMs, at, error => { warn('prune', error) })
  // Keys of any length or character, as the database's: hashed.
  const keyOf = (key: string) => `${type}/${createHash('sha256').update(key).digest('hex')}`
  const valueOf = (row: string | null | undefined) => {
    const kept: unknown = JSON.parse(row ?? 'null')
    return isObject(kept) && typeof kept['at'] === 'number' && 'value' in kept ? { at: kept['at'], value: kept['value'] as T } : null
  }
  // Those of `keys` kept among `rows`, by key.
  const found = (keys: string[], rows: Map<string, string>) =>
    new Map(keys.flatMap(key => { const kept = valueOf(rows.get(keyOf(key))); return kept ? [[key, kept] as const] : [] }))
  return {
    async read(key) {
      try { return valueOf(await db.getUpstreamCacheEntry(keyOf(key))) } catch (error) { warn('read', error); return null }
    },
    async readMany(keys) {
      try {
        return found(keys, await db.getUpstreamCacheEntries(keys.map(keyOf)))
      } catch (error) { warn('read', error); return new Map() }
    },
    async readFirst(first, then) {
      try {
        const { first: answered, entries } = await db.getFirstUpstreamCacheEntries(first.map(keyOf), then.map(keyOf))
        return { first: answered, found: found(answered ? first : then, entries) }
      } catch (error) { warn('read', error); return { first: false, found: new Map() } }
    },
    async write(key, value, at) {
      try { await db.setUpstreamCacheEntry(keyOf(key), JSON.stringify({ at, value }), at) } catch (error) { warn('write', error) }
      // Behind the write: the prune reads the whole table (no index serves its prefix), which no
      // writer need wait on. Its hour is marked before it runs, so writes meanwhile start none.
      void prune(at)
    },
    async writeMany(entries, at) {
      // In the keys' order, so of two writing the same rows at once one waits for the other, never each for the other.
      const rows = entries.map(([key, value]): [string, string] => [keyOf(key), JSON.stringify({ at, value })]).toSorted(([a], [b]) => a < b ? -1 : 1)
      for (let from = 0; from < rows.length; from += WRITE_ROWS) {
        try { await db.setUpstreamCacheEntries(rows.slice(from, from + WRITE_ROWS), at) } catch (error) { warn('write', error) }
      }
      if (rows.length > 0) void prune(at)
    },
    async remove(key) {
      try { await db.deleteUpstreamCacheEntry(keyOf(key)) } catch (error) { warn('remove', error) }
    },
  }
}

// What is kept by key, one read at a time, or as many as are asked in one read of the database, and
// written one at a time, or as many as are told at once.
export interface KeptBy<T> { read(key: string): Promise<T | null>; write(key: string, value: T): Promise<void> }
export interface KeptEach<T> { read(keys: string[]): Promise<Map<string, T>>; write(key: string, value: T): Promise<void> }
export interface KeptMany<T> { read(keys: string[]): Promise<Map<string, T>>; writeMany(entries: [key: string, value: T][]): Promise<void> }

// What `store` keeps by keys starting with `prefix`, each named without it. One of a shape
// `valid` refuses, as another version may have kept, reads as none.
export function keptUnder<T>(store: KeptStore<T>, prefix: string, valid: (value: T) => boolean) {
  const keyOf = (key: string) => `${prefix}${key}`
  const told = (keys: string[], kept: Map<string, { value: T }>) => new Map(keys.flatMap(key => {
    const hit = kept.get(keyOf(key))
    return hit && valid(hit.value) ? [[key, hit.value] as const] : []
  }))
  return {
    read: async (key: string) => {
      const hit = await store.read(keyOf(key))
      return hit && valid(hit.value) ? hit.value : null
    },
    readMany: async (keys: string[]) => told(keys, await store.readMany(keys.map(keyOf))),
    readFirst: async (first: string[], then: string[]) => {
      const kept = await store.readFirst(first.map(keyOf), then.map(keyOf))
      return { first: kept.first, found: told(kept.first ? first : then, kept.found) }
    },
    write: (key: string, value: T) => store.write(keyOf(key), value, Date.now()),
    writeMany: (entries: [key: string, value: T][]) => store.writeMany(entries.map(([key, value]) => [keyOf(key), value]), Date.now()),
  }
}
// The same, for a reader of many at a time.
export function keptEach<T>(store: KeptStore<T>, prefix: string, valid: (value: T) => boolean): KeptEach<T> & KeptMany<T> {
  const { readMany: read, write, writeMany } = keptUnder(store, prefix, valid)
  return { read, write, writeMany }
}

export function npmVersionStore(db: UpstreamCacheStore, debug = false): NpmVersionStore {
  const kept = keptStore<Record<string, unknown>>(db, 'npm/version-documents', VERSION_KEPT_MS, debug)
  return {
    async read(name, version) {
      const hit = await kept.read(`${name}@${version}`)
      return hit && isObject(hit.value) ? { at: hit.at, json: hit.value } : null
    },
    async readMany(versions) {
      const hits = await kept.readMany(versions.map(({ name, version }) => `${name}@${version}`))
      return new Map([...hits].flatMap(([key, hit]) => isObject(hit.value) ? [[key, { at: hit.at, json: hit.value }] as const] : []))
    },
    write: (name, version, json) => kept.write(`${name}@${version}`, json, Date.now()),
  }
}

// When public versions were published (npm-packages.ts npmPublishTime), which
// never changes once they are: kept a month, and kept again by the next view
// of the version past it.
const PUBLISH_TIME_KEPT_MS = 30 * 24 * 60 * 60_000
export function npmPublishTimeStore(db: UpstreamCacheStore, debug = false): NpmPublishTimeStore {
  const kept = keptStore<string>(db, 'npm/publish-times', PUBLISH_TIME_KEPT_MS, debug)
  return {
    async read(name, version) {
      const hit = await kept.read(`${name}@${version}`)
      return typeof hit?.value === 'string' ? hit.value : null
    },
    write: (name, version, at) => kept.write(`${name}@${version}`, at, Date.now()),
  }
}

// Risk lines, each kept `keptMs`, for good where Infinity, a scan telling one
// past RISK_KEPT_MS as stale (repository-risk.ts).
export const riskLineStore = <T>(db: UpstreamCacheStore, keptMs: number, debug = false): KeptStore<T> => keptStore<T>(db, 'repository-risk/lines', keptMs, debug)
// What a scan read: of GitHub, lockfile listings and the lockfiles a stasis.config.json names at a commit, and a lockfile's packages by its blob;
// of npm, a lockfile's advisories by its blob; the repositories a scan in parts told whole; Actions'
// files by commit, and others' actions they name, resolved (public repositories alone).
export const scanReadStore = <T>(db: UpstreamCacheStore, type: 'listings' | 'lockfiles' | 'lockfile-keys' | 'config-lockfiles' | 'advisories' | 'progress' | 'action-files' | 'actions', keptMs: number, debug = false): KeptStore<T> =>
  keptStore<T>(db, `repository-risk/${type}`, keptMs, debug)
// What the code viewer read of a repository (http.ts keptAnswer), by its id
// and what was asked, each kept REPOSITORY_READ_KEPT_MS.
export const REPOSITORY_READ_KEPT_MS = 24 * 60 * 60_000
export const repositoryReadStore = (db: UpstreamCacheStore, debug = false): KeptStore<object> =>
  keptStore<object>(db, 'repository/reads', REPOSITORY_READ_KEPT_MS, debug)
// What each Activity view opens with (http.ts keptAnswer `view`): a few rows a repository, each written
// over as it is read again. Kept as its history's pages are, for a view opened after days away to show at once.
export const REPOSITORY_VIEW_KEPT_MS = 30 * 24 * 60 * 60_000
export const repositoryViewStore = (db: UpstreamCacheStore, debug = false): KeptStore<object> =>
  keptStore<object>(db, 'repository/views', REPOSITORY_VIEW_KEPT_MS, debug)
// GitHub's answers to GETs that came with an ETag (github-requests.ts
// taggedRead), by their request's key, for any instance to ask again
// If-None-Match, kept as long as what was read of a repository is.
export const githubTagStore = <T>(db: UpstreamCacheStore, debug = false): KeptStore<T> => keptStore<T>(db, 'github/tags', REPOSITORY_READ_KEPT_MS, debug)
// Pages of a repository's history (repository-history.ts historyFrom), by its
// id and the commit each starts at, which never change: kept a month after
// they were last read from GitHub.
const HISTORY_PAGE_KEPT_MS = 30 * 24 * 60 * 60_000
export const historyPageStore = <T>(db: UpstreamCacheStore, debug = false): KeptStore<T> => keptStore<T>(db, 'repository/history', HISTORY_PAGE_KEPT_MS, debug)
// What a team's Repositories tab last told each reader, for their next catalog to show at once.
export const toldRepositoryStore = <T>(db: UpstreamCacheStore, debug = false): KeptStore<T> => keptStore<T>(db, 'repository/told', HISTORY_PAGE_KEPT_MS, debug)
// What the Pulse's walks of a repository's year found (pulse-walk.ts
// keptWalk), as the history pages holding it, kept as those pages are.
export const pulseWalkStore = <T>(db: UpstreamCacheStore, debug = false): KeptStore<T> => keptStore<T>(db, 'repository/pulse-walk', HISTORY_PAGE_KEPT_MS, debug)
// The pull requests squashed into a repository's commits, by the commit
// (repository-squashes.ts squashedPulls): kept as its history's pages are.
export const historySquashStore = <T>(db: UpstreamCacheStore, debug = false): KeptStore<T> => keptStore<T>(db, 'repository/squashes', HISTORY_PAGE_KEPT_MS, debug)
// Whether a pull request brought a commit, by its repository and commit, as
// the Agents tab looks it up of those an agent marked (repository-agents.ts
// pulledCommits), kept as the history is.
export const commitPullStore = <T>(db: UpstreamCacheStore, debug = false): KeptStore<T> => keptStore<T>(db, 'repository/commit-pulls', HISTORY_PAGE_KEPT_MS, debug)
// A repository's pull requests, the most recently updated first, as the
// Pulse and the Agents tab read them (repository-pulls.ts readPulls), by its
// id: kept as its history's pages are, those updated since read on.
export const pullListStore = <T>(db: UpstreamCacheStore, debug = false): KeptStore<T> => keptStore<T>(db, 'repository/pulls', HISTORY_PAGE_KEPT_MS, debug)
// A branch's tip, by its repository and commit, and the commits the app agents' accounts authored
// from a head, by it: neither changes.
export const branchTipStore = <T>(db: UpstreamCacheStore, debug = false): KeptStore<T> => keptStore<T>(db, 'repository/branch-tips', HISTORY_PAGE_KEPT_MS, debug)
export const authoredCommitStore = <T>(db: UpstreamCacheStore, debug = false): KeptStore<T> => keptStore<T>(db, 'repository/agents-authored', HISTORY_PAGE_KEPT_MS, debug)
// A repository's issues, the most recently updated first, as the Pulse and
// the Agents tab read them (repository-pulls.ts readIssues): kept as its
// pull requests are.
export const issueListStore = <T>(db: UpstreamCacheStore, debug = false): KeptStore<T> => keptStore<T>(db, 'repository/issues-list', HISTORY_PAGE_KEPT_MS, debug)
// The files each of a repository's commits changes (repository-changes.ts
// repositoryChanges), by the commit, which never change: kept as its
// history's pages are.
export const historyChangeStore = <T>(db: UpstreamCacheStore, debug = false): KeptStore<T> => keptStore<T>(db, 'repository/changes', HISTORY_PAGE_KEPT_MS, debug)
// The files a repository's commit holds (repository-changes.ts
// repositoryTree), by the commit, which never change: kept as its history's
// pages are.
export const historyTreeStore = <T>(db: UpstreamCacheStore, debug = false): KeptStore<T> => keptStore<T>(db, 'repository/trees', HISTORY_PAGE_KEPT_MS, debug)
// What the code viewer read of a repository's trees, which never changes once a commit or tree names
// it: a directory's tree at a commit (`trees`), a tree's file count and bytes (`tree-files`), and a
// directory's listing at a commit (`listings`).
export const codeTreeStore = <T>(db: UpstreamCacheStore, type: 'trees' | 'tree-files' | 'listings', debug = false): KeptStore<T> =>
  keptStore<T>(db, `repository/code-${type}`, HISTORY_PAGE_KEPT_MS, debug)
// The commit the code viewer keeps a repository's directories at in byte storage (its default
// branch's head as last read) and the name they are kept under, by the repository's id: kept until
// the head moves, or the repository is renamed or removed.
export const codeHeadStore = (db: UpstreamCacheStore, debug = false): KeptStore<{ commit: string; repo: string }> =>
  keptStore<{ commit: string; repo: string }>(db, 'repository/code-heads', Infinity, debug)
// The packages a repository's pull request's lockfiles add
// (pull-dependencies.ts), by the commits of its base and head, which never
// change: kept as its history's pages are.
export const pullDependencyStore = <T>(db: UpstreamCacheStore, debug = false): KeptStore<T> => keptStore<T>(db, 'repository/pull-dependencies', HISTORY_PAGE_KEPT_MS, debug)
// The lines a version changes against another, or none (npm-delta.ts), by
// both sides' integrities, each kept HISTORY_PAGE_KEPT_MS.
export const npmDeltaStore = <T>(db: UpstreamCacheStore, debug = false): KeptStore<T> => keptStore<T>(db, 'npm/deltas', HISTORY_PAGE_KEPT_MS, debug)
// The paths a version's files change against another's, as a review of them is held to, by both
// sides' integrities, shasums and patches' hashes: kept as deltas are.
export const reviewChangesStore = <T>(db: UpstreamCacheStore, debug = false): KeptStore<T> => keptStore<T>(db, 'npm/review-changes', HISTORY_PAGE_KEPT_MS, debug)
// The same, of public versions alone, by their names and versions, which npm never gives other
// files: read without their integrities, so without asking npm. Each read for VERSION_DELTA_KEPT_MS
// alone, pruned or not.
export const VERSION_DELTA_KEPT_MS = 30 * 24 * 60 * 60_000
export const npmVersionDeltaStore = <T>(db: UpstreamCacheStore, debug = false): KeptStore<T> => keptStore<T>(db, 'npm/version-deltas', VERSION_DELTA_KEPT_MS, debug)
// The same where either is private, kept apart: read only with the dependencies of a repository
// that locks the version, whose readers may be told its lines, as npm is read with the server's one
// token whoever asks. Each read for VERSION_DELTA_KEPT_MS alone.
export const privateVersionDeltaStore = <T>(db: UpstreamCacheStore, debug = false): KeptStore<T> => keptStore<T>(db, 'npm/private-version-deltas', VERSION_DELTA_KEPT_MS, debug)
// The versions a repository's lockfiles locked at the commit its dependencies are reviewed since,
// by the commit, which never change; never stored as reviews.
export const reviewBaselineStore = (db: UpstreamCacheStore, debug = false): KeptStore<{ versions: string[]; unread: string[] }> =>
  keptStore<{ versions: string[]; unread: string[] }>(db, 'repository/review-baselines', HISTORY_PAGE_KEPT_MS, debug)
// What a repository's dependency review read of GitHub: the lockfiles a commit lists (`listings`),
// and a lockfile's packages with what their reviews are held to (`lockfiles`), by its blob; kept
// apart from a scan's (scanReadStore), which reads them without that.
export const lockfileReadStore = <T>(db: UpstreamCacheStore, type: 'listings' | 'lockfiles', debug = false): KeptStore<T> =>
  keptStore<T>(db, `repository/review-${type}`, HISTORY_PAGE_KEPT_MS, debug)
// The pnpm patches a repository's dependency reviews read (npm-patch.ts), by
// the repository and each's hash, a sha256, which names its text wherever
// and whenever it is read: kept for good.
export const patchStore = (db: UpstreamCacheStore, debug = false): KeptStore<KeptPatch> => keptStore<KeptPatch>(db, 'repository/patches', Infinity, debug)
// A bundle's validations (bundle-validation.ts), by the bundle, where it is,
// what its reader could check and the rules they were made by: kept a month
// after they were made, as what they check never changes.
export const bundleValidationStore = <T>(db: UpstreamCacheStore, debug = false): KeptStore<T> => keptStore<T>(db, 'bundles/validations', HISTORY_PAGE_KEPT_MS, debug)
// What a team's Dependencies tab was last told whole of a repository, by its reader, the repository,
// its review's setting and what was asked: sent first while read again, then replaced. Kept a week,
// as one a week old still shows a reader more than nothing.
export const TEAM_DEPENDENCIES_KEPT_MS = 7 * 24 * 60 * 60_000
export const teamDependencyStore = <T>(db: UpstreamCacheStore, debug = false): KeptStore<T> => keptStore<T>(db, 'teams/dependencies', TEAM_DEPENDENCIES_KEPT_MS, debug)
// What a risk scan told whole of a repository, but its Dependabot alerts, by its reader, the
// repository and a team's directories in it, compressed: told first as a scan of it opens.
export const riskKeptStore = <T>(db: UpstreamCacheStore, debug = false): KeptStore<T> => keptStore<T>(db, 'repository-risk/kept', TEAM_DEPENDENCIES_KEPT_MS, debug)
// What a repository's stasis.config.json has Stasis reach at a commit
// (stasis-dependencies.ts): the versions, never the lockfile, by the
// repository, the commit and the file's path, kept as its history's pages are.
export const stasisDependencyStore = (db: UpstreamCacheStore, debug = false): KeptStore<unknown> =>
  keptStore<unknown>(db, 'repository/stasis-dependencies', HISTORY_PAGE_KEPT_MS, debug)
