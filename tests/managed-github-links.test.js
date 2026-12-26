// Linked GitHub accounts and the profile page's API: a linked account neither
// signs in nor registers, linking runs GitHub's authorization for the other
// account against the session that asked, and the displayed name and avatar
// may come from any of a user's accounts while the login stays the sign-in one.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createSession, readSession } from '../server-managed/session.ts'
import { OAuthError, handleCallback } from '../server-managed/github-oauth.ts'
import { isLinkOAuthCallback, linkLoginRedirect, linkOAuthCallback } from '../server-managed/github-link-oauth.ts'
import { identity, signInGithub } from './_managed-accounts.js'
import { openDbFile } from './_managed-db-file.js'
import { checkGithubLinks } from './_managed-github-links.js'
import { avatarStore } from './_managed-mutation-safety.js'
import { serverConfig as config } from './_managed-repository.js'
import { ask, cookieOf, openDb, routesOf, signIn } from './_managed-server.js'

// GitHub as the link callback reads it, authorizing `user`.
const github = user => signInGithub({ user, avatar: 'linked-avatar' })

test('linked GitHub accounts: SQLite semantics', async t => {
  await checkGithubLinks(openDb(t))
})

test('SQLite upgrade keeps existing names as the sign-in accounts\' own', async t => {
  const file = await openDbFile(t)
  const user = await file.db.upsertUser(identity(1, 'alice', 'Alice'), 1)
  const db = await file.reopen(legacy => legacy.exec(`ALTER TABLE managed_user DROP COLUMN avatar_link; ALTER TABLE managed_user DROP COLUMN name_link;
    ALTER TABLE managed_user DROP COLUMN github_name; DROP TABLE managed_github_link;`))
  assert.deepEqual(await db.getProfile(user), { login: 'alice', name: 'Alice', githubName: 'Alice', nameAccount: null, avatarAccount: null, accounts: [] })
  assert.equal(await db.upsertUser(identity(1, 'alice', 'Alice R'), 2), user)
  assert.equal((await db.getProfile(user)).name, 'Alice R', 'no name was chosen, so sign-in still renames')
})

test('sign-in refuses a linked account without creating a user', async t => {
  const db = openDb(t)
  const alice = await signIn(db, 'alice', { role: 'view' })
  const { session } = await readSession(config, db, cookieOf(alice), Date.now())
  await db.linkGithubAccount(session.id, identity(2, 'alice-work'), Date.now())
  const login = handleCallback(new URLSearchParams({ code: 'code', state: 'state' }), 'dvstate=state',
    { config: { ...config, initialAdminGithubId: 2 }, db, fetchImpl: github({ id: 2, login: 'alice-work' }) })
  await assert.rejects(login, error => error instanceof OAuthError && error.status === 403 && error.message === 'github-account-linked')
  assert.equal(await createSession(config, db, identity(2, 'alice-work'), Date.now()), null)
  assert.deepEqual((await db.listUsers()).map(user => user.login), ['alice'])
})

test('link authorization asks for GitHub\'s account picker and lands on the profile, bound to the session that asked', async t => {
  const db = openDb(t)
  const alice = await signIn(db, 'alice', { role: 'view', now: 1000 })
  const { session } = await readSession(config, db, cookieOf(alice), 1000)
  const now = 2000, redirect = linkLoginRedirect(config, session, now)
  const url = new URL(redirect.location)
  assert.equal(url.origin + url.pathname, 'https://github.com/login/oauth/authorize')
  const { state, ...params } = Object.fromEntries(url.searchParams)
  assert.deepEqual(params, { client_id: config.githubClientId, redirect_uri: config.oauthCallbackUrl, allow_signup: 'false', prompt: 'select_account' }, 'no scope asked for')
  assert.match(redirect.setCookie, /^dvlinkstate=[\w-]+\.[\w-]+\.2000;/u)
  const cookie = cookieOf(redirect)
  const query = new URLSearchParams({ code: 'code', state })
  assert.equal(isLinkOAuthCallback(config, query, cookie), true)
  assert.equal(isLinkOAuthCallback(config, new URLSearchParams({ code: 'code', state: 'other' }), cookie), false)

  const work = { id: 2, login: 'alice-work', name: 'Alice at Work', avatar_url: 'https://avatars.githubusercontent.com/u/2' }
  const refused = async (args, error) => {
    const result = await linkOAuthCallback(config, db, ...args)
    assert.equal(result.location, `/my/profile?link-error=${error}`)
    assert.match(result.setCookie, /^dvlinkstate=;.*Max-Age=0/u)
    assert.equal(result.linked, null)
  }
  const options = { fetchImpl: github(work), now }
  await refused([{ ...session, id: 'another' }, query, cookie, options], 'invalid-oauth-state')
  await refused([session, query, cookie, { ...options, now: now + 600_001 }], 'invalid-oauth-state')
  await refused([session, query, 'dvlinkstate=forged.state.2000', options], 'invalid-oauth-state')
  await refused([session, new URLSearchParams({ error: 'access_denied', state }), cookie, options], 'github-authorization-declined')
  await refused([session, query, cookie, { ...options, fetchImpl: github({ id: 1, login: 'alice' }) }], 'github-account-own')
  assert.deepEqual((await db.getProfile(alice.userId)).accounts, [])

  const avatars = avatarStore()
  const linked = await linkOAuthCallback(config, db, session, query, cookie, { ...options, avatarStore: avatars })
  assert.deepEqual({ ...linked, setCookie: undefined }, { location: '/my/profile', linked: 'alice-work', setCookie: undefined })
  const [account] = (await db.getProfile(alice.userId)).accounts
  assert.deepEqual(account, { id: account.id, githubId: 2, login: 'alice-work', name: 'Alice at Work', linkedAt: now })
  assert.equal(avatars.map.get(account.id).bytes.toString(), 'linked-avatar', 'its avatar is cached under the link')
  assert.equal(await db.getUserTokens(alice.userId), null, 'the linked account\'s token is never kept')
  const again = await linkOAuthCallback(config, db, session, query, cookie, { ...options, fetchImpl: github({ ...work, name: 'Renamed' }) })
  assert.equal(again.linked, null, 'linking it again only refreshes it')
  assert.equal((await db.getProfile(alice.userId)).accounts[0].name, 'Renamed')
})

test('profile routes: workspace access, CSRF, read-only views, avatar choice and unlinking', async t => {
  const avatars = avatarStore(), db = openDb(t)
  const handler = routesOf(db, { config, avatarStore: avatars })
  const send = (method, url, options) => ask(handler, url, { method, ...options })
  const alice = await createSession(config, db, identity(1, 'alice', 'Alice'), Date.now())
  await db.setUserRole(alice.userId, 'view')
  const pending = await signIn(db, 'pending', { githubUserId: 2 })
  const bob = await signIn(db, 'bob', { githubUserId: 3, role: 'admin' })
  const cookies = (...sessions) => ({ cookie: sessions.map(cookieOf).join('; ') })
  const cookieSet = answer => ({ setCookie: answer.headers['set-cookie'] })
  await avatars.put(alice.userId, 'image/png', Buffer.from('own-avatar'))

  // Starting a link needs workspace access, and never runs in a view.
  assert.equal((await send('GET', '/api/oauth/github/link')).status, 401)
  assert.equal((await send('GET', '/api/oauth/github/link', { session: pending })).status, 403)
  const start = await send('GET', '/api/oauth/github/link', { session: alice })
  assert.equal(start.status, 302)
  assert.equal(new URL(start.headers.location).searchParams.get('prompt'), 'select_account')
  const viewAs = await send('POST', '/api/auth/view-as', { session: bob, body: { userId: alice.userId } })
  assert.equal(viewAs.status, 204)
  const viewing = { headers: cookies(bob, cookieSet(viewAs)), csrf: bob.csrfToken }
  assert.deepEqual((await send('GET', '/api/oauth/github/link', viewing)).body, { error: 'view-only' })

  // GitHub returns to the shared callback; the state cookie routes it here.
  const state = new URL(start.headers.location).searchParams.get('state')
  const callback = `/api/oauth/github/callback?${new URLSearchParams({ code: 'code', state })}`
  const linking = { headers: cookies(alice, cookieSet(start)) }
  t.mock.method(globalThis, 'fetch', github({ id: 4, login: 'alice-work', name: 'Alice at Work', avatar_url: 'https://avatars.githubusercontent.com/u/4' }))
  assert.deepEqual((await send('GET', callback, { headers: cookies(bob, cookieSet(viewAs), cookieSet(start)) })).body, { error: 'view-only' })
  const landed = await send('GET', callback, linking)
  assert.equal(landed.status, 302)
  assert.equal(landed.headers.location, '/my/profile')
  assert.match(landed.headers['set-cookie'], /^dvlinkstate=;/u)
  assert.equal((await send('GET', callback, linking)).headers.location, '/my/profile', 'a replayed state refreshes the same link')
  assert.notEqual((await db.listUsers()).find(user => user.id === alice.userId).lastActivityAt, null, 'linking is recorded as access activity')

  assert.equal((await send('GET', '/api/auth/profile')).status, 401)
  assert.equal((await send('GET', '/api/auth/profile', { session: pending })).status, 403)
  const { profile } = (await send('GET', '/api/auth/profile', { session: alice })).body
  const [work] = profile.accounts
  assert.deepEqual(profile, { login: 'alice', name: 'Alice', githubName: 'Alice', nameAccount: null, avatarAccount: null,
    accounts: [{ id: work.id, githubId: 4, login: 'alice-work', name: 'Alice at Work', linkedAt: work.linkedAt }] })
  assert.deepEqual((await send('GET', '/api/auth/profile', viewing)).body.profile, profile, 'an admin\'s view reads it')

  // Choices: CSRF, a body naming linked accounts, never through a view.
  const choose = body => send('POST', '/api/auth/profile', { session: alice, body })
  assert.equal((await send('POST', '/api/auth/profile', { session: alice, csrf: null, body: { name: work.id } })).status, 403)
  assert.equal((await send('POST', '/api/auth/profile', { ...viewing, body: { name: work.id } })).status, 403)
  for (const body of [{}, null, [], { name: 'not-an-id' }, { avatar: 3 }]) assert.equal((await choose(body)).status, 400)
  assert.deepEqual((await choose({ name: '00000000-0000-4000-8000-000000000000' })).body, { error: 'no-account' })
  const chosen = (await choose({ name: work.id, avatar: work.id })).body.profile
  assert.deepEqual([chosen.name, chosen.nameAccount, chosen.avatarAccount], ['Alice at Work', work.id, work.id])
  assert.deepEqual((await send('GET', '/api/auth/session', { session: alice })).body.user,
    { id: alice.userId, login: 'alice', name: 'Alice at Work', role: 'view' }, 'the session shows the chosen name, the sign-in login')

  // A user's avatar is the chosen one; `own` is the sign-in account's.
  const avatar = async path => (await send('GET', path, { session: bob })).body
  assert.equal(await avatar(`/api/avatar/${alice.userId}`), 'linked-avatar')
  assert.equal(await avatar(`/api/avatar/${alice.userId}?own`), 'own-avatar')
  assert.equal(await avatar(`/api/avatar/${work.id}`), 'linked-avatar')
  await avatars.delete(work.id)
  assert.equal(await avatar(`/api/avatar/${alice.userId}`), 'own-avatar', 'one not cached falls back to the sign-in account\'s')

  // Unlinking: CSRF, only one's own, never in a view; what it gave reverts.
  const unlink = `/api/auth/profile/accounts/${work.id}`
  assert.equal((await send('DELETE', unlink, { session: alice, csrf: null })).status, 403)
  assert.equal((await send('DELETE', unlink, viewing)).status, 403)
  assert.equal((await send('DELETE', unlink, { session: bob })).status, 404)
  assert.equal((await send('POST', unlink, { session: alice })).status, 405)
  await avatars.put(work.id, 'image/png', Buffer.from('linked-avatar'))
  const unlinked = await send('DELETE', unlink, { session: alice })
  assert.equal(unlinked.status, 200)
  assert.deepEqual(unlinked.body.profile, { login: 'alice', name: 'Alice', githubName: 'Alice', nameAccount: null, avatarAccount: null, accounts: [] })
  assert.equal(avatars.map.has(work.id), false, 'its cached avatar goes with it')
  assert.equal((await send('DELETE', unlink, { session: alice })).status, 404)
  assert.ok(await db.upsertUser(identity(4, 'alice-work'), Date.now()), 'it may register again')
})
