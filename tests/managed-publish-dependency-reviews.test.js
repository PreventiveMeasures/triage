import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { publishDependencyReviews } from '../ui/managed/dependency-reviews.js'
import { managedAppState } from '../ui/managed/state.js'
import { MAX_PUBLISHED_REVIEWS } from '../common/dependency-reviews.js'

beforeEach(() => {
  managedAppState.reset()
  managedAppState.setSession({ id: 'alice', role: 'triage' })
})

const publication = at => ({ context: { ecosystem: 'npm', package: `p${at}`, version: '1.0.0' }, change: { action: 'publish', reviewId: `r${at}`, revision: 1 } })

test('more drafts than one request takes are sent in turn; one refused alone told why, the rest published', async t => {
  const sent = []
  t.mock.method(globalThis, 'fetch', (url, options) => {
    assert.equal(url, '/api/npm/reviews/publish')
    assert.equal(options.headers['x-csrf-token'], 'csrf')
    const { reviews } = JSON.parse(options.body)
    sent.push(reviews.length)
    return Response.json({ results: reviews.map(review => review.package === 'p1'
      ? { error: 'review-conflict', status: 409 } : { review: { id: review.reviewId, package: review.package } }) })
  })
  const results = await publishDependencyReviews(Array.from({ length: MAX_PUBLISHED_REVIEWS + 3 }, (_, at) => publication(at)), 'csrf', new AbortController().signal)
  assert.deepEqual(sent, [MAX_PUBLISHED_REVIEWS, 3])
  assert.equal(results.length, MAX_PUBLISHED_REVIEWS + 3)
  assert.match(results[1].error, /changed or was published in another tab/u)
  assert.deepEqual(results.at(-1), { review: { id: `r${MAX_PUBLISHED_REVIEWS + 2}`, package: `p${MAX_PUBLISHED_REVIEWS + 2}` } })
})

test('a later request failing keeps those already published as answered, the rest told why', async t => {
  let calls = 0
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (++calls > 1) return Response.json({ error: 'forbidden' }, { status: 403 })
    return Response.json({ results: JSON.parse(options.body).reviews.map(review => ({ review: { id: review.reviewId } })) })
  })
  const results = await publishDependencyReviews(Array.from({ length: MAX_PUBLISHED_REVIEWS + 2 }, (_, at) => publication(at)), 'csrf', new AbortController().signal)
  assert.equal(calls, 2)
  assert.deepEqual(results.slice(0, MAX_PUBLISHED_REVIEWS).map(result => result.review?.id), Array.from({ length: MAX_PUBLISHED_REVIEWS }, (_, at) => `r${at}`))
  assert.deepEqual(results.slice(MAX_PUBLISHED_REVIEWS), [{ error: 'Reviewing requires triage access.' }, { error: 'Reviewing requires triage access.' }])
})

test('the first request failing is thrown, none published', async t => {
  t.mock.method(globalThis, 'fetch', () => Response.json({ error: 'forbidden' }, { status: 403 }))
  await assert.rejects(publishDependencyReviews([publication(0)], 'csrf', new AbortController().signal), /Reviewing requires triage access/u)
})
