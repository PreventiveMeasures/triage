// Saves and subscribes that contend on the triage-sync relay, over real sockets. What one client sends at a
// time, and what the server refuses, is in sync-server.test.js.
//
// `commitRevision` keeps a chain from forking without a write lock: its one gated INSERT reads the head and
// MAX(seq) from a single snapshot, and UNIQUE(workspace_tag, seq) rejects a racer on the same seq.

import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { bootServer } from './_helpers.js'
import { buildSave, chainOf, connect, hasRevisions, ids, isAck, join, makeKp, save, subscribe } from './_sync-wire.js'

const server = await bootServer()
after(server.teardown)
const { serverUrl } = server

// A save's broadcast carries that one revision.
const isBroadcast = (m) => hasRevisions(m) && m.revisions.length === 1
const isSaveError = (m) => m.type === 'workspace-save-error'
const anything = () => true

const sockets = (n, open) => Promise.all(Array.from({ length: n }, open))

// Each revision is based on the one before it, the first on `from`.
function assertContinuousChain(revisions, from = null) {
  assert.deepEqual(revisions.map((r) => r.base), [from, ...ids(revisions)].slice(0, revisions.length))
}

// Each socket saves on `base` in the same tick. One is acked, and its revision's id returned. The others get the chain
// since `base`, and right after it the typed error, by which time the client has cleared its pending save. Racers don't
// subscribe, here or below: a peer's broadcast looks just like their own catch-up.
async function raceOn(base, racers, kp, label) {
  const saves = []
  for (const i of racers.keys()) saves.push(await buildSave(kp, base, `${label}-${i}`))
  for (const [i, c] of racers.entries()) c.send(saves[i].msg)
  const replies = await Promise.all(racers.map((c) => c.recv(anything)))
  const winner = replies.findIndex(isAck)
  for (const [i, c] of racers.entries()) {
    if (i === winner) {
      assert.equal(replies[i].id, saves[i].id, `${label}: the winner's save is acked`)
      continue
    }
    assert.equal(replies[i].type, 'workspace-state', `${label}: one winner, and a catch-up before the error for the rest`)
    assert.deepEqual(ids(replies[i].revisions), [saves[winner]?.id], `${label}: every loser sees the same winner`)
    assert.deepEqual(await c.recv(anything), { type: 'workspace-save-error', workspaceTag: kp.tag, base, reason: 'stale-base' })
  }
  return saves[winner].id
}

// Sends one save after the other, each once its base is acked: signatures are verified concurrently, so unpaced
// saves of one socket commit in any order.
async function saveChain(c, kp, base, count, label) {
  const saved = []
  for (let i = 0; i < count; i++) saved.push((await save(c, kp, saved.at(-1) ?? base, `${label}-${i}`)).id)
  return saved
}

// That many saves on one base, all in one tick.
async function burst(c, kp, count) {
  const saves = []
  for (let i = 0; i < count; i++) saves.push(await buildSave(kp, null, `burst-${i}`))
  for (const { msg } of saves) c.send(msg)
}

// Every one of them is answered: with an ack, or an error.
async function burstReplies(c, count) {
  const replies = []
  for (let i = 0; i < count; i++) replies.push(await c.recv((m) => isAck(m) || isSaveError(m)))
  return replies
}

// Each test has a workspace of its own, and it's within one that they race, so they can run at once.
describe('triage-sync server races', { concurrency: true }, () => {
  it('10 sockets racing on the SAME base: exactly one ack, 9 stale-base; chain has exactly one revision', async (t) => {
    const kp = await makeKp()
    const winner = await raceOn(null, await sockets(10, () => connect(t, serverUrl)), kp, 'racer')
    assert.deepEqual(ids(await chainOf(t, serverUrl, kp)), [winner], 'no fork')
  })

  it('chain has no fork even when racers commit, retry, race, retry — 5 generations', async (t) => {
    const kp = await makeKp()
    const racers = await sockets(3, () => connect(t, serverUrl))
    const winners = []
    for (let gen = 0; gen < 5; gen++) winners.push(await raceOn(winners.at(-1) ?? null, racers, kp, `gen-${gen}`))
    const chain = await chainOf(t, serverUrl, kp)
    assert.deepEqual(ids(chain), winners)
    assertContinuousChain(chain)
  })

  it('chain has no gaps after a burst of 30 saves from 3 racers retrying on stale-base', async (t) => {
    const kp = await makeKp()
    const racers = await sockets(3, () => connect(t, serverUrl))
    const landed = await Promise.all(racers.map(async (c, racer) => {
      const mine = []
      let head = null
      let attempts = 0
      while (mine.length < 10) {
        const { msg, id } = await buildSave(kp, head, `racer-${racer}-attempt-${attempts++}`)
        c.send(msg)
        const reply = await c.recv((m) => isAck(m) || hasRevisions(m))
        if (isAck(reply)) mine.push(id)
        head = isAck(reply) ? id : reply.revisions.at(-1).id
      }
      return mine
    }))
    const chain = await chainOf(t, serverUrl, kp)
    assert.deepEqual(ids(chain).toSorted(), landed.flat().toSorted())
    assertContinuousChain(chain)
  })

  // Identical bytes have one id, and the loser of the commit finds it there.
  it('same content from two sockets concurrently: both get ack, chain has exactly one revision', async (t) => {
    const kp = await makeKp()
    const both = await sockets(2, () => join(t, serverUrl, kp))
    const { msg, id } = await buildSave(kp, null, 'shared-content')
    for (const c of both) c.send(msg)
    await Promise.all(both.map((c) => c.recv((m) => isAck(m) && m.id === id)))
    assert.deepEqual(ids(await chainOf(t, serverUrl, kp)), [id])
  })

  it('20 retransmits of the same save from the same socket all ack; chain has exactly one revision', async (t) => {
    const kp = await makeKp()
    const c = await join(t, serverUrl, kp)
    const { msg, id } = await buildSave(kp, null, 'retransmit-storm')
    for (let i = 0; i < 20; i++) c.send(msg)
    for (let i = 0; i < 20; i++) assert.equal((await c.recv(isAck)).id, id)
    assert.deepEqual(ids(await chainOf(t, serverUrl, kp)), [id])
  })

  it('same plaintext + nonce but DIFFERENT keyframe flag = distinct ids; both land on the chain', async (t) => {
    const kp = await makeKp()
    const c = await join(t, serverUrl, kp)
    // The keyframe first, since a chain is read from its last one on.
    const { msg: { nonce, ciphertext }, id } = await save(c, kp, null, 'shared-plaintext', { keyframe: true })
    const delta = await save(c, kp, id, 'shared-plaintext', { nonce })
    assert.notEqual(delta.id, id)
    assert.deepEqual((await chainOf(t, serverUrl, kp)).map((r) => [r.id, r.keyframe, r.nonce, r.ciphertext]), [
      [id, true, nonce, ciphertext], [delta.id, false, nonce, ciphertext],
    ])
  })

  it('one socket subscribed to 5 tags: concurrent saves on each tag stay isolated', async (t) => {
    const kps = await Promise.all(Array.from({ length: 5 }, makeKp))
    const c = await connect(t, serverUrl)
    const observer = await connect(t, serverUrl)
    for (const kp of kps) await Promise.all([subscribe(c, kp), subscribe(observer, kp)])
    const saves = await Promise.all(kps.map((kp) => buildSave(kp, null, 'payload')))
    for (const { msg } of saves) c.send(msg)
    const expected = kps.map((kp, i) => [kp.tag, saves[i].id]).toSorted()
    const acked = []
    const broadcast = []
    for (const _ of kps) {
      const ack = await c.recv(isAck)
      acked.push([ack.workspaceTag, ack.id])
      const state = await observer.recv(isBroadcast)
      broadcast.push([state.workspaceTag, state.revisions[0].id])
    }
    assert.deepEqual(acked.toSorted(), expected)
    assert.deepEqual(broadcast.toSorted(), expected)
    for (const [i, kp] of kps.entries()) assert.deepEqual(ids(await chainOf(t, serverUrl, kp)), [saves[i].id])
  })

  it('save on tag-A is NOT broadcast to a subscriber on tag-B (cross-tag isolation)', async (t) => {
    const a = await makeKp()
    const writer = await join(t, serverUrl, a)
    const peer = await join(t, serverUrl, await makeKp())
    await save(writer, a, null, 'tag-A-only')
    await peer.expectSilent(200)
  })

  it('a subscriber that closes mid-broadcast does NOT abort the broadcast for remaining peers', async (t) => {
    const kp = await makeKp()
    // Before the others, and so ahead of them in a broadcast.
    const dying = await join(t, serverUrl, kp)
    const survivors = await sockets(5, () => join(t, serverUrl, kp))
    const writer = await join(t, serverUrl, kp)
    dying.ws.close()
    await sleep(100)
    const { id } = await save(writer, kp, null, 'survives-dead-peer')
    for (const c of survivors) assert.deepEqual(ids((await c.recv(isBroadcast)).revisions), [id])
  })

  it('100 base-chained saves on one socket reach all subscribers in chain order', async (t) => {
    const kp = await makeKp()
    const writer = await join(t, serverUrl, kp)
    const peer = await join(t, serverUrl, kp)
    const sent = await saveChain(writer, kp, null, 100, 'save')
    const received = []
    for (const _ of sent) received.push((await peer.recv(isBroadcast)).revisions[0])
    assert.deepEqual(ids(received), sent)
    assertContinuousChain(received)
  })

  // Any of these may be verified, and so tried, before its base is committed. Whatever lands is one chain.
  it('unpaced rapid saves on the same socket can race the verify queue: gated commit prevents a fork', async (t) => {
    const kp = await makeKp()
    const writer = await connect(t, serverUrl)
    const sent = []
    for (let i = 0; i < 5; i++) {
      const { msg, id } = await buildSave(kp, sent.at(-1) ?? null, `unpaced-${i}`)
      writer.send(msg)
      sent.push(id)
    }
    const replies = []
    for (const _ of sent) replies.push(await writer.recv((m) => isAck(m) || m.type === 'workspace-state'))
    const acked = ids(replies.filter(isAck))
    for (const id of acked) assert.ok(sent.includes(id), `acked id ${id} matches a sent id`)
    const chain = await chainOf(t, serverUrl, kp)
    assertContinuousChain(chain)
    assert.deepEqual(ids(chain).toSorted(), acked.toSorted(), 'chain matches the acked set exactly — no fork, no orphans')
  })

  // The chain is read after the signature is verified, so a save committed in between may be in it. If not, it's broadcast.
  it('subscribe arriving WHILE a save is mid-commit on another socket: subscriber\'s chain catches the commit', async (t) => {
    const kp = await makeKp()
    const writer = await join(t, serverUrl, kp)
    const seed = await save(writer, kp, null, 'pre-subscribe')
    const peer = await connect(t, serverUrl)
    const { msg, id } = await buildSave(kp, seed.id, 'concurrent-with-subscribe')
    writer.send(msg)
    const { revisions } = await subscribe(peer, kp)
    await writer.recv((m) => isAck(m) && m.id === id)
    if (revisions.length === 1) revisions.push(...(await peer.recv(isBroadcast)).revisions)
    assert.deepEqual(ids(revisions), [seed.id, id])
    assertContinuousChain(revisions)
  })

  it('subscribe from=`id-of-current-head`: chain is empty (no revisions newer than the cursor)', async (t) => {
    const kp = await makeKp()
    const { id } = await save(await join(t, serverUrl, kp), kp, null, 'only-revision')
    assert.deepEqual(await chainOf(t, serverUrl, kp, id), [])
  })

  it('reconnect resumes from last seen id: no gaps, no duplicates', async (t) => {
    const kp = await makeKp()
    const first = await join(t, serverUrl, kp)
    const lastSeen = (await saveChain(first, kp, null, 5, 'pre')).at(-1)
    first.ws.close()
    const missed = await saveChain(await join(t, serverUrl, kp), kp, lastSeen, 3, 'post')
    const chain = await chainOf(t, serverUrl, kp, lastSeen)
    assert.deepEqual(ids(chain), missed)
    assertContinuousChain(chain, lastSeen)
  })

  it('a stale-base catch-up is delivered ONLY to the originator, NOT broadcast to peers', async (t) => {
    const kp = await makeKp()
    const observer = await join(t, serverUrl, kp)
    const winner = await raceOn(null, await sockets(2, () => connect(t, serverUrl)), kp, 'racer')
    assert.deepEqual(ids((await observer.recv(isBroadcast)).revisions), [winner])
    await observer.expectSilent(150)
  })

  // The keyframe stands for all before it, so a catch-up costs no more than the saves since.
  it('stale-base catch-up after a keyframe is bounded by the keyframe (chainFrom optimization)', async (t) => {
    const kp = await makeKp()
    const writer = await join(t, serverUrl, kp)
    const racer = await connect(t, serverUrl)
    const old = await saveChain(writer, kp, null, 5, 'pre-kf')
    const keyframe = await save(writer, kp, old.at(-1), 'keyframe-payload', { keyframe: true })
    const deltas = await saveChain(writer, kp, keyframe.id, 5, 'post-kf')
    racer.send((await buildSave(kp, null, 'stale-after-kf')).msg)
    const { revisions } = await racer.recv(hasRevisions)
    assert.deepEqual(ids(revisions), [keyframe.id, ...deltas])
    assert.equal(revisions[0].keyframe, true)
    assertContinuousChain(revisions, old.at(-1))
  })

  it('pings interspersed with rapid saves all get pongs without dropping any', async (t) => {
    const kp = await makeKp()
    const c = await join(t, serverUrl, kp)
    let head = null
    for (let i = 0; i < 10; i++) {
      c.send({ type: 'ping' })
      const { msg, id } = await buildSave(kp, head, `interleave-${i}`)
      c.send(msg)
      // In either order, and nothing else.
      const replies = [await c.recv(anything), await c.recv(anything)]
      assert.deepEqual(replies.map((m) => m.type).toSorted(), ['pong', 'workspace-save-ack'])
      head = id
    }
  })

  // An unknown cursor only costs the client a fuller catch-up, in the workspace it signed for; it's no error.
  it('subscribe with `from = id-from-a-different-workspace` falls back to the target workspace\'s keyframe path (by-design, not an error)', async (t) => {
    const a = await makeKp()
    const { id } = await save(await join(t, serverUrl, a), a, null, 'in-workspace-A')
    assert.deepEqual(await chainOf(t, serverUrl, await makeKp(), id), [])
  })

  // The cap (MAX_INFLIGHT_PER_SOCKET, 64) is on frames being handled at once. Pings are exempt, so a busy socket isn't
  // closed for a missed heartbeat.
  it('per-socket in-flight cap exists; ping responds even under flood (cap is per-CONCURRENT, not per-total)', async (t) => {
    const kp = await makeKp()
    const c = await join(t, serverUrl, kp)
    await burst(c, kp, 200)
    c.send({ type: 'ping' })
    await c.recv((m) => m.type === 'pong', 2_000)
    assert.equal((await burstReplies(c, 200)).filter(isAck).length, 1)
    assert.equal(c.ws.readyState, WebSocket.OPEN, 'socket survives the flood')
  })
})

describe('triage-sync server: busy NACK at MAX_INFLIGHT_PER_SOCKET cap', () => {
  // The first save holds the one slot while it is verified and committed. What arrives meanwhile is refused as `busy`,
  // what comes later as `stale-base`; how many of each is up to timing, but of this many some do find the slot taken.
  it('cap=1: a burst of same-base saves in one tick → exactly one commits; the rest are NACKed with ≥1 busy from the cap', async (t) => {
    const capped = await bootServer({ env: { MAX_INFLIGHT_PER_SOCKET: '1' } })
    t.after(capped.teardown)
    const kp = await makeKp()
    const c = await join(t, capped.serverUrl, kp)
    await burst(c, kp, 16)
    const replies = await burstReplies(c, 16)
    const acks = replies.filter(isAck)
    assert.equal(acks.length, 1, 'exactly one save commits')
    assert.equal(acks[0].workspaceTag, kp.tag)
    const errors = replies.filter(isSaveError)
    assert.ok(errors.some((e) => e.reason === 'busy'), `at least one is refused as busy (got: ${errors.map((e) => e.reason).join(',')})`)
    for (const error of errors) {
      assert.deepEqual(error, { type: 'workspace-save-error', workspaceTag: kp.tag, base: null, reason: error.reason === 'busy' ? 'busy' : 'stale-base' })
    }
  })
})
