import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { setImmediate } from 'node:timers/promises'
import { mock, test } from 'node:test'
import { html } from 'lit'
import { templateText } from './_lit.js'

// The browser loads ui/activity.js beside view.js, which activity-load.js
// imports lazily (lazy-entry.js). Route that import to a stand-in and record
// what it asks for.
const asked = []
const entryUrl = new URL('../ui/view/lazy-entry.js', import.meta.url).href
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier.split('?')[0] !== './activity.js' || context.parentURL !== entryUrl) return nextResolve(specifier, context)
  asked.push(specifier)
  return { shortCircuit: true, url: 'data:text/javascript,export {}' }
} })
let renders = 0
mock.module('../ui/view/render.js', { exports: { render: () => { renders++ } } })
// A view's first read asked for while the bundle loads (prefetchActivity).
const prefetches = []
mock.module('../ui/view/client-managed.js', { exports: { prefetchActivity(...args) { prefetches.push(args) } } })
// The page never idle by itself: what waits for it.
const idle = []
globalThis.requestIdleCallback = run => { idle.push(run) }
// As a page of its own loads it, its bundle not here yet.
let pages = 0
function loaded() {
  asked.length = prefetches.length = renders = 0
  return import(`../ui/view/activity-load.js?page=${++pages}`)
}
const { showActivitySubtab } = await import('../ui/view/repository-activity.js')
const history = () => html`<repository-history></repository-history>`

test('a view opening asks for its bundle and its first read together, in the sub-tab it shows, the bundle once', async () => {
  const { prefetchActivityView, withRepositoryActivity } = await loaded()
  prefetchActivityView(7, 'issues')
  assert.deepEqual(asked, ['./activity.js'], 'before it is drawn')
  showActivitySubtab('pulls', 'closed')
  prefetchActivityView(7, 'pulls')
  prefetchActivityView(7, 'pulse')
  showActivitySubtab('pulse', 'quarter')
  prefetchActivityView(7, 'pulse')
  assert.deepEqual(prefetches, [[7, 'issues', { state: 'open', weeks: 4 }], [7, 'pulls', { state: 'closed', weeks: 4 }], [7, 'pulse', { state: 'open', weeks: 4 }],
    [7, 'pulse', { state: 'open', weeks: 13 }]])
  // A repository's commits, not a directory's, listed from the commit it opens at.
  prefetchActivityView(7, 'commits', '')
  prefetchActivityView(7, 'commits', 'src')
  prefetchActivityView(7, 'issues', 'src')
  assert.deepEqual(prefetches.splice(4).map(([, tab]) => tab), ['commits', 'issues'])
  assert.match(templateText(withRepositoryActivity(history)), /Loading…/u)
  await setImmediate()
  assert.equal(renders, 1)
  assert.match(templateText(withRepositoryActivity(history)), /<repository-history>/u)
  assert.deepEqual(asked, ['./activity.js'])
})

test('the Activity views wait for their bundle, loaded once, and draw once it lands', async () => {
  const { loadActivityWhenIdle, prefetchActivityView, withRepositoryActivity } = await loaded()
  loadActivityWhenIdle()
  assert.deepEqual(asked, [], 'nothing before the page is idle')
  assert.match(templateText(withRepositoryActivity(history)), /Loading…/u)
  assert.match(templateText(withRepositoryActivity(history)), /Loading…/u, 'one load at a time')
  idle.shift()()
  await setImmediate()
  assert.equal(renders, 1, 'the bundle landing renders again')
  assert.match(templateText(withRepositoryActivity(history)), /<repository-history>/u)
  assert.deepEqual(asked, ['./activity.js'])
  prefetchActivityView(7, 'agents')
  assert.equal(prefetches.length, 0, 'the bundle here, its views read as they open')
  loadActivityWhenIdle()
  assert.equal(idle.length, 0)
})
