// The code viewer's History tab (GET /api/admin/repositories/history), as `git log
// --oneline --decorate --graph` draws it: REST pages for any reader, or `--all` with
// GraphQL (a token). Pages are kept by their first commit, whose history never changes.
import { type AgentSignals, agentSignals } from '../common/managed/agent-tasks.ts'
import { githubAgent } from '../common/managed/github-agents.ts'
import { AGENT_MARKS_READ, APP_AGENTS } from './app-agents.ts'
import { type CommitFacts, MAX_COAUTHORS, type Maker, coauthorFacts, coauthorTrailers } from './commit-coauthors.ts'
import { GithubApiError } from './github-errors.ts'
import { type GraphActor, accountOf, commitAccount, linkNoreplyUsers } from './github-accounts.ts'
import { repositoryGraphql } from './github-graphql.ts'
import { githubJson, repoApi } from './github-requests.ts'
import { MAX_NAME, isId, isSha, nameOf, refCommits, timeOf } from './github-values.ts'
import { alone, inTurns } from './queue.ts'

export const HISTORY_PAGE = 100
// The deepest page read, as far as Older commits goes.
export const MAX_HISTORY_PAGE = 100
// `--all`: the branches most recently committed to, the latest commits of each,
// and the latest tags.
export const ALL_BRANCHES = 25
const MAX_HEAD_PAGES = 50
const ALL_DEPTH = 100
const ALL_TAGS = 100
const REF_TIPS = 100
const MAX_PARENTS = 8
const MAX_SUBJECT = 1000

// Optional fields are absent from pages kept before they were read. Lines and
// author time (`authorZone`: minutes east of UTC) are GraphQL's, null from REST.
// What is an agent's is worked out per answer (historyMarks), never kept.
export interface HistoryCommit extends CommitFacts { sha: string; parents: string[]; subject: string; committedAt: number | null; additions?: number | null
  deletions?: number | null; authoredAt?: number | null; authorZone?: number | null; marks?: AgentSignals; marked?: number }
interface HistoryRef { name: string; sha: string }

// The address Claude's own commits are authored with.
const CLAUDE_EMAIL = 'noreply@anthropic.com'

const marking = (marks: AgentSignals) => marks.claude || marks.codex || marks.agents.length > 0 || marks.sessions.length > 0 || marks.tasks.length > 0

// Null for a message no agent marked.
export function messageMarks(message: unknown): AgentSignals | null {
  const marks = agentSignals([message], APP_AGENTS)
  return marking(marks) ? marks : null
}

// Its message's marks, plus its author: an app agent's account, by the agents
// the app knows now, or Claude's address; null for one none marked.
export function commitMarks(marks: AgentSignals | null | undefined, { email, account }: Maker): AgentSignals | null {
  const authored = account.login !== null && account.id !== null ? githubAgent(account.login, account.id) : null
  const all = { sessions: marks?.sessions ?? [], tasks: marks?.tasks ?? [], claude: (marks?.claude ?? false) || email === CLAUDE_EMAIL, codex: marks?.codex ?? false,
    agents: APP_AGENTS.flatMap(({ id }) => marks?.agents.includes(id) || authored === id ? [id] : []) }
  return marking(all) ? all : null
}
export const historyMarks = (commit: HistoryCommit) => commitMarks(commit.marks,
  { name: commit.authorName, email: commit.authorEmail, account: { login: commit.authorLogin, id: commit.authorId ?? null } })

const lineCount = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : null
// The minutes east of UTC an ISO 8601 time is given in: `Z` none.
const zoneOf = (value: unknown) => {
  const zone = typeof value === 'string' ? /(?:Z|([+-])(\d{2}):?(\d{2}))$/u.exec(value) : null
  if (!zone) return null
  return zone[1] ? (zone[1] === '-' ? -1 : 1) * (Number(zone[2]) * 60 + Number(zone[3])) : 0
}

// Null for one GitHub names no commit id for. `stats` (GraphQL's) give its lines
// and author time; `listed`, its co-authors as GraphQL lists them.
function historyCommit(sha: unknown, parents: unknown[], message: unknown, author: Maker, committedAt: unknown,
  stats: { additions?: unknown; deletions?: unknown; authoredAt?: unknown } | null = null, listed: Maker[] | null = null): HistoryCommit | null {
  if (!isSha(sha)) return null
  const lines = stats ? { additions: lineCount(stats.additions), deletions: lineCount(stats.deletions), authoredAt: timeOf(stats.authoredAt),
    authorZone: zoneOf(stats.authoredAt) } : { additions: null, deletions: null, authoredAt: null, authorZone: null }
  const marks = messageMarks(message)
  return {
    sha,
    parents: parents.filter(isSha).slice(0, MAX_PARENTS),
    subject: typeof message === 'string' ? message.replaceAll('\r\n', '\n').split('\n', 1)[0]!.trim().slice(0, MAX_SUBJECT) : '',
    authorName: nameOf(author.name),
    authorEmail: nameOf(author.email),
    authorLogin: author.account.login,
    authorId: author.account.id,
    ...coauthorFacts(message, listed),
    committedAt: timeOf(committedAt),
    ...lines,
    ...marks ? { marks } : {},
    marked: AGENT_MARKS_READ,
  }
}

type RestCommit = { sha?: unknown; parents?: { sha?: unknown }[]; author?: { login?: unknown; id?: unknown } | null
  commit?: { message?: unknown; author?: { name?: unknown; email?: unknown } | null; committer?: { date?: unknown } | null } }
// Its co-authors (`listed`) by its trailers, with the accounts of their addresses.
const restCommit = (item: RestCommit, listed: Maker[] | null = null) => historyCommit(item?.sha, Array.isArray(item?.parents) ? item.parents.map(parent => parent?.sha) : [],
  item?.commit?.message, { name: item?.commit?.author?.name, email: item?.commit?.author?.email, account: accountOf(item?.author) }, item?.commit?.committer?.date,
  null, listed)

// GitHub links each author to its account; with a token, co-authors by GitHub's
// older no-reply address too (linkNoreplyUsers).
export async function repositoryHistory(fullName: string, token: string | null, commit: string, path: string, page: number, fetchImpl: typeof fetch = globalThis.fetch) {
  const params = new URLSearchParams({ sha: commit, per_page: String(HISTORY_PAGE), page: String(page), ...path ? { path } : {} })
  const data = await githubJson(`${repoApi(fullName)}/commits?${params}`, token, fetchImpl)
  if (!Array.isArray(data)) throw new GithubApiError(502, 'github-malformed')
  const items = data as RestCommit[]
  const trailers = items.map(item => coauthorTrailers(item?.commit?.message).map(({ name, email }): GraphActor & { name: string } => ({ name, email, user: null })))
  if (token) await linkNoreplyUsers(trailers.flat(), token, fetchImpl)
  return { commits: items.flatMap((item, at) => restCommit(item, token ? trailers[at]!.map(actor => ({ name: actor.name, email: actor.email, account: commitAccount(actor) })) : null) ?? []),
    more: data.length >= HISTORY_PAGE && page < MAX_HISTORY_PAGE }
}

// The latest commit on `branch` ('' for GitHub's default) that changes `path`
// ('' for any), as a team's Repositories tab shows it; null where none does, as
// in an empty repository, which GitHub answers 409.
export async function repositoryLastCommit(fullName: string, token: string | null, branch: string, path: string,
  fetchImpl: typeof fetch = globalThis.fetch): Promise<HistoryCommit | null> {
  const params = new URLSearchParams({ per_page: '1', ...branch ? { sha: branch } : {}, ...path ? { path } : {} })
  let data: unknown
  try { data = await githubJson(`${repoApi(fullName)}/commits?${params}`, token, fetchImpl) } catch (err) {
    if (err instanceof GithubApiError && err.message === 'github-status-409') return null
    throw err
  }
  if (!Array.isArray(data)) throw new GithubApiError(502, 'github-malformed')
  if (data.length === 0) return null
  return restCommit(data[0] as RestCommit) ?? (() => { throw new GithubApiError(502, 'github-malformed') })()
}

// The commits the repository's branches and tags point at, as GitHub's
// first page of each lists them, to name commits by.
export async function repositoryRefTips(fullName: string, token: string | null, fetchImpl: typeof fetch = globalThis.fetch) {
  const tips = (list: unknown): HistoryRef[] => Array.isArray(list) ? refCommits(list).map(({ name, sha }) => ({ name: name.slice(0, MAX_NAME), sha })) : []
  const [branches, tags] = await Promise.all(['branches', 'tags'].map(kind => githubJson(`${repoApi(fullName)}/${kind}?per_page=${REF_TIPS}`, token, fetchImpl)))
  return { branches: tips(branches), tags: tips(tags) }
}

// A commit's author and those GitHub lists beside it.
export const commitActors = (node: GraphCommit | null | undefined) => [node?.author, ...node?.authors?.nodes ?? []]

// A tag's target, an annotated tag's own target in turn, through as many as
// MAX_TAG_DEPTH annotated tags, each object's type naming what it is.
const MAX_TAG_DEPTH = 4
const tagTarget = (tags: number): string => `target { __typename oid${tags > 0 ? ` ... on Tag { ${tagTarget(tags - 1)} }` : ''} }`

// The branches' tips, a page at a time, each with its commit's date (GitHub
// orders heads by name alone), and, on the first page, the default branch's
// tip, wherever its name sorts, and the latest tags.
const HEADS_QUERY = `query($owner: String!, $name: String!, $after: String, $tags: Int!, $first: Boolean!) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef { name target { oid ... on Commit { committedDate } } }
    branches: refs(refPrefix: "refs/heads/", first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes { name target { oid ... on Commit { committedDate } } }
    }
    tags: refs(refPrefix: "refs/tags/", first: $tags, orderBy: { field: TAG_COMMIT_DATE, direction: DESC }) @include(if: $first) {
      nodes { name ${tagTarget(MAX_TAG_DEPTH)} }
    }
  }
}`

// As many commits as gluing kept pages on goes to, in as many rounds of
// looking them up, each looking up as many commits as tops.
export const HISTORY_GLUED = 2000
const MAX_GLUE_ROUNDS = 20
const GLUE_LOOKUP = 50

// Pages kept by the commit they start at (their top).
export interface HistoryPages {
  read(tops: string[]): Promise<Map<string, HistoryCommit[]>>
  // The pages kept of `first`; where none is, those of `then`, in one read
  // (`first` whether they are `first`'s). Without it, both are read together.
  readFirst?(first: string[], then: string[]): Promise<{ first: boolean; pages: Map<string, HistoryCommit[]> }>
  write(top: string, commits: HistoryCommit[]): Promise<void>
}

// What a commit is read by in GraphQL.
export const COMMIT_FRAGMENT = `fragment historyCommit on Commit { oid message committedDate additions deletions author { name email date user { login databaseId } }
  authors(first: ${MAX_COAUTHORS + 1}) { nodes { name email user { login databaseId } } } parents(first: ${MAX_PARENTS}) { nodes { oid } } }`
// A query's variables `$<prefix><n>` of `type`, as many as `count`.
export const variablesOf = (prefix: string, count: number, type: string) => Array.from({ length: count }, (_, at) => `$${prefix}${at}: ${type}`).join(', ')
// A query of commits by their ids, `$o<n>` the `n`th's (commitIds), each read
// by `fields`, `<alias><n>` the `n`th.
export const commitsQuery = (count: number, alias: string, fields: string) => `query($owner: String!, $name: String!, ${variablesOf('o', count, 'GitObjectID!')}) {
  repository(owner: $owner, name: $name) {
    ${Array.from({ length: count }, (_, at) => `${alias}${at}: object(oid: $o${at}) { ... on Commit { ${fields} } }`).join('\n    ')}
  }
}`
// Its variables of `shas`: `$o<n>` the `n`th of them.
export const commitIds = (shas: string[]) => Object.fromEntries(shas.map((sha, at) => [`o${at}`, sha]))

// The latest commits of each tip, by its id, `b<n>` the `n`th's.
const historiesQuery = (count: number, depth = ALL_DEPTH) => `${commitsQuery(count, 'b', `history(first: ${depth}) { pageInfo { hasNextPage } nodes { ...historyCommit } }`)}
${COMMIT_FRAGMENT}`

export type GraphCommit = { oid?: unknown; message?: unknown; committedDate?: unknown; additions?: unknown; deletions?: unknown
  author?: ({ name?: unknown; date?: unknown } & GraphActor) | null; authors?: { nodes?: (({ name?: unknown } & GraphActor) | null)[] } | null
  parents?: { nodes?: { oid?: unknown }[] } }
type GraphTarget = { __typename?: unknown; oid?: unknown; committedDate?: unknown; target?: GraphTarget | null }
type GraphRef = { name?: unknown; target?: GraphTarget | null }
type HeadsPage = { defaultBranchRef?: GraphRef | null; branches?: Connection<GraphRef>; tags?: { nodes?: GraphRef[] } }
type Histories = Record<string, { history?: { pageInfo?: { hasNextPage?: unknown }; nodes?: GraphCommit[] } } | null>

export type Connection<T> = { pageInfo?: { hasNextPage?: unknown; endCursor?: unknown }; nodes?: (T | null)[] }
export const nextCursor = (page: { hasNextPage?: unknown; endCursor?: unknown } | null | undefined) =>
  page?.hasNextPage === true && typeof page.endCursor === 'string' ? page.endCursor : null

// `cut` where branches past MAX_HEAD_PAGES are left out. `cursors` is where its pages ended: from those
// of the read before (`was`) they are read at once, each taken only where the page before it ended
// there again, the rest read one after another.
async function repositoryHeads(fullName: string, token: string, was: string[], fetchImpl: typeof fetch) {
  const heads: (HistoryRef & { at: number | null })[] = []
  const cursors: string[] = []
  const ask = (after: string | null) => repositoryGraphql<HeadsPage>(fullName, HEADS_QUERY, { after, tags: ALL_TAGS, first: after === null }, token, fetchImpl)
  let first: HeadsPage | null = null
  let after: string | null = null
  let ahead = true
  const inTurn = inTurns(PAGES_PARALLEL)
  const pages = new Map([null, ...was.slice(0, MAX_HEAD_PAGES - 1)].map(from => [from, alone(inTurn(() => ahead ? ask(from) : Promise.resolve(null)))]))
  try {
    for (let page = 0; page < MAX_HEAD_PAGES; page++) {
      const read: ReturnType<typeof ask> | undefined = ahead ? pages.get(after) : undefined
      ahead = read !== undefined
      const repository = await (read ?? ask(after))
      if (!repository) throw new GithubApiError(404, 'github-not-found')
      first ??= repository
      for (const ref of repository.branches?.nodes ?? []) {
        const sha = ref?.target?.oid
        if (typeof ref?.name === 'string' && ref.name && isSha(sha)) heads.push({ name: ref.name.slice(0, MAX_NAME), sha, at: timeOf(ref.target?.committedDate) })
      }
      after = nextCursor(repository.branches?.pageInfo)
      if (after === null) return { heads, repository: first, cut: false, cursors }
      cursors.push(after)
    }
    return { heads, repository: first, cut: true, cursors }
  } finally { ahead = false }
}

// Histories read in a GraphQL query, and queries at once: each counts its
// commits' lines, which GitHub works out as it answers, stopping a query
// past ten seconds.
export const PAGES_PER_QUERY = 5
export const PAGES_PARALLEL = 5

// Each page is kept as it is read, so those read stay kept where another fails.
async function readPages(fullName: string, token: string | null, tops: string[], fetchImpl: typeof fetch,
  keep: (top: string, commits: HistoryCommit[]) => Promise<void>) {
  const read = new Map<string, HistoryCommit[]>()
  const got = (top: string, commits: HistoryCommit[]) => { read.set(top, commits); return keep(top, commits) }
  if (!token) {
    await Promise.all(tops.map(async top => got(top, (await repositoryHistory(fullName, null, top, '', 1, fetchImpl)).commits)))
    return read
  }
  await inBatches(tops, PAGES_PER_QUERY, PAGES_PARALLEL, async batch => {
    const ask = (depth: number) => repositoryGraphql<Histories>(fullName, historiesQuery(batch.length, depth), commitIds(batch), token, fetchImpl)
    const repository = batch.length === 1 ? await shorter(ask) : await ask(ALL_DEPTH)
    const nodes = batch.map((_, at) => repository?.[`b${at}`]?.history?.nodes ?? [])
    await linkNoreplyUsers(nodes.flat().flatMap(commitActors), token, fetchImpl)
    await Promise.all(batch.map((top, at) => got(top, nodes[at]!.flatMap(node => graphCommit(node) ?? []))))
  })
  return read
}

// Its authors past the first, the git author, GitHub lists from its
// `Co-authored-by:` trailers.
export const graphCommit = (node: GraphCommit | null | undefined) => historyCommit(node?.oid, (node?.parents?.nodes ?? []).map(parent => parent?.oid),
  node?.message, { name: node?.author?.name, email: node?.author?.email, account: commitAccount(node?.author) }, node?.committedDate,
  { additions: node?.additions, deletions: node?.deletions, authoredAt: node?.author?.date },
  Array.isArray(node?.authors?.nodes) ? node.authors.nodes.slice(1).map(actor => ({ name: actor?.name, email: actor?.email, account: commitAccount(actor) })) : null)

// A page from each of `starts` (kept, else read and kept), listed whole, then
// kept pages glued on at unlisted parents, or else at listed commits oldest first
// (where each goes on furthest), until `most` are listed.
export async function historyFrom(fullName: string, token: string | null, starts: string[], pages: HistoryPages, fetchImpl: typeof fetch = globalThis.fetch,
  most = HISTORY_GLUED) {
  const kept = await pages.read(starts)
  const unread = starts.filter(top => !kept.has(top))
  // Kept only as GitHub listed it from its top: none for a commit it named nothing of.
  const keep = (top: string, commits: HistoryCommit[]) => commits[0]?.sha === top ? pages.write(top, commits) : Promise.resolve()
  const read = unread.length > 0 ? await readPages(fullName, token, unread, fetchImpl, keep) : new Map<string, HistoryCommit[]>()
  const listed = new Map<string, HistoryCommit>()
  const add = (commits: HistoryCommit[]) => { for (const commit of commits) if (!listed.has(commit.sha)) listed.set(commit.sha, commit) }
  for (const top of starts) add(kept.get(top) ?? read.get(top) ?? [])
  const looked = new Set(starts)
  for (let round = 0; round < MAX_GLUE_ROUNDS && listed.size < most; round++) {
    const parents = [...new Set([...listed.values()].flatMap(commit => commit.parents.filter(parent => !listed.has(parent) && !looked.has(parent))))].slice(0, GLUE_LOOKUP)
    const within = [...listed.keys()].toReversed().filter(sha => !looked.has(sha)).slice(0, GLUE_LOOKUP)
    if (parents.length === 0 && within.length === 0) break
    // Without readFirst, GLUE_LOOKUP of both at once, the parents first.
    const asked = pages.readFirst ? null : [...parents, ...within].slice(0, GLUE_LOOKUP)
    let { first, pages: glued } = asked ? { first: false, pages: await pages.read(asked) } : await pages.readFirst!(parents, within)
    // A parent with no page kept, or none readable (one GitHub's REST API
    // listed, read with GraphQL), its line going on only by a page at a
    // commit listed: those read too, apart, the others' lines notwithstanding.
    if (first && glued.size < parents.length && within.length > 0) {
      glued = new Map([...glued, ...await pages.read(within)])
      first = false
    }
    // Those at commits listed, unread where a parent's answered, are looked up again.
    for (const sha of asked ?? (first ? parents : [...parents, ...within])) looked.add(sha)
    for (const commit of [...glued.values()].flat()) {
      if (listed.size >= most) break
      if (!listed.has(commit.sha)) listed.set(commit.sha, commit)
    }
  }
  const commits = [...listed.values()]
  return { commits, more: commits.some(commit => commit.parents.some(parent => !listed.has(parent))), read: unread.length }
}

// `cursors` is for the next read of them, absent from those kept before it was.
export type AllHeads = { heads: (HistoryRef & { at: number | null })[]; defaultBranch: string | null; tags: HistoryRef[]; cut: boolean; cursors?: string[] }

// `--all`'s branches, the default one among them wherever its name sorts, and
// the latest tags, each by the commit it tags.
export async function repositoryAllHeads(fullName: string, token: string, was: AllHeads | null = null, fetchImpl: typeof fetch = globalThis.fetch): Promise<AllHeads> {
  const { heads, repository, cut, cursors } = await repositoryHeads(fullName, token, was?.cursors ?? [], fetchImpl)
  const defaultBranch = nameOf(repository?.defaultBranchRef?.name)
  // The default branch, where its name sorts past the heads read.
  const defaultTip = repository?.defaultBranchRef?.target?.oid
  if (defaultBranch && isSha(defaultTip) && !heads.some(head => head.name === defaultBranch)) {
    heads.push({ name: defaultBranch, sha: defaultTip, at: timeOf(repository?.defaultBranchRef?.target?.committedDate) })
  }
  // A tag by the commit it tags, through the annotated tags between; one
  // ending at no commit names none.
  const tags = (repository?.tags?.nodes ?? []).flatMap(ref => {
    let target = ref?.target
    while (target?.__typename === 'Tag') target = target.target
    const sha = target?.__typename === 'Commit' ? target.oid : null
    return typeof ref?.name === 'string' && isSha(sha) ? [{ name: ref.name.slice(0, MAX_NAME), sha }] : []
  })
  return { heads, defaultBranch, tags, cut, cursors }
}

const newestFirst = ({ heads, defaultBranch }: AllHeads) =>
  heads.toSorted((a, b) => Number(b.name === defaultBranch) - Number(a.name === defaultBranch) || (b.at ?? 0) - (a.at ?? 0))
// The latest commits of the default and most recently committed to branches, which `--all` lists from.
export const allStarts = (all: AllHeads) => [...new Set(newestFirst(all).slice(0, ALL_BRANCHES).map(head => head.sha))]
export const repositoryAllHistory = async (fullName: string, token: string, all: AllHeads, pages: HistoryPages, fetchImpl: typeof fetch = globalThis.fetch) =>
  allListed(all, (await historyFrom(fullName, token, allStarts(all), pages, fetchImpl)).commits)
// `--all`, its `commits` listed from allStarts; `unread` the branches left, newest first, where reading on goes.
export function allListed(all: AllHeads, commits: HistoryCommit[]) {
  const { heads, defaultBranch, tags, cut } = all
  const listed = new Set(commits.map(commit => commit.sha))
  const more = cut || heads.length > ALL_BRANCHES || commits.some(commit => commit.parents.some(parent => !listed.has(parent)))
  // Every branch naming a commit listed, those not read among them.
  const branches = heads.flatMap(({ name: branch, sha }) => listed.has(sha) ? [{ name: branch, sha }] : [])
  const unread = newestFirst(all).slice(ALL_BRANCHES).filter(head => !listed.has(head.sha))
  return { commits, branches, tags, defaultBranch, unread, cut, more }
}

const chunked = <T>(items: T[], size: number) => Array.from({ length: Math.ceil(items.length / size) }, (_, at) => items.slice(at * size, (at + 1) * size))
// GitHub stopping a query past its time: in its answer's errors, or as a 502
// or 504 of its own.
const SLOW = new Set(['github-timeout', 'github-status-502', 'github-status-504'])
// A page GitHub stops past its time even alone is asked shallower in turn:
// counting a commit's lines is what takes long, as for one changing many large files.
const SHORTER_PAGES = [50, 20, 5, 1]
// Asks for each of `sizes` in turn while GitHub fails with a code of `slow`.
export async function shorter<T>(ask: (size: number) => Promise<T>, sizes = [ALL_DEPTH, ...SHORTER_PAGES], slow: ReadonlySet<string> = SLOW): Promise<T> {
  try {
    return await ask(sizes[0]!)
  } catch (err) {
    if (sizes.length === 1 || !(err instanceof GithubApiError && slow.has(err.message))) throw err
    return await shorter(ask, sizes.slice(1), slow)
  }
}

// A batch GitHub stops past its time is run again in halves (2 × `parallel`
// halvings at most), so one too slow fails alone. After a failure none more is
// run, and those running finish first, so what they read is kept.
export async function inBatches<T>(items: T[], size: number, parallel: number, run: (batch: T[]) => Promise<void>) {
  const failed: unknown[] = []
  const inTurn = inTurns(parallel)
  let halved = 0
  const attempt = async (batch: T[]): Promise<void> => {
    const halve = await inTurn(async () => {
      try {
        if (failed.length === 0) await run(batch)
        return false
      } catch (err) {
        if (batch.length === 1 || halved >= 2 * parallel || !(err instanceof GithubApiError && SLOW.has(err.message))) { failed.push(err); return false }
        halved++
        return true
      }
    })
    if (!halve) return
    const half = Math.ceil(batch.length / 2)
    await Promise.all([attempt(batch.slice(0, half)), attempt(batch.slice(half))])
  }
  await Promise.all(chunked(items, size).map(attempt))
  if (failed.length > 0) throw failed[0]
}

// The open pull requests most recently updated, each by the commit its head
// is at, to name commits by.
const OPEN_PULLS = 100
const OPEN_PULLS_QUERY = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: ${OPEN_PULLS}, orderBy: { field: UPDATED_AT, direction: DESC }) { nodes { number headRefOid } }
  }
}`
export async function openPullHeads(fullName: string, token: string, fetchImpl: typeof fetch = globalThis.fetch) {
  const repository = await repositoryGraphql<{ pullRequests?: { nodes?: ({ number?: unknown; headRefOid?: unknown } | null)[] } }>(fullName, OPEN_PULLS_QUERY, {}, token, fetchImpl)
  return { pulls: (repository?.pullRequests?.nodes ?? []).flatMap(node => isId(node?.number) && isSha(node.headRefOid) ? [{ number: node.number, sha: node.headRefOid }] : []) }
}

// Where `--all` reads on from, as a request names them (`from`): as many
// commit ids, each once, as branches are read at first; null for none, or
// for one that isn't a commit id.
export function historyStarts(from: string): string[] | null {
  const starts = [...new Set(from.split(','))]
  return starts.length <= ALL_BRANCHES && starts.every(isSha) ? starts : null
}
