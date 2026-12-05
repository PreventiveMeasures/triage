import { managedFetch } from '../../client/managed/request.js'
import { PATCH_ERRORS, sessionLines } from './bundle-data.js'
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

// The server's answer, else why not. An NDJSON answer (http.ts openLines) gives its first line,
// the rest to come (`rest`), kept to the session it was asked in (sessionLines).
async function requestReview(path, signal, operation, change, csrfToken) {
  const generation = managedAppState.generation
  const response = await managedFetch(`/api/npm/reviews${path}`, {
    credentials: 'same-origin', signal: AbortSignal.any([signal, managedAppState.sessionController.signal]),
    ...(change ? { method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf-token': csrfToken }, body: JSON.stringify(change) } : {}),
  })
  const current = () => { if (generation !== managedAppState.generation || signal.aborted) throw new DOMException('Session changed', 'AbortError') }
  if (response.ok && response.headers.get('content-type')?.startsWith('application/x-ndjson')) {
    const lines = sessionLines(response)
    const { value } = await lines.next()
    current()
    return { ...value, rest: lines }
  }
  const body = await response.json()
  current()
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
// Drafts published in batches the server takes: each one's `{ review }` or `{ error }`,
// in order; a batch failing after the first leaves the rest unsent. With `pullRequest`,
// the last batch names it, and `pull` is a promise of its dependencies as read again
// once published, told after the results (null where the server read none).
export async function publishDependencyReviews(publications, csrfToken, signal, pullRequest = null) {
  const results = []
  let pull = Promise.resolve(null)
  for (let from = 0; from < publications.length; from += MAX_PUBLISHED_REVIEWS) {
    const reviews = publications.slice(from, from + MAX_PUBLISHED_REVIEWS).map(({ context, change }) => ({ ...context, ...change }))
    const last = from + MAX_PUBLISHED_REVIEWS >= publications.length
    try {
      const answer = await requestReview('/publish', signal, 'publish reviews', { reviews, ...last && pullRequest ? { pullRequest } : {} }, csrfToken)
      results.push(...answer.results.map(result => result.review ? result : { error: ERRORS[result.error] ?? `Could not publish the review (${result.status}).` }))
      if (answer.rest) pull = toldPull(answer.rest, pullRequest?.number)
    } catch (error) {
      if (from === 0) throw error
      return { results: [...results, ...publications.slice(from).map(() => ({ error: error.message }))], pull }
    }
  }
  return { results, pull }
}
// Pull request `number`'s dependencies, as a publication's `lines` tell them after its results; null where none do.
async function toldPull(lines, number) {
  try {
    for await (const line of lines) if (line.pull?.number === number) return line.pull
  } catch {}
  return null
}
