// Team icons: an admin chooses, for each team, the avatar of a GitHub
// organization owning one of its repositories (never a user's account), or
// none, the default icon; the team's members, and admins, are served it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openSqliteManagedDb } from '../server-managed/db.ts'
import { createSession } from '../server-managed/session.ts'
import { createManagedRequestHandler } from '../server-managed/http.ts'
import { checkTeamIcons } from './_managed-team-icons.js'
import { config, memoryStore } from './_managed-mutation-safety.js'

const ACME = 3_000_000_001
const ACME_KEY = '00000000-0000-0000-0002-003000000001'
const identity = (id, login) => ({ githubUserId: id, login, name: null, avatarUrl: null })
const cookieOf = session => session.setCookie.split(';', 1)[0]

function avatarStore() {
  const map = new Map()
  return { map,
    put(id, contentType, bytes) { map.set(id, { contentType, bytes }); return Promise.resolve() },
    get(id) { return Promise.resolve(map.get(id) ?? null) },
    delete(id) { map.delete(id); return Promise.resolve() } }
}

// GitHub as the icon reads it: each repository's owner, a failure for
// broken/repo, and the organizations' avatars; `asked` the URLs, in order.
function github(asked) {
  const repos = {
    'acme/app': { id: 1, full_name: 'acme/app', owner: { id: ACME, login: 'Acme', type: 'Organization' } },
    'acme/lib': { id: 2, full_name: 'acme/lib', owner: { id: ACME, login: 'Acme', type: 'Organization' } },
    'mona/dotfiles': { id: 3, full_name: 'mona/dotfiles', owner: { id: 42, login: 'mona', type: 'User' } },
    'other/tool': { id: 5, full_name: 'other/tool', owner: { id: 77, login: 'other', type: 'Organization' } },
  }
  return (url) => {
    const u = String(url)
    asked.push(u)
    const repo = /^https:\/\/api\.github\.com\/repos\/(.+)$/u.exec(u)?.[1]
    if (repo && repos[repo]) return Promise.resolve(Response.json(repos[repo]))
    if (repo === 'broken/repo') return Promise.resolve(Response.json({ message: 'Server Error' }, { status: 500 }))
    if (u === `https://avatars.githubusercontent.com/u/${ACME}`) return Promise.resolve(new Response('acme-avatar', { headers: { 'content-type': 'image/png' } }))
    return Promise.resolve(Response.json({ message: 'Not Found' }, { status: 404 }))
  }
}

function routes(db, avatars) {
  const handler = createManagedRequestHandler({ config, db, avatarStore: avatars, reportStore: memoryStore(), bundleStore: memoryStore(),
    originGate: { isOriginAllowed: () => true }, isShuttingDown: () => false, track() {} })
  return async (method, url, { session, csrf = session?.csrfToken, body } = {}) => {
    const req = { method, url, headers: { ...session ? { cookie: cookieOf(session) } : {}, ...csrf ? { 'x-csrf-token': csrf } : {} },
      async *[Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(JSON.stringify(body)) } }
    const res = { status: 0, headers: {}, body: Buffer.alloc(0), headersSent: false,
      writeHead(status, headers = {}) { this.status = status; this.headers = headers; this.headersSent = true; return this },
      write(chunk) { this.body = Buffer.concat([this.body, Buffer.from(chunk)]); return true },
      end(chunk) { if (chunk != null) this.write(chunk) } }
    await handler(req, res)
    return { status: res.status, headers: res.headers, body: res.body, json: () => JSON.parse(res.body.toString()) }
  }
}

async function setup(t) {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const now = Date.now()
  const [admin, member, outsider] = await Promise.all([identity(1, 'admin'), identity(2, 'member'), identity(3, 'outsider')]
    .map(user => createSession(config, db, user, now)))
  await db.setUserRole(admin.userId, 'admin')
  for (const user of [member, outsider]) await db.setUserRole(user.userId, 'view')
  const repos = ['acme/app', 'acme/lib', 'mona/dotfiles', 'broken/repo', 'other/tool']
  for (const [index, fullName] of repos.entries()) {
    await db.selectRepo({ repoId: index + 1, fullName, private: false, installationId: null, defaultBranch: 'main', htmlUrl: '', addedBy: admin.userId }, now)
  }
  await db.createTeam('team', 'Team', now)
  for (const repoId of [1, 2, 3, 4]) await db.setTeamRepo('team', repoId, repoId === 2 ? 'src' : null)
  await db.setTeamMember('team', member.userId, { dependencies: false, security: false })
  await db.createTeam('empty', 'Empty', now)
  const asked = []
  t.mock.method(globalThis, 'fetch', github(asked))
  // broken/repo's failure, told the operator.
  t.mock.method(console, 'warn', () => {})
  const avatars = avatarStore()
  return { db, admin, member, outsider, asked, avatars, send: routes(db, avatars) }
}

const access = async db => (await db.listActivity({ page: 1, limit: 100, kind: 'access', query: '', contexts: null })).history.map(entry => entry.action)

test('team icons: SQLite semantics', async t => {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  await checkTeamIcons(db)
})

test('SQLite adds team icons to existing teams as none chosen', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'managed-team-icons-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'managed.sqlite')
  let db = openSqliteManagedDb(path)
  await db.createTeam('team', 'Team', 1)
  await db.close()
  const legacy = new DatabaseSync(path)
  legacy.exec('ALTER TABLE managed_team DROP COLUMN icon_github_id; ALTER TABLE managed_team DROP COLUMN icon_login;')
  legacy.close()
  db = openSqliteManagedDb(path)
  t.after(() => db.close())
  assert.deepEqual(await db.getTeam('team'), { id: 'team', slug: 'team', name: 'Team', hidden: false })
  assert.equal(await db.setTeamIcon('team', { id: 9, login: 'org' }, 2), true)
  assert.deepEqual((await db.getTeam('team')).icon, { id: 9, login: 'org' })
})

test('the icon choices are the organizations owning a team\'s repositories, as GitHub tells them, for admins alone', async t => {
  const { admin, member, asked, send } = await setup(t)
  const listed = await send('GET', '/api/admin/teams/icons?teamId=team', { session: admin })
  assert.equal(listed.status, 200)
  assert.deepEqual(listed.json(), { organizations: [{ id: ACME, login: 'Acme' }], unchecked: ['broken'], icon: null },
    'a user\'s account is no choice, and an owner GitHub fails to tell of is unchecked')
  assert.deepEqual(asked.filter(url => url.includes('/repos/')).toSorted(), [
    'https://api.github.com/repos/acme/app', 'https://api.github.com/repos/broken/repo', 'https://api.github.com/repos/mona/dotfiles',
  ], 'each owner asked about once, through a repository of the team')
  assert.deepEqual((await send('GET', '/api/admin/teams/icons?teamId=empty', { session: admin })).json(), { organizations: [], unchecked: [], icon: null })
  assert.equal((await send('GET', '/api/admin/teams/icons?teamId=missing', { session: admin })).status, 404)
  assert.equal((await send('GET', '/api/admin/teams/icons', { session: admin })).status, 400)
  assert.equal((await send('GET', '/api/admin/teams/icons?teamId=team', { session: member })).status, 403)
  assert.equal((await send('POST', '/api/admin/teams/icons?teamId=team', { session: admin })).status, 405)
})

test('an admin sets a team\'s icon to one of those organizations, or back to none; members are served its avatar', async t => {
  const { db, admin, member, outsider, asked, avatars, send } = await setup(t)
  const set = (organization, options) => send('POST', '/api/admin/teams/set-icon', { session: admin, ...options, body: { teamId: 'team', organization } })

  for (const organization of [undefined, 7, '', 'bad/name', 'a'.repeat(40), 'dependabot[bot]']) {
    assert.deepEqual((await set(organization)).json(), { error: 'bad-request' }, String(organization))
  }
  assert.equal((await send('POST', '/api/admin/teams/set-icon', { session: admin, body: { teamId: 'missing', organization: 'acme' } })).status, 404)
  assert.equal((await set('acme', { session: member })).status, 403)
  assert.equal((await set('acme', { session: admin, csrf: 'wrong' })).status, 403)
  assert.deepEqual((await set('mona')).json(), { error: 'not-team-organization' }, 'a user\'s account')
  assert.deepEqual((await set('other')).json(), { error: 'not-team-organization' }, 'an organization owning none of the team\'s repositories')
  assert.equal(asked.some(url => url.endsWith('/repos/other/tool')), false)
  const broken = await set('broken')
  assert.equal(broken.status, 502)
  assert.deepEqual(broken.json(), { error: 'github-unavailable' })
  assert.equal('icon' in await db.getTeam('team'), false, 'nothing set by a refusal')
  assert.equal(avatars.map.size, 0)

  const chosen = await set('ACME')
  assert.equal(chosen.status, 200)
  assert.deepEqual(chosen.json(), { ok: true, icon: { id: ACME, login: 'Acme' } }, 'its login as GitHub tells it')
  assert.equal(avatars.map.get(ACME_KEY)?.bytes.toString(), 'acme-avatar', 'its avatar fetched as it is chosen')
  assert.deepEqual((await send('GET', '/api/teams', { session: member })).json().teams[0].icon, { id: ACME, login: 'Acme' })
  assert.deepEqual((await send('GET', '/api/admin/teams/icons?teamId=team', { session: admin })).json().icon, { id: ACME, login: 'Acme' })

  for (const [session, status] of [[member, 200], [admin, 200], [outsider, 404]]) {
    const avatar = await send('GET', `/api/avatar/org-${ACME}`, { session })
    assert.equal(avatar.status, status)
    if (status === 200) {
      assert.equal(avatar.body.toString(), 'acme-avatar')
      assert.equal(avatar.headers['content-type'], 'image/png')
    }
  }
  assert.equal((await send('GET', `/api/avatar/${ACME_KEY}`, { session: member })).status, 404, 'its key is served by its own path alone')
  assert.equal((await send('GET', `/api/avatar/org-${ACME}`)).status, 401)

  // One no longer kept is fetched again as it is served.
  avatars.map.clear()
  const fetched = asked.length
  assert.equal((await send('GET', `/api/avatar/org-${ACME}`, { session: member })).status, 200)
  assert.deepEqual(asked.slice(fetched), [`https://avatars.githubusercontent.com/u/${ACME}`])
  // Set again, the same: no history, the avatar fetched anew.
  assert.equal((await set('acme')).status, 200)

  const reset = await set(null)
  assert.deepEqual(reset.json(), { ok: true, icon: null })
  assert.equal('icon' in (await send('GET', '/api/teams', { session: member })).json().teams[0], false)
  assert.equal((await send('GET', `/api/avatar/org-${ACME}`, { session: member })).status, 404)
  assert.deepEqual((await access(db)).filter(action => action.includes('icon')), ['reset team Team\'s icon', 'set team Team\'s icon to Acme'])
  assert.deepEqual((await send('POST', '/api/admin/teams/set-icon', { session: admin, body: { teamId: 'empty', organization: null } })).json(),
    { ok: true, icon: null }, 'any team may be reset')
})
