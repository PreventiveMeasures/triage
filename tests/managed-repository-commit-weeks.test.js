// The weekly commit counts drawn as a sparkline on a team's Repositories tab (server-managed/commit-weeks.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openSqliteManagedDb } from '../server-managed/db.ts'
import { createManagedRequestHandler } from '../server-managed/http.ts'
import { pulseSince } from '../server-managed/repository-pulse.ts'
import { createSession } from '../server-managed/session.ts'

const config = { sessionCookieName: 'sid', cookieSecure: false, sessionTtlMs: 60_000 }
const repo = { repoId: 1, fullName: 'org/repo', private: false, installationId: null, defaultBranch: 'main', htmlUrl: '', addedBy: null }
const publicMetadata = { id: 1, full_name: 'org/repo', private: false, visibility: 'public', default_branch: 'main' }
const WEEK_MS = 7 * 24 * 60 * 60_000
const stamped = { repository: { pushedAt: '2026-10-02T10:00:00Z', defaultBranchRef: { name: 'main' }, heads: { totalCount: 1 }, tags: { totalCount: 0 },
  pullRequests: { totalCount: 0, nodes: [] }, issues: { totalCount: 0, nodes: [] } } }

// GitHub counting `count(week since, path)` commits a week, `null` for an empty repository; `asked` its count queries.
function github(t, count) {
  const asked = []
  t.mock.method(globalThis, 'fetch', (input, options = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url)
    if (url.pathname === '/repos/org/repo') return Promise.resolve(Response.json(publicMetadata))
    if (url.pathname !== '/graphql') return Promise.resolve(Response.json({ message: 'Not Found' }, { status: 404 }))
    const { query, variables } = JSON.parse(options.body)
    if (query.includes('pushedAt')) return Promise.resolve(Response.json({ data: stamped }))
    asked.push({ query, variables })
    const weeks = Object.keys(variables).filter(name => /^s\d+$/u.test(name))
    const target = count(0, null) === null ? null
      : Object.fromEntries(weeks.map(name => [`w${name.slice(1)}`, { totalCount: count(Date.parse(variables[name]), variables.path ?? '') }]))
    return Promise.resolve(Response.json({ data: { repository: { defaultBranchRef: target && { target } } } }))
  })
  return asked
}

async function fixture(t, { path = 'src/allowed' } = {}) {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const session = await createSession(config, db, { githubUserId: 1, login: 'member', name: null, avatarUrl: null }, Date.now())
  await db.setUserRole(session.userId, 'view')
  await db.setUserTokens(session.userId, { accessToken: 'login-token', refreshToken: null, expiresAt: null })
  await db.selectRepo(repo, Date.now())
  await db.createTeam('team', 'Team', Date.now())
  await db.setTeamRepo('team', 1, path)
  await db.setTeamMember('team', session.userId, { dependencies: false, security: false })
  const handler = createManagedRequestHandler({ config, db, originGate: { isOriginAllowed: () => true }, isShuttingDown: () => false, track() {} })
  const get = async url => {
    const res = { status: 0, body: '', headers: {}, writeHead(status, headers) { this.status = status; this.headers = headers }, end(body) { this.body = body } }
    await handler({ method: 'GET', url, headers: { cookie: session.setCookie.split(';')[0] } }, res)
    return { status: res.status, body: JSON.parse(res.body) }
  }
  return Object.assign(query => get(`/api/admin/repositories/commit-weeks?${new URLSearchParams(query)}`), {
    repos: async () => (await get('/api/teams')).body.teams[0].repos,
  })
}

test('a path’s commits a week over the past year, its weeks the Pulse tab’s', async t => {
  const request = await fixture(t)
  const since = pulseSince(52, Date.now())
  const asked = github(t, (start, path) => path === 'src/allowed' ? (start - since) / WEEK_MS : 0)
  const { status, body } = await request({ repoId: '1', path: 'src/allowed' })
  assert.equal(status, 200)
  assert.deepEqual(body.weeks, { since, counts: Array.from({ length: 52 }, (_, week) => week) })
  assert.equal(body.kept, false)
  assert.equal(asked.length, 4, 'in four queries of 13 weeks')
  assert.ok(asked.every(({ query }) => /history\(first: 1, since: \$s0, until: \$u0, path: \$path\) \{ totalCount \}/u.test(query)))
  assert.equal(asked[0].variables.u0, new Date(since + WEEK_MS - 1000).toISOString(), 'a week ends before the next begins')
})

test('the whole repository counts without a path; an empty one has no weeks', async t => {
  const request = await fixture(t, { path: '' })
  const asked = github(t, () => 2)
  assert.deepEqual((await request({ repoId: '1', path: '' })).body.weeks.counts, Array.from({ length: 52 }, () => 2))
  assert.ok(asked.every(({ query, variables }) => !query.includes('$path') && !('path' in variables)))

  const empty = await fixture(t, { path: '' })
  github(t, () => null)
  assert.equal((await empty({ repoId: '1', path: '' })).body.weeks, null)
})

test('a directory the grants reach only part of tells no weeks', async t => {
  const request = await fixture(t)
  const asked = github(t, () => 1)
  assert.equal((await request({ repoId: '1', path: '' })).status, 404)
  assert.deepEqual(asked, [])
})

test('kept weeks answer at once, and the catalog comes with those its reader was told', async t => {
  const request = await fixture(t)
  let busy = 1
  github(t, () => busy)
  assert.deepEqual(await request.repos(), [{ repoId: 1, fullName: 'org/repo', path: 'src/allowed' }], 'none told yet')
  await request({ repoId: '1', path: 'src/allowed' })
  busy = 3
  const kept = await request({ repoId: '1', path: 'src/allowed' })
  assert.equal(kept.body.kept, true)
  assert.deepEqual(kept.body.weeks.counts, Array.from({ length: 52 }, () => 1))
  assert.deepEqual((await request.repos())[0].commitWeeks.counts, Array.from({ length: 52 }, () => 1))
  assert.equal((await request.repos())[0].lastCommit, undefined, 'its last commit is told apart')
})
