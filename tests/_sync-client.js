// The triage sync client as its tests drive it: workspaces open on a relay,
// edits saved and acknowledged, peers' revisions, and a relay a test scripts.
import './_polyfills.js' // first: the client modules need it as they load
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocketServer } from 'ws'
import { state } from '../client/state.ts'
import { buildAad, computeRevisionId, decryptJson, deriveSessionKey, deriveSigningKeypair, encryptJson, signSavePayload } from '../client/sync/sync-crypto.ts'
import { messagesHandled, setHydrationConflictResolver, triageSync } from '../client/sync/triage-sync.ts'
import { patchEntry } from '../client/triage-entry.ts'
import { saveTriage } from '../client/triage.js'
import { deleteWorkspace, upsertWorkspace, workspaceById } from '../client/workspaces.js'
import { awaitListening, closeWebSocketServer } from './_helpers.js'

// What a test leaves to undo, run last first by `resetSync`.
export const cleanups = []

// For `afterEach`: no session, workspace, relay, report or triage left.
export async function resetSync() {
  setHydrationConflictResolver(null)
  triageSync.closeSession()
  triageSync.setServerUrl('')
  triageSync.setEnabled(true)
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup()
  state.triage.clear()
  state.reports.length = 0
}

export async function waitFor(predicate, label, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`waitFor: ${label} did not become true within ${timeoutMs}ms`)
    await delay(10)
  }
}

// A save acknowledged, and none under way. An ack clears `pending` while its
// handler is still persisting, which then saves any edit made meanwhile.
export async function settled(workspaceId, label) {
  const idle = () => {
    const info = triageSync.sessionInfo(workspaceId)
    return info?.baseRevision != null && info.pending == null && !info.encrypting
  }
  do {
    await waitFor(idle, label)
    await messagesHandled()
  } while (!idle())
}

// One edit, saved and acknowledged.
export async function saveEdit(workspaceId, findingId, patch) {
  const label = `${findingId} ${JSON.stringify(patch)} acknowledged`
  const before = triageSync.sessionInfo(workspaceId).baseRevision
  patchEntry(state.triage, findingId, patch)
  await saveTriage()
  await waitFor(() => triageSync.sessionInfo(workspaceId).baseRevision !== before, label)
  await settled(workspaceId, label)
}

export const randomKey = () => crypto.getRandomValues(new Uint8Array(32)).toBase64()

// The loaded reports: the ids of their findings by file name.
export function loadReports(reports) {
  state.reports.length = 0
  for (const [fileName, ids] of Object.entries(reports)) state.reports.push({ fileName, groups: [ids.map(id => ({ id }))] })
}

export const putWorkspace = (id, privateKey, reports) => upsertWorkspace({ id, name: id, privateKey, reports })

export async function addWorkspace(reports, privateKey = randomKey()) {
  const id = `ws-${crypto.randomUUID()}`
  await putWorkspace(id, privateKey, reports)
  cleanups.push(() => deleteWorkspace(id))
  return id
}

// Online is only once each session's subscription is acknowledged.
export async function connect(serverUrl, ...workspaceIds) {
  for (const id of workspaceIds) triageSync.openSession(id)
  triageSync.setServerUrl(serverUrl)
  await waitFor(() => triageSync.status === 'online', 'sync online')
}

// A new workspace holding `attached` of the loaded `reports`, online.
export async function openWorkspace(serverUrl, reports, attached = Object.keys(reports)) {
  loadReports(reports)
  const id = await addWorkspace(attached)
  await connect(serverUrl, id)
  return id
}

// A new workspace for each of the loaded `reports`, all online on one socket.
export async function openWorkspaces(serverUrl, reports) {
  loadReports(reports)
  const ids = []
  for (const fileName of Object.keys(reports)) ids.push(await addWorkspace([fileName]))
  await connect(serverUrl, ...ids)
  return ids
}

// The workspace's chain, for a peer holding its key to write and read.
export async function chainOf(workspaceId) {
  const seed = workspaceById(workspaceId).privateKey
  const key = await deriveSessionKey(seed)
  const { privateKey: signingKey, publicKeyB64: tag } = await deriveSigningKeypair(seed, workspaceId)
  return {
    tag, signingKey,
    async revision(base, changeset, keyframe = false) {
      const { nonce, ciphertext } = await encryptJson(key, changeset, buildAad(tag, base))
      const payload = { publicKeyB64: tag, base, keyframe, nonceB64: nonce, ciphertextB64: ciphertext }
      return { base, keyframe, nonce, ciphertext, id: await computeRevisionId(payload), signature: await signSavePayload(signingKey, payload) }
    },
    changeset: ({ base, nonce, ciphertext }) => decryptJson(key, nonce, ciphertext, buildAad(tag, base)),
  }
}

// The id a sent save's ack or echo bears, as the client computed it.
export const savedId = ({ workspaceTag, base, keyframe, nonce, ciphertext }) =>
  computeRevisionId({ publicKeyB64: workspaceTag, base, keyframe, nonceB64: nonce, ciphertextB64: ciphertext })

// A relay for what the real one never sends. `handlers[type](msg, reply)` gets
// each frame received, `reply` answering under its workspace tag; without one
// of its own, a subscription is acknowledged and any other frame ignored.
export async function startFakeRelay(handlers = {}) {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await awaitListening(wss)
  cleanups.push(() => closeWebSocketServer(wss))
  const handle = { 'workspace-subscribe': (_msg, reply) => reply({ type: 'workspace-subscribed' }), ...handlers }
  const messages = []
  const relay = {
    url: `ws://127.0.0.1:${wss.address().port}`,
    messages,
    received: type => messages.filter(msg => msg.type === type),
    socket: null,
  }
  wss.on('connection', (socket) => {
    relay.socket = socket
    // The client subscribes only once it has the nonce to sign.
    socket.send(JSON.stringify({ type: 'challenge', nonce: crypto.randomUUID() }))
    socket.on('message', (data) => {
      const msg = JSON.parse(data.toString())
      messages.push(msg)
      handle[msg.type]?.(msg, frame => socket.send(JSON.stringify({ workspaceTag: msg.workspaceTag, ...frame })))
    })
  })
  return relay
}

class NoWebSocket {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  constructor() { throw new Error('forced SSE fallback') }
}

// Has the transport fall back to SSE for the test. `intercept(pathname, init)`
// gets each request it makes, to answer it with a response, or with nothing
// for the real one.
export function overSse(t, intercept) {
  const realFetch = globalThis.fetch
  t.mock.property(globalThis, 'WebSocket', NoWebSocket)
  t.mock.method(globalThis, 'fetch', async (input, init) => await intercept(new URL(input).pathname, init) ?? realFetch(input, init))
}
