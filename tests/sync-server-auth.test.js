// The operator's password gate on the triage-sync relay. With a `password` in config.json, the first write to a
// workspace that isn't on the server takes an `authenticate` on that socket. Without one, or once the workspace has any
// row, nothing is gated.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { after, describe, it } from 'node:test'
import path from 'node:path'
import { bootServer } from './_helpers.js'
import { b64url, buildSave, chainOf, connect, isAck, makeKp, postSave, randomId, save, signPut, subscribe } from './_sync-wire.js'
import { tempDir } from './_temp-dir.js'

describe('triage-sync server: first-action password gate (no config)', async () => {
  const { serverUrl, teardown } = await bootServer()
  after(teardown)

  it('save against a fresh tag succeeds without authenticate when no password is configured', async (t) => {
    await save(await connect(t, serverUrl), await makeKp(), null, 'no-gate')
  })

  it('authenticate against an un-gated server still acks (so clients can replay a cached password idempotently)', async (t) => {
    const c = await connect(t, serverUrl)
    c.send({ type: 'authenticate', password: 'anything' })
    assert.deepEqual(await c.recv(() => true), { type: 'authenticated' })
  })
})

describe('triage-sync server: first-action password gate (password configured)', async () => {
  const password = 'correct horse battery staple'
  const { httpOrigin, serverUrl, teardown } = await bootServer({ config: { password } })
  after(teardown)

  async function authenticate(c) {
    c.send({ type: 'authenticate', password })
    await c.recv((m) => m.type === 'authenticated')
  }

  // A workspace that is on the server, and the id of its one revision.
  async function establish(t) {
    const kp = await makeKp()
    const c = await connect(t, serverUrl)
    await authenticate(c)
    return { kp, id: (await save(c, kp, null, 'created-once-authenticated')).id }
  }

  // The base lets the client match the reply to its pending save.
  const gatedSave = ({ tag }) => ({ type: 'unauthorized', kind: 'gated', workspaceTag: tag, base: null })

  it('save against a fresh tag is blocked with unauthorized { kind: "gated", workspaceTag, base }', async (t) => {
    const kp = await makeKp()
    const c = await connect(t, serverUrl)
    c.send((await buildSave(kp, null, 'gated-first-save')).msg)
    assert.deepEqual(await c.recv(() => true), gatedSave(kp))
    assert.deepEqual((await subscribe(c, kp)).revisions, [], 'gated save did not commit')
  })

  // No socket here to have authenticated, so any save to a new workspace is refused. The client then sends the frame.
  it('REST save against a fresh tag is blocked with 401 (new-workspace gate), nothing committed', async (t) => {
    const kp = await makeKp()
    const { msg } = await buildSave(kp, null, 'rest-gated-first')
    assert.deepEqual(await postSave(httpOrigin, msg), { status: 401, body: { reason: 'unauthorized' } })
    assert.deepEqual(await chainOf(t, serverUrl, kp), [], 'gated REST save did not commit')
  })

  it('REST save to an ALREADY-established workspace is allowed (gate is new-workspace-only)', async (t) => {
    const { kp, id } = await establish(t)
    const { status, body } = await postSave(httpOrigin, (await buildSave(kp, id, 'rest-gate-followup')).msg)
    assert.equal(status, 200)
    assert.equal(body.ok, true)
  })

  it('once a workspace exists, a NEW unauthenticated connection can save against it without authenticating', async (t) => {
    const { kp, id } = await establish(t)
    const c = await connect(t, serverUrl)
    c.send((await buildSave(kp, id, 'extends-the-chain')).msg)
    assert.equal((await c.recv(isAck)).base, id)
  })

  it('authenticate with the wrong password emits unauthorized { kind: "auth-failed" } and leaves the socket open', async (t) => {
    const c = await connect(t, serverUrl)
    c.send({ type: 'authenticate', password: 'nope' })
    assert.deepEqual(await c.recv(() => true), { type: 'unauthorized', kind: 'auth-failed' })
    await authenticate(c)
  })

  for (const [name, malformed] of [
    // `authenticate` isn't under the in-flight cap, so a peer could keep the event loop busy hashing these.
    ['authenticate with a megabyte-sized password drops silently (length cap)', 'x'.repeat(1024 * 1024)],
    ['authenticate with non-string password drops silently (wire-shape gate)', 12345],
  ]) {
    it(name, async (t) => {
      const c = await connect(t, serverUrl)
      c.send({ type: 'authenticate', password: malformed })
      await c.expectSilent(200)
      await authenticate(c)
    })
  }

  it('subscribe to an empty (never-created) workspace is NOT gated — returns an empty chain', async (t) => {
    const c = await connect(t, serverUrl)
    assert.deepEqual((await subscribe(c, await makeKp())).revisions, [])
    await c.expectSilent(150)
  })

  it('objstore-put-begin against a fresh tag is blocked with unauthorized { kind: "gated", workspaceTag, resourceTag }, and does NOT establish workspace existence', async (t) => {
    const kp = await makeKp()
    const c = await connect(t, serverUrl)
    const fields = { workspaceTag: kp.tag, resourceTag: randomId(16), prevVersion: null, prevIncarnation: null, expectedLength: 64, contentHash: randomId(32) }
    c.send({ type: 'objstore-put-begin', ...fields, signature: await signPut(kp.sk, fields, c.connectionNonce) })
    assert.deepEqual(await c.recv(() => true), { type: 'unauthorized', kind: 'gated', workspaceTag: kp.tag, resourceTag: fields.resourceTag })
    const other = await connect(t, serverUrl)
    other.send((await buildSave(kp, null, 'still-gated')).msg)
    assert.deepEqual(await other.recv(() => true), gatedSave(kp))
  })

  // An answer would tell someone who has the tag but not its key that the workspace is new here.
  it('save with a BAD signature on a gated server still drops silently (gate check runs AFTER sig verify)', async (t) => {
    const c = await connect(t, serverUrl)
    const { msg } = await buildSave(await makeKp(), null, 'attacker-payload')
    c.send({ ...msg, signature: b64url(new Uint8Array(64).fill(0xab)) })
    await c.expectSilent(200)
  })

  // The gate looks for the workspace before the commit, with no lock over both, so a peer's authenticated save in between
  // would let the other through. Two that aren't can't do that for each other.
  it('concurrent unauthenticated saves on a fresh tag both block (no commit slips through)', async (t) => {
    const kp = await makeKp()
    const { msg } = await buildSave(kp, null, 'concurrent-unauth')
    const both = [await connect(t, serverUrl), await connect(t, serverUrl)]
    for (const c of both) c.send(msg)
    for (const c of both) assert.deepEqual(await c.recv(() => true), gatedSave(kp))
    assert.deepEqual(await chainOf(t, serverUrl, kp), [])
  })
})

describe('triage-sync server: malformed config', () => {
  for (const [name, config, complaint] of [
    ['startup fails loud on a non-JSON config file', 'not json {', /Failed to parse/u],
    ['startup fails loud when password is a non-string non-null value', '{"password":1234}', /password.*string/iu],
  ]) {
    it(name, async (t) => {
      const dir = await tempDir(t)
      const CONFIG_PATH = path.join(dir, 'config.json')
      writeFileSync(CONFIG_PATH, config)
      const { status, stderr } = spawnSync(process.execPath, ['server-e2e/index.ts'], {
        env: { ...process.env, PORT: '0', HOST: '127.0.0.1', DB_PATH: path.join(dir, 'data.db'), CONFIG_PATH }, encoding: 'utf8', timeout: 10_000,
      })
      assert.ok(status > 0, `exits non-zero by itself, got ${status}`)
      assert.match(stderr, complaint)
    })
  }
})
