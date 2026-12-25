import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ReactiveElement } from 'lit'
import './_polyfills.js'
import '../ui/scan/page.js'
import { SCAN_REPOSITORY_FIXTURES, cloneScanFixtures } from './_scan-fixtures.js'
import { storedScanSource } from '../ui/scan/bundle-source.js'

const Scans = customElements.get('deepview-scan-page')
test('the host can block scan actions while disconnected even with selected files', () => {
  const page = createPage()
  page.canRun = false
  page._runScan()
  assert.deepEqual(page._scans, [])
})
test('shared scan page has no built-in managed data', () => {
  const page = new Scans()
  assert.deepEqual(page._bundles, [])
  assert.deepEqual(page._repositories, [])
  assert.equal(page._reportInput, null)
  assert.deepEqual(page._scans, [])
})
function createPage() {
  const page = new Scans()
  page.source = { bundles: cloneScanFixtures(), repositories: SCAN_REPOSITORY_FIXTURES }
  page.willUpdate(new Map([['source', null]]))
  return page
}

test('bundle navigation waits for the catalogue and selects the bundle and its repository together', () => {
  for (const bundleId of ['bundle-worker', 'bundle-unattached']) {
    const page = new Scans()
    page.selection = { bundleId }
    page.willUpdate(new Map([['selection', null]]))
    assert.equal(page._bundle, undefined)
    page.source = { bundles: cloneScanFixtures(), repositories: SCAN_REPOSITORY_FIXTURES }
    page.willUpdate(new Map([['source', null]]))
    const requested = page.source.bundles.find(bundle => bundle.id === bundleId)
    assert.equal(page._bundle, requested)
    assert.equal(page._selectedRepoId, requested.repoId)
    page._selectRepoById('repo-checkout')
    page.willUpdate(new Map([['source', page.source]]))
    assert.equal(page._selectedRepoId, 'repo-checkout', 'later source refresh does not reapply initial navigation')
  }
})

test('bundle navigation can preselect Dependency alerts, before and after the catalogue loads', () => {
  const page = new Scans()
  page.selection = { bundleId: 'bundle-worker', mode: 'dependencies' }
  page.willUpdate(new Map([['selection', null]]))
  assert.equal(page._mode, 'dependencies')
  page.source = { bundles: cloneScanFixtures(), repositories: SCAN_REPOSITORY_FIXTURES }
  page.willUpdate(new Map([['source', null]]))
  assert.equal(page._bundle.id, 'bundle-worker')
  assert.equal(page._mode, 'dependencies')
  page.selection = { bundleId: 'bundle-worker' }
  page.willUpdate(new Map([['selection', null]]))
  assert.equal(page._mode, 'code', 'plain bundle navigation keeps opening Code')
})

test('a shared bundle keeps the clicked workspace through metadata loading and scan restart', async () => {
  const page = new Scans()
  page.source = storedScanSource([{ integrity: 'shared', name: 'shared.map' }], [
    { id: 'first', name: 'First', bundles: ['shared'] }, { id: 'second', name: 'Second', bundles: ['shared'] },
  ])
  page.selection = { bundleId: 'shared', repoId: 'second' }
  page.willUpdate(new Map([['source', null], ['selection', null]]))
  assert.equal(page._selectedRepoId, 'second')
  assert.equal(page._bundle.repo, 'Second')
  page.loadBundle = bundle => Promise.resolve({ ...bundle, files: [{ path: 'main.js', bytes: 10, module: '__own__' }], reasons: [{ id: 'all', label: 'All' }] })
  await page._loadSelectedBundle()
  assert.deepEqual(page._bundles.map(bundle => bundle.repoId), ['first', 'second'], 'loading shared metadata preserves both memberships')
  page._runScan()
  const scan = page._scans[0]
  assert.equal(scan.repoId, 'second')
  page._selectRepoById('first')
  page._restartScan(scan)
  assert.equal(page._selectedRepoId, 'second')
  assert.equal(page._bundle.id, 'shared')
  for (const timer of page._timers) clearTimeout(timer)
})

test('missing requested bundles or workspace memberships never scan a different input', () => {
  for (const selection of [{ bundleId: 'missing' }, { bundleId: 'bundle-worker', repoId: 'wrong-workspace' }]) {
    const page = createPage()
    page.selection = selection
    page.willUpdate(new Map([['selection', null]]))
    assert.equal(page._bundle, undefined)
    assert.match(page._notice, /no longer available/u)
    page._runScan()
    assert.deepEqual(page._scans, [])
  }
})

test('changing repository selects its first bundle and resets bundle-specific scope', () => {
  const page = createPage()
  for (const repo of [...page._repositories, ...page._repositories.toReversed()]) {
    if (repo.id === page._selectedRepoId) continue
    page._excluded.add('old-file')
    page._excludedModules.add('old-module')
    page._reason = 'old-reason'
    page._selectRepoById(repo.id)
    assert.equal(page._bundle, page._repoBundles[0])
    assert.equal(page._selectedBundleId, page._bundle.id)
    assert.equal(page._reason, page._bundle.reasons[0].id)
    assert.equal(page._excluded.size, 0)
    assert.equal(page._excludedModules.size, 0)
    assert.deepEqual(new Set(page._files), new Set(page._bundle.files))
  }
})

test('reselecting a repository keeps its chosen bundle; unrelated bundle IDs are rejected', () => {
  const page = createPage()
  const second = { ...page._bundle, id: 'second-bundle' }
  page._bundles = [...page._bundles, second]
  page._selectBundleById(second.id)
  page._selectRepoById(second.repoId)
  assert.equal(page._bundle, second)
  page._selectBundleById(page._bundles.find(bundle => bundle.repoId !== second.repoId).id)
  page._selectRepoById('missing-repo')
  assert.equal(page._bundle, second)
})

test('missing bundles never silently fall back to a different scan input', () => {
  const page = createPage()
  page._selectedBundleId = 'missing-bundle'
  assert.equal(page._bundle, undefined)
  assert.deepEqual(page._files, [])
  const count = page._scans.length
  page._runScan()
  assert.equal(page._scans.length, count)
  page._repositories.push({ id: 'empty', label: 'No bundles' })
  page._selectRepoById('empty')
  assert.equal(page._selectedBundleId, null)
  assert.equal(page._bundle, undefined)
  page._runScan()
  assert.equal(page._scans.length, count)
})

test('restarting a scan restores its repository and bundle together', () => {
  const page = createPage()
  const bundle = page._bundles.find(item => item.repoId !== page._selectedRepoId)
  page._restartScan({ bundleId: bundle.id, mode: 'code', reason: bundle.reasons[1].label })
  assert.equal(page._selectedRepoId, bundle.repoId)
  assert.equal(page._selectedBundleId, bundle.id)
  assert.equal(page._bundle, bundle)
  assert.equal(page._reason, bundle.reasons[1].id)
  page._restartScan({ bundleId: 'deleted-bundle', mode: 'code' })
  assert.equal(page._bundle, bundle)
})

test('late bundle reads cannot replace a more recent selection', async () => {
  const page = new Scans()
  page._bundles = ['first', 'second'].map(id => ({ id, repoId: 'unattached', files: null, reasons: [] }))
  const pending = new Map()
  page.loadBundle = (bundle, signal) => new Promise(resolve => { pending.set(bundle.id, { resolve, signal }) })
  page._selectedRepoId = 'unattached'
  page._selectedBundleId = 'first'
  const first = page._loadSelectedBundle()
  page._selectedBundleId = 'second'
  const second = page._loadSelectedBundle()
  assert.equal(pending.get('first').signal.aborted, true)
  pending.get('second').resolve({ ...page._bundles[1], files: [{ path: 'second.js', bytes: 12, module: '__own__' }], reasons: [{ id: 'all' }] })
  await second
  pending.get('first').resolve({ ...page._bundles[0], files: [{ path: 'first.js' }], reasons: [] })
  await first
  assert.equal(page._bundle.id, 'second')
  assert.deepEqual(page._files.map(file => file.path), ['second.js'])
  page._bundle.reasons.push({ id: 'reason:one', filePaths: [] })
  page._reason = 'reason:one'
  assert.deepEqual(page._files, [])
})

// The page through Lit's own update cycle, its first update included, drawing
// nothing: `update()` runs those asked for.
class UndrawnScans extends Scans {
  createRenderRoot() { return {} }
  update(changed) { ReactiveElement.prototype.update.call(this, changed) }
}
customElements.define('undrawn-scan-page', UndrawnScans)
const update = page => { while (page.isUpdatePending) page.performUpdate() }

const unloaded = () => cloneScanFixtures().map(bundle => ({ ...bundle, files: null, reasons: [] }))
const listed = (bundles = unloaded()) => ({ bundles, repositories: SCAN_REPOSITORY_FIXTURES })
// The element upgrades once its lazy bundle loads: after the source or before.
const ORDERS = ['source before the first update', 'source after the first update']
function openPage(order, source, properties = {}) {
  const page = new UndrawnScans()
  page.requests = []
  page.loadBundle = (bundle, signal) => new Promise((resolve, reject) => { page.requests.push({ id: bundle.id, signal, resolve, reject }) })
  Object.assign(page, properties)
  if (order === ORDERS[1]) update(page)
  page.source = source
  update(page)
  return page
}
const selected = page => [page._selectedRepoId, page._selectedBundleId]
const requested = page => page.requests.map(request => request.id)

test('the default is the first bundle listed, whether the source arrives before or after the first update', () => {
  const [checkout, worker, unattached] = unloaded()
  for (const order of ORDERS) {
    for (const scopeLabel of ['Repository', 'Workspace']) {
      for (const bundles of [[checkout, worker, unattached], [worker, unattached, checkout], [unattached, checkout]]) {
        const page = openPage(order, listed(bundles), { scopeLabel })
        assert.deepEqual(selected(page), [bundles[0].repoId, bundles[0].id], `${order}, ${scopeLabel}`)
        assert.deepEqual(requested(page), [bundles[0].id], 'only the default is requested')
      }
    }
    assert.deepEqual(selected(openPage(order, listed([]))), ['repo-checkout', null], order)
    const missing = openPage(order, listed(), { selection: { bundleId: 'missing' } })
    assert.deepEqual(selected(missing), ['repo-checkout', null], order)
    assert.match(missing._notice, /no longer available/u)
  }
  const late = openPage(ORDERS[0], { bundles: [], repositories: [] })
  late.source = listed()
  update(late)
  assert.deepEqual(selected(late), ['repo-checkout', 'bundle-checkout'], 'an empty source chose nothing')
})

test('Reports modes request no bundle and show no bundle error, in either order', async () => {
  for (const order of ORDERS) {
    const page = openPage(order, listed(), { selection: { mode: 'report', reportMode: 'link' } })
    assert.equal(page._mode, 'report', order)
    assert.deepEqual(selected(page), ['repo-checkout', 'bundle-checkout'], 'the default waits behind Reports')
    page.source = listed()
    update(page)
    assert.deepEqual(requested(page), [], order)
    assert.equal(page._loadingBundle, false)

    page._changeMode('code')
    update(page)
    assert.deepEqual(requested(page), ['bundle-checkout'], 'a mode that uses the bundle requests it')
    page._changeMode('dependencies')
    update(page)
    assert.equal(page.requests.length, 1, 'modes sharing the bundle share its request')
    page.requests[0].reject(new Error('unavailable'))
    await new Promise(setImmediate)
    assert.equal(page._bundleError, 'unavailable')
    page._changeMode('report')
    update(page)
    assert.equal(page._bundleError, null)

    page._changeMode('code')
    update(page)
    assert.equal(page.requests.length, 2, 'and requests it again after a failure')
    page._changeMode('report')
    update(page)
    assert.equal(page.requests[1].signal.aborted, true)
    page.requests[1].reject(new Error('late'))
    await new Promise(setImmediate)
    assert.equal(page._bundleError, null, 'a request left behind reports nothing')
    assert.equal(page._loadingBundle, false)
  }
})

test('what the URL asks for and what the person picks win in either order, and survive source reloads', () => {
  const reload = page => {
    page.source = listed()
    update(page)
    page.source = null
    update(page)
    page.source = listed()
    update(page)
  }
  for (const order of ORDERS) {
    const asked = openPage(order, listed(), { selection: { bundleId: 'bundle-worker', mode: 'dependencies' } })
    for (let i = 0; i < 2; i++) {
      assert.deepEqual([...selected(asked), asked._mode], ['repo-worker', 'bundle-worker', 'dependencies'], order)
      reload(asked)
    }
    asked._selectRepoById('unattached')
    asked._changeMode('agentic')
    reload(asked)
    assert.deepEqual([...selected(asked), asked._mode], ['unattached', 'bundle-unattached', 'agentic'], order)
  }
  // Picked while the source still loads.
  const page = new UndrawnScans()
  page.selection = { bundleId: 'bundle-worker' }
  update(page)
  page._changeMode('report')
  update(page)
  reload(page)
  assert.equal(page._mode, 'report')
  assert.deepEqual(selected(page), ['repo-worker', 'bundle-worker'])
})
