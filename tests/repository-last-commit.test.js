// A repository's last commit under its name on a team's Repositories tab
// (ui/view/repository-last-commit.js): what the catalog came with, else what the
// server kept, shows at once, and the latest is read behind it; its hash and date in the row, its subject and
// author in its tooltip, an author the app knows by their name and avatar; the
// latest of several paths; none where none is told.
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
const { knowGithubUsers } = await import('../ui/view/github-users.js')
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
  assert.match(kept, /data-tooltip=a{40} \.tooltipContent=<span class="tooltip-text tooltip-commit"><span>a{40}<\/span><\/span>/u)
  assert.match(kept, /<span class="tooltip-commit-message">Kept work<\/span><span class="tooltip-commit-meta">Octo Cat · Jan 5, \d{4}, \d/u,
    'its subject, then its author, unknown to the app, by their commit name, and its time')
  assert.match(kept, /<code>aaaaaaa<\/code>/u)
  assert.match(kept, /class="workspace-content-date">Jan 5</u)
  assert.deepEqual(asked.map(({ repoId, path, fresh }) => [repoId, path, fresh]), [[1, '', true]], 'then the latest, the kept one shown meanwhile')
  asked.shift().resolve({ commit: commit(b, new Date(2024, 4, 9).getTime(), 'Latest work'), kept: false })
  await setImmediate()
  const latest = text(row.render())
  assert.match(latest, /<code>bbbbbbb<\/code>/u)
  assert.match(latest, /May 9, 2024/u, 'its year, not this one')
  assert.match(latest, /tooltip-commit-message">Latest work</u)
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

test('an author the app knows shows in the tooltip by their name and avatar', async () => {
  const row = Object.assign(new Element(), { repoId: 7, paths: [] })
  row.render()
  // As the answer's users are known before it is read (client-managed.js callKnowing).
  const answer = { commit: { ...commit(a, 1000), authorLogin: 'octo', authorId: 2 }, kept: false, users: { octo: { id: 'user-2', login: 'octo', name: 'Octavia' } } }
  knowGithubUsers(answer)
  asked.splice(asked.findIndex(request => request.repoId === 7), 1)[0].resolve(answer)
  await setImmediate()
  assert.match(text(row.render()), /tooltip-commit-meta"><span class="app-user" data-tooltip=@octo on GitHub><span class="app-user-avatar" aria-hidden="true">O<img src=\/api\/avatar\/user-2 [^]*?<\/span><span class="app-user-name">Octavia<\/span><\/span> · /u)
})

test('what the catalog came with shows as the row first renders, with its author as the app knows them, and only the latest is read', async () => {
  asked.splice(0)
  const told = { '': { ...commit(a, 1000, 'Told before'), authorLogin: 'mona', authorId: 3, users: { mona: { id: 'user-3', login: 'mona', name: 'Mona' } } } }
  const row = Object.assign(new Element(), { repoId: 8, paths: [], told })
  const first = text(row.render())
  assert.match(first, /<code>aaaaaaa<\/code>/u, 'no reading shown')
  assert.match(first, /tooltip-commit-message">Told before<[^]*?<img src=\/api\/avatar\/user-3 [^]*?app-user-name">Mona</u)
  assert.deepEqual(asked.map(({ repoId, path, fresh }) => [repoId, path, fresh]), [[8, '', true]], 'the latest alone asked')
  asked.shift().resolve({ commit: commit(b, 2000, 'Latest work'), kept: false })
  await setImmediate()
  assert.match(text(row.render()), /<code>bbbbbbb<\/code>/u)
  // Held now: a catalog that came with an older one does not take its place.
  assert.match(text(Object.assign(new Element(), { repoId: 8, paths: [], told }).render()), /<code>bbbbbbb<\/code>/u)
  assert.equal(asked.length, 0)
})

test('a catalog that came with no commit for a path shows none, and still reads the latest', async () => {
  asked.splice(0)
  // A path named as an object's own property is none the catalog told.
  const row = Object.assign(new Element(), { repoId: 9, paths: ['lib', 'constructor'], told: { lib: null } })
  assert.equal(text(row.render()), '')
  assert.deepEqual(asked.map(({ path, fresh }) => [path, fresh]), [['lib', true], ['constructor', false]], 'the one not told, as kept first')
  asked.splice(0).forEach(request => { request.resolve({ commit: request.path === 'lib' ? null : commit(c, 3000), kept: false }) })
  await setImmediate()
  assert.match(text(row.render()), /<code>ccccccc<\/code>/u)
})
