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

  test(`${view}: told as of hours ago, nothing newer to be had, still is as it is come back to and that fails again`, async t => {
    clocked(t)
    const stale = Date.now() - 3 * hour
    tells({ stale, readAt: stale })
    const element = await opened(t, view)
    const givenUp = async () => {
      for (let second = 0; second < 80; second++) await elapse(t, 1000, element)
      return /As of [^<]*/u.exec(templateText(element.render()))?.[0]
    }
    const asOf = await givenUp()
    assert.notEqual(asOf, undefined)
    tellsFailing()
    await away(t, 61_000)
    assert.match(templateText(element.render()), /Updating…/u)
    assert.equal(await givenUp(), asOf)
  })

  test(`${view}: asked for again as it is being read again, where that fails, a second after, then twice as long each time, what is held shown`, async t => {
    clocked(t)
    tellsStale(() => Promise.reject(new Error('Bad gateway')))
    const element = await opened(t, view)
    const before = templateText(element.render())
    await elapse(t, 0)
    assert.deepEqual(how(), [...times(asksOf, {}), ...times(asksOf, AGAIN)])
    for (const seconds of [1, 2, 4]) {
      assert.deepEqual(await asked(() => { t.mock.timers.tick(seconds * 1000 - 1); element.render() }), [], `not ${seconds} seconds after`)
      await elapse(t, 50)
      assert.deepEqual(how(), times(asksOf, AGAIN))
    }
    assert.equal(templateText(element.render()), before)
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

test('one left and opened again asks as one looked at again; one on no page asks for nothing', async t => {
  clocked(t)
  tells()
  const first = await opened(t, 'issues')
  first.disconnectedCallback()
  await away(t, 60_000)
  assert.equal(requests.length, 1)
  const second = await opened(t, 'issues')
  assert.deepEqual(how(), [{}, AGAIN])
  second.disconnectedCallback()
  t.mock.timers.tick(20_000)
  await opened(t, 'issues')
  assert.equal(requests.length, 2, 'read lately')
})

test('another list, kind or repository shown in its place, a list comes back as one opened again', async t => {
  clocked(t)
  tells()
  const element = await opened(t, 'issues')
  const comes = async (back, there) => {
    there()
    await settled(element)
    requests.length = 0
    t.mock.timers.tick(61_000)
    back()
    await settled(element)
    return requests.map(([view, listState, { again }]) => [view, listState, again])
  }
  const { repository } = element
  for (const [back, there] of [[() => showActivitySubtab('issues', null), () => showActivitySubtab('issues', 'closed')], [() => { element.kind = 'issues' }, () => { element.kind = 'pulls' }],
    [() => { element.repository = repository }, () => { element.repository = { ...repository, repoId: 8 } }]]) assert.deepEqual(await comes(back, there), [['issues', 'open', true]])
})

test('a list whose next page is being read is asked for again once that lands, or, landed out of sight, as its page is looked at next', async t => {
  clocked(t)
  tells({ more: true, after: 'p_1' })
  const element = await opened(t, 'issues')
  const next = Promise.withResolvers()
  answer = (view, what, { after }) => after ? next.promise : Promise.resolve(listed([1], { more: true, after: 'p_1' }))
  t.mock.timers.tick(40_000)
  element.list('open').more()
  await away(t, 0)
  assert.equal(requests.length, 2)
  next.resolve(listed([2], { more: true, after: 'p_2' }))
  await setImmediate()
  assert.deepEqual(how(), [{}, {}, AGAIN])
  assert.deepEqual(numbersOf(element.list('open').entry), [1, 2])
  requests.length = 0
  const third = Promise.withResolvers()
  answer = (view, what, { again }) => again ? unanswered() : third.promise
  t.mock.timers.tick(40_000)
  element.list('open').more()
  await away(t, 0)
  page.hidden = true
  third.resolve(listed([3]))
  await setImmediate()
  assert.equal(requests.length, 1)
  await away(t, 0)
  assert.deepEqual(how(), [{}, AGAIN])
})

test('what is being asked for already, as it was shown, is not asked for again', async t => {
  clocked(t)
  tells()
  const commits = await opened(t, 'commits')
  // Another commit shown, not among those told: read afresh.
  const refreshed = Promise.withResolvers()
  answer = () => refreshed.promise
  t.mock.timers.tick(40_000)
  commits.repository = { ...commits.repository, commit: 'd'.repeat(40) }
  commits.render()
  await away(t, 0)
  assert.deepEqual(requests.map(([, , { fresh = false, again = false }]) => [fresh, again]), [[false, false], [true, false]])
  refreshed.resolve(history({ commits: [commit('d'.repeat(40), [SHA])] }))
  await setImmediate()
  await away(t, 20_000)
  assert.equal(requests.length, 2)
  await away(t, 20_000)
  assert.deepEqual(how(), [{}, {}, AGAIN])
  commits.disconnectedCallback()
  requests.length = 0
  tells({ reading: 500 })
  const pulse = await opened(t, 'pulse')
  answer = (view, what, options, signal) => new Promise((_resolve, reject) => { signal?.addEventListener('abort', () => { reject(signal.reason) }) })
  t.mock.timers.tick(0)
  await away(t, 40_000)
  assert.deepEqual(how(), [{}, AGAIN])
  // Let go of, then opened again: asked for once.
  pulse.disconnectedCallback()
  await setImmediate()
  t.mock.timers.tick(1000)
  await opened(t, 'pulse')
  await elapse(t, 5000)
  assert.deepEqual(how(), [{}, AGAIN, AGAIN])
})

test('one that lands as the clock is set back is not asked for over and over', async t => {
  clocked(t)
  tells()
  await opened(t, 'pulse')
  t.mock.timers.setTime(NOW + 80_000)
  const landing = Promise.withResolvers()
  answer = () => landing.promise
  await away(t, 0)
  t.mock.timers.reset()
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW + 20_000 })
  answer = () => assert.fail('asked for again')
  landing.resolve(told.pulse())
  await setImmediate()
  assert.equal(requests.length, 2)
})

test('a pulse waited for is read as of when that lands', async t => {
  clocked(t)
  tells({ reading: 500 })
  await opened(t, 'pulse')
  const waited = Promise.withResolvers()
  answer = () => waited.promise
  t.mock.timers.tick(0)
  t.mock.timers.tick(40_000)
  waited.resolve(told.pulse())
  await setImmediate()
  await away(t, 20_000)
  assert.equal(requests.length, 2)
  await away(t, 20_000)
  assert.deepEqual(how(), [{}, AGAIN, AGAIN])
})

test('a second page asked for again before its first was read once more tells nothing', async t => {
  clocked(t)
  tells({ more: true, after: 'p_1' })
  const element = await opened(t, 'issues')
  answer = () => Promise.resolve(listed([2, 3], { more: true, after: 'p_2' }))
  await readOn(element.list('open'))
  const waits = []
  answer = (view, what, { after }) => {
    if (!after) return Promise.resolve(listed([1], { more: true, after: 'p_1' }))
    waits.push(Promise.withResolvers())
    return waits.at(-1).promise
  }
  await away(t, 40_000)
  await away(t, 40_000)
  assert.equal(waits.length, 2)
  // The next page read as it lands stays, and is gone on from.
  element.list('open').more()
  waits[1].resolve(listed([2, 4], { more: true, after: 'n_2', counts: { open: 7, closed: 6 }, readAt: Date.now() + 1 }))
  waits[0].resolve(listed([3, 4], { more: true, after: 'n_2' }))
  await setImmediate()
  waits[2].resolve(listed([5], { more: true, after: 'p_3' }))
  await setImmediate()
  const { entry } = element.list('open')
  assert.deepEqual([numbersOf(entry), entry.after, entry.counts], [[1, 2, 4, 5], 'p_3', { open: 7, closed: 6 }])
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

test('an item in neither of a list\'s first two pages stays where it was, the first read well before the second: updated in between, it may be above both; read together, it goes', async t => {
  clocked(t)
  const pages = { null: [[1, 2], 'p_1'], p_1: [[3, 4, 5], 'p_2'] }
  // How long before it is asked for the first was read, as for another reader; the item updated since.
  let ago = 0, updated = null
  answer = (view, what, { after }) => {
    const [numbers, next] = pages[after]
    return Promise.resolve(listed([], { items: numbers.map(number => issue(number, number === updated ? { updatedAt: NOW } : {})), more: true, after: next, readAt: Date.now() - (after ? 0 : ago) }))
  }
  const element = await opened(t, 'issues')
  const { entry } = element.list('open')
  const shows = () => [numbersOf(entry), entry.after]
  await readOn(element.list('open'))
  // Issue 4 updated since the first was read, 6 now on the second for it; 3 closed before both.
  pages.p_1 = [[5, 6], 'n_2']
  ago = 8000
  await away(t, 40_000)
  assert.deepEqual(shows(), [[1, 2, 3, 4, 5, 6], 'n_2'], 'on from where the second ends, none held past it')
  ago = 90_000
  await away(t, 40_000)
  assert.deepEqual(shows()[0], [1, 2, 3, 4, 5, 6])
  pages.null = [[4, 1, 2], 'p_1']
  updated = 4
  ago = 2000
  await away(t, 40_000)
  assert.deepEqual(shows()[0], [4, 1, 2, 5, 6])
})

// How squashed pull requests are asked for each three seconds, `count` times over.
const asksIn = (t, count) => asked(async () => { for (let time = 0; time < count; time++) await elapse(t, 3000) })

test('the squashed pull requests GitHub is still looking up are asked for one ask at a time, each three seconds, however many answers say so, till ten after the last that did', async t => {
  clocked(t)
  tells({ pullsPending: true })
  await opened(t, 'commits')
  answer = () => Promise.resolve(history({ pullsPending: true }))
  assert.deepEqual(how(), [{}, ALONE])
  assert.equal((await asksIn(t, 4)).length, 4)
  t.mock.timers.tick(20_000)
  await away(t, 0)
  assert.deepEqual(how().slice(-1), [AGAIN])
  assert.deepEqual(await asksIn(t, 20), times(10, ALONE))
  await away(t, 0)
  assert.deepEqual(how().slice(-2), [AGAIN, ALONE])
  // One found nothing more as another answer says so.
  const landing = Promise.withResolvers()
  answer = () => landing.promise
  await asksIn(t, 1)
  answer = () => Promise.resolve(history({ pullsPending: true }))
  await away(t, 30_000)
  landing.resolve(history())
  await setImmediate()
  assert.deepEqual(await asksIn(t, 2), [ALONE, ALONE])
  // One held longer by the server is followed at once.
  const held = Promise.withResolvers()
  answer = () => held.promise
  await asksIn(t, 1)
  answer = unanswered
  t.mock.timers.tick(5000)
  held.resolve(history({ pullsPending: true }))
  await setImmediate()
  t.mock.timers.tick(0)
  assert.deepEqual(how(), [ALONE, ALONE])
})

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

test('squashed pull requests are not asked for between two asks once another history shows in the place of theirs, till that is back', async t => {
  const { element } = await lookingUp(t)
  const { repository } = element
  const shows = async path => {
    element.repository = { ...repository, path }
    await settled(element)
  }
  await shows('src')
  assert.deepEqual(await asksIn(t, 3), [])
  await shows('')
  assert.deepEqual(how(), [ALONE, ALONE])
  assert.deepEqual(await asksIn(t, 1), [ALONE, ALONE])
})

test('the commits read past the first page of every branch\'s stay as it is asked for again; a directory\'s own at a revision, which stay as they are, are not asked for', async t => {
  clocked(t)
  answer = (view, ref, { page: number }) => Promise.resolve(history(number > 1 ? { commits: [commit(OLDER, ['c'.repeat(40)])], branches: [] } : { commit: SHA }))
  const element = await opened(t, 'commits')
  await readOn(element.history(element.mode()))
  requests.length = 0
  await away(t, 40_000)
  assert.deepEqual(requests.map(([, ref, { page: number, again }]) => [ref, number, again]), [['', 1, true]])
  assert.match(templateText(element.render()), /commit a[^]*commit b/u)
  element.repository = { ...element.repository, path: 'src' }
  await settled(element)
  assert.deepEqual(await asked(() => away(t, 40_000)), [])
})
