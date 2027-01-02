import assert from 'node:assert/strict'
import { test } from 'node:test'
import { keptProgressFor, mergeRows, rowTriage } from '../server-managed/team-progress.ts'
import { allowedRepositories } from '../server-managed/workspace-repositories.ts'
import { repo as orgRepo } from './_managed-repository.js'
import { ask, openDb, routesOf, signIn } from './_managed-server.js'
import { insertReport } from './_managed-storage-db.js'
import { unread } from './_managed-unread.js'

const repo = 'ExampleOrg/ExampleRepo'
const pull = number => `https://github.com/${repo}/pull/${number}`
const issue = number => `https://github.com/${repo}/issues/${number}`
const none = { inprogress: 0, fixed: 0, issues: { open: 0, closed: 0 }, pulls: { open: 0, merged: 0 } }

// Two teams on one repository: `team` reads its `src` reports, `wide` those
// and one of `lib`'s, so they share `src`'s findings.
async function fixture(t) {
  const db = openDb(t)
  const session = await signIn(db, 'alice', { role: 'view' })
  await db.selectRepo({ ...orgRepo, repoId: 7, fullName: repo, private: true, installationId: 99, htmlUrl: `https://github.com/${repo}` }, Date.now())
  for (const [id, path] of [['team', 'src'], ['wide', null]]) {
    await db.createTeam(id, id, Date.now())
    await db.setTeamRepo(id, 7, path)
    await db.setTeamMember(id, session.userId, { dependencies: true, security: true })
  }
  const blobs = new Map()
  async function seed(id, data, { directory = 'src', visible = true } = {}) {
    const bytes = Buffer.from(JSON.stringify(data))
    blobs.set(id, bytes)
    await insertReport(db, id, bytes, { filename: `${id}.json`, repoId: 7, repoDirectory: directory, visible, uploadedBy: session.userId })
  }
  await seed('main', { findings: [{ id: 'a', file: 'src/a.js' }, { id: 'b', file: 'src/b.js' }, { id: 'c', file: 'src/c.js' }, { id: 'd', file: 'src/d.js' }] })
  await seed('lib', { findings: [{ id: 'e', file: 'lib/e.js' }, { id: 'f', file: 'lib/f.js' }] }, { directory: 'lib' })
  await seed('draft', { findings: [{ id: 'g', file: 'src/g.js' }] }, { visible: false })
  const routes = unread(routesOf(db, { reportStore: { get: id => Promise.resolve(blobs.get(id)) } }))
  const send = ({ path = '/api/teams/progress', as = session, method } = {}) => ask(routes, path, { method, session: as, csrf: null })
  const triage = entries => db.setTriageEntries(entries, session.userId, 'alice', Date.now())
  const cache = (entries, fetchedAt = Date.now()) => db.setGithubMetadata(entries.map(([key, status, stateReason = null]) =>
    ({ key, title: key, description: null, status, stateReason, fetchedAt })))
  return { db, session, seed, send, triage, cache }
}

test('progress counts each team\'s In progress and Fixed findings and its linked issues and pull requests by their cached status, and their total once each', async t => {
  const f = await fixture(t)
  t.mock.method(globalThis, 'fetch', () => assert.fail('progress never asks GitHub'))
  await f.triage([
    ['a', { triage: 'inprogress', fix: pull(1) }], ['b', { triage: 'fixed', fix: pull(2) }], ['c', { triage: 'invalid', fix: issue(3) }],
    ['d', { fix: pull(4) }], ['e', { triage: 'fixed', fix: pull(5) }], ['f', { triage: 'inprogress', fix: pull(6) }],
    ['g', { triage: 'fixed', fix: pull(7) }],
  ])
  // A saved issue of `d`'s, its fixing pull request one of the Fix links.
  await f.db.claimManagedIssue({ findingId: 'd', repoId: 7, repository: repo, requestId: 'r', createdBy: f.session.userId, createdAt: Date.now() })
  await f.db.finishManagedIssue('d', 'r', issue(8))
  await f.db.setManagedIssueTracking('d', issue(8), { autoFix: null, duplicateOf: null }, { autoFix: pull(1), duplicateOf: null }, Date.now())
  // Pull request 4 never read of GitHub; 6 closed unmerged; 7 a draft report's.
  await f.cache([['7:pull:1', 'open'], ['7:pull:2', 'merged'], ['7:issue:3', 'closed', 'completed'], ['7:pull:5', 'draft'],
    ['7:pull:6', 'closed'], ['7:pull:7', 'merged'], ['7:issue:8', 'open']])
  const response = await f.send()
  assert.equal(response.status, 200)
  assert.equal(response.headers['cache-control'], 'no-store')
  assert.deepEqual(response.body.teams, {
    team: { inprogress: 1, fixed: 1, issues: { open: 1, closed: 1 }, pulls: { open: 1, merged: 1 } },
    wide: { inprogress: 2, fixed: 2, issues: { open: 1, closed: 1 }, pulls: { open: 2, merged: 1 } },
  })
  assert.deepEqual(response.body.total, { inprogress: 2, fixed: 2, issues: { open: 1, closed: 1 }, pulls: { open: 2, merged: 1 } },
    'a finding or item two teams share counts once')
})

test('findings count by their rows as the findings view merges them, a row once however many findings it holds, in the bucket it shows in', async t => {
  const f = await fixture(t)
  const app = (id, ...sources) => [{ id, file: 'src/x.js', isApp: true }, ...sources.map(source => ({ id: source, file: `src/${source}.js`, isApp: false }))]
  // An App finding and its duplicate, each over source findings, one of them
  // both's: one row, [app, dup, s1, s2, s3].
  await f.seed('app', { findings: [app('app', 's1', 's2'), app('mixed', 'm1', 'm2'), app('half', 'h1', 'h2')] })
  await f.seed('again', { findings: [app('dup', 's2', 's3')] })
  await f.seed('linked', { source: 'links', findings: [], links: [['app', 'dup']] })
  await f.triage([
    ...['app', 'dup', 's1', 's2', 's3'].map(id => [id, { triage: 'fixed' }]),
    // Its findings differing: in neither, as the view shows it.
    ['mixed', { triage: 'fixed' }], ['m1', { triage: 'inprogress' }],
    // Some triaged, the rest none: the bucket they agree on.
    ['half', { triage: 'inprogress' }], ['h1', { triage: 'inprogress' }],
  ])
  const { body } = await f.send()
  assert.deepEqual(body.teams.team, { ...none, inprogress: 1, fixed: 1 })
  assert.deepEqual(body.teams.wide, { ...none, inprogress: 1, fixed: 1 })
  assert.deepEqual(body.total, { ...none, inprogress: 1, fixed: 1 }, 'a row two teams share counts once')
})

test('a row is in the bucket its findings agree on, and rows of several workspaces are one where they share an App finding, or have none and share any', () => {
  const triage = new Map([['a', { triage: 'fixed', color: null }], ['b', { triage: null, color: 'red' }], ['c', { triage: 'fixed', color: 'red' }],
    ['d', { triage: 'fixed', color: 'blue' }], ['e', { triage: 'inprogress', color: null }]])
  assert.deepEqual([['a', 'x'], ['a', 'c'], ['a', 'e'], ['a', 'b'], ['c', 'd'], ['x']].map(ids => rowTriage(ids, triage)), ['fixed', 'fixed', null, null, null, null],
    'one triaged none but colored differs from one triaged, as two colors differ')
  const merged = mergeRows([{ ids: ['a', 's1'], app: ['a'] }, { ids: ['a', 's1', 's2'], app: ['a'] }, { ids: ['b', 's1'], app: ['b'] },
    { ids: ['x'], app: [] }, { ids: ['x', 'y'], app: [] }, { ids: ['s1'], app: [] }])
  assert.deepEqual(merged.map(row => row.ids.toSorted()), [['a', 's1', 's2'], ['b', 's1'], ['x', 'y'], ['s1']],
    'App rows sharing a source finding are two, as a workspace keeps them')
})

test('progress reads only the reader\'s teams, and none of a signed-out request', async t => {
  const f = await fixture(t)
  await f.triage([['e', { triage: 'fixed' }]])
  await f.db.removeTeamMember('wide', f.session.userId)
  assert.deepEqual((await f.send()).body, { teams: { team: none }, total: none })
  await f.db.removeTeamMember('team', f.session.userId)
  assert.deepEqual((await f.send()).body, { teams: {}, total: none })
  assert.equal((await f.send({ as: null })).status, 401)
  assert.equal((await f.send({ method: 'POST' })).status, 405)
  await f.db.setUserRole(f.session.userId, 'none')
  assert.equal((await f.send()).status, 403)
})

test('a team whose workspace cannot be read is left out, its total too', async t => {
  const f = await fixture(t)
  await f.triage([['a', { triage: 'fixed' }], ['e', { triage: 'fixed' }]])
  await f.seed('broken', 'not a report', { directory: 'lib' })
  const { body } = await f.send()
  assert.deepEqual(Object.keys(body.teams), ['team'])
  assert.deepEqual(body.total, { ...none, fixed: 1 })
})

test('Fix links a user entered count whether they name an issue or a pull request, on the team\'s repositories alone', async t => {
  const f = await fixture(t)
  await f.db.selectRepo({ ...orgRepo, repoId: 8, fullName: 'OtherOrg/OtherRepo', private: true, installationId: 99 }, Date.now())
  await f.triage([
    ['a', { fix: issue(1) }], ['b', { fix: `${pull(2)}/files#diff` }], ['c', { fix: 'https://github.com/OtherOrg/OtherRepo/pull/3' }], ['d', { fix: 'https://example.test/ticket/4' }],
  ])
  await f.cache([['7:issue:1', 'open'], ['7:pull:2', 'merged'], ['8:pull:3', 'merged']])
  assert.deepEqual((await f.send()).body.teams.team, { ...none, issues: { open: 1, closed: 0 }, pulls: { open: 0, merged: 1 } },
    'another repository\'s, or one not on GitHub, counts in none')
})

test('a link naming a repository as GitHub named it before a rename counts as it, and an item counts once however many links and findings name it', async t => {
  const f = await fixture(t)
  assert.ok(await f.db.renameRepository({ repoId: 7, fullName: 'NewOrg/NewRepo', htmlUrl: 'https://github.com/NewOrg/NewRepo' }, repo, true))
  const renamed = number => `https://github.com/neworg/newrepo/pull/${number}`
  await f.triage([
    ['a', { fix: pull(1) }], ['b', { fix: `${renamed(1)}/files` }], ['c', { fix: issue(1) }], ['d', { fix: 'https://github.com/NewOrg/NewRepo/issues/2' }],
    ['e', { fix: issue(2) }],
  ])
  // Pull request 1 read as one and as an issue: one item, GitHub's numbers
  // being an issue's and a pull request's both.
  await f.cache([['7:pull:1', 'merged'], ['7:issue:1', 'open'], ['7:issue:2', 'closed', 'completed']])
  const { body } = await f.send()
  assert.deepEqual(body.teams.team, { ...none, issues: { open: 0, closed: 1 }, pulls: { open: 0, merged: 1 } })
  assert.deepEqual(body.total, { ...none, issues: { open: 0, closed: 1 }, pulls: { open: 0, merged: 1 } })
})

test('a number one team links as a pull request and another as an issue counts as the pull request in the total, whichever team is read last', async t => {
  const f = await fixture(t)
  await f.db.removeTeamMember('wide', f.session.userId)
  for (const id of ['first', 'zlast']) {
    await f.db.createTeam(id, id, Date.now())
    await f.db.setTeamRepo(id, 7, 'lib')
    await f.db.setTeamMember(id, f.session.userId, { dependencies: true, security: true })
  }
  await f.triage([['a', { fix: pull(1) }], ['e', { fix: issue(1) }]])
  await f.cache([['7:pull:1', 'merged'], ['7:issue:1', 'open']])
  const { body } = await f.send()
  assert.deepEqual(body.teams, { first: { ...none, issues: { open: 1, closed: 0 } }, team: { ...none, pulls: { open: 0, merged: 1 } },
    zlast: { ...none, issues: { open: 1, closed: 0 } } })
  assert.deepEqual(body.total, { ...none, pulls: { open: 0, merged: 1 } })
})

test('the catalog sends each team\'s counts and their total as the landing last counted them, a team\'s till its reports or the reader\'s access to them change', async t => {
  const f = await fixture(t)
  const catalog = async () => {
    const { body } = await f.send({ path: '/api/teams' })
    return { teams: Object.fromEntries(body.teams.flatMap(team => team.progress ? [[team.id, team.progress]] : [])), total: body.progressTotal }
  }
  assert.deepEqual(await catalog(), { teams: {}, total: undefined }, 'none before the landing counts')
  await f.triage([['a', { triage: 'fixed' }], ['e', { triage: 'inprogress' }]])
  const { body } = await f.send()
  assert.deepEqual(await catalog(), body)
  await f.triage([['b', { triage: 'fixed' }]])
  assert.deepEqual(await catalog(), body, 'triage moving on is told once the landing counts again')
  await f.seed('more', { findings: [{ id: 'h', file: 'lib/h.js' }] }, { directory: 'lib' })
  assert.deepEqual(await catalog(), { teams: { team: body.teams.team }, total: undefined }, 'a team\'s reports changing drops its counts and the total')
  const again = (await f.send()).body
  assert.deepEqual(await catalog(), again)
  await f.db.removeTeamMember('wide', f.session.userId)
  assert.deepEqual(await catalog(), { teams: { team: again.teams.team }, total: undefined }, 'a total of teams the reader has no longer is dropped')
  await f.db.setTeamMember('wide', f.session.userId, { dependencies: true, security: true })
  assert.deepEqual(await catalog(), again)
  assert.equal(keptProgressFor('not JSON', []), null)
  assert.equal(keptProgressFor(null, []), null)
})

test('counts the landing could not keep are sent all the same', async t => {
  const f = await fixture(t)
  t.mock.method(f.db, 'setTeamProgress', () => Promise.reject(new Error('down')))
  const warn = t.mock.method(console, 'warn', () => {})
  const response = await f.send()
  assert.equal(response.status, 200)
  assert.deepEqual(Object.keys(response.body.teams), ['team', 'wide'])
  assert.equal(warn.mock.callCount(), 1)
})

test('a workspace\'s repositories go by their names now and by those of whole-repository aliases, not by an alias of a directory or into one', () => {
  const snapshot = { repositories: [{ repoId: 7, github: 'NewOrg/NewRepo', path: 'src' }, { repoId: 8, github: 'Org/Other', path: null }] }
  const alias = (oldRepo, repoId, oldPath = '', newPath = '') => ({ id: oldRepo, oldRepo, oldPath, repoId, newPath })
  const allowed = allowedRepositories(snapshot, [alias('oldorg/oldrepo', 7), alias('org/mono', 7, 'packages/a'), alias('org/split', 8, '', 'lib'),
    alias('org/elsewhere', 9), alias('neworg/newrepo', 8)])
  assert.deepEqual([...allowed].map(([name, { repoId }]) => [name, repoId]).toSorted(), [['neworg/newrepo', 7], ['oldorg/oldrepo', 7], ['org/other', 8]],
    'an alias of a repository outside the workspace names none of it, and a repository\'s own name wins over an alias of it')
  assert.deepEqual([...allowedRepositories(snapshot).keys()], ['neworg/newrepo', 'org/other'])
})
