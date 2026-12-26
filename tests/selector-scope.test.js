// Toolbar statistics and repository choices follow the source/confidence/
// outcome scope, independently of the filters that refine those choices.
import assert from 'node:assert/strict'
import { beforeEach, describe, it } from 'node:test'
import './_polyfills.js'

const { state } = await import('../client/state.ts')
const { applyFilters, applyScopeFilters, isAppStackedGroup, isCrossContextGroup, resetFilters } = await import('../ui/view/filters.js')
const { configureDepsDir, configureRevalidation } = await import('../ui/view/format.js')
const { getMergedGroups } = await import('../ui/view/group.js')
const finding = (id, extra = {}) => ({ id, file: `src/${id}.js`, severity: 'high', confidence: 9, ...extra })
const ids = (groups) => groups.map((g) => g.map((f) => f.id))

beforeEach(() => {
  state.reports = []
  state.currentWorkspace = null
  state.workspaceMerges = []
  state.showRevalidation = true
  state.revalidationDetailed = false
  state.upstreamOnly = false
  state.triage = new Map()
  configureDepsDir([])
  configureRevalidation(true)
  resetFilters()
})

describe('selector scope', () => {
  it('applies both confidence bounds and retains whole matching rows', () => {
    const mixed = [finding('low-tab', { confidence: 2 }), finding('match', { confidence: 8 })]
    const groups = [[finding('low', { confidence: 3 })], mixed, [finding('high', { confidence: 10 })]]
    state.filterConfMin = 6
    state.filterConfMax = 9
    assert.deepEqual(applyScopeFilters(groups), [mixed])
    assert.equal(applyScopeFilters(groups)[0], mixed, 'no trimming or copying of surviving rows')
  })

  it('lets Confirmed replace confidence and respects its partial selector', () => {
    const groups = [
      [finding('confirmed', { confidence: 2, revalidate: 'confirmed' })],
      [finding('pass', { confidence: 2, revalidate: 'revalidation' })],
      [finding('partial', { confidence: 9, revalidate: 'partial' })],
      [finding('unconfirmed')],
      [finding('refuted', { revalidate: 'refuted' })],
    ]
    state.filterConfMin = 8
    state.filterRevalidate = 'confirmed'
    assert.deepEqual(ids(applyScopeFilters(groups)), [['confirmed'], ['pass'], ['partial']])
    state.filterPartial = 'exclude'
    assert.deepEqual(ids(applyScopeFilters(groups)), [['confirmed']])
    state.filterPartial = 'only'
    assert.deepEqual(ids(applyScopeFilters(groups)), [['partial']])
  })

  it('combines sources/dependencies with confidence on the same finding', () => {
    const dep = finding('dep', { file: 'dependencies/pkg/index.js' })
    const ownLow = finding('own-low', { confidence: 2 })
    const own = finding('own')
    const groups = [[dep, ownLow], [own]]
    state.filterSources = new Set(['own'])
    state.filterConfMin = 6
    assert.deepEqual(applyScopeFilters(groups), [[own]])
    state.filterSources = new Set(['modules'])
    assert.deepEqual(applyScopeFilters(groups), [[dep, ownLow]])
    state.filterSources.add('own')
    assert.deepEqual(applyScopeFilters(groups), groups)
  })

  it('does not let severity, analyzer, model, repository, color, search or annotations shrink the base', () => {
    const groups = [[finding('visible')]]
    state.filterSeverities = new Set(['critical'])
    state.filterAnalyzer = 'missing'
    state.filterModel = 'missing'
    state.filterRepo = 'missing'
    state.filterColors = new Set(['red'])
    state.filterInclude = 'missing'
    state.filterComment = 'with'
    state.filterFix = 'with'
    state.filterFlagged = 'with'
    assert.deepEqual(applyFilters(groups), [])
    assert.deepEqual(applyScopeFilters(groups), groups)
  })

  it('uses the rows supplied by the App, underlying, source and upstream lenses', () => {
    const app = finding('app', { isApp: true, revalidate: 'revalidation' })
    const dep = finding('dep', { isUpstream: true, file: 'dependencies/pkg/index.js', revalidate: 'confirmed' })
    const refuted = finding('refuted', { isUpstream: true, file: 'dependencies/pkg/other.js', revalidate: 'refuted' })
    state.reports = [{ fileName: 'report.json', groups: [[app, dep], [refuted]] }]
    assert.deepEqual(ids(applyScopeFilters(getMergedGroups())), [['app']])
    state.revalidationDetailed = true
    assert.deepEqual(ids(applyScopeFilters(getMergedGroups())), [['app', 'dep'], ['refuted']])
    state.revalidationDetailed = false
    state.showRevalidation = false
    configureRevalidation(false)
    assert.deepEqual(ids(applyScopeFilters(getMergedGroups())), [['dep'], ['refuted']])
    state.showRevalidation = true
    state.upstreamOnly = true
    configureRevalidation(true, true)
    assert.deepEqual(ids(applyScopeFilters(getMergedGroups())), [['dep'], ['refuted']])
  })

  it('keeps the App-stack and cross-context filters distinct', () => {
    const appA = finding('app-a', { isApp: true, repo: { github: 'acme/app' } })
    const appB = finding('app-b', { isApp: true, repo: { github: 'acme/app' } })
    const sourceA = finding('source-a', { isApp: false, file: 'node_modules/alpha/index.js', repo: { github: 'acme/alpha' } })
    const sourceB = finding('source-b', { isApp: false, file: 'node_modules/beta/index.js', repo: { github: 'acme/beta' } })
    const mixed = [appA, sourceA, sourceB]
    assert.equal(isAppStackedGroup([appA, appB]), true)
    assert.equal(isAppStackedGroup(mixed), false, 'App mode counts only App findings when one is present')
    assert.equal(isCrossContextGroup([sourceA, sourceB]), false, 'cross-context filter is unavailable in App mode')
    assert.equal(isCrossContextGroup([sourceA, { ...sourceA, id: 'source-a-copy' }]), false, 'one repository/package is not cross-context')

    state.showRevalidation = false
    configureRevalidation(false)
    assert.equal(isAppStackedGroup([appA, appB]), false, 'App-stack filter is unavailable outside App mode')
    assert.equal(isCrossContextGroup([sourceA, sourceB]), true, 'source mode counts distinct repositories')
    const installed = (...files) => files.map((file, i) => finding(`installed-${i}`, { isApp: false, file }))
    assert.equal(isCrossContextGroup(installed('node_modules/.pnpm/a@1.0.0/node_modules/a/i.js', 'node_modules/.pnpm/b@1.0.0/node_modules/b/i.js')), true, 'pnpm installs are told apart')
    assert.equal(isCrossContextGroup(installed('node_modules/a/i.js', 'node_modules/a/node_modules/b/i.js')), true, 'a nested install is a package of its own')
    assert.equal(isCrossContextGroup(installed('node_modules/b/i.js', 'node_modules/a/node_modules/b/i.js')), false, 'two installs of one package are one')

    state.showRevalidation = true
    state.revalidationDetailed = true
    configureRevalidation(true)
    assert.equal(isAppStackedGroup([appA, appB]), true, 'underlying findings keep the App-stack filter available')
    assert.equal(isAppStackedGroup(mixed), false, 'App-stack counts only App findings when one is present')
    assert.equal(isCrossContextGroup(mixed), false, 'underlying findings do not leave App mode')
  })

  it('counts the package a pnpm path installs, not the store it is in', () => {
    state.showRevalidation = false
    configureRevalidation(false)
    const at = (...files) => isCrossContextGroup(files.map((file, i) => finding(`f${i}`, { file })))
    assert.equal(at('node_modules/.pnpm/lodash@4.17.21/node_modules/lodash/a.js', 'node_modules/.pnpm/ms@2.1.3/node_modules/ms/a.js'), true)
    assert.equal(at('node_modules/.pnpm/lodash@4.17.21/node_modules/lodash/a.js', 'node_modules/lodash/a.js'), false)
    assert.equal(at('node_modules/.pnpm/@babel+core@7.0.0/node_modules/@babel/core/a.js', 'node_modules/@babel/core/a.js'), false)
  })
})
