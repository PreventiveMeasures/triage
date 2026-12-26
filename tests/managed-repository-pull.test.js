import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mockGithub, userTokens } from './_managed-repository.js'
import { repositoryRoute } from './_managed-repository-routes.js'

const BASE = 'b'.repeat(40), HEAD = 'c'.repeat(40), MERGE_BASE = 'a'.repeat(40)

// A pull request as GitHub's REST API answers it.
const pull = (fields = {}) => ({
  number: 7, title: 'Read Yarn 4 lockfiles', state: 'open', merged: false, draft: false, user: { login: 'octo', id: 2 },
  created_at: '2026-11-01T00:00:00Z', merged_at: null, closed_at: null, additions: 532, deletions: 104, changed_files: 17, commits: 3,
  base: { ref: 'main', sha: BASE, repo: { full_name: 'org/repo' } }, head: { ref: 'yarn-4', label: 'org:yarn-4', sha: HEAD, repo: { full_name: 'org/repo' } },
  ...fields,
})

// GitHub, with `pulls` its pull requests by number: the paths and queries of
// what the endpoint asked.
function github(t, pulls) {
  const asked = []
  mockGithub(t, ({ pathname, search }) => {
    if (pathname === '/repos/org/repo') return null
    asked.push(`${pathname}${search}`)
    if (pathname.startsWith('/repos/org/repo/compare/')) return { merge_base_commit: { sha: MERGE_BASE }, commits: [], status: 'ahead' }
    return pulls[/^\/repos\/org\/repo\/pulls\/(\d+)$/u.exec(pathname)?.[1]]
  })
  return asked
}

const fixture = (t, options) => repositoryRoute(t, 'pull', { tokens: userTokens, path: '', ...options })

test('a pull request reads between its merge base and its head, as GitHub’s Files changed does', async t => {
  const request = await fixture(t)
  const asked = github(t, { 7: pull() })
  const { status, body } = await request({ repoId: '1', number: '7' })
  assert.equal(status, 200)
  const { users: _users, ...told } = body
  assert.deepEqual(told, {
    number: 7, repo: 'org/repo', title: 'Read Yarn 4 lockfiles', author: 'octo', authorId: 2, state: 'open', draft: false,
    base: 'main', head: 'yarn-4', baseCommit: MERGE_BASE, headCommit: HEAD, additions: 532, deletions: 104, commits: 3,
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
  assert.equal((await request({ repoId: '1', number: '8' })).body.state, 'merged')
  const fork = (await request({ repoId: '1', number: '9' })).body
  assert.deepEqual([fork.state, fork.draft, fork.head], ['open', true, 'someone:fix'])
  const deleted = (await request({ repoId: '1', number: '10' })).body
  assert.deepEqual([deleted.state, deleted.head, deleted.headCommit], ['closed', 'ghost:gone', HEAD])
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
  github(t, { 7: pull() })
  const partial = await fixture(t, { role: 'view', path: 'src/allowed' })
  assert.deepEqual(await partial({ repoId: '1', number: '7' }), { status: 404, body: { error: 'no-directory' } })
  const whole = await fixture(t, { role: 'view' })
  assert.equal((await whole({ repoId: '1', number: '7' })).status, 200)
  const anonymous = await fixture(t, { tokens: null })
  assert.deepEqual(await anonymous({ repoId: '1', number: '7' }), { status: 403, body: { error: 'github-token-required' } })
})
