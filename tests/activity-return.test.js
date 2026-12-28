import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { beforeEach, mock, test } from 'node:test'
import './_polyfills.js'
import { elapse, placed, readOn, settled, stopClock } from './_activity.js'
import { templateText } from './_lit.js'

// Lit first, which draws with a document where there is one.
await import('lit')
const page = Object.assign(new EventTarget(), { hidden: false })
globalThis.document = page

const state = {}
// What each view asked for: the view, what tells its asks apart, and with what.
const requests = []
let answer = null
const asks = (view, what, { signal, ...options } = {}) => {
  requests.push([view, what, options])
  return answer(view, what, options, signal)
}
mock.module('../client/index.js', { exports: { state } })
mock.module('../ui/view/client-managed.js', { exports: {
  fetchNpmDeltas: () => new Promise(() => {}),
  fetchPullDependencies: () => new Promise(() => {}),
  fetchPullDependenciesOf: () => new Promise(() => {}),
  fetchRepositoryAgents: (repoId, part, options) => asks('agents', part, options),
  fetchRepositoryHistory: (repoId, ref, path, options) => asks('commits', ref, options),
  fetchRepositoryIssues: (repoId, kind, { state: listState, ...options }) => asks(kind, listState, options),
  fetchRepositoryPulse: (repoId, weeks, options) => asks('pulse', weeks, options),
  fetchRepositoryPulseItems: (repoId, weeks, narrowing, options) => asks('narrowed', narrowing.authors.join(), options),
} })
mock.module('../ui/view/repository-code.js', { exports: { navigateToRepositoryCode() {}, shownRevision: ({ commit }) => ({ kind: 'commit', name: commit }) } })
mock.module('../ui/view/repository-compare.js', { exports: { repositoryCompareSource: () => null } })
mock.module('../ui/view/lazy-dialogs.js', { exports: { openRepositoryItemDialog() {} } })
mock.module('../ui/view/lazy-render.js', { exports: { watchNearViewport() {}, unwatchNearViewport() {} } })
for (const view of ['agents', 'history', 'issues', 'pulse']) await import(`../ui/view/repository-${view}.js`)
const { showActivitySubtab } = await import('../ui/view/repository-activity.js')
const { shownElements } = await import('../ui/view/activity-reads.js')
// What Commits hears of the printer from.
globalThis.window = new EventTarget()

const OLDER = 'b'.repeat(40), SHA = 'a'.repeat(40)
let session = 0
beforeEach(() => {
  requests.length = 0
  page.hidden = false
  // A session of its own each, so nothing kept from another test answers.
  state.managedSession = { id: `s-${++session}`, role: 'admin' }
  for (const tab of ['issues', 'pulls', 'pulse', 'agents']) showActivitySubtab(tab, null)
})

// Midday, so that no test goes on into the next day, which the pulse draws.
const NOW = Date.UTC(2026, 9, 14, 12), hour = 3_600_000
const issue = (number, more = {}) => ({ number, title: `Item ${number}`, author: 'octo', createdAt: 0, updatedAt: NOW - number * hour, closedAt: null, comments: 0, labels: [],
  moreLabels: 0, state: 'open', reason: null, ...more })
const listed = (numbers, more = {}) => ({ items: numbers.map(number => issue(number)), counts: { open: 9, closed: 4 }, more: false, after: null, readAt: Date.now(), ...more })
const commit = (sha, parents) => ({ sha, parents, subject: `commit ${sha[0]}`, authorName: 'Ada', authorLogin: null, committedAt: 1 })
const history = more => ({ all: true, commits: [commit(SHA, [OLDER])], branches: [{ name: 'main', sha: SHA }], tags: [], defaultBranch: 'main', unread: [], more: true, ...more })
const none = { count: 0, previous: 0, items: [] }
// What each view is first told, as `more` has it.
const told = {
  issues: more => listed([1], more),
  pulls: more => listed([1], more),
  commits: history,
  agents: more => ({ agents: [], pulls: [], commits: [], branches: [], issues: [], reading: null, after: null, ...more }),
  pulse: more => ({ weeks: 4, since: Date.now() - 24 * hour, previousSince: null, merged: none, opened: none, closed: none, created: none, stats: null, reading: null, pending: false, ...more }),
}
const tells = more => { answer = view => Promise.resolve(told[view](more)) }
// The same kept from now, till asked again, then as `waited` answers.
function tellsStale(waited) {
  const stale = Date.now()
  answer = (view, what, { again }, signal) => again ? waited(signal) : Promise.resolve(told[view]({ stale, readAt: stale }))
}
const unanswered = () => new Promise(() => {})
const tellsNothing = () => { answer = unanswered }
const tellsFailing = () => { answer = () => Promise.reject(new Error('Bad gateway')) }
const ELEMENTS = { commits: 'repository-history', issues: 'repository-issues', pulls: 'repository-issues', agents: 'repository-agents', pulse: 'repository-pulse' }
const shown = view => Object.assign(new (customElements.get(ELEMENTS[view]))(), { repository: { repoId: 7, repo: 'org/repo', commit: SHA, path: '' }, kind: view })
// `view` on the page till `t` ends, drawn as an update asks for it, once what it first asks for has come.
async function opened(t, view) {
  const element = placed(t, shown(view), () => { element.isUpdatePending = false; element.render() })
  await setImmediate()
  return element
}
// The reader's page out of sight for `ms`, then looked at again, `looks` times told of it.
async function away(t, ms, looks = 1) {
  page.hidden = true
  page.dispatchEvent(new Event('visibilitychange'))
  await elapse(t, ms)
  page.hidden = false
  for (let time = 0; time < looks; time++) page.dispatchEvent(new Event('visibilitychange'))
  await setImmediate()
  await setImmediate()
}
const clocked = t => { stopClock(t, NOW) }
// How each ask was made: as one again, and for what alone.
const how = () => requests.map(([, , { again, only }]) => ({ ...again && { again }, ...only && { only } }))
const AGAIN = { again: true }, ALONE = { again: true, only: 'pulls' }
const times = (count, ask) => Array.from({ length: count }, () => ask)
// How those are that `run` has asked for.
async function asked(run) {
  requests.length = 0
  await run()
  return how()
}
const numbersOf = ({ items }) => items.map(({ number }) => number)

for (const [view, after, asksOf, held] of [['commits', 30_000, 1, 'commit a'], ['issues', 30_000, 1, 'Item 1'], ['pulls', 60_000, 1, 'Item 1'], ['agents', 30_000, 4, ''], ['pulse', 30_000, 1, '']]) {
  test(`${view}: asked for again as its page is looked at again, once, where read ${after / 1000} seconds before, what is held shown meanwhile`, async t => {
    clocked(t)
    tells()
    const element = await opened(t, view)
    assert.equal(requests.length, asksOf)
    assert.deepEqual(await asked(() => away(t, after - 1000)), [], 'read lately')
    page.hidden = true
    t.mock.timers.tick(2000)
    element.render()
    page.dispatchEvent(new Event('visibilitychange'))
    await setImmediate()
    assert.deepEqual(requests, [], 'not while hidden')
    const before = templateText(element.render())
    tellsNothing()
    await away(t, 0, 3)
    assert.equal(templateText(element.render()), before)
    assert.deepEqual(how(), times(asksOf, AGAIN))
  })

  test(`${view}: come back to and failing, or told still as it was, asked for again a second after, then, as it is now, no more; hours after, said to be updating meanwhile`, async t => {
    clocked(t)
    tells()
    const element = await opened(t, view)
    const stale = Date.now()
    for (const answers of [tellsFailing, () => tells({ stale, readAt: stale })]) {
      answers()
      await asked(() => away(t, 3 * hour))
      assert.match(templateText(element.render()), new RegExp(`Updating…[^]*${held}`, 'u'))
      assert.deepEqual(how(), times(asksOf, AGAIN))
      tells()
      await elapse(t, 1050)
      assert.deepEqual(how(), times(2 * asksOf, AGAIN))
      assert.doesNotMatch(templateText(element.render()), /Updating…|As of/u)
      await away(t, 1000)
      assert.deepEqual(how(), times(2 * asksOf, AGAIN))
    }
  })

  test(`${view}: what is waited for as it is left is let go of, asked for again as it is next drawn; not while another still shows it`, async t => {
    clocked(t)
    const signals = []
    tellsStale(signal => new Promise((_resolve, reject) => { signals.push(signal); signal.addEventListener('abort', () => { reject(signal.reason) }) }))
    const beside = await opened(t, view), element = await opened(t, view)
    await elapse(t, 0)
    for (const [left, aborted] of [[beside, false], [element, true]]) {
      left.disconnectedCallback()
      assert.deepEqual(signals.map(signal => signal.aborted), times(asksOf, aborted))
    }
    assert.deepEqual(await asked(() => elapse(t, 20_000)), [])
    tells()
    element.connectedCallback()
    await settled(element)
    await elapse(t, 1000)
    assert.deepEqual(how(), times(asksOf, AGAIN))
    assert.doesNotMatch(templateText(element.render()), /role="alert"|Updating/u)
  })
}

// Nothing under Node loses the focus as it is moved: `update` stands in for a browser that takes it.
test('what loses the focus as an update moves it is given it back, but not what is gone, nor what has it still', t => {
  t.after(() => { delete page.activeElement })
  const body = {}, focused = []
  const tile = { focus(options) { focused.push(options) } }
  let holds = true, takes = true
  const { Shown } = shownElements(class {
    contains(element) { return holds && element === tile }
    update() { if (takes) page.activeElement = body }
  })
  for (const [had, given] of [[{}, 1], [{ holds: false }, 0], [{ takes: false }, 0]]) {
    ({ holds, takes } = { holds: true, takes: true, ...had })
    page.activeElement = tile
    focused.length = 0
    new Shown().update()
    assert.deepEqual(focused, times(given, { preventScroll: true }))
  }
})

test('a list\'s second page is asked for again with its first, once that is as it is now: an item closed there goes, those past it and where they go on from stay', async t => {
  clocked(t)
  const pages = { null: [[1, 2], 'p_1'], p_1: [[3, 4, 5], 'p_2'], p_2: [[6], 'p_3'] }
  // How many answers more tell the first page as it was.
  let late = 0
  answer = (view, what, { after }) => {
    const [numbers, next] = pages[after] ?? []
    return numbers ? Promise.resolve(listed(numbers, { more: true, after: next, ...!after && late-- > 0 && { stale: Date.now() } })) : Promise.reject(new Error('Bad gateway'))
  }
  const element = await opened(t, 'issues')
  const { entry } = element.list('open')
  await readOn(element.list('open'))
  requests.length = 0
  // Issue 4 closed since.
  Object.assign(pages, { null: [[1, 2], 'n_1'], n_1: [[3, 5], 'n_2'], n_2: [[6, 7], 'n_3'] })
  late = 1
  await away(t, 40_000)
  assert.deepEqual(requests.map(([, , options]) => options), [{ after: null, again: true }])
  await elapse(t, 1050)
  await setImmediate()
  assert.deepEqual(requests.map(([, , options]) => options), [{ after: null, again: true }, { after: null, again: true }, { after: 'n_1', again: true }])
  assert.deepEqual([numbersOf(entry), entry.after], [[1, 2, 3, 5], 'n_2'], 'none past it: on from where it ends')
  await readOn(element.list('open'))
  // Issue 5 closed since; then the read of the second page fails.
  pages.n_1 = [[3, 6], 'n_2']
  await away(t, 40_000)
  assert.deepEqual([numbersOf(entry), entry.after], [[1, 2, 3, 6, 7], 'n_3'])
  delete pages.n_1
  assert.deepEqual(await asked(() => away(t, 40_000)), [AGAIN, AGAIN])
  assert.deepEqual([numbersOf(entry), entry.after], [[1, 2, 3, 6, 7], 'n_3'])
  assert.doesNotMatch(templateText(element.render()), /role="alert"/u)
})

// How squashed pull requests are asked for each three seconds, `count` times over.
const asksIn = (t, count) => asked(async () => { for (let time = 0; time < count; time++) await elapse(t, 3000) })

// Commits open, the pull requests squashed into its first two pages still looked up; none is
// answered while `server.holds`.
async function lookingUp(t) {
  clocked(t)
  const server = { holds: false }
  answer = (view, ref, { only }, signal) => {
    if (only && server.holds) return new Promise((resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason)) })
    return Promise.resolve(history(ref ? { commit: SHA } : { pullsPending: true }))
  }
  const element = await opened(t, 'commits')
  await readOn(element.history(element.mode()))
  return { element, server }
}

test('squashed pull requests asked for are let go of as their reader leaves, each page\'s asked for again, ten times more, as they come back', async t => {
  const { element, server } = await lookingUp(t)
  assert.deepEqual(await asksIn(t, 2), [ALONE, ALONE, ALONE, ALONE])
  server.holds = true
  assert.deepEqual(await asksIn(t, 1), [ALONE, ALONE])
  element.disconnectedCallback()
  assert.deepEqual(await asksIn(t, 3), [])
  server.holds = false
  assert.deepEqual(await asked(() => opened(t, 'commits')), [ALONE, ALONE])
  assert.deepEqual(await asksIn(t, 20), times(18, ALONE))
})
