import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openSqliteManagedDb } from '../server-managed/db.ts'
import { createManagedRequestHandler } from '../server-managed/http.ts'
import { createSession } from '../server-managed/session.ts'

const config = { sessionCookieName: 'sid', cookieSecure: false, sessionTtlMs: 60_000 }
const repo = { repoId: 1, fullName: 'org/repo', private: false, installationId: null, defaultBranch: 'main', htmlUrl: '', addedBy: null }
const publicMetadata = { id: 1, full_name: 'org/repo', private: false, visibility: 'public', default_branch: 'main' }
const [a, b] = ['a', 'b'].map(char => char.repeat(40))

const restCommit = (sha, message, login = 'octo') => ({
  sha, parents: [], author: login ? { login, id: 2 } : null,
  commit: { message, author: { name: 'Octo Cat', email: 'octo@example.com', date: '2026-10-01T00:00:00Z' }, committer: { date: '2026-10-02T10:00:00Z' } },
})

// GitHub, its latest commit answered by `latest(query)`; `asked` the commit lists asked for. The
// repository is public, or gone once `asked.gone` is set.
function github(t, latest) {
  const asked = []
  t.mock.method(globalThis, 'fetch', input => {
    const url = new URL(typeof input === 'string' ? input : input.url)
    if (url.pathname === '/repos/org/repo' && !asked.gone) return Promise.resolve(Response.json(publicMetadata))
    if (url.pathname === '/repos/org/repo/commits') {
      const query = Object.fromEntries(url.searchParams)
      asked.push(query)
      return Promise.resolve(latest(query))
    }
    return Promise.resolve(Response.json({ message: 'Not Found' }, { status: 404 }))
  })
  return asked
}

async function fixture(t, { role = 'view', path = 'src/allowed' } = {}) {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const session = await createSession(config, db, { githubUserId: 1, login: 'member', name: null, avatarUrl: null }, Date.now())
  await db.setUserRole(session.userId, role)
  await db.selectRepo(repo, Date.now())
  await db.createTeam('team', 'Team', Date.now())
  await db.setTeamRepo('team', 1, path)
  await db.setTeamMember('team', session.userId, { dependencies: false, security: false })
  const handler = createManagedRequestHandler({ config, db, originGate: { isOriginAllowed: () => true }, isShuttingDown: () => false, track() {} })
  const get = async (url, as = session) => {
    const res = { status: 0, body: '', headers: {}, writeHead(status, headers) { this.status = status; this.headers = headers }, end(body) { this.body = body } }
    await handler({ method: 'GET', url, headers: { cookie: as.setCookie.split(';')[0] } }, res)
    return { status: res.status, body: JSON.parse(res.body) }
  }
  return Object.assign((query, as) => get(`/api/admin/repositories/last-commit?${new URLSearchParams(query)}`, as), {
    db,
    // The team's repositories as the reader's catalog lists them.
    repos: async as => (await get('/api/teams', as)).body.teams[0].repos,
  })
}

test('a repository’s last commit within the team’s directory is its subject, author and date', async t => {
  const request = await fixture(t)
  const asked = github(t, () => Response.json([restCommit(a, 'Fix the parser\n\nA longer body')]))
  const { status, body } = await request({ repoId: '1', path: 'src/allowed' })
  assert.equal(status, 200)
  assert.deepEqual(asked, [{ per_page: '1', path: 'src/allowed' }])
  assert.deepEqual(body.commit, { sha: a, subject: 'Fix the parser', authorName: 'Octo Cat', authorLogin: 'octo', authorId: 2,
    committedAt: Date.parse('2026-10-02T10:00:00Z') })
  assert.deepEqual(body.users, {}, 'octo is no user of the app')
  assert.equal(body.kept, false)
  assert.equal(body.path, 'src/allowed')
})

test('a directory the grants reach only part of, or another repository, tells no commit', async t => {
  const request = await fixture(t)
  const asked = github(t, () => Response.json([restCommit(a, 'Elsewhere')]))
  const whole = await request({ repoId: '1', path: '' })
  assert.equal(whole.status, 404)
  assert.equal(whole.body.error, 'no-directory')
  const other = await request({ repoId: '2', path: '' })
  assert.equal(other.status, 404)
  assert.equal((await request({ repoId: 'x' })).status, 400)
  assert.deepEqual(asked, [])
})

test('a kept last commit answers at once, and `fresh` reads the latest', async t => {
  const request = await fixture(t, { role: 'admin', path: '' })
  let latest = a
  const asked = github(t, () => Response.json([restCommit(latest, `Commit ${latest[0]}`)]))
  assert.equal((await request({ repoId: '1' })).body.commit.sha, a)
  latest = b
  // Half a minute on (the session lasts a minute): within the time a kept one is answered as it is, past the
  // floor a fresh read waits for.
  const now = Date.now()
  t.mock.method(Date, 'now', () => now + 30_000)
  const kept = await request({ repoId: '1' })
  assert.equal(kept.body.commit.sha, a)
  assert.equal(kept.body.kept, true)
  const fresh = await request({ repoId: '1', fresh: 'true' })
  assert.equal(fresh.body.commit.sha, b)
  assert.equal(fresh.body.kept, false)
  assert.equal(asked.length, 2)
})

test('an empty repository has no last commit', async t => {
  const request = await fixture(t, { role: 'admin', path: '' })
  github(t, () => Response.json({ message: 'Git Repository is empty.' }, { status: 409 }))
  const { status, body } = await request({ repoId: '1' })
  assert.equal(status, 200)
  assert.equal(body.commit, null)
})

test('an author who is a user of the app is named as the app names them, by their account', async t => {
  const request = await fixture(t, { role: 'admin', path: '' })
  github(t, () => Response.json([restCommit(a, 'Work')]))
  const octo = await createSession(config, request.db, { githubUserId: 2, login: 'Octo-Cat', name: 'Octavia', avatarUrl: null }, Date.now())
  await request.db.setUserRole(octo.userId, 'view')
  const { body } = await request({ repoId: '1' })
  assert.deepEqual(body.users, { octo: { id: octo.userId, login: 'Octo-Cat', name: 'Octavia' } })
})

test('the team catalog comes with the last commit each reader was last told, for the row to show at once', async t => {
  const request = await fixture(t)
  const asked = github(t, () => Response.json([restCommit(a, 'Fix the parser')]))
  const octo = await createSession(config, request.db, { githubUserId: 2, login: 'octo', name: 'Octavia', avatarUrl: null }, Date.now())
  await request.db.setUserRole(octo.userId, 'view')
  await request.db.setTeamMember('team', octo.userId, { dependencies: false, security: false })
  assert.deepEqual(await request.repos(), [{ repoId: 1, fullName: 'org/repo', path: 'src/allowed' }], 'none told yet')
  assert.equal((await request({ repoId: '1', path: 'src/allowed' })).status, 200)
  assert.deepEqual(await request.repos(), [{ repoId: 1, fullName: 'org/repo', path: 'src/allowed', lastCommit: { sha: a, subject: 'Fix the parser',
    authorName: 'Octo Cat', authorLogin: 'octo', authorId: 2, committedAt: Date.parse('2026-10-02T10:00:00Z'),
    users: { octo: { id: octo.userId, login: 'octo', name: 'Octavia' } } } }])
  assert.equal((await request.repos(octo))[0].lastCommit, undefined, 'another reader was told none')
  assert.equal(asked.length, 1, 'the catalog asks GitHub nothing')
  asked.gone = true
  assert.equal((await request({ repoId: '1', path: 'src/allowed', fresh: 'true' })).status, 404)
  assert.equal((await request.repos())[0].lastCommit, undefined, 'forgotten once GitHub refuses the reader')
})

test('the catalog tells an empty repository was told no commit', async t => {
  const request = await fixture(t, { path: '' })
  github(t, () => Response.json({ message: 'Git Repository is empty.' }, { status: 409 }))
  const [link] = await request.repos()
  assert.equal(link.path, null)
  assert.equal((await request({ repoId: '1', path: '' })).body.commit, null)
  assert.equal((await request.repos())[0].lastCommit, null)
})
