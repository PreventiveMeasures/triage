// Repositories' advisory listings as known, so that no answer waits on GitHub
// for one: each kept for good where audits keep listings (upstream-cache.ts),
// answered however old as kept just now, so that upstream takes it, and one
// none is kept of answered as listing none for now. Each of those older than
// upstream takes, and each missing, is asked of GitHub behind the answer; a
// failure leaves the listing as kept. A reader's recheck (`recheck`) asks
// each first instead, and a wait (`wait`) each of those, waited on until it
// aborts at most.
import { type CacheStore, advisories } from '@preventive/upstream/advisories.js'
import type { Client } from '@preventive/upstream/github.js'
import { type Lru, lru } from './lru.ts'
import { inTurns } from './queue.ts'
import { LISTINGS, type UpstreamCacheStore, upstreamCache } from './upstream-cache.ts'

// How long upstream takes a listing as it is (its github.js LISTING_TTL_MS),
// and the record version it keeps one as (its VERSION).
const FRESH_MS = 90 * 60_000
const VERSION = 3
// How long a repository asked behind an answer isn't asked behind another
// by this instance, whatever came of it, by the database it is kept in; and
// how many are asked at once.
const AGAIN_MS = 10 * 60_000
const askedAt = new WeakMap<UpstreamCacheStore, Lru<number>>()
const inTurn = inTurns(4)

// `repo`'s listing asked of GitHub, however fresh the one `db` keeps (none is
// read, so that a recheck rechecks), as upstream asks a `github` package's
// own advisories alone (`internal`), and kept as upstream keeps one: as
// upstream gave it to keep, kept or not (null where it kept none, as for a
// repository gone), or null where that failed; `queued` in turn with others
// asked behind an answer. One asked for another meanwhile, queued or under
// way, is that one's. Kept however long GitHub took to give it, as the
// work behind an answer is waited for (http.ts trackBehind), and each kept
// as given, so that what is had of many is kept though the rest never are.
const asking = new Map<string, Promise<{ listing: unknown } | null>>()
const keeping = new AbortController().signal
function ask(repo: string, github: Client, db: UpstreamCacheStore, queued = false): Promise<{ listing: unknown } | null> {
  let asked = asking.get(repo)
  if (!asked) {
    const listed = () => {
      const kept = upstreamCache(db, keeping)
      let listing: unknown = null
      const cache: CacheStore = { read: (type, key) => type === LISTINGS ? Promise.resolve(null) : kept.read(type, key),
        async write(type, key, value) { if (type === LISTINGS) listing = value; await kept.write(type, key, value) } }
      return advisories([{ ecosystem: 'github', name: repo, versions: ['0.0.0'], internal: true }], { github, cache, githubAliases: false }).then(() => ({ listing }), () => null)
    }
    asked = (queued ? inTurn(listed) : listed()).finally(() => { asking.delete(repo) })
    asking.set(repo, asked)
  }
  return asked
}

const isListing = (value: unknown, key: string): value is { at: number } => typeof value === 'object' && value !== null
  && (value as { v?: unknown }).v === VERSION && (value as { name?: unknown }).name === key
  && typeof (value as { at?: unknown }).at === 'number' && Array.isArray((value as { advisories?: unknown }).advisories)
const isFresh = (value: unknown, key: string) => isListing(value, key) && Date.now() - value.at >= 0 && Date.now() - value.at < FRESH_MS

// The store upstream reads listings in, kept in `db` (those of `keys` read at
// once, upstream-cache.ts auditedKeys), and the rest it keeps as `db` keeps
// them; GitHub asked with `github`, behind the answer as `behind` (http.ts
// trackBehind) lets work go on past it. With `recheck` or `wait`, the
// repositories whose listing it asked wasn't had by then (GitHub failed, or
// is still answering) are noted in `unchecked`, lowercased; without, those
// not fresh, asked behind.
export function knownListings(db: UpstreamCacheStore, signal: AbortSignal, { github, behind, keys = [], recheck, wait }: {
  github: Client; behind: (work: Promise<unknown>) => void; keys?: Iterable<string>; recheck?: AbortSignal | undefined; wait?: AbortSignal | undefined
}): CacheStore & { unchecked: Set<string> } {
  // A recheck reads each listing once it is asked, not all at once before.
  const base = upstreamCache(db, signal, false, recheck ? [] : keys)
  const unchecked = new Set<string>()
  const read = new Map<string, Promise<unknown>>()
  let behindAt = askedAt.get(db)
  if (!behindAt) askedAt.set(db, behindAt = lru<number>(10_000))
  const by = recheck ?? wait
  const until = by && new Promise<false>(resolve => {
    if (by.aborted) resolve(false)
    else by.addEventListener('abort', () => { resolve(false) }, { once: true })
  })
  // With a recheck, or a wait one not fresh, as GitHub gave it, else as kept.
  const readOnce = async (key: string) => {
    if (!until) return await base.read(LISTINGS, key)
    if (!recheck) {
      const kept = await base.read(LISTINGS, key)
      if (isFresh(kept, key)) return kept
    }
    const asked = ask(key, github, db)
    behind(asked)
    const had = await Promise.race([asked, until])
    if (had) return had.listing
    unchecked.add(key)
    return await base.read(LISTINGS, key)
  }
  return {
    unchecked,
    async read(type, key) {
      if (type !== LISTINGS) return await base.read(type, key)
      let kept = read.get(key)
      if (!kept) read.set(key, kept = readOnce(key))
      const listing = await kept
      const last = behindAt.get(key), now = Date.now()
      if (!until && !isFresh(listing, key)) {
        unchecked.add(key)
        if (!(last !== undefined && now - last >= 0 && now - last < AGAIN_MS)) {
          behindAt.set(key, now)
          behind(ask(key, github, db, true))
        }
      }
      return isListing(listing, key) ? { ...listing, at: now } : { v: VERSION, at: now, name: key, advisories: [] }
    },
    write: (type, key, value) => base.write(type, key, value),
  }
}
