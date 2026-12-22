// A team's Repositories tab's last commit and commit sparkline (ui/view/repository-last-commit.js).
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { mock, test } from 'node:test'
import './_polyfills.js'
import { templateText } from './_lit.js'

const state = { managedSession: { id: 's', role: 'view' } }
// Each request, and its answer to give.
const asked = []
// Weeks asked for, each answered none at once unless `weeksAnswer` holds it.
const weeksAsked = []
let weeksAnswer = null
mock.module('../client/index.js', { exports: { state } })
mock.module('lit/directives/unsafe-html.js', { exports: { unsafeHTML: value => value } })
mock.module('../ui/view/client-managed.js', { exports: {
  fetchRepositoryLastCommit(repoId, path, { fresh = false } = {}) {
    const { promise, resolve, reject } = Promise.withResolvers()
    asked.push({ repoId, path, fresh, resolve, reject })
    return promise
  },
  fetchRepositoryCommitWeeks(repoId, path, { fresh = false } = {}) {
    if (!weeksAnswer) return Promise.resolve({ weeks: null, kept: false })
    const { promise, resolve } = Promise.withResolvers()
    weeksAsked.push({ repoId, path, fresh, resolve })
    return promise
  },
} })
const { commitWeeks, latestCommit, lastCommit } = await import('../ui/view/repository-last-commit.js')
const { knowGithubUsers } = await import('../ui/view/github-users.js')
// Not connected: its updates none.
const Element = class extends customElements.get('repository-last-commit') { requestUpdate() {} }
const text = value => templateText(value).replaceAll(/<svg[\s\S]*?<\/svg>/gu, '')
// Without its sparkline's empty cell.
const shown = value => text(value).replace(/<span class="workspace-content-pulse"[^>]*><\/span>/u, '')

const [a, b, c] = ['a', 'b', 'c'].map(char => char.repeat(40))
const commit = (sha, committedAt, subject = `Commit ${sha[0]}`) => ({ sha, subject, authorName: 'Octo Cat', authorLogin: 'octo', committedAt })
const thisYear = new Date().getFullYear()
// A task on: weeks are asked for a task after their row renders.
const tick = () => new Promise(resolve => { setTimeout(resolve, 0) })
// Answers whatever earlier tests left reading, for their turns not to hold up the next.
async function settle() {
  await tick()
  while (asked.length > 0 || weeksAsked.length > 0) {
    asked.splice(0).forEach(request => { request.resolve({ commit: null, kept: false }) })
    weeksAsked.splice(0).forEach(request => { request.resolve({ weeks: null, kept: false }) })
    await tick()
  }
}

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
  assert.equal(shown(empty.render()), '')

  const refused = Object.assign(new Element(), { repoId: 4, paths: [] })
  refused.render()
  asked.shift().reject(Object.assign(new Error('This repository is not available to you.'), { status: 404 }))
  await setImmediate()
  assert.equal(shown(refused.render()), '')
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
  await settle()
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
  await settle()
  // A path named as an object's own property is none the catalog told.
  const row = Object.assign(new Element(), { repoId: 9, paths: ['lib', 'constructor'], told: { lib: null } })
  assert.equal(shown(row.render()), '')
  assert.deepEqual(asked.map(({ path, fresh }) => [path, fresh]), [['lib', true], ['constructor', false]], 'the one not told, as kept first')
  asked.splice(0).forEach(request => { request.resolve({ commit: request.path === 'lib' ? null : commit(c, 3000), kept: false }) })
  await setImmediate()
  assert.match(text(row.render()), /<code>ccccccc<\/code>/u)
})

const weeks = counts => ({ since: 0, counts })
const ramp = Array.from({ length: 52 }, (_, week) => week % 13 === 12 ? 4 : 0)

test('a sparkline of the past year left of the commit: what the catalog came with at once, the latest read once the commits are', async () => {
  await settle()
  weeksAnswer = true
  const row = Object.assign(new Element(), { repoId: 10, paths: [], toldWeeks: { '': weeks(ramp) } })
  const first = templateText(row.render())
  assert.match(first, /^<span class="workspace-content-pulse" data-tooltip=16 commits in the past year><svg viewBox=0 0 51 13 preserveAspectRatio="none"/u)
  assert.match(first, /<polyline points=0,12\.25 1,12\.25 [^ ]+ [^]*?11,12\.25 12,0\.75 13,12\.25 /u, 'each week from the bottom, its busiest at the top')
  assert.match(first, /workspace-content-pulse[^]*<\/span><span class="workspace-content-last-commit is-loading"/u, 'then the commit, still read')
  await tick()
  assert.deepEqual(weeksAsked.map(({ repoId, fresh }) => [repoId, fresh]), [[10, true]], 'the latest alone')
  weeksAsked.shift().resolve({ weeks: weeks(Array.from({ length: 52 }, () => 0)), kept: false })
  await setImmediate()
  assert.match(templateText(row.render()), /data-tooltip=0 commits in the past year[^]*points=0,12\.25 1,12\.25/u, 'a quiet year flat at the bottom')
  await settle()
  weeksAnswer = null
})

test('the sparkline holds its cell till told, and sums a repository’s paths', async () => {
  await settle()
  weeksAnswer = true
  const row = Object.assign(new Element(), { repoId: 11, paths: ['a', 'b'] })
  assert.match(templateText(row.render()), /^<span class="workspace-content-pulse" data-tooltip=><\/span>/u, 'empty, its size kept by its style')
  await tick()
  assert.deepEqual(weeksAsked.map(({ path }) => path), ['a', 'b'])
  const [first, second] = weeksAsked.splice(0)
  first.resolve({ weeks: weeks(ramp), kept: false })
  await setImmediate()
  assert.match(templateText(row.render()), /^<span class="workspace-content-pulse" data-tooltip=><\/span>/u, 'one path still read')
  second.resolve({ weeks: weeks(ramp.map(count => count / 2)), kept: false })
  await setImmediate()
  assert.match(templateText(row.render()), /data-tooltip=Commits a week in the past year, within its paths><svg[^]*12,0\.75/u)
  await settle()
  weeksAnswer = null
})

test('paths whose weeks start a week apart are summed week by week, not point by point', async () => {
  await settle()
  const week = 7 * 24 * 60 * 60_000
  const told = { a: { since: week, counts: Array.from({ length: 52 }, (_, at) => at) }, b: { since: 2 * week, counts: Array.from({ length: 52 }, (_, at) => 100 + at) } }
  assert.deepEqual(commitWeeks(17, ['a', 'b'], told), Array.from({ length: 52 }, (_, at) => (at + 1 < 52 ? at + 1 : 0) + 100 + at),
    'a\'s second week is b\'s first, and a has none of b\'s last')
  await settle()
})

test('weeks are read only once no commit waits for its turn', async () => {
  await settle()
  weeksAnswer = true
  for (const repoId of [12, 13, 14, 15, 16]) Object.assign(new Element(), { repoId, paths: [] }).render()
  await tick()
  assert.equal(asked.length, 4, 'four at once')
  assert.equal(weeksAsked.length, 0, 'the fifth commit first')
  asked.shift().resolve({ commit: null, kept: false })
  await tick()
  assert.equal(asked.length, 4, 'the fifth commit took the freed turn')
  assert.equal(weeksAsked.length, 0)
  asked.shift().resolve({ commit: null, kept: false })
  await tick()
  assert.equal(weeksAsked.length, 1, 'then a sparkline')
  await settle()
  weeksAnswer = null
})
