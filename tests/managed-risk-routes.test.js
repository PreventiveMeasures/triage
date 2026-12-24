import assert from 'node:assert/strict'
import { test } from 'node:test'
import { managedRouteForIds, managedRoutePath, parseManagedRoute, resolveManagedRoute } from '../common/managed/routes.js'
import { withRiskView } from '../common/managed/risk-routes.js'

const parse = path => parseManagedRoute(new URL(path, 'https://triage.test'))
const commit = 'a'.repeat(40)

test('a Risk page\'s results tab and kind round-trip past its address, on Manage\'s, a team\'s and a repository\'s', () => {
  const routes = {
    '/manage/risk/team/acme/advisories/runtime': { view: 'manage-repo-risk', riskScope: 'team', riskTarget: 'acme', riskTab: 'advisories', riskKind: 'runtime' },
    '/manage/risk/all/packages': { view: 'manage-repo-risk', riskScope: 'all', riskTab: 'packages' },
    '/manage/risk/repository/106/actions/steps': { view: 'manage-repo-risk', riskScope: 'repo', riskTarget: 106, riskTab: 'actions', riskKind: 'steps' },
    '/team/acme/risk/advisories/dev': { view: 'workspace-risk', teamSlug: 'acme', riskTab: 'advisories', riskKind: 'dev' },
    '/team/acme/risk/packages/stasis': { view: 'workspace-risk', teamSlug: 'acme', riskTab: 'packages', riskKind: 'stasis' },
    [`/repo/7/${commit}/risk/packages/build?path=web`]: { view: 'repository-code', repoId: 7, commit, path: 'web', bundleTab: 'risk', riskTab: 'packages', riskKind: 'build' },
  }
  for (const [path, route] of Object.entries(routes)) {
    assert.deepEqual(parse(path), route, path)
    assert.equal(managedRoutePath(route), path)
  }
})

test('a tab\'s first kind and Advisories\' tab are left out of the address, and a kind the tab hasn\'t, which none names', () => {
  const team = view => managedRoutePath({ view: 'workspace-risk', teamSlug: 'acme', ...view })
  assert.equal(team({ riskTab: 'advisories', riskKind: 'prod' }), '/team/acme/risk')
  assert.equal(team({ riskTab: 'packages', riskKind: 'all' }), '/team/acme/risk/packages')
  assert.equal(team({ riskTab: 'actions', riskKind: 'all' }), '/team/acme/risk/actions')
  assert.equal(team({ riskTab: 'packages', riskKind: 'actions' }), '/team/acme/risk/packages')
  assert.equal(managedRoutePath({ view: 'manage-repo-risk', riskScope: 'team', riskTab: 'packages' }), '/manage/risk/team', 'none till a team is chosen')
  assert.deepEqual(parse('/team/acme/risk/advisories/prod'), { view: 'workspace-risk', teamSlug: 'acme', riskTab: 'advisories', riskKind: 'prod' })
  for (const path of ['/team/acme/risk/files', '/team/acme/risk/packages/actions', '/team/acme/risk/advisories/runtime/x', '/team/acme/risk/Advisories',
    '/manage/risk/repository/advisories', '/manage/risk/team/acme/advisories/nope', '/manage/risk/all/actions/dev', `/repo/7/${commit}/risk/bogus`, `/repo/7/${commit}/risk/actions/prod`,
    // Names Object's prototype has, none a tab.
    '/team/acme/risk/constructor', '/manage/risk/all/constructor', '/manage/risk/team/acme/constructor', `/repo/7/${commit}/risk/__proto__`, `/repo/7/${commit}/risk/hasOwnProperty`]) {
    assert.equal(parse(path), null, path)
  }
})

test('Packages\' filter follows its kind, and the switches and search where not as Risk opens ride the query, on each Risk page', () => {
  const routes = {
    '/manage/risk/all/packages/runtime/all': { view: 'manage-repo-risk', riskScope: 'all', riskTab: 'packages', riskKind: 'runtime', riskFilter: 'all' },
    '/manage/risk/team/acme/packages/all/failed?dos=0': { view: 'manage-repo-risk', riskScope: 'team', riskTarget: 'acme', riskTab: 'packages', riskKind: 'all', riskFilter: 'failed', riskDos: false },
    '/team/acme/risk?dismissed=1&search=left+pad': { view: 'workspace-risk', teamSlug: 'acme', riskDismissed: true, riskSearch: 'left pad' },
    '/team/acme/risk/packages/stasis/elsewhere?dos=0&dismissed=1': { view: 'workspace-risk', teamSlug: 'acme', riskTab: 'packages', riskKind: 'stasis', riskFilter: 'elsewhere',
      riskDos: false, riskDismissed: true },
    [`/repo/7/${commit}/risk/advisories/dev?path=web&search=qs%26co`]: { view: 'repository-code', repoId: 7, commit, path: 'web', bundleTab: 'risk', riskTab: 'advisories', riskKind: 'dev', riskSearch: 'qs&co' },
    [`/repo/7/${commit}/risk?dos=0`]: { view: 'repository-code', repoId: 7, commit, path: '', bundleTab: 'risk', riskDos: false },
  }
  for (const [path, route] of Object.entries(routes)) {
    assert.deepEqual(parse(path), route, path)
    assert.equal(managedRoutePath(route), path)
  }
  const team = view => managedRoutePath({ view: 'workspace-risk', teamSlug: 'acme', ...view })
  assert.equal(team({ riskTab: 'packages', riskFilter: 'flagged', riskDos: true, riskDismissed: false, riskSearch: '' }), '/team/acme/risk/packages', 'as Risk opens: none')
  assert.equal(team({ riskTab: 'advisories', riskFilter: 'all' }), '/team/acme/risk', 'a filter Packages\' alone')
  assert.equal(managedRoutePath({ view: 'manage-repo-risk', riskScope: 'team', riskDos: false }), '/manage/risk/team', 'none till a team is chosen')
  assert.deepEqual(parse('/team/acme/risk/packages?dos=1&dismissed=0&search='), { view: 'workspace-risk', teamSlug: 'acme', riskTab: 'packages' })
  assert.deepEqual(parse('/team/acme/reports?dos=0&search=x'), { view: 'workspace-reports', teamSlug: 'acme' }, 'Risk\'s alone')
  assert.deepEqual(withRiskView({ view: 'workspace-risk', teamSlug: 'acme', riskTab: 'packages', riskKind: 'dev', riskFilter: 'all', riskDos: false, riskSearch: 'x' },
    { riskTab: 'advisories', riskDismissed: true, riskSearch: '' }), { view: 'workspace-risk', teamSlug: 'acme', riskTab: 'advisories', riskDismissed: true }, 'the view shown in place of its own')
  for (const path of ['/team/acme/risk/advisories/all/all', '/team/acme/risk/packages/all/bogus', '/manage/risk/all/actions/all/all', `/repo/7/${commit}/risk/packages/all/nope`,
    `/repo/7/${commit}/compare/${'b'.repeat(40)}/diff/x`]) {
    assert.equal(parse(path), null, path)
  }
})

test('a team\'s Risk keeps its results resolved to its team\'s id and back', () => {
  const teams = [{ id: 't1', slug: 'acme' }]
  const route = { view: 'workspace-risk', teamSlug: 'acme', riskTab: 'packages', riskKind: 'runtime' }
  assert.deepEqual(resolveManagedRoute(route, teams), { view: 'workspace-risk', teamId: 't1', riskTab: 'packages', riskKind: 'runtime' })
  assert.deepEqual(managedRouteForIds({ view: 'workspace-risk', teamId: 't1', riskTab: 'packages', riskKind: 'runtime' }, teams), route)
  const switched = { riskTab: 'packages', riskFilter: 'all', riskDos: false, riskSearch: 'qs' }
  assert.deepEqual(resolveManagedRoute({ ...route, ...switched }, teams), { view: 'workspace-risk', teamId: 't1', riskKind: 'runtime', ...switched })
  assert.deepEqual(resolveManagedRoute({ view: 'workspace-dependencies', teamSlug: 'acme', riskTab: 'packages' }, teams), { view: 'workspace-dependencies', teamId: 't1' })
})
