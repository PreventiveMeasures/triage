import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { openSqliteManagedDb } from '../server-managed/db.ts'
import { createManagedRequestHandler } from '../server-managed/http.ts'
import { createSession } from '../server-managed/session.ts'
import { createRepositoryBrowser, scopedDirectory } from '../server-managed/repository-browser.ts'
import { GithubApiError } from '../server-managed/github-errors.ts'
import { githubJson } from '../server-managed/github-requests.ts'

const config = { sessionCookieName: 'sid', cookieSecure: false, sessionTtlMs: 60_000 }
const repo = { repoId: 1, fullName: 'org/repo', private: false, installationId: null, defaultBranch: 'main', htmlUrl: '', addedBy: null }
const commit = 'a'.repeat(40)
const anonymous = { githubUserId: 1, token: null }
const appConfig = { ...config, githubAppId: '1', githubAppPrivateKey: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }) }
const privateRepo = { ...repo, private: true, installationId: 7 }
const publicMetadata = { id: 1, full_name: 'org/repo', private: false, visibility: 'public', default_branch: 'main' }

test('a full page of branches by name leaving the default branch out: its commit read apart, none where that fails', async () => {
  const head = 'c'.repeat(40)
  const calls = []
  let answered = true
  const reader = await createRepositoryBrowser(config, anonymous, async url => {
    await Promise.resolve()
    calls.push(url)
    if (url === 'https://api.github.com/repos/org/repo') return Response.json(publicMetadata)
    if (url.includes('/branches?')) return Response.json(Array.from({ length: 100 }, (_, at) => ({ name: `claude/b${at}`, commit: { sha: commit } })))
    if (url.includes('/tags?')) return Response.json([])
    if (url.endsWith('/git/ref/heads/main')) return answered ? Response.json({ ref: 'refs/heads/main', object: { sha: head, type: 'commit' } }) : new Response('{}', { status: 404 })
    return Response.json([])
  }).reader(repo)
  const refs = await reader.refs()
  assert.equal(refs.branchCommits.length, 101)
  assert.deepEqual(refs.branchCommits.at(-1), { name: 'main', sha: head })
  assert.ok(calls.includes('https://api.github.com/repos/org/repo/git/ref/heads/main'))
  answered = false
  assert.equal((await reader.refs()).branchCommits.length, 100, 'none where it fails, the rest listed all the same')
})

test('repository reader pins branches/tags to commits and only returns directory metadata', async () => {
  const calls = []
  const reader = await createRepositoryBrowser(config, anonymous, async (url, options) => {
    await Promise.resolve()
    calls.push(url)
    assert.equal(options.method, 'GET')
    assert.equal(options.redirect, 'manual', 'never followed')
    if (url === 'https://api.github.com/repos/org/repo') return Response.json(publicMetadata)
    if (url.includes('/commits/')) return Response.json({ sha: commit })
    if (url.includes('/branches?')) return Response.json([{ name: 'main', commit: { sha: commit } }, { name: 'feature/a' }])
    if (url.includes('/tags?')) return Response.json([{ name: 'v1', commit: { sha: commit } }, { name: 'v0', commit: { sha: 'short' } }, { name: 'bare' }])
    return Response.json([
      { name: 'a.ts', path: 'src/a.ts', type: 'file', content: 'never return source' },
      { name: 'external', path: 'src/external', type: 'file', submodule_git_url: 'https://example.com' },
      { name: 'leak', path: 'private/leak', type: 'file' },
    ])
  }).reader(repo)
  assert.deepEqual(await reader.refs(), { defaultBranch: 'main', branches: ['main', 'feature/a'], tags: ['v1', 'v0', 'bare'],
    branchCommits: [{ name: 'main', sha: commit }], tagCommits: [{ name: 'v1', sha: commit }], tagsComplete: true })
  assert.equal(await reader.commit('heads/feature/a'), commit)
  assert.equal(await reader.commit('tags/v1'), commit)
  const count = calls.length
  assert.equal(await reader.commit(commit), commit)
  assert.equal(calls.length, count, 'navigation reuses the pinned SHA')
  assert.deepEqual(await reader.directory('src', commit), { entries: [
    { name: 'a.ts', path: 'src/a.ts', type: 'file' }, { name: 'external', path: 'src/external', type: 'submodule' },
  ], limited: false })
  assert.ok(calls.some(url => url.endsWith('/commits/heads%2Ffeature%2Fa')))
  assert.ok(calls.at(-1).endsWith(`/contents/src?ref=${commit}`))
  await assert.rejects(createRepositoryBrowser(config, anonymous, () => Promise.resolve(Response.json({ ...publicMetadata, private: true, visibility: 'private' }))).reader(privateRepo), /no-repository/u)
})

test('directory grants expose ancestors but no sibling names or prefix collisions', () => {
  assert.deepEqual(scopedDirectory('', ['packages/app', 'packages/api']), [{ name: 'packages', path: 'packages', type: 'dir' }])
  assert.deepEqual(scopedDirectory('packages', ['packages/app']), [{ name: 'app', path: 'packages/app', type: 'dir' }])
  assert.equal(scopedDirectory('packages/app/src', ['packages/app']), null)
  assert.equal(scopedDirectory('', [null]), null)
  assert.deepEqual(scopedDirectory('packages/application', ['packages/app']), [])
})

test('renamed default branches come from live metadata even outside the first page of suggestions', async t => {
  const { request } = await fixture(t, { selectedRepo: { ...repo, defaultBranch: 'old-default' } })
  const commits = []
  let defaultBranch = 'release/current'
  t.mock.method(globalThis, 'fetch', url => {
    const path = new URL(url).pathname
    if (path === '/repos/org/repo') return Promise.resolve(Response.json({ ...publicMetadata, default_branch: defaultBranch }))
    if (path === '/repos/org/repo/branches') return Promise.resolve(Response.json(Array.from({ length: 100 }, (_, i) => ({ name: `feature-${i}` }))))
    if (path === '/repos/org/repo/tags') return Promise.resolve(Response.json([]))
    if (path.startsWith('/repos/org/repo/commits/')) {
      commits.push(decodeURIComponent(path.slice('/repos/org/repo/commits/'.length)))
      return Promise.resolve(Response.json({ sha: commit }))
    }
    assert.equal(path, '/repos/org/repo/contents/src/allowed')
    return Promise.resolve(Response.json([{ name: 'entry.ts', path: 'src/allowed/entry.ts', type: 'file' }]))
  })
  const refs = await request({ repoId: '1' }, { route: 'refs' })
  assert.equal(refs.status, 200)
  assert.equal(refs.body.defaultBranch, 'release/current')
  assert.equal(refs.body.branches.length, 100)
  assert.ok(!refs.body.branches.includes(refs.body.defaultBranch))
  assert.equal((await request({ repoId: '1', ref: `heads/${refs.body.defaultBranch}`, path: 'src/allowed' })).status, 200)
  assert.equal((await request({ repoId: '1', path: 'src/allowed' })).status, 200)
  assert.deepEqual(commits, ['heads/release/current', 'heads/release/current'])

  defaultBranch = undefined
  assert.equal((await request({ repoId: '1' }, { route: 'refs' })).body.defaultBranch, '')
  assert.equal((await request({ repoId: '1', path: 'src/allowed' })).status, 200)
  assert.equal(commits.at(-1), 'HEAD', 'missing live metadata never falls back to a stale stored branch')
})

async function fixture(t, { role = 'manage', selectedRepo = repo, member = true, tokens = null, fixtureConfig = config } = {}) {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const session = await createSession(fixtureConfig, db, { githubUserId: 1, login: 'manager', name: null, avatarUrl: null }, Date.now())
  const { userId } = session
  await db.setUserRole(userId, role)
  await db.selectRepo(selectedRepo, Date.now())
  if (tokens) await db.setUserTokens(userId, tokens)
  await db.createTeam('team', 'Team', Date.now())
  await db.setTeamRepo('team', 1, 'src/allowed')
  if (member) await db.setTeamMember('team', userId, { dependencies: true, security: true })
  const handler = createManagedRequestHandler({ config: fixtureConfig, db, originGate: { isOriginAllowed: () => true }, isShuttingDown: () => false, track() {} })
  const responses = []
  const request = async (query, { method = 'GET', signedIn = true, route = 'contents' } = {}) => {
    const res = { status: 0, body: '', headers: {}, writeHead(status, headers) { this.status = status; this.headers = headers }, end(body) { this.body = body; responses.push(body) } }
    await handler({ method, url: `/api/admin/repositories/${route}?${new URLSearchParams(query)}`, headers: { cookie: signedIn ? session.setCookie.split(';')[0] : undefined } }, res)
    return { status: res.status, body: JSON.parse(res.body), headers: res.headers }
  }
  return { db, userId, request, responses }
}

for (const first of ['refs', 'contents']) {
  test(`refs withDefault reads cached default contents concurrently and waits for ${first === 'refs' ? 'contents' : 'refs'}`, async t => {
    const { db, request, responses } = await fixture(t, { role: 'admin' })
    await db.cacheRepoDefaultBranch((await db.listSelectedRepos())[0], 'main')
    let finishContents, finishRefs
    t.mock.method(globalThis, 'fetch', url => {
      const { pathname, searchParams } = new URL(url)
      if (pathname === '/repos/org/repo') return Promise.resolve(Response.json(publicMetadata))
      if (pathname.endsWith('/branches')) return new Promise(resolve => { finishRefs = () => resolve(Response.json([{ name: 'main' }])) })
      if (pathname.endsWith('/tags')) return Promise.resolve(Response.json([{ name: 'v1' }]))
      if (pathname.endsWith('/commits/heads%2Fmain')) return Promise.resolve(Response.json({ sha: commit }))
      assert.equal(pathname, '/repos/org/repo/contents/')
      assert.equal(searchParams.get('ref'), commit)
      return new Promise(resolve => { finishContents = () => resolve(Response.json([{ name: 'entry.ts', path: 'entry.ts', type: 'file' }])) })
    })
    const pending = request({ repoId: '1', withDefault: 'true' }, { route: 'refs' })
    await setImmediate()
    assert.equal(typeof finishRefs, 'function')
    assert.equal(typeof finishContents, 'function', 'contents starts while refs are still pending')
    assert.deepEqual(responses, [])
    if (first === 'refs') finishRefs()
    else finishContents()
    await setImmediate()
    assert.deepEqual(responses, [], 'neither half is sent early')
    if (first === 'refs') finishContents()
    else finishRefs()
    assert.deepEqual(await pending, { status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }, body: {
      defaultBranch: 'main', branches: ['main'], tags: ['v1'], branchCommits: [], tagCommits: [], defaultContents: {
        entries: [{ name: 'entry.ts', path: 'entry.ts', type: 'file' }], limited: false, path: '', commit,
      },
    } })
    assert.equal(responses.length, 1)
  })
}

for (const deleted of [false, true]) {
  test(`refs withDefault replaces a ${deleted ? 'deleted' : 'renamed'} cached default before responding`, async t => {
    const { db, request, responses } = await fixture(t, { role: 'admin' })
    await db.cacheRepoDefaultBranch((await db.listSelectedRepos())[0], 'old/default')
    let finishOld, finishRefs
    const commits = []
    const currentCommit = 'b'.repeat(40)
    t.mock.method(globalThis, 'fetch', async url => {
      const { pathname, searchParams } = new URL(url)
      if (pathname === '/repos/org/repo') return Response.json({ ...publicMetadata, default_branch: 'release/current' })
      if (pathname.endsWith('/branches')) return new Promise(resolve => { finishRefs = () => resolve(Response.json([{ name: 'feature' }])) })
      if (pathname.endsWith('/tags')) return Response.json([])
      if (pathname.includes('/commits/')) {
        const ref = decodeURIComponent(pathname.split('/commits/')[1])
        commits.push(ref)
        if (ref === 'heads/old/default') return new Promise(resolve => { finishOld = () => resolve(deleted ? Response.json({}, { status: 404 }) : Response.json({ sha: commit })) })
        assert.equal(ref, 'heads/release/current')
        assert.equal((await db.listSelectedRepos())[0].cachedDefaultBranch, 'release/current', 'the cache is updated before refetching')
        return Response.json({ sha: currentCommit })
      }
      assert.equal(pathname, '/repos/org/repo/contents/')
      const name = searchParams.get('ref') === currentCommit ? 'current.ts' : 'stale.ts'
      return Response.json([{ name, path: name, type: 'file' }])
    })
    const pending = request({ repoId: '1', withDefault: 'true' }, { route: 'refs' })
    await setImmediate()
    finishRefs()
    await setImmediate()
    assert.deepEqual(commits, ['heads/old/default'], 'replacement waits for the original contents attempt too')
    assert.deepEqual(responses, [])
    finishOld()
    const result = await pending
    assert.equal(result.status, 200)
    assert.equal(result.body.defaultBranch, 'release/current')
    assert.deepEqual(result.body.branches, ['feature'], 'the default need not occur on the first suggestions page')
    assert.deepEqual(result.body.defaultContents.entries, [{ name: 'current.ts', path: 'current.ts', type: 'file' }])
    assert.equal(result.body.defaultContents.commit, currentCommit)
    assert.deepEqual(commits, ['heads/old/default', 'heads/release/current'])
    assert.equal(responses.length, 1)
  })
}

test('a directory\'s listing at a commit, which never changes, is kept for every reader: its branch\'s head asked as ever, the listing not again', async t => {
  const { request } = await fixture(t, { role: 'admin' })
  const asked = []
  let head = commit
  t.mock.method(globalThis, 'fetch', url => {
    const { pathname, searchParams } = new URL(url)
    asked.push(pathname)
    if (pathname === '/repos/org/repo') return Promise.resolve(Response.json(publicMetadata))
    if (pathname.endsWith('/commits/heads%2Fmain')) return Promise.resolve(Response.json({ sha: head }))
    assert.equal(pathname, '/repos/org/repo/contents/src')
    const name = searchParams.get('ref') === commit ? 'a' : 'b'
    return Promise.resolve(Response.json([{ name: `${name}.ts`, path: `src/${name}.ts`, type: 'file' }]))
  })
  const listed = async () => (await request({ repoId: '1', ref: 'heads/main', path: 'src' })).body
  assert.deepEqual(await listed(), { entries: [{ name: 'a.ts', path: 'src/a.ts', type: 'file' }], limited: false, path: 'src', commit })
  assert.deepEqual(await listed(), { entries: [{ name: 'a.ts', path: 'src/a.ts', type: 'file' }], limited: false, path: 'src', commit })
  assert.deepEqual(asked.filter(path => path.includes('/contents/')).length, 1, 'listed once')
  assert.equal(asked.filter(path => path.includes('/commits/')).length, 2, 'the head asked each time')
  head = 'b'.repeat(40)
  assert.deepEqual((await listed()).entries, [{ name: 'b.ts', path: 'src/b.ts', type: 'file' }], 'the head moved on: listed at it')
  assert.equal(asked.filter(path => path.includes('/contents/')).length, 2)
  // The commit alone, as an Activity view opens at: none listed.
  head = 'c'.repeat(40)
  assert.deepEqual((await request({ repoId: '1', ref: 'heads/main', path: 'src', listing: 'none' })).body, { path: 'src', commit: head })
  assert.equal(asked.filter(path => path.includes('/contents/')).length, 2)
})

test('refs withDefault populates a cold cache and can clear a missing default', async t => {
  const { db, request } = await fixture(t, { role: 'admin' })
  assert.equal((await db.listSelectedRepos())[0].cachedDefaultBranch, null)
  let commitReads = 0, defaultBranch = 'main'
  t.mock.method(globalThis, 'fetch', async url => {
    const path = new URL(url).pathname
    if (path === '/repos/org/repo') return Response.json({ ...publicMetadata, default_branch: defaultBranch })
    if (path.endsWith('/branches') || path.endsWith('/tags')) return Response.json([])
    if (path.includes('/commits/')) {
      commitReads++
      if (!defaultBranch) return Response.json({}, { status: 404 })
      assert.equal((await db.listSelectedRepos())[0].cachedDefaultBranch, 'main')
      return Response.json({ sha: commit })
    }
    return Response.json([])
  })
  const cold = await request({ repoId: '1', withDefault: 'true' }, { route: 'refs' })
  assert.equal(cold.status, 200)
  assert.equal(cold.body.defaultContents.commit, commit)
  assert.equal(commitReads, 1)
  assert.equal((await db.listSelectedRepos())[0].cachedDefaultBranch, 'main')
  defaultBranch = ''
  const missing = await request({ repoId: '1', withDefault: 'true' }, { route: 'refs' })
  assert.equal(missing.status, 200)
  assert.equal(missing.body.defaultContents, null)
  assert.equal((await db.listSelectedRepos())[0].cachedDefaultBranch, null)
  const plain = await request({ repoId: '1', withDefault: 'false' }, { route: 'refs' })
  assert.deepEqual(plain.body, { defaultBranch: '', branches: [], tags: [], branchCommits: [], tagCommits: [] })
  assert.equal(commitReads, 2, 'plain refs does not fetch contents')
})

// A repository for Create a bundle to open: `root`'s files at the default
// branch's root, and each directory of `directories` holding a
// stasis.config.json listing its index.ts, but where `bare` names it; its
// dependency review naming the lockfiles `paths` (`include`), where it names some.
async function openedAt(t, { role = 'admin', root = ['README.md'], directories = ['packages/app'], bare = [], failing = [], paths = null } = {}) {
  const { db, request } = await fixture(t, { role })
  if (paths) await db.setRepoDependencyReview(1, { enabled: false, required: 1, since: null, lockfiles: { mode: 'include', paths } })
  const text = Buffer.from(JSON.stringify({ entries: { 'index.ts': {} } }))
  const blob = 'd'.repeat(40)
  const listed = []
  t.mock.method(globalThis, 'fetch', url => {
    const { pathname, searchParams } = new URL(url)
    if (pathname === '/repos/org/repo') return Promise.resolve(Response.json(publicMetadata))
    if (pathname.endsWith('/branches') || pathname.endsWith('/tags')) return Promise.resolve(Response.json([]))
    if (pathname.endsWith('/commits/heads%2Fmain')) return Promise.resolve(Response.json({ sha: commit }))
    if (pathname === `/repos/org/repo/git/blobs/${blob}`) return Promise.resolve(Response.json({ encoding: 'base64', size: text.length, content: text.toString('base64') }))
    const directory = decodeURIComponent(pathname.slice('/repos/org/repo/contents/'.length))
    assert.equal(searchParams.get('ref'), commit)
    listed.push(directory)
    if (failing.includes(directory)) return Promise.resolve(Response.json({ message: 'Server Error' }, { status: 500 }))
    const file = (path, size = 1, sha = 'e'.repeat(40)) => ({ name: path.split('/').at(-1), path, type: 'file', size, sha })
    if (!directory) return Promise.resolve(Response.json(root.map(name => file(name))))
    if (!directories.includes(directory)) return Promise.resolve(Response.json({ message: 'Not Found' }, { status: 404 }))
    return Promise.resolve(Response.json([file(`${directory}/index.ts`), ...bare.includes(directory) ? [] : [file(`${directory}/stasis.config.json`, text.length, blob)]]))
  })
  const { status, body } = await request({ repoId: '1', withDefault: 'true' }, { route: 'refs' })
  assert.equal(status, 200)
  assert.equal(body.defaultContents.path, '')
  return { body, listed }
}

test('Create a bundle opens at the directory of the one stasis.config.json the dependency review names, where the root holds none', async t => {
  const { body, listed } = await openedAt(t, { paths: ['package-lock.json', 'packages/app/stasis.config.json'] })
  assert.deepEqual(body.configContents, { path: 'packages/app', commit, limited: false, configEntryPoints: ['packages/app/index.ts'], entries: [
    { name: 'index.ts', path: 'packages/app/index.ts', type: 'file' }, { name: 'stasis.config.json', path: 'packages/app/stasis.config.json', type: 'file' }] })
  assert.deepEqual(body.defaultContents.entries, [{ name: 'README.md', path: 'README.md', type: 'file' }], 'beside the root, to browse back to')
  assert.deepEqual(listed, ['', 'packages/app'])
})

test('Create a bundle stays at the root where it holds a stasis.config.json, or the dependency review names none or many', async t => {
  for (const [why, options] of [
    ['the root holds one', { root: ['stasis.config.json'], paths: ['packages/app/stasis.config.json'] }],
    ['the review names none', {}],
    ['the review names only lockfiles', { paths: ['packages/app/package-lock.json'] }],
    ['the review names two', { directories: ['packages/app', 'packages/api'], paths: ['packages/api/stasis.config.json', 'packages/app/stasis.config.json'] }],
    ['the review names the root’s, which is gone', { paths: ['stasis.config.json'] }],
  ]) {
    await t.test(why, async sub => {
      const { body, listed } = await openedAt(sub, options)
      assert.equal(body.configContents, undefined)
      assert.deepEqual(listed, [''], 'no other directory is read')
    })
  }
})

test('Create a bundle stays at the root where the directory the review names is gone, holds no stasis.config.json, or can’t be read', async t => {
  for (const [why, options] of [
    ['it is gone', { directories: [] }],
    ['it holds no stasis.config.json', { bare: ['packages/app'] }],
    ['GitHub fails it', { failing: ['packages/app'] }],
  ]) {
    await t.test(why, async sub => {
      const { body, listed } = await openedAt(sub, { ...options, paths: ['packages/app/stasis.config.json'] })
      assert.equal(body.configContents, undefined)
      assert.deepEqual(listed, ['', 'packages/app'])
    })
  }
})

test('Create a bundle opens a directory the review names only where the reader’s grants reach all of it', async t => {
  const reached = await openedAt(t, { role: 'manage', directories: ['src/allowed/pkg'], paths: ['src/allowed/pkg/stasis.config.json'] })
  assert.equal(reached.body.configContents.path, 'src/allowed/pkg')
  assert.deepEqual(reached.body.defaultContents.entries, [{ name: 'src', path: 'src', type: 'dir' }], 'the root as their grants show it')
  assert.deepEqual(reached.listed, ['src/allowed/pkg'], 'the root of their grants alone is never read')
  const unreached = await openedAt(t, { role: 'manage', paths: ['packages/app/stasis.config.json'] })
  assert.equal(unreached.body.configContents, undefined)
  assert.deepEqual(unreached.listed, [])
})

test('browsing for Create a bundle refreshes the tag cache, and answers each branch\'s and tag\'s commit', async t => {
  const { db, request } = await fixture(t, { role: 'admin' })
  const tagged = 'b'.repeat(40)
  const keys = [`1:${commit}`, `1:${tagged}`]
  let tags = [{ name: 'v1', commit: { sha: commit } }, { name: 'v2', commit: { sha: tagged } }]
  t.mock.method(globalThis, 'fetch', url => {
    const path = new URL(url).pathname
    if (path === '/repos/org/repo') return Promise.resolve(Response.json(publicMetadata))
    if (path.endsWith('/branches')) return Promise.resolve(Response.json([{ name: 'main' }]))
    if (path.endsWith('/tags')) return Promise.resolve(Response.json(tags))
    if (path.includes('/commits/')) return Promise.resolve(Response.json({ sha: path.endsWith('/tags%2Fbeyond') ? tagged : commit }))
    return Promise.resolve(Response.json([]))
  })
  const refs = await request({ repoId: '1' }, { route: 'refs' })
  assert.deepEqual(refs.body, { defaultBranch: 'main', branches: ['main'], tags: ['v1', 'v2'], branchCommits: [],
    tagCommits: [{ name: 'v1', sha: commit }, { name: 'v2', sha: tagged }] })
  assert.deepEqual(await db.listGithubCommitTags(keys), [{ key: keys[0], name: 'v1' }, { key: keys[1], name: 'v2' }])

  tags = Array.from({ length: 100 }, (_, i) => ({ name: `t${i}`, commit: { sha: commit } }))
  assert.equal((await request({ repoId: '1' }, { route: 'refs' })).status, 200)
  assert.equal((await db.listGithubCommitTags(keys)).length, 102, 'a full page may leave tags out, so the others stay')
  assert.equal((await request({ repoId: '1', ref: 'tags/beyond', path: '' })).body.commit, tagged)
  assert.equal((await request({ repoId: '1', ref: 'heads/main', path: '' })).status, 200)
  assert.deepEqual((await db.listGithubCommitTags([keys[1]])).map(tag => tag.name), ['beyond', 'v2'], 'a tag the revision input resolves is kept')

  tags = [{ name: 'v1', commit: { sha: tagged } }]
  await request({ repoId: '1' }, { route: 'refs' })
  assert.deepEqual(await db.listGithubCommitTags(keys), [{ key: keys[1], name: 'v1' }], 'a complete listing drops deleted tags and moves retagged ones')
})

test('browser responses recheck managed access after refreshing the tag cache', async t => {
  const { db, request, userId } = await fixture(t)
  t.mock.method(globalThis, 'fetch', url => {
    const path = new URL(url).pathname
    if (path === '/repos/org/repo') return Promise.resolve(Response.json(publicMetadata))
    if (path.endsWith('/tags')) return Promise.resolve(Response.json([{ name: 'v1', commit: { sha: commit } }]))
    if (path.includes('/commits/')) return Promise.resolve(Response.json({ sha: commit }))
    return Promise.resolve(Response.json([]))
  })
  const refresh = db.refreshGithubTags
  t.mock.method(db, 'refreshGithubTags', async (...args) => {
    await refresh(...args)
    await db.removeTeamMember('team', userId)
  })
  for (const query of [[{ repoId: '1' }, { route: 'refs' }], [{ repoId: '1', ref: 'tags/v1', path: 'src/allowed' }]]) {
    await db.setTeamMember('team', userId, { dependencies: true, security: true })
    const response = await request(...query)
    assert.equal(response.status, 404, 'access revoked during the cache write suppresses the result')
    assert.equal(response.body.tags, undefined)
    assert.equal(response.body.entries, undefined)
  }
  assert.deepEqual(await db.listGithubCommitTags([`1:${commit}`]), [{ key: `1:${commit}`, name: 'v1' }], 'tags read with verified access stay cached')
})

test('an older overlapping tag listing cannot restore tags a newer one deleted', async t => {
  const { db, request, userId } = await fixture(t, { role: 'admin' })
  let listed, release
  const started = new Promise(resolve => { listed = resolve })
  const gate = new Promise(resolve => { release = resolve })
  t.mock.method(globalThis, 'fetch', async url => {
    const path = new URL(url).pathname
    if (path === '/repos/org/repo') return Response.json(publicMetadata)
    if (path.endsWith('/tags') && listed) {
      listed()
      listed = null
      await gate
      return Response.json([{ name: 'deleted', commit: { sha: commit } }])
    }
    return Response.json([])
  })
  const older = request({ repoId: '1' }, { route: 'refs' })
  await started
  // A different credential starts an independent read while the anonymous
  // one is pending; identical reads now share that pending response.
  await db.setUserTokens(userId, { accessToken: 'new-token', refreshToken: null, expiresAt: null })
  assert.equal((await request({ repoId: '1' }, { route: 'refs' })).status, 200)
  release()
  assert.equal((await older).status, 200)
  assert.deepEqual(await db.listGithubCommitTags([`1:${commit}`]), [])
})

for (const failure of ['refs', 'contents']) {
  test(`refs withDefault suppresses the full response when ${failure} fails`, async t => {
    const { db, request, responses } = await fixture(t, { role: 'admin' })
    await db.cacheRepoDefaultBranch((await db.listSelectedRepos())[0], 'main')
    let finishContents
    t.mock.method(globalThis, 'fetch', url => {
      const path = new URL(url).pathname
      if (path === '/repos/org/repo') return Promise.resolve(Response.json(publicMetadata))
      if (path.endsWith('/branches')) return Promise.resolve(failure === 'refs' ? Response.json({}, { status: 503 }) : Response.json([{ name: 'main' }]))
      if (path.endsWith('/tags')) return Promise.resolve(Response.json([]))
      if (path.includes('/commits/')) return Promise.resolve(Response.json({ sha: commit }))
      return new Promise(resolve => { finishContents = () => resolve(failure === 'contents' ? Response.json({}, { status: 404 }) : Response.json([])) })
    })
    const pending = request({ repoId: '1', withDefault: 'true' }, { route: 'refs' })
    await setImmediate()
    assert.deepEqual(responses, [])
    finishContents()
    const result = await pending
    assert.equal(result.status, failure === 'refs' ? 502 : 404)
    assert.equal(result.body.defaultBranch, undefined)
    assert.equal(result.body.defaultContents, undefined)
    assert.equal(responses.length, 1)
  })
}

test('combined refs honors virtual root scopes and rechecks managed and GitHub access', async t => {
  const { db, request, userId } = await fixture(t)
  let duringRead = () => {}, metadata = publicMetadata
  t.mock.method(globalThis, 'fetch', async url => {
    const path = new URL(url).pathname
    if (path === '/repos/org/repo') return Response.json(metadata)
    if (path.endsWith('/branches') || path.endsWith('/tags')) return Response.json([])
    assert.equal(path, '/repos/org/repo/commits/heads%2Fmain', 'scoped ancestors never fetch the upstream root directory')
    await duringRead()
    return Response.json({ sha: commit })
  })
  const query = { repoId: '1', withDefault: 'true' }
  const result = await request(query, { route: 'refs' })
  assert.equal(result.status, 200)
  assert.deepEqual(result.body.defaultContents, { entries: [{ name: 'src', path: 'src', type: 'dir' }], limited: false,
    path: '', commit, configEntryPoints: [], packageEntryPoints: [], solidityEntryPoints: [], soliditySuggestionsLimited: false })
  duringRead = () => db.removeTeamMember('team', userId)
  assert.equal((await request(query, { route: 'refs' })).status, 404)
  await db.setTeamMember('team', userId, { dependencies: true, security: true })
  duringRead = () => { metadata = { ...publicMetadata, private: true, visibility: 'private' } }
  assert.equal((await request(query, { route: 'refs' })).status, 404)
})

test('SQLite upgrades repository default caches as nullable and preserves selection metadata', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'managed-repo-default-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'db.sqlite')
  let db = openSqliteManagedDb(path)
  await db.selectRepo(repo, 1)
  await db.close()
  const legacy = new DatabaseSync(path)
  legacy.exec('ALTER TABLE managed_selected_repo DROP COLUMN cached_default_branch')
  legacy.close()
  db = openSqliteManagedDb(path)
  let [selected] = await db.listSelectedRepos()
  assert.equal(selected.cachedDefaultBranch, null)
  assert.equal(await db.cacheRepoDefaultBranch(selected, 'release'), true)
  await db.close()
  db = openSqliteManagedDb(path)
  t.after(() => db.close())
  ;[selected] = await db.listSelectedRepos()
  assert.equal(selected.cachedDefaultBranch, 'release', 'the cache survives reopening')
  assert.equal(selected.defaultBranch, 'main', 'selection metadata is independent')
  assert.equal(await db.cacheRepoDefaultBranch({ ...selected, fullName: 'wrong/repo' }, 'bad'), false)
  assert.equal(await db.cacheRepoDefaultBranch(selected, null), true)
  assert.equal((await db.listSelectedRepos())[0].cachedDefaultBranch, null)
})

test('browser endpoints require a team member\'s access, honor path grants, and recheck changes during GitHub reads', async t => {
  const { db, userId, request } = await fixture(t)
  let duringRead = async () => {}
  let directoryReads = 0
  const upstream = t.mock.method(globalThis, 'fetch', async url => {
    if (url === 'https://api.github.com/repos/org/repo') return Response.json(publicMetadata)
    assert.ok(url.includes('/contents/src/allowed'))
    directoryReads++
    await duringRead()
    return Response.json([{ name: 'entry.ts', path: 'src/allowed/entry.ts', type: 'file' }])
  })
  const params = { repoId: '1', ref: commit }
  assert.equal((await request(params, { signedIn: false })).status, 401)
  assert.equal((await request(params, { method: 'POST' })).status, 405)
  assert.equal((await request({ ...params, path: '../private' })).status, 400)
  assert.equal((await request({ ...params, repoId: '2' })).status, 404)
  assert.equal((await request({ ...params, path: 'private' })).status, 404)
  assert.deepEqual((await request(params)).body.entries, [{ name: 'src', path: 'src', type: 'dir' }])
  assert.equal(directoryReads, 0, 'ancestor navigation never reads unauthorized directory listings')
  assert.equal(upstream.mock.callCount(), 2, 'ancestor navigation still checks live GitHub access')
  assert.equal((await request({ ...params, path: 'src/allowed' })).body.entries[0].name, 'entry.ts')
  // A listing kept for its commit is read once; one at another commit is read.
  duringRead = () => db.removeTeamMember('team', userId)
  assert.equal((await request({ ...params, ref: 'b'.repeat(40), path: 'src/allowed' })).status, 404, 'membership revoked while reading')
  // A member at the view role reads as a manager does; one with no role, nothing.
  duringRead = async () => {}
  await db.setUserRole(userId, 'view')
  assert.equal((await request({ ...params, path: 'src/allowed' })).status, 404, 'not on the team')
  await db.setTeamMember('team', userId, { dependencies: false, security: false })
  assert.equal((await request({ ...params, path: 'src/allowed' })).body.entries[0].name, 'entry.ts')
  assert.equal((await request({ ...params, path: 'private' })).status, 404, 'within their grants alone')
  await db.setUserRole(userId, 'none')
  assert.equal((await request(params, { route: 'refs' })).status, 403)
})

const userTokens = { accessToken: 'login-token', refreshToken: null, expiresAt: null }

function packageFixture(t) {
  const bytes = Buffer.from(JSON.stringify({ main: './index.js', exports: { './cli': './bin/cli.js' }, bin: { cli: './bin/cli.js' }, description: 'do not return raw contents' }))
  const state = {
    metadata: publicMetadata, duringBlob: async () => {}, commit,
    entry: { name: 'package.json', path: 'src/allowed/package.json', type: 'file', size: bytes.length, sha: 'b'.repeat(40), download_url: 'https://untrusted.invalid/package.json' },
    blob: { encoding: 'base64', size: bytes.length, content: bytes.toString('base64') },
  }
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const parsed = new URL(url)
    calls.push(parsed.pathname)
    assert.equal(parsed.origin, 'https://api.github.com')
    assert.equal(options.headers.authorization, 'Bearer login-token')
    if (parsed.pathname === '/repos/org/repo') return Response.json(state.metadata)
    if (parsed.pathname === '/repos/org/repo/contents/src/allowed') {
      assert.equal(parsed.searchParams.get('ref'), state.commit)
      return Response.json(state.entry ? [state.entry] : [])
    }
    assert.equal(parsed.pathname, `/repos/org/repo/git/blobs/${'b'.repeat(40)}`)
    await state.duringBlob()
    return Response.json(state.blob)
  })
  return { state, calls }
}

test('authorized package suggestions use the user token and the blob from the pinned directory', async t => {
  const { request } = await fixture(t, { tokens: userTokens })
  const { calls } = packageFixture(t)
  const response = await request({ repoId: '1', ref: commit, path: 'src/allowed' })
  assert.equal(response.status, 200)
  assert.deepEqual(response.body.packageEntryPoints, ['src/allowed/index.js', 'src/allowed/bin/cli.js'])
  assert.equal(response.body.commit, commit)
  assert.ok(!JSON.stringify(response.body).includes('do not return raw contents'))
  assert.deepEqual(calls, ['/repos/org/repo', '/repos/org/repo/contents/src/allowed', `/repos/org/repo/git/blobs/${'b'.repeat(40)}`, '/repos/org/repo'])
})

test('virtual directories and absent, oversized, or non-file manifests never trigger a blob read', async t => {
  const { request } = await fixture(t, { tokens: userTokens })
  const { state, calls } = packageFixture(t)
  const params = { repoId: '1', ref: commit }
  assert.equal((await request(params)).status, 200)
  assert.deepEqual(calls, ['/repos/org/repo', '/repos/org/repo'])
  const entry = state.entry
  for (const invalid of [null, { ...entry, size: 256 * 1024 + 1 }, { ...entry, type: 'symlink' }, { ...entry, submodule_git_url: 'https://example.com' }, { ...entry, sha: '../untrusted' }, { ...entry, path: 'src/private/package.json' }]) {
    state.entry = invalid
    const response = await request({ ...params, path: 'src/allowed' })
    assert.equal(response.status, 200)
    assert.equal(response.body.packageEntryPoints, undefined)
  }
  assert.ok(!calls.some(path => path.includes('/git/blobs/')))
})

test('package reads recheck membership, narrowed path grants, and live GitHub visibility', async t => {
  const { request, db, userId } = await fixture(t, { tokens: userTokens })
  const { state } = packageFixture(t)
  // Each at a commit of its own, its listing not yet kept.
  const params = () => ({ repoId: '1', ref: state.commit, path: 'src/allowed' })
  state.duringBlob = () => db.removeTeamMember('team', userId)
  assert.equal((await request(params())).status, 404)
  await db.setTeamMember('team', userId, { dependencies: true, security: true })
  state.duringBlob = async () => {
    await db.removeTeamRepo('team', 1)
    await db.setTeamRepo('team', 1, 'src/allowed/nested')
  }
  state.commit = 'c'.repeat(40)
  const narrowed = await request(params())
  assert.equal(narrowed.status, 200)
  assert.deepEqual(narrowed.body.entries, [{ name: 'nested', path: 'src/allowed/nested', type: 'dir' }])
  assert.deepEqual(narrowed.body.packageEntryPoints, [])
  await db.removeTeamRepo('team', 1)
  await db.setTeamRepo('team', 1, 'src/allowed')
  state.duringBlob = () => { state.metadata = { ...publicMetadata, private: true, visibility: 'private' } }
  state.commit = 'd'.repeat(40)
  assert.equal((await request(params())).status, 404)
})

test('a stasis.config.json listing entries suggests them alone, before any guess', async t => {
  const { request } = await fixture(t, { tokens: userTokens })
  const blobs = new Map()
  const listed = (name, text) => {
    const sha = createHash('sha1').update(name).digest('hex')
    blobs.set(sha, { encoding: 'base64', size: Buffer.byteLength(text), content: Buffer.from(text).toString('base64') })
    return { name, path: `src/allowed/${name}`, type: 'file', size: Buffer.byteLength(text), sha }
  }
  const pkg = listed('package.json', JSON.stringify({ main: './index.js' }))
  const calls = []
  let listing
  t.mock.method(globalThis, 'fetch', url => {
    const parsed = new URL(url)
    calls.push(parsed.pathname)
    if (parsed.pathname === '/repos/org/repo') return Response.json(publicMetadata)
    if (parsed.pathname === '/repos/org/repo/contents/src/allowed') return Response.json(listing)
    return Response.json(blobs.get(parsed.pathname.split('/').at(-1)))
  })
  listing = [listed('stasis.config.json', JSON.stringify({ entries: { 'src/main.ts': { conditions: 'node' }, 'tool.rs': {} } })), pkg,
    { name: 'contracts', path: 'src/allowed/contracts', type: 'dir', sha: 'c'.repeat(40) }]
  const configured = await request({ repoId: '1', ref: commit, path: 'src/allowed' })
  assert.equal(configured.status, 200)
  assert.deepEqual(configured.body.configEntryPoints, ['src/allowed/src/main.ts'])
  assert.equal(configured.body.packageEntryPoints, undefined)
  assert.equal(configured.body.solidityEntryPoints, undefined)
  assert.deepEqual(calls.filter(path => path.includes('/git/')), [`/repos/org/repo/git/blobs/${listing[0].sha}`], 'no guess is read')
  calls.length = 0
  listing = [listed('stasis.config.json', JSON.stringify({ scope: 'full' })), pkg]
  const unlisted = await request({ repoId: '1', ref: 'b'.repeat(40), path: 'src/allowed' })
  assert.equal(unlisted.body.configEntryPoints, undefined)
  assert.deepEqual(unlisted.body.packageEntryPoints, ['src/allowed/index.js'], 'a config listing no entries leaves the guesses')
  assert.deepEqual(calls.filter(path => path.includes('/git/')), [`/repos/org/repo/git/blobs/${listing[0].sha}`, `/repos/org/repo/git/blobs/${pkg.sha}`])
})

test('invalid package JSON leaves the authorized file listing usable', async t => {
  const { request } = await fixture(t, { tokens: userTokens })
  const { state, calls } = packageFixture(t)
  state.blob = { encoding: 'base64', size: 1, content: 'ew==' }
  const response = await request({ repoId: '1', ref: commit, path: 'src/allowed' })
  assert.equal(response.status, 200)
  assert.deepEqual(response.body.entries, [{ name: 'package.json', path: 'src/allowed/package.json', type: 'file' }])
  assert.deepEqual(response.body.packageEntryPoints, [])
  assert.equal(calls.at(-1), '/repos/org/repo', 'optional reads still finish with the live access check')
})

// GitHub as browsing src/allowed reads it: `state.listing`, and the blobs and
// trees its entries name, by their ids. A read `failing` names by its path is
// answered once with that status.
function suggestionsGithub(t) {
  const blobs = new Map(), calls = [], failing = new Map(), state = { listing: [] }, trees = new Map()
  t.mock.method(globalThis, 'fetch', url => {
    const { pathname } = new URL(url)
    calls.push(pathname)
    if (pathname === '/repos/org/repo') return Response.json(publicMetadata)
    const status = failing.get(pathname)
    if (status !== undefined) {
      failing.delete(pathname)
      return new Response('{}', { status })
    }
    if (pathname === '/repos/org/repo/contents/src/allowed') return Response.json(state.listing)
    const [kind, id] = pathname.split('/').slice(-2)
    const found = (kind === 'blobs' ? blobs : trees).get(id)
    assert.ok(found, pathname)
    return Response.json(found)
  })
  const sha = (...parts) => createHash('sha1').update(JSON.stringify(parts)).digest('hex')
  const file = (name, text) => {
    const id = sha(name, text)
    blobs.set(id, { encoding: 'base64', size: Buffer.byteLength(text), content: Buffer.from(text).toString('base64') })
    return { name, path: `src/allowed/${name}`, type: 'file', size: Buffer.byteLength(text), sha: id }
  }
  const dir = (name, tree) => {
    const id = sha(name, tree)
    trees.set(id, { tree, truncated: false })
    return { name, path: `src/allowed/${name}`, type: 'dir', sha: id }
  }
  // How many times the listing itself was read of GitHub.
  const listed = () => calls.filter(path => path.includes('/contents/')).length
  return { state, blobs, failing, file, dir, listed }
}

// The suggestions a browse answered, by their names.
const suggested = body => Object.fromEntries(Object.entries(body).filter(([key]) => key.endsWith('EntryPoints')))

const pkgText = JSON.stringify({ main: './index.js' })
const suggestionReads = {
  // Its blob failed: the guesses are read in its place.
  config: github => {
    const configFile = github.file('stasis.config.json', JSON.stringify({ entries: { 'src/main.ts': {} } }))
    github.state.listing = [configFile, github.file('package.json', pkgText)]
    return { fails: `/repos/org/repo/git/blobs/${configFile.sha}`, partly: { packageEntryPoints: ['src/allowed/index.js'] }, whole: { configEntryPoints: ['src/allowed/src/main.ts'] } }
  },
  // The tree its pattern is matched in failed: the entries it names alone.
  'config pattern': github => {
    const bin = github.dir('bin', [{ path: 'cli.js', type: 'blob' }])
    github.state.listing = [github.file('stasis.config.json', JSON.stringify({ entries: { 'main.ts': {}, 'bin/*.js': {} } })), bin]
    return { fails: `/repos/org/repo/git/trees/${bin.sha}`, partly: { configEntryPoints: ['src/allowed/main.ts'] },
      whole: { configEntryPoints: ['src/allowed/main.ts', 'src/allowed/bin/cli.js'] } }
  },
  package: github => {
    const pkg = github.file('package.json', pkgText)
    github.state.listing = [pkg]
    return { fails: `/repos/org/repo/git/blobs/${pkg.sha}`, partly: { packageEntryPoints: [] }, whole: { packageEntryPoints: ['src/allowed/index.js'] } }
  },
  Solidity: github => {
    const contracts = github.dir('contracts', [{ path: 'Token.sol', type: 'blob', mode: '100644' }])
    github.state.listing = [contracts]
    return { fails: `/repos/org/repo/git/trees/${contracts.sha}`, partly: {}, whole: { solidityEntryPoints: ['src/allowed/contracts/Token.sol'] } }
  },
}

for (const [read, status] of [['config', 429], ['config', 503], ['config pattern', 429], ['config pattern', 500], ['package', 429], ['package', 502],
  ['Solidity', 429], ['Solidity', 503]]) {
  test(`a listing whose ${read} read GitHub failed (${status}) answers what was read, and is read again by the next browse, not kept`, async t => {
    const { request } = await fixture(t, { tokens: userTokens })
    const github = suggestionsGithub(t)
    const { fails, partly, whole } = suggestionReads[read](github)
    github.failing.set(fails, status)
    const at = { repoId: '1', ref: commit, path: 'src/allowed' }
    const first = await request(at)
    assert.equal(first.status, 200)
    assert.deepEqual(suggested(first.body), partly, 'browsing answers the suggestions it read')
    assert.equal('degraded' in first.body, false, 'the response is as it was')
    assert.equal(github.failing.size, 0)
    const second = await request(at)
    assert.equal(second.status, 200)
    assert.deepEqual(suggested(second.body), whole)
    assert.equal(github.listed(), 2, 'read again, at the same commit')
    assert.deepEqual((await request(at)).body, second.body)
    assert.equal(github.listed(), 2, 'kept once read whole')
  })
}

test('a listing whose stasis.config.json is malformed, too large or not JSON is kept as listing none of it', async t => {
  const { request } = await fixture(t, { tokens: userTokens })
  const github = suggestionsGithub(t)
  const reads = []
  for (const [i, broken] of [
    configFile => { github.blobs.set(configFile.sha, { encoding: 'utf8', size: configFile.size, content: '{}' }) },
    configFile => { github.blobs.set(configFile.sha, { ...github.blobs.get(configFile.sha), size: 512 * 1024 }) },
    () => {},
  ].entries()) {
    const configFile = github.file('stasis.config.json', i === 2 ? '{"entries": ' : JSON.stringify({ entries: { [`src/${i}.ts`]: {} } }))
    broken(configFile)
    github.state.listing = [configFile]
    // Each at a commit of its own, its listing not yet kept.
    const at = { repoId: '1', ref: String(i + 1).repeat(40), path: 'src/allowed' }
    const first = await request(at)
    assert.equal(first.status, 200)
    assert.deepEqual(first.body.entries, [{ name: 'stasis.config.json', path: 'src/allowed/stasis.config.json', type: 'file' }])
    assert.deepEqual(suggested(first.body), {})
    assert.deepEqual((await request(at)).body, first.body)
    reads.push(github.listed())
  }
  assert.deepEqual(reads, [1, 2, 3], 'each listed once, at its commit')
})

test('Solidity tree discovery stays inside pinned authorized listings and rechecks access after reads', async t => {
  const { request, db, userId } = await fixture(t, { tokens: userTokens })
  const treeSha = 'c'.repeat(40)
  const calls = []
  let duringTree = async () => {}
  let metadata = publicMetadata
  // Each read at a commit of its own, its listing not yet kept.
  let at = commit
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const parsed = new URL(url)
    calls.push(parsed.pathname)
    assert.equal(options.headers.authorization, 'Bearer login-token')
    if (parsed.pathname === '/repos/org/repo') return Response.json(metadata)
    if (parsed.pathname === '/repos/org/repo/contents/src/allowed') {
      assert.equal(parsed.searchParams.get('ref'), at)
      return Response.json([{ name: 'contracts', path: 'src/allowed/contracts', type: 'dir', sha: treeSha }])
    }
    assert.equal(parsed.pathname, `/repos/org/repo/git/trees/${treeSha}`)
    assert.equal(parsed.searchParams.get('recursive'), '1')
    await duringTree()
    return Response.json({ tree: [{ path: 'Token.sol', type: 'blob', mode: '100644' }], truncated: false })
  })
  const params = { repoId: '1', ref: commit, path: 'src/allowed' }
  assert.equal((await request({ ...params, path: '' })).status, 200)
  assert.deepEqual(calls, ['/repos/org/repo', '/repos/org/repo'], 'virtual ancestors do not read any Git trees')
  assert.equal((await request({ ...params, path: 'src/private' })).status, 404)
  const result = await request(params)
  assert.equal(result.status, 200)
  assert.deepEqual(result.body.solidityEntryPoints, ['src/allowed/contracts/Token.sol'])
  assert.equal(result.body.soliditySuggestionsLimited, false)
  assert.equal(result.body.commit, commit)
  duringTree = () => db.removeTeamMember('team', userId)
  at = 'b'.repeat(40)
  assert.equal((await request({ ...params, ref: at })).status, 404)
  await db.setTeamMember('team', userId, { dependencies: true, security: true })
  duringTree = async () => {
    await db.removeTeamRepo('team', 1)
    await db.setTeamRepo('team', 1, 'src/allowed/nested')
  }
  at = 'd'.repeat(40)
  const narrowed = await request({ ...params, ref: at })
  assert.equal(narrowed.status, 200)
  assert.deepEqual(narrowed.body.entries, [{ name: 'nested', path: 'src/allowed/nested', type: 'dir' }])
  assert.deepEqual(narrowed.body.solidityEntryPoints, [])
  assert.equal(narrowed.body.soliditySuggestionsLimited, false)
  await db.removeTeamRepo('team', 1)
  await db.setTeamRepo('team', 1, 'src/allowed')
  duringTree = () => { metadata = { ...publicMetadata, private: true, visibility: 'private' } }
  at = 'e'.repeat(40)
  assert.equal((await request({ ...params, ref: at })).status, 404)
})

function githubFixture(t, { publicRepo = false, permission = 'read', identityId = 1, permissionUserId = 1 } = {}) {
  const state = { metadata: { ...publicMetadata, private: !publicRepo, visibility: publicRepo ? 'public' : 'private' }, permission, identityId, permissionUserId, duringRead: async () => {} }
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const path = new URL(url).pathname
    calls.push(path)
    if (path === '/app/installations/7/access_tokens') return Response.json({ token: 'installation-token', expires_at: new Date(Date.now() + 60 * 60_000).toISOString() })
    // GitHub answers of the repository by its id as by its name.
    if (path === '/repos/org/repo' || path === '/repositories/1') return Response.json(state.metadata)
    if (path === '/user') {
      assert.equal(options.headers.authorization, 'Bearer login-token')
      return Response.json({ id: state.identityId, login: 'renamed-user' })
    }
    if (path === '/repos/org/repo/collaborators/renamed-user/permission') {
      assert.equal(options.headers.authorization, 'Bearer installation-token')
      return Response.json({ permission: state.permission, user: { id: state.permissionUserId } })
    }
    assert.ok(['/repos/org/repo/branches', '/repos/org/repo/tags', '/repos/org/repo/contents/src/allowed'].includes(path), path)
    await state.duringRead()
    return Response.json(path.includes('/contents/') ? [{ name: 'entry.ts', path: 'src/allowed/entry.ts', type: 'file' }] : [{ name: 'main' }])
  })
  return { calls, state }
}

for (const [role, member, publicRepo, permission, allowed] of [
  ['admin', false, false, 'read', true],
  ['admin', false, false, 'none', false],
  ['admin', false, true, 'none', true],
  ['manage', true, false, 'read', true],
  ['manage', true, false, 'none', false],
  ['manage', true, true, 'none', true],
  ['manage', false, false, 'read', false],
  ['manage', false, true, 'read', false],
  // Any team member reads as a manager does: the code viewer's.
  ['triage', true, false, 'read', true],
  ['view', true, false, 'read', true],
  ['view', true, false, 'none', false],
  ['view', true, true, 'none', true],
  ['view', false, false, 'read', false],
  ['view', false, true, 'read', false],
  ['none', true, true, 'read', false],
]) {
  test(`the dropdown uses managed access and browsing requires both gates: ${role}, team=${member}, public=${publicRepo}, GitHub=${permission}`, async t => {
    const { request } = await fixture(t, { role, member, selectedRepo: privateRepo, tokens: userTokens, fixtureConfig: appConfig })
    const { calls } = githubFixture(t, { publicRepo, permission })
    const listing = await request({}, { route: 'browsable' })
    assert.equal(listing.status, role === 'none' ? 403 : 200)
    if (role !== 'none') assert.deepEqual(listing.body.repos, role === 'admin' || member ? [{ repoId: 1, fullName: 'org/repo' }] : [])
    assert.equal(calls.length, 0, 'listing repository names never calls GitHub')
    for (const route of ['refs', 'contents']) {
      const result = await request({ repoId: '1', ref: commit, path: 'src/allowed' }, { route })
      assert.equal(result.status, allowed ? 200 : role === 'none' ? 403 : 404)
      if (!allowed) assert.ok(!JSON.stringify(result.body).includes('entry.ts'))
    }
    if (role === 'none' || (role !== 'admin' && !member)) assert.equal(calls.length, 0, 'local authorization precedes all GitHub requests')
    if (!allowed) assert.ok(!calls.some(path => /\/(?:contents|branches|tags)(?:\/|$)/u.test(path)), 'denied users never trigger source or ref reads')
  })
}

for (const tokens of [null, { ...userTokens, expiresAt: 1 }]) {
  test(`a ${tokens ? 'expired' : 'missing'} GitHub credential allows public repositories only`, async t => {
    const { request } = await fixture(t, { role: 'admin', selectedRepo: privateRepo, tokens, fixtureConfig: appConfig })
    const { state, calls } = githubFixture(t)
    assert.deepEqual((await request({}, { route: 'browsable' })).body.repos, [{ repoId: 1, fullName: 'org/repo' }])
    assert.equal((await request({ repoId: '1', ref: commit })).status, 404)
    state.metadata = publicMetadata
    assert.deepEqual((await request({}, { route: 'browsable' })).body.repos, [{ repoId: 1, fullName: 'org/repo' }])
    assert.equal((await request({ repoId: '1', ref: commit, path: 'src/allowed' })).status, 200)
    assert.ok(!calls.includes('/user'))
  })
}

for (const visibility of ['private', 'internal', undefined]) {
  test(`stored public flags never bypass live ${visibility ?? 'unknown'} visibility`, async t => {
    const { request } = await fixture(t, { selectedRepo: { ...privateRepo, private: false }, tokens: userTokens, fixtureConfig: appConfig })
    const { state } = githubFixture(t, { permission: 'none' })
    state.metadata = { ...publicMetadata, visibility }
    assert.deepEqual((await request({}, { route: 'browsable' })).body.repos, [{ repoId: 1, fullName: 'org/repo' }])
    assert.equal((await request({ repoId: '1', ref: commit })).status, 404, 'virtual ancestor directories also require GitHub access')
  })
}

for (const mismatch of ['identity', 'permission', 'repository']) {
  test(`a mismatched ${mismatch} response fails closed`, async t => {
    const { request } = await fixture(t, { selectedRepo: privateRepo, tokens: userTokens, fixtureConfig: appConfig })
    const { state } = githubFixture(t)
    if (mismatch === 'identity') state.identityId = 99
    if (mismatch === 'permission') state.permissionUserId = 99
    if (mismatch === 'repository') state.metadata.id = 99
    assert.deepEqual((await request({}, { route: 'browsable' })).body.repos, [{ repoId: 1, fullName: 'org/repo' }])
    assert.equal((await request({ repoId: '1', ref: commit, path: 'src/allowed' })).status, 404)
  })
}

test('GitHub permission revocation or public visibility changes during reads suppress the results', async t => {
  const { request } = await fixture(t, { selectedRepo: privateRepo, tokens: userTokens, fixtureConfig: appConfig })
  const { state } = githubFixture(t)
  state.duringRead = () => { state.permission = 'none' }
  assert.equal((await request({ repoId: '1', ref: commit, path: 'src/allowed' })).status, 404)
  state.metadata = publicMetadata
  state.duringRead = () => { state.metadata = { ...publicMetadata, private: true, visibility: 'private' } }
  assert.equal((await request({ repoId: '1' }, { route: 'refs' })).status, 404)
})

test('the dropdown rechecks local team access and omits deactivated repositories', async t => {
  const { request, db, userId } = await fixture(t)
  t.mock.method(globalThis, 'fetch', () => { assert.fail('listing repository names must not call GitHub') })
  assert.deepEqual((await request({}, { route: 'browsable' })).body.repos, [{ repoId: 1, fullName: 'org/repo' }])
  await db.removeTeamMember('team', userId)
  assert.deepEqual((await request({}, { route: 'browsable' })).body.repos, [])
  assert.equal((await request({ repoId: '1' }, { route: 'refs' })).status, 404)
  await db.setUserRole(userId, 'admin')
  assert.equal((await request({}, { route: 'browsable' })).body.repos.length, 1)
  await db.deselectRepo(1)
  assert.deepEqual((await request({}, { route: 'browsable' })).body.repos, [])
  assert.equal((await request({ repoId: '1' }, { route: 'refs' })).status, 404)
})

test('GitHub failures leave the managed repository list available but never return source data', async t => {
  const { request } = await fixture(t, { selectedRepo: privateRepo, tokens: userTokens, fixtureConfig: appConfig })
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ message: 'unavailable' }, { status: 503 })))
  assert.deepEqual((await request({}, { route: 'browsable' })).body.repos, [{ repoId: 1, fullName: 'org/repo' }])
  for (const route of ['refs', 'contents']) {
    const result = await request({ repoId: '1', ref: commit }, { route })
    assert.equal(result.status, 502)
    assert.ok(!JSON.stringify(result.body).includes('org/repo'))
  }
})

for (const failure of ['token mint', 'authenticated metadata']) {
  test(`public repositories remain browsable after ${failure} fails, but anonymous fallback never grants nonpublic access`, async t => {
    const { request } = await fixture(t, { selectedRepo: privateRepo, fixtureConfig: appConfig })
    let metadata = publicMetadata
    let sourceReads = 0
    let revokeDuringRead = false
    const calls = []
    t.mock.method(globalThis, 'fetch', (url, options) => {
      const path = new URL(url).pathname
      const authorization = options.headers.authorization
      calls.push({ path, authorization })
      if (path === '/app/installations/7/access_tokens') {
        return Promise.resolve(failure === 'token mint' ? Response.json({}, { status: 404 }) : Response.json({ token: 'stale-installation' }))
      }
      if (path === '/repos/org/repo' || path === '/repositories/1') return Promise.resolve(authorization ? Response.json({}, { status: 403 }) : Response.json(metadata))
      assert.equal(authorization, undefined, 'fallback source reads must be anonymous too')
      assert.ok(['/repos/org/repo/branches', '/repos/org/repo/tags', '/repos/org/repo/contents/src/allowed'].includes(path), path)
      sourceReads++
      if (revokeDuringRead) metadata = { ...publicMetadata, private: true, visibility: 'private' }
      return Promise.resolve(Response.json(path.includes('/contents/') ? [{ name: 'entry.ts', path: 'src/allowed/entry.ts', type: 'file' }] : [{ name: 'main' }]))
    })
    assert.deepEqual((await request({}, { route: 'browsable' })).body.repos, [{ repoId: 1, fullName: 'org/repo' }])
    for (const route of ['refs', 'contents']) {
      assert.equal((await request({ repoId: '1', ref: commit, path: 'src/allowed' }, { route })).status, 200)
    }
    assert.equal(sourceReads, 3)
    assert.ok(!calls.some(call => call.path.includes('/collaborators/') || call.path === '/user'))

    for (const denied of [
      { ...publicMetadata, private: true, visibility: 'private' },
      { ...publicMetadata, visibility: 'internal' },
      { ...publicMetadata, visibility: undefined },
      { ...publicMetadata, id: 999 },
    ]) {
      metadata = denied
      assert.deepEqual((await request({}, { route: 'browsable' })).body.repos, [{ repoId: 1, fullName: 'org/repo' }])
      for (const route of ['refs', 'contents']) assert.equal((await request({ repoId: '1', ref: commit, path: 'src/allowed' }, { route })).status, 404)
      assert.equal(sourceReads, 3, 'unverified metadata never grants source reads')
    }
    metadata = publicMetadata
    revokeDuringRead = true
    // At a commit its listing is not yet kept for.
    assert.equal((await request({ repoId: '1', ref: 'b'.repeat(40), path: 'src/allowed' })).status, 404, 'public visibility is still rechecked after source reads')
  })
}

test('opening and refreshing the picker with 100 private repositories makes zero GitHub requests', async t => {
  const { request, db } = await fixture(t, { role: 'admin', selectedRepo: privateRepo, tokens: { ...userTokens, expiresAt: 1 }, fixtureConfig: appConfig })
  const repos = Array.from({ length: 100 }, (_, i) => ({ ...privateRepo, repoId: i + 1, fullName: i === 0 ? 'org/repo' : `org/repo${i + 1}` }))
  for (const item of repos.slice(1)) await db.selectRepo(item, Date.now())
  let calls = 0
  t.mock.method(globalThis, 'fetch', () => {
    calls++
    return Promise.resolve(Response.json({ message: 'API rate limit exceeded' }, { status: 403, headers: { 'x-ratelimit-remaining': '0' } }))
  })
  for (let i = 0; i < 2; i++) {
    const listing = await request({}, { route: 'browsable' })
    assert.equal(listing.status, 200)
    assert.deepEqual(listing.body.repos, repos.map(({ repoId, fullName }) => ({ repoId, fullName })).toSorted((a, b) => a.fullName.localeCompare(b.fullName)))
  }
  assert.equal(calls, 0, 'even expired credentials are left untouched until repository selection')
})

test('request credentials are isolated by installation and failed token lookups also coalesce', async t => {
  const repos = [privateRepo, { ...privateRepo, repoId: 2, fullName: 'org/second', installationId: 8 }, { ...privateRepo, repoId: 3, fullName: 'org/third' }]
  const minted = []
  t.mock.method(globalThis, 'fetch', (url, options) => {
    const path = new URL(url).pathname
    if (path.endsWith('/access_tokens')) {
      minted.push(path)
      return Promise.resolve(path.includes('/7/') ? Response.json({}, { status: 404 }) : Response.json({ token: 'installation-8' }))
    }
    assert.ok(path.startsWith('/repos/org/'))
    const id = path.endsWith('/repo') ? 1 : path.endsWith('/second') ? 2 : 3
    assert.equal(options.headers.authorization, id === 2 ? 'Bearer installation-8' : undefined)
    return Promise.resolve(Response.json({ ...publicMetadata, id, full_name: path.slice('/repos/'.length) }))
  })
  const browser = createRepositoryBrowser(appConfig, anonymous)
  assert.equal((await Promise.all(repos.map(item => browser.reader(item)))).length, 3)
  assert.deepEqual(minted.toSorted(), ['/app/installations/7/access_tokens', '/app/installations/8/access_tokens'])
})

test('reusing an installation token still rechecks user permissions, public visibility, and managed grants', async t => {
  const { request, db, userId } = await fixture(t, { selectedRepo: privateRepo, tokens: userTokens, fixtureConfig: appConfig })
  const { calls, state } = githubFixture(t)
  const params = { repoId: '1', ref: commit, path: 'src/allowed' }
  assert.equal((await request(params)).status, 200)
  assert.equal((await request(params)).status, 200)
  assert.equal(calls.filter(path => path.endsWith('/access_tokens')).length, 1)
  assert.equal(calls.filter(path => path === '/user').length, 2, 'identities remain request-local, each request\'s asked once')
  assert.equal(calls.filter(path => path.includes('/collaborators/')).length, 4)
  state.permission = 'none'
  assert.equal((await request(params)).status, 404)
  state.metadata = publicMetadata
  assert.equal((await request(params)).status, 200)
  state.metadata = { ...publicMetadata, private: true, visibility: 'private' }
  assert.equal((await request(params)).status, 404, 'a cached credential is not cached public visibility')
  state.permission = 'read'
  await db.removeTeamMember('team', userId)
  assert.equal((await request(params)).status, 404)
  assert.equal(calls.filter(path => path.endsWith('/access_tokens')).length, 1)
})

test('users share installation credentials without sharing private repository authorization', async () => {
  let mints = 0
  const permissions = []
  const fetch = (url, options) => {
    const path = new URL(url).pathname
    if (path.endsWith('/access_tokens')) {
      mints++
      return Promise.resolve(Response.json({ token: 'shared-installation', expires_at: new Date(Date.now() + 60 * 60_000).toISOString() }))
    }
    if (path === '/repos/org/repo') return Promise.resolve(Response.json({ ...publicMetadata, private: true, visibility: 'private' }))
    if (path === '/user') return Promise.resolve(Response.json(options.headers.authorization === 'Bearer alice' ? { id: 1, login: 'alice' } : { id: 2, login: 'bob' }))
    permissions.push(path)
    const alice = path.includes('/alice/')
    assert.equal(options.headers.authorization, 'Bearer shared-installation')
    return Promise.resolve(Response.json({ user: { id: alice ? 1 : 2 }, permission: alice ? 'read' : 'none' }))
  }
  await createRepositoryBrowser(appConfig, { githubUserId: 1, token: 'alice' }, fetch).reader(privateRepo)
  await assert.rejects(createRepositoryBrowser(appConfig, { githubUserId: 2, token: 'bob' }, fetch).reader(privateRepo), /no-repository/u)
  assert.equal(mints, 1)
  assert.deepEqual(permissions, ['/repos/org/repo/collaborators/alice/permission', '/repos/org/repo/collaborators/bob/permission'])
})

test('a request asks its GitHub identity once, its permission again after reading; an identity changed since fails the next request', async t => {
  const { request } = await fixture(t, { selectedRepo: privateRepo, tokens: userTokens, fixtureConfig: appConfig })
  const { calls, state } = githubFixture(t)
  state.duringRead = () => { state.identityId = 99 }
  assert.equal((await request({ repoId: '1', ref: commit, path: 'src/allowed' })).status, 200, 'the identity it began with')
  assert.deepEqual([calls.filter(path => path === '/user').length, calls.filter(path => path.includes('/collaborators/')).length], [1, 2], 'asked once, its permission twice')
  const response = await request({ repoId: '1', ref: commit, path: 'src/allowed' })
  assert.equal(response.status, 404)
  assert.ok(!JSON.stringify(response.body).includes('entry.ts'))
})

for (const installationId of [null, 7]) {
  test(`public refs and files use the user token without minting installation ${installationId}`, async t => {
    const { request } = await fixture(t, { selectedRepo: { ...repo, installationId }, tokens: userTokens, fixtureConfig: appConfig })
    const calls = []
    t.mock.method(globalThis, 'fetch', (url, options) => {
      const path = new URL(url).pathname
      calls.push(path)
      assert.equal(options.headers.authorization, 'Bearer login-token')
      if (path === '/repos/org/repo') return Promise.resolve(Response.json(publicMetadata))
      if (path.endsWith('/commits/heads%2Fmain')) return Promise.resolve(Response.json({ sha: commit }))
      if (path.endsWith('/branches')) return Promise.resolve(Response.json([{ name: 'main' }]))
      if (path.endsWith('/tags')) return Promise.resolve(Response.json([{ name: 'v1' }]))
      assert.equal(path, '/repos/org/repo/contents/src/allowed')
      return Promise.resolve(Response.json([{ name: 'entry.ts', path: 'src/allowed/entry.ts', type: 'file' }]))
    })
    assert.equal((await request({ repoId: '1' }, { route: 'refs' })).status, 200)
    assert.equal((await request({ repoId: '1', ref: 'heads/main', path: 'src/allowed' })).status, 200)
    assert.equal(calls.length, 8, 'no installation or identity lookups for live public access')
  })
}

test('a user token that can read private metadata does not bypass repository App authorization', async t => {
  const { request } = await fixture(t, { selectedRepo: repo, tokens: userTokens })
  const calls = []
  t.mock.method(globalThis, 'fetch', (url, options) => {
    calls.push(new URL(url).pathname)
    assert.equal(options.headers.authorization, 'Bearer login-token')
    return Promise.resolve(Response.json({ ...publicMetadata, private: true, visibility: 'private' }))
  })
  for (const route of ['refs', 'contents']) assert.equal((await request({ repoId: '1', ref: commit }, { route })).status, 404)
  assert.deepEqual(calls, ['/repos/org/repo', '/repos/org/repo'])
})

test('an unavailable login token can use the installation for public reads', async t => {
  const { request } = await fixture(t, { selectedRepo: { ...repo, installationId: 7 }, tokens: userTokens, fixtureConfig: appConfig })
  let userRequests = 0
  t.mock.method(globalThis, 'fetch', (url, options) => {
    const path = new URL(url).pathname
    if (path.endsWith('/access_tokens')) return Promise.resolve(Response.json({ token: 'installation-token' }))
    if (options.headers.authorization === 'Bearer login-token') {
      userRequests++
      assert.equal(path, '/repos/org/repo')
      return Promise.resolve(Response.json({}, { status: 401 }))
    }
    assert.equal(options.headers.authorization, 'Bearer installation-token')
    return Promise.resolve(Response.json(path === '/repos/org/repo' ? publicMetadata : [{ name: 'main' }]))
  })
  assert.equal((await request({ repoId: '1' }, { route: 'refs' })).status, 200)
  assert.equal(userRequests, 1)
})

for (const failure of [
  { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.ceil(Date.now() / 1000) + 300) }, message: 'API rate limit exceeded' },
  { status: 403, headers: { 'retry-after': '120' }, message: 'Secondary rate limit' },
  { status: 403, headers: {}, message: 'You have exceeded a secondary rate limit.' },
  { status: 429, headers: {}, message: 'Too many requests' },
]) {
  test(`rate limiting is surfaced without trying other credentials: ${failure.status}, ${failure.message}`, async t => {
    const { request } = await fixture(t, { selectedRepo: { ...repo, installationId: 7 }, tokens: userTokens, fixtureConfig: appConfig })
    const calls = []
    t.mock.method(globalThis, 'fetch', (url, options) => {
      calls.push(url)
      assert.equal(options.headers.authorization, 'Bearer login-token')
      return Promise.resolve(Response.json({ message: failure.message }, { status: failure.status, headers: failure.headers }))
    })
    for (const route of ['refs', 'contents']) {
      const response = await request({ repoId: '1', ref: commit }, { route })
      assert.equal(response.status, 429)
      assert.equal(response.body.error, 'github-rate-limited')
      assert.ok(Number(response.headers['retry-after']) >= 60)
    }
    assert.equal(calls.length, 2, 'one attempt per request, with no installation or anonymous retry')
  })
}

test('GitHub outages do not cause anonymous or installation fallback', async t => {
  const { request } = await fixture(t, { selectedRepo: privateRepo, tokens: userTokens, fixtureConfig: appConfig })
  const calls = []
  t.mock.method(globalThis, 'fetch', (url, options) => { calls.push([new URL(url).pathname, options.headers.authorization]); return Promise.resolve(Response.json({}, { status: 503 })) })
  const response = await request({ repoId: '1' }, { route: 'refs' })
  assert.equal(response.status, 502)
  assert.equal(response.body.error, 'github-status-503')
  // Who the user is asked, and the installation token minted (with the App's
  // own JWT), beside the metadata, as for a repository last known private;
  // the metadata is read with neither, nor anonymously.
  assert.deepEqual(calls.map(([path, authorization]) => [path, path.endsWith('/access_tokens') ? 'app' : authorization]).toSorted(),
    [['/app/installations/7/access_tokens', 'app'], ['/repos/org/repo', 'Bearer login-token'], ['/user', 'Bearer login-token']])
})

test('private refs fall back from the login token to installation reads and effective permission checks', async t => {
  const { request } = await fixture(t, { selectedRepo: privateRepo, tokens: userTokens, fixtureConfig: appConfig })
  const calls = []
  t.mock.method(globalThis, 'fetch', (url, options) => {
    const path = new URL(url).pathname
    const auth = options.headers.authorization
    calls.push({ path, auth })
    if (path.endsWith('/access_tokens')) return Promise.resolve(Response.json({ token: 'installation-token' }))
    if (path === '/user') {
      assert.equal(auth, 'Bearer login-token')
      return Promise.resolve(Response.json({ id: 1, login: 'user' }))
    }
    if (path === '/repos/org/repo' && auth === 'Bearer login-token') return Promise.resolve(Response.json({}, { status: 404 }))
    assert.equal(auth, 'Bearer installation-token')
    if (path === '/repos/org/repo') return Promise.resolve(Response.json({ ...publicMetadata, private: true, visibility: 'private' }))
    if (path.endsWith('/permission')) return Promise.resolve(Response.json({ permission: 'read', user: { id: 1 } }))
    assert.ok(path.endsWith('/branches') || path.endsWith('/tags'))
    return Promise.resolve(Response.json([{ name: 'main' }]))
  })
  assert.equal((await request({ repoId: '1' }, { route: 'refs' })).status, 200)
  assert.equal(calls.filter(call => call.path.endsWith('/permission')).length, 2)
  assert.equal(calls.filter(call => call.path.endsWith('/access_tokens')).length, 1)
})

test('rate limiting during installation-token minting is not retried anonymously', async t => {
  const { request } = await fixture(t, { selectedRepo: privateRepo, fixtureConfig: appConfig })
  const calls = []
  t.mock.method(globalThis, 'fetch', url => {
    calls.push(new URL(url).pathname)
    return Promise.resolve(Response.json({ message: 'rate limit exceeded' }, { status: 403, headers: { 'retry-after': '120' } }))
  })
  const response = await request({ repoId: '1' }, { route: 'refs' })
  assert.equal(response.status, 429)
  assert.equal(response.headers['retry-after'], '120')
  assert.deepEqual(calls, ['/app/installations/7/access_tokens'])
})

// A private repository GitHub tells `permission` of for the user each token is
// (`alice`'s, else `bob`'s), with an installation token; `calls` the paths asked.
const alicePermitted = { alice: 'read', bob: 'none' }
function privateGithub(permissions = alicePermitted) {
  const calls = []
  const fetch = (url, options) => {
    const path = new URL(url).pathname
    calls.push(path)
    if (path.endsWith('/access_tokens')) return Promise.resolve(Response.json({ token: 'installation', expires_at: new Date(Date.now() + 60 * 60_000).toISOString() }))
    if (path === '/repos/org/repo') return Promise.resolve(Response.json({ ...publicMetadata, private: true, visibility: 'private' }))
    const login = options.headers.authorization.startsWith('Bearer alice') ? 'alice' : 'bob'
    if (path === '/user') return Promise.resolve(Response.json({ id: login === 'alice' ? 1 : 2, login }))
    const asked = path.split('/').at(-2)
    return Promise.resolve(Response.json({ user: { id: asked === 'alice' ? 1 : 2 }, permission: permissions[asked] }))
  }
  return { fetch, calls, asked: () => calls.filter(path => !path.endsWith('/access_tokens')) }
}
const keptConfig = { ...appConfig, repositoryAccessCacheMs: 300_000 }
const alice = { githubUserId: 1, token: 'alice' }

test('concurrent cold private repository readers share metadata, identity, permission and token reads', async () => {
  const { fetch: github, calls, asked } = privateGithub()
  const fetch = async (url, options) => {
    await setImmediate()
    return github(url, options)
  }
  const readers = await Promise.all(Array.from({ length: 6 }, () => createRepositoryBrowser(keptConfig, alice, fetch).reader(privateRepo)))
  assert.equal(calls.length, 4, 'one metadata, identity, installation token and permission request')
  assert.equal(asked().length, 3)
  assert.ok(readers.every(reader => reader.readToken() === 'installation' && reader.permission() === 'read'))
  await Promise.all(readers.map(reader => reader.recheckAccess()))
  assert.equal(calls.length, 4, 'the access verdict still serves later checks')
})

test('GitHub\'s answer on a user\'s access to a repository is kept for them: rechecks and their next request answered as kept, asked again past it', async t => {
  const { fetch, asked } = privateGithub()
  const reader = await createRepositoryBrowser(keptConfig, alice, fetch).reader(privateRepo)
  assert.deepEqual(asked().toSorted(), ['/repos/org/repo', '/repos/org/repo/collaborators/alice/permission', '/user'])
  assert.deepEqual([reader.readToken(), reader.permission()], ['installation', 'read'])
  await reader.recheckAccess()
  const next = await createRepositoryBrowser(keptConfig, alice, fetch).reader(privateRepo)
  await next.recheckAccess()
  assert.equal(asked().length, 3, 'rechecked and asked again, as kept')
  assert.deepEqual([next.readToken(), next.permission()], ['installation', 'read'], 'with the credential and permission GitHub told')
  await createRepositoryBrowser(keptConfig, { githubUserId: 1, token: 'alice-refreshed' }, fetch).reader(privateRepo)
  assert.equal(asked().length, 6, 'another token of theirs asks for itself')
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 300_001 })
  await createRepositoryBrowser(keptConfig, alice, fetch).reader(privateRepo)
  assert.equal(asked().length, 9, 'asked again once it is older than kept')
})

test('access GitHub refuses is never kept, nor one user\'s kept access answered for another', async () => {
  const permissions = { alice: 'none', bob: 'none' }
  const { fetch, asked } = privateGithub(permissions)
  await assert.rejects(createRepositoryBrowser(keptConfig, alice, fetch).reader(privateRepo), /no-repository/u)
  permissions.alice = 'read'
  const reader = await createRepositoryBrowser(keptConfig, alice, fetch).reader(privateRepo)
  assert.equal(reader.permission(), 'read', 'granted since, asked again')
  await assert.rejects(createRepositoryBrowser(keptConfig, { githubUserId: 2, token: 'bob' }, fetch).reader(privateRepo), /no-repository/u)
  assert.ok(asked().includes('/repos/org/repo/collaborators/bob/permission'), 'another user asked of themselves')
})

test('a repository last known private asks who the user is as it asks for its metadata', { timeout: 5000 }, async () => {
  const { fetch: github } = privateGithub()
  const identity = Promise.withResolvers()
  // Its metadata answered only once who the user is was asked: none would be, asked after.
  const fetch = (url, options) => {
    const path = new URL(url).pathname
    if (path === '/user') identity.resolve()
    return path === '/repos/org/repo' ? identity.promise.then(() => github(url, options)) : github(url, options)
  }
  const reader = await createRepositoryBrowser(appConfig, alice, fetch).reader(privateRepo)
  assert.equal(reader.permission(), 'read')
})

test('a repository last known private mints the installation token as it asks for its metadata, in as many calls', { timeout: 5000 }, async () => {
  const { fetch: github, calls } = privateGithub()
  const minted = Promise.withResolvers()
  // Its metadata answered only once the token was asked for: none would be, minted after.
  const fetch = (url, options) => {
    const path = new URL(url).pathname
    if (path.endsWith('/access_tokens')) minted.resolve()
    return path === '/repos/org/repo' ? minted.promise.then(() => github(url, options)) : github(url, options)
  }
  const reader = await createRepositoryBrowser(appConfig, alice, fetch).reader(privateRepo)
  assert.deepEqual([reader.readToken(), reader.permission()], ['installation', 'read'])
  assert.equal(calls.length, 4, 'one metadata, identity, installation token and permission request')
})

test('a repository last known private, public since, mints the installation token without waiting for it', { timeout: 5000 }, async () => {
  const calls = [], mint = Promise.withResolvers()
  const fetch = url => {
    const path = new URL(url).pathname
    calls.push(path)
    if (path.endsWith('/access_tokens')) return mint.promise
    return Promise.resolve(Response.json(path === '/user' ? { id: 1, login: 'alice' } : publicMetadata))
  }
  // Answered with the user's token while the mint is still unanswered.
  const reader = await createRepositoryBrowser(appConfig, alice, fetch).reader(privateRepo)
  assert.deepEqual([reader.readToken(), reader.permission()], ['alice', null])
  assert.deepEqual(calls.toSorted(), ['/app/installations/7/access_tokens', '/repos/org/repo', '/user'])
  mint.resolve(Response.json({ token: 'installation', expires_at: new Date(Date.now() + 60 * 60_000).toISOString() }))
})

test('a public repository read anonymously is kept so too, with no credential', async () => {
  const calls = []
  const fetch = url => { calls.push(new URL(url).pathname); return Promise.resolve(Response.json(publicMetadata)) }
  for (let i = 0; i < 3; i++) assert.equal((await createRepositoryBrowser(keptConfig, anonymous, fetch).reader(repo)).readToken(), null)
  assert.deepEqual(calls, ['/repos/org/repo'])
})

test('access read with a token GitHub rejects since is kept no longer: the next check asks again, falling back as it does', async () => {
  let revoked = false
  const calls = []
  const fetch = (url, options) => {
    const path = new URL(url).pathname
    calls.push([path, options.headers.authorization ?? null])
    if (revoked && options.headers.authorization === 'Bearer alice') return Promise.resolve(Response.json({ message: 'Bad credentials' }, { status: 401 }))
    return Promise.resolve(Response.json(path === '/repos/org/repo' ? publicMetadata : []))
  }
  assert.equal((await createRepositoryBrowser(keptConfig, alice, fetch).reader(repo)).readToken(), 'alice')
  revoked = true
  const kept = await createRepositoryBrowser(keptConfig, alice, fetch).reader(repo)
  assert.equal(kept.readToken(), 'alice', 'answered as kept')
  await assert.rejects(kept.refs(), GithubApiError)
  const next = await createRepositoryBrowser(keptConfig, alice, fetch).reader(repo)
  assert.equal(next.readToken(), null, 'asked again, read anonymously')
  assert.deepEqual(calls.filter(([path]) => path === '/repos/org/repo'), [['/repos/org/repo', 'Bearer alice'], ['/repos/org/repo', 'Bearer alice'], ['/repos/org/repo', null]])
})

test('a private repository\'s access, read with the installation\'s token, is kept no longer once GitHub rejects the user\'s', async () => {
  const { fetch: github, asked } = privateGithub()
  let revoked = false
  const fetch = (url, options) => revoked && options.headers.authorization === 'Bearer alice'
    ? Promise.resolve(Response.json({ message: 'Bad credentials' }, { status: 401 })) : github(url, options)
  assert.equal((await createRepositoryBrowser(keptConfig, alice, fetch).reader(privateRepo)).readToken(), 'installation')
  assert.equal((await createRepositoryBrowser(keptConfig, alice, fetch).reader(privateRepo)).readToken(), 'installation', 'answered as kept')
  assert.equal(asked().length, 3)
  revoked = true
  // Any read with their token GitHub rejects, another repository's or their own.
  await assert.rejects(githubJson('https://api.github.com/user', 'alice', fetch), GithubApiError)
  // Asked again: who they are, with their token, GitHub refuses.
  await assert.rejects(createRepositoryBrowser(keptConfig, alice, fetch).reader(privateRepo), GithubApiError)
  assert.ok(asked().length > 3, 'GitHub asked again')
})

// GitHub as it answers of repository 1 renamed `name` from org/repo: by its
// old name, a redirect to it by its id, the rest of what was asked kept, or,
// where another repository has taken that name since (`taken`), that one;
// by its id and by its name, it.
function renamedGithub(state, { taken = false } = {}) {
  const answer = (url, options) => {
    assert.equal(options.redirect, 'manual')
    const { pathname } = new URL(url)
    state.paths.push(pathname)
    const base = `/repos/${state.name}`
    if (pathname === '/repositories/1' || pathname === base) return Response.json({ ...publicMetadata, full_name: state.name })
    if (pathname.startsWith(`${base}/`)) {
      const rest = pathname.slice(base.length)
      if (rest === '/branches') return Response.json([{ name: 'main', commit: { sha: commit } }])
      if (rest === '/tags') return Response.json([])
      if (rest.startsWith('/commits/')) return Response.json({ sha: commit })
      assert.equal(rest, '/contents/src/allowed')
      return Response.json([{ name: 'entry.ts', path: 'src/allowed/entry.ts', type: 'file' }])
    }
    if (taken && pathname === '/repos/org/repo') return Response.json({ ...publicMetadata, id: 2 })
    assert.match(pathname, /^\/repos\/org\/repo(?:\/|$)/u)
    return new Response(null, { status: 301, headers: { location: `https://api.github.com/repositories/1${pathname.slice('/repos/org/repo'.length)}` } })
  }
  return (url, options) => Promise.resolve().then(() => answer(url, options))
}

for (const taken of [false, true]) {
  test(`a repository GitHub renamed is browsed by its new name and renamed here, its old name an alias of it${taken ? ' but where GitHub gives it another' : ''}`, async t => {
    const { db, request } = await fixture(t, { role: 'admin' })
    const state = { name: 'org/renamed', paths: [] }
    t.mock.method(globalThis, 'fetch', renamedGithub(state, { taken }))
    const refs = await request({ repoId: '1' }, { route: 'refs' })
    assert.equal(refs.status, 200)
    assert.deepEqual(refs.body.branches, ['main'])
    assert.deepEqual(state.paths.slice(0, 2), ['/repos/org/repo', '/repositories/1'], 'asked by its id once its name is moved')
    const [renamed] = await db.listSelectedRepos()
    assert.equal(renamed.fullName, 'org/renamed')
    assert.equal(renamed.htmlUrl, 'https://github.com/org/renamed')
    assert.deepEqual((await db.listRepositoryAliases()).map(({ id: _id, ...alias }) => ({ ...alias })),
      taken ? [] : [{ oldRepo: 'org/repo', oldPath: '', repoId: 1, newPath: '' }])
    assert.deepEqual((await request({}, { route: 'browsable' })).body.repos, [{ repoId: 1, fullName: 'org/renamed' }])

    state.paths.length = 0
    assert.equal((await request({ repoId: '1', ref: commit, path: 'src/allowed' })).status, 200)
    assert.ok(state.paths.length > 0 && state.paths.every(path => path.startsWith('/repos/org/renamed')), 'by its new name alone since')
    assert.deepEqual(await db.getRepositoryImportLocation('org/repo', 'src'), { repoId: taken ? null : 1, directory: 'src' })
  })
}

test('access kept from before GitHub renamed a repository is asked again once a read finds it moved, the read made by its new name', async () => {
  const keeping = { ...config, repositoryAccessCacheMs: 60_000 }
  const state = { name: 'org/repo', paths: [] }
  const github = renamedGithub(state)
  const renames = []
  const renamed = (current, from, redirected) => { renames.push([current.fullName, from, redirected]); return Promise.resolve() }
  await (await createRepositoryBrowser(keeping, anonymous, github, renamed).reader({ ...repo })).refs()
  state.name = 'org/renamed'
  state.paths.length = 0
  const stale = { ...repo }
  const reader = await createRepositoryBrowser(keeping, anonymous, github, renamed).reader(stale)
  assert.deepEqual(state.paths, [], 'access as kept')
  assert.deepEqual((await reader.refs()).branches, ['main'])
  assert.equal(stale.fullName, 'org/renamed')
  assert.equal(stale.htmlUrl, 'https://github.com/org/renamed')
  assert.deepEqual(renames, [['org/renamed', 'org/repo', true]], 'once, however many reads found it moved')
  assert.deepEqual(state.paths.filter(path => !path.startsWith('/repos/org/renamed/')).toSorted(), ['/repos/org/repo', '/repos/org/repo/branches', '/repos/org/repo/tags', '/repositories/1'])
  assert.equal(await reader.commit('heads/main'), commit)
  assert.equal(state.paths.at(-1), '/repos/org/renamed/commits/heads%2Fmain')

  state.paths.length = 0
  const unchanged = await createRepositoryBrowser(keeping, anonymous, github).reader({ ...repo, fullName: 'org/renamed' })
  assert.deepEqual(state.paths, [], 'access kept by its new name')
  assert.equal(unchanged.defaultBranch, 'main')
})
