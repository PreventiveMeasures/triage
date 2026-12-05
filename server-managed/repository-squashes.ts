// The pull requests squashed into a repository's commits, for the code viewer's
// Commits tab (repository-history.ts), each looked up once and kept by commit.
import { linkNoreplyUsers } from './github-accounts.ts'
import { githubGraphql, notFound } from './github-graphql.ts'
import { SHA } from './github-values.ts'
import { COMMIT_FRAGMENT, type GraphCommit, type HistoryCommit, commitActors, commitIds, commitsQuery, graphCommit, inBatches, variablesOf } from './repository-history.ts'

// A pull request squashed into default-branch commit `merge`: `head` is GitHub's
// own head at merge (never moved by later pushes to the branch), `commits` its
// latest MAX_SQUASHED, `more` where it had more.
export interface SquashedPull { merge: string; number: number; head: string; commits: HistoryCommit[]; more: boolean }
// The pull requests squashed into commits, kept by each commit (a merged pull
// request's commits never change); null for a commit none was.
export interface Squashes {
  read(shas: string[]): Promise<Map<string, SquashedPull | null>>
  write(sha: string, pull: SquashedPull | null): Promise<void>
}

// Merges another read found (http.ts pulseMerges): pull request numbers by merge
// commit (null where unknown), complete from `from` till `to`, so a commit within
// that window is the merge commit of the one it names, or of none.
export interface KnownMerges { numbers: ReadonlyMap<string, number | null>; from: number; to: number }
// Allows for clock skew between a merge and its commit.
const KNOWN_SKEW_MS = 5 * 60_000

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
    ${Array.from({ length: count }, (_, at) => `p${at}: pullRequest(number: $n${at}) { headRefOid commits(last: ${MAX_SQUASHED}) { totalCount nodes { commit { ...historyCommit } } } }`).join('\n    ')}
  }
}
${COMMIT_FRAGMENT}`

type MergedPulls = { repository?: Record<string, { associatedPullRequests?: { nodes?: ({ number?: unknown; mergeCommit?: { oid?: unknown } | null } | null)[] } } | null> | null }
type SquashedPage = { repository?: Record<string, { headRefOid?: unknown; commits?: { totalCount?: unknown; nodes?: ({ commit?: GraphCommit | null } | null)[] } } | null> | null }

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
// `pending` while a lookup goes on, `behind` the one this started, for the
// caller to keep alive.
export async function squashedPulls(fullName: string, token: string, commits: HistoryCommit[], squashes: Squashes,
  waitMs = Number.POSITIVE_INFINITY, fetchImpl: typeof fetch = globalThis.fetch, known: KnownMerges | null = null)
  : Promise<{ pulls: SquashedPull[]; pending: boolean; behind: Promise<void> | null }> {
  const single = commits.filter(commit => commit.parents.length === 1)
  const kept = await squashes.read(single.map(commit => commit.sha))
  let unknown = single.filter(commit => !kept.has(commit.sha))
  if (unknown.length === 0) return { pulls: single.flatMap(commit => kept.get(commit.sha) ?? []), pending: false, behind: null }
  const listed = new Map(commits.map(commit => [commit.sha, commit]))
  const deadline = Date.now() + waitMs
  const found = new Map<string, SquashedPull | null>()
  const settle = async (looking: Promise<void>) => {
    await within(looking, Math.max(0, deadline - Date.now()))
    for (const [sha, pull] of await squashes.read(unknown.map(commit => commit.sha))) found.set(sha, pull)
    unknown = unknown.filter(commit => !found.has(commit.sha))
  }
  const another = lookingUp.get(fullName)
  if (another) await settle(another)
  let behind: Promise<void> | null = null
  if (!another || (unknown.length > 0 && !lookingUp.has(fullName))) {
    const lookup = lookUpSquashes(fullName, token, unknown.slice(0, MAX_SQUASH_LOOKUPS), listed, squashes, fetchImpl, known)
    const done: Promise<void> = lookup.catch(() => {}).finally(() => { if (lookingUp.get(fullName) === done) lookingUp.delete(fullName) })
    lookingUp.set(fullName, done)
    behind = lookup
    await settle(done)
  }
  return { pulls: single.flatMap(commit => kept.get(commit.sha) ?? found.get(commit.sha) ?? []), pending: lookingUp.has(fullName), behind }
}

// Commits within `known`'s window take their pull request from it, the rest are
// asked of GraphQL; each is kept as it is found.
async function lookUpSquashes(fullName: string, token: string, unknown: HistoryCommit[], listed: Map<string, HistoryCommit>, squashes: Squashes,
  fetchImpl: typeof fetch, known: KnownMerges | null) {
  const [owner, name] = fullName.split('/') as [string, string]
  const merged: { commit: HistoryCommit; number: number }[] = []
  const asked: HistoryCommit[] = []
  for (const commit of unknown) {
    const told = known !== null && commit.committedAt !== null && commit.committedAt >= known.from + KNOWN_SKEW_MS && commit.committedAt <= known.to - KNOWN_SKEW_MS
    const number = told ? known.numbers.get(commit.sha) : null
    if (number === null) asked.push(commit)
    else if (number === undefined) await squashes.write(commit.sha, null)
    else merged.push({ commit, number })
  }
  await inBatches(asked, SQUASH_COMMITS, SQUASH_PARALLEL, async batch => {
    const data = await githubGraphql(mergedPullsQuery(batch.length), { owner, name, ...commitIds(batch.map(commit => commit.sha)) }, token, fetchImpl,
      notFound) as MergedPulls
    for (const [at, commit] of batch.entries()) {
      const node = data?.repository?.[`c${at}`]
      if (!node) continue
      const pull = node.associatedPullRequests?.nodes?.[0]
      const number = pull?.mergeCommit?.oid === commit.sha && Number.isSafeInteger(pull.number) && (pull.number as number) > 0 ? pull.number as number : null
      if (number === null) await squashes.write(commit.sha, null)
      else merged.push({ commit, number })
    }
  })
  await inBatches(merged, SQUASH_PULLS, SQUASH_PARALLEL, async batch => {
    const data = await githubGraphql(squashedQuery(batch.length), { owner, name, ...Object.fromEntries(batch.map(({ number }, at) => [`n${at}`, number])) },
      token, fetchImpl, notFound) as SquashedPage
    await linkNoreplyUsers(Object.values(data?.repository ?? {}).flatMap(pull => (pull?.commits?.nodes ?? []).flatMap(item => commitActors(item?.commit))), token, fetchImpl)
    for (const [at, { commit, number }] of batch.entries()) {
      const node = data?.repository?.[`p${at}`]
      if (!node) continue
      const own = (node.commits?.nodes ?? []).flatMap(item => graphCommit(item?.commit) ?? [])
      const head = typeof node.headRefOid === 'string' && SHA.test(node.headRefOid) ? node.headRefOid : own.at(-1)?.sha
      // Fast-forwarded (its last commit the merge's own) or rebased (its commits
      // copied onto the branch, matched by subject along first parents).
      const below = [commit]
      for (let next = listed.get(commit.parents[0] ?? ''); next && below.length < own.length; next = listed.get(next.parents[0] ?? '')) below.push(next)
      const rebased = own.length > 1 && own.toReversed().slice(0, below.length).every((item, step) => below[step]!.subject === item.subject)
      // Copies so far, but not all listed yet: decided once they are.
      if (rebased && below.length < own.length) continue
      const squashed = head !== undefined && head !== commit.sha && own.length > 0 && !own.some(item => item.sha === commit.sha) && !rebased
      await squashes.write(commit.sha, squashed ? { merge: commit.sha, number, head, commits: own, more: Number(node.commits?.totalCount) > own.length } : null)
    }
  })
}
