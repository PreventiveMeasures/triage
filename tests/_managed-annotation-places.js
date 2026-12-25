// Triage and comments belong to the place a report sits in (repository and
// directory, or the report itself while it has neither), never to a finding ID
// alone: a report states its own finding IDs, so naming another team's finding
// must reach nothing that team wrote (server-managed/annotation-scope.ts).
// Each check takes an empty database: SQLite and Postgres both run them.
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import { createSession } from '../server-managed/session.ts'
import { config, harness, memoryStore, removal, setup } from './_managed-mutation-safety.js'
import { at, onReport } from './_managed-annotation-keys.js'

const SECRET = 'team-a-finding-id'
const NOTE = 'Team A internal: exploitable via /admin, do not disclose'
const ENTRY = { color: 'red', triage: 'inprogress', fix: 'https://github.com/org/repo1/pull/7' }
const who = (githubUserId, login) => ({ githubUserId, login, name: null, avatarUrl: null })
const json = res => JSON.parse(String(res.body))
const reportBytes = ids => Buffer.from(JSON.stringify({ source: 'deepview', findings: ids.map(id => ({ id, title: `Finding ${id}`, file: 'a.js' })) }))

// Team A reads repository 1 (below `pathA`), team B repository `repoB` (below
// `pathB`). Alice triages and comments on Team A's finding; Mallory manages
// only Team B, where Bob triages.
async function fixture(db, { pathA = null, repoB = 2, pathB = null } = {}) {
  const reports = memoryStore()
  const call = harness(db, reports)
  const admin = await setup(db)
  const teamA = randomUUID(), teamB = randomUUID()
  await db.createTeam(teamA, 'Team A', Date.now())
  await db.createTeam(teamB, 'Team B', Date.now())
  await db.setTeamRepo(teamA, 1, pathA)
  await db.setTeamRepo(teamB, repoB, pathB)
  const member = async (id, login, role, team) => {
    const session = await createSession(config, db, who(id, login), Date.now())
    await db.setUserRole(session.userId, role)
    await db.setTeamMember(team, session.userId, { dependencies: true, security: true })
    return session
  }
  const alice = await member(2, 'alice', 'triage', teamA)
  const mallory = await member(3, 'mallory', 'manage', teamB)
  const bob = await member(4, 'bob', 'triage', teamB)
  const place = async (ids, { repoId = 1, repoDirectory = '', uploadedBy = admin.userId, filename = 'scan.json' } = {}) => {
    const bytes = reportBytes(ids), id = randomUUID()
    await reports.put(id, bytes)
    await db.insertReport({ id, filename, contentType: 'application/json', byteSize: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('base64url'), uploadedBy, repoId, repoDirectory, visible: true, confirmedOffered: false }, Date.now())
    return id
  }
  const upload = async (session, ids, headers = {}) => {
    const res = await call('/api/admin/reports', { session, body: reportBytes(ids), headers: { 'x-report-filename': `${randomUUID()}.json`, 'content-type': 'application/json', ...headers } })
    assert.equal(res.status, 201, String(res.body))
    return json(res).id
  }
  const get = (session, path) => call(path, { session, method: 'GET', body: '' })
  const victim = await place([SECRET], { repoDirectory: pathA ?? '' })
  const team = `?team=${teamA}`
  assert.equal((await call(`/api/reports/${victim}/triage${team}`, { session: alice, body: { entries: { [SECRET]: ENTRY } } })).status, 200)
  const posted = await call(`/api/reports/${victim}/comments${team}`, { session: alice, body: { findingId: SECRET, body: NOTE } })
  assert.equal(posted.status, 201)
  // What Team A reads, before and after whatever an outsider does.
  const teamA$ = async () => ({
    entries: json(await get(alice, `/api/reports/${victim}/triage${team}`)).entries,
    comments: json(await get(alice, `/api/reports/${victim}/comments${team}`)).comments.map(comment => [comment.findingId, comment.body, comment.authorLogin]),
    events: json(await get(alice, `/api/reports/${victim}/triage/history${team}&finding=${SECRET}`)).events.map(event => [event.actorLogin, event.entry]),
  })
  const written = await teamA$()
  assert.deepEqual(written, { entries: { [SECRET]: ENTRY }, comments: [[SECRET, NOTE, 'alice']], events: [['alice', ENTRY]] })
  return { db, call, get, admin, alice, mallory, bob, teamA, teamB, victim, comment: json(posted).comment, place, upload, teamA$, written }
}

// Through `report`, `session` reads nothing Team A wrote and changes none of it.
async function isolated(f, session, report, query = '') {
  const and = query ? `${query}&` : '?'
  assert.deepEqual(json(await f.get(session, `/api/reports/${report}/triage${query}`)), { entries: {} })
  assert.deepEqual(json(await f.get(session, `/api/reports/${report}/comments${query}`)), { comments: [] })
  const history = await f.get(session, `/api/reports/${report}/triage/history${and}finding=${SECRET}`)
  assert.deepEqual([history.status, json(history).events], [200, []])
  for (const method of ['PATCH', 'DELETE']) {
    const res = await f.call(`/api/reports/${report}/comments/${f.comment.id}${query}`, { session, method, body: { body: 'defaced', version: f.comment.version } })
    assert.deepEqual([res.status, json(res)], [404, { error: 'no-comment' }], `${method} of Team A's comment`)
  }
  const overwrite = await f.call(`/api/reports/${report}/triage${query}`, { session, body: { entries: { [SECRET]: { color: 'green', triage: 'invalid' } } } })
  assert.equal(overwrite.status, 200)
  assert.equal((await f.call(`/api/reports/${report}/comments${query}`, { session, body: { findingId: SECRET, body: 'outsider note' } })).status, 201)
  // The outsider's own writes are theirs alone, where their report sits.
  assert.deepEqual(json(await f.get(session, `/api/reports/${report}/triage${query}`)), { entries: { [SECRET]: { color: 'green', triage: 'invalid' } } })
  assert.deepEqual(await f.teamA$(), f.written)
}

export const annotationPlaceChecks = [
  ['a manager outside a team reaches none of its annotations through an upload of their own in no repository', async db => {
    const f = await fixture(db)
    assert.equal((await f.get(f.mallory, `/api/reports/${f.victim}/triage`)).status, 404)
    const mine = await f.upload(f.mallory, [SECRET])
    await isolated(f, f.mallory, mine)
    assert.deepEqual((await f.db.listTriage([onReport(mine, SECRET), at(1, SECRET)])).map(row => [row.findingId, row.color]),
      [[at(1, SECRET), 'red'], [onReport(mine, SECRET), 'green']].toSorted())
  }],

  ['a report naming the finding in the manager\'s own repository reaches none of them, for the manager or their team', async db => {
    const f = await fixture(db)
    const crafted = await f.upload(f.mallory, [SECRET], { 'x-repo-id': '2' })
    assert.deepEqual((await f.db.getReport(crafted)).repoId, 2)
    assert.equal((await f.call('/api/admin/reports/set-visible', { session: f.mallory, body: { reportId: crafted, visible: true } })).status, 200)
    const team = `?team=${f.teamB}`
    // Bob reads it as any member of Team B does, before Mallory writes anything there.
    assert.deepEqual(json(await f.get(f.bob, `/api/reports/${crafted}/triage${team}`)), { entries: {} })
    assert.deepEqual(json(await f.get(f.bob, `/api/reports/${crafted}/comments${team}`)), { comments: [] })
    const whole = json(await f.get(f.bob, `/api/teams/${f.teamB}/annotations`))
    assert.deepEqual([whole.entries, whole.comments, whole.reports], [{}, [], { [crafted]: [] }])
    await isolated(f, f.mallory, crafted)
    // Team B shares what Mallory wrote in its own repository, and still nothing of Team A's.
    assert.deepEqual(json(await f.get(f.bob, `/api/reports/${crafted}/triage${team}`)), { entries: { [SECRET]: { color: 'green', triage: 'invalid' } } })
    assert.deepEqual(json(await f.get(f.bob, `/api/reports/${crafted}/comments${team}`)).comments.map(comment => comment.body), ['outsider note'])
    // Nor does the manager's history tell what Team A did to the finding.
    const history = json(await f.get(f.mallory, '/api/admin/history?kind=triage')).history
    assert.deepEqual([...new Set(history.map(entry => entry.actor))], ['mallory'])
    assert.ok(history.every(entry => entry.finding === SECRET && entry.reportId === crafted), JSON.stringify(history))
    // It names and searches findings by ID: where each trail is kept is no part of either.
    const found = async (session, query) => json(await f.get(session, `/api/admin/history?kind=triage&q=${encodeURIComponent(query)}`)).total
    for (const session of [f.mallory, f.admin]) {
      assert.ok(await found(session, SECRET) > 0)
      assert.deepEqual([await found(session, 'r2.'), await found(session, `:${SECRET}`)], [0, 0])
    }
  }],

  ['teams split by directory in one repository keep their annotations apart', async db => {
    const f = await fixture(db, { pathA: 'packages/a', repoB: 1, pathB: 'packages/b' })
    const refused = await f.call('/api/admin/reports', { session: f.mallory, body: reportBytes([SECRET]),
      headers: { 'x-report-filename': 'elsewhere.json', 'content-type': 'application/json', 'x-repo-id': '1', 'x-repo-directory': 'packages/a' } })
    assert.deepEqual([refused.status, json(refused)], [403, { error: 'repo-forbidden' }])
    const crafted = await f.upload(f.mallory, [SECRET], { 'x-repo-id': '1', 'x-repo-directory': 'packages/b' })
    assert.deepEqual([(await f.db.getReport(crafted)).repoId, (await f.db.getReport(crafted)).repoDirectory], [1, 'packages/b'])
    await isolated(f, f.mallory, crafted)
    assert.deepEqual((await f.db.listTriage([at(1, SECRET, 'packages/a'), at(1, SECRET, 'packages/b'), at(1, SECRET)])).map(row => [row.findingId, row.color]),
      [[at(1, SECRET, 'packages/a'), 'red'], [at(1, SECRET, 'packages/b'), 'green']])
  }],

  ['a manager\'s own upload placed where they cannot read shows them the report, and no annotation there', async db => {
    const f = await fixture(db)
    const mine = await f.upload(f.mallory, [SECRET])
    // An administrator files it under Team A's repository; the uploader still reads the report.
    assert.equal((await f.call('/api/admin/reports/set-repo', { session: f.admin, body: { reportId: mine, repoId: 1, directory: '' } })).status, 200)
    assert.equal((await f.get(f.mallory, `/api/reports/${mine}`)).status, 200)
    assert.deepEqual(json(await f.get(f.mallory, `/api/reports/${mine}/triage`)), { entries: {} })
    assert.deepEqual(json(await f.get(f.mallory, `/api/reports/${mine}/comments`)), { comments: [] })
    const history = await f.get(f.mallory, `/api/reports/${mine}/triage/history?finding=${SECRET}`)
    assert.deepEqual([history.status, json(history)], [404, { error: 'no-finding' }])
    const overwrite = await f.call(`/api/reports/${mine}/triage`, { session: f.mallory, body: { entries: { [SECRET]: { color: 'green' } } } })
    assert.deepEqual([overwrite.status, json(overwrite)], [404, { error: 'no-finding' }])
    const note = await f.call(`/api/reports/${mine}/comments`, { session: f.mallory, body: { findingId: SECRET, body: 'outsider note' } })
    assert.deepEqual([note.status, json(note)], [404, { error: 'no-finding' }])
    for (const method of ['PATCH', 'DELETE']) {
      const res = await f.call(`/api/reports/${mine}/comments/${f.comment.id}`, { session: f.mallory, method, body: { body: 'defaced', version: f.comment.version } })
      assert.deepEqual([res.status, json(res)], [404, { error: 'no-comment' }])
    }
    assert.deepEqual(await f.teamA$(), f.written)
    // Published, Team A reads the same annotations through it: it sits where theirs do.
    assert.equal((await f.call('/api/admin/reports/set-visible', { session: f.admin, body: { reportId: mine, visible: true } })).status, 200)
    assert.deepEqual(json(await f.get(f.alice, `/api/reports/${mine}/triage?team=${f.teamA}`)), { entries: { [SECRET]: ENTRY } })
  }],

  ['reports in one place share annotations; one placed there brings what was written on it', async db => {
    const f = await fixture(db)
    const team = `?team=${f.teamA}`
    // A later scan of the same place.
    const rescan = await f.place([SECRET, 'new-finding'])
    assert.deepEqual(json(await f.get(f.alice, `/api/reports/${rescan}/triage${team}`)), { entries: { [SECRET]: ENTRY } })
    assert.deepEqual(json(await f.get(f.alice, `/api/reports/${rescan}/comments${team}`)).comments.map(comment => comment.body), [NOTE])
    // A manager of Team A annotates an upload before it is filed anywhere.
    const carol = await createSession(config, f.db, who(5, 'carol'), Date.now())
    await f.db.setUserRole(carol.userId, 'manage')
    await f.db.setTeamMember(f.teamA, carol.userId, { dependencies: true, security: true })
    const draft = await f.upload(carol, [SECRET, 'draft-finding'])
    assert.equal((await f.db.getReport(draft)).repoId, null)
    assert.deepEqual(json(await f.get(carol, `/api/reports/${draft}/triage`)), { entries: {} }, 'unfiled, it holds only its own')
    assert.equal((await f.call(`/api/reports/${draft}/triage`, { session: carol, body: { entries: { [SECRET]: { color: 'green' }, 'draft-finding': { triage: 'fixed' } } } })).status, 200)
    assert.equal((await f.call(`/api/reports/${draft}/comments`, { session: carol, body: { findingId: 'draft-finding', body: 'Draft note' } })).status, 201)
    assert.deepEqual(await f.teamA$(), f.written)
    assert.equal((await f.call('/api/admin/reports/set-repo', { session: carol, body: { reportId: draft, repoId: 1, directory: '' } })).status, 200)
    assert.equal((await f.call('/api/admin/reports/set-visible', { session: carol, body: { reportId: draft, visible: true } })).status, 200)
    // Filed, its own triage joins the place's; where the place had the finding's already, the place's stays.
    assert.deepEqual(json(await f.get(f.alice, `/api/reports/${draft}/triage${team}`)), { entries: { 'draft-finding': { triage: 'fixed' }, [SECRET]: ENTRY } })
    assert.deepEqual(json(await f.get(f.alice, `/api/reports/${draft}/comments${team}`)).comments.map(comment => [comment.findingId, comment.body]).toSorted(),
      [['draft-finding', 'Draft note'], [SECRET, NOTE]].toSorted())
    assert.deepEqual(json(await f.get(f.alice, `/api/reports/${draft}/triage/history${team}&finding=draft-finding`)).events.map(event => event.actorLogin), ['carol'])
    assert.deepEqual(await f.db.listTriage([onReport(draft, SECRET), onReport(draft, 'draft-finding')]), [], 'nothing stays behind under the unfiled report')
    // An unfiled report removed takes its annotations with it.
    const scrap = await f.upload(carol, ['scrap-finding'])
    assert.equal((await f.call(`/api/reports/${scrap}/triage`, { session: carol, body: { entries: { 'scrap-finding': { color: 'red' } } } })).status, 200)
    assert.equal((await f.db.listTriage([onReport(scrap, 'scrap-finding')])).length, 1)
    assert.equal(await f.db.deleteReport(scrap), true)
    assert.deepEqual([await f.db.listTriage([onReport(scrap, 'scrap-finding')]), await f.db.listTriageHistory(onReport(scrap, 'scrap-finding'), 10)], [[], []])
  }],

  ['removing a repository with its triage takes what reports since deleted wrote there, and nothing of a repository whose ID begins with its own', async db => {
    const f = await fixture(db)
    const connect = repoId => f.db.selectRepo({ repoId, fullName: `org/repo${repoId}`, private: true, installationId: null, defaultBranch: 'main',
      htmlUrl: `https://github.com/org/repo${repoId}`, addedBy: f.admin.userId }, Date.now())
    await connect(10)
    const directory = 'packages/a:b 100%'
    const annotate = async (report, finding) => {
      assert.equal((await f.call(`/api/reports/${report}/triage`, { session: f.admin, body: { entries: { [finding]: ENTRY } } })).status, 200)
      assert.equal((await f.call(`/api/reports/${report}/comments`, { session: f.admin, body: { findingId: finding, body: NOTE } })).status, 201)
    }
    const written = async keys => ({
      triage: (await f.db.listTriage(keys)).length,
      events: (await Promise.all(keys.map(key => f.db.listTriageHistory(key, 10)))).flat().length,
      comments: (await f.db.listComments(keys)).length,
      commented: (await f.db.listCommentedFindingIds(keys)).length,
    })
    // Beside Team A's: a finding in another directory, and one with only a deleted comment's trail.
    const nested = await f.place([SECRET, 'withdrawn'], { repoDirectory: directory })
    await annotate(nested, SECRET)
    const note = await f.call(`/api/reports/${nested}/comments`, { session: f.admin, body: { findingId: 'withdrawn', body: NOTE } })
    assert.equal((await f.call(`/api/reports/${nested}/comments/${json(note).comment.id}`, { session: f.admin, method: 'DELETE', body: { version: 1 } })).status, 204)
    const current = await f.place(['current-finding'])
    await annotate(current, 'current-finding')
    // What is not repository 1's: another repository's, and an unfiled report's.
    const neighbor = await f.place([SECRET], { repoId: 10 }), unfiled = await f.place([SECRET], { repoId: null })
    for (const report of [neighbor, unfiled]) await annotate(report, SECRET)
    const own = [at(1, SECRET), at(1, SECRET, directory), at(1, 'withdrawn', directory), at(1, 'current-finding')]
    const others = [at(10, SECRET), onReport(unfiled, SECRET)]
    for (const report of [f.victim, nested]) assert.equal((await f.call(`/api/admin/reports/${report}`, { session: f.admin, method: 'DELETE', body: '' })).status, 200)
    assert.deepEqual(await written(own), { triage: 3, events: 3, comments: 3, commented: 4 }, 'annotations outlive a report deleted from a repository')

    const impact = async repoId => json(await f.get(f.admin, `/api/admin/repositories/impact?repoId=${repoId}`)).triageCount
    assert.deepEqual([await impact(1), await impact(2), await impact(10)], [4, 0, 1])
    const removed = await f.call('/api/admin/repositories/remove', { session: f.admin, body: { ...removal, deleteTriage: true } })
    assert.deepEqual([removed.status, json(removed)], [200, { ok: true, deletedReports: 1, deletedBundles: 0, deletedTriage: 4 }])
    assert.deepEqual(await written(own), { triage: 0, events: 0, comments: 0, commented: 0 })
    assert.deepEqual(await written(others), { triage: 2, events: 2, comments: 2, commented: 2 })
    assert.equal(await impact(10), 1)

    // Connected again under the same GitHub ID, a report naming the findings shows none of it.
    await connect(1)
    for (const repoDirectory of ['', directory]) {
      const rescan = await f.place([SECRET, 'withdrawn', 'current-finding'], { repoDirectory })
      assert.deepEqual(json(await f.get(f.admin, `/api/reports/${rescan}/triage`)), { entries: {} })
      assert.deepEqual(json(await f.get(f.admin, `/api/reports/${rescan}/comments`)), { comments: [] })
      assert.deepEqual(json(await f.get(f.admin, `/api/reports/${rescan}/triage/history?finding=${SECRET}`)).events, [])
    }
  }],
]
