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
// An answer of lines of JSON, as the server tells a pull request read again after what was published (http.ts openLines).
const lines = (...told) => new Response(told.map(line => `${JSON.stringify(line)}\n`).join(''), { headers: { 'content-type': 'application/x-ndjson' } })

test('more drafts than one request takes are sent in turn; one refused alone told why, the rest published', async t => {
  const sent = []
  t.mock.method(globalThis, 'fetch', (url, options) => {
    assert.equal(url, '/api/npm/reviews/publish')
    assert.equal(options.headers['x-csrf-token'], 'csrf')
    const { reviews, pullRequest } = JSON.parse(options.body)
    sent.push([reviews.length, pullRequest ?? null])
    const results = reviews.map(review => review.package === 'p1' ? { error: 'review-conflict', status: 409 } : { review: { id: review.reviewId, package: review.package } })
    return pullRequest ? lines({ results }, { pull: { number: 850, lockfiles: [] } }) : Response.json({ results })
  })
  const { results, pull } = await publishDependencyReviews(Array.from({ length: MAX_PUBLISHED_REVIEWS + 3 }, (_, at) => publication(at)), 'csrf', new AbortController().signal,
    { repoId: 7, number: 850 })
  assert.deepEqual(sent, [[MAX_PUBLISHED_REVIEWS, null], [3, { repoId: 7, number: 850 }]], 'its pull request named by the last request alone, once all are published')
  assert.deepEqual(await pull, { number: 850, lockfiles: [] }, 'its dependencies as read again after them')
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
  const { results, pull } = await publishDependencyReviews(Array.from({ length: MAX_PUBLISHED_REVIEWS + 2 }, (_, at) => publication(at)), 'csrf', new AbortController().signal,
    { repoId: 7, number: 850 })
  assert.equal(calls, 2)
  assert.equal(await pull, null, 'none read again after them')
  assert.deepEqual(results.slice(0, MAX_PUBLISHED_REVIEWS).map(result => result.review?.id), Array.from({ length: MAX_PUBLISHED_REVIEWS }, (_, at) => `r${at}`))
  assert.deepEqual(results.slice(MAX_PUBLISHED_REVIEWS), [{ error: 'Reviewing requires triage access.' }, { error: 'Reviewing requires triage access.' }])
})

test('the first request failing is thrown, none published', async t => {
  t.mock.method(globalThis, 'fetch', () => Response.json({ error: 'forbidden' }, { status: 403 }))
  await assert.rejects(publishDependencyReviews([publication(0)], 'csrf', new AbortController().signal), /Reviewing requires triage access/u)
})

test('a pull request the server read none of again, or another, or whose lines broke off, is told as none', async t => {
  const results = [{ review: { id: 'r0' } }]
  let sent = false
  const broken = () => new Response(new ReadableStream({ pull(controller) {
    if (sent) controller.error(new Error('reset'))
    else controller.enqueue(new TextEncoder().encode(`${JSON.stringify({ results })}\n`))
    sent = true
  } }), { headers: { 'content-type': 'application/x-ndjson' } })
  for (const answer of [() => Response.json({ results }), () => lines({ results }), () => lines({ results }, { pull: { number: 851, lockfiles: [] } }), broken]) {
    t.mock.method(globalThis, 'fetch', answer)
    const told = await publishDependencyReviews([publication(0)], 'csrf', new AbortController().signal, { repoId: 7, number: 850 })
    assert.deepEqual([told.results, await told.pull], [results, null])
    t.mock.restoreAll()
  }
  t.mock.method(globalThis, 'fetch', (url, options) => {
    assert.equal(JSON.parse(options.body).pullRequest, undefined, 'none named, none asked')
    return Response.json({ results })
  })
  const alone = await publishDependencyReviews([publication(0)], 'csrf', new AbortController().signal)
  assert.deepEqual([alone.results, await alone.pull], [results, null])
})

test('what was published is told before its pull request is read again', async t => {
  let tell
  t.mock.method(globalThis, 'fetch', () => new Response(new ReadableStream({ start(controller) {
    const line = value => controller.enqueue(new TextEncoder().encode(`${JSON.stringify(value)}\n`))
    line({ results: [{ review: { id: 'r0' } }] })
    tell = () => { line({ pull: { number: 850, lockfiles: [] } }); controller.close() }
  } }), { headers: { 'content-type': 'application/x-ndjson' } }))
  const told = await publishDependencyReviews([publication(0)], 'csrf', new AbortController().signal, { repoId: 7, number: 850 })
  assert.deepEqual(told.results, [{ review: { id: 'r0' } }], 'its results, its pull request still being read')
  tell()
  assert.deepEqual(await told.pull, { number: 850, lockfiles: [] })
})
