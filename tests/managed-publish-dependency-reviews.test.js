import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { publishDependencyReviews } from '../ui/managed/dependency-reviews.js'
import { managedAppState } from '../ui/managed/state.js'
import { MAX_PUBLISHED_REVIEWS } from '../common/dependency-reviews.js'

beforeEach(() => {
  managedAppState.reset()
  managedAppState.setSession({ id: 'alice', role: 'triage' })
})

// `count` drafts published, of `pullRequest` where one is given.
const publish = (count, pullRequest) => publishDependencyReviews(Array.from({ length: count }, (_, at) =>
  ({ context: { ecosystem: 'npm', package: `p${at}`, version: '1.0.0' }, change: { action: 'publish', reviewId: `r${at}`, revision: 1 } })), 'csrf', new AbortController().signal, pullRequest)
const PULL = { repoId: 7, number: 850 }
// An answer of lines of JSON, as the server tells a pull request read again after what was published (http.ts openLines).
const line = value => `${JSON.stringify(value)}\n`
const streamed = body => new Response(body, { headers: { 'content-type': 'application/x-ndjson' } })
const lines = (...told) => streamed(told.map(line).join(''))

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
  const { results, pull } = await publish(MAX_PUBLISHED_REVIEWS + 3, PULL)
  assert.deepEqual(sent, [[MAX_PUBLISHED_REVIEWS, null], [3, PULL]], 'its pull request named by the last request alone, once all are published')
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
  const { results, pull } = await publish(MAX_PUBLISHED_REVIEWS + 2, PULL)
  assert.equal(calls, 2)
  assert.equal(await pull, null, 'none read again after them')
  assert.deepEqual(results.slice(0, MAX_PUBLISHED_REVIEWS).map(result => result.review?.id), Array.from({ length: MAX_PUBLISHED_REVIEWS }, (_, at) => `r${at}`))
  assert.deepEqual(results.slice(MAX_PUBLISHED_REVIEWS), [{ error: 'Reviewing requires triage access.' }, { error: 'Reviewing requires triage access.' }])
})

test('the first request failing is thrown, none published', async t => {
  t.mock.method(globalThis, 'fetch', () => Response.json({ error: 'forbidden' }, { status: 403 }))
  await assert.rejects(publish(1), /Reviewing requires triage access/u)
})

test('a pull request the server read none of again, or another, or whose lines broke off, is told as none', async t => {
  const results = [{ review: { id: 'r0' } }]
  let sent = false
  const broken = () => streamed(new ReadableStream({ pull(controller) {
    if (sent) controller.error(new Error('reset'))
    else controller.enqueue(new TextEncoder().encode(line({ results })))
    sent = true
  } }))
  for (const answer of [() => Response.json({ results }), () => lines({ results }), () => lines({ results }, { pull: { number: 851, lockfiles: [] } }), broken]) {
    t.mock.method(globalThis, 'fetch', answer)
    const told = await publish(1, PULL)
    assert.deepEqual([told.results, await told.pull], [results, null])
    t.mock.restoreAll()
  }
  t.mock.method(globalThis, 'fetch', (url, options) => {
    assert.equal(JSON.parse(options.body).pullRequest, undefined, 'none named, none asked')
    return Response.json({ results })
  })
  const alone = await publish(1)
  assert.deepEqual([alone.results, await alone.pull], [results, null])
})

test('what was published is told before its pull request is read again', async t => {
  let tell
  t.mock.method(globalThis, 'fetch', () => streamed(new ReadableStream({ start(controller) {
    const send = value => controller.enqueue(new TextEncoder().encode(line(value)))
    send({ results: [{ review: { id: 'r0' } }] })
    tell = () => { send({ pull: { number: 850, lockfiles: [] } }); controller.close() }
  } })))
  const told = await publish(1, PULL)
  assert.deepEqual(told.results, [{ review: { id: 'r0' } }], 'its results, its pull request still being read')
  tell()
  assert.deepEqual(await told.pull, { number: 850, lockfiles: [] })
})
