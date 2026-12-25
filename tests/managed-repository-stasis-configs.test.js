// The stasis.config.json files a team repository row marks (http.ts handleRepositoryStasisConfigs).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openSqliteManagedDb } from '../server-managed/db.ts'
import { createManagedRequestHandler } from '../server-managed/http.ts'
import { MAX_TREE_FILES } from '../server-managed/repository-changes.ts'
import { createSession } from '../server-managed/session.ts'

const config = { sessionCookieName: 'sid', cookieSecure: false, sessionTtlMs: 60_000 }
const repo = { repoId: 1, fullName: 'org/repo', private: false, installationId: null, defaultBranch: 'main', htmlUrl: '', addedBy: null }
const publicMetadata = { id: 1, full_name: 'org/repo', private: false, visibility: 'public', default_branch: 'main' }
const head = 'a'.repeat(40)
const stamped = { repository: { pushedAt: '2026-10-02T10:00:00Z', defaultBranchRef: { name: 'main' }, heads: { totalCount: 1 }, tags: { totalCount: 0 },
  pullRequests: { totalCount: 0, nodes: [] }, issues: { totalCount: 0, nodes: [] } } }
const FILES = ['stasis.config.json', 'src/allowed/stasis.config.json', 'src/allowed/lib/stasis.config.json', 'src/other/stasis.config.json',
  'src/allowed/node_modules/dep/stasis.config.json', 'src/allowed/index.js']

// GitHub, its default branch at `head` holding `files`, each tree in `levels` listing its own entries;
// `asked` the trees listed. `gone` refuses the repository.
function github(t, files = FILES, levels = {}) {
  const asked = []
  t.mock.method(globalThis, 'fetch', (input, options = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url)
    if (url.pathname === '/repos/org/repo') {
      return Promise.resolve(asked.gone ? Response.json({ message: 'Not Found' }, { status: 404 }) : Response.json(publicMetadata))
    }
    const tree = url.pathname.match(/^\/repos\/org\/repo\/git\/trees\/(\w+)$/u)?.[1]
    if (tree === head && url.searchParams.has('recursive')) {
      asked.push(url.pathname)
      return Promise.resolve(Response.json({ tree: files.map(path => ({ path, type: 'blob', size: 10 })), truncated: false }))
    }
    if (levels[tree]) return Promise.resolve(Response.json({ tree: levels[tree], truncated: false }))
    if (url.pathname !== '/graphql') return Promise.resolve(Response.json({ message: 'Not Found' }, { status: 404 }))
    const { query } = JSON.parse(options.body)
    if (query.includes('pushedAt')) return Promise.resolve(Response.json({ data: stamped }))
    return Promise.resolve(Response.json({ data: { repository: { defaultBranchRef: { target: { oid: head } } } } }))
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
  return Object.assign(query => get(`/api/admin/repositories/stasis-configs?${new URLSearchParams(query)}`), {
    repos: async () => (await get('/api/teams')).body.teams[0].repos,
  })
}

test('a path’s stasis.config.json files at the default branch’s head, and its parents’, as a risk scan of it reads them', async t => {
  const request = await fixture(t)
  const asked = github(t)
  const { status, body } = await request({ repoId: '1', path: 'src/allowed' })
  assert.equal(status, 200)
  assert.deepEqual(body.configs, ['src/allowed/lib/stasis.config.json', 'src/allowed/stasis.config.json', 'stasis.config.json'],
    'none of a sibling directory, nor of an installed package')
  assert.equal(body.kept, false)
  assert.equal(asked.length, 1)
})

test('the whole repository has them all; one with none has none', async t => {
  const whole = await fixture(t, { path: '' })
  github(t)
  assert.deepEqual((await whole({ repoId: '1', path: '' })).body.configs, ['src/allowed/lib/stasis.config.json', 'src/allowed/stasis.config.json',
    'src/other/stasis.config.json', 'stasis.config.json'])
  const none = await fixture(t, { path: '' })
  github(t, ['index.js'])
  assert.deepEqual((await none({ repoId: '1', path: '' })).body.configs, [])
})

test('a directory the grants reach only part of tells none', async t => {
  const request = await fixture(t)
  const asked = github(t)
  assert.equal((await request({ repoId: '1', path: '' })).status, 404)
  assert.deepEqual(asked, [])
})

test('the catalog comes with those its reader was told, forgotten once GitHub refuses them', async t => {
  const request = await fixture(t)
  const asked = github(t)
  assert.equal((await request.repos())[0].stasisConfigs, undefined, 'none told yet')
  await request({ repoId: '1', path: 'src/allowed' })
  const [link] = await request.repos()
  assert.deepEqual(link.stasisConfigs, ['src/allowed/lib/stasis.config.json', 'src/allowed/stasis.config.json', 'stasis.config.json'])
  assert.equal(link.lastCommit, undefined, 'told apart from its last commit')
  asked.gone = true
  assert.equal((await request({ repoId: '1', path: 'src/allowed', fresh: 'true' })).status, 404)
  assert.equal((await request.repos())[0].stasisConfigs, undefined)
})

test('of a repository too large for its whole tree to be answered, those its cut listing leaves out are read', async t => {
  const request = await fixture(t)
  const [src, allowed] = ['5', '6'].map(digit => digit.repeat(40))
  // Past the root's files kept, every config is left out of the whole.
  github(t, [...Array.from({ length: MAX_TREE_FILES }, (_, at) => `f${at}`), ...FILES], {
    [head]: [{ path: 'stasis.config.json', type: 'blob' }, { path: 'src', type: 'tree', sha: src }],
    [src]: [{ path: 'allowed', type: 'tree', sha: allowed }, { path: 'other', type: 'tree', sha: '7'.repeat(40) }],
    [allowed]: [{ path: 'stasis.config.json', type: 'blob' }, { path: 'lib/stasis.config.json', type: 'blob' }],
  })
  assert.deepEqual((await request({ repoId: '1', path: 'src/allowed' })).body.configs,
    ['src/allowed/lib/stasis.config.json', 'src/allowed/stasis.config.json', 'stasis.config.json'])
})
