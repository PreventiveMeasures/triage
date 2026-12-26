// `build.js serve`, the dev server, in front of a stand-in backend.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer, request } from 'node:http'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

async function devServer(t, handler) {
  const backend = createServer(handler).listen(0, '127.0.0.1')
  await once(backend, 'listening')
  t.after(() => { backend.closeAllConnections(); backend.close() })
  const dev = spawn(process.execPath, ['build.js', 'serve'], { cwd: fileURLToPath(new URL('..', import.meta.url)), stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, BACKEND_HOST: '127.0.0.1', BACKEND_PORT: String(backend.address().port), PROXY_HOST: '127.0.0.1', PROXY_PORT: '0' } })
  t.after(async () => { if (dev.exitCode === null) { dev.kill('SIGKILL'); await once(dev, 'exit') } })
  let told = ''
  for await (const text of dev.stdout.setEncoding('utf8').iterator({ destroyOnReturn: false })) {
    told += text
    if (told.includes('dev proxy: ')) break
  }
  return { backend, port: Number(/http:\/\/127\.0\.0\.1:(\d+)/u.exec(told)[1]) }
}

test('the dev proxy passes on a stream either side closes', async t => {
  const streams = []
  const { port } = await devServer(t, (req, res) => {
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
  const { port } = await devServer(t, (req, res) => { res.end('backend') })
  const status = async path => {
    const [answer] = await once(request({ host: '127.0.0.1', port, path }).end(), 'response')
    answer.resume()
    return answer.statusCode
  }
  assert.equal(await status('//'), 404)
  assert.equal(await status('/'), 200)
  assert.equal(await status('/api/config'), 200)
})
