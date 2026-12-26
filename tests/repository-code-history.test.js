import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { mock, test } from 'node:test'
import './_polyfills.js'
import { browserAt } from './_managed-browser.js'
import { beginViewNavigation } from '../ui/view/view-navigation.js'

// A repository's views opened by the browser's own history.
const state = { currentView: 'findings', bundles: [], reports: [], riskView: {}, managedSession: { id: 's', role: 'manage' } }
const { browser, entries } = browserAt('/')
globalThis.window = browser
mock.module('../client/index.js', { exports: {
  state, isManagedUiMode: () => true, ensureBundleFindingsIndexed() {}, hasBundleFileHashes() {},
  readBundle() {}, readBundleIndex() {}, recordBundleFileHashes() {}, saveBundleIndex() {},
} })
mock.module('../ui/view/render.js', { exports: { render() {} } })
mock.module('../ui/view/graph/state.js', { exports: { cleanupGraph2() {}, graph2: {} } })
// The commit each repository's root is read at, once told.
const reads = []
mock.module('../ui/view/client-managed.js', { exports: {
  fetchRepositoryContents(repoId, ref, path, { signal }) {
    const { promise, resolve } = Promise.withResolvers()
    reads.push({ repoId, signal, tell: commit => resolve({ commit, entries: [] }) })
    return promise
  },
  fetchBrowsableRepositories: () => Promise.resolve([]), fetchRepositoryRefs: () => Promise.resolve({}),
  fetchRepositoryCode() {}, fetchBundleContents() {}, fetchBundleMetadata() {},
} })
mock.module('../ui/view/activity-load.js', { exports: { loadActivityWhenIdle() {}, prefetchActivityView() {} } })
const { managedHistory } = await import('../ui/view/managed-history.js')
const { navigateToRepositoryCode, openRepositoryCodeRoute } = await import('../ui/view/repository-code.js')
const { activitySubtab, pickActivitySubtab } = await import('../ui/view/repository-activity.js')
globalThis.document = { body: { classList: { remove() {} } }, querySelector: () => null }

test('a sub-tab picked before the commit is read is in the address once it is, that read going on; Back and Forward go by it after', async () => {
  const commit = 'c'.repeat(40), other = 'd'.repeat(40)
  await managedHistory.start((route, isCurrent) => {
    beginViewNavigation()
    return route.view === 'repository-code' ? openRepositoryCodeRoute(route, isCurrent, () => {}) : true
  })
  const address = () => `${browser.location.pathname}${browser.location.search}`
  navigateToRepositoryCode({ repoId: 7, commit: other, bundleTab: 'issues' })
  await setImmediate()
  assert.equal(address(), `/repo/7/${other}/issues`)

  navigateToRepositoryCode({ repoId: 8, bundleTab: 'pulse' })
  assert.equal(address(), '/repo/8')
  pickActivitySubtab(state.repositoryCodeOpening, 'pulse', 'quarter')
  pickActivitySubtab(state.repositoryCodeOpening, 'pulse', 'year')
  assert.deepEqual([address(), activitySubtab('pulse'), reads.length, reads[0].signal.aborted], ['/repo/8', 'year', 1, false])
  reads[0].tell(commit)
  await setImmediate()
  assert.equal(address(), `/repo/8/${commit}/pulse/year`)
  assert.equal(entries.length, 3, 'an entry for the view, none for a pick with no address yet')

  // One picked now has an entry of its own.
  pickActivitySubtab(state.repositoryCodeOpening, 'pulse', 'week')
  assert.equal(address(), `/repo/8/${commit}/pulse/week`)
  await browser.move(-1)
  assert.deepEqual([address(), activitySubtab('pulse'), state.repositoryCodeOpening.repoId], [`/repo/8/${commit}/pulse/year`, 'year', 8])
  await browser.move(-1)
  assert.deepEqual([address(), state.repositoryCodeOpening.repoId, state.repositoryCodeOpening.tab], [`/repo/7/${other}/issues`, 7, 'issues'])
  await browser.move(1)
  assert.deepEqual([address(), activitySubtab('pulse')], [`/repo/8/${commit}/pulse/year`, 'year'])
  assert.equal(reads.length, 1, 'its commit in its address')
})
