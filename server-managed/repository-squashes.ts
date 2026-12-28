// The pull requests squashed into a repository's commits, for the code viewer's
// Commits tab (repository-history.ts), each looked up once and kept by commit.
import { linkNoreplyUsers } from './github-accounts.ts'
import { notFound, repositoryGraphql } from './github-graphql.ts'
import { isId, isSha } from './github-values.ts'
import type { KeptMany } from './npm-kept.ts'
import { COMMIT_FRAGMENT, type GraphCommit, type HistoryCommit, commitActors, commitIds, commitsQuery, graphCommit, inBatches, variablesOf } from './repository-history.ts'

// A pull request squashed into default-branch commit `merge`: `head` is GitHub's
// own head at merge (never moved by later pushes to the branch), `commits` its
// latest MAX_SQUASHED, `more` where it had more.
export interface SquashedPull { merge: string; number: number; head: string; commits: HistoryCommit[]; more: boolean }
// One that may have been rebased instead, too few of the commits below `merge` listed yet to tell:
// apart from one squashed, as an older server takes any with `commits` for one.
// `empty`: its commits with no changes.
interface Undecided { undecided: SquashedPull; empty: string[] }
export type KeptSquash = SquashedPull | Undecided | null
const undecided = (pull: KeptSquash): pull is Undecided => pull !== null && 'undecided' in pull
// The pull requests squashed into commits, kept by each commit (a merged pull
// request's commits never change); null for a commit none was.
export type Squashes = KeptMany<KeptSquash>
// Bump when what squashedPulls tells of a commit changes: each kept is looked up again.
export const SQUASHES_READ = 1

// Merges another read found (http.ts pulseMerges): pull request numbers by merge
// commit (null where unknown), complete from `from` till `to`, so a commit well
// within that window is the merge commit of the one it names, or of none.
export interface KnownMerges { numbers: ReadonlyMap<string, number | null>; from: number; to: number }
// Allows for clock skew between a merge and its commit.
const KNOWN_SKEW_MS = 5 * 60_000
// A merge queue makes a merge's commit first, and lands it once its checks pass,
// up to six hours each by GitHub's settings: one made this near `to` may have
// merged since.
const KNOWN_QUEUE_MS = 12 * 60 * 60_000

const MAX_SQUASHED = 100
// Unkept commits looked up per answer, newest first; then query batch sizes
// (pull requests count their commits' lines) and parallelism.
const MAX_SQUASH_LOOKUPS = 500
const SQUASH_COMMITS = 100
const SQUASH_PULLS = 5
const SQUASH_PARALLEL = 4

// The merged pull request that brought each commit in, `c<n>` the `n`th's.
const mergedPullsQuery = (count: number) => commitsQuery(count, 'c', 'associatedPullRequests(first: 1) { nodes { number mergeCommit { oid } } }')
// Each pull request's head when merged and its latest commits, `p<n>` the `n`th's.
const squashedQuery = (count: number) => `query($owner: String!, $name: String!, ${variablesOf('n', count, 'Int!')}) {
  repository(owner: $owner, name: $name) {
    ${Array.from({ length: count }, (_, at) => `p${at}: pullRequest(number: $n${at}) { headRefOid commits(last: ${MAX_SQUASHED}) { totalCount nodes { commit { ...historyCommit changedFilesIfAvailable } } } }`).join('\n    ')}
  }
}
${COMMIT_FRAGMENT}`

type MergedPulls = Record<string, { associatedPullRequests?: { nodes?: ({ number?: unknown; mergeCommit?: { oid?: unknown } | null } | null)[] } } | null>
type SquashedPage = Record<string, { headRefOid?: unknown; commits?: { totalCount?: unknown; nodes?: ({ commit?: (GraphCommit & { changedFilesIfAvailable?: unknown }) | null } | null)[] } } | null>

// `pull`, merged as `merge`; null where it was rebased, its commits copied onto the branch (matched by
// subject along first parents), told once as many are listed as it has. A rebase copies no merge or empty commit.
function squashOf(pull: SquashedPull, empty: string[], merge: HistoryCommit, listed: Map<string, HistoryCommit>): KeptSquash {
  const own = pull.commits.filter(commit => commit.parents.length < 2 && !empty.includes(commit.sha))
  const below = [merge]
  for (let next = listed.get(merge.parents[0] ?? ''); next && below.length < own.length; next = listed.get(next.parents[0] ?? '')) below.push(next)
  if (own.length < 2 || !own.toReversed().slice(0, below.length).every((item, step) => below[step]!.subject === item.subject)) return pull
  return below.length < own.length ? { undecided: pull, empty } : null
}

// One lookup per repository at a time: callers meanwhile wait on it, then look
// up what it left.
const lookingUp = new Map<string, Promise<void>>()

// Waits for `promise`, `ms` at most.
const within = (promise: Promise<unknown>, ms: number) => ms === Number.POSITIVE_INFINITY ? promise
  : new Promise<void>(resolve => {
    const timer = setTimeout(resolve, ms)
    void promise.finally(() => { clearTimeout(timer); resolve() })
  })

// Answers what is kept once the repository's lookup is done or `waitMs` passed;
// `pending` while a lookup goes on, or where one took no more than it may of
// those unknown; `behind` the one this started, for the caller to keep alive;
// `settled` once every commit's is kept, decided.
export async function squashedPulls(fullName: string, token: string, commits: HistoryCommit[], squashes: Squashes,
  waitMs = Number.POSITIVE_INFINITY, fetchImpl: typeof fetch = globalThis.fetch, known: KnownMerges | null = null)
  : Promise<{ pulls: SquashedPull[]; pending: boolean; behind: Promise<void> | null; settled: boolean }> {
  const single = commits.filter(commit => commit.parents.length === 1)
  const listed = new Map(commits.map(commit => [commit.sha, commit]))
  const found = new Map<string, KeptSquash>()
  let unknown = single
  // Takes those kept, one undecided as what is listed now tells it, kept so once it does.
  const take = async () => {
    const decided: [string, KeptSquash][] = []
    for (const [sha, kept] of await squashes.read(unknown.map(commit => commit.sha))) {
      const pull = undecided(kept) ? squashOf(kept.undecided, kept.empty, listed.get(sha)!, listed) : kept
      found.set(sha, pull)
      if (undecided(kept) && !undecided(pull)) decided.push([sha, pull])
    }
    if (decided.length > 0) await squashes.writeMany(decided)
    unknown = unknown.filter(commit => !found.has(commit.sha))
  }
  const told = () => ({ pulls: single.flatMap(commit => { const pull = found.get(commit.sha); return pull && !undecided(pull) ? [pull] : [] }),
    settled: unknown.length === 0 && ![...found.values()].some(undecided) })
  await take()
  if (unknown.length === 0) return { ...told(), pending: false, behind: null }
  const deadline = Date.now() + waitMs
  const settle = async (looking: Promise<void>) => {
    if (waitMs <= 0) return
    await within(looking, Math.max(0, deadline - Date.now()))
    await take()
  }
  const another = lookingUp.get(fullName)
  if (another) await settle(another)
  let behind: Promise<void> | null = null, left = false
  if (!another || (unknown.length > 0 && !lookingUp.has(fullName))) {
    left = unknown.length > MAX_SQUASH_LOOKUPS
    const lookup = lookUpSquashes(fullName, token, unknown.slice(0, MAX_SQUASH_LOOKUPS), listed, squashes, fetchImpl, known)
    const done: Promise<void> = lookup.catch(() => {}).finally(() => { if (lookingUp.get(fullName) === done) lookingUp.delete(fullName) })
    lookingUp.set(fullName, done)
    behind = lookup
    await settle(done)
  }
  return { ...told(), pending: left || lookingUp.has(fullName), behind }
}

// Commits within `known`'s window take their pull request from it, the rest are
// asked of GraphQL; those a query tells of are kept as it answers.
async function lookUpSquashes(fullName: string, token: string, unknown: HistoryCommit[], listed: Map<string, HistoryCommit>, squashes: Squashes,
  fetchImpl: typeof fetch, known: KnownMerges | null) {
  const merged: { commit: HistoryCommit; number: number }[] = []
  const asked: HistoryCommit[] = []
  const none: [string, null][] = []
  for (const commit of unknown) {
    const settled = known !== null && commit.committedAt !== null && commit.committedAt >= known.from + KNOWN_SKEW_MS && commit.committedAt <= known.to - KNOWN_QUEUE_MS
    const number = known?.numbers.get(commit.sha) ?? null
    if (number !== null) merged.push({ commit, number })
    else if (settled && !known.numbers.has(commit.sha)) none.push([commit.sha, null])
    else asked.push(commit)
  }
  await squashes.writeMany(none)
  await inBatches(asked, SQUASH_COMMITS, SQUASH_PARALLEL, async batch => {
    const repository = await repositoryGraphql<MergedPulls>(fullName, mergedPullsQuery(batch.length), commitIds(batch.map(commit => commit.sha)), token, fetchImpl, notFound)
    const unmerged: [string, null][] = []
    for (const [at, commit] of batch.entries()) {
      const node = repository?.[`c${at}`]
      if (!node) continue
      const pull = node.associatedPullRequests?.nodes?.[0]
      const number = pull?.mergeCommit?.oid === commit.sha && isId(pull.number) ? pull.number : null
      if (number === null) unmerged.push([commit.sha, null])
      else merged.push({ commit, number })
    }
    await squashes.writeMany(unmerged)
  })
  await inBatches(merged, SQUASH_PULLS, SQUASH_PARALLEL, async batch => {
    const repository = await repositoryGraphql<SquashedPage>(fullName, squashedQuery(batch.length), Object.fromEntries(batch.map(({ number }, at) => [`n${at}`, number])),
      token, fetchImpl, notFound)
    await linkNoreplyUsers(Object.values(repository ?? {}).flatMap(pull => (pull?.commits?.nodes ?? []).flatMap(item => commitActors(item?.commit))), token, fetchImpl)
    const told: [string, KeptSquash][] = []
    for (const [at, { commit, number }] of batch.entries()) {
      const node = repository?.[`p${at}`]
      if (!node) continue
      const nodes = node.commits?.nodes ?? []
      const own = nodes.flatMap(item => graphCommit(item?.commit) ?? [])
      const head = isSha(node.headRefOid) ? node.headRefOid : own.at(-1)?.sha
      // Fast-forwarded: its last commit the merge's own.
      const forwarded = head === commit.sha || own.some(item => item.sha === commit.sha)
      const empty = nodes.flatMap(item => isSha(item?.commit?.oid) && item.commit.changedFilesIfAvailable === 0 ? [item.commit.oid] : [])
      told.push([commit.sha, head === undefined || own.length === 0 || forwarded ? null
        : squashOf({ merge: commit.sha, number, head, commits: own, more: Number(node.commits?.totalCount) > own.length }, empty, commit, listed)])
    }
    await squashes.writeMany(told)
  })
}
