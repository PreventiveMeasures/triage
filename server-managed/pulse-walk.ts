// The default branch's year as the Pulse reads it from its commits
// (repository-pulse.ts): walked from its head as the Commits tab reads and
// keeps its pages (yearCommits), and what a walk found kept, gzipped, for
// the next to go on from (keptWalk).
import { gunzipBytes, gzipText } from '../common/gzip.js'
import { decodeUtf8 } from '../common/utf8.js'
import { windowsOn } from './history-windows.ts'
import type { KeptStore } from './npm-kept.ts'
import { type HistoryCommit, type HistoryPages, historyFrom } from './repository-history.ts'

const DAY_MS = 24 * 60 * 60_000
// A year of more commits than this is counted by GitHub's statistics: read a
// page at a time, it would take a hundred queries. Of those not kept, as
// many queries are made an answer as YEAR_QUERIES, each reading on from as
// many commits as YEAR_STARTS.
export const YEAR_COMMITS = 10_000
const YEAR_QUERIES = 5
const YEAR_STARTS = 10
// Commits are read on from as far as this before the year, a commit's clock
// not always later than its parents': one dated before the year may have a
// parent dated in it.
const YEAR_SKEW_MS = 30 * DAY_MS

// The year's commits read so far: all of them, or as far back as asked
// (`commits`, `from`), else how many (`read`), and whether past
// YEAR_COMMITS (`tooMany`); and every one walked within it, for the next
// walk to go on from (`walked`).
type YearCommits = ({ complete: true; commits: HistoryCommit[]; passed: HistoryCommit[]; from: number | null } | { complete: false; read: number; tooMany: boolean })
  & { walked: HistoryCommit[] }

// The commits from `head` made since `since`, as the Commits tab reads and
// keeps them (`pages`, historyFrom): on from the parents of those since (or
// as much as YEAR_SKEW_MS before), not yet listed, YEAR_STARTS at a time,
// till none is left; the pages kept read
// of the store, those not of GitHub, as many queries of them as
// YEAR_QUERIES, the rest left for the next to ask (`complete` false, how
// many are `read`); more than YEAR_COMMITS, too many (`tooMany`). Read
// whole, those it was read on past besides (`passed`): undated, or dated
// before it, a clock behind, the branch's commits since beneath them. Read
// no further than `need` asks, those since it read whole (`complete`, `from`
// the newest of those read whose parents are not, every commit after it
// read; null, the year read whole). How many are read so far `told` as they
// are. Those a walk before found (`known`, from this head or another) taken
// as they are wherever it reaches one, and every one beneath it found, none
// read again: a walk cut short goes on where it stopped, and one from a head
// moved on reads only what is new.
export async function yearCommits(fullName: string, token: string, head: string, since: number, pages: HistoryPages,
  fetchImpl: typeof fetch = globalThis.fetch, need = since, told: (read: number) => void = () => {},
  known: ReadonlyMap<string, HistoryCommit> = new Map()): Promise<YearCommits> {
  const found = new Map<string, HistoryCommit>()
  const tried = new Set<string>()
  const within = (commit: HistoryCommit) => commit.committedAt === null || commit.committedAt >= since - YEAR_SKEW_MS
  const dated = (commit: HistoryCommit) => commit.committedAt !== null && commit.committedAt >= since
  const read = () => [...found.values()].filter(dated).length
  const passed = () => [...found.values()].filter(commit => !dated(commit) && within(commit))
  // Those within it, and the parents beneath them read past it, where a walk stops.
  const walked = () => onEdge([...found.values()], within)
  const parentsUnread = () => [...new Set([...found.values()].filter(within).flatMap(commit => commit.parents))].filter(sha => !found.has(sha) && !tried.has(sha))
  // Those of `shas` found before taken, and those beneath them as far back
  // as it needs, no further, as a walk reading them stops: whether any was.
  const needed = (commit: HistoryCommit) => within(commit) && (need <= since || commit.committedAt === null || commit.committedAt >= need)
  const take = (shas: string[]) => {
    const waiting = shas.filter(sha => known.has(sha) && !found.has(sha))
    const any = waiting.length > 0
    for (let sha = waiting.pop(); sha !== undefined; sha = waiting.pop()) {
      const commit = known.get(sha)!
      if (found.has(sha)) continue
      found.set(sha, commit)
      if (needed(commit)) for (const parent of commit.parents) if (known.has(parent) && !found.has(parent)) waiting.push(parent)
    }
    return any
  }
  let queries = 0
  let windowed = false
  let starts = [head]
  while (starts.length > 0) {
    // Those not read yet, the head before any, else the parents of those
    // read, no later than the newest of them (but for a clock behind): read
    // whole after it.
    const unread = new Set(starts)
    const from = found.size === 0 ? Number.POSITIVE_INFINITY : Math.max(Number.NEGATIVE_INFINITY, ...[...found.values()]
      .filter(commit => commit.parents.some(sha => unread.has(sha))).map(commit => commit.committedAt ?? Number.POSITIVE_INFINITY))
    if (need > since && from < need) return { complete: true, commits: [...found.values()].filter(dated), passed: passed(), from, walked: walked() }
    if (take(starts)) {
      told(read())
      if (read() > YEAR_COMMITS) return { complete: false, read: read(), tooMany: true, walked: walked() }
      starts = parentsUnread()
      continue
    }
    if (queries >= YEAR_QUERIES) return { complete: false, read: read(), tooMany: false, walked: walked() }
    // The pages kept read first; once past them, the rest read at once by
    // when its commits were made (history-windows.ts windowsOn), as far back
    // as it needs, the year's as far as its commits are followed.
    const next: Awaited<ReturnType<typeof windowsOn>> | null = windowed || found.size === 0 ? null
      : await windowsOn(fullName, token, head, starts, found, need > since ? need : since - YEAR_SKEW_MS, from, pages, fetchImpl, queries)
    windowed ||= next?.windowed === true
    queries += next?.queries ?? 0
    const batch = (next?.batch ?? starts).slice(0, YEAR_STARTS)
    for (const sha of batch) tried.add(sha)
    const got = batch.length > 0 ? await historyFrom(fullName, token, batch, pages, fetchImpl) : { commits: [], read: 0 }
    if (got.read > 0) queries++
    for (const commit of got.commits) if (!found.has(commit.sha)) found.set(commit.sha, commit)
    told(read())
    if (read() > YEAR_COMMITS) return { complete: false, read: read(), tooMany: true, walked: walked() }
    starts = parentsUnread()
  }
  return { complete: true, commits: [...found.values()].filter(dated), passed: passed(), from: null, walked: walked() }
}

// Of `commits`, those `within` a year and the parents of those beneath it.
function onEdge(commits: HistoryCommit[], within: (commit: HistoryCommit) => boolean) {
  const beneath = new Set(commits.filter(within).flatMap(commit => commit.parents))
  return commits.filter(commit => within(commit) || beneath.has(commit.sha))
}

// What walks of a repository's year found (yearCommits `walked`), kept in
// `store` by `key`, gzipped: read as a walk begins, for it to go on from
// (`known`), and kept as one ends with what it found, those before the year
// read (`since`, and YEAR_SKEW_MS more) let go; none kept past WALK_BYTES,
// nor unpacked past WALK_TEXT_BYTES.
const WALK_BYTES = 16 * 1024 * 1024
const WALK_TEXT_BYTES = 128 * 1024 * 1024
const walkedCommit = (commit: Partial<HistoryCommit> | null) => typeof commit?.sha === 'string' && Array.isArray(commit.parents) && Array.isArray(commit.named)
  && commit.additions != null
export function keptWalk(store: KeptStore<string>, key: string) {
  return {
    async read(): Promise<Map<string, HistoryCommit>> {
      const packed = (await store.read(key))?.value
      if (typeof packed !== 'string') return new Map()
      try {
        const commits = JSON.parse(decodeUtf8(await gunzipBytes(Buffer.from(packed, 'base64'), { maxBytes: WALK_TEXT_BYTES }))) as unknown
        return new Map(Array.isArray(commits) ? (commits as HistoryCommit[]).filter(walkedCommit).map(commit => [commit.sha, commit]) : [])
      } catch { return new Map() }
    },
    async write(known: ReadonlyMap<string, HistoryCommit>, walked: HistoryCommit[], since: number) {
      if (walked.every(commit => known.has(commit.sha))) return
      const all = new Map(known)
      for (const commit of walked) all.set(commit.sha, commit)
      const commits = onEdge([...all.values()], commit => commit.committedAt === null || commit.committedAt >= since - YEAR_SKEW_MS)
      const packed = Buffer.from(await gzipText(JSON.stringify(commits))).toString('base64')
      if (packed.length <= WALK_BYTES) await store.write(key, packed, Date.now())
    },
  }
}
