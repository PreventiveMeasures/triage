import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openSqliteManagedDb } from '../server-managed/db.ts'
import { createManagedRequestHandler } from '../server-managed/http.ts'
import { CHANGES_ASKED, FILES_PAGE, MAX_FILES, MAX_TREE_FILES, changesAsked, changesWithin, commitChanges, directoryFiles, repositoryChanges, repositoryTree, scopeFiles }
  from '../server-managed/repository-changes.ts'
import { createSession } from '../server-managed/session.ts'

const config = { sessionCookieName: 'sid', cookieSecure: false, sessionTtlMs: 60_000 }
const repo = { repoId: 1, fullName: 'org/repo', private: false, installationId: null, defaultBranch: 'main', htmlUrl: '', addedBy: null }
const publicMetadata = { id: 1, full_name: 'org/repo', private: false, visibility: 'public', default_branch: 'main' }
const [a, b, c] = ['a', 'b', 'c'].map(char => char.repeat(40))

// A commit's files as GitHub's REST API lists them, with their patches.
const FILES = {
  [a]: [{ filename: 'src/allowed/new.js', status: 'added', patch: '+x' }, { filename: 'src/allowed/kept.ts', status: 'modified' },
    { filename: 'src/other/secret.ts', status: 'modified' }, { filename: 'README.md', status: 'removed' }],
  [b]: [{ filename: 'src/allowed/moved.js', status: 'renamed', previous_filename: 'src/allowed/old.js' },
    { filename: 'src/allowed/in.js', status: 'renamed', previous_filename: 'src/other/in.js' },
    { filename: 'src/other/out.js', status: 'renamed', previous_filename: 'src/allowed/out.js' },
    { filename: 'src/allowed/copy.js', status: 'copied', previous_filename: 'src/allowed/kept.ts' }, { filename: 'src/allowed/mode.sh', status: 'unchanged' }],
}

// A commit's tree as GitHub lists it with every tree under it: its
// directories, a submodule, and its files, with their bytes (an empty one's
// and one GitHub names none for none).
const TREE = [{ path: 'src/allowed/lib/b.ts', type: 'blob', size: 20 }, { path: 'README.md', type: 'blob', size: 300 }, { path: 'src', type: 'tree' },
  { path: 'src/allowed', type: 'tree' }, { path: 'src/allowed/a.js', type: 'blob', size: 0 }, { path: 'src/other/secret.ts', type: 'blob' },
  { path: 'vendor/sub', type: 'commit' }]

// GitHub, as the reader and the changes read it: `asked` the commits whose
// files were read of it, and the trees.
function github(t) {
  const asked = []
  t.mock.method(globalThis, 'fetch', input => {
    const url = new URL(typeof input === 'string' ? input : input.url)
    if (url.pathname === '/repos/org/repo') return Promise.resolve(Response.json(publicMetadata))
    const tree = /^\/repos\/org\/repo\/git\/trees\/([a-f\d]{40})$/u.exec(url.pathname)?.[1]
    if (tree) asked.push(`tree:${tree}:${url.searchParams.get('recursive')}`)
    if (tree === a) return Promise.resolve(Response.json({ sha: 't', tree: TREE, truncated: false }))
    if (tree) return Promise.resolve(Response.json({ message: 'Not Found' }, { status: 404 }))
    const sha = /^\/repos\/org\/repo\/commits\/([a-f\d]{40})$/u.exec(url.pathname)?.[1]
    if (sha) asked.push(sha)
    if (sha && FILES[sha]) assert.deepEqual(Object.fromEntries(url.searchParams), { per_page: '100', page: '1' })
    if (sha && FILES[sha]) return Promise.resolve(Response.json({ sha, files: FILES[sha] }))
    if (sha) return Promise.resolve(Response.json({ message: 'No commit found for SHA' }, { status: 422 }))
    return Promise.resolve(Response.json({ message: 'Not Found' }, { status: 404 }))
  })
  return asked
}

async function fixture(t, { role = 'admin' } = {}) {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const session = await createSession(config, db, { githubUserId: 1, login: 'manager', name: null, avatarUrl: null }, Date.now())
  await db.setUserRole(session.userId, role)
  await db.selectRepo(repo, Date.now())
  await db.createTeam('team', 'Team', Date.now())
  await db.setTeamRepo('team', 1, 'src/allowed')
  await db.setTeamMember('team', session.userId, { dependencies: true, security: true })
  const handler = createManagedRequestHandler({ config, db, originGate: { isOriginAllowed: () => true }, isShuttingDown: () => false, track() {} })
  return async (query, route = 'changes') => {
    const res = { status: 0, body: '', headers: {}, writeHead(status, headers) { this.status = status; this.headers = headers }, end(body) { this.body = body } }
    await handler({ method: 'GET', url: `/api/admin/repositories/${route}?${new URLSearchParams(query)}`, headers: { cookie: session.setCookie.split(';')[0] } }, res)
    return { status: res.status, body: JSON.parse(res.body) }
  }
}

test('a commit\'s files as git names their changes: copies added, renames with the path before, those unchanged none, as many as three hundred', () => {
  assert.deepEqual(commitChanges({ files: FILES[a] }), { more: false, files: [['src/allowed/new.js', 'A'], ['src/allowed/kept.ts', 'M'], ['src/other/secret.ts', 'M'], ['README.md', 'D']] })
  assert.deepEqual(commitChanges({ files: FILES[b] }).files, [['src/allowed/moved.js', 'R', 'src/allowed/old.js'], ['src/allowed/in.js', 'R', 'src/other/in.js'],
    ['src/other/out.js', 'R', 'src/allowed/out.js'], ['src/allowed/copy.js', 'A']])
  assert.deepEqual(commitChanges({ files: [{ filename: 'x', status: 'renamed' }, { filename: '', status: 'added' }, { filename: 'bad\nname', status: 'added' }] }).files, [['x', 'A']],
    'a rename naming no path before is the file added; no path, or one with control characters, none')
  assert.equal(commitChanges({ files: Array.from({ length: MAX_FILES }, (_, at) => ({ filename: `f${at}`, status: 'added' })) }).more, true)
  assert.throws(() => commitChanges({ sha: a }), /github-malformed/u)
})

test('within a directory, a commit changes its files there alone, a rename across its edge added where it comes in, removed where it goes out', () => {
  assert.deepEqual(changesWithin(commitChanges({ files: [...FILES[a], ...FILES[b]] }), 'src/allowed').files, [['src/allowed/new.js', 'A'], ['src/allowed/kept.ts', 'M'],
    ['src/allowed/moved.js', 'R', 'src/allowed/old.js'], ['src/allowed/in.js', 'A'], ['src/allowed/out.js', 'D'], ['src/allowed/copy.js', 'A']])
  assert.deepEqual(changesWithin({ files: [['src/allowedx/a.js', 'A']], more: true }, 'src/allowed'), { files: [], more: true }, 'not a directory sharing its name\'s start')
})

test('the commits a request names: each once, as many as fifty, every one a commit id', () => {
  assert.deepEqual(changesAsked(`${a},${b},${a}`), [a, b])
  assert.equal(changesAsked(Array.from({ length: CHANGES_ASKED + 1 }, (_, at) => at.toString(16).padStart(40, '0')).join(',')), null)
  for (const bad of [null, '', `${a},main`, a.toUpperCase()]) assert.equal(changesAsked(bad), null, String(bad))
})

test('the files commits change are read of GitHub once each, kept by the commit, and answered as asked, one GitHub has no commit of as none', async t => {
  const request = await fixture(t)
  const asked = github(t)
  const { status, body } = await request({ repoId: '1', path: '', shas: `${a},${c}` })
  assert.equal(status, 200)
  assert.deepEqual(body, { path: '', changes: [
    { sha: a, more: false, files: [['src/allowed/new.js', 'A'], ['src/allowed/kept.ts', 'M'], ['src/other/secret.ts', 'M'], ['README.md', 'D']] },
    { sha: c, files: null, more: false },
  ] })
  // a is kept; c, none of it, is asked of GitHub again.
  await request({ repoId: '1', path: '', shas: `${b},${a},${c}` })
  assert.deepEqual(asked, [a, c, b, c])
})

test('a reader whose grants reach a directory is answered its files alone, and none of a directory past them', async t => {
  const request = await fixture(t, { role: 'manage' })
  github(t)
  const { status, body } = await request({ repoId: '1', path: 'src/allowed', shas: a })
  assert.equal(status, 200)
  assert.deepEqual(body.changes, [{ sha: a, more: false, files: [['src/allowed/new.js', 'A'], ['src/allowed/kept.ts', 'M']] }])
  for (const path of ['', 'src', 'src/other']) assert.deepEqual((await request({ repoId: '1', path, shas: a })).body, { error: 'no-directory' }, path)
})

test('a request naming no commits, or what isn\'t one, is refused before GitHub is asked', async t => {
  const request = await fixture(t)
  const asked = github(t)
  for (const shas of [null, '', 'main', `${a},xyz`]) {
    const { status, body } = await request({ repoId: '1', path: '', ...shas === null ? {} : { shas } })
    assert.deepEqual([status, body], [400, { error: 'bad-request' }], String(shas))
  }
  assert.deepEqual(asked, [])
})

test('the files a commit holds, which Replay starts from, and their bytes: its blobs, as GitHub lists its whole tree at once, kept by the commit, within the reader\'s directory', async t => {
  const request = await fixture(t)
  const asked = github(t)
  const { status, body } = await request({ repoId: '1', path: '', commit: a }, 'tree')
  assert.equal(status, 200)
  assert.deepEqual(body, { commit: a, path: '', files: ['README.md', 'src/allowed/a.js', 'src/allowed/lib/b.ts', 'src/other/secret.ts'], sizes: [300, 0, 20, 0], cut: false },
    'no directories nor submodules, by path, each with its bytes')
  assert.deepEqual((await request({ repoId: '1', path: 'src/allowed', commit: a }, 'tree')).body, { commit: a, path: 'src/allowed', files: ['src/allowed/a.js', 'src/allowed/lib/b.ts'],
    sizes: [0, 20], cut: false })
  assert.deepEqual(asked, [`tree:${a}:1`], 'read of GitHub once')
  assert.deepEqual((await request({ repoId: '1', path: '', commit: b }, 'tree')).body, { commit: b, path: '', files: null, sizes: null, cut: false }, 'a commit GitHub has none of')
  for (const commit of ['', 'main', a.slice(1)]) assert.deepEqual((await request({ repoId: '1', path: '', commit }, 'tree')).status, 400, commit)
  const manager = await fixture(t, { role: 'manage' })
  assert.deepEqual((await manager({ repoId: '1', path: 'src/allowed', commit: a }, 'tree')).body.files, ['src/allowed/a.js', 'src/allowed/lib/b.ts'])
  assert.deepEqual((await manager({ repoId: '1', path: '', commit: a }, 'tree')).body, { error: 'no-directory' })
})

test('a tree of more files than are answered keeps those nearest the root, told cut', async t => {
  const kept = new Map()
  const store = { read: sha => Promise.resolve(kept.get(sha) ?? null), write: (sha, tree) => { kept.set(sha, tree); return Promise.resolve() } }
  const files = [...Array.from({ length: MAX_TREE_FILES - 1 }, (_, at) => ({ path: `f${at}`, type: 'blob', size: at + 1 })), { path: 'a/b/c.js', type: 'blob', size: 7 },
    { path: 'a/d.js', type: 'blob', size: 9 }]
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ tree: files, truncated: false })))
  const many = await repositoryTree('org/repo', null, a, store)
  assert.deepEqual([many.files.length, many.sizes.length, many.cut, many.files.includes('a/d.js'), many.files.includes('a/b/c.js')], [MAX_TREE_FILES, MAX_TREE_FILES, true, true, false])
  assert.deepEqual([many.files.slice(0, 2), many.sizes.slice(0, 2)], [['a/d.js', 'f0'], [9, 1]], 'by path, each with its bytes')
  assert.equal(kept.size, 1)
})

test('a directory of a commit whose whole tree is cut short is read itself, kept by its id, its files nearest it kept; of one not cut, from the whole', async t => {
  const kept = new Map()
  const store = { read: sha => Promise.resolve(kept.get(sha) ?? null), write: (sha, tree) => { kept.set(sha, tree); return Promise.resolve() } }
  const [x, y] = ['5', '6'].map(digit => digit.repeat(40))
  // As many files nearest the root as are answered, past which those of x/y, deeper, are left out of the whole.
  const trees = {
    [`${a}:1`]: { tree: [...Array.from({ length: MAX_TREE_FILES }, (_, at) => ({ path: `f${at}`, type: 'blob', size: 1 })), { path: 'x/y/a.js', type: 'blob', size: 3 },
      { path: 'x/y/lib/b.js', type: 'blob', size: 4 }], truncated: false },
    [`${a}:`]: { tree: [{ path: 'f0', type: 'blob' }, { path: 'x', type: 'tree', sha: x }], truncated: false },
    [`${x}:`]: { tree: [{ path: 'y', type: 'tree', sha: y }], truncated: false },
    [`${y}:1`]: { tree: [{ path: 'a.js', type: 'blob', size: 3 }, { path: 'lib', type: 'tree' }, { path: 'lib/b.js', type: 'blob', size: 4 }], truncated: false },
    [`${b}:1`]: { tree: [{ path: 'x/y/a.js', type: 'blob', size: 3 }, { path: 'z.js', type: 'blob', size: 1 }], truncated: false },
  }
  const asked = []
  t.mock.method(globalThis, 'fetch', input => {
    const url = new URL(typeof input === 'string' ? input : input.url)
    const key = `${url.pathname.split('/').at(-1)}:${url.searchParams.get('recursive') ?? ''}`
    asked.push(`${key.slice(0, 1)}${key.slice(40)}`)
    return Promise.resolve(trees[key] ? Response.json(trees[key]) : Response.json({ message: 'Not Found' }, { status: 404 }))
  })
  assert.deepEqual(await directoryFiles('org/repo', null, a, 'x/y', store), { files: ['x/y/a.js', 'x/y/lib/b.js'], sizes: [3, 4], cut: false })
  assert.deepEqual(asked, ['a:1', 'a:', '5:', '6:1'], 'the whole, then a level at a time down to it, then it whole')
  assert.deepEqual([...kept.keys()], [a, y], 'kept by the commit and the tree')
  asked.length = 0
  assert.deepEqual((await directoryFiles('org/repo', null, a, 'x/y', store)).files, ['x/y/a.js', 'x/y/lib/b.js'])
  assert.deepEqual(asked, ['a:', '5:'], 'read again of neither, its id read again alone')
  // A directory the commit has none at answers the whole's within it: none.
  assert.deepEqual(await directoryFiles('org/repo', null, a, 'nowhere', store), { files: [], sizes: [], cut: true })
  // Of a commit whose whole tree isn't cut, nothing more is read.
  asked.length = 0
  assert.deepEqual(await directoryFiles('org/repo', null, b, 'x/y', store), { files: ['x/y/a.js'], sizes: [3], cut: false })
  assert.deepEqual(asked, ['b:1'])
})

test('what a scan of a directory reads of a commit whose whole tree is cut: its files and those directly above it, read a level at a time', async t => {
  const kept = new Map()
  const store = { read: sha => Promise.resolve(kept.get(sha) ?? null), write: (sha, tree) => { kept.set(sha, tree); return Promise.resolve() } }
  const [x, y, z] = ['5', '6', '7'].map(digit => digit.repeat(40))
  // The root's own stasis.config.json sorts past the files kept, as do all of x's.
  const trees = {
    [`${a}:1`]: { tree: [...Array.from({ length: MAX_TREE_FILES }, (_, at) => ({ path: `f${at}`, type: 'blob', size: 1 })),
      { path: 'stasis.config.json', type: 'blob', size: 2 }, { path: 'x/stasis.config.json', type: 'blob', size: 3 }], truncated: false },
    [`${a}:`]: { tree: [{ path: 'stasis.config.json', type: 'blob', size: 2 }, { path: 'x', type: 'tree', sha: x }], truncated: false },
    [`${x}:`]: { tree: [{ path: 'stasis.config.json', type: 'blob', size: 3 }, { path: 'y', type: 'tree', sha: y }, { path: 'z', type: 'tree', sha: z }], truncated: false },
    [`${y}:1`]: { tree: [{ path: 'lib/stasis.config.json', type: 'blob', size: 4 }], truncated: false },
  }
  const asked = []
  t.mock.method(globalThis, 'fetch', input => {
    const url = new URL(typeof input === 'string' ? input : input.url)
    const key = `${url.pathname.split('/').at(-1)}:${url.searchParams.get('recursive') ?? ''}`
    asked.push(`${key.slice(0, 1)}${key.slice(40)}`)
    return Promise.resolve(trees[key] ? Response.json(trees[key]) : Response.json({ message: 'Not Found' }, { status: 404 }))
  })
  assert.deepEqual(await scopeFiles('org/repo', null, a, 'x/y', store),
    { files: ['stasis.config.json', 'x/stasis.config.json', 'x/y/lib/stasis.config.json'], sizes: [2, 3, 4], cut: false })
  assert.deepEqual(asked, ['a:1', 'a:', '5:', '6:1'], 'the whole, then a level at a time down to it, then it whole')
  // A directory the commit has none at answers those above it and the whole's within it.
  assert.deepEqual((await scopeFiles('org/repo', null, a, 'x/nowhere', store)).files, ['stasis.config.json', 'x/stasis.config.json'])
  assert.equal((await scopeFiles('org/repo', null, a, '', store)).cut, true, 'the whole repository answers its whole tree')
})

test('a tree GitHub lists cut short, as a large repository\'s, is read a tree at a time: each tree\'s own entries, and each tree in it whole', async t => {
  const kept = new Map()
  const store = { read: sha => Promise.resolve(kept.get(sha) ?? null), write: (sha, tree) => { kept.set(sha, tree); return Promise.resolve() } }
  const [src, deps, v8, big] = ['1', '2', '3', '4'].map(digit => digit.repeat(40))
  // The commit's and deps' listings whole cut short; v8's and src's not; big's own entries cut short too.
  const trees = {
    [`${a}:1`]: { tree: [{ path: 'README.md', type: 'blob' }], truncated: true },
    [`${a}:`]: { tree: [{ path: 'README.md', type: 'blob' }, { path: 'deps', type: 'tree', sha: deps }, { path: 'src', type: 'tree', sha: src },
      { path: 'vendor', type: 'commit', sha: v8 }, { path: 'bad', type: 'tree', sha: 'main' }], truncated: false },
    [`${src}:1`]: { tree: [{ path: 'a.js', type: 'blob', size: 5 }, { path: 'lib', type: 'tree' }, { path: 'lib/b.js', type: 'blob', size: 6 }], truncated: false },
    [`${deps}:1`]: { tree: [], truncated: true },
    [`${deps}:`]: { tree: [{ path: 'x.c', type: 'blob' }, { path: 'v8', type: 'tree', sha: v8 }], truncated: false },
    [`${v8}:1`]: { tree: [{ path: 'y.cc', type: 'blob', size: 8 }], truncated: false },
    [`${b}:1`]: { tree: [], truncated: true },
    [`${b}:`]: { tree: [{ path: 'z.js', type: 'blob' }, { path: 'big', type: 'tree', sha: big }], truncated: false },
    [`${big}:1`]: { tree: [], truncated: true },
    [`${big}:`]: { tree: [{ path: 'w.js', type: 'blob' }], truncated: true },
  }
  const asked = []
  t.mock.method(globalThis, 'fetch', input => {
    const url = new URL(typeof input === 'string' ? input : input.url)
    const key = `${url.pathname.split('/').at(-1)}:${url.searchParams.get('recursive') ?? ''}`
    asked.push(`${key.slice(0, 1)}${key.slice(40)}`)
    return Promise.resolve(trees[key] ? Response.json(trees[key]) : Response.json({ message: 'Not Found' }, { status: 404 }))
  })
  assert.deepEqual(await repositoryTree('org/repo', null, a, store), { files: ['README.md', 'deps/v8/y.cc', 'deps/x.c', 'src/a.js', 'src/lib/b.js'], sizes: [0, 8, 0, 5, 6], cut: false },
    'no directories, submodules nor trees named by no id; each file with its bytes, as each tree read lists them')
  assert.deepEqual(asked, ['a:1', 'a:', '2:1', '1:1', '2:', '3:1'], 'nearest the root first')
  assert.deepEqual(await repositoryTree('org/repo', null, b, store), { files: ['big/w.js', 'z.js'], sizes: [0, 0], cut: true }, 'a tree\'s own entries cut short, cut')
  assert.equal(kept.size, 2)
})

test('a tree cut short beside trees of as many files as are answered is read alone still, as are trees in it, its files nearer the root kept', async t => {
  const store = { read: () => Promise.resolve(null), write: () => Promise.resolve() }
  const sha = name => name.padEnd(40, '0')
  // Three trees of 26,000 files three levels down, and one listed whole cut short: ten files of its own, and a tree of five.
  const trees = { [`${a}:1`]: { tree: [], truncated: true },
    [`${a}:`]: { tree: [...['1', '2', '3', 'd'].map(name => ({ path: `t${name}`, type: 'tree', sha: sha(name) }))], truncated: false },
    [`${sha('d')}:1`]: { tree: [], truncated: true },
    [`${sha('d')}:`]: { tree: [...Array.from({ length: 10 }, (_, file) => ({ path: `f${file}`, type: 'blob' })), { path: 'in', type: 'tree', sha: sha('e') }], truncated: false },
    [`${sha('e')}:1`]: { tree: Array.from({ length: 5 }, (_, file) => ({ path: `g${file}`, type: 'blob' })), truncated: false } }
  for (const name of ['1', '2', '3']) trees[`${sha(name)}:1`] = { tree: Array.from({ length: 26_000 }, (_, file) => ({ path: `x/y/f${file}`, type: 'blob' })), truncated: false }
  const asked = []
  t.mock.method(globalThis, 'fetch', input => {
    const url = new URL(typeof input === 'string' ? input : input.url)
    const key = `${url.pathname.split('/').at(-1)}:${url.searchParams.get('recursive') ?? ''}`
    asked.push(key)
    return Promise.resolve(Response.json(trees[key]))
  })
  const read = await repositoryTree('org/repo', null, a, store)
  assert.deepEqual([read.files.length, read.cut], [MAX_TREE_FILES, true])
  assert.deepEqual(read.files.filter(path => path.startsWith('td/')).length, 15, 'its own files, and those of the tree in it')
  assert.equal(asked.length, 8, 'each tree read once, alone where cut short')
})

test('each of a cut-short tree\'s trees is read, past as many files as are answered, those nearest the root kept, whichever answers first', async t => {
  const store = { read: () => Promise.resolve(null), write: () => Promise.resolve() }
  // Twelve trees of thirteen thousand files deep in them, six of them more than are answered, then one of ten files of its own, answering soonest.
  const names = [...'abcdefghijkl', 'z']
  const sha = at => at.toString(16).padStart(2, '0').repeat(20)
  const trees = { [`${a}:1`]: { tree: [], truncated: true },
    [`${a}:`]: { tree: names.map((name, at) => ({ path: name, type: 'tree', sha: sha(at) })), truncated: false } }
  for (const [at, name] of names.entries()) {
    trees[`${sha(at)}:1`] = { tree: name === 'z' ? Array.from({ length: 10 }, (_, file) => ({ path: `f${file}`, type: 'blob' }))
      : Array.from({ length: 13_000 }, (_, file) => ({ path: `x/y/f${file}`, type: 'blob' })), truncated: false }
  }
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(typeof input === 'string' ? input : input.url)
    const key = `${url.pathname.split('/').at(-1)}:${url.searchParams.get('recursive') ?? ''}`
    if (!key.startsWith(sha(names.length - 1))) await new Promise(resolve => { setTimeout(resolve, 5) })
    return Response.json(trees[key])
  })
  const read = await repositoryTree('org/repo', null, a, store)
  assert.deepEqual([read.files.length, read.cut], [MAX_TREE_FILES, true])
  assert.deepEqual(read.files.filter(path => path.startsWith('z/')).length, 10, 'the last tree\'s files, nearest the root, kept')
})

test('a commit\'s files are read a hundred a page while each page is full, as many as three hundred, before what it changes is kept', async t => {
  // Commits of 250 and 420 files, and one of exactly a page.
  const counts = { [a]: 250, [b]: 420, [c]: FILES_PAGE }
  const pages = []
  t.mock.method(globalThis, 'fetch', input => {
    const url = new URL(typeof input === 'string' ? input : input.url)
    const sha = url.pathname.split('/').at(-1)
    const [size, page] = [Number(url.searchParams.get('per_page')), Number(url.searchParams.get('page'))]
    pages.push([sha.slice(0, 1), page])
    const files = Array.from({ length: Math.max(0, Math.min(size, counts[sha] - (page - 1) * size)) }, (_, at) => ({ filename: `f${(page - 1) * size + at}.js`, status: 'added' }))
    return Promise.resolve(Response.json({ sha, files }))
  })
  const kept = new Map()
  const store = { read: () => Promise.resolve(new Map()), write: (sha, changes) => { kept.set(sha, changes); return Promise.resolve() } }
  const read = await repositoryChanges('org/repo', null, [a, b, c], store)
  assert.deepEqual([a, b, c].map(sha => [read.get(sha).files.length, read.get(sha).more]), [[250, false], [MAX_FILES, true], [FILES_PAGE, false]])
  assert.deepEqual(read.get(a).files.at(-1), ['f249.js', 'A'], 'the last page\'s files too')
  assert.deepEqual(pages.toSorted(), [['a', 1], ['a', 2], ['a', 3], ['b', 1], ['b', 2], ['b', 3], ['c', 1], ['c', 2]],
    'no page past the three hundredth file, and a full page\'s next asked')
  assert.equal(kept.size, 3)
})
