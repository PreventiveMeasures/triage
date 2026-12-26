import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { loadManagedStatic } from '../server-managed/static.ts'
import { loadStatic } from '../server-e2e/static.ts'
import { MANAGED_PAGES } from '../common/managed/routes.js'
import { tempDir } from './_temp-dir.js'

test('an Activity page alone names the modules its views load besides, a 304 of it too; a build listing none names none', async t => {
  const dir = await tempDir(t)
  await writeFile(join(dir, 'index.html'), '<!doctype html><html><head><link rel="modulepreload" href="./view.js"></head><body>App</body></html>')
  const answered = (serve, url, headers = {}) => {
    const answer = {}
    assert.equal(serve({ method: 'GET', url, headers }, { writeHead(status, told) { Object.assign(answer, told, { status }) }, end() {} }), true, url)
    return answer
  }
  const commit = 'c'.repeat(40), own = '</view.js>; rel="modulepreload"'
  const pages = [`/repo/7/${commit}/commits`, `/repo/7/${commit}/pulse/year?path=src`, `/repo/7/${commit}/replay`]
  assert.equal(answered(loadManagedStatic(dir), pages[0]).link, own)
  await writeFile(join(dir, 'activity-preload.json'), '["chunk-activity-1.js","chunk-A.js"]')
  for (const indexOnly of [false, true]) {
    const serve = loadManagedStatic(dir, { indexOnly })
    const { etag, link } = answered(serve, '/')
    assert.equal(link, own)
    for (const page of pages) {
      const activity = answered(serve, page)
      assert.equal(activity.link, `${own}, </chunk-activity-1.js>; rel="modulepreload", </chunk-A.js>; rel="modulepreload"`, page)
      assert.equal(activity.etag, etag)
      const unchanged = answered(serve, page, { 'if-none-match': etag })
      assert.deepEqual([unchanged.status, unchanged.link], [304, activity.link])
    }
    for (const page of ['/repo/7', `/repo/7/${commit}/code/3`, `/repo/7/${commit}/risk`, '/manage', '/pulse']) assert.equal(answered(serve, page).link, own, page)
  }
})

test('managed page GET/HEAD share HTML; API and missing assets never fall back; E2E unchanged', async t => {
  const dir = await tempDir(t)
  const html = '<!doctype html><html><head><base href="/"><link rel="modulepreload" href="./view.js"><script type="module" src="./view.js"></script></head><body>App</body></html>'
  await writeFile(join(dir, 'index.html'), html)
  await writeFile(join(dir, 'view.js'), 'export const app = true')
  const e2e = loadStatic(dir)
  const managed = loadManagedStatic(dir)
  const combined = loadManagedStatic(dir, { indexOnly: true })
  for (const [label, handler] of [['managed', managed], ['combined', (req, res) => combined(req, res) || e2e(req, res)], ['e2e', e2e]]) {
    const server = createServer((req, res) => { if (!handler(req, res)) { res.writeHead(404); res.end('not-found') } })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => new Promise(resolve => { server.close(resolve) }))
    const origin = `http://127.0.0.1:${server.address().port}`
    const root = await fetch(origin)
    const body = await root.text()
    for (const path of [...Object.values(MANAGED_PAGES), '/team/t', '/team/t/files', '/team/t/report/r', '/team/t/report/r/files', '/team/t/finding/issue', '/team/t/finding/issue.js', '/team/t/report/r/finding/https%3A%2F%2Fexample.com%2Fissue.js', '/team/t/bundle/b', '/team/t/bundle/b/code', '/manage/bundle/b/compare', '/unknown-page', '/teams/t/reports/r']) {
      const response = await fetch(origin + path)
      if (label === 'e2e') { assert.equal(response.status, 404); continue }
      assert.equal(response.status, 200, path)
      assert.equal(await response.text(), body, path)
      assert.equal(response.headers.get('etag'), root.headers.get('etag'))
      assert.match(response.headers.get('link'), /<\/view.js>/u)
      const head = await fetch(origin + path, { method: 'HEAD' })
      assert.equal(head.status, 200)
      assert.equal(await head.text(), '')
    }
    assert.equal(body.match(/<base href="\/">/gu)?.length, 1, 'the server preserves the document base without duplicating it')
    for (const path of ['/api', '/api/config', '/api/sync', '/api/unknown', '/%61pi/unknown', '/missing.js']) assert.equal((await fetch(origin + path)).status, 404, `${label} ${path}`)
    assert.equal(await (await fetch(`${origin}/view.js`)).text(), 'export const app = true')
    assert.equal((await fetch(`${origin}/manage`, { method: 'POST', body: 'x' })).status, 404)
  }
})
