// The waits of tests/_helpers.js that the WebSocket suites end and begin with. Neither may hang: the runner would wait
// for the file forever.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { WebSocket, WebSocketServer } from 'ws'
import { awaitListening, closeWebSocketServer } from './_helpers.js'

async function listeningServer() {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await awaitListening(wss)
  return { wss, url: `ws://127.0.0.1:${wss.address().port}` }
}

async function connect(url) {
  const sock = new WebSocket(url)
  await new Promise((resolve, reject) => {
    sock.once('open', resolve)
    sock.once('error', reject)
  })
  return sock
}

describe('closeWebSocketServer', () => {
  // A bare `wss.close(resolve)` never resolves here.
  it('resolves promptly with several live clients still connected', async () => {
    const { wss, url } = await listeningServer()
    const socks = await Promise.all([connect(url), connect(url), connect(url)])
    assert.equal(wss.clients.size, 3)
    const started = Date.now()
    await closeWebSocketServer(wss)
    assert.ok(Date.now() - started < 2_000, 'closed without waiting on the peers')
    for (const sock of socks) sock.close()
  })

  it('resolves on an idle server, and is safe to call twice', async () => {
    const { wss } = await listeningServer()
    await closeWebSocketServer(wss)
    await closeWebSocketServer(wss, 100)
  })

  it('rejects incomplete shutdown at the deadline', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const closing = closeWebSocketServer({ clients: [], close() {} }, 100)
    const rejected = assert.rejects(closing, /WebSocketServer close timeout/u)
    t.mock.timers.tick(100)
    await rejected
  })

  it('propagates unexpected close errors', async () => {
    const error = new Error('close failed')
    await assert.rejects(closeWebSocketServer({ clients: [], close(callback) { callback(error) } }), error)
  })

  it('stops accepting new connections', async () => {
    const { wss, url } = await listeningServer()
    await closeWebSocketServer(wss)
    await assert.rejects(connect(url), 'listener is gone')
  })
})

describe('awaitListening', () => {
  it('resolves once the server is listening', async () => {
    const { wss } = await listeningServer()
    assert.ok(wss.address().port > 0)
    await closeWebSocketServer(wss)
  })

  it('rejects instead of hanging when the listen fails', async () => {
    const { wss } = await listeningServer()
    const clash = new WebSocketServer({ port: wss.address().port, host: '127.0.0.1' })
    await assert.rejects(awaitListening(clash), 'listen error surfaces')
    await closeWebSocketServer(wss)
  })
})
