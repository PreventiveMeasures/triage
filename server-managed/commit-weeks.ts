// Weekly commit counts for a team's Repositories tab sparkline. Counted with GraphQL `history`
// windows, as a path-scoped reader can't see GitHub's whole-repository statistics.
import { GithubApiError } from './github-errors.ts'
import { githubGraphql } from './github-graphql.ts'
import { variablesOf } from './repository-history.ts'
import { pulseSince } from './repository-pulse.ts'

export const COMMIT_WEEKS = 52
// Several smaller queries in parallel: one of 52 windows on a large path can hit GitHub's 10s limit.
const WEEKS_PER_QUERY = 13
const WEEK_MS = 7 * 24 * 60 * 60_000

export interface CommitWeeks { since: number; counts: number[] }

const weeksQuery = (count: number, path: boolean) => `query($owner: String!, $name: String!${path ? ', $path: String!' : ''}, ${
  variablesOf('s', count, 'GitTimestamp!')}, ${variablesOf('u', count, 'GitTimestamp!')}) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef { target { ... on Commit {
      ${Array.from({ length: count }, (_, at) => `w${at}: history(first: 1, since: $s${at}, until: $u${at}${path ? ', path: $path' : ''}) { totalCount }`).join('\n      ')}
    } } }
  }
}`
type Weeks = { repository?: { defaultBranchRef?: { target?: Record<string, { totalCount?: unknown } | null> | null } | null } | null } | null

// Weeks as the Pulse tab counts them (Sundays, UTC), so the two agree. Null for an empty repository.
export async function commitWeeks(fullName: string, token: string, path: string, now = Date.now(), fetchImpl: typeof fetch = globalThis.fetch): Promise<CommitWeeks | null> {
  const [owner, name] = fullName.split('/') as [string, string]
  const since = pulseSince(COMMIT_WEEKS, now)
  const iso = (at: number) => new Date(at).toISOString()
  const parts = await Promise.all(Array.from({ length: COMMIT_WEEKS / WEEKS_PER_QUERY }, async (_part, part) => {
    const starts = Array.from({ length: WEEKS_PER_QUERY }, (_week, at) => since + (part * WEEKS_PER_QUERY + at) * WEEK_MS)
    const data = await githubGraphql(weeksQuery(WEEKS_PER_QUERY, path !== ''), { owner, name, ...path ? { path } : {},
      ...Object.fromEntries(starts.flatMap((start, at) => [[`s${at}`, iso(start)], [`u${at}`, iso(start + WEEK_MS - 1000)]])) }, token, fetchImpl) as Weeks
    if (!data?.repository) throw new GithubApiError(404, 'github-not-found')
    const target = data.repository.defaultBranchRef?.target
    if (!target) return null
    return starts.map((_, at) => {
      const count = target[`w${at}`]?.totalCount
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) throw new GithubApiError(502, 'github-malformed')
      return count
    })
  }))
  return parts.every(part => part !== null) ? { since, counts: parts.flat() } : null
}
