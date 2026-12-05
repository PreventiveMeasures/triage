// The Pulse's history (repository-pulse.ts yearCommits): once kept pages run
// out, the rest is read at once in windows of time (GitHub's `history(since:,
// until:)`) rather than page after page. The pages GitHub would list are then
// kept by their tops, so later walks (a moved head, the Commits tab) read them kept.
import { linkNoreplyUsers } from './github-accounts.ts'
import { githubGraphql } from './github-graphql.ts'
import { COMMIT_FRAGMENT, type Connection, type GraphCommit, HISTORY_PAGE, type HistoryCommit, type HistoryPages, PAGES_PARALLEL, PAGES_PER_QUERY, commitActors, graphCommit,
  inBatches, nextCursor, variablesOf } from './repository-history.ts'

// Windows are sized to hold about WINDOW_COMMITS (a page with room to spare) at
// the rate earlier commits were made. A window holding more pages on, in up to
// MAX_WAVES waves, each waiting on the last.
const MAX_WINDOWS = 40
const WINDOW_COMMITS = 70
const WINDOW_PAGES = 50
const MAX_WAVES = 5
const MAX_KEPT = 500
const KEPT_AT_ONCE = 10
const WINDOWS_AFTER = 2
const HOUR_MS = 60 * 60_000

// Window `w<n>`: since `$s<n>` (null: any time), until `$u<n>`, after cursor `$a<n>`.
const windowsQuery = (count: number) => `query($owner: String!, $name: String!, $head: GitObjectID!, ${variablesOf('s', count, 'GitTimestamp')}, ${
  variablesOf('u', count, 'GitTimestamp!')}, ${variablesOf('a', count, 'String')}) {
  repository(owner: $owner, name: $name) {
    object(oid: $head) { ... on Commit {
      ${Array.from({ length: count }, (_, at) => `w${at}: history(first: ${HISTORY_PAGE}, since: $s${at}, until: $u${at}, after: $a${at}) {
        pageInfo { hasNextPage endCursor } nodes { ...historyCommit } }`).join('\n      ')}
    } }
  }
}
${COMMIT_FRAGMENT}`

type Window = { since: number | null; until: number; after: string | null; oldest?: number }
type WindowPage = Connection<GraphCommit> | null
type Windows = { repository?: { object?: Record<string, WindowPage> | null } | null } | null
// To the second: starts round down and ends up, so adjacent windows overlap rather than part.
const stamp = (at: number, up: boolean) => new Date((up ? Math.ceil : Math.floor)(at / 1000) * 1000).toISOString()

// Where the windows reach `low`, a page of older commits is read too, for the
// walk to go on from. `through`: every commit since then is read; a window not
// read whole counts from just after the oldest commit it gave (GitHub lists newest first).
async function readWindows(fullName: string, token: string, head: string, low: number, high: number, perMs: number, fetchImpl: typeof fetch) {
  const [owner, name] = fullName.split('/') as [string, string]
  const bottom = Math.max(low, high - MAX_WINDOWS * WINDOW_COMMITS / perMs)
  const count = Math.min(MAX_WINDOWS, Math.max(1, Math.ceil((high - bottom) * perMs / WINDOW_COMMITS)))
  const width = (high - bottom) / count
  let open: Window[] = [...Array.from({ length: count }, (_, at) => ({ since: high - (at + 1) * width, until: high - at * width, after: null })),
    ...bottom > low ? [] : [{ since: null, until: low - 1000, after: null }]]
  const commits = new Map<string, HistoryCommit>()
  let [read, waves] = [0, 0]
  while (open.length > 0 && read < WINDOW_PAGES && waves++ < MAX_WAVES) {
    const wave = open.slice(0, WINDOW_PAGES - read)
    const next: Window[] = []
    read += wave.length
    await inBatches(wave, PAGES_PER_QUERY, PAGES_PARALLEL, async batch => {
      const data = await githubGraphql(windowsQuery(batch.length), { owner, name, head, ...Object.fromEntries(batch.flatMap((window, at) => [
        [`s${at}`, window.since === null ? null : stamp(window.since, false)], [`u${at}`, stamp(window.until, true)], [`a${at}`, window.after]])) }, token, fetchImpl) as Windows
      const pages = batch.map((_, at) => data?.repository?.object?.[`w${at}`] ?? null)
      await linkNoreplyUsers(pages.flatMap(page => page?.nodes ?? []).flatMap(commitActors), token, fetchImpl)
      for (const [at, window] of batch.entries()) {
        let oldest = window.oldest ?? Number.POSITIVE_INFINITY
        for (const commit of (pages[at]?.nodes ?? []).flatMap(node => graphCommit(node) ?? [])) {
          if (!commits.has(commit.sha)) commits.set(commit.sha, commit)
          oldest = Math.min(oldest, commit.committedAt ?? Number.POSITIVE_INFINITY)
        }
        const after = nextCursor(pages[at]?.pageInfo)
        if (window.since !== null && after !== null) next.push({ ...window, after, oldest })
      }
    })
    open = [...next, ...open.slice(wave.length)]
  }
  const through = Math.max(bottom, ...open.flatMap(window => window.since === null ? [] : [Number.isFinite(window.oldest) ? window.oldest! + 1 : window.until]))
  return { commits: [...commits.values()], through, read }
}

// The page `git log` would list from `top` using `known` commits only. Null where
// it would list an unknown commit, or one before `low` while an unknown one waits.
export function gitLogPage(top: string, known: Map<string, HistoryCommit>, low: number): HistoryCommit[] | null {
  if (!known.has(top)) return null
  const page: HistoryCommit[] = []
  const reached = new Set<string>()
  const waiting: HistoryCommit[] = []
  let unknown = 0
  const reach = (sha: string) => {
    if (reached.has(sha)) return
    reached.add(sha)
    const commit = known.get(sha)
    if (!commit || commit.committedAt === null) { unknown++; return }
    const at = waiting.findIndex(other => other.committedAt! < commit.committedAt!)
    waiting.splice(at < 0 ? waiting.length : at, 0, commit)
  }
  reach(top)
  while (page.length < HISTORY_PAGE && waiting.length > 0) {
    const commit = waiting.shift()!
    if (commit.committedAt! < low && unknown > 0) return null
    page.push(commit)
    for (const parent of commit.parents) reach(parent)
  }
  return page.length < HISTORY_PAGE && unknown > 0 ? null : page
}

// From each of `tops`, then from uncovered parents, as a paging walk would go on.
async function keepPages(tops: string[], known: Map<string, HistoryCommit>, listed: Set<string>, low: number, pages: HistoryPages) {
  const covered = new Set(listed)
  const kept: [string, HistoryCommit[]][] = []
  const waiting = [...tops]
  while (waiting.length > 0 && kept.length < MAX_KEPT) {
    const top = waiting.shift()!
    if (covered.has(top)) continue
    const page = gitLogPage(top, known, low)
    if (!page) continue
    kept.push([top, page])
    for (const commit of page) covered.add(commit.sha)
    for (const commit of page) for (const parent of commit.parents) if (!covered.has(parent) && known.has(parent)) waiting.push(parent)
  }
  for (let at = 0; at < kept.length; at += KEPT_AT_ONCE) await Promise.all(kept.slice(at, at + KEPT_AT_ONCE).map(([top, page]) => pages.write(top, page)))
}

// Pages on while any are kept, or for the first WINDOWS_AFTER queries (a moved
// head soon reaches kept pages). Otherwise reads down to `low` in windows into
// `found` and keeps their pages; if that fails, pages on (`windowed` all the same).
export async function windowsOn(fullName: string, token: string, head: string, starts: string[], found: Map<string, HistoryCommit>, low: number, high: number,
  pages: HistoryPages, fetchImpl: typeof fetch, queries: number): Promise<{ batch: string[]; queries: number; windowed: boolean }> {
  const kept = await pages.read(starts)
  if (kept.size > 0 || queries < WINDOWS_AFTER || !(high > low) || !Number.isFinite(high)) {
    return { batch: kept.size > 0 ? starts.filter(sha => kept.has(sha)) : starts, queries: 0, windowed: false }
  }
  let [newest, oldest, dated] = [Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY, 0]
  for (const { committedAt } of found.values()) {
    if (committedAt === null) continue
    [newest, oldest, dated] = [Math.max(newest, committedAt), Math.min(oldest, committedAt), dated + 1]
  }
  // From the walk's single start, if any, so none already read are listed again.
  const read = await readWindows(fullName, token, starts.length === 1 ? starts[0]! : head, low, high, dated / Math.max(newest - oldest, HOUR_MS), fetchImpl)
    .catch((err: unknown) => { console.warn('managed: history windows read failed:', err); return null })
  if (!read) return { batch: starts, queries: 0, windowed: true }
  const listed = new Set(found.keys())
  for (const commit of read.commits) if (!found.has(commit.sha)) found.set(commit.sha, commit)
  await keepPages(starts, found, listed, read.through, pages)
  return { batch: [], queries: Math.ceil(read.read / (PAGES_PER_QUERY * PAGES_PARALLEL)), windowed: true }
}
