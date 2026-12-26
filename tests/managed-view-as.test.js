import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ensureUserAccessToken } from '../server-managed/github-oauth.ts'
import { riskKeptStore, teamDependencyStore, toldRepositoryStore } from '../server-managed/npm-kept.ts'
import { keptRepositories } from '../server-managed/repository-risk-kept.ts'
import { runViewing } from '../server-managed/view-as.ts'
import { identity, signInAs } from './_managed-accounts.js'
import { openDbFile } from './_managed-db-file.js'
import { readLines } from './_managed-lines.js'
import { serverConfig as config, repo, userTokens } from './_managed-repository.js'
import { ask, cookieOf, openDb, routesOf } from './_managed-server.js'
import { unread } from './_managed-unread.js'
import { checkViewSessions } from './_managed-view-sessions.js'

const viewCleared = 'dvview=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0'

async function fixture(t) {
  const db = openDb(t), sessions = await signInAs(db, { admin: 'admin', second: 'admin', viewed: 'triage', reader: 'view' })
  await db.selectRepo({ ...repo, private: true }, Date.now())
  const blobs = new Map()
  for (const team of ['team', 'other']) {
    await db.createTeam(team, team, Date.now())
    await db.setTeamRepo(team, 1, team)
    await db.setTeamMember(team, sessions.admin.userId, { dependencies: true, security: true })
    const body = Buffer.from(JSON.stringify({ findings: [{ id: `${team}-finding`, file: 'src/a.js' }] }))
    blobs.set(team, body)
    await db.insertReport({ id: team, filename: `${team}.json`, analyzer: null, contentType: 'application/json', repoId: 1, repoDirectory: team,
      visible: true, byteSize: body.length, sha256: body.toString('base64'), uploadedBy: sessions.admin.userId, bundleId: null, bundleIntegrity: null }, Date.now())
  }
  await db.setTeamMember('team', sessions.viewed.userId, { dependencies: false, security: false })
  // Requests the managed router leaves to a combined e2e server.
  const escaped = []
  const handler = routesOf(db, { config, reportStore: { get: id => Promise.resolve(blobs.get(id)) },
    next(req, res) { escaped.push(`${req.method} ${req.url}`); res.writeHead(204); res.end() } })
  // `cookies` lists Cookie header pairs; one `refused` must not have its body read.
  const request = (path, { cookies = [], refused = false, ...options } = {}) =>
    ask(refused ? unread(handler) : handler, path, { ...options, headers: { cookie: cookies.join('; ') } })
  const own = name => ({ cookies: [cookieOf(sessions[name])], csrf: sessions[name].csrfToken })
  async function view(as, by = 'admin') {
    const started = await request('/api/auth/view-as', { ...own(by), method: 'POST', body: { userId: sessions[as].userId } })
    assert.equal(started.status, 204)
    const cookie = started.headers['set-cookie'], cookies = [cookieOf(sessions[by]), cookieOf({ setCookie: cookie })]
    const session = await request('/api/auth/session', { cookies })
    assert.equal(session.status, 200)
    return { cookies, csrf: session.body.csrfToken, cookie, account: session.body }
  }
  return { db, sessions, handler, request, own, view, escaped }
}

test('view sessions share their database semantics', async t => {
  await checkViewSessions(openDb(t))
})

test('SQLite adds view sessions to existing session tables', async t => {
  const file = await openDbFile(t)
  let { db } = file
  const admin = await db.upsertUser(identity(1, 'admin'), 1)
  const viewed = await db.upsertUser(identity(2, 'viewed'), 1)
  await db.setUserRole(admin, 'admin')
  await db.createSession({ id: 'session', userId: admin, csrfToken: 'csrf', expiresAt: 100 }, 1)
  db = await file.reopen(legacy => legacy.exec(`CREATE TABLE legacy_session (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES managed_user(id) ON DELETE CASCADE,
      csrf_token TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, upload_key TEXT) STRICT;
    INSERT INTO legacy_session SELECT id, user_id, csrf_token, created_at, expires_at, upload_key FROM managed_session;
    DROP TABLE managed_session;
    ALTER TABLE legacy_session RENAME TO managed_session;`))
  assert.equal((await db.sessionWithUser('session', 2)).user.id, admin, 'existing sign-ins are kept')
  assert.equal(await db.createViewSession({ id: 'view', viewerSessionId: 'session', userId: viewed, csrfToken: 'view-csrf' }, 2), true)
  assert.equal((await db.viewSessionWithUser('view', 'session', 3)).user.id, viewed)
  await db.deleteSession('session')
  assert.equal(await db.viewSessionWithUser('view', 'session', 3), null)
})

test('admins see exactly what another user can access, recorded in the activity history', async t => {
  const h = await fixture(t)
  const viewing = await h.view('viewed')
  assert.match(viewing.cookie, /^dvview=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+$/u)
  assert.deepEqual(viewing.account.user, { id: h.sessions.viewed.userId, login: 'viewed', name: null, role: 'triage' })
  assert.deepEqual(viewing.account.viewer, { id: h.sessions.admin.userId, login: 'admin', name: null })
  assert.notEqual(viewing.csrf, h.sessions.admin.csrfToken, 'the view has its own CSRF token')
  assert.notEqual(viewing.csrf, h.sessions.viewed.csrfToken)

  const teams = async options => (await h.request('/api/teams', options)).body.teams.map(team => team.id).toSorted()
  assert.deepEqual(await teams(h.own('admin')), ['other', 'team'])
  assert.deepEqual(await teams(viewing), ['team'])
  assert.equal((await h.request('/api/teams/team/reports', viewing)).status, 200)
  assert.equal((await h.request('/api/teams/other/reports', viewing)).status, 404)
  assert.equal((await h.request('/api/reports/team/triage?team=team', viewing)).status, 200)
  assert.equal((await h.request('/api/reports/other/triage?team=other', viewing)).status, 404)
  for (const path of ['/api/admin/users', '/api/admin/teams', '/api/admin/reports']) {
    assert.equal((await h.request(path, viewing)).status, 403, `${path} follows the viewed role`)
    assert.equal((await h.request(path, h.own('admin'))).status, 200, `${path} is still the admin's own`)
  }
  // Batch previews are a read-only POST, so they run, as the viewed user.
  const preview = await h.request('/api/reports/query', { ...viewing, method: 'POST', body: { ids: ['team'] } })
  assert.deepEqual(preview, { status: 403, body: { error: 'forbidden' } })
  assert.deepEqual(preview.headers, { 'content-type': 'application/json', 'cache-control': 'no-store' })

  const history = await h.db.listActivity({ page: 1, limit: 100, kind: 'access', query: '', contexts: null })
  assert.deepEqual(history.history.map(row => [row.actor, row.action]), [['admin', 'viewed as viewed']])
  const users = await h.db.listUsers()
  assert.equal(users.find(user => user.login === 'viewed').lastActivityAt, null, 'nothing is attributed to the viewed user')
})

for (const access of ['private', 'public']) {
  test(`what a user was last told of a ${access} repository, read with their own GitHub access, is neither shown in a view nor changed by its reads`, async t => {
    const h = await fixture(t), { viewed, second } = h.sessions, now = Date.now()
    await h.db.selectRepo({ repoId: 2, fullName: 'org/kept', private: access === 'private', installationId: null, defaultBranch: 'main', htmlUrl: '', addedBy: null }, now)
    await h.db.setTeamRepo('team', 2, null)
    await h.db.setRepoDependencyReview(2, { enabled: true, required: 1, since: 'd'.repeat(40) })
    // Each as their own reads kept it.
    const told = toldRepositoryStore(h.db), dependencies = teamDependencyStore(h.db)
    const risk = keptRepositories(riskKeptStore(h.db), { id: second.userId, role: 'admin' }), repo = { repoId: 2, fullName: 'org/kept' }
    const toldKeys = ['', '\0weeks', '\0stasis'].map(kind => [viewed.userId, 2, kind].join('\0'))
    const dependencyKey = JSON.stringify([1, viewed.userId, 'triage', 2, (await h.db.getRepoDependencyReviews([2])).get(2), false, false])
    await told.write(toldKeys[0], { commit: { sha: 'a'.repeat(40), subject: 'Kept', authorName: 'A', authorLogin: null, authorId: null, committedAt: 1 } }, now)
    await told.write(toldKeys[1], { weeks: { since: 1, counts: Array.from({ length: 52 }, () => 1) } }, now)
    await told.write(toldKeys[2], { configs: ['stasis.config.json'] }, now)
    await dependencies.write(dependencyKey, { branch: { review: {} }, pulls: { items: [{ number: 5, title: 'Kept' }], more: false }, dependencies: [] }, now)
    await risk.write(repo, { name: 'org/kept', lines: [{ type: 'repo', id: 2, commit: 'c', lockfiles: [] }], refs: [] }, now)
    const kept = async () => [await told.readMany(toldKeys), await dependencies.read(dependencyKey), await risk.read([repo])]
    const before = await kept()
    assert.deepEqual([before[0].size, before[1]?.at, before[2].size], [3, now, 1])
    t.mock.method(globalThis, 'fetch', input => Promise.resolve(access === 'public' && new URL(typeof input === 'string' ? input : input.url).pathname === '/repos/org/kept'
      ? Response.json({ id: 2, full_name: 'org/kept', private: false, visibility: 'public', default_branch: 'main' }) : Response.json({ message: 'Not Found' }, { status: 404 })))
    t.mock.method(console, 'warn', () => {})

    const link = async options => (await h.request('/api/teams', options)).body.teams.find(team => team.id === 'team').repos.find(({ repoId }) => repoId === 2)
    const viewing = await h.view('viewed')
    const { lastCommit, commitWeeks, stasisConfigs } = await link(viewing)
    assert.deepEqual([lastCommit, commitWeeks, stasisConfigs], [undefined, undefined, undefined])
    for (const read of ['last-commit', 'commit-weeks', 'stasis-configs']) await h.request(`/api/admin/repositories/${read}?repoId=2&fresh=true`, viewing)
    const lines = async (path, { cookies }) => (await readLines(t, h.handler, path, cookies.join('; '))).lines
    assert.ok(!(await lines('/api/teams/team/dependencies?kept=1', viewing)).some(line => line.kept !== undefined))
    assert.ok(!(await lines('/api/admin/repositories/risk?kept=1', await h.view('second'))).some(line => line.kept !== undefined))
    assert.deepEqual(await kept(), before)
    const theirs = await link(h.own('viewed'))
    assert.deepEqual([theirs.lastCommit.subject, theirs.commitWeeks.since, theirs.stasisConfigs], ['Kept', 1, ['stasis.config.json']])
  })
}

test('a view refuses every write before reading it, whichever CSRF token it carries', async t => {
  const h = await fixture(t)
  const viewing = await h.view('viewed')
  const writes = [
    ['POST', '/api/reports/team/triage?team=team'], ['POST', '/api/reports/team/comments?team=team'],
    ['PATCH', '/api/reports/team/comments/00000000-0000-4000-8000-000000000000?team=team'],
    ['POST', '/api/teams/team/issues'], ['POST', '/api/teams/team/share'], ['DELETE', '/api/teams/team/share'],
    ['POST', '/api/admin/set-role'], ['POST', '/api/admin/teams'], ['POST', '/api/admin/teams/set-member'],
    ['POST', '/api/admin/reports'], ['DELETE', '/api/admin/reports/team'], ['POST', '/api/admin/reports/set-visible'],
    ['POST', '/api/admin/bundles/create'], ['POST', '/api/admin/repositories/select'], ['POST', '/api/admin/deduplication'],
    ['POST', '/api/admin/uploads/reports/00000000-0000-4000-8000-000000000000/0'], ['PUT', '/api/admin/teams'],
    ['POST', '/api/auth/view-as'], ['GET', '/api/oauth/github/issues/login'], ['POST', '/api/admin/unknown'], ['PUT', '/api/auth/session'],
  ]
  const viewOnly = { status: 403, body: { error: 'view-only' } }
  for (const csrf of [viewing.csrf, h.sessions.admin.csrfToken, h.sessions.viewed.csrfToken]) {
    for (const [method, path] of writes) {
      assert.deepEqual(await h.request(path, { cookies: viewing.cookies, csrf, method, refused: true }), viewOnly, `${method} ${path}`)
    }
  }
  // An issue authorization begun before the view cannot complete during it.
  t.mock.method(globalThis, 'fetch', () => assert.fail('the callback reached GitHub'))
  assert.deepEqual(await h.request('/api/oauth/github/callback?code=code&state=state', { cookies: [...viewing.cookies, 'dvissuestate=state.session.1'] }), viewOnly)
  assert.deepEqual(await h.db.listTriage(['team-finding']), [])
  assert.equal((await h.db.listUsers()).find(user => user.login === 'reader').role, 'view')
  assert.ok((await h.request('/api/auth/session', viewing)).body.viewer, 'refusals do not end the view')
})

test('a view leaves requests for a combined e2e server to its own authentication', async t => {
  const h = await fixture(t)
  const viewing = await h.view('viewed')
  const requests = [['POST', '/api/objstore/blob'], ['PUT', '/api/sync'], ['POST', '/']]
  for (const [method, path] of requests) assert.equal((await h.request(path, { ...viewing, method, refused: true })).status, 204)
  assert.deepEqual(h.escaped, requests.map(([method, path]) => `${method} ${path}`))
})

test('a view token authenticates nothing without the admin session that opened it', async t => {
  const h = await fixture(t)
  const viewing = await h.view('viewed')
  const token = viewing.cookies[1].split('=')[1]
  for (const cookies of [[`sid=${token}`], [viewing.cookies[1]], [cookieOf(h.sessions.second), viewing.cookies[1]], [cookieOf(h.sessions.viewed), viewing.cookies[1]]]) {
    assert.equal((await h.request('/api/teams', { cookies })).status, 401, cookies.join('; '))
    const write = await h.request('/api/reports/team/triage?team=team', { cookies, csrf: viewing.csrf, method: 'POST', body: { entries: { 'team-finding': { triage: 'fixed' } } } })
    assert.notEqual(write.status, 200, cookies.join('; '))
  }
  // The session probe drops a view the cookies cannot use, returning to the own session.
  const other = await h.request('/api/auth/session', { cookies: [cookieOf(h.sessions.second), viewing.cookies[1]] })
  assert.equal(other.body.user.login, 'second')
  assert.equal(other.body.viewer, undefined)
  assert.equal(other.headers['set-cookie'], viewCleared)
  assert.deepEqual(await h.db.listTriage(['team-finding']), [])
})

test('ending the view, the admin role, or the admin session returns to the own session', async t => {
  const h = await fixture(t)
  let viewing = await h.view('viewed')
  assert.equal((await h.request('/api/auth/view-as', { cookies: viewing.cookies, method: 'DELETE' })).status, 403, 'ending a view needs its CSRF token')
  const ended = await h.request('/api/auth/view-as', { ...viewing, method: 'DELETE' })
  assert.equal(ended.status, 204)
  assert.equal(ended.headers['set-cookie'], viewCleared)
  assert.equal((await h.request('/api/teams', viewing)).status, 401, 'a leftover cookie never falls back to the admin')
  const restored = await h.request('/api/auth/session', viewing)
  assert.deepEqual([restored.body.user.login, restored.body.viewer, restored.headers['set-cookie']], ['admin', undefined, ended.headers['set-cookie']])

  viewing = await h.view('reader')
  const demoted = await h.request('/api/admin/set-role', { ...h.own('second'), method: 'POST', body: { userId: h.sessions.admin.userId, role: 'manage' } })
  assert.equal(demoted.status, 200)
  assert.equal((await h.request('/api/teams', viewing)).status, 401)
  const after = await h.request('/api/auth/session', viewing)
  assert.deepEqual([after.body.user.login, after.body.user.role, after.body.viewer], ['admin', 'manage', undefined])
  await h.db.setUserRole(h.sessions.admin.userId, 'admin')
  assert.equal((await h.request('/api/teams', viewing)).status, 401, 'restoring the role does not resume the view')

  viewing = await h.view('viewed')
  const logout = await h.request('/api/auth/logout', { ...viewing, method: 'POST' })
  assert.equal(logout.status, 204)
  assert.deepEqual(logout.headers['set-cookie'], ['sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0', viewCleared])
  assert.equal((await h.request('/api/auth/session', viewing)).status, 401, 'signing out ends the admin session too')
  assert.equal((await h.request('/api/auth/session', h.own('admin'))).status, 401)
})

test('the mode probe sends the session the session probe would, sparing that request', async t => {
  const h = await fixture(t)
  const signedOut = await h.request('/api/config')
  assert.deepEqual([signedOut.status, signedOut.body.mode, signedOut.body.session], [200, 'managed', null])
  for (const options of [h.own('admin'), await h.view('viewed')]) {
    const sent = await h.request('/api/config', options)
    assert.deepEqual(sent.body.session, (await h.request('/api/auth/session', options)).body)
    assert.equal(sent.headers['set-cookie'], undefined)
  }
  // An ended view is cleared, as the session probe clears it.
  const viewing = await h.view('reader')
  assert.equal((await h.request('/api/auth/view-as', { ...viewing, method: 'DELETE' })).status, 204)
  const ended = await h.request('/api/config', viewing)
  assert.deepEqual([ended.body.session.user.login, ended.body.session.viewer, ended.headers['set-cookie']],
    ['admin', undefined, viewCleared])
  // A failed read leaves the session to its own request, never failing the probe.
  t.mock.method(h.db, 'sessionWithUser', () => Promise.reject(new Error('database unavailable')))
  const warn = t.mock.method(console, 'warn', () => {})
  const failed = await h.request('/api/config', h.own('admin'))
  assert.deepEqual([failed.status, failed.body.mode, Object.hasOwn(failed.body, 'session')], [200, 'managed', false])
  assert.equal(warn.mock.callCount(), 1)
})

test('only admins open views, of other existing users, as a CSRF-checked POST', async t => {
  const h = await fixture(t)
  const start = (name, body, options = {}) => h.request('/api/auth/view-as', { ...h.own(name), method: 'POST', body, ...options })
  for (const role of ['none', 'view', 'triage', 'manage']) {
    await h.db.setUserRole(h.sessions.second.userId, role)
    assert.deepEqual((await start('second', { userId: h.sessions.reader.userId })).body, { error: 'forbidden' }, role)
  }
  assert.deepEqual((await start('admin', { userId: h.sessions.admin.userId })).body, { error: 'cannot-view-as-self' })
  assert.deepEqual((await start('admin', { userId: 'missing' })).body, { error: 'not-found' })
  for (const body of [null, {}, { userId: 1 }]) assert.deepEqual((await start('admin', body)).body, { error: 'bad-request' })
  assert.deepEqual((await start('admin', { userId: h.sessions.reader.userId }, { csrf: undefined, refused: true })).body, { error: 'csrf-missing' })
  assert.equal((await h.request('/api/auth/view-as', h.own('admin'))).status, 405)
  assert.equal((await h.db.listActivity({ page: 1, limit: 100, kind: 'access', query: '', contexts: null })).total, 0, 'refusals are not recorded')
  assert.equal((await h.request('/api/auth/session', h.own('admin'))).body.viewer, undefined)
})

test('a view never uses the viewed user\'s GitHub authorization', async t => {
  const h = await fixture(t)
  for (const name of ['second', 'viewed']) await h.db.setUserTokens(h.sessions[name].userId, { ...userTokens, accessToken: `${name}-token` })
  const viewedToken = () => ensureUserAccessToken(config, h.db, h.sessions.viewed.userId, Date.now())
  assert.equal(await runViewing(true, viewedToken), null)
  assert.equal(await runViewing(false, viewedToken), 'viewed-token')
  const authorizations = []
  t.mock.method(globalThis, 'fetch', (_url, init) => {
    authorizations.push(new Headers(init?.headers).get('authorization'))
    return Promise.resolve(Response.json([]))
  })
  const viewing = await h.view('second')
  const listing = await h.request('/api/admin/repositories', viewing)
  assert.equal(listing.status, 200)
  assert.equal(listing.body.tokenMissing, true)
  assert.deepEqual(authorizations, [])
  await h.request('/api/admin/repositories', h.own('second'))
  assert.ok(authorizations.some(value => value?.includes('second-token')), 'the admin\'s own listing uses their token')
})
