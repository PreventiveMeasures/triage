import assert from 'node:assert/strict'
import { createServer, get } from 'node:http'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createBrotliDecompress } from 'node:zlib'
import { sendLines } from '../server-managed/http-response.ts'

// What a reader has of `lines` as each comes, and whether the response ended whole.
async function readOf(t, lines, allowed = () => Promise.resolve(true), onLine = () => {}) {
  const server = createServer((_req, res) => { void sendLines(res, lines, allowed) })
  await new Promise(resolve => { server.listen(0, '127.0.0.1', resolve) })
  t.after(() => new Promise(resolve => { server.close(resolve) }))
  return new Promise((resolve, reject) => {
    get({ host: '127.0.0.1', port: server.address().port }, res => {
      const read = []
      let text = ''
      const decoder = createBrotliDecompress()
      decoder.on('data', chunk => {
        text += chunk.toString()
        for (let end = text.indexOf('\n'); end !== -1; end = text.indexOf('\n')) { read.push(JSON.parse(text.slice(0, end))); onLine(read.at(-1)); text = text.slice(end + 1) }
      })
      decoder.on('error', () => {})
      res.on('error', () => {})
      // Cut short, what came is still decoded first.
      res.on('close', () => { decoder.end() })
      decoder.on('close', () => { resolve({ read, whole: res.complete }) })
      res.pipe(decoder)
    }).on('error', reject)
  })
}

test('lines ready at once are sent together, whether they still may be asked once for them all, all in order', async t => {
  let asked = 0
  const all = Array.from({ length: 500 }, (_, n) => ({ n }))
  const { read, whole } = await readOf(t, (async function* () { yield* all })(), () => { asked++; return Promise.resolve(true) })
  assert.deepEqual(read, all)
  assert.ok(whole)
  assert.ok(asked < 10, `asked ${asked} times`)
})

test('a line is sent as it is told, not held for the next', async t => {
  let had
  const first = new Promise(resolve => { had = resolve })
  const { read } = await readOf(t, (async function* () { yield { n: 1 }; await first; yield { n: 2 } })(), undefined, line => { if (line.n === 1) had() })
  assert.deepEqual(read, [{ n: 1 }, { n: 2 }])
})

test('those before a failure are sent, the response then cut short', async t => {
  t.mock.method(console, 'warn', () => {})
  const { read, whole } = await readOf(t, (async function* () { yield { n: 1 }; yield { n: 2 }; await delay(20); throw new Error('failed') })())
  assert.deepEqual(read, [{ n: 1 }, { n: 2 }])
  assert.ok(!whole)
})

test('one no longer allowed is told no more, what told the lines stopped', async t => {
  let stop, times = 0
  const stopped = new Promise(resolve => { stop = resolve })
  const { read, whole } = await readOf(t, (async function* () {
    try { for (let n = 1; n < 100; n++) { yield { n }; await delay(10) } } finally { stop() }
  })(), () => Promise.resolve(++times < 3))
  assert.deepEqual([read, whole], [[{ n: 1 }, { n: 2 }], false])
  await stopped
})
