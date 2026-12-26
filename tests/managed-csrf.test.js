import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createOriginGate } from '../server-common/origin.ts'
import { readSession } from '../server-managed/session.ts'
import { serverConfig as config } from './_managed-repository.js'
import { ask, cookieOf, openDb, routesOf, signIn } from './_managed-server.js'
import { unread } from './_managed-unread.js'

const host = '127.0.0.1:8765'
const origin = `http://${host}`

// An admin's requests, none's body read, by headers in place of or besides
// those of the app itself.
async function fixture(t, overrides = {}) {
  const db = openDb(t), session = await signIn(db, 'admin', { role: 'admin' })
  const lease = t.mock.fn(work => work())
  db.withRequest = lease
  const handler = unread(routesOf(db, { config, originGate: createOriginGate('127.0.0.1', 'false'), ...overrides }))
  const send = (method, url, headers = {}) => ask(handler, url, { method, headers: { host, cookie: cookieOf(session), 'x-csrf-token': session.csrfToken, ...headers } })
  return { db, session, lease, send }
}

test('managed router rejects foreign origins on every path and method before dispatch or database access', async t => {
  const serveStatic = t.mock.fn(() => { assert.fail('Foreign origin reached static serving') })
  const next = t.mock.fn(() => { assert.fail('Foreign origin reached the next handler') })
  const { db, session, lease, send } = await fixture(t, { serveStatic, next })
  const sessionRead = t.mock.method(db, 'sessionWithUser')
  t.mock.method(globalThis, 'fetch', () => { assert.fail('Foreign origin reached GitHub') })
  const id = '00000000-0000-4000-8000-000000000001'
  const routes = [
    ['GET', '/api/auth/session'], ['GET', '/api/config'],
    ['GET', '/api/admin/users'], ['GET', '/api/teams'],
    ['GET', `/api/avatar/${session.userId}`], ['GET', `/api/reports/${id}`],
    ['HEAD', `/api/reports/${id}/sources`], ['GET', `/api/teams/${id}/feed`],
    ['GET', `/api/bundles/${id}/metadata`], ['HEAD', `/api/bundles/${id}/contents`],
    ['GET', '/api/oauth/github/login'], ['GET', '/api/oauth/github/issues/login'],
    ['GET', '/api/oauth/github/callback?code=code&state=state'],
    ['GET', `/api/shares/${id}`], ['GET', '/api/teams', { 'x-deepview-share': 'share-token' }],
    ['POST', '/api/auth/logout'], ['POST', '/api/reports/query'],
    ['PUT', '/api/admin/teams'], ['PATCH', `/api/teams/${id}/share`],
    ['DELETE', `/api/admin/reports/${id}`], ['OPTIONS', '/api/auth/session'],
    ['GET', '/assets/example.js'], ['GET', '/fallback'],
  ]
  for (const foreignOrigin of ['https://evil.test', `https://${host}`, 'http://127.0.0.1:8766', 'null']) {
    for (const [method, path, headers] of routes) {
      assert.deepEqual(await send(method, path, { ...headers, origin: foreignOrigin }), { status: 403, body: { error: 'origin-denied' } }, `${method} ${path} from ${foreignOrigin}`)
    }
  }
  assert.equal(lease.mock.callCount(), 0, 'denied requests never acquire a database connection')
  assert.equal(sessionRead.mock.callCount(), 0, 'denied reads cannot expose the session or its CSRF token')
  assert.equal(serveStatic.mock.callCount(), 0)
  assert.equal(next.mock.callCount(), 0)
})

test('managed reads allow same-origin and omitted Origin without a CSRF header', async t => {
  const { send, session } = await fixture(t)
  for (const requestOrigin of [undefined, origin]) {
    const headers = { origin: requestOrigin, 'x-csrf-token': undefined }
    const res = await send('GET', '/api/auth/session', headers)
    assert.equal(res.status, 200)
    assert.equal(res.body.csrfToken, session.csrfToken)
    for (const path of ['/api/admin/users', '/api/teams', '/api/config']) assert.equal((await send('GET', path, headers)).status, 200, path)
  }
})

test('managed reads use the configured trust policy for forwarded origins', async t => {
  for (const trustProxy of ['false', 'true']) {
    const { send } = await fixture(t, { originGate: createOriginGate('127.0.0.1', trustProxy) })
    const headers = { origin: 'https://managed.test', 'x-forwarded-host': 'managed.test', 'x-forwarded-proto': 'https' }
    assert.equal((await send('GET', '/api/auth/session', headers)).status, trustProxy === 'true' ? 200 : 403)
    assert.equal((await send('GET', '/api/auth/session', { ...headers, origin: 'https://evil.test' })).status, 403)
  }
})

test('OAuth redirects without Origin still validate state and create a session', async t => {
  const { db, send } = await fixture(t)
  const fetchMock = t.mock.method(globalThis, 'fetch', url => {
    if (String(url) === 'https://github.com/login/oauth/access_token') return Promise.resolve(Response.json({ access_token: 'token' }))
    assert.equal(String(url), 'https://api.github.com/user')
    return Promise.resolve(Response.json({ id: 2, login: 'octocat' }))
  })
  const login = await send('GET', '/api/oauth/github/login')
  assert.equal(login.status, 302)
  const state = new URL(login.headers.location).searchParams.get('state')
  const cookie = cookieOf({ setCookie: login.headers['set-cookie'] })
  assert.deepEqual(await send('GET', '/api/oauth/github/callback?code=code&state=wrong', { cookie }), { status: 400, body: { error: 'invalid-oauth-state' } })
  assert.equal(fetchMock.mock.callCount(), 0)
  const callback = await send('GET', `/api/oauth/github/callback?code=code&state=${state}`, { cookie })
  assert.equal(callback.status, 302)
  const setCookie = callback.headers['set-cookie'].find(value => value.startsWith('sid='))
  const result = await readSession(config, db, cookieOf({ setCookie }), Date.now())
  assert.equal(result.user.login, 'octocat')
})

test('mutations require the current session CSRF token and reject missing or malformed tokens', async t => {
  const { db, session, send } = await fixture(t)
  const other = await signIn(db, 'other', { githubUserId: 2 })
  const token = session.csrfToken
  const differentFirst = `${token[0] === 'A' ? 'B' : 'A'}${token.slice(1)}`
  const differentLast = `${token.slice(0, -1)}${token.at(-1) === 'A' ? 'B' : 'A'}`
  for (const csrf of [undefined, '', differentFirst, differentLast, token.slice(1), `${token}x`, `${token}, ${token}`, 'é'.repeat(token.length), other.csrfToken]) {
    assert.deepEqual(await send('POST', '/api/auth/logout', { origin, 'x-csrf-token': csrf }), { status: 403, body: { error: csrf === undefined ? 'csrf-missing' : 'csrf-mismatch' } })
    assert.ok(await readSession(config, db, cookieOf(session), Date.now()), 'failed CSRF must preserve the session')
  }
  assert.equal((await send('POST', '/api/auth/logout', { origin })).status, 204)
  assert.equal(await readSession(config, db, cookieOf(session), Date.now()), null)
})
