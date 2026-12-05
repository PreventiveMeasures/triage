import { managedFetch } from '../../client/managed/request.js'
import { PATCH_ERRORS } from './bundle-data.js'
import { managedAppState } from './state.js'
import { MAX_PUBLISHED_REVIEWS } from '../../common/dependency-reviews.js'

const ERRORS = {
  ...PATCH_ERRORS,
  'review-content-changed': 'The package bytes changed. Reload the package before reviewing.',
  'review-conflict': 'This review changed or was published in another tab. Reload the page before editing it again.',
  'package-not-found': 'One of these package versions is no longer available to you.',
  'unknown-review-file': 'This file is not in the comparison.',
  'non-text-review-file': 'Verdicts for non-text files are not supported yet.',
  'bad-review-teams': 'Select at least one team you belong to with dependency review enabled. Refresh if team access changed.',
  'no-reviewed-files': 'Review at least one changed file before publishing.',
  'package-json-not-reviewed': 'Review package.json before publishing a partial review.',
  'bad-final-verdict': 'Choose a final verdict no more favorable than the file verdicts.',
  'review-malware': 'Malware detected. Only Reject is available.',
  'review-critical-vulnerability': 'Critical vulnerabilities detected. Choose Request changes or Reject.',
  forbidden: 'Reviewing requires triage access.',
  'no-team': 'This team’s reviews aren’t available to you.',
}

async function requestReview(path, signal, operation, change, csrfToken) {
  const generation = managedAppState.generation
  const response = await managedFetch(`/api/npm/reviews${path}`, {
    credentials: 'same-origin', signal: AbortSignal.any([signal, managedAppState.sessionController.signal]),
    ...(change ? { method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf-token': csrfToken }, body: JSON.stringify(change) } : {}),
  })
  const body = await response.json()
  if (generation !== managedAppState.generation || signal.aborted) throw new DOMException('Session changed', 'AbortError')
  if (!response.ok) throw new Error(ERRORS[body.error] ?? `Could not ${operation} (${response.status}).`)
  return body
}
// A page of reviews, the latest first, on from `cursor`.
const before = cursor => cursor ? { beforeTime: cursor.time, beforeId: cursor.id } : {}
export function myDependencyReviews(cursor, signal) {
  const query = cursor ? `?${new URLSearchParams(before(cursor))}` : ''
  return requestReview(`/mine${query}`, signal, 'load your reviews')
}
export function teamDependencyReviews(teamId, cursor, signal) {
  return requestReview(`/team?${new URLSearchParams({ teamId, ...before(cursor) })}`, signal, 'load the team’s reviews')
}
export function discardDependencyReview(reviewId, revision, csrfToken, signal) {
  return requestReview('/discard', signal, 'discard review', { reviewId, revision }, csrfToken)
}
export async function latestDependencyReview(target, signal) {
  const query = new URLSearchParams({ package: target.package, version: target.version, integrity: target.integrity, ...target.patchHash ? { patchHash: target.patchHash } : {} })
  return (await requestReview(`/latest?${query}`, signal, 'load your latest review')).review
}
export function dependencyReviews(context, change, csrfToken, signal) {
  const params = new URLSearchParams(Object.entries(context).filter(([, value]) => value !== null))
  return requestReview(change ? '' : `?${params}`, signal, `${change ? 'save' : 'load'} reviews`, change && { ...context, ...change }, csrfToken)
}
// Drafts published together (POST /api/npm/reviews/publish), each `{ context,
// change }` as dependencyReviews takes one, as many a request as the server
// takes: `{ results }`, each one's `{ review }`, or `{ error }`, why not, in
// their order. A request failing after one answered leaves those answered as
// they are and the rest told why, unsent. Of a pull request's versions
// (`pullRequest`, `{ repoId, number, remaining? }`), its last request names
// it, and its dependencies as read again once they are published are told
// too (`pull`, as GET pull-dependencies?review=1 tells them, with
// remaining=1 where `remaining`), where the server read them.
export async function publishDependencyReviews(publications, csrfToken, signal, pullRequest = null) {
  const results = []
  let pull = null
  for (let from = 0; from < publications.length; from += MAX_PUBLISHED_REVIEWS) {
    const reviews = publications.slice(from, from + MAX_PUBLISHED_REVIEWS).map(({ context, change }) => ({ ...context, ...change }))
    const last = from + MAX_PUBLISHED_REVIEWS >= publications.length
    try {
      const answer = await requestReview('/publish', signal, 'publish reviews', { reviews, ...last && pullRequest ? { pullRequest } : {} }, csrfToken)
      results.push(...answer.results.map(result => result.review ? result : { error: ERRORS[result.error] ?? `Could not publish the review (${result.status}).` }))
      if (last && pullRequest && answer.pull?.number === pullRequest.number) pull = answer.pull
    } catch (error) {
      if (from === 0) throw error
      return { results: [...results, ...publications.slice(from).map(() => ({ error: error.message }))], pull: null }
    }
  }
  return { results, pull }
}
