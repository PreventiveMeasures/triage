// The triage-sync relay end to end: the real server in a child process over a temp DB, driven from native
// WebSockets with real Ed25519 signatures. The server treats nonce and ciphertext as opaque, so nothing
// is encrypted here. Saves that contend are in sync-server-races.test.js.

import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { get, request } from 'node:http'
import { connect as netConnect } from 'node:net'
import { text } from 'node:stream/consumers'
import { setTimeout as sleep } from 'node:timers/promises'
import { bootServer } from './_helpers.js'
import {
  b64url, buildSave, buildSubscribe, chainOf, connect, hasRevisions, ids, isAck, join, makeKp, postSave, randomId, save, subscribe,
} from './_sync-wire.js'

// Well-formed, and nobody's.
const ZERO_SIGNATURE = b64url(new Uint8Array(64))

// A stale save is answered with the catch-up, whose handler frees the client's pending slot, and then the typed error.
async function staleReply(c) {
  const isReply = (m) => m.type === 'workspace-state' || m.type === 'workspace-save-error'
  return [await c.recv(isReply), await c.recv(isReply)]
}

// A WebSocket upgrade by hand: a WebSocket client can set neither Origin nor the forwarded headers, and always answers a close.
function requestUpgrade(port, headers = {}) {
  return get({
    host: '127.0.0.1', port, path: '/api/sync',
    headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'AQIDBAUGBwgJCgsMDQ4PEA==', ...headers },
  })
}

// A server of the test's own.
async function boot(t, env) {
  const own = await bootServer({ env })
  t.after(own.teardown)
  return own
}

const server = await bootServer()
after(server.teardown)

// Each test has a workspace of its own, so they share the server and run at once.
describe('triage-sync server', { concurrency: true }, () => {
  const { httpOrigin, port, serverUrl } = server

  it('subscribe responds with workspace-subscribed + empty chain for a fresh tag', async (t) => {
    assert.deepEqual(await subscribe(await connect(t, serverUrl), await makeKp()), { resources: [], revisions: [] })
  })

  it('save returns a content-addressed id and grows the chain', async (t) => {
    const kp = await makeKp()
    const c = await join(t, serverUrl, kp)
    const { msg, id } = await buildSave(kp, null, 'hello-1')
    c.send(msg)
    assert.deepEqual(await c.recv(isAck), { type: 'workspace-save-ack', workspaceTag: kp.tag, base: null, id })
    assert.deepEqual(ids(await chainOf(t, serverUrl, kp)), [id])
  })

  for (const [name, keyframe] of [
    ['broadcasts a save to other subscribers without echoing to the sender', false],
    ['keyframe save round-trips with the keyframe flag preserved on broadcast', true],
  ]) {
    it(name, async (t) => {
      const kp = await makeKp()
      const sender = await join(t, serverUrl, kp)
      const peer = await join(t, serverUrl, kp)
      const { msg: { nonce, ciphertext, signature }, id } = await save(sender, kp, null, 'broadcast-payload', { keyframe })
      const { revisions } = await peer.recv(hasRevisions)
      assert.deepEqual(revisions, [{ base: null, id, keyframe, nonce, ciphertext, signature }])
      await sender.expectSilent(150)
    })
  }

  // The REST save plane, POST /api/sync/save: the pipeline of the workspace-save frame, used in SSE mode
  // so a save doesn't take over the event stream.

  it('REST save commits and returns the content-addressed id (200)', async (t) => {
    const kp = await makeKp()
    const { msg, id } = await buildSave(kp, null, 'rest-hello')
    assert.deepEqual(await postSave(httpOrigin, msg), { status: 200, body: { ok: true, id } })
    assert.deepEqual(ids(await chainOf(t, serverUrl, kp)), [id])
  })

  it('REST save replay is idempotent → 200 ack-only', async () => {
    const { msg, id } = await buildSave(await makeKp(), null, 'rest-dup')
    assert.equal((await postSave(httpOrigin, msg)).status, 200)
    assert.deepEqual(await postSave(httpOrigin, msg), { status: 200, body: { ok: true, id } })
  })

  it('REST save with a stale base → 409 + catch-up revisions to rebase on', async () => {
    const kp = await makeKp()
    const head = await buildSave(kp, null, 'rest-base-1')
    assert.equal((await postSave(httpOrigin, head.msg)).status, 200)
    const { status, body } = await postSave(httpOrigin, (await buildSave(kp, null, 'rest-base-2')).msg)
    assert.equal(status, 409)
    assert.equal(body.reason, 'stale-base')
    assert.deepEqual(ids(body.revisions), [head.id])
  })

  // A client can hold a base of a chain this deployment no longer has (DB wiped, moved, migrated). The empty
  // catch-up before the error is what it knows that by, to push its full state at base=null.
  it('save against a missing chain (non-null base, empty tag) → EMPTY catch-up then stale-base', async (t) => {
    const kp = await makeKp()
    const c = await connect(t, serverUrl)
    const ghostBase = randomId(32)
    c.send((await buildSave(kp, ghostBase, 'wiped-1')).msg)
    assert.deepEqual(await staleReply(c), [
      { type: 'workspace-state', workspaceTag: kp.tag, revisions: [] },
      { type: 'workspace-save-error', workspaceTag: kp.tag, base: ghostBase, reason: 'stale-base' },
    ])
    await save(c, kp, null, 'wiped-recovery')
  })

  it('REST save against a missing chain → 409 stale-base with EMPTY revisions', async () => {
    const kp = await makeKp()
    const { msg } = await buildSave(kp, randomId(32), 'rest-wiped')
    assert.deepEqual(await postSave(httpOrigin, msg), { status: 409, body: { reason: 'stale-base', revisions: [] } })
    const recovery = await buildSave(kp, null, 'rest-wiped-recovery')
    assert.deepEqual(await postSave(httpOrigin, recovery.msg), { status: 200, body: { ok: true, id: recovery.id } })
  })

  // The same push from a client that took a live chain for a wiped one: it gets the real chain, not a fork or a reset root.
  it('full-state push (base=null) against a NON-empty chain is rejected — server data wins', async (t) => {
    const kp = await makeKp()
    const c = await join(t, serverUrl, kp)
    const head = await save(c, kp, null, 'glitch-base-1')
    c.send((await buildSave(kp, null, 'glitch-full-push')).msg)
    const [state, error] = await staleReply(c)
    assert.equal(state.type, 'workspace-state')
    assert.deepEqual(ids(state.revisions), [head.id], 'catch-up is the REAL chain, not empty')
    assert.deepEqual(error, { type: 'workspace-save-error', workspaceTag: kp.tag, base: null, reason: 'stale-base' })
    await c.expectSilent(150) // no ack
    const delta = await save(c, kp, head.id, 'glitch-delta')
    assert.deepEqual(ids(await chainOf(t, serverUrl, kp)), [head.id, delta.id], 'no fork, no reset root')
  })

  it('REST save fans out live to a WS subscriber (except: null)', async (t) => {
    const kp = await makeKp()
    const c = await join(t, serverUrl, kp)
    const { msg, id } = await buildSave(kp, null, 'rest-broadcast')
    assert.equal((await postSave(httpOrigin, msg)).status, 200)
    assert.equal((await c.recv(hasRevisions)).revisions[0].id, id)
  })

  it('REST save with a bad signature → 400, nothing committed', async (t) => {
    const kp = await makeKp()
    const { msg } = await buildSave(kp, null, 'rest-badsig')
    assert.equal((await postSave(httpOrigin, { ...msg, signature: randomId(64) })).status, 400)
    assert.deepEqual(await chainOf(t, serverUrl, kp), [])
  })

  // The cap is 2 MiB, and is checked only after the signature: an explicit error reaches the legitimate signer,
  // whose pending save would otherwise hang, and a prober learns nothing.
  it('REST save over the ciphertext cap → 413', async () => {
    const { msg } = await buildSave(await makeKp(), null, '', { ciphertext: 'A'.repeat(2 * 1024 * 1024 + 1) })
    assert.deepEqual(await postSave(httpOrigin, msg), { status: 413, body: { reason: 'too-large' } })
  })

  it('rejects a SIGNED oversize save with workspace-save-error { reason: "too-large" }', async (t) => {
    const kp = await makeKp()
    const c = await join(t, serverUrl, kp)
    // Under the 4 MiB maxPayload, so the frame reaches the handler.
    c.send((await buildSave(kp, null, '', { ciphertext: 'A'.repeat(3 * 1024 * 1024) })).msg)
    assert.deepEqual(await c.recv((m) => m.type === 'workspace-save-error'), { type: 'workspace-save-error', workspaceTag: kp.tag, base: null, reason: 'too-large' })
  })

  it('drops an UNSIGNED oversize save silently (sig check runs before the size cap)', (t) => expectDropped(t, async (kp) => (
    { ...(await buildSave(kp, null, '', { ciphertext: 'A'.repeat(3 * 1024 * 1024) })).msg, signature: ZERO_SIGNATURE }
  ), 500))

  it('REST save: malformed body → 400; non-POST → 405', async () => {
    const url = `${httpOrigin}/api/sync/save`
    assert.equal((await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'not-json{[}' })).status, 400)
    assert.equal((await fetch(url)).status, 405)
  })

  it('broadcast stringify-once: every subscriber receives byte-equal frame', async (t) => {
    const kp = await makeKp()
    const peers = await Promise.all([1, 2, 3].map(() => join(t, serverUrl, kp)))
    const received = peers.map(({ ws }) => {
      const frames = []
      ws.addEventListener('message', (event) => { frames.push(event.data) })
      return frames
    })
    await save(await connect(t, serverUrl), kp, null, 'broadcast-byte-equal')
    await Promise.all(peers.map((c) => c.recv(hasRevisions)))
    assert.equal(received[0].length, 1)
    assert.deepEqual(received[1], received[0])
    assert.deepEqual(received[2], received[0])
  })

  it('idempotent retransmit returns the same id without an extra chain entry', async (t) => {
    const kp = await makeKp()
    const c = await join(t, serverUrl, kp)
    const { msg, id } = await save(c, kp, null, 'idempotent')
    c.send(msg)
    assert.equal((await c.recv(isAck)).id, id)
    assert.deepEqual(ids(await chainOf(t, serverUrl, kp)), [id])
  })

  // A cursor the server doesn't know (DB reset, compaction, a lying peer) mustn't cost the whole history either.
  for (const [name, from] of [
    ['subscribe with from=null returns chain from the most recent keyframe', null],
    ['subscribe with an unknown `from` id falls back to the keyframe path', 'A'.repeat(43)],
  ]) {
    it(name, async (t) => {
      const kp = await makeKp()
      const c = await join(t, serverUrl, kp)
      const old = await save(c, kp, null, 'A')
      const keyframe = await save(c, kp, old.id, 'kf', { keyframe: true })
      const delta = await save(c, kp, keyframe.id, 'B')
      // The flag is 0 / 1 in the DB, and a strict boolean on the wire.
      assert.deepEqual((await chainOf(t, serverUrl, kp, from)).map((r) => [r.id, r.base, r.keyframe]), [
        [keyframe.id, old.id, true], [delta.id, keyframe.id, false],
      ])
    })
  }

  // Sends the frame, and nothing comes of it: no answer to tell a prober what was wrong, and no revision.
  // Each is signed so that only what its name says can be why.
  async function expectDropped(t, frameFor, ms = 200) {
    const kp = await makeKp()
    const c = await join(t, serverUrl, kp)
    c.send(await frameFor(kp, c.connectionNonce))
    await c.expectSilent(ms)
    assert.deepEqual((await subscribe(c, kp)).revisions, [])
  }

  it('drops a save with a bad signature silently', (t) => expectDropped(t, async (kp) => (
    { ...(await buildSave(kp, null, 'will-fail')).msg, signature: ZERO_SIGNATURE }
  )))

  it('drops a save signed by the wrong keypair (foreign tag in the save)', (t) => expectDropped(t, async ({ tag }) => {
    const { sk } = await makeKp()
    return (await buildSave({ sk, tag }, null, 'forged')).msg
  }))

  // The signed fields are joined by newlines: nonce "A\nB" + ciphertext "C" would share its id and signature with "A" + "B\nC".
  it('drops a save whose nonce contains a newline (canonical-collision guard)', (t) => expectDropped(t, async (kp) => (
    (await buildSave(kp, null, 'payload', { nonce: 'AAA\nBBB' })).msg
  )))

  // The same key in standard base64 would be a second workspace, and one objstore's tags can't spell.
  it('drops a save with `+/=` in workspaceTag (base64url-no-padding gate)', (t) => expectDropped(t, async ({ sk, tag }) => (
    (await buildSave({ sk, tag: Buffer.from(tag, 'base64url').toString('base64') }, null, 'payload')).msg
  )))

  it('drops a save with a non-string nonce / ciphertext silently', (t) => expectDropped(t, async (kp) => (
    (await buildSave(kp, null, '', { ciphertext: 42 })).msg
  )))

  it('drops a save with a non-string non-null base silently', (t) => expectDropped(t, async (kp) => (await buildSave(kp, {}, 'payload')).msg))

  // Only `true` is a keyframe, signed or stored: a 1 taken for one by either alone would leave peers a revision they can't verify.
  it('drops a save with a non-boolean truthy keyframe flag (signed under truthy canonical)', (t) => expectDropped(t, async (kp) => (
    (await buildSave(kp, null, 'payload', { keyframe: 1 })).msg
  )))

  it('drops a save where the wire keyframe flag does not match the signed flag', (t) => expectDropped(t, async (kp) => (
    { ...(await buildSave(kp, null, 'oops')).msg, keyframe: true }
  )))

  it('drops a subscribe with a bad signature silently', (t) => expectDropped(t, async (kp, nonce) => (
    { ...await buildSubscribe(kp, null, nonce), signature: ZERO_SIGNATURE }
  )))

  it('drops a subscribe with a non-string non-null from silently', (t) => expectDropped(t, (kp, nonce) => buildSubscribe(kp, {}, nonce)))

  // Any shorter id the server doesn't know is acked, with the whole chain.
  it('drops a subscribe whose `from` exceeds MAX_FIELD_LEN at the wire gate', (t) => expectDropped(t, (kp, nonce) => buildSubscribe(kp, 'A'.repeat(129), nonce)))

  // A subscribe is signed over the challenge of its own connection, so one captured attaches no other.
  it('replay of a captured subscribe from a different socket is rejected: the replayer does NOT receive subsequent broadcasts', async (t) => {
    const kp = await makeKp()
    const a = await join(t, serverUrl, kp)
    const witness = await join(t, serverUrl, kp)
    const replayer = await connect(t, serverUrl)
    replayer.send(await buildSubscribe(kp, null, a.connectionNonce))
    await replayer.expectSilent(200)
    await save(a, kp, null, 'after-replay')
    await witness.recv(hasRevisions)
    await replayer.expectSilent(200)
  })

  // Otherwise whoever captured one save could replay it from any connection and mirror the workspace from then on.
  it('a save without a prior subscribe, its own or a captured one replayed, does NOT register the sender as a subscriber', async (t) => {
    const kp = await makeKp()
    const author = await connect(t, serverUrl)
    const replayer = await connect(t, serverUrl)
    const peer = await join(t, serverUrl, kp)
    const witness = await join(t, serverUrl, kp)
    const first = await save(author, kp, null, 'replay-target')
    replayer.send(first.msg)
    await replayer.recv(isAck)
    await witness.recv(hasRevisions)
    await save(peer, kp, first.id, 'after-replay')
    await witness.recv(hasRevisions)
    await Promise.all([author.expectSilent(200), replayer.expectSilent(200)])
  })

  // The socket stays usable after each, as the pong tells.
  for (const [name, frames] of [
    ['responds to a ping with a pong (heartbeat)', []],
    ['drops a malformed (non-JSON) frame silently', ['not-json {}{']],
    ['drops a non-object JSON payload silently (string, number, array)', ['"hello"', '42', 'null', '[1]']],
    ['drops an unknown message type silently', ['{"type":"workspace-pretend","whatever":1}', '{"x":1}']],
    ['drops a binary frame silently (wire protocol is text-only)', [new TextEncoder().encode('{"type":"ping"}')]],
  ]) {
    it(name, async (t) => {
      const c = await connect(t, serverUrl)
      for (const frame of frames) c.ws.send(frame)
      await c.expectSilent(150)
      c.send({ type: 'ping' })
      assert.deepEqual(await c.recv(() => true), { type: 'pong' })
    })
  }

  // Closed while its signature is verified, the socket is unsubscribed before it subscribes. Left registered it would
  // leak, which doesn't show here; that a live peer is still served does.
  it('socket closing mid-subscribe-verify does not register the dead socket (audit round-12)', async (t) => {
    const kp = await makeKp()
    const racer = await connect(t, serverUrl)
    racer.send(await buildSubscribe(kp, null, racer.connectionNonce))
    racer.ws.close()
    await sleep(100)
    const live = await join(t, serverUrl, kp)
    const { id } = await save(await join(t, serverUrl, kp), kp, null, 'after-race')
    assert.equal((await live.recv(hasRevisions)).revisions[0].id, id, 'live peer received the broadcast')
  })

  it('demultiplexes by workspaceTag — one socket can subscribe to multiple workspaces', async (t) => {
    const x = await makeKp()
    const y = await makeKp()
    const [peer, sender] = await Promise.all([join(t, serverUrl, x), join(t, serverUrl, x)])
    await subscribe(peer, y)
    await subscribe(sender, y)
    const { id } = await save(sender, x, null, 'multi-tag')
    const state = await peer.recv(hasRevisions)
    assert.equal(state.workspaceTag, x.tag)
    assert.equal(state.revisions[0].id, id)
    // Nothing on Y, for either.
    await Promise.all([peer.expectSilent(200), sender.expectSilent(200)])
  })

  it('plain HTTP outside /api/sync → 404 not-found JSON with Connection: close', async () => {
    const res = await fetch(`${httpOrigin}/random/path`)
    assert.equal(res.status, 404)
    assert.equal(res.headers.get('content-type'), 'application/json')
    // Kept alive, an idle client would hold the socket open through SIGTERM.
    assert.equal(res.headers.get('connection'), 'close')
    assert.deepEqual(await res.json(), { error: 'not-found' })
  })

  it('GET /api/config → 200 server-info JSON (mode probe; e2e advertises e2e)', async () => {
    const res = await fetch(`${httpOrigin}/api/config`)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('content-type'), 'application/json')
    assert.deepEqual(await res.json(), { mode: 'e2e', managed: null })
  })

  // All of it must be written before the FIN: a misconfigured client then reads why, not ECONNRESET.
  it('WS upgrade outside /api/sync → 404 with JSON body (not just socket destroy)', async () => {
    // By hand, as an HTTP client hangs up on its own once it has the body. Read to the FIN.
    const socket = netConnect(port, '127.0.0.1')
    socket.write('GET /not-the-sync-path HTTP/1.1\r\nHost: relay\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n')
    assert.equal(
      await text(socket),
      'HTTP/1.1 404 Not Found\r\nContent-Type: application/json\r\nContent-Length: 21\r\nConnection: close\r\n\r\n{"error":"not-found"}',
    )
  })
})

describe('triage-sync server CLI', () => {
  it('reports the default storage paths under server-e2e/data in --help', () => {
    const { status, stdout } = spawnSync(process.execPath, ['server-e2e/index.ts', '--help'], { encoding: 'utf8' })
    assert.equal(status, 0)
    assert.match(stdout, /DB_PATH\s+sqlite file \(default:\s+server-e2e\/data\/data\.db\)/u)
    assert.match(stdout, /OBJSTORE_DIR\s+object store root \(default:\s+\.\/objstore/u)
    assert.match(stdout, /next to DB_PATH/u)
  })
})

describe('triage-sync server: graceful shutdown', () => {
  it('sends close code 1001 (going away) to live clients on SIGTERM', async (t) => {
    const { proc, serverUrl } = await boot(t)
    const { ws } = await connect(t, serverUrl)
    const closed = once(ws, 'close')
    const exited = once(proc, 'exit')
    proc.kill('SIGTERM')
    const [{ code }] = await closed
    assert.equal(code, 1001, 'graceful shutdown emits 1001')
    await exited
  })

  // The server waits a second for its peers and then drops them: sooner, it never waited; much later, it was at the
  // mercy of `ws`'s 30 s close timeout or Node's for a request.
  async function assertExitsAfterGrace(proc) {
    const sigtermAt = Date.now()
    const exited = once(proc, 'exit')
    proc.kill('SIGTERM')
    await exited
    const elapsed = Date.now() - sigtermAt
    assert.ok(elapsed < 5_000, `expected shutdown < 5 s with fallback; got ${elapsed} ms`)
    assert.ok(elapsed >= 800, `expected shutdown ≥ 800 ms (grace fired); got ${elapsed} ms`)
  }

  it('force-terminates an unresponsive client (audit round-11 F4)', async (t) => {
    const { proc, port } = await boot(t)
    const [, socket] = await once(requestUpgrade(port), 'upgrade')
    t.after(() => socket.destroy())
    socket.on('error', () => {}) // the server may reset it
    socket.resume() // reads the close frame, and never answers
    await assertExitsAfterGrace(proc)
  })

  it('an unfinished HTTP request does not stall SIGTERM beyond the grace', async (t) => {
    const { proc, port } = await boot(t)
    const req = request({ host: '127.0.0.1', port, method: 'POST', path: '/api/sync/save', headers: { Expect: '100-continue', 'Content-Length': '2' } })
    t.after(() => req.destroy())
    req.on('error', () => {}) // the server drops it
    req.flushHeaders()
    await once(req, 'continue') // it has the headers, and waits for a body that never comes
    await assertExitsAfterGrace(proc)
  })
})

// The expected origin is the Host's, or with TRUST_PROXY the forwarded one's. That is on by default only for a loopback
// bind, as behind nginx on the same host: on a public one an attacker's page could forge the headers to match its Origin.
// Browsers always send an Origin with a WebSocket handshake; what sends none is no browser, and is let in.
describe('triage-sync server: same-origin gate', () => {
  // The status a handshake with these headers gets from a server started with `env`.
  async function handshakes(t, env) {
    const { port } = await boot(t, env)
    return {
      ownOrigin: `http://127.0.0.1:${port}`,
      async status(headers) {
        const req = requestUpgrade(port, headers)
        const [res] = await Promise.race([once(req, 'upgrade'), once(req, 'response')])
        res.socket.destroy()
        return res.statusCode
      },
    }
  }
  const forwarded = { 'X-Forwarded-Host': 'triage.space', 'X-Forwarded-Proto': 'https' }

  it('HOST=127.0.0.1 (loopback): trusts X-Forwarded-* by default, gate accepts proxy-forwarded match', async (t) => {
    const { ownOrigin, status } = await handshakes(t, { HOST: '127.0.0.1' })
    assert.equal(await status({ Origin: 'https://evil.example' }), 403, 'foreign Origin denied')
    assert.equal(await status({ Origin: ownOrigin }), 101, 'matching Origin upgraded')
    assert.equal(await status({}), 101, 'missing Origin upgraded (non-browser)')
    assert.equal(await status({ Origin: 'https://triage.space', ...forwarded }), 101, 'X-Forwarded-Host honoured + Origin match')
    assert.equal(await status({ Origin: 'https://evil.example', ...forwarded }), 403, 'X-Forwarded-Host honoured + foreign Origin')
  })

  it('HOST=0.0.0.0 (public): ignores X-Forwarded-* by default, closes the attacker-forged-forwarded-host bypass', async (t) => {
    const { ownOrigin, status } = await handshakes(t, { HOST: '0.0.0.0' })
    assert.equal(await status({ Origin: 'https://triage.space', ...forwarded }), 403, 'attacker-forged X-Forwarded-* ignored')
    assert.equal(await status({ Origin: ownOrigin }), 101, 'Origin matching real Host upgrades on public bind')
  })

  it('TRUST_PROXY=1 explicit override: honours X-Forwarded-* even on public bind', async (t) => {
    const { status } = await handshakes(t, { HOST: '0.0.0.0', TRUST_PROXY: '1' })
    assert.equal(await status({ Origin: 'https://triage.space', ...forwarded }), 101)
  })

  it('TRUST_PROXY=0 explicit override: ignores X-Forwarded-* even on loopback bind', async (t) => {
    const { status } = await handshakes(t, { HOST: '127.0.0.1', TRUST_PROXY: '0' })
    assert.equal(await status({ Origin: 'https://triage.space', ...forwarded }), 403)
  })
})
