// A team repository row's Stasis mark (ui/view/repository-stasis.js).
import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import './_polyfills.js'
import { templateText } from './_lit.js'

const state = { managedSession: { id: 's', role: 'view' } }
const asked = []
mock.module('../client/index.js', { exports: { state } })
mock.module('../ui/view/client-managed.js', { exports: {
  fetchRepositoryStasisConfigs(repoId, path, { fresh = false } = {}) {
    const { promise, resolve, reject } = Promise.withResolvers()
    asked.push({ repoId, path, fresh, resolve, reject })
    return promise
  },
} })
const { stasisTip } = await import('../ui/view/repository-stasis.js')
const Element = class extends customElements.get('repository-stasis') { requestUpdate() {} }
// Its read starts a task after its row renders, behind the rows' commits.
const tick = () => new Promise(resolve => { setTimeout(resolve, 0) })
const text = value => templateText(value)

test('a repository with configs is marked as its row first renders, from what the catalog came with, and only the latest is read', async () => {
  const row = Object.assign(new Element(), { repoId: 1, paths: [], told: { '': ['stasis.config.json'] } })
  assert.equal(text(row.render()), '<span class="workspace-content-stasis" data-tooltip=Stasis: stasis.config.json><img src="./stasis.svg" alt="Stasis"></span>')
  await tick()
  assert.deepEqual(asked.map(({ repoId, fresh }) => [repoId, fresh]), [[1, true]])
  asked.shift().resolve({ configs: [], kept: false })
  await tick()
  assert.equal(text(row.render()), '', 'removed since')
})

test('one not told is unmarked while read, then marked by the configs of all its paths', async () => {
  const row = Object.assign(new Element(), { repoId: 2, paths: ['a', 'b'] })
  assert.equal(text(row.render()), '')
  await tick()
  assert.deepEqual(asked.map(({ path, fresh }) => [path, fresh]), [['a', false], ['b', false]])
  const [a, b] = asked.splice(0)
  a.resolve({ configs: ['stasis.config.json', 'a/stasis.config.json'], kept: false })
  await tick()
  assert.equal(text(row.render()), '', 'one path still read')
  b.resolve({ configs: ['stasis.config.json', 'b/x/stasis.config.json', 'b/stasis.config.json'], kept: false })
  await tick()
  assert.match(text(row.render()), /data-tooltip=Stasis: a\/stasis\.config\.json, b\/stasis\.config\.json, b\/x\/stasis\.config\.json and 1 more>/u, 'each once')
})

test('one refused is unmarked', async () => {
  const row = Object.assign(new Element(), { repoId: 3, paths: [], told: { '': ['stasis.config.json'] } })
  row.render()
  await tick()
  asked.shift().reject(Object.assign(new Error('This repository is not available to you.'), { status: 404 }))
  await tick()
  assert.equal(text(row.render()), '')
})

test('its tooltip names up to three', () => {
  assert.equal(stasisTip(['a/stasis.config.json']), 'Stasis: a/stasis.config.json')
  assert.equal(stasisTip(['1', '2', '3', '4', '5']), 'Stasis: 1, 2, 3 and 2 more')
})
