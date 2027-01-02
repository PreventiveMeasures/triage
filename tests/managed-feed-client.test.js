import assert from 'node:assert/strict'
import { beforeEach, mock, test } from 'node:test'

const calls = []
let fetchResponse, preview
mock.module('../client/managed/request.js', { namedExports: {
  getPreviewRole: () => preview,
  managedFetch: (url, options) => { calls.push({ url, ...options }); return fetchResponse(options.signal) },
} })
const { watchTeamFeed } = await import('../client/managed/team-feed.js')
const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => { setImmediate(resolve) }) }
const tick = ms => { mock.timers.tick(ms); return settle() }
// `teamId` watched till it is stopped, or `done`: what `on` has no handler for is ignored.
function watch(teamId, on) {
  const controller = new AbortController(), { signal } = controller
  const done = watchTeamFeed(teamId, { signal, onUpdate() {}, onClose() {}, ...on })
  return { signal, done, stop() { controller.abort(); return done } }
}
const encoder = new TextEncoder()
function response(signal, chunks, { hold = false } = {}) {
  return new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      if (hold) signal.addEventListener('abort', () => controller.error(new DOMException('Aborted', 'AbortError')), { once: true })
      else controller.close()
    },
  }), { headers: { 'content-type': 'text/event-stream; charset=utf-8' } })
}
beforeEach(() => {
  mock.timers.reset()
  mock.timers.enable({ apis: ['setTimeout'] })
  calls.length = 0
  preview = null
})

test('feed parses split SSE frames, uses a same-origin GET, and handles terminal close', async () => {
  fetchResponse = signal => response(signal, ['event: tri', 'age\r', '\ndata: {}\r\n\r\n: beat\n\nevent: close\ndata: {}\n\n'])
  let closed = 0, updates = 0
  await watch('a/b', { onUpdate: () => { updates++ }, onClose: () => { closed++ } }).done
  assert.equal(updates, 1)
  assert.equal(closed, 1)
  assert.equal(calls[0].url, '/api/teams/a%2Fb/feed')
  assert.equal(calls[0].credentials, 'same-origin')
  assert.equal(calls[0].headers.accept, 'text/event-stream')
  assert.equal(calls[0].signal.aborted, true)
})

test('bounded stream EOF reconnects and refreshes again, then navigation cancels it', async () => {
  fetchResponse = signal => response(signal, ['event: triage\ndata: {}\n\n'], { hold: calls.length > 1 })
  let updates = 0
  const { stop } = watch('team', { onUpdate: () => { updates++ } })
  await settle()
  assert.equal(updates, 1)
  await tick(1000)
  assert.equal(updates, 2)
  await stop()
  await tick(100000)
  assert.equal(calls.length, 2)
  assert.ok(calls.every(call => call.signal.aborted))
})

const deniedStatuses = [401, 403, 404]
deniedStatuses.forEach(status => {
  test(`HTTP ${status} terminates the subscription without retrying`, async () => {
    fetchResponse = () => Promise.resolve(new Response('', { status }))
    let closed = 0
    await watch('team', { onUpdate() { assert.fail() }, onClose() { closed++ } }).done
    await tick(100000)
    assert.equal(closed, 1)
    assert.equal(calls.length, 1)
  })
})

test('proxy failures and missed heartbeats retry with bounded backoff', async () => {
  fetchResponse = signal => calls.length === 1 ? Promise.resolve(new Response('', { status: 503 })) : response(signal, [], { hold: true })
  const { stop } = watch('team')
  await settle()
  await tick(1000)
  assert.equal(calls.length, 2)
  await tick(45000)
  assert.equal(calls[1].signal.aborted, true)
  await tick(2000)
  assert.equal(calls.length, 3)
  await stop()
})

test('failed annotation refreshes are retried, and preview never opens a real feed', async () => {
  fetchResponse = signal => response(signal, ['event: triage\ndata: {}\n\n'], { hold: true })
  let updates = 0
  const { stop } = watch('team', { onUpdate() { updates++; return false } })
  await settle()
  await tick(1000)
  assert.equal(updates, 2)
  await stop()
  preview = 'admin'
  await watch('team', { onUpdate() { assert.fail() } }).done
  assert.equal(calls.length, 2)
})

test('catalog-only subscriptions dispatch teams before triage and retry failed catalog refreshes', async () => {
  fetchResponse = signal => response(signal, ['event: teams\ndata: {}\n\nevent: triage\ndata: {}\n\n'], { hold: true })
  const events = []
  const { stop } = watch(null, { onTeams: () => { events.push('teams'); return events.length > 1 }, onUpdate: () => { events.push('triage') } })
  await settle()
  assert.equal(calls[0].url, '/api/teams/feed')
  assert.deepEqual(events, ['teams'], 'failed catalog refresh does not consume the next event')
  await tick(1000)
  assert.deepEqual(events, ['teams', 'teams', 'triage'])
  await stop()
})

test('catalog events pass their opaque revisions through split frames; legacy and malformed data invalidate normally', async () => {
  fetchResponse = signal => response(signal, [
    'event: teams\ndata: {"revision":', '"first"}\n\nevent: teams\ndata: {"revision":"next"}\n\n',
    'event: teams\ndata: {}\n\nevent: teams\ndata: malformed\n\nevent: teams\ndata: {"revision":1}\n\n',
    'event: close\ndata: {}\n\n',
  ])
  const revisions = []
  await watch(null, {
    onTeams(signal, revision) { assert.equal(signal, calls[0].signal); revisions.push(revision) },
    onUpdate() { assert.fail() },
  }).done
  assert.deepEqual(revisions, ['first', 'next', null, null, null])
})

const stalledEvents = ['teams', 'triage']
stalledEvents.forEach(stalled => {
  test(`the watchdog cancels a stalled ${stalled} refresh and reconnects without navigation`, async t => {
    fetchResponse = signal => response(signal, ['event: teams\ndata: {}\n\nevent: triage\ndata: {}\n\n'], { hold: true })
    const events = [], signals = []
    const refresh = (event, signal) => {
      events.push(`${calls.length}:${event}`)
      signals.push(signal)
      if (calls.length > 1 || event !== stalled) return true
      // Even a callback that reports success after cancellation must not allow
      // buffered events from the timed-out connection to continue processing.
      return new Promise(resolve => { signal.addEventListener('abort', () => resolve(true), { once: true }) })
    }
    const view = watch('team', {
      onTeams: signal => refresh('teams', signal), onUpdate: signal => refresh('triage', signal),
      onClose() { assert.fail('a watchdog timeout must reconnect, not revoke access') },
    })
    t.after(view.stop)
    await settle()
    const initial = stalled === 'teams' ? ['1:teams'] : ['1:teams', '1:triage']
    assert.deepEqual(events, initial)
    await tick(45000)
    assert.equal(signals[0].aborted, true, 'watchdog cancellation reaches the refresh')
    assert.equal(view.signal.aborted, false, 'the view remains subscribed')
    assert.deepEqual(events, initial, 'do not process buffered frames after the timeout')
    await tick(1000)
    assert.equal(calls.length, 2)
    assert.deepEqual(events, [...initial, '2:teams', '2:triage'])
    assert.equal(signals.at(-1), calls[1].signal)
    assert.equal(signals.at(-1).aborted, false)
  })
})

test('each connection that ends is told before another is made, a denied or closing one included', async () => {
  const told = []
  fetchResponse = signal => response(signal, ['event: teams\ndata: {}\n\n'], { hold: calls.length > 1 })
  const { stop } = watch('team', { onTeams: () => { told.push(`teams ${calls.length}`) }, onDrop: () => { told.push(`drop ${calls.length}`) } })
  await settle()
  assert.deepEqual(told, ['teams 1', 'drop 1'], 'the first ended at its EOF, before the reconnect')
  await tick(1000)
  assert.deepEqual(told, ['teams 1', 'drop 1', 'teams 2'], 'the second still open')
  await stop()
  assert.equal(told.at(-1), 'drop 2')
  for (const close of [() => Promise.resolve(new Response('', { status: 401 })), signal => response(signal, ['event: close\ndata: {}\n\n'])]) {
    fetchResponse = close
    const ended = []
    await watch('team', { onClose: () => { ended.push('close') }, onDrop: () => { ended.push('drop') } }).done
    assert.deepEqual(ended, ['close', 'drop'])
  }
})
