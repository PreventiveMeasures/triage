// Advisory listings answered from what is kept, so no answer waits on GitHub: a
// kept one however old (stamped now so upstream takes it), else none for now.
// Stale or missing ones are asked of GitHub behind the answer.
import { type CacheStore, advisories } from '@preventive/upstream/advisories.js'
import type { Client } from '@preventive/upstream/github.js'
import { databaseOf } from './batched-cache.ts'
import { type Lru, lru } from './lru.ts'
import { inTurns } from './queue.ts'
import { LISTINGS, type UpstreamCacheStore, upstreamCache } from './upstream-cache.ts'

// Upstream's github.js LISTING_TTL_MS and record VERSION.
const FRESH_MS = 90 * 60_000
const VERSION = 3
// A recheck skips listings GitHub gave within this, so it resumes where the last stopped.
const RECHECKED_MS = 10 * 60_000
// A repository asked behind an answer isn't again for AGAIN_MS, per database,
// whatever came of it. A recheck or wait asks its own FIRST_AT_ONCE ahead of those.
const AGAIN_MS = 10 * 60_000
const askedAt = new WeakMap<UpstreamCacheStore, Lru<number>>()
type Turns = ReturnType<typeof inTurns>
const behindTurn = inTurns(4)
const FIRST_AT_ONCE = 8

// `fresh`: from GitHub or kept within FRESH_MS; `cached`: kept longer; `unknown`: none kept.
export type ListingState = 'fresh' | 'cached' | 'unknown'

// The kept listing is never read, so a recheck rechecks. Null where asking
// failed; `listing` null where upstream kept none (a repository gone).
const keeping = new AbortController().signal
function listed(repo: string, github: Client, db: UpstreamCacheStore): Promise<{ listing: unknown } | null> {
  const kept = upstreamCache(db, keeping)
  let listing: unknown = null
  const cache: CacheStore = { read: (type, key) => type === LISTINGS ? Promise.resolve(null) : kept.read(type, key),
    async write(type, key, value) { if (type === LISTINGS) listing = value; await kept.write(type, key, value) } }
  return advisories([{ ecosystem: 'github', name: repo, versions: ['0.0.0'], internal: true }], { github, cache, githubAliases: false }).then(() => ({ listing }), () => null)
}

// Concurrent asks for a repository share one; a reader's turn takes over one
// still queued behind an answer. Each listing is kept as GitHub gives it, so
// what is had of many survives though the rest never come.
const asking = new Map<string, { asked: Promise<{ listing: unknown } | null>; first(turn: Turns): void }>()
function ask(repo: string, github: Client, db: UpstreamCacheStore, turn: Turns): Promise<{ listing: unknown } | null> {
  const under = asking.get(repo)
  if (under) {
    if (turn !== behindTurn) under.first(turn)
    return under.asked
  }
  const { promise, resolve } = Promise.withResolvers<{ listing: unknown } | null>()
  let started = false
  let taken = turn !== behindTurn
  // Asked in `lane`'s turn, unless it already was in another's.
  const take = (lane: Turns) => lane(async () => {
    if (started) return
    started = true
    resolve(await listed(repo, github, db))
  })
  const asked = promise.finally(() => { asking.delete(repo) })
  asking.set(repo, { asked, first: lane => { if (!taken) { taken = true; void take(lane) } } })
  void take(turn)
  return asked
}

const isListing = (value: unknown, key: string): value is { at: number } => typeof value === 'object' && value !== null
  && (value as { v?: unknown }).v === VERSION && (value as { name?: unknown }).name === key
  && typeof (value as { at?: unknown }).at === 'number' && Array.isArray((value as { advisories?: unknown }).advisories)
const isFresh = (value: unknown, key: string, ms = FRESH_MS) => isListing(value, key) && Date.now() - value.at >= 0 && Date.now() - value.at < ms

// `behind` (http.ts trackBehind) lets work go on past the answer. `unchecked`
// holds the repositories not had in time with `recheck` or `wait`, else those
// not fresh; `states` how each was answered. Both lowercased.
export function knownListings(db: UpstreamCacheStore, signal: AbortSignal, { github, behind, keys = [], recheck, wait }: {
  github: Client; behind: (work: Promise<unknown>) => void; keys?: Iterable<string>; recheck?: AbortSignal | undefined; wait?: AbortSignal | undefined
}): CacheStore & { unchecked: Set<string>; states: Map<string, ListingState> } {
  const base = upstreamCache(db, signal, false, keys)
  const states = new Map<string, ListingState>(), unchecked = new Set<string>()
  const read = new Map<string, Promise<{ listing: unknown; answered: boolean }>>()
  const firstTurn = inTurns(FIRST_AT_ONCE)
  const database = databaseOf(db)
  let behindAt = askedAt.get(database)
  if (!behindAt) askedAt.set(database, behindAt = lru<number>(10_000))
  // A `recheck` or `wait` asks GitHub first instead, waiting until it aborts at most.
  const by = recheck ?? wait
  const until = by && new Promise<false>(resolve => {
    if (by.aborted) resolve(false)
    else by.addEventListener('abort', () => { resolve(false) }, { once: true })
  })
  // A recheck asks for those not lately rechecked, a wait for those not fresh.
  const readOnce = async (key: string) => {
    const kept = await base.read(LISTINGS, key)
    if (!until || isFresh(kept, key, recheck ? RECHECKED_MS : FRESH_MS)) return { listing: kept, answered: false }
    const asked = ask(key, github, db, firstTurn)
    behind(asked)
    const had = await Promise.race([asked, until])
    if (had) return { listing: had.listing, answered: true }
    unchecked.add(key)
    return { listing: kept, answered: false }
  }
  return {
    unchecked,
    states,
    async read(type, key) {
      if (type !== LISTINGS) return await base.read(type, key)
      let kept = read.get(key)
      if (!kept) read.set(key, kept = readOnce(key))
      const { listing, answered } = await kept
      states.set(key, answered || isFresh(listing, key) ? 'fresh' : isListing(listing, key) ? 'cached' : 'unknown')
      const last = behindAt.get(key), now = Date.now()
      if (!until && !isFresh(listing, key)) {
        unchecked.add(key)
        if (!(last !== undefined && now - last >= 0 && now - last < AGAIN_MS)) {
          behindAt.set(key, now)
          behind(ask(key, github, db, behindTurn))
        }
      }
      return isListing(listing, key) ? { ...listing, at: now } : { v: VERSION, at: now, name: key, advisories: [] }
    },
    write: (type, key, value) => base.write(type, key, value),
  }
}
