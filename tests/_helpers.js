// A real server-e2e for a test to talk to, and the waits an in-process `ws` server needs.

import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

// `server-e2e/index.ts` in a child process, up once its listening banner is out, with its data in a temp dir.
//   `dir`    uses this dir instead, and leaves it in place, for a restart over the same DB.
//   `config` is written as its config.json. There is none otherwise: CONFIG_PATH always points into the dir, as the
//            default, a git-ignored file beside the source, may hold a developer's password and gate every test.
//   `env`    goes over the defaults.
export async function bootServer({ dir = null, config, env = {} } = {}) {
  const ownsDir = dir == null
  const serverDir = dir ?? mkdtempSync(path.join(tmpdir(), 'deepview-test-'))
  if (config !== undefined) writeFileSync(path.join(serverDir, 'config.json'), JSON.stringify(config))
  const proc = spawn(process.execPath, ['server-e2e/index.ts'], {
    env: {
      ...process.env,
      PORT: '0',
      HOST: '127.0.0.1',
      DB_PATH: path.join(serverDir, 'data.db'),
      OBJSTORE_DIR: path.join(serverDir, 'objstore'),
      CONFIG_PATH: path.join(serverDir, 'config.json'),
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let port
  try {
    port = await awaitListeningPort(proc)
  } catch (err) {
    if (proc.exitCode == null) proc.kill('SIGKILL')
    if (ownsDir) rmSync(serverDir, { recursive: true, force: true })
    throw err
  }
  return {
    proc,
    serverDir,
    port,
    serverUrl: `ws://127.0.0.1:${port}/api/sync`,
    httpOrigin: `http://127.0.0.1:${port}`,
    // Fine on a server the test has already stopped. One that won't stop is killed, or it would outlive the run.
    async teardown() {
      if (proc.exitCode == null && proc.signalCode == null) {
        proc.kill('SIGTERM')
        const sigkillTimer = setTimeout(() => proc.kill('SIGKILL'), 3_000)
        try {
          await new Promise((resolve) => { proc.once('exit', resolve) })
        } finally { clearTimeout(sigkillTimer) }
      }
      if (ownsDir) rmSync(serverDir, { recursive: true, force: true })
    },
  }
}

// Rejects with the server's own stderr if it exits first.
function awaitListeningPort(proc, timeoutMs = 5_000) {
  return new Promise((resolve, reject) => {
    let buf = ''
    let stderrBuf = ''
    let settled = false
    function onData(d) {
      buf += String(d)
      const m = /ws:\/\/[^:]+:(\d+)\//u.exec(buf)
      if (m) finish(null, Number(m[1]))
    }
    function onErrData(d) { stderrBuf += String(d) }
    function onExit(code, signal) {
      const detail = stderrBuf.slice(0, 400).trim() || `exit ${code}, signal ${signal}`
      finish(new Error(`server exited during boot: ${detail}`))
    }
    function onError(err) { finish(err) }
    function finish(err, port) {
      if (settled) return
      settled = true
      clearTimeout(t)
      proc.stdout.removeListener('data', onData)
      proc.stderr.removeListener('data', onErrData)
      proc.removeListener('exit', onExit)
      proc.removeListener('error', onError)
      if (err) reject(err); else resolve(port)
    }
    const t = setTimeout(() => finish(new Error('server boot timeout')), timeoutMs)
    proc.stdout.on('data', onData)
    proc.stderr.on('data', onErrData)
    proc.once('exit', onExit)
    proc.once('error', onError)
  })
}

// Shuts an in-process `ws` WebSocketServer down without waiting for its peers: `wss.close()` calls back only once every
// connection has ended, and one still open has no reason to. `terminate()` destroys a socket with no handshake.
export async function closeWebSocketServer(wss, timeoutMs = 5_000) {
  for (const sock of wss.clients) sock.terminate()
  let timer
  const closed = new Promise((resolve, reject) => {
    wss.close(err => {
      // ws reports an already closed server through the callback as an error.
      if (err && err.message !== 'The server is not running') reject(err)
      else resolve()
    })
  })
  const timed = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('WebSocketServer close timeout')), timeoutMs)
  })
  try { await Promise.race([closed, timed]) } finally { clearTimeout(timer) }
}

// Resolves once `wss` is listening, and rejects if it can't be (EADDRINUSE, EMFILE), when 'listening' never fires.
export function awaitListening(wss, timeoutMs = 5_000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => finish(new Error('WebSocketServer listen timeout')), timeoutMs)
    function finish(err) {
      clearTimeout(t)
      wss.removeListener('listening', onListening)
      wss.removeListener('error', finish)
      if (err) reject(err); else resolve(wss)
    }
    function onListening() { finish(null) }
    wss.once('listening', onListening)
    wss.once('error', finish)
  })
}
