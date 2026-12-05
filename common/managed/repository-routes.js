// A connected repository's id as its routes name it (routes.js), and a pull
// request's changes, from its merge base to its head, as GitHub's Files
// changed shows them: `/repo/<repo id>/pull/<number>`, then how its diff is
// drawn, as a review's URL names it (review-view-routes.js). Its number as
// GitHub's GraphQL takes one, as the server does (server-managed/http.ts
// itemNumber): at most 2³¹ − 1.
import { reviewViewOf, reviewViewQuery } from './review-view-routes.js'

export const isRepoId = value => Number.isSafeInteger(value) && value > 0
const isPullNumber = value => Number.isSafeInteger(value) && value > 0 && value <= 2 ** 31 - 1

export function repositoryPullPath(route) {
  if (!isRepoId(route.repoId) || !isPullNumber(route.number)) return null
  const query = reviewViewQuery(route).join('&')
  return `/repo/${route.repoId}/pull/${route.number}${query ? `?${query}` : ''}`
}

// Undefined where `url` names none.
export function parseRepositoryPullRoute(url) {
  const match = /^\/repo\/([1-9]\d*)\/pull\/([1-9]\d{0,9})$/u.exec(url.pathname.replace(/\/$/u, ''))
  if (!match) return undefined
  const route = { view: 'repository-pull', repoId: Number(match[1]), number: Number(match[2]) }
  return isRepoId(route.repoId) && isPullNumber(route.number) ? { ...route, ...reviewViewOf(url.searchParams) } : null
}
