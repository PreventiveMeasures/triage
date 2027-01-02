import './_polyfills.js'
import assert from 'node:assert/strict'
import { it } from 'node:test'
import { createObjstoreClient, deriveObjstoreKeys } from '../client/sync/objstore.ts'
import { createSyncHandlers } from '../server-e2e/sync-handlers.ts'
import { openDb } from '../server-e2e/db.ts'
import { signSubscribePayload } from '../client/sync/sync-crypto.ts'
import { createHub } from '../server-e2e/hub.ts'
import { createBusReceiver } from '../server-e2e/bus-receiver.ts'
import { Peer } from '../server-e2e/peer.ts'
import { computeResourceTag, encryptObjstorePayload } from '../client/sync/objstore-content-crypto.ts'
import { computeContentHash } from '../client/sync/objstore-crypto.ts'

function keys() {
  return deriveObjstoreKeys(crypto.getRandomValues(new Uint8Array(32)).toBase64(), crypto.randomUUID())
}

function meta(resourceTag, version = 1) {
  return { resourceTag, version, incarnation: 'incarnation', contentHash: 'hash', contentLength: 100, signature: 'signature' }
}

// An object storage client on a transport of the test's. `onSend` gets what it
// sends, `receive` and `snapshot` give it a relay's frames.
async function openClient(t, k, resources, onSend) {
  let consumer
  const transport = {
    addConsumer(c) { consumer = c; return { remove() {} } },
    acquire: () => ({ release() {} }), getNonce: () => 'nonce', isSse: () => false,
    send(msg) { onSend(msg); return true },
  }
  const client = createObjstoreClient({ serverUrl: '', httpOrigin: 'http://127.0.0.1', transport })
  t.after(() => client.close())
  const receive = (msg) => consumer.onMessage({ workspaceTag: k.workspaceTag, ...msg })
  const session = await client.openWorkspace(k, { workspaceId: 'test', workspaceTag: k.workspaceTag, resources: Promise.resolve(resources) })
  return { session, consumer, receive, snapshot: (...rows) => receive({ type: 'workspace-subscribed', resources: rows }) }
}

// The server's side of a subscription: its real handlers, database and hub,
// for a socket noting what it was sent. The lookups can be the test's own.
async function openSubscriber(t, { readInventory = () => Promise.resolve([]), readChain } = {}) {
  const { workspaceTag, signingKey } = await keys()
  const handle = openDb(':memory:')
  t.after(() => handle.close())
  if (readChain) handle.chainAll.all = readChain
  const messages = []
  const socket = { OPEN: 1, readyState: 1, bufferedAmount: 0, send: (s) => messages.push(JSON.parse(s)), close() { this.readyState = 3 } }
  const hub = createHub({ peers: new WeakMap([[socket, new Peer('nonce')]]), maxBufferedBytes: 10000, debug: false })
  const handlers = createSyncHandlers({
    handle, ...hub, publishRevision() {},
    getNonce: () => 'nonce', requiresAuth: () => false,
    passwordConfigured: false, sendUnauthorized() {},
    workspaceExists: () => Promise.resolve(true),
    objstoreResources: readInventory,
    debug: false,
  })
  const signature = await signSubscribePayload(signingKey, workspaceTag, null, 'nonce')
  return { workspaceTag, hub, messages, socket, subscribe: () => handlers.handleSubscribe(socket, { workspaceTag, from: null, signature }) }
}

// A lookup, then its first `count` calls: each has `begun` once made, and is
// held until the test settles it.
function heldReads(count) {
  const reads = Array.from({ length: count }, () => {
    const begun = Promise.withResolvers()
    return { begun: begun.promise, begin: begun.resolve, ...Promise.withResolvers() }
  })
  let n = 0
  function read() {
    const { begin, promise } = reads[n++]
    begin()
    return promise
  }
  return [read, ...reads]
}

it('a scoped delete broadcast still notifies after its own acknowledgment cleared the inventory', async (t) => {
  const k = await keys()
  const resourceTag = await computeResourceTag(k.tagKey, 'report.json')
  const { session, receive } = await openClient(t, k, [meta(resourceTag)], (msg) => {
    assert.equal(msg.type, 'objstore-delete')
    receive({ type: 'objstore-deleted-ack', resourceTag, deletedVersion: 1 })
  })
  await session.list()
  const events = []
  session.onDeleted((event) => events.push(event))
  assert.equal((await session.delete('report.json', meta(resourceTag))).ok, true)
  assert.deepEqual(await session.list(), [], 'acknowledgment already cleared the inventory')
  receive({ type: 'objstore-deleted', resourceTag, version: 1, incarnation: 'incarnation' })
  assert.deepEqual(events, [{ resourceTag, version: 1 }], 'the delayed echo still reaches presence listeners')
})

for (const timing of ['after recreation', 'buffered before recreation']) {
  it(`a delayed delete ${timing} cannot remove a recreated snapshot entry`, async (t) => {
    const k = await keys()
    const { session, consumer } = await openClient(t, k, [meta('resource', 7)])
    const socket = { OPEN: 1, readyState: 1, bufferedAmount: 0, send: (payload) => consumer.onMessage(JSON.parse(payload)) }
    const hub = createHub({ peers: new WeakMap(), maxBufferedBytes: 10000, debug: false })
    hub.subscribe(socket, k.workspaceTag)
    const onBusMessage = createBusReceiver({ handle: {}, objstoreHandle: {}, broadcastLocalRaw: hub.broadcastLocalRaw, debug: false })
    await session.list()
    const changes = []
    session.onDeleted((event) => changes.push(event))
    const release = hub.pauseBroadcasts(socket)
    const deleted = { kind: 'objdel', tag: k.workspaceTag, res: 'resource', ver: 7, incarnation: 'incarnation' }
    if (timing === 'buffered before recreation') await onBusMessage(deleted)
    const recreated = { ...meta('resource'), incarnation: 'recreated' }
    hub.send(socket, { type: 'workspace-subscribed', workspaceTag: k.workspaceTag, resources: [recreated] })
    assert.equal(changes.length, 1, 'recreation emits the old-lineage deletion once')
    changes.length = 0
    release()
    if (timing === 'after recreation') await onBusMessage(deleted)
    assert.deepEqual(await session.list(), [{ resourceTag: 'resource', version: 1, incarnation: 'recreated', contentLength: 100 }])
    assert.deepEqual(changes, [], 'stale tombstone must not clear current presence')
    await onBusMessage({ ...deleted, ver: 1, incarnation: 'recreated' })
    assert.deepEqual(await session.list(), [], 'the current incarnation can still be deleted')
    assert.equal(changes.length, 1)
  })
}

it('refreshes objstore inventory after reconnect and does not let the initial token overwrite a newer snapshot', async (t) => {
  const initial = Promise.withResolvers()
  const { session, consumer, snapshot } = await openClient(t, await keys(), initial.promise)
  snapshot(meta('current', 2))
  // The token is delivered via triage-sync's async queue; a later wire
  // snapshot can already have arrived when its first promise resolves.
  initial.resolve([meta('obsolete')])
  assert.deepEqual((await session.list()).map((m) => m.resourceTag), ['current'])
  const changes = []
  session.onPut((m) => changes.push(['put', m.resourceTag]))
  session.onDeleted((m) => changes.push(['delete', m.resourceTag]))
  consumer.onDisconnected('reconnect')
  consumer.onConnected('new nonce')
  snapshot(meta('added-while-offline'))
  assert.deepEqual((await session.list()).map((m) => m.resourceTag), ['added-while-offline'])
  snapshot()
  assert.deepEqual(await session.list(), [])
  assert.deepEqual(changes, [['delete', 'current'], ['put', 'added-while-offline'], ['delete', 'added-while-offline']])
})

for (const failure of ['inventory', 'chain']) {
  it(`a failed ${failure} lookup closes the subscription without acknowledging an incomplete snapshot`, async (t) => {
    const fail = () => Promise.reject(new Error('temporary database failure'))
    const { socket, messages, subscribe } = await openSubscriber(t, failure === 'inventory' ? { readInventory: fail } : { readChain: fail })
    await subscribe()
    assert.equal(messages.some((m) => m.type === 'workspace-subscribed'), false, 'failure is not a deletion snapshot')
    assert.equal(socket.readyState, 3, 'reconnect retries the failed handshake')
  })
}

it('does not roll inventory backwards on delayed puts and reports recreation to presence consumers', async (t) => {
  const { session, receive, snapshot } = await openClient(t, await keys(), [meta('resource', 3)])
  await session.list()
  const changes = []
  session.onPut((m) => changes.push(['put', m.resourceTag, m.version]))
  session.onDeleted((m) => changes.push(['delete', m.resourceTag, m.version]))
  receive({ type: 'objstore-put', ...meta('resource', 2) })
  assert.equal((await session.list())[0].version, 3, 'older broadcast cannot undo a newer snapshot')
  assert.deepEqual(changes, [], 'stale put does not trigger a replacement')
  snapshot({ ...meta('resource'), incarnation: 'new-incarnation' })
  assert.deepEqual(changes, [['delete', 'resource', 3], ['put', 'resource', 1]], 'presence must reset its version floor across recreation')
})

for (const newerSource of ['snapshot', 'broadcast']) {
  it(`keeps newer inventory from a ${newerSource} when an older snapshot arrives later`, async (t) => {
    const { session, receive, snapshot } = await openClient(t, await keys(), [meta('resource')])
    await session.list()
    const changes = []
    session.onPut((event) => changes.push(event))
    const row = (version) => ({ ...meta('resource', version), contentLength: version * 100 })
    const listed = (version) => ({ resourceTag: 'resource', version, incarnation: 'incarnation', contentLength: version * 100 })
    if (newerSource === 'snapshot') snapshot(row(5))
    else receive({ type: 'objstore-put', ...row(5) })
    // An earlier subscription query completes after the newer update.
    snapshot(row(3))
    assert.deepEqual(await session.list(), [listed(5)])
    assert.deepEqual(changes, [listed(5)], 'no stale replacement event')
    snapshot(row(6))
    assert.equal((await session.list())[0].version, 6, 'newer snapshots still advance the inventory')
    assert.deepEqual(changes.at(-1), listed(6))
  })
}

it('reconnect snapshots and delayed puts cannot lower the fetch rollback watermark', async (t) => {
  const k = await keys()
  const resourceTag = await computeResourceTag(k.tagKey, 'report.md')
  const bytes = encryptObjstorePayload(k.contentKey, 'report.md', new TextEncoder().encode('old content'), k.workspaceTag, resourceTag)
  const oldMeta = { ...meta(resourceTag, 2), contentLength: bytes.length, contentHash: await computeContentHash(bytes) }
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(new Response(bytes)))
  const { session, receive, snapshot } = await openClient(t, k, [meta(resourceTag, 5)], (msg) => {
    assert.equal(msg.type, 'objstore-fetch')
    receive({ type: 'objstore-fetch-token', ...oldMeta, urlPath: `/api/objstore/${k.workspaceTag}/${resourceTag}`, token: 'token' })
  })
  await session.list()
  snapshot(meta(resourceTag, 3))
  receive({ type: 'objstore-put', ...oldMeta })
  await assert.rejects(session.fetch('report.md'), /version-rollback/u)
})

it('delivers a subscription snapshot before broadcasts committed during its lookup', async (t) => {
  const [readInventory, lookup] = heldReads(1)
  const { workspaceTag, hub, messages, subscribe } = await openSubscriber(t, { readInventory })
  const subscribing = subscribe()
  await lookup.begun
  hub.broadcast(workspaceTag, { type: 'objstore-put', ...meta('new-resource') }, null)
  hub.broadcastLocalRaw(workspaceTag, JSON.stringify({ type: 'objstore-deleted', resourceTag: 'old-resource', version: 1 }))
  lookup.resolve([meta('old-resource')])
  await subscribing
  assert.deepEqual(messages.map((m) => m.type), ['workspace-subscribed', 'workspace-state', 'objstore-put', 'objstore-deleted'])
})

it('bounds broadcasts buffered across overlapping subscription snapshots', () => {
  const peers = new WeakMap()
  let terminated = false
  const messages = []
  const socket = {
    OPEN: 1, readyState: 1, bufferedAmount: 0,
    send: (s) => messages.push(s),
    terminate() { terminated = true; this.readyState = 3 },
  }
  peers.set(socket, new Peer('nonce'))
  const hub = createHub({ peers, maxBufferedBytes: 30, debug: false })
  hub.subscribe(socket, 'tag')
  const release1 = hub.pauseBroadcasts(socket)
  const release2 = hub.pauseBroadcasts(socket)
  hub.broadcast('tag', { type: 'small' }, null)
  release1()
  assert.equal(messages.length, 0, 'other snapshot is still pending')
  hub.broadcast('tag', { payload: 'x'.repeat(100) }, null)
  release2()
  assert.equal(terminated, true)
  assert.equal(messages.length, 0, 'no delivery past close')
})

for (const outcome of ['recreated', 'deleted', 'failed']) {
  it(`discards an older subscription lookup after a newer ${outcome === 'failed' ? 'successful' : outcome} snapshot`, async (t) => {
    const [readInventory, older, newer] = heldReads(2)
    const { socket, messages, subscribe } = await openSubscriber(t, { readInventory })
    const subscribingOlder = subscribe()
    await older.begun
    const subscribingNewer = subscribe()
    await newer.begun
    const current = outcome === 'deleted' ? [] : [{ ...meta('resource'), incarnation: 'B' }]
    newer.resolve(current)
    await subscribingNewer
    // Now the older must neither restore an old lineage or deletion, nor
    // close the connection just refreshed.
    if (outcome === 'failed') older.reject(new Error('obsolete lookup failed'))
    else older.resolve([{ ...meta('resource', 5), incarnation: 'A' }])
    await subscribingOlder
    assert.deepEqual(messages.filter((m) => m.type === 'workspace-subscribed').map((m) => m.resources), [current])
    assert.equal(messages.filter((m) => m.type === 'workspace-state').length, 1, 'obsolete chain reply is suppressed too')
    assert.equal(socket.readyState, socket.OPEN)
  })
}

for (const stalledStage of ['inventory', 'chain']) {
  it(`releases a superseded ${stalledStage} lookup's pause before that lookup settles`, async (t) => {
    const [read, ...lookups] = heldReads(3)
    const pending = []
    // Before the database closes, which `openSubscriber` sees to.
    t.after(async () => {
      for (const lookup of lookups) lookup.resolve([])
      await Promise.allSettled(pending)
    })
    const { workspaceTag, hub, socket, messages, subscribe } = await openSubscriber(t, stalledStage === 'inventory' ? { readInventory: read } : { readChain: read })
    hub.subscribe(socket, 'other-workspace')
    pending.push(subscribe())
    await lookups[0].begun
    hub.broadcast(workspaceTag, { type: 'before-retry' }, null)
    pending.push(subscribe())
    await lookups[1].begun
    assert.deepEqual(messages, [], 'handoff must not flush broadcasts before the replacement snapshot')
    hub.broadcast('other-workspace', { type: 'during-retry' }, null)
    lookups[1].resolve([])
    await pending[1]
    assert.deepEqual(messages.map((m) => m.type), ['workspace-subscribed', 'workspace-state', 'before-retry', 'during-retry'], 'both workspaces resume while the obsolete lookup is still pending')
    hub.broadcast(workspaceTag, { type: 'live' }, null)
    assert.equal(messages.at(-1).type, 'live', 'future broadcasts are not left buffered')

    // The old finally can run during another subscription. Its release
    // must be harmless, including when the obsolete read rejects late.
    pending.push(subscribe())
    await lookups[2].begun
    hub.broadcast('other-workspace', { type: 'during-third' }, null)
    if (stalledStage === 'chain') lookups[0].reject(new Error('obsolete chain failed'))
    else lookups[0].resolve([])
    await pending[0]
    assert.equal(messages.at(-1).type, 'live', 'old cleanup cannot release the third lookup pause')
    assert.equal(socket.readyState, socket.OPEN)
    lookups[2].resolve([])
    await pending[2]
    assert.deepEqual(messages.slice(-3).map((m) => m.type), ['workspace-subscribed', 'workspace-state', 'during-third'])
  })
}
