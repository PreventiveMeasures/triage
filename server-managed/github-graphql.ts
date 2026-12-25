import { GithubApiError } from './github-errors.ts'
import { GITHUB_API, githubJson } from './github-requests.ts'

export type GraphqlError = { type?: unknown; path?: unknown; message?: unknown }
export const notFound = (error: GraphqlError) => error?.type === 'NOT_FOUND'

const NAMED_ERRORS = new Set(['RATE_LIMITED', 'NOT_FOUND', 'FORBIDDEN'])
// GitHub stops queries after ten seconds with an untyped error: "Something went
// wrong while executing your query. This may be the result of a timeout, …"
const TIMED_OUT = /\btimeout\b/iu

// Answers the query's `data`, throwing on errors other than those `tolerated`
// (whose fields are then null). Errors of no named type are logged, tolerated too.
export async function githubGraphql(query: string, variables: Record<string, unknown>, token: string, fetchImpl: typeof fetch,
  tolerated: (error: GraphqlError) => boolean = () => false) {
  const body = await githubJson(`${GITHUB_API}/graphql`, token, fetchImpl, 'POST', { query, variables }, true) as { data?: unknown; errors?: GraphqlError[] } | null
  const all = Array.isArray(body?.errors) ? body.errors : []
  const unnamed = all.filter(error => !NAMED_ERRORS.has(String(error?.type)))
  if (unnamed.length > 0) {
    console.warn('managed: GitHub answered a query with errors:', JSON.stringify(unnamed.slice(0, 3)
      .map(error => ({ type: error?.type, message: String(error?.message).slice(0, 300), path: error?.path }))))
  }
  const errors = all.filter(error => !tolerated(error))
  if (errors.length > 0) {
    if (errors.some(error => error?.type === 'RATE_LIMITED')) throw new GithubApiError(429, 'github-rate-limited', 60)
    if (errors.some(error => error?.type === 'NOT_FOUND')) throw new GithubApiError(404, 'github-not-found')
    if (errors.some(error => error?.type === 'FORBIDDEN' || error?.type === 'INSUFFICIENT_SCOPES')) throw new GithubApiError(502, 'github-status-403')
    if (errors.some(error => typeof error?.message === 'string' && TIMED_OUT.test(error.message))) throw new GithubApiError(502, 'github-timeout')
    throw new GithubApiError(502, 'github-malformed')
  }
  return body?.data
}

// What a query of repository `fullName` (its `$owner` and `$name`) answers of it.
export async function repositoryGraphql<T>(fullName: string, query: string, variables: Record<string, unknown>, token: string, fetchImpl: typeof fetch,
  tolerated?: (error: GraphqlError) => boolean): Promise<T | null | undefined> {
  const [owner, name] = fullName.split('/')
  return (await githubGraphql(query, { owner, name, ...variables }, token, fetchImpl, tolerated) as { repository?: T | null } | null)?.repository
}
