// The commits agents' pull requests brought to a repository's default branch,
// for its Pulse (repository-pulse.ts commitStats).
import type { PullList } from './repository-pulls.ts'
import type { HistoryCommit } from './repository-history.ts'

// How long before or after a rebased pull request's merge its copies are committed.
const REBASE_SKEW_MS = 10 * 60_000

// `merges` and `rebases` are agents' pull requests'; `pulls` and `pullRebases`
// every merged pull request's, so commits pushed directly can be told
// (directCommits). `pulls` has no number where kept before numbers were.
export interface AgentMerges extends Pick<PullList, 'through' | 'reach' | 'next'> { merges: [string, number][]; rebases: Rebase[]
  pulls?: [sha: string, at: number, number?: number][]; pullRebases?: Rebase[] }
// A rebased pull request: its last commit on the branch, when merged, its latest
// commits' subjects (oldest first), and how many more it had than those read.
type Rebase = [sha: string, at: number, subjects: string[], more?: number]

// An agent's pull request brought its merge commit (a squash merge's one
// commit) and, merged with a merge commit, its own commits too.
export function agentMerges(list: PullList, since: number): AgentMerges {
  const merges = new Map<string, number>()
  const rebases: Rebase[] = []
  const pulls: [string, number, number][] = []
  const pullRebases: Rebase[] = []
  for (const { number, merged } of list.rows) {
    if (!merged || merged.at < since) continue
    const { sha, at, subjects, more = 0 } = merged
    const rebase: Rebase | null = subjects ? more > 0 ? [sha, at, subjects, more] : [sha, at, subjects] : null
    pulls.push([sha, at, number])
    if (rebase) pullRebases.push(rebase)
    if (!merged.agent) continue
    for (const oid of [sha, ...merged.own ?? []]) merges.set(oid, at)
    if (rebase) rebases.push(rebase)
  }
  return { merges: [...merges], rebases, through: list.through, ...list.reach === undefined ? {} : { reach: list.reach }, next: list.next, pulls, pullRebases }
}

// Whether two reads bring the same commits, whatever order each read them in.
export function sameMerges(a: AgentMerges, b: AgentMerges) {
  const sorted = (entries: unknown[] = []) => entries.map(entry => JSON.stringify(entry)).toSorted()
  const brought = (read: AgentMerges) => JSON.stringify([read.merges, read.rebases, read.pulls, read.pullRebases].map(sorted))
  return brought(a) === brought(b)
}

// GitHub cuts a long headline short before an ellipsis.
const headed = (subject: string, headline: string) => headline.endsWith('…') ? subject.startsWith(headline.slice(0, -1)) : subject === headline

// A rebase's copies are matched down first parents by their commits' subjects,
// oldest last, as Commits tells a rebase (repository-squashes.ts squashedPulls),
// skipping commits the rebase left out (empty ones).
export function agentCommits(read: AgentMerges, commits: HistoryCommit[]): Set<string> {
  const shas = new Set(read.merges.map(([sha]) => sha))
  const bySha = new Map(commits.map(commit => [commit.sha, commit]))
  for (const [last, merged, subjects, more = 0] of read.rebases) {
    let commit = bySha.get(last)
    let at = subjects.length - 1
    for (; commit && at >= 0; commit = bySha.get(commit.parents[0] ?? '')) {
      const [copied, upTo] = [commit, at]
      const found = subjects.findLastIndex((subject, index) => index <= upTo && headed(copied.subject, subject))
      if (found < 0) break
      shas.add(commit.sha)
      at = found - 1
    }
    // Past all subjects read, up to `more` commits below, while each was
    // committed as it was merged, as a rebase commits its copies.
    const copiedAsMerged = (when: number | null) => when !== null && Math.abs(when - merged) <= REBASE_SKEW_MS
    for (let rest = at < 0 ? more : 0; commit && rest > 0 && copiedAsMerged(commit.committedAt); rest--, commit = bySha.get(commit.parents[0] ?? '')) {
      shas.add(commit.sha)
    }
  }
  return shas
}

// Commits pushed to the branch directly: on first parents from `head`, neither
// a merge nor brought by any pull request.
export function directCommits(read: AgentMerges, commits: HistoryCommit[], head: string): Set<string> {
  const pulled = agentCommits({ ...read, merges: (read.pulls ?? []).map(([sha, at]) => [sha, at]), rebases: read.pullRebases ?? [] }, commits)
  const bySha = new Map(commits.map(commit => [commit.sha, commit]))
  const direct = new Set<string>()
  for (let commit = bySha.get(head); commit; commit = bySha.get(commit.parents[0] ?? '')) {
    if (commit.parents.length <= 1 && !pulled.has(commit.sha)) direct.add(commit.sha)
  }
  return direct
}
