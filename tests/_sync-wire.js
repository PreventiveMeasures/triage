// The relay's wire as a client speaks it. Signatures and frames are written out here, not taken from client/,
// so the server is held to the protocol and not to whatever the client sends.

import { Buffer } from 'node:buffer'
import { setTimeout as sleep } from 'node:timers/promises'
import { encodeUtf8 } from '../common/utf8.js'

export function b64url(bytes) { return Buffer.from(bytes).toString('base64url') }
export function randomId(length) { return b64url(crypto.getRandomValues(new Uint8Array(length))) }

// A workspace of its own: the signing key, and the public half that is its tag on the server.
export async function makeKp() {
  const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])
  return { sk: kp.privateKey, tag: (await crypto.subtle.exportKey('jwk', kp.publicKey)).x }
}

// What a signature covers: the domain, then each field on a line of its own, null as an empty one.
function canonical(...lines) { return encodeUtf8(lines.join('\n')) }

export async function signLines(sk, ...lines) {
  return b64url(await crypto.subtle.sign({ name: 'Ed25519' }, sk, canonical(...lines)))
}

function saveLines({ tag, base, keyframe, nonce, ciphertext }) {
  return ['deepview-triage-sync.v1.save', tag, base, keyframe ? '1' : '', nonce, ciphertext]
}
export function canonicalSave(fields) { return canonical(...saveLines(fields)) }

export function signPut(sk, { workspaceTag, resourceTag, prevVersion, prevIncarnation, contentHash, expectedLength }, connectionNonce) {
  return signLines(sk, 'deepview-objstore.v1.put', workspaceTag, resourceTag, prevVersion, prevIncarnation, contentHash, expectedLength, connectionNonce)
}

// A signed save of `text`. Its id, which the server must come to by itself, is the hash of the signed bytes.
export async function buildSave({ sk, tag }, base, text, { keyframe = false, nonce = randomId(12), ciphertext = b64url(encodeUtf8(text)) } = {}) {
  const fields = { tag, base, keyframe, nonce, ciphertext }
  const msg = { type: 'workspace-save', workspaceTag: tag, base, nonce, ciphertext, signature: await signLines(sk, ...saveLines(fields)) }
  if (keyframe) msg.keyframe = keyframe
  return { msg, id: b64url(await crypto.subtle.digest('SHA-256', canonicalSave(fields))) }
}

export async function buildSubscribe({ sk, tag }, from, connectionNonce) {
  const signature = await signLines(sk, 'deepview-triage-sync.v1.subscribe', tag, from, connectionNonce)
  return { type: 'workspace-subscribe', workspaceTag: tag, from, signature }
}

// What has arrived and nobody took yet. `recv` takes the first match, in or still to come.
export function createInbox() {
  const queue = []
  const waiters = []
  let ended = null
  return {
    push(item) {
      const i = waiters.findIndex((w) => w.predicate(item))
      if (i < 0) queue.push(item)
      else waiters.splice(i, 1)[0].resolve(item)
    },
    end(error) {
      ended = error
      for (const w of waiters.splice(0)) w.reject(error)
    },
    recv(predicate, timeoutMs = 5_000) {
      const i = queue.findIndex((item) => predicate(item))
      if (i >= 0) return Promise.resolve(queue.splice(i, 1)[0])
      if (ended) return Promise.reject(ended)
      return new Promise((resolve, reject) => {
        const waiter = { predicate, resolve, reject }
        waiters.push(waiter)
        const timer = setTimeout(() => {
          waiters.splice(waiters.indexOf(waiter), 1)
          reject(new Error(`recv: timeout (queue=${queue.length}, head=${JSON.stringify(queue[0] ?? null).slice(0, 200)})`))
        }, timeoutMs)
        waiter.resolve = (item) => { clearTimeout(timer); resolve(item) }
        waiter.reject = (error) => { clearTimeout(timer); reject(error) }
      })
    },
    // Anything nobody took counts, also if it was in before: what mustn't come would often come with, or ahead of, the
    // frame a test awaits first.
    async expectSilent(ms = 200) {
      await sleep(ms)
      if (queue.length > 0) throw new Error(`expectSilent: got ${JSON.stringify(queue).slice(0, 200)}`)
    },
  }
}

// A native WebSocket, as a browser has, past the challenge and closed with the test.
export async function connect(t, url) {
  const ws = new WebSocket(url)
  t.after(() => ws.close())
  const { push, end, recv, expectSilent } = createInbox()
  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(event.data)
    // `server-info` trails the challenge, so under load it can land in an `expectSilent` window.
    if (msg.type !== 'server-info') push(msg)
  })
  ws.addEventListener('error', (event) => end(event.error ?? new Error('websocket error')))
  const challenge = await recv((m) => m.type === 'challenge')
  return { ws, recv, expectSilent, connectionNonce: challenge.nonce, send(msg) { ws.send(JSON.stringify(msg)) } }
}

// Subscribes, and returns the snapshot: the objstore inventory of the ack and the chain behind it.
export async function subscribe(c, kp, from = null) {
  c.send(await buildSubscribe(kp, from, c.connectionNonce))
  const { resources } = await c.recv((m) => m.type === 'workspace-subscribed' && m.workspaceTag === kp.tag)
  const { revisions } = await c.recv((m) => m.type === 'workspace-state' && m.workspaceTag === kp.tag)
  return { resources, revisions }
}

export async function join(t, url, kp) {
  const c = await connect(t, url)
  await subscribe(c, kp)
  return c
}

// The chain as a newcomer gets it.
export async function chainOf(t, url, kp, from = null) {
  return (await subscribe(await connect(t, url), kp, from)).revisions
}
export function ids(revisions) { return revisions.map((r) => r.id) }

export function isAck(m) { return m.type === 'workspace-save-ack' }
export function hasRevisions(m) { return m.type === 'workspace-state' && m.revisions.length > 0 }

// Sends a save and waits until it is committed.
export async function save(c, kp, base, text, options) {
  const { msg, id } = await buildSave(kp, base, text, options)
  c.send(msg)
  await c.recv((m) => isAck(m) && m.id === id)
  return { msg, id }
}

// The same frame over the session-independent REST save plane.
export async function postSave(httpOrigin, msg) {
  const res = await fetch(`${httpOrigin}/api/sync/save`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(msg) })
  return { status: res.status, body: await res.json() }
}
