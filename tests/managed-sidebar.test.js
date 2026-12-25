import assert from 'node:assert/strict'
import { test } from 'node:test'
import { filterManagedTeams, keptTeamTab, managedListedReports, managedReportBundle, managedTeamCollapses, managedTeamCounts, managedTeamFindings, managedTeamRepositories, managedTeamTabShown, sortManagedTeams } from '../ui/view/managed-sidebar.js'

const shared = Object.freeze({ id: 'shared', filename: 'Web-App.map' })
const teams = Object.freeze([
  Object.freeze({ id: 'a', name: 'Alpha', reports: Object.freeze([
    Object.freeze({ id: 'report-a', filename: 'Web-Security.json' }),
    Object.freeze({ id: 'report-b', filename: 'other.json' }),
  ]), bundles: Object.freeze([shared]) }),
  Object.freeze({ id: 'b', name: 'Beta', reports: Object.freeze([
    Object.freeze({ id: 'report-c', filename: 'worker.json' }),
  ]), bundles: Object.freeze([shared]) }),
  Object.freeze({ id: 'empty', name: 'Empty' }),
])

test('managed sidebar filters loaded filenames case-insensitively and keeps their parent teams', () => {
  const result = filterManagedTeams(teams, '  WEB  ')
  assert.deepEqual(result.map(({ team, reports, bundles }) => [team.id, reports.map(r => r.id), bundles.map(b => b.id)]), [
    ['a', ['report-a'], ['shared']], ['b', [], ['shared']],
  ])
  assert.equal(result[0].team, teams[0], 'team clicks retain the full original catalogue')
  assert.equal(result[1].team, teams[1], 'a shared bundle retains the clicked team')
  assert.equal(result[0].reports[0], teams[0].reports[0])
  assert.equal(result[0].bundles[0], shared)
})

test('managed teams list by their reports, links documents aside, then their repositories, else in the catalog order', () => {
  const repo = (repoId, path = null) => ({ repoId, fullName: `o/${repoId}`, path })
  const catalog = Object.freeze([
    Object.freeze({ id: 'none', name: 'None' }),
    Object.freeze({ id: 'one', name: 'One', reports: [{ id: 'r' }], repos: [repo(1)] }),
    Object.freeze({ id: 'paths', name: 'Paths', reports: [], repos: [repo(1, 'x'), repo(1, 'y'), repo(2)] }),
    Object.freeze({ id: 'links', name: 'Links', reports: [{ id: 'l', analyzer: 'links' }, { id: 'm', analyzer: 'links' }], repos: [repo(1)] }),
    Object.freeze({ id: 'two', name: 'Two', reports: [{ id: 'r' }, { id: 's' }] }),
    Object.freeze({ id: 'one-wide', name: 'One, wide', reports: [{ id: 'r' }, { id: 'l', analyzer: 'links' }], repos: [repo(1), repo(2), repo(3)] }),
    Object.freeze({ id: 'one-again', name: 'One again', reports: [{ id: 'r' }], repos: [repo(4)] }),
  ])
  assert.deepEqual(managedTeamCounts(catalog[2]), { reports: 0, bundles: 0, repositories: 2 }, 'a repository linked by two paths counts once')
  assert.deepEqual(sortManagedTeams(catalog).map(team => team.id), ['two', 'one-wide', 'one', 'one-again', 'paths', 'links', 'none'])
  assert.equal(sortManagedTeams(catalog)[0], catalog[4], 'the catalog\'s own teams, in a new order')
  assert.deepEqual(sortManagedTeams(null), [])
})

test('a team\'s Risk shows to its managers and admins, signed in, where it has repositories to scan; its Dependencies where they are reviewed in it', () => {
  const linked = { id: 'a', repos: [{ repoId: 1, fullName: 'o/a', path: 'x' }] }
  for (const role of ['admin', 'manage']) {
    assert.equal(managedTeamTabShown(linked, { role }, 'risk'), true, role)
    assert.equal(managedTeamTabShown({ id: 'a', repos: [] }, { role }, 'risk'), false, `${role}: no repositories`)
    assert.equal(managedTeamTabShown({ id: 'a' }, { role }, 'risk'), false, `${role}: none listed`)
    assert.equal(managedTeamTabShown(linked, { role, publicShare: true }, 'risk'), false, `${role}: a public link`)
  }
  for (const session of [{ role: 'triage' }, { role: 'view' }, { role: 'none' }, null]) assert.equal(managedTeamTabShown(linked, session, 'risk'), false, JSON.stringify(session))
  assert.equal(managedTeamTabShown({ ...linked, dependencyReview: true }, { role: 'view' }, 'dependencies'), true)
  assert.equal(managedTeamTabShown(linked, { role: 'admin' }, 'dependencies'), false, 'not reviewed in it')
  for (const tab of ['findings', 'reports', 'bundles', 'repositories']) assert.equal(managedTeamTabShown({ id: 'a' }, null, tab), true, tab)
})

test('a team\'s repositories, each once with the paths it is linked by, open their code at their one path, else at their root', () => {
  const repo = (repoId, path = null) => ({ repoId, fullName: `o/${repoId}`, path })
  const told = { sha: 'a'.repeat(40) }
  const weeks = { since: 0, counts: Array.from({ length: 52 }, () => 1) }
  const configs = ['stasis.config.json']
  assert.deepEqual(managedTeamRepositories({ repos: [repo(1, 'x'), { ...repo(2), lastCommit: told, commitWeeks: weeks, stasisConfigs: configs },
    { ...repo(1, 'y'), lastCommit: null, commitWeeks: null, stasisConfigs: [] }, repo(3, 'z')] }), [
    { repoId: 1, name: 'o/1', paths: ['x', 'y'], told: { y: null }, toldWeeks: { y: null }, toldStasis: { y: [] }, codePath: '' },
    { repoId: 2, name: 'o/2', paths: [], told: { '': told }, toldWeeks: { '': weeks }, toldStasis: { '': configs }, codePath: '' },
    { repoId: 3, name: 'o/3', paths: ['z'], told: {}, toldWeeks: {}, toldStasis: {}, codePath: 'z' },
  ], 'with what the catalog came with, by path')
  assert.deepEqual(managedTeamRepositories({}), [])
})

test('switching teams keeps the tab shown where the other team\'s page shows it too, else opens its findings', () => {
  const repos = [{ repoId: 1, fullName: 'o/a', path: null }]
  const bare = { id: 'bare', repos: [] }, plain = { id: 'plain', repos }, reviewed = { id: 'reviewed', repos, dependencyReview: true }
  const from = (view, role = 'manage') => ({ currentView: view, currentManagedTeam: 'shown', managedSession: { role } })
  for (const tab of ['reports', 'bundles', 'repositories']) {
    assert.equal(keptTeamTab(from(`workspace-${tab}`), bare), tab, `${tab}: every team's page has it`)
  }
  assert.equal(keptTeamTab(from('workspace-dependencies'), reviewed), 'dependencies')
  assert.equal(keptTeamTab(from('workspace-dependencies'), plain), null, 'dependencies not reviewed in it: its findings')
  assert.equal(keptTeamTab(from('workspace-risk'), plain), 'risk')
  assert.equal(keptTeamTab(from('workspace-risk'), bare), null, 'no repositories to scan: its findings')
  assert.equal(keptTeamTab(from('workspace-risk', 'view'), plain), null, 'a reader who scans no risk: its findings')
  for (const view of ['findings', 'files', 'bundles', 'npm', 'home']) assert.equal(keptTeamTab(from(view), plain), null, `${view}: its findings`)
  assert.equal(keptTeamTab({ ...from('workspace-reports'), currentManagedTeam: null }, plain), null, 'no team shown')
  assert.equal(keptTeamTab(from('workspace-reports'), { ...plain, id: 'shown' }), null, 'the team shown itself: its findings, as before')
})

test('a team report\'s bundle is the one of the team\'s it names, or none', () => {
  const team = { id: 't', bundles: [{ id: 'b1' }, { id: 'b2' }] }
  assert.equal(managedReportBundle(team, { id: 'r', bundleId: 'b2' }), team.bundles[1])
  assert.equal(managedReportBundle(team, { id: 'r', bundleId: 'gone' }), null, 'one the team lists not')
  assert.equal(managedReportBundle(team, { id: 'r' }), null)
  assert.equal(managedReportBundle({ id: 't' }, { id: 'r', bundleId: 'b1' }), null)
})

test('managed search matches team names and hides unrelated children like local search', () => {
  const result = filterManagedTeams(teams, 'ALPHA')
  assert.deepEqual(result, [{ team: teams[0], reports: [], bundles: [] }])
  assert.deepEqual(filterManagedTeams(teams, 'missing'), [])
  assert.deepEqual(filterManagedTeams(null, 'web'), [])
})

test('clearing the managed query restores every team, report and bundle', () => {
  filterManagedTeams(teams, 'web')
  for (const query of ['', '   ']) {
    assert.deepEqual(filterManagedTeams(teams, query), teams.map(team => ({ team, reports: team.reports ?? [], bundles: team.bundles ?? [] })))
  }
})

test('managed search matches decoded product names without changing stored filenames', () => {
  const report = { id: 'generic', filename: 'Audit%20notes: Product%20A%2FB%20100%25.generic-md' }
  const team = { id: 'product', name: 'Product team', reports: [report] }
  for (const query of ['Audit notes', 'Product A/B', '100%', 'Product%20A']) {
    assert.deepEqual(filterManagedTeams([team], query), [{ team, reports: [report], bundles: [] }])
  }
  assert.equal(report.filename, 'Audit%20notes: Product%20A%2FB%20100%25.generic-md')
})

test('a team lists no dependencies report showing its reader no findings, nor counts it, and a search finds it no team', () => {
  const reports = [
    { id: 'advised', filename: 'deps.json', type: 'dependencies', findings: 0 },
    { id: 'reached', filename: 'deps-reached.json', type: 'dependencies', findings: 1 },
    { id: 'uncounted', filename: 'deps-uncounted.json', type: 'dependencies' },
    { id: 'blank', filename: 'blank.json', type: 'security', findings: 0 },
    { id: 'plain', filename: 'plain.json', findings: 0 },
  ]
  const team = { id: 't', name: 'Team', reports }
  assert.deepEqual(managedListedReports(team).map(r => r.id), ['reached', 'uncounted', 'blank', 'plain'], 'another type, or a count not yet sent, stays')
  assert.deepEqual(managedListedReports({ id: 'none' }), [])
  assert.equal(managedTeamCounts(team).reports, 4)
  assert.equal(managedTeamCounts({ id: 'quiet', reports: [reports[0]] }).reports, 0, 'a team holding no other is empty on the landing')
  const listed = query => filterManagedTeams([team], query).map(found => found.reports.map(r => r.id))
  assert.deepEqual(listed(''), [['reached', 'uncounted', 'blank', 'plain']])
  assert.deepEqual(listed('deps'), [['reached', 'uncounted']])
  assert.deepEqual(filterManagedTeams([team], 'deps.json'), [])
  assert.equal(filterManagedTeams([team])[0].team, team, 'clicks still open the whole team')
})

test('App team sections match workspace navigation, search and manual collapse behavior', async () => {
  const { ManagedTeamSections } = await import('../ui/view/managed-sidebar.js')
  const sections = new ManagedTeamSections()
  const state = { managedSession: { id: 'user', role: 'manage' }, managedTeams: teams,
    currentManagedTeam: 'a', currentManagedReport: null, currentView: 'findings' }
  sections.sync(state)
  assert.equal(sections.shown('a', 'reports', true, false), false)
  assert.equal(sections.shown('a', 'bundles', true, false), false)
  assert.equal(sections.shown('a', 'reports', false, false), true, 'ordinary teams remain expanded')
  sections.sync({ ...state, currentManagedReport: 'report-a' })
  assert.equal(sections.shown('a', 'reports', true, false), true)
  sections.toggle('a', 'reports')
  sections.sync({ ...state, currentManagedReport: 'report-a' })
  assert.equal(sections.shown('a', 'reports', true, false), false, 'repaint preserves manual collapse')
  assert.equal(sections.shown('a', 'reports', true, true), true, 'search reveals temporarily')
  assert.equal(sections.shown('a', 'reports', true, false), false)
  sections.sync({ ...state, currentView: 'bundles', bundleDetails: { managedId: 'shared' } })
  assert.equal(sections.shown('a', 'bundles', true, false), true)
  assert.equal(sections.shown('b', 'bundles', true, false), false, 'only the focused team expands')
  assert.equal(sections.shown('a', 'reports', true, false), false)
  sections.sync({ ...state, managedSession: { id: 'other', role: 'manage' } })
  assert.equal(sections.shown('a', 'bundles', true, false), false, 'account changes reset choices')
})

test('managed teams collapse when their reports are all App or none are, and list a mixed team\'s reports', () => {
  assert.equal(managedTeamCollapses({ appMode: true, appFindings: 3 }, 2), true)
  assert.equal(managedTeamCollapses({ appMode: false, appReports: 0 }, 2), true, 'no report opens as App alone')
  assert.equal(managedTeamCollapses({ appMode: false, appReports: 1 }, 2), false, 'App and non-App reports mixed')
  assert.equal(managedTeamCollapses({ appMode: false, appReports: 2 }, 2), false, 'App reports that fail to combine stay expanded, deliberately')
  assert.equal(managedTeamCollapses({ appMode: false, appReports: 0 }, 0), false, 'nothing to collapse')
  for (const app of [{ appMode: false }, null, undefined]) assert.equal(managedTeamCollapses(app, 2), false, 'unknown stays expanded')
})

test('a collapsed team\'s badge counts App findings for an App team and rows for any other', () => {
  assert.equal(managedTeamFindings({ appMode: true, appFindings: 3 }), 3)
  assert.equal(managedTeamFindings({ appMode: false, appReports: 0, findings: 7 }), 7)
  assert.equal(managedTeamFindings({ appMode: false, appReports: 0, findings: 0 }), 0)
  for (const app of [{ appMode: false, appReports: 0 }, null, undefined]) assert.equal(managedTeamFindings(app), null, 'no count sent, none shown')
})
