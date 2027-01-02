// The v1.objstore extension end to end: the real server in a child process, driven over its two planes.
//   WS:   workspace-subscribe (attaches to broadcasts, and its ack is the inventory), objstore-put-begin and
//         objstore-fetch (each for a token), objstore-delete
//   REST: PUT and GET /api/objstore/{tag}/{res}, the raw ciphertext under `Authorization: Bearer <token>`

import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import { Buffer } from 'node:buffer'
import { once } from 'node:events'
import { rmSync } from 'node:fs'
import { request } from 'node:http'
import path from 'node:path'
import { signObjstoreDeleteRest } from '../client/sync/objstore-crypto.ts'
import { MAX_RESOURCES_PER_WORKSPACE } from '../server-e2e/objstore/store.ts'
import { bootServer } from './_helpers.js'
import { connect, join, makeKp, randomId, signLines, signPut, subscribe } from './_sync-wire.js'

const server = await bootServer()
after(server.teardown)
const { httpOrigin, serverUrl } = server

// `prev` is the row a write expects to replace, by what the server said of it: a version and its incarnation, which go
// together. None says there is no such row yet: both are null. The server reads no content, so any hash will do.
const expecting = (prev) => ({ prevVersion: prev?.version ?? null, prevIncarnation: prev === null ? null : prev.incarnation })
function putFields(kp, resourceTag, expectedLength, prev = null) {
  return { workspaceTag: kp.tag, resourceTag, ...expecting(prev), expectedLength, contentHash: randomId(32) }
}

// Requests are signed over the challenge of their connection, this one's or, for a replay, another's.
async function beginPut(c, { sk }, fields, connectionNonce = c.connectionNonce) {
  c.send({ type: 'objstore-put-begin', ...fields, signature: await signPut(sk, fields, connectionNonce) })
}
async function sendDelete(c, { sk, tag }, resourceTag, prev, connectionNonce = c.connectionNonce) {
  const { prevVersion, prevIncarnation } = expecting(prev)
  const signature = await signLines(sk, 'deepview-objstore.v1.delete', tag, resourceTag, prevVersion, prevIncarnation, connectionNonce)
  c.send({ type: 'objstore-delete', workspaceTag: tag, resourceTag, prevVersion, prevIncarnation, signature })
}
async function beginFetch(c, { sk, tag }, resourceTag) {
  c.send({ type: 'objstore-fetch', workspaceTag: tag, resourceTag, signature: await signLines(sk, 'deepview-objstore.v1.fetch', tag, resourceTag, c.connectionNonce) })
}

const is = (type, kp, resourceTag) => (m) => m.type === type && m.workspaceTag === kp.tag && m.resourceTag === resourceTag

async function putToken(c, kp, fields) {
  await beginPut(c, kp, fields)
  return c.recv(is('objstore-put-token', kp, fields.resourceTag))
}
async function getToken(c, kp, resourceTag) {
  await beginFetch(c, kp, resourceTag)
  return c.recv(is('objstore-fetch-token', kp, resourceTag))
}

const bearer = ({ token }) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' })
const upload = (token, body) => fetch(httpOrigin + token.urlPath, { method: 'PUT', headers: bearer(token), body })
const download = (token) => fetch(httpOrigin + token.urlPath, { headers: bearer(token) })

// Uploads from a subscribed socket, and takes its broadcast, which the sender gets too: a PUT doesn't say whose it is.
async function store(c, kp, resourceTag, bytes, prev = null) {
  const res = await upload(await putToken(c, kp, putFields(kp, resourceTag, bytes.length, prev)), bytes)
  assert.equal(res.status, 200)
  await c.recv(is('objstore-put', kp, resourceTag))
  return res.json()
}
async function read(c, kp, resourceTag) {
  const res = await download(await getToken(c, kp, resourceTag))
  assert.equal(res.status, 200)
  return Buffer.from(await res.arrayBuffer())
}
const inventory = async (c, kp) => (await subscribe(c, kp)).resources

// Each test has a workspace of its own, so they share the server and run at once.
describe('v1.objstore server (REST-primary)', { concurrency: true }, () => {
  it('put → list → fetch round-trips a small payload byte-for-byte (REST plane)', async (t) => {
    const kp = await makeKp()
    const c = await join(t, serverUrl, kp)
    const payload = Buffer.from('opaque ciphertext bytes the relay never reads')
    const stored = await store(c, kp, 'r-1', payload)
    assert.equal(stored.version, 1)
    assert.equal(stored.contentLength, payload.length)
    const [{ signature: _, ...listed }, ...others] = await inventory(c, kp)
    assert.deepEqual(listed, { resourceTag: 'r-1', ...stored })
    assert.deepEqual(others, [])
    assert.equal((await getToken(c, kp, 'r-1')).contentHash, stored.contentHash)
    assert.deepEqual(await read(c, kp, 'r-1'), payload)
  })

  it('resources persist across reconnects (same DB, fresh socket)', async (t) => {
    const kp = await makeKp()
    const first = await join(t, serverUrl, kp)
    const payload = Buffer.from('persisted-bytes')
    await store(first, kp, 'r-persist', payload)
    first.ws.close()
    const second = await connect(t, serverUrl)
    assert.deepEqual((await inventory(second, kp)).map((r) => [r.resourceTag, r.version]), [['r-persist', 1]])
    assert.deepEqual(await read(second, kp, 'r-persist'), payload)
  })

  it('broadcasts objstore-put to peers after a successful REST PUT commit', async (t) => {
    const kp = await makeKp()
    const sender = await join(t, serverUrl, kp)
    const peer = await join(t, serverUrl, kp)
    const payload = Buffer.from('broadcast-payload')
    assert.equal((await upload(await putToken(sender, kp, putFields(kp, 'broadcast-r', payload.length)), payload)).status, 200)
    for (const c of [peer, sender]) {
      const { version, contentLength } = await c.recv(is('objstore-put', kp, 'broadcast-r'))
      assert.deepEqual({ version, contentLength }, { version: 1, contentLength: payload.length })
    }
  })

  for (const [plane, drop] of Object.entries({
    async WS(c, kp, stored) {
      await sendDelete(c, kp, 'soon-deleted', stored)
      return c.recv(is('objstore-deleted-ack', kp, 'soon-deleted'))
    },
    async REST(c, { sk, tag }, stored) {
      const fields = { workspaceTag: tag, resourceTag: 'soon-deleted', ...expecting(stored) }
      const ts = Date.now()
      const res = await fetch(`${httpOrigin}/api/objstore/${tag}/soon-deleted`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'delete', ...fields, ts, signature: await signObjstoreDeleteRest(sk, fields, ts) }),
      })
      assert.equal(res.status, 200)
      return res.json()
    },
  })) {
    it(`${plane} DELETE broadcasts the dropped version and incarnation to peers`, async (t) => {
      const kp = await makeKp()
      const c = await join(t, serverUrl, kp)
      const peer = await join(t, serverUrl, kp)
      const stored = await store(c, kp, 'soon-deleted', Buffer.from('bytes'))
      assert.equal((await drop(c, kp, stored)).deletedVersion, 1)
      const { version, incarnation } = await peer.recv(is('objstore-deleted', kp, 'soon-deleted'))
      assert.deepEqual({ version, incarnation }, { version: 1, incarnation: stored.incarnation })
    })
  }

  // No tombstone: whoever connects after a delete sees no record, and a PUT of the name makes a new row. What was
  // known of the old one is no way in, which the incarnation is there for, as versions start over.
  it('PUT after DELETE — version restarts at 1 (no tombstone), prevVersion=null required', async (t) => {
    const kp = await makeKp()
    const c = await join(t, serverUrl, kp)
    const old = await store(c, kp, 'r-recycle', Buffer.from('v1-bytes'))
    await sendDelete(c, kp, 'r-recycle', old)
    await c.recv(is('objstore-deleted-ack', kp, 'r-recycle'))
    assert.deepEqual(await inventory(await connect(t, serverUrl), kp), [])
    await beginPut(c, kp, putFields(kp, 'r-recycle', 10, old))
    assert.deepEqual(await c.recv((m) => m.type === 'objstore-conflict'), {
      type: 'objstore-conflict', action: 'put', workspaceTag: kp.tag, resourceTag: 'r-recycle',
    })
    assert.equal((await store(c, kp, 'r-recycle', Buffer.from('reborn'))).version, 1)
  })

  for (const [name, action, send] of [
    ['rejects PUT with stale prevVersion → emits objstore-conflict echoing current row', 'put', (c, kp) => beginPut(c, kp, putFields(kp, 'r-conflict', 6))],
    ['DELETE with prevVersion=null when the row exists → conflict (not silent succeed)', 'delete', (c, kp) => sendDelete(c, kp, 'r-conflict', null)],
  ]) {
    it(name, async (t) => {
      const kp = await makeKp()
      const c = await join(t, serverUrl, kp)
      const stored = await store(c, kp, 'r-conflict', Buffer.from('present'))
      await send(c, kp)
      const { current, ...conflict } = await c.recv((m) => m.type === 'objstore-conflict')
      assert.deepEqual(conflict, { type: 'objstore-conflict', action, workspaceTag: kp.tag, resourceTag: 'r-conflict' })
      // The row as it goes on the wire, without the server's own columns, such as `putAt`.
      assert.deepEqual(current, { resourceTag: 'r-conflict', ...stored, signature: current.signature })
      assert.ok(current.signature)
      assert.deepEqual(await inventory(c, kp), [current], 'and it is still there')
    })
  }

  for (const [name, prev, reply] of [
    ['idempotent DELETE on a missing resource (prevVersion=null) → ack with deletedVersion=0', null, { type: 'objstore-deleted-ack', deletedVersion: 0 }],
    ['DELETE with non-null prevVersion on a missing resource → objstore-delete-error { reason: "not-found" }', { version: 1, incarnation: randomId(16) },
      { type: 'objstore-delete-error', reason: 'not-found' }],
  ]) {
    it(name, async (t) => {
      const kp = await makeKp()
      const c = await connect(t, serverUrl)
      await sendDelete(c, kp, 'never-existed', prev)
      assert.deepEqual(await c.recv(() => true), { workspaceTag: kp.tag, resourceTag: 'never-existed', ...reply })
    })
  }

  // It's signed as an empty line either way.
  it('put-begin and DELETE that leave prevIncarnation out are taken as with a null one', async (t) => {
    const kp = await makeKp()
    const c = await connect(t, serverUrl)
    const prev = { version: null }
    await putToken(c, kp, putFields(kp, 'r-new', 4, prev))
    await sendDelete(c, kp, 'r-new', prev)
    assert.equal((await c.recv(is('objstore-deleted-ack', kp, 'r-new'))).deletedVersion, 0)
  })

  it('drops a put-begin with a forged signature silently (no token issued)', async (t) => {
    const kp = await makeKp()
    const c = await connect(t, serverUrl)
    await beginPut(c, await makeKp(), putFields(kp, 'r-forge', 4))
    await c.expectSilent(200)
  })

  // A replayed delete could hit again and again, as versions start over with each new row.
  it('drops an objstore-delete signed with a different connection-nonce → cross-connection replay protection', async (t) => {
    const kp = await makeKp()
    const author = await join(t, serverUrl, kp)
    const replayer = await join(t, serverUrl, kp)
    const stored = await store(author, kp, 'r-replay-target', Buffer.from('victim'))
    await replayer.recv(is('objstore-put', kp, 'r-replay-target'))
    await sendDelete(replayer, kp, 'r-replay-target', stored, author.connectionNonce)
    await replayer.expectSilent(200)
    assert.equal((await inventory(replayer, kp)).length, 1, 'replayed delete must not drop the row')
  })

  // A replayed put-begin would get a token to upload anything under the hash its author signed.
  it('drops an objstore-put-begin signed with a different connection-nonce → cross-connection replay protection', async (t) => {
    const kp = await makeKp()
    const author = await connect(t, serverUrl)
    const replayer = await connect(t, serverUrl)
    await beginPut(replayer, kp, putFields(kp, 'r-put-replay', 8), author.connectionNonce)
    await replayer.expectSilent(200)
  })

  for (const [name, unsafe] of [
    ['put-begin with NaN / non-safe-int expectedLength → silent drop (no token issued)',
      [{ expectedLength: Number.NaN }, { expectedLength: -1 }, { expectedLength: Number.MAX_SAFE_INTEGER + 1 }]],
    ['put-begin with non-safe-int prevVersion → silent drop (handler gate matches sig-verifier)',
      [Number.MAX_SAFE_INTEGER + 1, 1.5].map((version) => expecting({ version, incarnation: randomId(16) }))],
  ]) {
    it(name, async (t) => {
      const kp = await makeKp()
      const c = await connect(t, serverUrl)
      const fields = putFields(kp, 'r-unsafe', 8)
      for (const change of unsafe) {
        await beginPut(c, kp, { ...fields, ...change })
        await c.expectSilent(150)
      }
      await putToken(c, kp, fields) // as it was, it gets one on the same socket
    })
  }

  for (const [name, suffix, authorization, status, error] of [
    ['REST PUT without a token → 401', '', {}, 401, 'unauthorized'],
    ['REST PUT with a forged token → 401', '', { authorization: 'Bearer aaaaaaaa.bbbbbbbb' }, 401, 'unauthorized'],
    // So that a proxy that adds one is noticed.
    ['REST PUT URL with a trailing slash → 404 (regex is exact-match)', '/', { authorization: 'Bearer x.y' }, 404, 'not-found'],
  ]) {
    it(name, async () => {
      const res = await fetch(`${httpOrigin}/api/objstore/${(await makeKp()).tag}/some-resource${suffix}`, {
        method: 'PUT', headers: { 'content-type': 'application/octet-stream', ...authorization }, body: Buffer.from('x'),
      })
      assert.equal(res.status, status)
      assert.deepEqual(await res.json(), { error })
    })
  }

  // A token for a PUT of `length` bytes, at a resource yet to exist.
  async function newPutToken(t, kp, resourceTag, length) {
    return putToken(await connect(t, serverUrl), kp, putFields(kp, resourceTag, length))
  }

  it('REST PUT with a token whose payload res does not match the URL → 401', async (t) => {
    const token = await newPutToken(t, await makeKp(), 'r-a', 4)
    const res = await upload({ ...token, urlPath: token.urlPath.replace('/r-a', '/r-b') }, Buffer.alloc(4))
    assert.equal(res.status, 401)
  })

  it('REST PUT with mismatched Content-Length → 400 length-mismatch', async (t) => {
    const res = await upload(await newPutToken(t, await makeKp(), 'r-bad-len', 100), Buffer.alloc(50))
    assert.equal(res.status, 400)
    assert.deepEqual(await res.json(), { error: 'length-mismatch' })
  })

  it('REST PUT without a Content-Length header → 411 length-required', async (t) => {
    const token = await newPutToken(t, await makeKp(), 'r-no-len', 4)
    // A stream is sent chunked, without one.
    const res = await fetch(httpOrigin + token.urlPath, { method: 'PUT', headers: bearer(token), body: new Blob(['abcd']).stream(), duplex: 'half' })
    assert.equal(res.status, 411)
    assert.deepEqual(await res.json(), { error: 'length-required' })
  })

  it('REST PUT with Content-Length > 100 MiB → 411 length-required', async (t) => {
    const token = await newPutToken(t, await makeKp(), 'r-oversize', 1)
    // Refused on the headers alone, before the staging file is opened; `fetch` won't send them without the body.
    const req = request(httpOrigin + token.urlPath, { method: 'PUT', headers: { ...bearer(token), 'content-length': 200 * 1024 * 1024 } })
    t.after(() => req.destroy())
    req.flushHeaders()
    const [res] = await once(req, 'response')
    assert.equal(res.statusCode, 411)
  })

  // That a body can't outgrow its Content-Length isn't tested: Node's own parser answers 400 before rest.ts can count.

  it('REST PUT replayed with the same token → 410 gone (single-use)', async (t) => {
    const token = await newPutToken(t, await makeKp(), 'r-once', 4)
    assert.equal((await upload(token, Buffer.from('once'))).status, 200)
    const replay = await upload(token, Buffer.from('once'))
    assert.equal(replay.status, 410)
    assert.deepEqual(await replay.json(), { error: 'gone' })
  })

  // A fault of the server's disk, which a client mustn't take for an upload it aborted itself.
  it('REST PUT with a missing .staging dir under the token → 500 io-error (not 400 aborted)', async (t) => {
    const kp = await makeKp()
    const token = await newPutToken(t, kp, 'r-enoent', 4)
    rmSync(path.join(server.serverDir, 'objstore', kp.tag, '.staging'), { recursive: true })
    const res = await upload(token, Buffer.from('lost'))
    assert.equal(res.status, 500)
    assert.deepEqual(await res.json(), { error: 'io-error' })
  })

  it('REST GET token whose version is stale (resource overwritten) → 404', async (t) => {
    const kp = await makeKp()
    const c = await join(t, serverUrl, kp)
    const v1 = await store(c, kp, 'r-stale-ver', Buffer.from('v1'))
    const token = await getToken(c, kp, 'r-stale-ver')
    assert.equal((await store(c, kp, 'r-stale-ver', Buffer.from('v2'), v1)).version, 2)
    assert.equal((await download(token)).status, 404)
  })

  it('GET-token used on PUT method (and vice versa) → 405 method-not-allowed', async (t) => {
    const kp = await makeKp()
    const c = await join(t, serverUrl, kp)
    const stored = await store(c, kp, 'r-op-mix', Buffer.from('payload'))
    assert.equal((await upload(await getToken(c, kp, 'r-op-mix'), Buffer.from('x'))).status, 405)
    assert.equal((await download(await putToken(c, kp, putFields(kp, 'r-op-mix', 1, stored)))).status, 405)
  })

  it('multiple resources per workspace — list aggregates; fetch isolates per resource', async (t) => {
    const kp = await makeKp()
    const c = await join(t, serverUrl, kp)
    const payloads = { 'r-a': Buffer.from('alpha'), 'r-b': Buffer.from('beta-payload-is-longer'), 'r-c': Buffer.from('g') }
    for (const [name, payload] of Object.entries(payloads)) await store(c, kp, name, payload)
    assert.deepEqual((await inventory(c, kp)).map((r) => r.resourceTag).toSorted(), ['r-a', 'r-b', 'r-c'])
    for (const [name, payload] of Object.entries(payloads)) assert.deepEqual(await read(c, kp, name), payload)
  })

  it('cross-workspace isolation — putting under tagA does not surface in tagB list', async (t) => {
    const a = await makeKp()
    const b = await makeKp()
    const c = await join(t, serverUrl, a)
    await subscribe(c, b)
    await store(c, a, 'r-shared-name', Buffer.from('A-bytes'))
    assert.deepEqual(await inventory(c, b), [], 'tagB must not see tagA resources')
    await beginFetch(c, b, 'r-shared-name')
    assert.deepEqual(await c.recv(() => true), { type: 'objstore-fetch-not-found', workspaceTag: b.tag, resourceTag: 'r-shared-name' })
  })

  // Otherwise whoever captured a put-begin could replay it to attach.
  it('put-begin from a non-subscribed socket does NOT auto-subscribe (no future broadcasts)', async (t) => {
    const kp = await makeKp()
    const writer = await connect(t, serverUrl)
    assert.equal((await upload(await putToken(writer, kp, putFields(kp, 'r-write-only', 1)), Buffer.from('p'))).status, 200)
    await store(await join(t, serverUrl, kp), kp, 'r-peer-bcast', Buffer.from('q'))
    await writer.expectSilent(200)
  })

  // Nothing is locked: both get their token while there is no row, and the version compare-and-set of the commit decides.
  it('two concurrent commits on the same resource — exactly one wins, the other gets 409', async (t) => {
    const kp = await makeKp()
    const c = await connect(t, serverUrl)
    const payload = Buffer.from('race')
    const tokens = [await putToken(c, kp, putFields(kp, 'r-race', payload.length)), await putToken(c, kp, putFields(kp, 'r-race', payload.length))]
    const responses = await Promise.all(tokens.map((token) => upload(token, payload)))
    assert.deepEqual(responses.map((r) => r.status).toSorted(), [200, 409])
    const { error, currentVersion } = await responses.find((r) => r.status === 409).json()
    // The version lets its retry build on the live row.
    assert.deepEqual({ error, currentVersion }, { error: 'conflict', currentVersion: 1 })
  })

  // One upload at a time holds a token's staging slot. Others, as of an over-eager retry layer, are turned away before they
  // write: with 409 while it's in flight, and 410 once it's done. Let in, they would truncate the file under it (400
  // size-mismatch, 500 on promotion) and possibly leave no winner.
  it('concurrent PUTs with the same put-token — exactly one commits, the other loses without corrupting the blob', async (t) => {
    const kp = await makeKp()
    const c = await connect(t, serverUrl)
    const payload = Buffer.from('replay-bytes')
    const token = await putToken(c, kp, putFields(kp, 'r-concurrent-replay', payload.length))
    // In flight, its body yet to come.
    const first = request(httpOrigin + token.urlPath, { method: 'PUT', headers: { ...bearer(token), expect: '100-continue', 'content-length': payload.length } })
    first.flushHeaders()
    await once(first, 'continue')
    assert.equal((await upload(token, payload)).status, 409)
    first.end(payload)
    const [res] = await once(first, 'response')
    res.resume()
    assert.equal(res.statusCode, 200)
    assert.deepEqual(await read(c, kp, 'r-concurrent-replay'), payload)
  })

  it('many concurrent PUTs replaying ONE token — in-flight guard admits exactly one writer; all losers 409/410, never 400/500', async (t) => {
    const kp = await makeKp()
    const c = await connect(t, serverUrl)
    const payload = Buffer.from('one-token-many-puts')
    const token = await putToken(c, kp, putFields(kp, 'r-inflight-fanout', payload.length))
    const statuses = (await Promise.all(Array.from({ length: 6 }, () => upload(token, payload)))).map((r) => r.status)
    assert.equal(statuses.filter((s) => s === 200).length, 1, `exactly one PUT commits; got ${statuses}`)
    assert.ok(statuses.every((s) => s === 200 || s === 409 || s === 410), `the rest are turned away; got ${statuses}`)
    assert.deepEqual(await read(c, kp, 'r-inflight-fanout'), payload)
  })

  it('101st NEW resource per workspace → objstore-put-error { reason: workspace-full } (H1 cap)', async (t) => {
    const kp = await makeKp()
    const c = await join(t, serverUrl, kp)
    const stored = []
    for (let i = 0; i < MAX_RESOURCES_PER_WORKSPACE; i++) stored.push(await store(c, kp, `r-fill-${i}`, Buffer.from('xxxx')))
    await beginPut(c, kp, putFields(kp, 'r-one-too-many', 4))
    assert.deepEqual(await c.recv(() => true), { type: 'objstore-put-error', workspaceTag: kp.tag, resourceTag: 'r-one-too-many', reason: 'workspace-full' })
    // One that is there can still be replaced.
    await store(c, kp, 'r-fill-0', Buffer.from('yyyyyyyy'), stored[0])
  })

  // The row or its bytes may be gone by the time they're asked for, but a 200 is v1 and all of it. 64 KiB take the
  // response several ticks, and v2 is shorter so that a mix would show.
  for (const [name, interfere] of [
    ['GET race against concurrent DELETE returns either intact v1 bytes (fd pinned) or 404/503', sendDelete],
    ['GET race against concurrent PUT v2 returns either intact v1 bytes or 404/503',
      (c, kp, resourceTag, v1) => store(c, kp, resourceTag, crypto.getRandomValues(Buffer.alloc(32 * 1024)), v1)],
  ]) {
    it(name, async (t) => {
      const kp = await makeKp()
      const c = await join(t, serverUrl, kp)
      const payload = crypto.getRandomValues(Buffer.alloc(64 * 1024))
      const v1 = await store(c, kp, 'r-race', payload)
      const token = await getToken(c, kp, 'r-race')
      const [res] = await Promise.all([download(token), interfere(c, kp, 'r-race', v1)])
      const body = Buffer.from(await res.arrayBuffer())
      if (res.status === 200) assert.deepEqual(body, payload)
      else assert.ok([404, 503].includes(res.status), `acceptable status under race: got ${res.status}`)
    })
  }
})
