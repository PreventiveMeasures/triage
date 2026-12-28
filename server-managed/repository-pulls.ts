// A repository's pull requests and issues updated since the Pulse's year start,
// newest first, kept once for the Pulse and the Agents tab (http.ts keptList); a
// few queries an answer, the rest read by the next.
import { type AgentIssue, type AgentPull, labelAgents } from '../common/managed/agent-tasks.ts'
import { GITHUB_AGENTS, agentOperated } from '../common/managed/github-agents.ts'
import { AGENT_BRANCH_PREFIXES } from './app-agents.ts'
import { AGENT_ISSUE_FIELDS, AGENT_PULL_FIELDS, type IssueNode, type PullNode, issue, pull } from './repository-agents.ts'
import { GithubApiError, refusedRead } from './github-errors.ts'
import { repositoryGraphql } from './github-graphql.ts'
import { count, isSha, timeOf } from './github-values.ts'
import { type Updated, listPages } from './list-pages.ts'
import type { Connection } from './repository-history.ts'
import { ISSUE_REASONS, type IssueReason } from './repository-issues.ts'

// Bump when what a page reads, or how a row is told, changes: kept lists are
// then read again (http.ts keptList).
export const PULLS_READ_VERSION = 2
export const ISSUES_LIST_READ_VERSION = 1
// Those updated since the newest read, few as they mostly are, are topped up
// TOP_UP_PAGE first (GitHub reads on from a page's end, whatever its size).
const LIST_PAGE = 100
const TOP_UP_PAGE = 10
const LIST_QUERIES = 5
// Pages read at once, fewer once LIST_LONG are read, as GitHub limits how long it
// works for an account each minute.
const LIST_PARALLEL = 5
const LIST_LONG = 1500
const LIST_LONG_PARALLEL = 2
const MERGED_COMMITS = 100
const LABEL_AGENTS = Object.keys(GITHUB_AGENTS)

// `bot`: a GitHub App's bot opened it (GraphQL names one by its app's login alone).
export type KeptPull = AgentPull & { bot?: true; merged?: Merged }
// `own`: an agent's commits where merged with a merge commit, which a year counts
// none of. `subjects`: for a possible rebase, its non-empty commits' subjects,
// oldest first (agent-merges.ts agentCommits), `more` where it had more.
export interface Merged { sha: string; at: number; agent: boolean; own?: string[]; subjects?: string[]; more?: number }
export type KeptIssue = AgentIssue & { bot?: true; closedAt: number | null; reason: IssueReason | null }
// `through`: when the newest read was updated (null till all are read once);
// `reach`: the oldest update read where reading stopped short of `since`, and
// `below` the cursor it stopped at; `next`: a read not finished, going on
// `after` a cursor down to `stop`; `newest`: when reading the newest began.
export interface Listed<Row> { rows: Row[]; since: number; through: number | null; reach?: number; below?: string; all?: true; newest?: number
  next: { after: string; from: number; stop: number; read: number; to?: number } | null }
export type PullList = Listed<KeptPull>
export type IssueList = Listed<KeptIssue>

const listQuery = (connection: 'pullRequests' | 'issues', fields: string) => `query($owner: String!, $name: String!, $after: String, $first: Int!) {
  repository(owner: $owner, name: $name) {
    ${connection}(first: $first, after: $after, orderBy: { field: UPDATED_AT, direction: DESC }) {
      pageInfo { hasNextPage endCursor }
      nodes { ${fields} }
    }
  }
}`
const PULLS_QUERY = listQuery('pullRequests', `${AGENT_PULL_FIELDS} mergedAt mergeCommit { oid parents { totalCount } }
        commits(last: ${MERGED_COMMITS}) { totalCount nodes { commit { oid messageHeadline changedFilesIfAvailable } } }`)
type MergedNode = PullNode & { mergedAt?: unknown; mergeCommit?: { oid?: unknown; message?: unknown; parents?: { totalCount?: unknown } | null } | null
  author?: PullNode['author'] & { __typename?: unknown }
  commits?: { totalCount?: unknown; nodes?: ({ commit?: { oid?: unknown; messageHeadline?: unknown; changedFilesIfAvailable?: unknown } | null } | null)[] } | null }
const ISSUES_QUERY = listQuery('issues', `${AGENT_ISSUE_FIELDS} stateReason closedAt`)
type ClosedNode = IssueNode & { stateReason?: unknown; closedAt?: unknown; author?: IssueNode['author'] & { __typename?: unknown } }
const botOf = (author: { __typename?: unknown } | null | undefined) => author?.__typename === 'Bot' ? { bot: true as const } : {}

const agentBranch = (name: unknown) => typeof name === 'string' && AGENT_BRANCH_PREFIXES.some(prefix => name.startsWith(prefix))
// An agent committing as whoever ran it leaves no mark on its commits: its
// branch, a label, or its author (an agent-operated account or a bot) tells it.
const agentPull = ({ headRefName, labels, author }: MergedNode) => agentBranch(headRefName)
  || labelAgents((labels?.nodes ?? []).map(label => label?.name), LABEL_AGENTS).length > 0 || author?.__typename === 'Bot'
  || agentOperated(typeof author?.login === 'string' ? author.login : null, Number.isSafeInteger(author?.databaseId) ? author!.databaseId as number : null)

function mergedOf(node: MergedNode): Merged | null {
  const [at, sha] = [timeOf(node.mergedAt), node.mergeCommit?.oid]
  if (at === null || !isSha(sha)) return null
  const commits = (node.commits?.nodes ?? []).map(item => item?.commit)
  const merging = count(node.mergeCommit?.parents?.totalCount) > 1
  const copied = commits.filter(commit => commit?.changedFilesIfAvailable !== 0)
  // Of one of more commits than its latest read, how many more it had.
  const more = Math.max(0, count(node.commits?.totalCount) - commits.length)
  const subjects = !merging && (copied.length > 1 || more > 0) && copied.length > 0 && copied.every(commit => typeof commit?.messageHeadline === 'string')
    ? copied.map(commit => commit!.messageHeadline as string) : null
  const agent = agentPull(node)
  const own = agent && merging ? commits.flatMap(commit => isSha(commit?.oid) ? [commit.oid] : []) : []
  return { sha, at, agent, ...own.length > 0 ? { own } : {}, ...subjects ? { subjects, ...more > 0 ? { more } : {} } : {} }
}

function closedOf(node: ClosedNode): KeptIssue | null {
  const row = issue(node)
  return row ? { ...row, ...botOf(node.author), closedAt: timeOf(node.closedAt), reason: ISSUE_REASONS[String(node.stateReason)] ?? null } : null
}

const newestFirst = (a: { number: number; updatedAt: number | null }, b: { number: number; updatedAt: number | null }) =>
  (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || b.number - a.number

// `starts`: where each page starts, by the last before it.
interface ListSpec<Node, Row> { query: string; starts: string; connection: 'pullRequests' | 'issues'; row(node: Node): Row | null }
const STARTS = 'number updatedAt'
const PULLS: ListSpec<MergedNode, KeptPull> = { query: PULLS_QUERY, starts: listQuery('pullRequests', STARTS), connection: 'pullRequests', row: node => {
  const row = pull(node)
  const merged = mergedOf(node)
  return row ? { ...row, ...botOf(node.author), ...merged ? { merged } : {} } : null
} }
const ISSUES: ListSpec<ClosedNode, KeptIssue> = { query: ISSUES_QUERY, starts: listQuery('issues', STARTS), connection: 'issues', row: closedOf }

export const readPulls = (fullName: string, token: string, since: number, kept: PullList | null, fetchImpl: typeof fetch = globalThis.fetch, need = since, topped = false) =>
  readList(PULLS, fullName, token, since, kept, fetchImpl, need, topped)
export const readIssues = (fullName: string, token: string, since: number, kept: IssueList | null, fetchImpl: typeof fetch = globalThis.fetch, need = since, topped = false) =>
  readList(ISSUES, fullName, token, since, kept, fetchImpl, need, topped)

const failed = (err: unknown) => err instanceof GithubApiError && !refusedRead(err)

// One left unfinished on its way to the year's start, as one read as far back as
// it got.
function stopped<L extends Listed<unknown>>(list: L): L {
  const { next, since } = list
  return next?.to === undefined || next.stop > since ? list : { ...list, through: next.from, reach: next.to, below: next.after, next: null }
}

// Reads on from `kept`, newest first (merging or closing updates one), until one
// updated before `stop`, LIST_QUERIES an answer, or, reading to the year's start,
// until all since `need` are read; a list kept short of a further `need` is read
// on from where it stopped, those updated since read first, or, where it kept no
// cursor, from the newest.
// Once a page of the year is read, one GitHub fails, but not refuses, ends the
// answer: the next goes on from there. Of those updated since the newest read none
// is kept then, as going on later would tell them without those updated meanwhile.
async function readList<Node extends Updated, Row extends { number: number; updatedAt: number | null }>(spec: ListSpec<Node, Row>,
  fullName: string, token: string, since: number, given: Listed<Row> | null, fetchImpl: typeof fetch, need: number, topped = false): Promise<Listed<Row>> {
  const kept = given && !topped ? stopped(given) : given
  // On from where it stopped, once those updated since are read (`topped`).
  if (kept?.below !== undefined && !kept.next && kept.through !== null && kept.reach !== undefined && kept.reach > need) {
    const list = topped ? kept : await readList(spec, fullName, token, since, kept, fetchImpl, kept.reach)
    if (list.next || list.below === undefined || list.reach === undefined) return list
    const next = { after: list.below, from: list.through!, stop: since, read: list.rows.length, to: list.reach }
    const on = { rows: list.rows, since, through: list.through, next }
    try { return await readList(spec, fullName, token, since, on, fetchImpl, need, true) } catch (err) {
      if (topped || !failed(err)) throw err
      return on
    }
  }
  const rows = new Map((kept?.rows ?? []).filter(item => (item.updatedAt ?? 0) >= since).map(item => [item.number, item]))
  // Every one read, as long as none was forgotten, the year begun since.
  const whole = kept?.all === true && rows.size === kept.rows.length
  const further = !kept?.next && kept?.reach !== undefined && kept.reach > need
  const stop = kept?.next?.stop ?? (further ? since : Math.max(since, kept?.through ?? since))
  // Those updated since the newest read are read whole, wherever `need` is: left
  // short of it, those read before would no longer follow them.
  const back = stop > since ? stop : Math.max(since, need)
  const result = (through: number | null, next: Listed<Row>['next'], reach: number | undefined, all = whole, below = kept?.below): Listed<Row> => ({
    rows: [...rows.values()].toSorted(newestFirst), since, through, ...reach === undefined ? {} : { reach, ...below === undefined ? {} : { below } },
    ...all ? { all: true as const } : {}, next })
  // A read of those updated since the newest read alone.
  const topping = !kept?.next && !further && kept?.through !== null && kept?.through !== undefined
  let { after = null, from = null, read = 0, to = null }: { after?: string | null; from?: number | null; read?: number; to?: number | null } = kept?.next ?? {}
  const start = after
  const asking = <T>(query: string) => async (cursor: string | null, first: number) =>
    (await repositoryGraphql<Record<string, Connection<T> | null>>(fullName, query, { after: cursor, first }, token, fetchImpl))?.[spec.connection]
  // Where a page is all that is wanted, none is read ahead.
  const pages = listPages(asking<Node>(spec.query), back < (to ?? Number.POSITIVE_INFINITY) ? asking<Updated>(spec.starts) : null, { after, pages: LIST_QUERIES,
    size: LIST_PAGE, first: topping ? TOP_UP_PAGE : LIST_PAGE, until: back, parallel: read < LIST_LONG ? LIST_PARALLEL : LIST_LONG_PARALLEL })
  try {
    for await (const { nodes, cursor } of pages) {
      const end = cursor === null
      let crossed = false
      for (const node of nodes) {
        const updated = timeOf(node?.updatedAt)
        if (!node || updated === null) continue
        if (updated < stop) { crossed = true; break }
        from ??= updated
        to = updated
        read++
        const row = spec.row(node)
        if (row) rows.set(row.number, row)
      }
      // Read as far back as it reads to: the year's start, every one since
      // read; else as far as those read before reached. Read to the last
      // the repository has, every one of them.
      if (crossed || end) return result(from ?? stop, null, stop > since ? kept?.reach : undefined, (end && !crossed) || (whole && stop > since))
      after = cursor
      // Read as far back as `need`: finished, so far back, those updated
      // since read by the next as ever.
      if (back > since && to !== null && to < back) return result(Math.max(from ?? stop, kept?.through ?? Number.NEGATIVE_INFINITY), null, to, whole, cursor)
    }
  } catch (err) {
    if (after === start || stop > since || !failed(err)) throw err
  }
  return result(kept?.through ?? null, { after: after!, from: from ?? stop, stop, read, ...to === null ? {} : { to } }, kept?.reach)
}
