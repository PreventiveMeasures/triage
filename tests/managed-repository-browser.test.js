import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createRepositoryBrowser, scopedDirectory } from '../server-managed/repository-browser.ts'
import { GithubApiError } from '../server-managed/github-errors.ts'
import { githubJson } from '../server-managed/github-requests.ts'
import { openDbFile } from './_managed-db-file.js'
import { config, mockGithub, publicMetadata, repo, userTokens } from './_managed-repository.js'
import { ask, connectRepo, openDb, routesOf, signIn } from './_managed-server.js'

const commit = 'a'.repeat(40)
const anonymous = { githubUserId: 1, token: null }
const appConfig = { ...config, githubAppId: '1', githubAppPrivateKey: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }) }
const privateRepo = { ...repo, private: true, installationId: 7 }
const privateMetadata = { ...publicMetadata, private: true, visibility: 'private' }
const file = (name, directory = '') => ({ name, path: directory ? `${directory}/${name}` : name, type: 'file' })
const ENTRY = file('entry.ts', 'src/allowed')
const base64 = text => ({ encoding: 'base64', size: Buffer.byteLength(text), content: Buffer.from(text).toString('base64') })
const installationToken = token => ({ token, expires_at: new Date(Date.now() + 60 * 60_000).toISOString() })
const isMint = path => path.endsWith('/access_tokens')
const isPermission = path => path.includes('/collaborators/')

// GitHub answering of org/repo: its `metadata`, `branches`, `tags`, the
// `commits` a revision is at, the `contents` of a directory and others of its
// parts as told, each what it answers or, given the rest of the path and the
// query, what tells it. Anything else asked fails, as does any asked without
// `authorization`, where one is given; the paths asked.
function githubRepo(t, { authorization, ...parts } = {}) {
  const answers = { metadata: publicMetadata, branches: [], tags: [], commits: { sha: commit }, ...parts }
  const asked = []
  mockGithub(t, ({ origin, pathname, searchParams }, { headers, method, redirect }) => {
    asked.push(pathname)
    assert.equal(origin, 'https://api.github.com')
    assert.deepEqual([method, redirect], ['GET', 'manual'], 'read, no redirect followed')
    if (authorization) assert.equal(headers.authorization, authorization)
    const [whole, part = 'metadata', rest = ''] = /^\/repos\/org\/repo(?:\/(git\/\w+|\w+)(?:\/(.*))?)?$/u.exec(pathname) ?? []
    assert.ok(whole && part in answers, pathname)
    const answer = answers[part]
    return typeof answer === 'function' ? answer(decodeURIComponent(rest), searchParams) : answer
  })
  return asked
}
const failed = (status, body = {}, headers = {}) => Response.json(body, { status, headers })

// A server of `selectedRepo`, a team given `src/allowed` of it (`grant`, another
// path), read by one signed in with `role`, a `member` of the team or not: their
// requests of a route, by name of its refs, of a directory's contents, and of
// the repositories browsable; `responses` each body as it was sent, `selected`
// the repository as the database has it.
async function fixture(t, { role = 'manage', selectedRepo = repo, member = true, tokens = null, fixtureConfig = config } = {}) {
  const db = openDb(t)
  const session = await signIn(db, 'manager', { role, tokens })
  const { userId } = session
  await connectRepo(db, { repo: selectedRepo, path: 'src/allowed', member: member ? session : null })
  const handler = routesOf(db, { config: fixtureConfig }), responses = []
  const recording = (req, res) => {
    const { end } = res
    res.end = body => { responses.push(body); return end.call(res, body) }
    return handler(req, res)
  }
  const request = (query, { method, signedIn = true, route = 'contents' } = {}) =>
    ask(recording, `/api/admin/repositories/${route}?${new URLSearchParams(query)}`, { method, session: signedIn ? session : null })
  Object.assign(request, {
    refs: query => request({ repoId: '1', ...query }, { route: 'refs' }),
    contents: (ref = commit, path = 'src/allowed') => request({ repoId: '1', ref, path }),
    browsable: async () => (await request({}, { route: 'browsable' })).body.repos,
  })
  const selected = async () => (await db.listSelectedRepos())[0]
  const grant = async path => { await db.removeTeamRepo('team', 1); await db.setTeamRepo('team', 1, path) }
  return { db, userId, responses, request, selected, grant }
}
// Of a private repository, by one signed in to GitHub, the App configured.
const appFixture = (t, options) => fixture(t, { selectedRepo: privateRepo, tokens: userTokens, fixtureConfig: appConfig, ...options })
const BROWSABLE = [{ repoId: 1, fullName: 'org/repo' }]

test('a full page of branches by name leaving the default branch out: its commit read apart, none where that fails', async t => {
  const head = 'c'.repeat(40)
  let answered = true
  const asked = githubRepo(t, { branches: Array.from({ length: 100 }, (_, at) => ({ name: `claude/b${at}`, commit: { sha: commit } })),
    'git/ref': ref => ref === 'heads/main' && answered ? { ref: 'refs/heads/main', object: { sha: head, type: 'commit' } } : null })
  const reader = await createRepositoryBrowser(config, anonymous).reader(repo)
  const refs = await reader.refs()
  assert.equal(refs.branchCommits.length, 101)
  assert.deepEqual(refs.branchCommits.at(-1), { name: 'main', sha: head })
  assert.ok(asked.includes('/repos/org/repo/git/ref/heads/main'))
  answered = false
  assert.equal((await reader.refs()).branchCommits.length, 100, 'none where it fails, the rest listed all the same')
})

test('repository reader pins branches/tags to commits and only returns directory metadata', async t => {
  const calls = githubRepo(t, { branches: [{ name: 'main', commit: { sha: commit } }, { name: 'feature/a' }],
    tags: [{ name: 'v1', commit: { sha: commit } }, { name: 'v0', commit: { sha: 'short' } }, { name: 'bare' }],
    contents: (directory, query) => {
      assert.deepEqual([directory, query.get('ref')], ['src', commit])
      return [{ ...file('a.ts', 'src'), content: 'never return source' }, { ...file('external', 'src'), submodule_git_url: 'https://example.com' }, file('leak', 'private')]
    } })
  const reader = await createRepositoryBrowser(config, anonymous).reader(repo)
  assert.deepEqual(await reader.refs(), { defaultBranch: 'main', branches: ['main', 'feature/a'], tags: ['v1', 'v0', 'bare'],
    branchCommits: [{ name: 'main', sha: commit }], tagCommits: [{ name: 'v1', sha: commit }], tagsComplete: true })
  assert.equal(await reader.commit('heads/feature/a'), commit)
  assert.equal(await reader.commit('tags/v1'), commit)
  const count = calls.length
  assert.equal(await reader.commit(commit), commit)
  assert.equal(calls.length, count, 'navigation reuses the pinned SHA')
  assert.deepEqual(await reader.directory('src', commit), { entries: [file('a.ts', 'src'), { name: 'external', path: 'src/external', type: 'submodule' }], limited: false })
  assert.ok(calls.includes('/repos/org/repo/commits/heads%2Ffeature%2Fa'))
  assert.equal(calls.at(-1), '/repos/org/repo/contents/src')
  await assert.rejects(createRepositoryBrowser(config, anonymous, () => Promise.resolve(Response.json(privateMetadata))).reader(privateRepo), /no-repository/u)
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
  githubRepo(t, { metadata: () => ({ ...publicMetadata, default_branch: defaultBranch }), branches: Array.from({ length: 100 }, (_, i) => ({ name: `feature-${i}` })),
    commits: ref => { commits.push(ref); return { sha: commit } },
    contents: directory => { assert.equal(directory, 'src/allowed'); return [ENTRY] } })
  const refs = await request.refs()
  assert.equal(refs.status, 200)
  assert.equal(refs.body.defaultBranch, 'release/current')
  assert.equal(refs.body.branches.length, 100)
  assert.ok(!refs.body.branches.includes(refs.body.defaultBranch))
  assert.equal((await request.contents(`heads/${refs.body.defaultBranch}`)).status, 200)
  assert.equal((await request({ repoId: '1', path: 'src/allowed' })).status, 200)
  assert.deepEqual(commits, ['heads/release/current', 'heads/release/current'])

  defaultBranch = undefined
  assert.equal((await request.refs()).body.defaultBranch, '')
  assert.equal((await request({ repoId: '1', path: 'src/allowed' })).status, 200)
  assert.equal(commits.at(-1), 'HEAD', 'missing live metadata never falls back to a stale stored branch')
})

for (const [first, second] of [['refs', 'contents'], ['contents', 'refs']]) {
  test(`refs withDefault reads cached default contents concurrently and waits for ${second}`, async t => {
    const { db, request, responses, selected } = await fixture(t, { role: 'admin' })
    await db.cacheRepoDefaultBranch(await selected(), 'main')
    const held = { contents: Promise.withResolvers(), refs: Promise.withResolvers() }
    const asked = githubRepo(t, { branches: () => held.refs.promise.then(() => [{ name: 'main' }]), tags: [{ name: 'v1' }],
      commits: ref => ref === 'heads/main' ? { sha: commit } : null,
      contents: (directory, query) => {
        assert.deepEqual([directory, query.get('ref')], ['', commit])
        return held.contents.promise.then(() => [file('entry.ts')])
      } })
    const pending = request.refs({ withDefault: 'true' })
    await setImmediate()
    assert.ok(asked.includes('/repos/org/repo/branches'))
    assert.ok(asked.includes('/repos/org/repo/contents/'), 'contents starts while refs are still pending')
    assert.deepEqual(responses, [])
    held[first].resolve()
    await setImmediate()
    assert.deepEqual(responses, [], 'neither half is sent early')
    held[second].resolve()
    const answer = await pending
    assert.deepEqual({ ...answer, headers: answer.headers }, { status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }, body: {
      defaultBranch: 'main', branches: ['main'], tags: ['v1'], branchCommits: [], tagCommits: [], defaultContents: { entries: [file('entry.ts')], limited: false, path: '', commit },
    } })
    assert.equal(responses.length, 1)
  })
}

for (const deleted of [false, true]) {
  test(`refs withDefault replaces a ${deleted ? 'deleted' : 'renamed'} cached default before responding`, async t => {
    const { db, request, responses, selected } = await fixture(t, { role: 'admin' })
    await db.cacheRepoDefaultBranch(await selected(), 'old/default')
    const commits = [], currentCommit = 'b'.repeat(40), listed = Promise.withResolvers(), old = Promise.withResolvers()
    githubRepo(t, { metadata: { ...publicMetadata, default_branch: 'release/current' }, branches: () => listed.promise,
      async commits(ref) {
        commits.push(ref)
        if (ref === 'heads/old/default') return old.promise
        assert.equal(ref, 'heads/release/current')
        assert.equal((await selected()).cachedDefaultBranch, 'release/current', 'the cache is updated before refetching')
        return { sha: currentCommit }
      },
      contents: (directory, query) => {
        assert.equal(directory, '')
        return [file(query.get('ref') === currentCommit ? 'current.ts' : 'stale.ts')]
      } })
    const pending = request.refs({ withDefault: 'true' })
    await setImmediate()
    listed.resolve([{ name: 'feature' }])
    await setImmediate()
    assert.deepEqual(commits, ['heads/old/default'], 'replacement waits for the original contents attempt too')
    assert.deepEqual(responses, [])
    old.resolve(deleted ? failed(404) : { sha: commit })
    const result = await pending
    assert.equal(result.status, 200)
    assert.equal(result.body.defaultBranch, 'release/current')
    assert.deepEqual(result.body.branches, ['feature'], 'the default need not occur on the first suggestions page')
    assert.deepEqual(result.body.defaultContents.entries, [file('current.ts')])
    assert.equal(result.body.defaultContents.commit, currentCommit)
    assert.deepEqual(commits, ['heads/old/default', 'heads/release/current'])
    assert.equal(responses.length, 1)
  })
}

test('a directory\'s listing at a commit, which never changes, is kept for every reader: its branch\'s head asked as ever, the listing not again', async t => {
  const { request } = await fixture(t, { role: 'admin' })
  let head = commit
  const asked = githubRepo(t, { commits: ref => ref === 'heads/main' ? { sha: head } : null, contents: (directory, query) => {
    assert.equal(directory, 'src')
    return [file(query.get('ref') === commit ? 'a.ts' : 'b.ts', 'src')]
  } })
  const times = part => asked.filter(path => path.includes(`/${part}/`)).length
  const listed = async () => (await request.contents('heads/main', 'src')).body
  for (let i = 0; i < 2; i++) assert.deepEqual(await listed(), { entries: [file('a.ts', 'src')], limited: false, path: 'src', commit })
  assert.equal(times('contents'), 1, 'listed once')
  assert.equal(times('commits'), 2, 'the head asked each time')
  head = 'b'.repeat(40)
  assert.deepEqual((await listed()).entries, [file('b.ts', 'src')], 'the head moved on: listed at it')
  assert.equal(times('contents'), 2)
  // The commit alone, as an Activity view opens at: none listed.
  head = 'c'.repeat(40)
  assert.deepEqual((await request({ repoId: '1', ref: 'heads/main', path: 'src', listing: 'none' })).body, { path: 'src', commit: head })
  assert.equal(times('contents'), 2)
})

test('refs withDefault populates a cold cache and can clear a missing default', async t => {
  const { request, selected } = await fixture(t, { role: 'admin' })
  assert.equal((await selected()).cachedDefaultBranch, null)
  let commitReads = 0, defaultBranch = 'main'
  githubRepo(t, { metadata: () => ({ ...publicMetadata, default_branch: defaultBranch }), contents: [], async commits() {
    commitReads++
    if (!defaultBranch) return null
    assert.equal((await selected()).cachedDefaultBranch, 'main')
    return { sha: commit }
  } })
  const cold = await request.refs({ withDefault: 'true' })
  assert.equal(cold.status, 200)
  assert.equal(cold.body.defaultContents.commit, commit)
  assert.equal(commitReads, 1)
  assert.equal((await selected()).cachedDefaultBranch, 'main')
  defaultBranch = ''
  const missing = await request.refs({ withDefault: 'true' })
  assert.equal(missing.status, 200)
  assert.equal(missing.body.defaultContents, null)
  assert.equal((await selected()).cachedDefaultBranch, null)
  const plain = await request.refs({ withDefault: 'false' })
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
  const configId = 'd'.repeat(40), configText = base64(JSON.stringify({ entries: { 'index.ts': {} } }))
  const listed = []
  const sized = (name, directory, size = 1, sha = 'e'.repeat(40)) => ({ ...file(name, directory), size, sha })
  githubRepo(t, { commits: ref => ref === 'heads/main' ? { sha: commit } : null, 'git/blobs': id => id === configId ? configText : null, contents: (directory, query) => {
    assert.equal(query.get('ref'), commit)
    listed.push(directory)
    if (failing.includes(directory)) return failed(500)
    if (!directory) return root.map(name => sized(name))
    if (!directories.includes(directory)) return null
    return [sized('index.ts', directory), ...bare.includes(directory) ? [] : [sized('stasis.config.json', directory, configText.size, configId)]]
  } })
  const { status, body } = await request.refs({ withDefault: 'true' })
  assert.equal(status, 200)
  assert.equal(body.defaultContents.path, '')
  return { body, listed }
}

test('Create a bundle opens at the directory of the one stasis.config.json the dependency review names, where the root holds none', async t => {
  const { body, listed } = await openedAt(t, { paths: ['package-lock.json', 'packages/app/stasis.config.json'] })
  assert.deepEqual(body.configContents, { path: 'packages/app', commit, limited: false, configEntryPoints: ['packages/app/index.ts'], entries: [
    file('index.ts', 'packages/app'), file('stasis.config.json', 'packages/app')] })
  assert.deepEqual(body.defaultContents.entries, [file('README.md')], 'beside the root, to browse back to')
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
  githubRepo(t, { branches: [{ name: 'main' }], tags: () => tags, commits: ref => ({ sha: ref === 'tags/beyond' ? tagged : commit }), contents: [] })
  const refs = await request.refs()
  assert.deepEqual(refs.body, { defaultBranch: 'main', branches: ['main'], tags: ['v1', 'v2'], branchCommits: [],
    tagCommits: [{ name: 'v1', sha: commit }, { name: 'v2', sha: tagged }] })
  assert.deepEqual(await db.listGithubCommitTags(keys), [{ key: keys[0], name: 'v1' }, { key: keys[1], name: 'v2' }])

  tags = Array.from({ length: 100 }, (_, i) => ({ name: `t${i}`, commit: { sha: commit } }))
  assert.equal((await request.refs()).status, 200)
  assert.equal((await db.listGithubCommitTags(keys)).length, 102, 'a full page may leave tags out, so the others stay')
  assert.equal((await request.contents('tags/beyond', '')).body.commit, tagged)
  assert.equal((await request.contents('heads/main', '')).status, 200)
  assert.deepEqual((await db.listGithubCommitTags([keys[1]])).map(tag => tag.name), ['beyond', 'v2'], 'a tag the revision input resolves is kept')

  tags = [{ name: 'v1', commit: { sha: tagged } }]
  await request.refs()
  assert.deepEqual(await db.listGithubCommitTags(keys), [{ key: keys[1], name: 'v1' }], 'a complete listing drops deleted tags and moves retagged ones')
})

test('browser responses recheck managed access after refreshing the tag cache', async t => {
  const { db, request, userId } = await fixture(t)
  githubRepo(t, { tags: [{ name: 'v1', commit: { sha: commit } }], contents: [] })
  const refresh = db.refreshGithubTags
  t.mock.method(db, 'refreshGithubTags', async (...args) => {
    await refresh(...args)
    await db.removeTeamMember('team', userId)
  })
  for (const read of [() => request.refs(), () => request.contents('tags/v1')]) {
    await db.setTeamMember('team', userId, { dependencies: true, security: true })
    const response = await read()
    assert.equal(response.status, 404, 'access revoked during the cache write suppresses the result')
    assert.equal(response.body.tags, undefined)
    assert.equal(response.body.entries, undefined)
  }
  assert.deepEqual(await db.listGithubCommitTags([`1:${commit}`]), [{ key: `1:${commit}`, name: 'v1' }], 'tags read with verified access stay cached')
})

test('an older overlapping tag listing cannot restore tags a newer one deleted', async t => {
  const { db, request, userId } = await fixture(t, { role: 'admin' })
  const listed = Promise.withResolvers(), stale = Promise.withResolvers()
  let first = true
  githubRepo(t, { tags: () => {
    if (!first) return []
    first = false
    listed.resolve()
    return stale.promise
  } })
  const older = request.refs()
  await listed.promise
  // A different credential starts an independent read while the anonymous
  // one is pending; identical reads now share that pending response.
  await db.setUserTokens(userId, { ...userTokens, accessToken: 'new-token' })
  assert.equal((await request.refs()).status, 200)
  stale.resolve([{ name: 'deleted', commit: { sha: commit } }])
  assert.equal((await older).status, 200)
  assert.deepEqual(await db.listGithubCommitTags([`1:${commit}`]), [])
})

for (const failure of ['refs', 'contents']) {
  test(`refs withDefault suppresses the full response when ${failure} fails`, async t => {
    const { db, request, responses, selected } = await fixture(t, { role: 'admin' })
    await db.cacheRepoDefaultBranch(await selected(), 'main')
    const contents = Promise.withResolvers()
    githubRepo(t, { branches: failure === 'refs' ? () => failed(503) : [{ name: 'main' }], contents: () => contents.promise })
    const pending = request.refs({ withDefault: 'true' })
    await setImmediate()
    assert.deepEqual(responses, [])
    contents.resolve(failure === 'contents' ? failed(404) : [])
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
  githubRepo(t, { metadata: () => metadata, async commits(ref) {
    assert.equal(ref, 'heads/main')
    await duringRead()
    return { sha: commit }
  }, contents: () => assert.fail('scoped ancestors never fetch the upstream root directory') })
  const query = { withDefault: 'true' }
  const result = await request.refs(query)
  assert.equal(result.status, 200)
  assert.deepEqual(result.body.defaultContents, { entries: [{ name: 'src', path: 'src', type: 'dir' }], limited: false,
    path: '', commit, configEntryPoints: [], packageEntryPoints: [], solidityEntryPoints: [], soliditySuggestionsLimited: false })
  duringRead = () => db.removeTeamMember('team', userId)
  assert.equal((await request.refs(query)).status, 404)
  await db.setTeamMember('team', userId, { dependencies: true, security: true })
  duringRead = () => { metadata = privateMetadata }
  assert.equal((await request.refs(query)).status, 404)
})

test('SQLite upgrades repository default caches as nullable and preserves selection metadata', async t => {
  const { db: older, reopen } = await openDbFile(t)
  await older.selectRepo(repo, 1)
  let db = await reopen(legacy => legacy.exec('ALTER TABLE managed_selected_repo DROP COLUMN cached_default_branch'))
  let [selected] = await db.listSelectedRepos()
  assert.equal(selected.cachedDefaultBranch, null)
  assert.equal(await db.cacheRepoDefaultBranch(selected, 'release'), true)
  db = await reopen()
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
  const asked = githubRepo(t, { async contents(directory) {
    assert.equal(directory, 'src/allowed')
    directoryReads++
    await duringRead()
    return [ENTRY]
  } })
  const params = { repoId: '1', ref: commit }
  assert.equal((await request(params, { signedIn: false })).status, 401)
  assert.equal((await request(params, { method: 'POST' })).status, 405)
  assert.equal((await request({ ...params, path: '../private' })).status, 400)
  assert.equal((await request({ ...params, repoId: '2' })).status, 404)
  assert.equal((await request.contents(commit, 'private')).status, 404)
  assert.deepEqual((await request(params)).body.entries, [{ name: 'src', path: 'src', type: 'dir' }])
  assert.equal(directoryReads, 0, 'ancestor navigation never reads unauthorized directory listings')
  assert.equal(asked.length, 2, 'ancestor navigation still checks live GitHub access')
  assert.equal((await request.contents()).body.entries[0].name, 'entry.ts')
  // A listing kept for its commit is read once; one at another commit is read.
  duringRead = () => db.removeTeamMember('team', userId)
  assert.equal((await request.contents('b'.repeat(40))).status, 404, 'membership revoked while reading')
  // A member at the view role reads as a manager does; one with no role, nothing.
  duringRead = async () => {}
  await db.setUserRole(userId, 'view')
  assert.equal((await request.contents()).status, 404, 'not on the team')
  await db.setTeamMember('team', userId, { dependencies: false, security: false })
  assert.equal((await request.contents()).body.entries[0].name, 'entry.ts')
  assert.equal((await request.contents(commit, 'private')).status, 404, 'within their grants alone')
  await db.setUserRole(userId, 'none')
  assert.equal((await request.refs()).status, 403)
})

function packageFixture(t) {
  const manifest = base64(JSON.stringify({ main: './index.js', exports: { './cli': './bin/cli.js' }, bin: { cli: './bin/cli.js' }, description: 'do not return raw contents' }))
  const state = {
    metadata: publicMetadata, duringBlob: async () => {}, commit, blob: manifest,
    entry: { ...file('package.json', 'src/allowed'), size: manifest.size, sha: 'b'.repeat(40), download_url: 'https://untrusted.invalid/package.json' },
  }
  const calls = githubRepo(t, { authorization: 'Bearer login-token', metadata: () => state.metadata,
    contents: (directory, query) => {
      assert.deepEqual([directory, query.get('ref')], ['src/allowed', state.commit])
      return state.entry ? [state.entry] : []
    },
    async 'git/blobs'(id) {
      assert.equal(id, 'b'.repeat(40))
      await state.duringBlob()
      return state.blob
    } })
  return { state, calls }
}

test('authorized package suggestions use the user token and the blob from the pinned directory', async t => {
  const { request } = await fixture(t, { tokens: userTokens })
  const { calls } = packageFixture(t)
  const response = await request.contents()
  assert.equal(response.status, 200)
  assert.deepEqual(response.body.packageEntryPoints, ['src/allowed/index.js', 'src/allowed/bin/cli.js'])
  assert.equal(response.body.commit, commit)
  assert.ok(!JSON.stringify(response.body).includes('do not return raw contents'))
  assert.deepEqual(calls, ['/repos/org/repo', '/repos/org/repo/contents/src/allowed', `/repos/org/repo/git/blobs/${'b'.repeat(40)}`, '/repos/org/repo'])
})

test('virtual directories and absent, oversized, or non-file manifests never trigger a blob read', async t => {
  const { request } = await fixture(t, { tokens: userTokens })
  const { state, calls } = packageFixture(t)
  assert.equal((await request({ repoId: '1', ref: commit })).status, 200)
  assert.deepEqual(calls, ['/repos/org/repo', '/repos/org/repo'])
  const { entry } = state
  for (const invalid of [null, { ...entry, size: 256 * 1024 + 1 }, { ...entry, type: 'symlink' }, { ...entry, submodule_git_url: 'https://example.com' }, { ...entry, sha: '../untrusted' }, { ...entry, path: 'src/private/package.json' }]) {
    state.entry = invalid
    const response = await request.contents()
    assert.equal(response.status, 200)
    assert.equal(response.body.packageEntryPoints, undefined)
  }
  assert.ok(!calls.some(path => path.includes('/git/blobs/')))
})

test('package reads recheck membership, narrowed path grants, and live GitHub visibility', async t => {
  const { request, db, userId, grant } = await fixture(t, { tokens: userTokens })
  const { state } = packageFixture(t)
  // Each at a commit of its own, its listing not yet kept.
  const read = at => {
    state.commit = at
    return request.contents(at)
  }
  state.duringBlob = () => db.removeTeamMember('team', userId)
  assert.equal((await read(commit)).status, 404)
  await db.setTeamMember('team', userId, { dependencies: true, security: true })
  state.duringBlob = () => grant('src/allowed/nested')
  const narrowed = await read('c'.repeat(40))
  assert.equal(narrowed.status, 200)
  assert.deepEqual(narrowed.body.entries, [{ name: 'nested', path: 'src/allowed/nested', type: 'dir' }])
  assert.deepEqual(narrowed.body.packageEntryPoints, [])
  await grant('src/allowed')
  state.duringBlob = () => { state.metadata = privateMetadata }
  assert.equal((await read('d'.repeat(40))).status, 404)
})

test('a stasis.config.json listing entries suggests them alone, before any guess', async t => {
  const { request } = await fixture(t, { tokens: userTokens })
  const { calls, dir, file: listed, state } = suggestionsGithub(t)
  const pkg = listed('package.json', JSON.stringify({ main: './index.js' }))
  const blobsRead = () => calls.splice(0).filter(path => path.includes('/git/'))
  state.listing = [listed('stasis.config.json', JSON.stringify({ entries: { 'src/main.ts': { conditions: 'node' }, 'tool.rs': {} } })), pkg, dir('contracts', [])]
  const configured = await request.contents()
  assert.equal(configured.status, 200)
  assert.deepEqual(configured.body.configEntryPoints, ['src/allowed/src/main.ts'])
  assert.equal(configured.body.packageEntryPoints, undefined)
  assert.equal(configured.body.solidityEntryPoints, undefined)
  assert.deepEqual(blobsRead(), [`/repos/org/repo/git/blobs/${state.listing[0].sha}`], 'no guess is read')
  state.listing = [listed('stasis.config.json', JSON.stringify({ scope: 'full' })), pkg]
  const unlisted = await request.contents('b'.repeat(40))
  assert.equal(unlisted.body.configEntryPoints, undefined)
  assert.deepEqual(unlisted.body.packageEntryPoints, ['src/allowed/index.js'], 'a config listing no entries leaves the guesses')
  assert.deepEqual(blobsRead(), [`/repos/org/repo/git/blobs/${state.listing[0].sha}`, `/repos/org/repo/git/blobs/${pkg.sha}`])
})

test('invalid package JSON leaves the authorized file listing usable', async t => {
  const { request } = await fixture(t, { tokens: userTokens })
  const { state, calls } = packageFixture(t)
  state.blob = { encoding: 'base64', size: 1, content: 'ew==' }
  const response = await request.contents()
  assert.equal(response.status, 200)
  assert.deepEqual(response.body.entries, [file('package.json', 'src/allowed')])
  assert.deepEqual(response.body.packageEntryPoints, [])
  assert.equal(calls.at(-1), '/repos/org/repo', 'optional reads still finish with the live access check')
})

// GitHub as browsing src/allowed reads it: `state.listing`, and the blobs and
// trees its entries name, by their ids. A read `failing` names by its path is
// answered once with that status.
function suggestionsGithub(t) {
  const blobs = new Map(), failing = new Map(), state = { listing: [] }, trees = new Map()
  const read = (kind, answers) => id => {
    const path = `/repos/org/repo/git/${kind}/${id}`, status = failing.get(path)
    if (!status) return answers.get(id) ?? assert.fail(path)
    failing.delete(path)
    return failed(status)
  }
  const calls = githubRepo(t, { contents: directory => directory === 'src/allowed' ? state.listing : null, 'git/blobs': read('blobs', blobs), 'git/trees': read('trees', trees) })
  const kept = (name, type, answers, answer, size) => {
    const sha = createHash('sha1').update(JSON.stringify([name, answer])).digest('hex')
    answers.set(sha, answer)
    return { ...file(name, 'src/allowed'), type, sha, ...size === undefined ? {} : { size } }
  }
  return { state, blobs, calls, failing,
    file: (name, text) => kept(name, 'file', blobs, base64(text), Buffer.byteLength(text)),
    dir: (name, tree) => kept(name, 'dir', trees, { tree, truncated: false }),
    // How many times the listing itself was read of GitHub.
    listed: () => calls.filter(path => path.includes('/contents/')).length }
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
    const first = await request.contents()
    assert.equal(first.status, 200)
    assert.deepEqual(suggested(first.body), partly, 'browsing answers the suggestions it read')
    assert.equal('degraded' in first.body, false, 'the response is as it was')
    assert.equal(github.failing.size, 0)
    const second = await request.contents()
    assert.equal(second.status, 200)
    assert.deepEqual(suggested(second.body), whole)
    assert.equal(github.listed(), 2, 'read again, at the same commit')
    assert.deepEqual((await request.contents()).body, second.body)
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
    const at = String(i + 1).repeat(40)
    const first = await request.contents(at)
    assert.equal(first.status, 200)
    assert.deepEqual(first.body.entries, [file('stasis.config.json', 'src/allowed')])
    assert.deepEqual(suggested(first.body), {})
    assert.deepEqual((await request.contents(at)).body, first.body)
    reads.push(github.listed())
  }
  assert.deepEqual(reads, [1, 2, 3], 'each listed once, at its commit')
})

test('Solidity tree discovery stays inside pinned authorized listings and rechecks access after reads', async t => {
  const { request, db, userId, grant } = await fixture(t, { tokens: userTokens })
  const treeSha = 'c'.repeat(40)
  let at = null, duringTree = async () => {}, metadata = publicMetadata
  const calls = githubRepo(t, { authorization: 'Bearer login-token', metadata: () => metadata,
    contents: (directory, query) => {
      assert.deepEqual([directory, query.get('ref')], ['src/allowed', at])
      return [{ name: 'contracts', path: 'src/allowed/contracts', type: 'dir', sha: treeSha }]
    },
    async 'git/trees'(id, query) {
      assert.deepEqual([id, query.get('recursive')], [treeSha, '1'])
      await duringTree()
      return { tree: [{ path: 'Token.sol', type: 'blob', mode: '100644' }], truncated: false }
    } })
  // Each read at a commit of its own, its listing not yet kept.
  const read = commitAt => {
    at = commitAt
    return request.contents(at)
  }
  assert.equal((await request.contents(commit, '')).status, 200)
  assert.deepEqual(calls, ['/repos/org/repo', '/repos/org/repo'], 'virtual ancestors do not read any Git trees')
  assert.equal((await request.contents(commit, 'src/private')).status, 404)
  const result = await read(commit)
  assert.equal(result.status, 200)
  assert.deepEqual(result.body.solidityEntryPoints, ['src/allowed/contracts/Token.sol'])
  assert.equal(result.body.soliditySuggestionsLimited, false)
  assert.equal(result.body.commit, commit)
  duringTree = () => db.removeTeamMember('team', userId)
  assert.equal((await read('b'.repeat(40))).status, 404)
  await db.setTeamMember('team', userId, { dependencies: true, security: true })
  duringTree = () => grant('src/allowed/nested')
  const narrowed = await read('d'.repeat(40))
  assert.equal(narrowed.status, 200)
  assert.deepEqual(narrowed.body.entries, [{ name: 'nested', path: 'src/allowed/nested', type: 'dir' }])
  assert.deepEqual(narrowed.body.solidityEntryPoints, [])
  assert.equal(narrowed.body.soliditySuggestionsLimited, false)
  await grant('src/allowed')
  duringTree = () => { metadata = privateMetadata }
  assert.equal((await read('e'.repeat(40))).status, 404)
})

// GitHub answering of a repository its App reads, for the user signed in:
// `state` what it says of it, of who they are, and of what they may do there,
// with `duringRead` run as a branch, tag or directory listing is read.
function githubFixture(t, { publicRepo = false, permission = 'read' } = {}) {
  const state = { metadata: publicRepo ? publicMetadata : privateMetadata, permission, identityId: 1, permissionUserId: 1, duringRead: async () => {} }
  const calls = []
  mockGithub(t, async ({ pathname: path }, { headers: { authorization } }) => {
    calls.push(path)
    if (path === '/app/installations/7/access_tokens') return installationToken('installation-token')
    // GitHub answers of the repository by its id as by its name.
    if (path === '/repos/org/repo' || path === '/repositories/1') return state.metadata
    if (path === '/user') {
      assert.equal(authorization, 'Bearer login-token')
      return { id: state.identityId, login: 'renamed-user' }
    }
    if (path === '/repos/org/repo/collaborators/renamed-user/permission') {
      assert.equal(authorization, 'Bearer installation-token')
      return { permission: state.permission, user: { id: state.permissionUserId } }
    }
    const answer = sourceRead(path)
    await state.duringRead()
    return answer
  })
  return { calls, state }
}
// What GitHub answers a read of the source that granted access allows.
function sourceRead(path) {
  assert.ok(['/repos/org/repo/branches', '/repos/org/repo/tags', '/repos/org/repo/contents/src/allowed'].includes(path), path)
  return path.includes('/contents/') ? [ENTRY] : [{ name: 'main' }]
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
    const { request } = await appFixture(t, { role, member })
    const { calls } = githubFixture(t, { publicRepo, permission })
    const listing = await request({}, { route: 'browsable' })
    assert.equal(listing.status, role === 'none' ? 403 : 200)
    if (role !== 'none') assert.deepEqual(listing.body.repos, role === 'admin' || member ? BROWSABLE : [])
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
    const { request } = await appFixture(t, { role: 'admin', tokens })
    const { state, calls } = githubFixture(t)
    assert.deepEqual(await request.browsable(), BROWSABLE)
    assert.equal((await request({ repoId: '1', ref: commit })).status, 404)
    state.metadata = publicMetadata
    assert.deepEqual(await request.browsable(), BROWSABLE)
    assert.equal((await request.contents()).status, 200)
    assert.ok(!calls.includes('/user'))
  })
}

for (const visibility of ['private', 'internal', undefined]) {
  test(`stored public flags never bypass live ${visibility ?? 'unknown'} visibility`, async t => {
    const { request } = await appFixture(t, { selectedRepo: { ...privateRepo, private: false } })
    const { state } = githubFixture(t, { permission: 'none' })
    state.metadata = { ...publicMetadata, visibility }
    assert.deepEqual(await request.browsable(), BROWSABLE)
    assert.equal((await request({ repoId: '1', ref: commit })).status, 404, 'virtual ancestor directories also require GitHub access')
  })
}

for (const [mismatch, told] of [['identity', { identityId: 99 }], ['permission', { permissionUserId: 99 }], ['repository', { metadata: { ...privateMetadata, id: 99 } }]]) {
  test(`a mismatched ${mismatch} response fails closed`, async t => {
    const { request } = await appFixture(t)
    Object.assign(githubFixture(t).state, told)
    assert.deepEqual(await request.browsable(), BROWSABLE)
    assert.equal((await request.contents()).status, 404)
  })
}

test('GitHub permission revocation or public visibility changes during reads suppress the results', async t => {
  const { request } = await appFixture(t)
  const { state } = githubFixture(t)
  state.duringRead = () => { state.permission = 'none' }
  assert.equal((await request.contents()).status, 404)
  state.metadata = publicMetadata
  state.duringRead = () => { state.metadata = privateMetadata }
  assert.equal((await request.refs()).status, 404)
})

test('the dropdown rechecks local team access and omits deactivated repositories', async t => {
  const { request, db, userId } = await fixture(t)
  mockGithub(t, () => assert.fail('listing repository names must not call GitHub'))
  assert.deepEqual(await request.browsable(), BROWSABLE)
  await db.removeTeamMember('team', userId)
  assert.deepEqual(await request.browsable(), [])
  assert.equal((await request.refs()).status, 404)
  await db.setUserRole(userId, 'admin')
  assert.equal((await request.browsable()).length, 1)
  await db.deleteRepo(1)
  assert.deepEqual(await request.browsable(), [])
  assert.equal((await request.refs()).status, 404)
})

test('GitHub failures leave the managed repository list available but never return source data', async t => {
  const { request } = await appFixture(t)
  mockGithub(t, () => failed(503, { message: 'unavailable' }))
  assert.deepEqual(await request.browsable(), BROWSABLE)
  for (const route of ['refs', 'contents']) {
    const result = await request({ repoId: '1', ref: commit }, { route })
    assert.equal(result.status, 502)
    assert.ok(!JSON.stringify(result.body).includes('org/repo'))
  }
})

for (const failure of ['token mint', 'authenticated metadata']) {
  test(`public repositories remain browsable after ${failure} fails, but anonymous fallback never grants nonpublic access`, async t => {
    const { request } = await appFixture(t, { tokens: null })
    let metadata = publicMetadata, revokeDuringRead = false, sourceReads = 0
    const calls = []
    mockGithub(t, ({ pathname: path }, { headers: { authorization } }) => {
      calls.push(path)
      if (path === '/app/installations/7/access_tokens') return failure === 'token mint' ? failed(404) : { token: 'stale-installation' }
      if (path === '/repos/org/repo' || path === '/repositories/1') return authorization ? failed(403) : metadata
      assert.equal(authorization, undefined, 'fallback source reads must be anonymous too')
      sourceReads++
      if (revokeDuringRead) metadata = privateMetadata
      return sourceRead(path)
    })
    assert.deepEqual(await request.browsable(), BROWSABLE)
    for (const route of ['refs', 'contents']) {
      assert.equal((await request({ repoId: '1', ref: commit, path: 'src/allowed' }, { route })).status, 200)
    }
    assert.equal(sourceReads, 3)
    assert.ok(!calls.some(path => isPermission(path) || path === '/user'))

    for (const denied of [privateMetadata, { ...publicMetadata, visibility: 'internal' }, { ...publicMetadata, visibility: undefined }, { ...publicMetadata, id: 999 }]) {
      metadata = denied
      assert.deepEqual(await request.browsable(), BROWSABLE)
      for (const route of ['refs', 'contents']) assert.equal((await request({ repoId: '1', ref: commit, path: 'src/allowed' }, { route })).status, 404)
      assert.equal(sourceReads, 3, 'unverified metadata never grants source reads')
    }
    metadata = publicMetadata
    revokeDuringRead = true
    // At a commit its listing is not yet kept for.
    assert.equal((await request.contents('b'.repeat(40))).status, 404, 'public visibility is still rechecked after source reads')
  })
}

test('opening and refreshing the picker with 100 private repositories makes zero GitHub requests', async t => {
  const { request, db } = await appFixture(t, { role: 'admin', tokens: { ...userTokens, expiresAt: 1 } })
  const repos = Array.from({ length: 100 }, (_, i) => ({ ...privateRepo, repoId: i + 1, fullName: i === 0 ? 'org/repo' : `org/repo${i + 1}` }))
  for (const item of repos.slice(1)) await db.selectRepo(item, Date.now())
  let calls = 0
  mockGithub(t, () => {
    calls++
    return failed(403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0' })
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
  mockGithub(t, ({ pathname: path }, { headers: { authorization } }) => {
    if (isMint(path)) {
      minted.push(path)
      return path.includes('/7/') ? failed(404) : { token: 'installation-8' }
    }
    const id = ['/repos/org/repo', '/repos/org/second', '/repos/org/third'].indexOf(path) + 1
    assert.ok(id > 0, path)
    assert.equal(authorization, id === 2 ? 'Bearer installation-8' : undefined)
    return { ...publicMetadata, id, full_name: path.slice('/repos/'.length) }
  })
  const browser = createRepositoryBrowser(appConfig, anonymous)
  assert.equal((await Promise.all(repos.map(item => browser.reader(item)))).length, 3)
  assert.deepEqual(minted.toSorted(), ['/app/installations/7/access_tokens', '/app/installations/8/access_tokens'])
})

test('reusing an installation token still rechecks user permissions, public visibility, and managed grants', async t => {
  const { request, db, userId } = await appFixture(t)
  const { calls, state } = githubFixture(t)
  assert.equal((await request.contents()).status, 200)
  assert.equal((await request.contents()).status, 200)
  assert.equal(calls.filter(isMint).length, 1)
  assert.equal(calls.filter(path => path === '/user').length, 2, 'identities remain request-local, each request\'s asked once')
  assert.equal(calls.filter(isPermission).length, 4)
  state.permission = 'none'
  assert.equal((await request.contents()).status, 404)
  state.metadata = publicMetadata
  assert.equal((await request.contents()).status, 200)
  state.metadata = privateMetadata
  assert.equal((await request.contents()).status, 404, 'a cached credential is not cached public visibility')
  state.permission = 'read'
  await db.removeTeamMember('team', userId)
  assert.equal((await request.contents()).status, 404)
  assert.equal(calls.filter(isMint).length, 1)
})

test('users share installation credentials without sharing private repository authorization', async () => {
  const { fetch, calls } = privateGithub()
  await createRepositoryBrowser(appConfig, alice, fetch).reader(privateRepo)
  await assert.rejects(createRepositoryBrowser(appConfig, bob, fetch).reader(privateRepo), /no-repository/u)
  assert.equal(calls.filter(isMint).length, 1)
  assert.deepEqual(calls.filter(isPermission), ['/repos/org/repo/collaborators/alice/permission', '/repos/org/repo/collaborators/bob/permission'])
})

test('a request asks its GitHub identity once, its permission again after reading; an identity changed since fails the next request', async t => {
  const { request } = await appFixture(t)
  const { calls, state } = githubFixture(t)
  state.duringRead = () => { state.identityId = 99 }
  assert.equal((await request.contents()).status, 200, 'the identity it began with')
  assert.deepEqual([calls.filter(path => path === '/user').length, calls.filter(isPermission).length], [1, 2], 'asked once, its permission twice')
  const response = await request.contents()
  assert.equal(response.status, 404)
  assert.ok(!JSON.stringify(response.body).includes('entry.ts'))
})

for (const installationId of [null, 7]) {
  test(`public refs and files use the user token without minting installation ${installationId}`, async t => {
    const { request } = await appFixture(t, { selectedRepo: { ...repo, installationId } })
    const calls = githubRepo(t, { authorization: 'Bearer login-token', branches: [{ name: 'main' }], tags: [{ name: 'v1' }],
      commits: ref => ref === 'heads/main' ? { sha: commit } : null, contents: directory => directory === 'src/allowed' ? [ENTRY] : null })
    assert.equal((await request.refs()).status, 200)
    assert.equal((await request.contents('heads/main')).status, 200)
    assert.equal(calls.length, 8, 'no installation or identity lookups for live public access')
  })
}

test('a user token that can read private metadata does not bypass repository App authorization', async t => {
  const { request } = await fixture(t, { tokens: userTokens })
  const calls = githubRepo(t, { authorization: 'Bearer login-token', metadata: privateMetadata })
  for (const route of ['refs', 'contents']) assert.equal((await request({ repoId: '1', ref: commit }, { route })).status, 404)
  assert.deepEqual(calls, ['/repos/org/repo', '/repos/org/repo'])
})

test('an unavailable login token can use the installation for public reads', async t => {
  const { request } = await appFixture(t, { selectedRepo: { ...repo, installationId: 7 } })
  let userRequests = 0
  mockGithub(t, ({ pathname: path }, { headers: { authorization } }) => {
    if (isMint(path)) return { token: 'installation-token' }
    if (authorization === 'Bearer login-token') {
      userRequests++
      assert.equal(path, '/repos/org/repo')
      return failed(401)
    }
    assert.equal(authorization, 'Bearer installation-token')
    return path === '/repos/org/repo' ? publicMetadata : [{ name: 'main' }]
  })
  assert.equal((await request.refs()).status, 200)
  assert.equal(userRequests, 1)
})

for (const [status, message, headers] of [
  [403, 'API rate limit exceeded', { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.ceil(Date.now() / 1000) + 300) }],
  [403, 'Secondary rate limit', { 'retry-after': '120' }],
  [403, 'You have exceeded a secondary rate limit.'],
  [429, 'Too many requests'],
]) {
  test(`rate limiting is surfaced without trying other credentials: ${status}, ${message}`, async t => {
    const { request } = await appFixture(t, { selectedRepo: { ...repo, installationId: 7 } })
    const calls = githubRepo(t, { authorization: 'Bearer login-token', metadata: () => failed(status, { message }, headers) })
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
  const { request } = await appFixture(t)
  const calls = []
  mockGithub(t, ({ pathname }, { headers }) => { calls.push([pathname, headers.authorization]); return failed(503) })
  const response = await request.refs()
  assert.equal(response.status, 502)
  assert.equal(response.body.error, 'github-status-503')
  // Who the user is asked, and the installation token minted (with the App's
  // own JWT), beside the metadata, as for a repository last known private;
  // the metadata is read with neither, nor anonymously.
  assert.deepEqual(calls.map(([path, authorization]) => [path, isMint(path) ? 'app' : authorization]).toSorted(),
    [['/app/installations/7/access_tokens', 'app'], ['/repos/org/repo', 'Bearer login-token'], ['/user', 'Bearer login-token']])
})

test('private refs fall back from the login token to installation reads and effective permission checks', async t => {
  const { request } = await appFixture(t)
  const calls = []
  mockGithub(t, ({ pathname: path }, { headers: { authorization } }) => {
    calls.push(path)
    if (isMint(path)) return { token: 'installation-token' }
    if (path === '/user') {
      assert.equal(authorization, 'Bearer login-token')
      return { id: 1, login: 'user' }
    }
    if (path === '/repos/org/repo' && authorization === 'Bearer login-token') return failed(404)
    assert.equal(authorization, 'Bearer installation-token')
    if (path === '/repos/org/repo') return privateMetadata
    if (isPermission(path)) return { permission: 'read', user: { id: 1 } }
    assert.match(path, /\/(?:branches|tags)$/u)
    return [{ name: 'main' }]
  })
  assert.equal((await request.refs()).status, 200)
  assert.equal(calls.filter(isPermission).length, 2)
  assert.equal(calls.filter(isMint).length, 1)
})

test('rate limiting during installation-token minting is not retried anonymously', async t => {
  const { request } = await appFixture(t, { tokens: null })
  const calls = []
  mockGithub(t, ({ pathname }) => { calls.push(pathname); return failed(403, { message: 'rate limit exceeded' }, { 'retry-after': '120' }) })
  const response = await request.refs()
  assert.equal(response.status, 429)
  assert.equal(response.headers['retry-after'], '120')
  assert.deepEqual(calls, ['/app/installations/7/access_tokens'])
})

// A private repository GitHub tells `permissions` of for the user each token is
// (`alice`'s, else `bob`'s), with an installation token, each answer waiting on
// `until` of its path; `calls` the paths asked.
function privateGithub({ permissions = { alice: 'read', bob: 'none' }, until = () => null } = {}) {
  const calls = []
  const idOf = login => login === 'alice' ? 1 : 2
  const answer = (path, authorization) => {
    if (isMint(path)) return installationToken('installation')
    if (path === '/repos/org/repo') return privateMetadata
    if (path === '/user') {
      const login = authorization.startsWith('Bearer alice') ? 'alice' : 'bob'
      return { id: idOf(login), login }
    }
    assert.equal(authorization, 'Bearer installation')
    const login = path.split('/').at(-2)
    return { user: { id: idOf(login) }, permission: permissions[login] }
  }
  const fetch = async (url, options) => {
    const path = new URL(url).pathname
    calls.push(path)
    await until(path)
    return Response.json(answer(path, options.headers.authorization))
  }
  return { fetch, calls, asked: () => calls.filter(path => !isMint(path)) }
}
const keptConfig = { ...appConfig, repositoryAccessCacheMs: 300_000 }
const alice = { githubUserId: 1, token: 'alice' }
const bob = { githubUserId: 2, token: 'bob' }
const keptReader = (fetch, user = alice, of = privateRepo) => createRepositoryBrowser(keptConfig, user, fetch).reader(of)

test('concurrent cold private repository readers share metadata, identity, permission and token reads', async () => {
  const { fetch, calls, asked } = privateGithub({ until: () => setImmediate() })
  const readers = await Promise.all(Array.from({ length: 6 }, () => keptReader(fetch)))
  assert.equal(calls.length, 4, 'one metadata, identity, installation token and permission request')
  assert.equal(asked().length, 3)
  assert.ok(readers.every(reader => reader.readToken() === 'installation' && reader.permission() === 'read'))
  await Promise.all(readers.map(reader => reader.recheckAccess()))
  assert.equal(calls.length, 4, 'the access verdict still serves later checks')
})

test('GitHub\'s answer on a user\'s access to a repository is kept for them: rechecks and their next request answered as kept, asked again past it', async t => {
  const { fetch, asked } = privateGithub()
  const reader = await keptReader(fetch)
  assert.deepEqual(asked().toSorted(), ['/repos/org/repo', '/repos/org/repo/collaborators/alice/permission', '/user'])
  assert.deepEqual([reader.readToken(), reader.permission()], ['installation', 'read'])
  await reader.recheckAccess()
  const next = await keptReader(fetch)
  await next.recheckAccess()
  assert.equal(asked().length, 3, 'rechecked and asked again, as kept')
  assert.deepEqual([next.readToken(), next.permission()], ['installation', 'read'], 'with the credential and permission GitHub told')
  await keptReader(fetch, { ...alice, token: 'alice-refreshed' })
  assert.equal(asked().length, 6, 'another token of theirs asks for itself')
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 300_001 })
  await keptReader(fetch)
  assert.equal(asked().length, 9, 'asked again once it is older than kept')
})

test('access GitHub refuses is never kept, nor one user\'s kept access answered for another', async () => {
  const permissions = { alice: 'none', bob: 'none' }
  const { fetch, asked } = privateGithub({ permissions })
  await assert.rejects(keptReader(fetch), /no-repository/u)
  permissions.alice = 'read'
  const reader = await keptReader(fetch)
  assert.equal(reader.permission(), 'read', 'granted since, asked again')
  await assert.rejects(keptReader(fetch, bob), /no-repository/u)
  assert.ok(asked().includes('/repos/org/repo/collaborators/bob/permission'), 'another user asked of themselves')
})

test('a repository last known private asks who the user is as it asks for its metadata', { timeout: 5000 }, async () => {
  const identity = Promise.withResolvers()
  // Its metadata answered only once who the user is was asked: none would be, asked after.
  const { fetch } = privateGithub({ until(path) {
    if (path === '/user') identity.resolve()
    return path === '/repos/org/repo' ? identity.promise : null
  } })
  const reader = await createRepositoryBrowser(appConfig, alice, fetch).reader(privateRepo)
  assert.equal(reader.permission(), 'read')
})

test('a repository last known private mints the installation token as it asks for its metadata, in as many calls', { timeout: 5000 }, async () => {
  const minted = Promise.withResolvers()
  // Its metadata answered only once the token was asked for: none would be, minted after.
  const { fetch, calls } = privateGithub({ until(path) {
    if (isMint(path)) minted.resolve()
    return path === '/repos/org/repo' ? minted.promise : null
  } })
  const reader = await createRepositoryBrowser(appConfig, alice, fetch).reader(privateRepo)
  assert.deepEqual([reader.readToken(), reader.permission()], ['installation', 'read'])
  assert.equal(calls.length, 4, 'one metadata, identity, installation token and permission request')
})

test('a repository last known private, public since, mints the installation token without waiting for it', { timeout: 5000 }, async () => {
  const calls = [], mint = Promise.withResolvers()
  const fetch = url => {
    const path = new URL(url).pathname
    calls.push(path)
    if (isMint(path)) return mint.promise
    return Promise.resolve(Response.json(path === '/user' ? { id: 1, login: 'alice' } : publicMetadata))
  }
  // Answered with the user's token while the mint is still unanswered.
  const reader = await createRepositoryBrowser(appConfig, alice, fetch).reader(privateRepo)
  assert.deepEqual([reader.readToken(), reader.permission()], ['alice', null])
  assert.deepEqual(calls.toSorted(), ['/app/installations/7/access_tokens', '/repos/org/repo', '/user'])
  mint.resolve(Response.json(installationToken('installation')))
})

test('a public repository read anonymously is kept so too, with no credential', async () => {
  const calls = []
  const fetch = url => { calls.push(new URL(url).pathname); return Promise.resolve(Response.json(publicMetadata)) }
  for (let i = 0; i < 3; i++) assert.equal((await keptReader(fetch, anonymous, repo)).readToken(), null)
  assert.deepEqual(calls, ['/repos/org/repo'])
})

test('access read with a token GitHub rejects since is kept no longer: the next check asks again, falling back as it does', async () => {
  let revoked = false
  const calls = []
  const fetch = (url, options) => {
    const path = new URL(url).pathname
    calls.push([path, options.headers.authorization ?? null])
    if (revoked && options.headers.authorization === 'Bearer alice') return Promise.resolve(failed(401, { message: 'Bad credentials' }))
    return Promise.resolve(Response.json(path === '/repos/org/repo' ? publicMetadata : []))
  }
  assert.equal((await keptReader(fetch, alice, repo)).readToken(), 'alice')
  revoked = true
  const kept = await keptReader(fetch, alice, repo)
  assert.equal(kept.readToken(), 'alice', 'answered as kept')
  await assert.rejects(kept.refs(), GithubApiError)
  const next = await keptReader(fetch, alice, repo)
  assert.equal(next.readToken(), null, 'asked again, read anonymously')
  assert.deepEqual(calls.filter(([path]) => path === '/repos/org/repo'), [['/repos/org/repo', 'Bearer alice'], ['/repos/org/repo', 'Bearer alice'], ['/repos/org/repo', null]])
})

test('a private repository\'s access, read with the installation\'s token, is kept no longer once GitHub rejects the user\'s', async () => {
  const { fetch: github, asked } = privateGithub()
  let revoked = false
  const fetch = (url, options) => revoked && options.headers.authorization === 'Bearer alice'
    ? Promise.resolve(failed(401, { message: 'Bad credentials' })) : github(url, options)
  assert.equal((await keptReader(fetch)).readToken(), 'installation')
  assert.equal((await keptReader(fetch)).readToken(), 'installation', 'answered as kept')
  assert.equal(asked().length, 3)
  revoked = true
  // Any read with their token GitHub rejects, another repository's or their own.
  await assert.rejects(githubJson('https://api.github.com/user', 'alice', fetch), GithubApiError)
  // Asked again: who they are, with their token, GitHub refuses.
  await assert.rejects(keptReader(fetch), GithubApiError)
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
      return Response.json([ENTRY])
    }
    if (taken && pathname === '/repos/org/repo') return Response.json({ ...publicMetadata, id: 2 })
    assert.match(pathname, /^\/repos\/org\/repo(?:\/|$)/u)
    return new Response(null, { status: 301, headers: { location: `https://api.github.com/repositories/1${pathname.slice('/repos/org/repo'.length)}` } })
  }
  return (url, options) => Promise.resolve().then(() => answer(url, options))
}

for (const taken of [false, true]) {
  test(`a repository GitHub renamed is browsed by its new name and renamed here, its old name an alias of it${taken ? ' but where GitHub gives it another' : ''}`, async t => {
    const { db, request, selected } = await fixture(t, { role: 'admin' })
    const state = { name: 'org/renamed', paths: [] }
    t.mock.method(globalThis, 'fetch', renamedGithub(state, { taken }))
    const refs = await request.refs()
    assert.equal(refs.status, 200)
    assert.deepEqual(refs.body.branches, ['main'])
    assert.deepEqual(state.paths.slice(0, 2), ['/repos/org/repo', '/repositories/1'], 'asked by its id once its name is moved')
    const renamed = await selected()
    assert.equal(renamed.fullName, 'org/renamed')
    assert.equal(renamed.htmlUrl, 'https://github.com/org/renamed')
    assert.deepEqual((await db.listRepositoryAliases()).map(({ id: _id, ...alias }) => ({ ...alias })),
      taken ? [] : [{ oldRepo: 'org/repo', oldPath: '', repoId: 1, newPath: '' }])
    assert.deepEqual(await request.browsable(), [{ repoId: 1, fullName: 'org/renamed' }])

    state.paths.length = 0
    assert.equal((await request.contents()).status, 200)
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
