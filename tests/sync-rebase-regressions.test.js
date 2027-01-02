// Regressions of the triage sync client where revisions, saves, recoveries and
// conflict dialogs overlap, each scripted by a fake relay.
import assert from 'node:assert/strict'
import { afterEach, it } from 'node:test'
import { setTimeout as delay, setImmediate as nextTurn } from 'node:timers/promises'
import { addWorkspace, chainOf, cleanups, loadReports, openWorkspace, overSse, putWorkspace, randomKey, resetSync, savedId, startFakeRelay, waitFor } from './_sync-client.js'
import { bootServer } from './_helpers.js'
import { state } from '../client/state.ts'
import { getSharedTransport } from '../client/sync/sync-transport.ts'
import { rebaseLocalState } from '../client/sync/triage-changeset.ts'
import { setHydrationConflictResolver, setRedraw, triageSync } from '../client/sync/triage-sync.ts'
import { patchEntry } from '../client/triage-entry.ts'
import { createBusReceiver } from '../server-e2e/bus-receiver.ts'
import { createHub } from '../server-e2e/hub.ts'

afterEach(async () => {
  setRedraw(() => {})
  await resetSync()
})

const colorOf = (id) => state.triage.get(id)?.color
const commentOf = (id) => state.triage.get(id)?.comment

// A revision on a base never delivered.
const GAP = { base: 'missing', id: 'gap' }

// A workspace of findings A and B, online on a fake relay that acknowledges
// its subscriptions, with `ackResources` as their inventory or, for null,
// without one. The rest the test sends, as the workspace's chain.
async function fixture({ ackResources = [] } = {}) {
  const ack = { type: 'workspace-subscribed', ...(ackResources && { resources: ackResources }) }
  const relay = await startFakeRelay({ 'workspace-subscribe': (_msg, reply) => reply(ack) })
  const workspaceId = await openWorkspace(relay.url, { 'regression.md': ['A', 'B'] })
  const { tag, revision, changeset } = await chainOf(workspaceId)
  const f = {
    workspaceId, revision,
    decryptSave: changeset,
    messages: relay.messages,
    saves: () => relay.received('workspace-save'),
    info: () => triageSync.sessionInfo(workspaceId),
    send: (msg) => relay.socket.send(JSON.stringify({ workspaceTag: tag, ...msg })),
    deliver: (...revisions) => f.send({ type: 'workspace-state', revisions }),
    reaches: (id, label) => waitFor(() => f.info().baseRevision === id, label),
    // Delivers what the client must reject, subscribing again to recover.
    async deliverBad(label, ...revisions) {
      const subscribes = () => relay.received('workspace-subscribe').length
      const before = subscribes()
      f.deliver(...revisions)
      await waitFor(() => subscribes() > before, label)
    },
    // A second gap running makes the client give up its base, for a save of
    // all it knows on none.
    async loseAnchor() {
      await f.deliverBad('first recovery request', GAP)
      f.deliver(GAP)
      await f.save('full recovery attempted', null)
    },
    // The first save there is, or the first on `base`, once sent.
    async save(label, base) {
      const find = () => f.saves().find((msg) => base === undefined || msg.base === base)
      await waitFor(find, label)
      return find()
    },
    // Tells the client its save is in the chain, by an ack or by sending it
    // back. Returns the revision id.
    async confirm(save, confirmation = 'ack') {
      const id = await savedId(save)
      if (confirmation === 'ack') f.send({ type: 'workspace-save-ack', base: save.base, id })
      else f.deliver({ ...save, id })
      return id
    },
    async reconnect() {
      const previous = relay.socket
      previous.terminate()
      await waitFor(() => relay.socket !== previous && triageSync.status === 'online', 'reconnected')
    },
  }
  return f
}

// Leaves each conflict dialog open. `opened` awaits one, `answer` its answer.
function holdDialog() {
  let answer
  setHydrationConflictResolver(() => new Promise((resolve) => { answer = resolve }))
  return { opened: (label) => waitFor(() => answer != null, label), answer: (decisions) => answer(decisions) }
}

// Notes the conflicts asked about, deciding none.
function noteConflicts() {
  const conflicts = []
  setHydrationConflictResolver((rows) => { conflicts.push(...rows); return {} })
  return conflicts
}

// Stalls what the client does under a lock, until the returned function is called.
async function holdLock(name) {
  const entered = Promise.withResolvers()
  const held = Promise.withResolvers()
  const lock = navigator.locks.request(name, () => { entered.resolve(); return held.promise })
  await entered.promise
  return () => { held.resolve(); return lock }
}

// More revisions than a memory of 256 ids holds, and past the keyframe
// interval: even a flush with no change can then send a save, unless the last
// one is a keyframe.
async function longChain(f, { endInKeyframe = false } = {}) {
  const revisions = []
  for (let i = 0; i < 258; i++) revisions.push(await f.revision(revisions.at(-1)?.id ?? null, { A: { comment: `edit ${i}` } }, endInKeyframe && i === 257))
  return revisions
}

// The real hub between relay and client, its broadcasts paused as during a
// subscription's lookup, until `release`.
function pausedHub(f) {
  const tag = f.info().workspaceTag
  const socket = { OPEN: 1, readyState: 1, bufferedAmount: 0, send: (s) => f.send(JSON.parse(s)) }
  const hub = createHub({ peers: new WeakMap(), maxBufferedBytes: 1_000_000, debug: false })
  hub.subscribe(socket, tag)
  const frame = (revisions) => ({ type: 'workspace-state', workspaceTag: tag, revisions })
  return {
    tag, broadcastLocalRaw: hub.broadcastLocalRaw,
    release: hub.pauseBroadcasts(socket),
    send: (...revisions) => hub.send(socket, frame(revisions)),
    broadcast: (...revisions) => hub.broadcast(tag, frame(revisions), null),
  }
}

// A live edit on `head` goes through the hub, and a flush with no change,
// even one put off until the edit is persisted, is over.
async function takesLiveSuccessor(f, hub, head) {
  const next = await f.revision(head.id, { A: { comment: 'live successor' } })
  hub.broadcast(next)
  await f.reaches(next.id, 'live successor applied')
  triageSync.notify()
  await waitFor(() => !f.info().encrypting && !f.info().pendingSave, 'post-catch-up flush settled')
  assert.equal(commentOf('A'), 'live successor')
}

it('an acknowledgment carrying no resources is not an empty inventory', async () => {
  const f = await fixture({ ackResources: null })
  // Before the reconnect, whose acknowledgment then is the next to come.
  const subscription = triageSync.ensureSubscription(f.workspaceId)
  await f.reconnect()
  const winner = await Promise.race([subscription.resources, delay(100, 'still waiting')])
  assert.equal(winner, 'still waiting', 'an ack without resources must not resolve the token as an empty snapshot')
  f.send({ type: 'workspace-subscribed', resources: [{ resourceTag: 'resource', version: 2, incarnation: 'incarnation', contentLength: 5 }] })
  const rows = await subscription.resources
  assert.deepEqual(rows.map((m) => m.resourceTag), ['resource'], 'the next ack carrying a snapshot resolves it')
})

it('rebases independent fields on the same finding without deleting the peer edit', async () => {
  const f = await fixture()
  const root = await f.revision(null, { A: { color: 'red' } })
  f.deliver(root)
  await waitFor(() => colorOf('A') === 'red', 'root applied')
  patchEntry(state.triage, 'A', { color: 'amber' })
  const remote = await f.revision(root.id, { A: { color: 'red', comment: 'peer comment' } })
  f.deliver(remote)
  await f.save('rebased save', remote.id)
  assert.equal(colorOf('A'), 'amber')
  assert.equal(commentOf('A'), 'peer comment')
})

it('merges independent per-report ignore changes on the same finding', async () => {
  const f = await fixture()
  const root = await f.revision(null, { A: { ignoredReports: ['original.md'] } })
  f.deliver(root)
  await waitFor(() => state.triage.get('A')?.ignoredReports?.includes('original.md'), 'root applied')
  patchEntry(state.triage, 'A', { ignoredReports: ['local.md'] })
  const remote = await f.revision(root.id, { A: { ignoredReports: ['original.md', 'remote.md'] } })
  f.deliver(remote)
  await f.save('rebased save', remote.id)
  assert.deepEqual(new Set(state.triage.get('A')?.ignoredReports), new Set(['local.md', 'remote.md']))
})

it('keeps asynchronous state changes during a chain conflict dialog and defers saves until it resolves', async () => {
  const f = await fixture()
  const root = await f.revision(null, { A: { color: 'red' } })
  const remote = await f.revision(root.id, { A: { color: 'blue' } })
  let projected = false
  // Seeing state.triage change is too early: root persistence may still be
  // running and could pick up the next local edit as an unrelated save.
  setRedraw(() => { if (f.info()?.baseRevision === root.id) projected = true })
  f.deliver(root)
  await waitFor(() => projected, 'root projected and persisted')
  assert.equal(f.info().pending, null)
  patchEntry(state.triage, 'A', { color: 'amber' })
  const dialog = holdDialog()
  f.deliver(remote)
  await dialog.opened('dialog open')
  // The modal blocks typing behind it. Async writers (such as an import
  // completing) can still mutate shared state and notify while it is open.
  patchEntry(state.triage, 'A', { color: 'cyan' })
  patchEntry(state.triage, 'B', { comment: 'import completed while resolving' })
  triageSync.notify()
  try {
    assert.equal(f.info().pendingSave, true, 'notification queues a save')
    assert.equal(f.info().encrypting, false, 'no save starts while the dialog is unresolved')
    assert.equal(f.info().pending, null)
    assert.equal(f.saves().length, 0)
  } finally { dialog.answer({ 'A:color': 'imported' }) }
  await f.save('follow-up save', remote.id)
  assert.equal(colorOf('A'), 'cyan', 'new edit supersedes old dialog choice')
  assert.equal(commentOf('B'), 'import completed while resolving')
})

it('flushes an edit made while a remote update is waiting for local persistence', async () => {
  const f = await fixture()
  const root = await f.revision(null, { A: { color: 'red' } })
  const releaseLock = await holdLock('deepview.triage.save')
  try {
    f.deliver(root)
    await waitFor(() => colorOf('A') === 'red', 'remote projected while disk save is blocked')
    patchEntry(state.triage, 'B', { comment: 'edited during disk write' })
    triageSync.notify()
  } finally { await releaseLock() }
  assert.deepEqual(await f.decryptSave(await f.save('deferred edit flushed')), { B: { comment: 'edited during disk write' } })
})

it('projects a verified chain prefix before recovering from a later gap', async () => {
  const f = await fixture()
  const first = await f.revision(null, { A: { color: 'red' } })
  const second = await f.revision(first.id, { B: { comment: 'second' } })
  await f.deliverBad('gap resubscribe', first, GAP)
  f.deliver(second)
  await waitFor(() => commentOf('B') === 'second', 'remaining chain applied')
  assert.equal(colorOf('A'), 'red', 'verified prefix was not mistaken for a local deletion')
  assert.equal(f.saves().length, 0, 'no phantom undo sent')
})

it('resumes a deferred edit when gap recovery returns an empty catch-up', async () => {
  const f = await fixture()
  const first = await f.revision(null, { A: { color: 'red' } })
  patchEntry(state.triage, 'B', { comment: 'still needs saving' })
  await f.deliverBad('gap resubscribe', first, GAP)
  f.deliver()
  const save = await f.save('deferred edit resumed')
  assert.equal(save.base, first.id)
  assert.deepEqual(await f.decryptSave(save), { B: { comment: 'still needs saving' } })
})

it('ignores overlapping broadcasts of revisions already verified in a catch-up', async () => {
  const f = await fixture()
  const first = await f.revision(null, { A: { color: 'red' } })
  const second = await f.revision(first.id, { A: { color: 'blue' } })
  const third = await f.revision(second.id, { B: { comment: 'latest' } })
  f.deliver(first, second, third)
  await waitFor(() => commentOf('B') === 'latest', 'catch-up applied')
  const before = f.messages.length
  f.deliver(first)
  f.deliver(second)
  await delay(75)
  assert.equal(f.info().baseRevision, third.id)
  assert.equal(f.messages.length, before, 'no resubscribe or full-state reset for duplicate delivery')
})

it('keeps the client on its chain when a subscription buffers more than 256 duplicate revisions', async () => {
  const f = await fixture()
  const hub = pausedHub(f)
  const revisions = await longChain(f, { endInKeyframe: true })
  for (const revision of revisions) hub.broadcast(revision)
  const before = f.messages.length
  hub.send(...revisions)
  await f.reaches(revisions.at(-1).id, 'large catch-up applied')
  hub.release()
  await takesLiveSuccessor(f, hub, revisions.at(-1))
  assert.equal(f.messages.length, before, 'no continuity recovery, resubscribe, or full-state reset')
})

it('ignores delayed bus notifications after a large subscription has completely resumed', async () => {
  const f = await fixture()
  const hub = pausedHub(f)
  const revisions = await longChain(f, { endInKeyframe: true })
  const onBusMessage = createBusReceiver({
    handle: { revisionById: { get: (_tag, id) => Promise.resolve({ ...revisions.find((rev) => rev.id === id), keyframe: 0 }) } },
    objstoreHandle: {}, broadcastLocalRaw: hub.broadcastLocalRaw, debug: false,
  })
  const before = f.messages.length
  hub.send(...revisions)
  hub.release()
  await f.reaches(revisions.at(-1).id, 'large catch-up applied after final release')
  // From other instances, of revisions the catch-up's database read had.
  for (const { id } of revisions.slice(0, 2)) await onBusMessage({ kind: 'rev', tag: hub.tag, id })
  await takesLiveSuccessor(f, hub, revisions.at(-1))
  assert.equal(f.messages.length, before, 'no recovery subscription or full-state save for delayed duplicates')
})

it('the client retains complete catch-ups through live traffic, later subscriptions, and reconnects', async () => {
  const f = await fixture()
  const revisions = await longChain(f)
  // Direct client delivery: the relay must not hide its duplicates.
  f.deliver(...revisions)
  await f.reaches(revisions.at(-1).id, 'large catch-up applied')
  let head = revisions.at(-1).id
  for (let i = 0; i < 260; i++) {
    const live = await f.revision(head, { A: { comment: `live ${i}` } })
    head = live.id
    f.deliver(live)
  }
  await f.reaches(head, 'live traffic applied')
  await triageSync.ensureSubscription(f.workspaceId).resources
  const later = await f.revision(head, { B: { comment: 'later catch-up' } })
  // A real keyframe also resets the normal reconnect-compaction counter.
  const last = await f.revision(later.id, { A: { comment: 'live 259' }, B: { comment: 'caught up again' } }, true)
  f.deliver(later, last)
  await f.reaches(last.id, 'later catch-up applied')
  await f.reconnect()
  const before = f.messages.length
  f.deliver(revisions[0])
  f.deliver(revisions[1])
  const next = await f.revision(last.id, { B: { comment: 'fresh successor' } })
  f.deliver(revisions[2], later, next)
  await f.reaches(next.id, 'fresh successor after delayed duplicates')
  assert.equal(commentOf('B'), 'fresh successor')
  assert.deepEqual(f.messages.slice(before), [], 'no recovery request or full-state save')
})

it('the client recognizes duplicates within a large uncommitted chain candidate', async () => {
  const f = await fixture()
  const revisions = await longChain(f)
  const next = await f.revision(revisions.at(-1).id, { A: { comment: 'edit 257' }, B: { comment: 'valid suffix' } }, true)
  const before = f.messages.length
  f.deliver(...revisions, revisions[0], revisions[1], next)
  await f.reaches(next.id, 'candidate including its own duplicates applied')
  assert.deepEqual(f.messages.slice(before), [], 'duplicates within the candidate do not trigger recovery')
})

it('the client retains a large verified prefix when its suffix is rejected', async () => {
  const f = await fixture()
  const revisions = await longChain(f)
  const next = await f.revision(revisions.at(-1).id, { B: { comment: 'authentic suffix' } })
  await f.deliverBad('invalid suffix rejected', ...revisions, { ...next, signature: 'forged' })
  assert.equal(f.info().baseRevision, revisions.at(-1).id)
  const before = f.messages.length
  f.deliver(revisions[0])
  f.deliver(revisions[1], next)
  await f.reaches(next.id, 'authentic suffix accepted after prefix duplicates')
  assert.equal(commentOf('B'), 'authentic suffix')
  assert.equal(f.messages.length, before, 'duplicates do not turn a recoverable rejection into a reset')
})

it('a discarded chain candidate cannot poison the retained revision IDs', async () => {
  const f = await fixture()
  const root = await f.revision(null, { A: { color: 'red' } })
  f.deliver(root)
  await f.reaches(root.id, 'root applied')
  patchEntry(state.triage, 'A', { color: 'amber' })
  const dialog = holdDialog()
  const first = await f.revision(root.id, { A: { color: 'blue' } })
  const second = await f.revision(first.id, { B: { comment: 'verified but not committed' } })
  f.deliver(first, second)
  await dialog.opened('verified candidate awaiting dialog')
  try {
    triageSync.setEnabled(false)
    setHydrationConflictResolver(null)
    dialog.answer({ 'A:color': 'imported' })
    await nextTurn()
    assert.equal(f.info().baseRevision, root.id, 'stale candidate was not committed')
  } finally { triageSync.setEnabled(true) }
  await waitFor(() => triageSync.status === 'online', 'same workspace reconnected')
  f.deliver(first, second)
  await f.reaches(second.id, 'discarded IDs were reverified and applied')
  assert.equal(commentOf('B'), 'verified but not committed')
})

it('a frame received without a matching session cannot attach to a workspace opened while the queue is blocked', async () => {
  const f = await fixture()
  loadReports({ 'regression.md': ['A', 'B'], 'other.md': ['C'] })
  const otherId = await addWorkspace(['other.md'])
  const other = await chainOf(otherId)
  const otherInfo = () => triageSync.sessionInfo(otherId)
  const deliverToOther = (revision) => f.send({ type: 'workspace-state', workspaceTag: other.tag, revisions: [revision] })
  const stale = await other.revision(null, { C: { comment: 'stale frame for an absent session' } })
  patchEntry(state.triage, 'A', { color: 'amber' })
  const dialog = holdDialog()
  f.deliver(await f.revision(null, { A: { color: 'blue' } }))
  await dialog.opened('earlier handler blocked in a dialog')
  let observed = false
  const observer = getSharedTransport().addConsumer({
    onConnected() {}, onDisconnected() {},
    onMessage(msg) { if (msg.workspaceTag === other.tag) observed = true },
  })
  cleanups.push(() => observer.remove())
  deliverToOther(stale)
  await waitFor(() => observed, 'tagged frame received on the shared transport')
  assert.equal(otherInfo(), null)
  const subscription = triageSync.ensureSubscription(otherId)
  await waitFor(() => otherInfo()?.keyReady, 'new session can decrypt before the old queue drains')
  setHydrationConflictResolver(null)
  dialog.answer({})
  await subscription.resources
  assert.equal(otherInfo().baseRevision, null)
  assert.equal(state.triage.get('C'), undefined, 'the absent-session frame was dropped at receipt')
  const fresh = await other.revision(null, { C: { comment: 'fresh frame after the session opened' } })
  deliverToOther(fresh)
  await waitFor(() => otherInfo().baseRevision === fresh.id, 'fresh frame accepted')
  assert.equal(commentOf('C'), 'fresh frame after the session opened')
})

const CLEARABLE = { color: 'red', triage: 'fixed', comment: 'old comment', fix: 'old fix', flagged: true, ignoredReports: ['regression.md'] }
for (const [field, value] of Object.entries(CLEARABLE)) {
  it(`unanchored recovery preserves an acknowledged ${field} clear`, async () => {
    const f = await fixture()
    // This case exercises a dependency's per-report ignore, not shared triage.
    if (field === 'ignoredReports') Object.assign(state.reports[0].groups[0][0], { file: 'node_modules/pkg/a.js', isApp: false })
    const remaining = field === 'comment' ? { fix: 'keep this fix' } : { comment: 'keep this comment' }
    const old = await f.revision(null, { A: { ...remaining, [field]: value } }, true)
    f.deliver(old)
    await f.reaches(old.id, 'older keyframe applied')
    patchEntry(state.triage, 'A', { [field]: undefined })
    triageSync.notify()
    await f.reaches(await f.confirm(await f.save('clear sent')), 'clear acknowledged')
    await f.loseAnchor()
    const conflicts = noteConflicts()
    f.messages.length = 0
    f.deliver(old)
    await f.reaches(old.id, 'old keyframe processed during recovery')
    assert.equal(state.triage.get('A')?.[field], undefined, 'acknowledged absence must not be resurrected')
    assert.deepEqual(await f.decryptSave(await f.save('recovery save over old keyframe', old.id)), { A: remaining })
    if (field !== 'ignoredReports') assert.equal(conflicts.some((c) => c.property === field && c.local === ''), true)
  })
}

for (const reopen of [false, true]) {
  it(`unanchored recovery preserves a fully cleared acknowledged finding${reopen ? ' after reopening' : ''}`, async () => {
    const f = await fixture()
    const old = await f.revision(null, { A: { color: 'red' } }, true)
    f.deliver(old)
    await f.reaches(old.id, 'old keyframe applied')
    state.triage.delete('A')
    triageSync.notify()
    await f.reaches(await f.confirm(await f.save('clear sent')), 'full clear acknowledged')
    await f.loseAnchor()
    if (reopen) {
      await navigator.locks.request('deepview.sync.sessions', () => {})
      const acquired = getSharedTransport().acquire()
      cleanups.push(() => acquired.release())
      triageSync.closeSession(f.workspaceId)
      await triageSync.ensureSubscription(f.workspaceId).resources
    }
    f.messages.length = 0
    f.deliver(old)
    await f.reaches(old.id, 'old keyframe processed')
    assert.equal(state.triage.get('A'), undefined, 'a known empty finding stays empty')
    assert.deepEqual(await f.decryptSave(await f.save('clear republished', old.id)), { A: null })
  })
}

it('an initial catch-up still fills unknown fields beside an unsynced local edit', async () => {
  const f = await fixture()
  patchEntry(state.triage, 'A', { color: 'amber' })
  const first = await f.revision(null, { A: { comment: 'new peer field' }, B: { color: 'blue' } }, true)
  f.deliver(first)
  await f.reaches(first.id, 'initial catch-up applied')
  assert.equal(colorOf('A'), 'amber')
  assert.equal(commentOf('A'), 'new peer field')
  assert.equal(colorOf('B'), 'blue', 'no previous baseline means absence is unknown')
})

for (const tamper of ['signature', 'id', 'keyframe']) {
  it(`rejects a tampered ${tamper} after a verified chain prefix`, async () => {
    const f = await fixture()
    const first = await f.revision(null, { A: { color: 'red' } })
    const second = await f.revision(first.id, { A: { color: 'blue' } })
    await f.deliverBad('invalid suffix rejected', first, { ...second, [tamper]: tamper === 'keyframe' ? true : 'forged' })
    assert.equal(f.info().baseRevision, first.id, 'cursor advances only through authenticated content')
    assert.equal(colorOf('A'), 'red', 'forged content never reaches the UI')
    f.deliver(second)
    await waitFor(() => colorOf('A') === 'blue', 'authentic suffix accepted')
    assert.equal(f.info().baseRevision, second.id)
    assert.equal(f.saves().length, 0, 'recovery never republishes a forged overlay')
  })
}

it('a forged duplicate id cannot replace state or authorize a fork', async () => {
  const f = await fixture()
  const first = await f.revision(null, { A: { color: 'red' } })
  const second = await f.revision(first.id, { A: { color: 'blue' } })
  f.deliver(first, second)
  await f.reaches(second.id, 'known chain applied')
  const fork = await f.revision(first.id, { A: { color: 'fork' } })
  await f.deliverBad('fork rejected', { ...first, ciphertext: 'forged' }, fork)
  assert.equal(f.info().baseRevision, second.id)
  assert.equal(colorOf('A'), 'blue')
})

it('recovery does not silently roll back known state when a relay replays an older signed root', async () => {
  const f = await fixture()
  const first = await f.revision(null, { A: { color: 'red' } })
  const second = await f.revision(first.id, { A: { color: 'blue' } })
  f.deliver(first, second)
  await f.reaches(second.id, 'current state applied')
  await f.loseAnchor()
  const conflicts = noteConflicts()
  f.deliver(first)
  await f.save('known state republished over the replay', first.id)
  assert.equal(colorOf('A'), 'blue', 'old authenticated data cannot silently replace newer local state')
  assert.deepEqual(conflicts.map((c) => [c.property, c.local, c.imported]), [['color', 'blue', 'red']])
})

it('rebasing prototype-shaped finding ids keeps them as inert own properties', () => {
  const base = JSON.parse('{"__proto__":{"color":"red"},"constructor":{"comment":"before"}}')
  const local = JSON.parse('{"__proto__":{"color":"blue"},"constructor":{"comment":"after"}}')
  const remote = JSON.parse('{"__proto__":{"color":"red","comment":"remote"},"constructor":{"comment":"before","flagged":true}}')
  const result = rebaseLocalState(base, local, remote)
  assert.equal(Object.getPrototypeOf(result), null)
  assert.deepEqual(result.__proto__, { color: 'blue', comment: 'remote' })
  assert.deepEqual(result.constructor, { comment: 'after', flagged: true })
  assert.equal(({}).color, undefined)
  assert.equal(({}).constructor, Object)
})

it('an authenticated initial save echo followed by a peer edit accepts the newer value', async () => {
  const f = await fixture()
  patchEntry(state.triage, 'A', { color: 'red' })
  triageSync.notify()
  const save = await f.save('initial save')
  const id = await savedId(save)
  const next = await f.revision(id, { A: { color: 'blue' } })
  f.deliver({ ...save, id }, next)
  await f.reaches(next.id, 'peer successor applied')
  assert.equal(colorOf('A'), 'blue', 'our echo establishes a fresh anchor for subsequent peer edits')
})

it('a server switch during a chain dialog discards the old chain and its queued messages', async () => {
  const f = await fixture()
  patchEntry(state.triage, 'A', { color: 'amber' })
  const dialog = holdDialog()
  const remote = await f.revision(null, { A: { color: 'blue' } })
  f.deliver(remote)
  await dialog.opened('dialog open')
  f.deliver(await f.revision(remote.id, { B: { comment: 'old relay' } }))
  await delay(30)
  triageSync.setServerUrl('')
  dialog.answer({ 'A:color': 'imported' })
  await delay(75)
  assert.equal(colorOf('A'), 'amber')
  assert.equal(commentOf('B'), undefined)
  assert.equal(f.info().baseRevision, null)
})

it('a server switch invalidates a report-attach conflict dialog', async () => {
  const f = await fixture()
  const remote = await f.revision(null, { C: { color: 'blue' } })
  f.deliver(remote)
  await f.reaches(remote.id, 'out-of-scope finding received')
  patchEntry(state.triage, 'C', { color: 'amber' })
  state.reports[0].groups[0].push({ id: 'C' })
  const dialog = holdDialog()
  triageSync.refreshSession(f.workspaceId)
  await dialog.opened('attach dialog open')
  triageSync.setServerUrl('')
  dialog.answer({ 'C:color': 'imported' })
  await delay(75)
  assert.equal(colorOf('C'), 'amber', 'an old relay dialog cannot write into the new session')
})

for (const confirmation of ['ack', 'echo']) {
  it(`preserves undoing an in-flight edit when its ${confirmation} arrives`, async () => {
    const f = await fixture()
    patchEntry(state.triage, 'A', { color: 'red' })
    triageSync.notify()
    const save = await f.save('initial save')
    state.triage.delete('A')
    triageSync.notify()
    const undo = await f.save('undo sent', await f.confirm(save, confirmation))
    assert.equal(state.triage.get('A'), undefined)
    assert.equal((await f.decryptSave(undo)).A, null)
  })

  it(`keeps an in-flight save when its report is unloaded before ${confirmation}`, async () => {
    const f = await fixture()
    f.deliver(await f.revision(null, { A: { color: 'red' } }))
    await waitFor(() => colorOf('A') === 'red', 'root applied')
    patchEntry(state.triage, 'A', { color: 'blue' })
    triageSync.notify()
    const save = await f.save('save in flight')
    state.reports.length = 0
    await f.reaches(await f.confirm(save, confirmation), 'save confirmed')
    await delay(50)
    assert.equal(f.saves().length, 1, 'unloading must not emit an undo')
    assert.equal(colorOf('A'), 'blue')
  })
}

it('a stale-base reset preserves triage for reports that are not loaded locally', async () => {
  const f = await fixture()
  const root = await f.revision(null, { A: { color: 'red' }, unloaded: { comment: 'keep remotely' } })
  f.deliver(root)
  await waitFor(() => colorOf('A') === 'red', 'root applied')
  state.triage.delete('A')
  triageSync.notify()
  await f.save('delete sent')
  f.deliver()
  f.send({ type: 'workspace-save-error', base: root.id, reason: 'stale-base' })
  const reset = await f.save('recovery save', null)
  assert.equal(reset.keyframe, true)
  assert.deepEqual(await f.decryptSave(reset), { unloaded: { comment: 'keep remotely' } })
})

for (const [status, transition] of [[401, 'switching relays'], [413, 'switching relays'], [401, 'rotating keys']]) {
  it(`ignores an old REST ${status} response after ${transition}`, async (t) => {
    // Each save to the REST plane, held until resolved.
    const saves = []
    const inBandSaves = []
    overSse(t, (pathname, init) => {
      const body = init?.body ? JSON.parse(init.body) : {}
      if (pathname === '/api/sync/sse') inBandSaves.push(...(body.frames ?? []).filter((m) => m.type === 'workspace-save'))
      if (pathname !== '/api/sync/save') return null
      const response = Promise.withResolvers()
      saves.push({ ...response, body })
      return response.promise
    })
    cleanups.push(() => { for (const save of saves) save.resolve(new Response('{}', { status: 200 })) })
    const server = await bootServer()
    cleanups.push(() => server.teardown())
    const workspaceId = await openWorkspace(server.serverUrl, { 'rest.md': ['A'] })
    patchEntry(state.triage, 'A', { color: 'red' })
    triageSync.notify()
    await waitFor(() => saves.length === 1, 'old HTTP save held')
    patchEntry(state.triage, 'A', { color: 'blue' })
    let releaseLock
    try {
      if (transition === 'rotating keys') {
        releaseLock = await holdLock('deepview.sync.sessions')
        await putWorkspace(workspaceId, randomKey(), ['rest.md'])
        assert.equal(triageSync.sessionInfo(workspaceId).workspaceTag, null, 'rotation is waiting for the persisted-base wipe')
      } else {
        // The same server, but a URL of its own: a new relay to the client.
        triageSync.setServerUrl(`${server.serverUrl}?new-relay`)
        await waitFor(() => saves.length >= 2, 'new HTTP save held')
      }
      saves[0].resolve(new Response('{}', { status }))
      await delay(200)
      assert.equal(triageSync.sessionInfo(workspaceId).error, null)
      assert.equal(inBandSaves.some((m) => m.ciphertext === saves[0].body.ciphertext), false, 'obsolete save was not replayed in-band')
      assert.equal(colorOf('A'), 'blue')
    } finally { await releaseLock?.() }
    await waitFor(() => saves.length >= 2, 'new HTTP save held')
    assert.notEqual(triageSync.sessionInfo(workspaceId).pending, null)
  })
}
