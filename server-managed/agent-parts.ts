// The Agents tab a part at a time: the repository's pull requests, default branch commits, agents' branches and
// latest issues, each asked for and answered apart, so none waits on another (http.ts agentPullsAnswer,
// agentPartAnswer). Pull requests and commits come from what the Pulse keeps too, a whole year of them at once.
import { type AgentPull, agentBranch } from '../common/managed/agent-tasks.ts'
import { AGENT_BRANCH_PREFIXES } from './app-agents.ts'
import { type AuthoredCommits, type CommitPulls, authoredCommits, directCommits, frontier, positionOf, readFrom, searchedPulls, shownPull } from './repository-agents.ts'
import type { HistoryCommit } from './repository-history.ts'
import { type PullList, pullsReadTo, yearUnread } from './repository-pulls.ts'

// None named, an answer holds all of them, a page at a time (repositoryAgents), as clients before these asked.
export const AGENT_PARTS = ['pulls', 'commits', 'branches', 'issues'] as const
export type AgentPart = typeof AGENT_PARTS[number]
// The most pull requests of agents an answer from those kept tells.
const SESSION_PULLS_PAGE = 1000

// Those of `rows` a session may hold (agent-tasks.ts): an agent's, by its marks or its branch; those from
// the same branch, which tell whose it is now; and those an agent's branch is named for (`claude/pr-12-…`).
export function sessionPulls<Row extends AgentPull>(rows: Row[]): Set<Row> {
  const headOf = (row: Row) => row.head === null ? null : `${row.fork ?? ''}:${row.head}`
  const theirs = rows.filter(({ head, signals }) => signals.claude || signals.codex || signals.agents.length > 0 || signals.sessions.length > 0
    || signals.tasks.length > 0 || AGENT_BRANCH_PREFIXES.some(prefix => head?.startsWith(prefix)))
  const own = new Set(theirs)
  const heads = new Set(theirs.map(headOf))
  const named = new Set(theirs.flatMap(row => agentBranch(row.head).pull ?? []))
  return new Set(rows.filter(row => own.has(row) || (row.head !== null && heads.has(headOf(row))) || named.has(row.number)))
}

// The agents' pull requests of those kept (`list`), below `cursor`, the newest first, and past the year they
// are kept for, every one GitHub's search finds a page at a time. `read`: how many were read down to where it
// ends, agents' or not, of those kept, else of the page (`past`), `highest` the highest number of them;
// `reading`: the year's are not read whole, `further` reading them on.
export async function agentPullsPart(fullName: string, token: string, cursor: string | null, list: PullList, further: (need: number) => Promise<PullList>,
  fetchImpl: typeof fetch = globalThis.fetch) {
  const { below } = readFrom(cursor)
  const listedOf = ({ rows, ...kept }: PullList) => { const bottom = pullsReadTo(kept); return rows.filter(item => below(item) && (item.updatedAt ?? 0) >= bottom) }
  let kept = list
  let listed = listedOf(kept)
  if (listed.length === 0 && yearUnread(kept)) {
    const to = pullsReadTo(kept)
    kept = await further(Number.isFinite(to) ? to - 1 : Date.now())
    listed = listedOf(kept)
  }
  const unread = yearUnread(kept)
  const highest = kept.rows.reduce((most, row) => Math.max(most, row.number), 0)
  if (listed.length === 0) {
    if (unread) return { pulls: [], after: cursor, reading: true, highest }
    if (kept.all) return { pulls: [], after: null, reading: false, read: kept.rows.length, highest }
    if (cursor === null) return { pulls: [], after: `${kept.since}.0`, reading: false, read: 0, highest }
    const found = await searchedPulls(fullName, token, cursor, kept.since, fetchImpl)
    return { pulls: found.pulls.map(shownPull), after: found.after, reading: false, past: found.read, highest }
  }
  const theirs = sessionPulls(kept.rows)
  // Those above it that only one below makes a session's, as an answer before this told none of them.
  const above = kept.rows.filter(row => !below(row))
  const told = sessionPulls(above)
  const pulls: AgentPull[] = above.flatMap(row => theirs.has(row) && !told.has(row) ? [shownPull(row)] : [])
  let at = 0
  for (; at < listed.length && pulls.length < SESSION_PULLS_PAGE; at++) if (theirs.has(listed[at]!)) pulls.push(shownPull(listed[at]!))
  const last = listed[at - 1]!
  const left = at < listed.length
  return { pulls, after: left || unread || !kept.all ? positionOf(last) : null, reading: left || unread, read: kept.rows.indexOf(last) + 1, highest }
}

// The default branch's year of commits as the Pulse walks it (pulse-walk.ts yearCommits): those agents pushed
// without a pull request, how many are read where not all are yet (`reading`), and where those past it go on
// from (`after`).
export async function agentCommitsPart(fullName: string, token: string, { head, walked, reading, merged }: { head: string | null; walked: HistoryCommit[]; reading: number | null
  merged: ReadonlySet<string> }, pulled: CommitPulls, authored: AuthoredCommits, fetchImpl: typeof fetch = globalThis.fetch) {
  const nodes = head === null ? [] : await authoredCommits(fullName, token, head, authored, fetchImpl)
  return { commits: await directCommits(fullName, token, walked, nodes, pulled, fetchImpl, merged), after: reading === null ? frontier(walked, []) : null, reading }
}
