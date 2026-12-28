// A repository's change stamp, read in one cheap GraphQL query: it moves when
// anything its tabs read changes, except pull request checks. A kept answer is
// refreshed only once its stamp moved (http.ts keptAnswer).
import { GithubApiError } from './github-errors.ts'
import { repositoryGraphql } from './github-graphql.ts'

// Part of a stamp's key, so stamps read under other rules never match (http.ts stampOf).
export const STAMP_READ = 3

const STAMP_QUERY = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    pushedAt
    defaultBranchRef { name }
    heads: refs(refPrefix: "refs/heads/", first: 1) { totalCount }
    tags: refs(refPrefix: "refs/tags/", first: 1) { totalCount }
    pullRequests(first: 1, orderBy: { field: UPDATED_AT, direction: DESC }) { totalCount nodes { updatedAt } }
    issues(first: 1, orderBy: { field: UPDATED_AT, direction: DESC }) { totalCount nodes { updatedAt } }
  }
}`
type Counted = { totalCount?: unknown; nodes?: ({ updatedAt?: unknown } | null)[] | null } | null
type Stamped = { pushedAt?: unknown; defaultBranchRef?: { name?: unknown } | null; heads?: Counted; tags?: Counted; pullRequests?: Counted; issues?: Counted }

export async function repositoryStamp(fullName: string, token: string, fetchImpl: typeof fetch = globalThis.fetch): Promise<{ stamp: string }> {
  const repository = await repositoryGraphql<Stamped>(fullName, STAMP_QUERY, {}, token, fetchImpl)
  if (!repository) throw new GithubApiError(404, 'github-not-found')
  // A stamp missing a count could stay unchanged while the repository moves.
  const { heads, tags, pullRequests, issues } = repository
  if (![heads, tags, pullRequests, issues].every(connection => Number.isSafeInteger(connection?.totalCount))) throw new GithubApiError(502, 'github-malformed')
  const latest = (connection: Counted | undefined) => [connection?.totalCount, connection?.nodes?.[0]?.updatedAt ?? null]
  return { stamp: JSON.stringify([repository.pushedAt ?? null, repository.defaultBranchRef?.name ?? null, heads?.totalCount, tags?.totalCount, ...latest(pullRequests),
    ...latest(issues)]) }
}

// What a stamp tells but of issues, which no branch, tag or pull request's head moves with. Its pull
// requests stay: a merge is told by its own update too, not only by when the repository was pushed to.
export const besideIssues = (stamp: string) => JSON.stringify((JSON.parse(stamp) as unknown[]).slice(0, 6))
