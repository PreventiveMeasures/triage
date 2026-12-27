import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { beforeEach, mock, test } from 'node:test'
import './_polyfills.js'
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
function tellsStale(waited = view => Promise.resolve(told[view]())) {
  const stale = Date.now()
  answer = (view, what, { again }) => again ? waited(view) : Promise.resolve(told[view]({ stale, readAt: stale }))
}
const unanswered = () => new Promise(() => {})
const tellsNothing = () => { answer = unanswered }
const tellsFailing = () => { answer = () => Promise.reject(new Error('Bad gateway')) }
const ELEMENTS = { commits: 'repository-history', issues: 'repository-issues', pulls: 'repository-issues', agents: 'repository-agents', pulse: 'repository-pulse' }
const shown = view => Object.assign(new (customElements.get(ELEMENTS[view]))(), { repository: { repoId: 7, repo: 'org/repo', commit: SHA, path: '' }, kind: view })
// `view` on the page till `t` ends, drawn as an update asks for it, once what it first asks for has come.
async function opened(t, view) {
  const element = Object.assign(shown(view), { performUpdate() { element.isUpdatePending = false; element.render() } })
  element.connectedCallback()
  t.after(() => element.disconnectedCallback())
  await setImmediate()
  return element
}
// The reader's page out of sight for `ms`, then looked at again, told of `times`.
async function away(t, ms, times = 1) {
  page.hidden = true
  page.dispatchEvent(new Event('visibilitychange'))
  t.mock.timers.tick(ms)
  await setImmediate()
  page.hidden = false
  for (let time = 0; time < times; time++) page.dispatchEvent(new Event('visibilitychange'))
  await setImmediate()
}
const clocked = t => t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW })
const how = () => requests.map(([, , { again, only }]) => ({ ...again && { again }, ...only && { only } }))

for (const [view, after, asksOf] of [['commits', 30_000, 1], ['issues', 30_000, 1], ['pulls', 60_000, 1], ['agents', 30_000, 4], ['pulse', 30_000, 1]]) {
  test(`${view}: asked for again as its page is looked at again, once, where read ${after / 1000} seconds before, what is held shown meanwhile`, async t => {
    clocked(t)
    tells()
    const element = await opened(t, view)
    assert.equal(requests.length, asksOf)
    requests.length = 0
    await away(t, after - 1000)
    assert.deepEqual(requests, [], 'read lately')
    page.hidden = true
    t.mock.timers.tick(2000)
    element.render()
    page.dispatchEvent(new Event('visibilitychange'))
    await setImmediate()
    assert.deepEqual(requests, [], 'not while hidden')
    const before = templateText(element.render())
    tellsNothing()
    await away(t, 0, 3)
    assert.deepEqual(how(), Array.from({ length: asksOf }, () => ({ again: true })))
    assert.equal(templateText(element.render()), before)
    assert.equal(requests.length, asksOf)
  })

  test(`${view}: come back to and failing, or told still as it was, asked for again a second after, then, as it is now, no more; hours after, said to be updating meanwhile`, async t => {
    clocked(t)
    tells()
    const element = await opened(t, view)
    const again = times => Array.from({ length: times * asksOf }, () => ({ again: true }))
    const stale = Date.now()
    for (const answers of [tellsFailing, () => tells({ stale, readAt: stale })]) {
      requests.length = 0
      answers()
      await away(t, 3 * hour)
      assert.match(templateText(element.render()), /Updating…/u)
      assert.deepEqual(how(), again(1))
      tells()
      t.mock.timers.tick(1050)
      await setImmediate()
      assert.deepEqual(how(), again(2))
      assert.doesNotMatch(templateText(element.render()), /Updating…|As of/u)
      await away(t, 1000)
      assert.deepEqual(how(), again(2))
    }
  })

  test(`${view}: told as of hours ago, nothing newer to be had, still is as it is come back to and that fails again`, async t => {
    clocked(t)
    const stale = Date.now() - 3 * hour
    tells({ stale, readAt: stale })
    const element = await opened(t, view)
    const givenUp = async () => {
      for (let second = 0; second < 80; second++) {
        t.mock.timers.tick(1000)
        element.render()
        await setImmediate()
      }
      return /As of [^<]*/u.exec(templateText(element.render()))?.[0]
    }
    const asOf = await givenUp()
    assert.notEqual(asOf, undefined)
    tellsFailing()
    await away(t, 61_000)
    assert.match(templateText(element.render()), /Updating…/u)
    assert.equal(await givenUp(), asOf)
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
    assert.deepEqual(focused, Array.from({ length: given }, () => ({ preventScroll: true })))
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
  assert.deepEqual(how(), [{}, { again: true }])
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
    element.render()
    await setImmediate()
    requests.length = 0
    t.mock.timers.tick(61_000)
    back()
    element.render()
    await setImmediate()
    return requests.map(([view, listState, { again }]) => [view, listState, again])
  }
  assert.deepEqual(await comes(() => showActivitySubtab('issues', null), () => showActivitySubtab('issues', 'closed')), [['issues', 'open', true]])
  assert.deepEqual(await comes(() => { element.kind = 'issues' }, () => { element.kind = 'pulls' }), [['issues', 'open', true]])
  const { repository } = element
  assert.deepEqual(await comes(() => { element.repository = repository }, () => { element.repository = { ...repository, repoId: 8 } }), [['issues', 'open', true]])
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
  assert.deepEqual(how(), [{}, {}, { again: true }])
  assert.deepEqual(element.list('open').entry.items.map(item => item.number), [1, 2])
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
  assert.deepEqual(how(), [{}, { again: true }])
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
  assert.deepEqual(how(), [{}, {}, { again: true }])
  commits.disconnectedCallback()
  requests.length = 0
  tells({ reading: 500 })
  const pulse = await opened(t, 'pulse')
  answer = (view, what, options, signal) => new Promise((_resolve, reject) => { signal?.addEventListener('abort', () => { reject(signal.reason) }) })
  t.mock.timers.tick(0)
  await away(t, 40_000)
  assert.deepEqual(how(), [{}, { again: true }])
  // Let go of, then opened again: asked for once.
  pulse.disconnectedCallback()
  await setImmediate()
  t.mock.timers.tick(1000)
  await opened(t, 'pulse')
  t.mock.timers.tick(5000)
  await setImmediate()
  assert.deepEqual(how(), [{}, { again: true }, { again: true }])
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
  assert.deepEqual(how(), [{}, { again: true }, { again: true }])
})

test('a second page asked for again before its first was read once more tells nothing', async t => {
  clocked(t)
  tells({ more: true, after: 'p_1' })
  const element = await opened(t, 'issues')
  answer = () => Promise.resolve(listed([2, 3], { more: true, after: 'p_2' }))
  element.list('open').more()
  await setImmediate()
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
  assert.deepEqual([entry.items.map(item => item.number), entry.after, entry.counts], [[1, 2, 4, 5], 'p_3', { open: 7, closed: 6 }])
})

test('one that fails as it is asked for again keeps what is shown, and is not asked for at once again', async t => {
  clocked(t)
  tells()
  const element = await opened(t, 'commits')
  answer = () => Promise.reject(new Error('Bad gateway'))
  await away(t, 40_000)
  element.render()
  await setImmediate()
  assert.equal(requests.length, 2)
  assert.match(templateText(element.render()), /commit a/u)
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
  const numbers = () => entry.items.map(item => item.number)
  const more = async () => {
    element.list('open').more()
    await setImmediate()
  }
  await more()
  requests.length = 0
  // Issue 4 closed since.
  Object.assign(pages, { null: [[1, 2], 'n_1'], n_1: [[3, 5], 'n_2'], n_2: [[6, 7], 'n_3'] })
  late = 1
  await away(t, 40_000)
  await setImmediate()
  assert.deepEqual(requests.map(([, , options]) => options), [{ after: null, again: true }])
  t.mock.timers.tick(1050)
  await setImmediate()
  await setImmediate()
  assert.deepEqual(requests.map(([, , options]) => options), [{ after: null, again: true }, { after: null, again: true }, { after: 'n_1', again: true }])
  assert.deepEqual([numbers(), entry.after], [[1, 2, 3, 5], 'n_2'], 'none past it: on from where it ends')
  await more()
  // Issue 5 closed since; then the read of the second page fails.
  pages.n_1 = [[3, 6], 'n_2']
  await away(t, 40_000)
  await setImmediate()
  assert.deepEqual([numbers(), entry.after], [[1, 2, 3, 6, 7], 'n_3'])
  delete pages.n_1
  requests.length = 0
  await away(t, 40_000)
  await setImmediate()
  assert.equal(requests.length, 2)
  assert.deepEqual([numbers(), entry.after], [[1, 2, 3, 6, 7], 'n_3'])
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
  const shows = () => [entry.items.map(item => item.number), entry.after]
  element.list('open').more()
  await setImmediate()
  // Issue 4 updated since the first was read, 6 now on the second for it; 3 closed before both.
  pages.p_1 = [[5, 6], 'n_2']
  ago = 8000
  await away(t, 40_000)
  await setImmediate()
  assert.deepEqual(shows(), [[1, 2, 3, 4, 5, 6], 'n_2'], 'on from where the second ends, none held past it')
  ago = 90_000
  await away(t, 40_000)
  await setImmediate()
  assert.deepEqual(shows()[0], [1, 2, 3, 4, 5, 6])
  pages.null = [[4, 1, 2], 'p_1']
  updated = 4
  ago = 2000
  await away(t, 40_000)
  await setImmediate()
  assert.deepEqual(shows()[0], [4, 1, 2, 5, 6])
})

for (const [view, asksOf] of [['commits', 1], ['issues', 1], ['pulls', 1], ['agents', 4], ['pulse', 1]]) {
  test(`${view}: asked for again as it is being read again, where that fails, a second after, then twice as long each time, what is held shown`, async t => {
    clocked(t)
    tellsStale(() => Promise.reject(new Error('Bad gateway')))
    const element = await opened(t, view)
    const before = templateText(element.render())
    t.mock.timers.tick(0)
    await setImmediate()
    assert.deepEqual(how(), Array.from({ length: 2 * asksOf }, (_, at) => at < asksOf ? {} : { again: true }))
    for (const seconds of [1, 2, 4]) {
      requests.length = 0
      t.mock.timers.tick(seconds * 1000 - 1)
      element.render()
      assert.deepEqual(requests, [], `not ${seconds} seconds after`)
      t.mock.timers.tick(50)
      await setImmediate()
      assert.deepEqual(how(), Array.from({ length: asksOf }, () => ({ again: true })))
    }
    assert.equal(templateText(element.render()), before)
  })
}

test('the squashed pull requests GitHub is still looking up are asked for one ask at a time, each three seconds, however many answers say so, till ten after the last that did', async t => {
  clocked(t)
  tells({ pullsPending: true })
  await opened(t, 'commits')
  answer = () => Promise.resolve(history({ pullsPending: true }))
  const asksIn = async times => {
    requests.length = 0
    for (let time = 0; time < times; time++) {
      t.mock.timers.tick(3000)
      await setImmediate()
    }
    return how()
  }
  const alone = { again: true, only: 'pulls' }
  assert.deepEqual(how(), [{}, alone])
  assert.equal((await asksIn(4)).length, 4)
  t.mock.timers.tick(20_000)
  await away(t, 0)
  await setImmediate()
  assert.deepEqual(how().slice(-1), [{ again: true }])
  assert.deepEqual(await asksIn(20), Array.from({ length: 10 }, () => alone))
  await away(t, 0)
  await setImmediate()
  assert.deepEqual(how().slice(-2), [{ again: true }, alone])
  // One found nothing more as another answer says so.
  const landing = Promise.withResolvers()
  answer = () => landing.promise
  await asksIn(1)
  answer = () => Promise.resolve(history({ pullsPending: true }))
  await away(t, 30_000)
  landing.resolve(history())
  await setImmediate()
  assert.deepEqual(await asksIn(2), [alone, alone])
  // One held longer by the server is followed at once.
  const held = Promise.withResolvers()
  answer = () => held.promise
  await asksIn(1)
  answer = unanswered
  t.mock.timers.tick(5000)
  held.resolve(history({ pullsPending: true }))
  await setImmediate()
  t.mock.timers.tick(0)
  assert.deepEqual(how(), [alone, alone])
})

// Commits open, the pull requests squashed into its first two pages still looked up: `asksIn` tells how they
// are asked for each three seconds, `times` over; none is answered while `server.holds`.
async function lookingUp(t) {
  clocked(t)
  const server = { holds: false }
  answer = (view, ref, { only }, signal) => {
    if (only && server.holds) return new Promise((resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason)) })
    return Promise.resolve(history(ref ? { commit: SHA } : { pullsPending: true }))
  }
  const element = await opened(t, 'commits')
  element.history(element.mode()).more()
  await setImmediate()
  const asksIn = async times => {
    requests.length = 0
    for (let time = 0; time < times; time++) {
      t.mock.timers.tick(3000)
      await setImmediate()
    }
    return how()
  }
  return { element, server, asksIn }
}
const alone = { again: true, only: 'pulls' }

test('squashed pull requests asked for are let go of as their reader leaves, each page\'s asked for again, ten times more, as they come back', async t => {
  const { element, server, asksIn } = await lookingUp(t)
  assert.deepEqual(await asksIn(2), [alone, alone, alone, alone])
  server.holds = true
  assert.deepEqual(await asksIn(1), [alone, alone])
  element.disconnectedCallback()
  assert.deepEqual(await asksIn(3), [])
  server.holds = false
  requests.length = 0
  await opened(t, 'commits')
  assert.deepEqual(how(), [alone, alone])
  assert.deepEqual(await asksIn(20), Array.from({ length: 18 }, () => alone))
})

test('squashed pull requests are not asked for between two asks once another history shows in the place of theirs, till that is back', async t => {
  const { element, asksIn } = await lookingUp(t)
  const { repository } = element
  const shows = async path => {
    element.repository = { ...repository, path }
    element.render()
    await setImmediate()
  }
  await shows('src')
  assert.deepEqual(await asksIn(3), [])
  await shows('')
  assert.deepEqual(how(), [alone, alone])
  assert.deepEqual(await asksIn(1), [alone, alone])
})

test('the commits read past the first page of every branch\'s stay as it is asked for again; a directory\'s own at a revision, which stay as they are, are not asked for', async t => {
  clocked(t)
  answer = (view, ref, { page: number }) => Promise.resolve(history(number > 1 ? { commits: [commit(OLDER, ['c'.repeat(40)])], branches: [] } : { commit: SHA }))
  const element = await opened(t, 'commits')
  element.history(element.mode()).more()
  await setImmediate()
  requests.length = 0
  await away(t, 40_000)
  assert.deepEqual(requests.map(([, ref, { page: number, again }]) => [ref, number, again]), [['', 1, true]])
  assert.match(templateText(element.render()), /commit a[^]*commit b/u)
  element.repository = { ...element.repository, path: 'src' }
  element.render()
  await setImmediate()
  requests.length = 0
  await away(t, 40_000)
  assert.deepEqual(requests, [])
})
