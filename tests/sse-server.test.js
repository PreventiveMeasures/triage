// The SSE+POST transport of the relay (server-e2e/sse-server.ts), for clients that can't keep a WebSocket:
//
//   POST /api/sync/sse  { id?, password?, frames? }  →  text/event-stream
//
// Without an `id`, or with one this replica doesn't know, a session is made and its id announced in a `session` event.
// With a known one the response takes the session over, and the one before it ends. Protocol frames are the default
// events. The id goes in the body, since a URL ends up in access logs.

import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { bootServer } from './_helpers.js'
import { buildSave, buildSubscribe, createInbox, hasRevisions, ids, isAck, join, makeKp } from './_sync-wire.js'

const server = await bootServer()
after(server.teardown)
const { httpOrigin } = server

// Frames as the server sent them, and a session's announcement as `{ type: 'session', sid }`. Once the response has ended
// `recv` rejects with 'stream closed'.
function readSse(t, res) {
  const { push, end, recv } = createInbox()
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
  const cancel = () => reader.cancel()
  t.after(cancel)
  function onBlock(block) {
    const fields = { event: '', data: '' }
    for (const [, field, value] of block.matchAll(/^(event|data): ?(.*)$/gmu)) fields[field] = value
    if (!fields.data) return // a comment, to keep the connection open
    push(fields.event === 'session' ? { type: 'session', sid: fields.data } : JSON.parse(fields.data))
  }
  async function pump() {
    let buffer = ''
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      const blocks = (buffer + chunk.value).split('\n\n')
      buffer = blocks.pop()
      for (const block of blocks) onBlock(block)
    }
  }
  pump().then(() => end(new Error('stream closed')), end)
  return { recv, cancel }
}

async function post(t, body, { origin = httpOrigin, query = '' } = {}) {
  return readSse(t, await fetch(`${origin}/api/sync/sse${query}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }))
}

// `read` is the response to this first POST; each later one has its own.
async function openSession(t, body = {}, options = {}) {
  const read = await post(t, body, options)
  const { sid } = await read.recv((m) => m.type === 'session')
  const { nonce } = await read.recv((m) => m.type === 'challenge')
  return { sid, nonce, read, post: (next) => post(t, { id: sid, ...next }, options) }
}

describe('SSE+POST transport', () => {
  it('first POST with no id mints a session and emits challenge', async (t) => {
    const { sid, nonce } = await openSession(t)
    assert.match(sid, /^[A-Za-z0-9_-]{22}$/u)
    assert.ok(nonce)
  })

  it('emits a server-info frame (mode probe) right after the challenge', async (t) => {
    const { read } = await openSession(t)
    const { type, mode, managed } = await read.recv(() => true)
    assert.deepEqual({ type, mode, managed }, { type: 'server-info', mode: 'e2e', managed: null })
  })

  // A subscribe signed over the first challenge is only good on the session that got it.
  for (const [name, carry] of [
    ['continuation POST against same sid attaches to same session', (_, session, body) => session.post(body)],
    ['legacy ?id= query continuation still attaches (older client bundles)', (t, { sid }, body) => post(t, body, { query: `?id=${sid}` })],
  ]) {
    it(name, async (t) => {
      const kp = await makeKp()
      const session = await openSession(t)
      const read = await carry(t, session, { frames: [await buildSubscribe(kp, null, session.nonce)] })
      assert.equal((await read.recv((m) => m.type === 'workspace-subscribed')).workspaceTag, kp.tag)
    })
  }

  it('POST with an unknown id mints a fresh session (multi-replica recovery)', async (t) => {
    const id = 'aaaaaaaaaaaaaaaaaaaaaa'
    const session = await openSession(t)
    const fresh = await openSession(t, { id })
    assert.match(fresh.sid, /^[A-Za-z0-9_-]{22}$/u)
    assert.ok(![id, session.sid].includes(fresh.sid), 'a new id, neither the one sent nor another session\'s')
    assert.notEqual(fresh.nonce, session.nonce)
  })

  it('save via SSE+POST broadcasts to a WS subscriber on the same workspace', async (t) => {
    const kp = await makeKp()
    const peer = await join(t, server.serverUrl, kp)
    const session = await openSession(t)
    const subscribed = await session.post({ frames: [await buildSubscribe(kp, null, session.nonce)] })
    await subscribed.recv((m) => m.type === 'workspace-state')
    const { msg, id } = await buildSave(kp, null, 'sse-payload')
    const saved = await session.post({ frames: [msg] })
    assert.equal((await saved.recv(isAck)).id, id)
    assert.deepEqual(ids((await peer.recv(hasRevisions)).revisions), [id])
  })

  it('GET to /api/sync/sse is rejected (405) — POSTs only', async () => {
    assert.equal((await fetch(`${httpOrigin}/api/sync/sse`)).status, 405)
  })

  it('JSON ping/pong heartbeat round-trips on a continuation POST', async (t) => {
    const read = await (await openSession(t)).post({ frames: [{ type: 'ping' }] })
    await read.recv((m) => m.type === 'pong')
  })

  it('cross-origin POST gets 403', async () => {
    const res = await fetch(`${httpOrigin}/api/sync/sse`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'origin': 'http://evil.example' }, body: '{}',
    })
    assert.equal(res.status, 403)
  })

  it('previous POST response is closed when next POST takes over', async (t) => {
    const session = await openSession(t)
    await session.post({})
    await assert.rejects(session.read.recv((m) => m.type === 'never', 2_000), /stream closed/u)
  })

  it('client disconnect frees the session id (no leak)', async (t) => {
    const { sid, read } = await openSession(t)
    await read.cancel()
    await sleep(100) // for the server to notice
    assert.notEqual((await openSession(t, { id: sid })).sid, sid, 'the old one is gone')
  })

  // A client sends the password it has with every POST. Each `authenticated` makes it send what it had deferred, so there is
  // one, when the session becomes authorized.
  it('password field on POST silently authenticates against a password-gated server; a second POST with the same password does not re-emit', async (t) => {
    const password = 'secret'
    const gated = await bootServer({ config: { password } })
    t.after(gated.teardown)
    const isAnswer = (m) => ['authenticated', 'unauthorized', 'pong'].includes(m.type)
    const session = await openSession(t, { password }, { origin: gated.httpOrigin })
    assert.equal((await session.read.recv(isAnswer)).type, 'authenticated')
    const read = await session.post({ password, frames: [{ type: 'ping' }] })
    assert.equal((await read.recv(isAnswer)).type, 'pong')
  })
})
