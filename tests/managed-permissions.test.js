import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSession, endSession, readSession } from '../server-managed/session.ts'
import { identity } from './_managed-accounts.js'
import { checkInitialAdminRecovery } from './_managed-initial-admin.js'
import { serverConfig as config, repo } from './_managed-repository.js'
import { ask, cookieOf, openDb, routesOf, signIn } from './_managed-server.js'
import { unread } from './_managed-unread.js'

const id = '00000000-0000-4000-8000-000000000000'
const signInUser = (db, githubUserId, options) => signIn(db, `user${githubUserId}`, { githubUserId, ...options })

// Requests to the routes over `db`, a session's CSRF token sent with each; one
// given no body is to be answered without reading it.
function harness(db, deps) {
  const handler = routesOf(db, { config, ...deps })
  return (path, options = {}) => ask(options.body === undefined ? unread(handler) : handler, path, { csrf: options.session?.csrfToken, ...options })
}

// Include real resource-shaped paths and invalid methods: approval is checked
// before dispatch, validation, reading a body, loading blobs, or calling GitHub.
const dataPaths = [
  '/api/teams', `/api/teams/${id}/reports`, `/api/teams/${id}/fixes`, `/api/avatar/${id}`, '/api/github/pull-requests',
  '/api/admin/users', '/api/admin/set-role', '/api/admin/history', '/api/admin/scan/models',
  '/api/admin/repositories', '/api/admin/repositories/select', '/api/admin/repositories/add-public',
  '/api/admin/repositories/connect-app',
  '/api/admin/repositories/impact', '/api/admin/repositories/remove',
  '/api/admin/reports', `/api/admin/reports/${id}`, '/api/admin/reports/set-repo', '/api/admin/reports/set-visible',
  '/api/admin/bundles', `/api/admin/bundles/${id}`, '/api/admin/bundles/set-repo', '/api/admin/bundles/set-visible',
  `/api/admin/uploads/reports/${id}/0`, `/api/admin/uploads/bundles/${id}/0`,
  '/api/admin/teams', ...['rename', 'delete', 'set-hidden', 'set-repo', 'remove-repo', 'set-member', 'remove-member', 'set-icon'].map(action => `/api/admin/teams/${action}`),
  `/api/admin/teams/icons?teamId=${id}`, '/api/avatar/org-1',
  '/api/reports/query', `/api/reports/${id}`, `/api/reports/${id}/sources`,
  `/api/reports/${id}/triage`, `/api/reports/${id}/triage/history?finding=secret`,
  `/api/reports/${id}/comments`, `/api/reports/${id}/comments/${id}`,
  ...['metadata', 'contents', 'download'].map(part => `/api/bundles/${id}/${part}`),
  '/api/admin/unknown', '/api/github/unknown', '/api/teams/unknown',
]

test('every managed data route rejects anonymous, invalid, expired, revoked, and unapproved sessions before any work', async t => {
  const db = openDb(t), now = Date.now()
  const pending = await signInUser(db, 1, { now })
  const expired = await signInUser(db, 2, { now: now - config.sessionTtlMs })
  const revoked = await signInUser(db, 3, { now })
  const demoted = await signInUser(db, 4, { now, role: 'admin' })
  await endSession(config, db, cookieOf(revoked))
  await db.setUserRole(demoted.userId, 'none')
  for (const session of [pending, demoted]) {
    await db.setUserTokens(session.userId, { accessToken: 'token', refreshToken: 'refresh', expiresAt: 1 })
    await db.createTeam(session.userId, session.userId, now)
    await db.setTeamMember(session.userId, session.userId, { dependencies: true, security: true })
  }
  const guardedDb = new Proxy(db, {
    get(target, name) {
      if (name === 'withRequest') return work => work() // Connection scope itself must not issue SQL.
      if (name === 'sessionWithUser') return target[name]
      return () => assert.fail(`denied request accessed db.${String(name)}`)
    },
  })
  const send = harness(guardedDb, {
    serveStatic: () => assert.fail('managed data fell through to static'),
    next: () => assert.fail('managed data fell through to another server'),
  })
  t.mock.method(globalThis, 'fetch', () => assert.fail('denied request reached GitHub'))
  for (const [name, options, status, error] of [
    ['anonymous', {}, 401, 'unauthenticated'],
    ['forged cookie', { headers: { cookie: 'sid=unknown' } }, 401, 'unauthenticated'],
    ['expired', { session: expired }, 401, 'unauthenticated'],
    ['revoked', { session: revoked }, 401, 'unauthenticated'],
    ['pending approval', { session: pending }, 403, 'forbidden'],
    ['demoted admin', { session: demoted }, 403, 'forbidden'],
  ]) {
    for (const path of dataPaths) {
      for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
        const res = await send(path, { ...options, method })
        assert.deepEqual(res, { status, body: { error } }, `${name}: ${method} ${path}`)
        assert.equal(res.headers['cache-control'], 'no-store')
      }
    }
  }
})

test('only admins can hide and restore teams, with strict input validation and an audit trail', async t => {
  const db = openDb(t), session = await signInUser(db, 1)
  await db.createTeam('team', 'Team', 1)
  await db.setTeamMember('team', session.userId, { dependencies: true, security: true })
  const path = '/api/admin/teams/set-hidden', send = harness(db)
  const request = body => send(path, { method: 'POST', session, body })
  for (const role of ['none', 'view', 'triage', 'manage']) {
    await db.setUserRole(session.userId, role)
    assert.equal((await request({ teamId: 'team', hidden: true })).status, 403, role)
    assert.equal((await db.getTeam('team')).hidden, false)
  }
  await db.setUserRole(session.userId, 'admin')
  assert.equal((await send(path, { method: 'POST', session, csrf: 'bad', body: { teamId: 'team', hidden: true } })).status, 403)
  assert.equal((await send(path, { session })).status, 405)
  for (const body of [null, {}, { teamId: 'team' }, { hidden: true }, { teamId: 1, hidden: true }, { teamId: 'team', hidden: 'true' }, { teamId: 'team', hidden: 1 }]) {
    assert.equal((await request(body)).status, 400)
  }
  assert.equal((await request({ teamId: 'missing', hidden: true })).status, 404)
  for (const hidden of [true, true, false]) {
    assert.equal((await request({ teamId: 'team', hidden })).status, 200)
    assert.equal((await db.getTeam('team')).hidden, hidden)
    assert.equal((await send('/api/teams', { session })).body.teams.length, hidden ? 0 : 1, 'even admins lose the sidebar entry')
    assert.equal((await send('/api/admin/teams', { session })).body.teams[0].hidden, hidden, 'admins can still restore hidden teams')
  }
  const history = await db.listActivity({ page: 1, limit: 100, kind: 'access', query: '', contexts: null })
  assert.deepEqual(history.history.map(row => row.action).toSorted(), ['hid team Team', 'restored team Team'])
})

test('role, team and repository mutations reject admin access lost while the request body is pending', async t => {
  for (const revocation of ['none', 'manage', 'logout', 'expired']) {
    await t.test(revocation, async st => {
      const db = openDb(st), now = Date.now(), target = await signInUser(db, 1, { now })
      await db.selectRepo({ ...repo, repoId: 7 }, now)
      await db.createTeam('team', 'Team', now)
      await db.setTeamRepo('team', 7, 'src')
      await db.setTeamMember('team', target.userId, { dependencies: false, security: false })
      const teams = await db.listTeams()
      const review = await db.repoDependencyReview(7)
      const handler = routesOf(db, { config })
      for (const [path, body] of [
        ['/api/admin/set-role', { userId: target.userId, role: 'admin' }],
        ['/api/admin/teams', { name: 'New team' }],
        ['/api/admin/teams/rename', { teamId: 'team', name: 'Renamed team' }],
        ['/api/admin/teams/set-hidden', { teamId: 'team', hidden: true }],
        ['/api/admin/teams/delete', { teamId: 'team' }],
        ['/api/admin/teams/set-repo', { teamId: 'team', repoId: 7, path: '' }],
        ['/api/admin/teams/remove-repo', { teamId: 'team', repoId: 7 }],
        ['/api/admin/teams/set-member', { teamId: 'team', userId: target.userId, dependencies: true, security: true }],
        ['/api/admin/teams/remove-member', { teamId: 'team', userId: target.userId }],
        ['/api/admin/repositories/dependency-review', { repoId: 7, enabled: true, required: 2, since: null }],
      ]) {
        const session = await signInUser(db, 2, { now, role: 'admin' })
        let bodyRead = false
        // The body is read only after the initial authorization, modeling a
        // client withholding it until an administrator revokes access.
        const res = await ask((req, answer) => handler({ ...req, async *[Symbol.asyncIterator]() {
          bodyRead = true
          if (revocation === 'logout') await endSession(config, db, cookieOf(session))
          else if (revocation === 'expired') st.mock.method(Date, 'now', () => now + config.sessionTtlMs)
          else await db.setUserRole(session.userId, revocation)
          yield* req
        } }, answer), path, { method: 'POST', session, body })
        assert.equal(bodyRead, true, path)
        const signedOut = revocation === 'logout' || revocation === 'expired'
        assert.deepEqual(res, { status: signedOut ? 401 : 403, body: { error: signedOut ? 'unauthenticated' : 'forbidden' } }, path)
        assert.equal((await db.listUsers()).find(user => user.id === target.userId).role, 'none', path)
        assert.deepEqual(await db.listTeams(), teams, path)
        assert.deepEqual(await db.repoDependencyReview(7), review, path)
        st.mock.restoreAll()
      }
    })
  }
})

test('all concurrent signups start with no access; identity updates and re-login cannot restore revoked approval', async t => {
  const db = openDb(t)
  const sessions = await Promise.all(Array.from({ length: 8 }, (_, i) => createSession(config, db, { ...identity(i + 1, `user${i + 1}`), role: 'admin' }, Date.now())))
  assert.deepEqual((await db.listUsers()).map(user => user.role), Array.from({ length: 8 }, () => 'none'))
  const [session] = sessions
  const roleOf = async signedIn => (await readSession(config, db, cookieOf(signedIn), Date.now())).user.role
  await db.setUserRole(session.userId, 'view')
  await signIn(db, 'renamed')
  assert.equal(await roleOf(session), 'view')
  await db.setUserRole(session.userId, 'none')
  for (const signedIn of [session, await signInUser(db, 1)]) assert.equal(await roleOf(signedIn), 'none')
})

test('SQLite recovers the configured sole No access user on login only', async t => {
  await checkInitialAdminRecovery(openDb(t))
})

for (const [name, registered] of [
  ['concurrent SQLite first logins check initial-admin approval atomically', false],
  ['concurrent SQLite recovery and registration check the sole-user condition atomically', true],
]) {
  test(name, async t => {
    for (const ids of [[7, 8, 7], [8, 7, 7]]) {
      const db = openDb(t)
      if (registered) await signInUser(db, 7, { now: 1 })
      await Promise.all(ids.map(githubUserId => signInUser(db, githubUserId, { config: { ...config, initialAdminGithubId: 7 }, now: 2 })))
      assert.deepEqual(Object.fromEntries((await db.listUsers()).map(user => [user.login, user.role])),
        { user7: ids[0] === 7 ? 'admin' : 'none', user8: 'none' })
    }
  })
}

test('login bootstrap, own account status, and CSRF-protected sign-out expose no workspace data', async t => {
  const db = openDb(t), send = harness(db), session = await signInUser(db, 1)
  const login = await send('/api/oauth/github/login')
  assert.equal(login.status, 302)
  assert.equal(new URL(login.headers.location).origin, 'https://github.com')
  assert.equal((await send('/api/oauth/github/callback')).status, 400)
  assert.equal((await send('/api/auth/session')).status, 401)
  assert.equal((await send('/api/config')).status, 200)
  assert.deepEqual((await send('/api/auth/session', { session })).body, {
    user: { id: session.userId, login: 'user1', name: null, role: 'none' }, csrfToken: session.csrfToken,
  })
  assert.equal((await send('/api/auth/logout', { method: 'POST', session, csrf: null })).status, 403)
  assert.equal((await send('/api/auth/logout', { method: 'POST', session })).status, 204)
  assert.equal((await send('/api/auth/session', { session })).status, 401)
})
