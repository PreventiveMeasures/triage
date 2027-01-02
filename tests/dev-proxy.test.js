import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer, request } from 'node:http'
import { createInterface } from 'node:readline'
import { test } from 'node:test'

async function devServer(t, handler) {
  const backend = createServer(handler).listen(0, '127.0.0.1')
  await once(backend, 'listening')
  t.after(() => { backend.closeAllConnections(); backend.close() })
  const dev = spawn(process.execPath, ['build.js', 'serve'], { cwd: new URL('..', import.meta.url), stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, BACKEND_HOST: '127.0.0.1', BACKEND_PORT: String(backend.address().port), PROXY_HOST: '127.0.0.1', PROXY_PORT: '0' } })
  t.after(async () => { if (dev.exitCode === null) { dev.kill('SIGKILL'); await once(dev, 'exit') } })
  for await (const line of createInterface({ input: dev.stdout })) {
    const listening = /^dev proxy: http:\/\/127\.0\.0\.1:(\d+)/u.exec(line)
    if (listening) return Number(listening[1])
  }
  throw new Error('the dev server never listened')
}

test('the dev proxy passes on a stream either side closes', async t => {
  const streams = []
  const port = await devServer(t, (req, res) => {
    streams.push(res)
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: hi\n\n')
  })
  const open = async () => {
    const asked = request({ host: '127.0.0.1', port, path: '/api/feed' }).end()
    const [answer] = await once(asked, 'response')
    await once(answer, 'data')
    return answer
  }
  const soon = () => ({ signal: AbortSignal.timeout(5000) })
  await t.test('the backend, as when it restarts', async () => {
    const answer = await open()
    streams.at(-1).destroy()
    const [error] = await once(answer, 'error', soon())
    assert.equal(error.code, 'ECONNRESET')
  })
  await t.test('the page, as when its tab closes', async () => {
    const answer = await open()
    const closed = once(streams.at(-1), 'close', soon())
    answer.destroy()
    await closed
  })
})

test('the dev proxy answers 404 to a path that reads as no URL, and goes on', async t => {
  const port = await devServer(t, (req, res) => { res.end('backend') })
  const status = async path => (await fetch(`http://127.0.0.1:${port}${path}`)).status
  assert.equal(await status('//'), 404)
  assert.equal(await status('/'), 200)
  assert.equal(await status('/api/config'), 200)
})
