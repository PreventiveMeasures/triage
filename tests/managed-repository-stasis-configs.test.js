// The stasis.config.json files a team repository row marks (http.ts handleRepositoryStasisConfigs).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MAX_TREE_FILES } from '../server-managed/repository-changes.ts'
import { mockGithub, userTokens } from './_managed-repository.js'
import { ask, connectRepo, openDb, routesOf, signIn } from './_managed-server.js'

const head = 'a'.repeat(40)
const stamped = { repository: { pushedAt: '2026-10-02T10:00:00Z', defaultBranchRef: { name: 'main' }, heads: { totalCount: 1 }, tags: { totalCount: 0 },
  pullRequests: { totalCount: 0, nodes: [] }, issues: { totalCount: 0, nodes: [] } } }
const FILES = ['stasis.config.json', 'src/allowed/stasis.config.json', 'src/allowed/lib/stasis.config.json', 'src/other/stasis.config.json',
  'src/allowed/node_modules/dep/stasis.config.json', 'src/allowed/index.js']

// GitHub, its default branch at `head` holding `files`, each tree in `levels` listing its own entries;
// `asked` the trees listed. `gone` refuses the repository.
function github(t, files = FILES, levels = {}) {
  const asked = []
  mockGithub(t, ({ pathname, searchParams }, _, body) => {
    if (pathname === '/repos/org/repo' && asked.gone) return Response.json({ message: 'Not Found' }, { status: 404 })
    const tree = pathname.match(/^\/repos\/org\/repo\/git\/trees\/(\w+)$/u)?.[1]
    if (tree === head && searchParams.has('recursive')) {
      asked.push(pathname)
      return { tree: files.map(path => ({ path, type: 'blob', size: 10 })), truncated: false }
    }
    if (levels[tree]) return { tree: levels[tree], truncated: false }
    if (pathname !== '/graphql') return null
    return { data: body.query.includes('pushedAt') ? stamped : { repository: { defaultBranchRef: { target: { oid: head } } } } }
  })
  return asked
}

async function fixture(t, { path = 'src/allowed' } = {}) {
  const db = openDb(t)
  const session = await signIn(db, 'member', { role: 'view', tokens: userTokens })
  await connectRepo(db, { path, member: session, sees: { dependencies: false, security: false } })
  const handler = routesOf(db)
  return Object.assign(query => ask(handler, `/api/admin/repositories/stasis-configs?${new URLSearchParams(query)}`, { session }), {
    repos: async () => (await ask(handler, '/api/teams', { session })).body.teams[0].repos,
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
