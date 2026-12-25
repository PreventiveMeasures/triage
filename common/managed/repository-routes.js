// A connected repository's pages, as their routes name them past routes.js:
// its id, its directories and its Activity views' sub-tabs, as its code's
// routes name them; and a pull request's changes.
import { isRepositoryPath } from './npm-packages.js'
import { reviewViewOf, reviewViewQuery } from './review-view-routes.js'

// A repository's id, a pull request's number, a file's or a line's.
export const isPositiveInteger = value => Number.isSafeInteger(value) && value > 0

// The Activity views' sub-tabs past their first: Issues' and Pull requests'
// closed ones (open, the first), Pulse's periods (a month, the first),
// Replay's commits played (the last 300, the first), and one agent's
// sessions, by its id (every agent's, `all`, the first).
const ACTIVITY_SUBTABS = new Map([['issues', new Set(['closed'])], ['pulls', new Set(['closed'])],
  ['pulse', new Set(['week', 'quarter', 'year'])], ['replay', new Set(['100', '1000'])]])
const AGENT_ID = /^[a-z][a-z\d-]{0,31}$/u
export const isActivitySubtab = (tab, subtab) => tab === 'agents' ? typeof subtab === 'string' && AGENT_ID.test(subtab) && subtab !== 'all'
  : ACTIVITY_SUBTABS.get(tab)?.has(subtab) === true

const MAX_DIRECTORY = 500

// A directory as the server takes one (server-managed/repo-path.ts), in its
// canonical form: `''` the root, else names with no empty, `.` or `..` one
// among them, nor control characters, backslashes or spaces around one.
export function isRepositoryDirectory(path) {
  return path === '' || isRepositoryPath(path) && path.length <= MAX_DIRECTORY && path.split('/').every(part => part === part.trim())
}

// A pull request's changes, from its merge base to its head, as GitHub's
// Files changed shows them: `/repo/<repo id>/pull/<number>`, then how its
// diff is drawn, as a review's URL names it (review-view-routes.js). Its
// number as GitHub's GraphQL takes one, as the server does
// (server-managed/http.ts itemNumber): at most 2³¹ − 1.
const isPullNumber = value => isPositiveInteger(value) && value <= 2 ** 31 - 1

export function repositoryPullPath(route) {
  if (!isPositiveInteger(route.repoId) || !isPullNumber(route.number)) return null
  const query = reviewViewQuery(route).join('&')
  return `/repo/${route.repoId}/pull/${route.number}${query ? `?${query}` : ''}`
}

// Undefined where `url` names none.
export function parseRepositoryPullRoute(url) {
  const match = /^\/repo\/([1-9]\d*)\/pull\/([1-9]\d{0,9})$/u.exec(url.pathname.replace(/\/$/u, ''))
  if (!match) return undefined
  const route = { view: 'repository-pull', repoId: Number(match[1]), number: Number(match[2]) }
  return isPositiveInteger(route.repoId) && isPullNumber(route.number) ? { ...route, ...reviewViewOf(url.searchParams) } : null
}
