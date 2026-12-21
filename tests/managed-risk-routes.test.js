import assert from 'node:assert/strict'
import { test } from 'node:test'
import { managedRouteForIds, managedRoutePath, parseManagedRoute, resolveManagedRoute } from '../common/managed/routes.js'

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

test('a team\'s Risk keeps its results resolved to its team\'s id and back', () => {
  const teams = [{ id: 't1', slug: 'acme' }]
  const route = { view: 'workspace-risk', teamSlug: 'acme', riskTab: 'packages', riskKind: 'runtime' }
  assert.deepEqual(resolveManagedRoute(route, teams), { view: 'workspace-risk', teamId: 't1', riskTab: 'packages', riskKind: 'runtime' })
  assert.deepEqual(managedRouteForIds({ view: 'workspace-risk', teamId: 't1', riskTab: 'packages', riskKind: 'runtime' }, teams), route)
  assert.deepEqual(resolveManagedRoute({ view: 'workspace-dependencies', teamSlug: 'acme', riskTab: 'packages' }, teams), { view: 'workspace-dependencies', teamId: 't1' })
})
