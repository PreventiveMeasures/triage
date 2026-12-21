// A repository's last commit under its name on a team's Repositories tab
// (ui/view/repository-last-commit.js): what the server kept shows at once, and
// the latest is read behind it; its hash and date in the row, its subject and
// author in its tooltip; the latest of several paths; none where none is told.
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { mock, test } from 'node:test'
import './_polyfills.js'
import { templateText } from './_lit.js'

const state = { managedSession: { id: 's', role: 'view' } }
// Each request, and its answer to give.
const asked = []
mock.module('../client/index.js', { exports: { state } })
mock.module('lit/directives/unsafe-html.js', { exports: { unsafeHTML: value => value } })
mock.module('../ui/view/client-managed.js', { exports: {
  fetchRepositoryLastCommit(repoId, path, { fresh = false } = {}) {
    const { promise, resolve, reject } = Promise.withResolvers()
    asked.push({ repoId, path, fresh, resolve, reject })
    return promise
  },
} })
const { latestCommit, lastCommit } = await import('../ui/view/repository-last-commit.js')
// Not connected: its updates none.
const Element = class extends customElements.get('repository-last-commit') { requestUpdate() {} }
const text = value => templateText(value).replaceAll(/<svg[\s\S]*?<\/svg>/gu, '')

const [a, b, c] = ['a', 'b', 'c'].map(char => char.repeat(40))
const commit = (sha, committedAt, subject = `Commit ${sha[0]}`) => ({ sha, subject, authorName: 'Octo Cat', authorLogin: 'octo', committedAt })
const thisYear = new Date().getFullYear()

test('a kept commit shows at once and the latest replaces it, its hash and date shown, its subject and author in its tooltip', async () => {
  const row = Object.assign(new Element(), { repoId: 1, paths: [] })
  assert.match(text(row.render()), /class="workspace-content-last-commit is-loading"/u, 'reading, nothing told yet')
  assert.deepEqual(asked.map(({ repoId, path, fresh }) => [repoId, path, fresh]), [[1, '', false]], 'the kept one asked first')
  asked.shift().resolve({ commit: commit(a, new Date(thisYear, 0, 5).getTime(), 'Kept work'), kept: true })
  await setImmediate()
  const kept = text(row.render())
  assert.match(kept, /data-tooltip=a{40} data-tooltip-icon="commit"/u)
  assert.match(kept, /<code>aaaaaaa<\/code>/u)
  assert.match(kept, /class="workspace-content-date">Jan 5</u)
  assert.deepEqual(JSON.parse(/data-tooltip-commit-info=(\{.*?\})>/u.exec(kept)[1]),
    { tags: [], title: 'Kept work', authorName: 'Octo Cat', authorLogin: 'octo', date: new Date(thisYear, 0, 5).getTime() })
  assert.deepEqual(asked.map(({ repoId, path, fresh }) => [repoId, path, fresh]), [[1, '', true]], 'then the latest, the kept one shown meanwhile')
  asked.shift().resolve({ commit: commit(b, new Date(2024, 4, 9).getTime(), 'Latest work'), kept: false })
  await setImmediate()
  const latest = text(row.render())
  assert.match(latest, /<code>bbbbbbb<\/code>/u)
  assert.match(latest, /May 9, 2024/u, 'its year, not this one')
  assert.match(latest, /"title":"Latest work"/u)
  row.render()
  assert.equal(asked.length, 0, 'held, not asked again')
})

test('one the server read just now is not asked for again; a repository linked at several paths shows the latest of theirs', async () => {
  const row = Object.assign(new Element(), { repoId: 2, paths: ['packages/a', 'packages/b'] })
  row.render()
  assert.deepEqual(asked.map(({ path, fresh }) => [path, fresh]), [['packages/a', false], ['packages/b', false]])
  const [first, second] = asked.splice(0)
  first.resolve({ commit: commit(a, 1000), kept: false })
  await setImmediate()
  assert.match(text(row.render()), /<code>aaaaaaa<\/code>/u, 'one told, the other still read')
  second.resolve({ commit: commit(c, 2000), kept: false })
  await setImmediate()
  assert.match(text(row.render()), /<code>ccccccc<\/code>/u, 'the later of the two')
  assert.equal(asked.length, 0, 'each read just now')
})

test('none shows for an empty repository, one refused, or one whose read failed', async () => {
  const empty = Object.assign(new Element(), { repoId: 3, paths: [] })
  empty.render()
  asked.shift().resolve({ commit: null, kept: false })
  await setImmediate()
  assert.equal(text(empty.render()), '')

  const refused = Object.assign(new Element(), { repoId: 4, paths: [] })
  refused.render()
  asked.shift().reject(Object.assign(new Error('This repository is not available to you.'), { status: 404 }))
  await setImmediate()
  assert.equal(text(refused.render()), '')
  assert.equal(asked.length, 0, 'read again only later')

  // A kept one stays through a failed read of the latest.
  lastCommit(5, '')
  asked.shift().resolve({ commit: commit(a, 1000), kept: true })
  await setImmediate()
  asked.shift().reject(Object.assign(new Error('GitHub took too long to answer.'), { status: 502 }))
  await setImmediate()
  assert.equal(latestCommit(5, []).sha, a)
})

test('another session forgets what was held', async () => {
  lastCommit(6, '')
  asked.shift().resolve({ commit: commit(a, 1000), kept: false })
  await setImmediate()
  assert.equal(latestCommit(6, []).sha, a)
  state.managedSession = { id: 'other', role: 'view' }
  assert.equal(latestCommit(6, []), undefined)
  assert.equal(asked.length, 1, 'read again for it')
})
