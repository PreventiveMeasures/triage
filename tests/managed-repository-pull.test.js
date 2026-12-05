import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openSqliteManagedDb } from '../server-managed/db.ts'
import { createManagedRequestHandler } from '../server-managed/http.ts'
import { createSession } from '../server-managed/session.ts'

const baseConfig = { sessionCookieName: 'sid', cookieSecure: false, sessionTtlMs: 2 * 24 * 60 * 60_000 }
const repo = { repoId: 1, fullName: 'org/repo', private: false, installationId: null, defaultBranch: 'main', htmlUrl: '', addedBy: null }
const publicMetadata = { id: 1, full_name: 'org/repo', private: false, visibility: 'public', default_branch: 'main' }
const userTokens = { accessToken: 'login-token', refreshToken: null, expiresAt: null }
const BASE = 'b'.repeat(40), HEAD = 'c'.repeat(40), MERGE_BASE = 'a'.repeat(40)

// A pull request as GitHub's REST API answers it.
const pull = (fields = {}) => ({
  number: 7, title: 'Read Yarn 4 lockfiles', state: 'open', merged: false, draft: false, user: { login: 'octo', id: 2 },
  created_at: '2026-11-01T00:00:00Z', merged_at: null, closed_at: null, additions: 532, deletions: 104, changed_files: 17, commits: 3,
  base: { ref: 'main', sha: BASE, repo: { full_name: 'org/repo' } }, head: { ref: 'yarn-4', label: 'org:yarn-4', sha: HEAD, repo: { full_name: 'org/repo' } },
  ...fields,
})

// GitHub, as the reader and the endpoint read it: `asked` the paths and
// queries of what the endpoint asked, `pulls` its pull requests by number.
function github(t, pulls = null) {
  const answered = pulls ?? { 7: pull() }
  const asked = []
  t.mock.method(globalThis, 'fetch', input => {
    const url = new URL(typeof input === 'string' ? input : input.url)
    if (url.pathname === '/repos/org/repo') return Promise.resolve(Response.json(publicMetadata))
    asked.push(`${url.pathname}${url.search}`)
    const number = /^\/repos\/org\/repo\/pulls\/(\d+)$/u.exec(url.pathname)?.[1]
    if (number && answered[number]) return Promise.resolve(Response.json(answered[number]))
    if (url.pathname.startsWith('/repos/org/repo/compare/')) return Promise.resolve(Response.json({ merge_base_commit: { sha: MERGE_BASE }, commits: [], status: 'ahead' }))
    return Promise.resolve(Response.json({ message: 'Not Found' }, { status: 404 }))
  })
  return asked
}

// The endpoint over a database of its own, read by a reader of `role`, a
// member whose team's grant reaches `grant`.
async function fixture(t, { role = 'admin', tokens = userTokens, grant = '' } = {}) {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const session = await createSession(baseConfig, db, { githubUserId: 1, login: 'reader', name: null, avatarUrl: null }, Date.now())
  await db.setUserRole(session.userId, role)
  await db.selectRepo(repo, Date.now())
  if (tokens) await db.setUserTokens(session.userId, tokens)
  await db.createTeam('team', 'Team', Date.now())
  await db.setTeamRepo('team', 1, grant)
  await db.setTeamMember('team', session.userId, { dependencies: true, security: true })
  const handler = createManagedRequestHandler({ config: baseConfig, db, originGate: { isOriginAllowed: () => true }, isShuttingDown: () => false, track() {} })
  return async query => {
    const res = { status: 0, body: '', headers: {}, writeHead(status, headers) { this.status = status; this.headers = headers }, end(body) { this.body = body } }
    await handler({ method: 'GET', url: `/api/admin/repositories/pull?${new URLSearchParams(query)}`, headers: { cookie: session.setCookie.split(';')[0] } }, res)
    return { status: res.status, body: JSON.parse(res.body) }
  }
}

test('a pull request reads between its merge base and its head, as GitHub’s Files changed does', async t => {
  const request = await fixture(t)
  const asked = github(t)
  const { status, body } = await request({ repoId: '1', number: '7' })
  assert.equal(status, 200)
  const { users: _users, ...told } = body
  assert.deepEqual(told, {
    number: 7, repo: 'org/repo', title: 'Read Yarn 4 lockfiles', author: 'octo', authorId: 2, state: 'open', draft: false,
    createdAt: Date.parse('2026-11-01T00:00:00Z'), mergedAt: null, closedAt: null, base: 'main', head: 'yarn-4', fork: false,
    baseCommit: MERGE_BASE, headCommit: HEAD, additions: 532, deletions: 104, files: 17, commits: 3,
  })
  // Its merge base past the first page of the comparison, which lists its files.
  assert.deepEqual(asked, ['/repos/org/repo/pulls/7', `/repos/org/repo/compare/${BASE}...${HEAD}?per_page=1&page=2`])
})

test('a pull request merged, or from a fork, is told so, its fork’s branch named as GitHub names it', async t => {
  const request = await fixture(t)
  github(t, {
    8: pull({ number: 8, state: 'closed', merged: true, merged_at: '2026-11-03T00:00:00Z', closed_at: '2026-11-03T00:00:00Z' }),
    9: pull({ number: 9, draft: true, head: { ref: 'fix', label: 'someone:fix', sha: HEAD, repo: { full_name: 'someone/repo' } } }),
    10: pull({ number: 10, state: 'closed', head: { ref: 'gone', label: 'ghost:gone', sha: HEAD, repo: null } }),
  })
  const merged = (await request({ repoId: '1', number: '8' })).body
  assert.equal(merged.state, 'merged')
  assert.equal(merged.mergedAt, Date.parse('2026-11-03T00:00:00Z'))
  const fork = (await request({ repoId: '1', number: '9' })).body
  assert.deepEqual([fork.state, fork.draft, fork.head, fork.fork], ['open', true, 'someone:fix', true])
  const deleted = (await request({ repoId: '1', number: '10' })).body
  assert.deepEqual([deleted.state, deleted.head, deleted.fork, deleted.headCommit], ['closed', 'ghost:gone', true, HEAD])
})

test('a pull request is refused where GitHub has none, names another repository’s, or the number is none', async t => {
  const request = await fixture(t)
  github(t, { 11: pull({ number: 11, base: { ref: 'main', sha: BASE, repo: { full_name: 'other/repo' } } }) })
  assert.deepEqual(await request({ repoId: '1', number: '404' }), { status: 404, body: { error: 'github-not-found' } })
  assert.deepEqual(await request({ repoId: '1', number: '11' }), { status: 502, body: { error: 'github-malformed' } })
  for (const number of ['0', '-1', 'x', '2147483648']) assert.equal((await request({ repoId: '1', number })).status, 400, number)
  assert.equal((await request({ repoId: 'x', number: '7' })).status, 400)
})

test('a pull request needs a grant reaching the whole repository, and a GitHub sign-in', async t => {
  github(t)
  const partial = await fixture(t, { role: 'view', grant: 'src/allowed' })
  assert.deepEqual(await partial({ repoId: '1', number: '7' }), { status: 404, body: { error: 'no-directory' } })
  const whole = await fixture(t, { role: 'view' })
  assert.equal((await whole({ repoId: '1', number: '7' })).status, 200)
  const anonymous = await fixture(t, { tokens: null })
  assert.deepEqual(await anonymous({ repoId: '1', number: '7' }), { status: 403, body: { error: 'github-token-required' } })
})
