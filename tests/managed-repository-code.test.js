import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { brotliDecompressSync, gzipSync } from 'node:zlib'
import { STORAGE_MAGIC } from '../server-common/storage-crypto.ts'
import { codeHeadStore } from '../server-managed/npm-kept.ts'
import { createDiskObjectStorage } from '../server-managed/object-storage-disk.ts'
import { MAX_NPM_JSON_LENGTH, MAX_NPM_PACKAGE_BYTES, MAX_NPM_PACKAGE_FILES } from '../server-managed/npm-packages.ts'
import { MAX_KEPT_CODE_BYTES, MAX_REPOSITORY_CODE_BYTES, MAX_REPOSITORY_CODE_FILES, loadRepositoryCodeBody, repositoryCodeFits,
  repositoryCodeKept } from '../server-managed/repository-code.ts'
import { tar } from './_managed-npm.js'
import { mockGithub, publicMetadata, repo } from './_managed-repository.js'
import { ask, connectRepo, openDb, routesOf, signIn } from './_managed-server.js'
import { managedStores } from './_managed-storage.js'
import { storageTestKey } from './_managed-storage-db.js'
import { tempDir } from './_temp-dir.js'

const commit = 'a'.repeat(40)
// Another commit, of the same tree: another branch's and a tag's, and the
// default branch's once it moves.
const other = 'b'.repeat(40)

const files = {
  'README.md': '# repo\n',
  'src/allowed/index.js': 'export const a = 1\n',
  'src/allowed/lib/util.js': 'export const b = 2\n',
  'src/allowed/logo.png': '\0PNG',
  'src/linked/index.js': 'export const d = 4\n',
  'src/other/secret.js': 'export const c = 3\n',
}
// Symlinks by path, to their targets: a package's license linked to the
// workspace root's, as a monorepo links one, and one past the root.
const links = {
  'escape/link': '../../outside',
  'src/linked/LICENSE': '../../README.md',
}
const blobOf = path => Buffer.from(files[path] ?? links[path])
const modeOf = path => Object.hasOwn(links, path) ? '120000' : '100644'

// Git's ids, as GitHub names a commit's trees and blobs.
const objectId = (type, body) => createHash('sha1').update(`${type} ${body.length}\0`).update(body).digest()

// The directory tree of `paths` under `prefix`: names to file paths or subtrees.
function treeOf(prefix) {
  const root = new Map()
  for (const path of [...Object.keys(files), ...Object.keys(links)].filter(candidate => candidate.startsWith(prefix))) {
    const parts = path.slice(prefix.length).split('/')
    let dir = root
    for (const part of parts.slice(0, -1)) {
      if (!dir.has(part)) dir.set(part, new Map())
      dir = dir.get(part)
    }
    dir.set(parts.at(-1), path)
  }
  return root
}

function treeId(dir) {
  const entries = [...dir].map(([name, entry]) => entry instanceof Map ? [`${name}/`, '40000', name, treeId(entry)] : [name, modeOf(entry), name, objectId('blob', blobOf(entry))])
  entries.sort(([a], [b]) => a < b ? -1 : Number(a > b))
  return objectId('tree', Buffer.concat(entries.flatMap(([, mode, name, id]) => [Buffer.from(`${mode} ${name}\0`), id])))
}

// Every tree of the fixture by its id: its directory, `''` the root.
const trees = new Map()
for (const prefix of ['', 'escape/', 'src/', 'src/allowed/', 'src/allowed/lib/', 'src/linked/', 'src/other/']) trees.set(treeId(treeOf(prefix)).toString('hex'), prefix.replace(/\/$/u, ''))
const treeAt = path => [...trees].find(([, dir]) => dir === path)[0]
const prefixOf = tree => trees.get(tree) ? `${trees.get(tree)}/` : ''

// GitHub's listing of a tree, as git/trees answers it: its own entries, or
// with `recursive` every entry under it by its path in it.
function listing(tree, recursive) {
  const walk = (dir, at) => [...dir].flatMap(([name, entry]) => entry instanceof Map
    ? [{ path: at + name, mode: '040000', type: 'tree', sha: treeId(entry).toString('hex') }, ...recursive ? walk(entry, `${at}${name}/`) : []]
    : [{ path: at + name, mode: modeOf(entry), type: 'blob', sha: objectId('blob', blobOf(entry)).toString('hex'), size: blobOf(entry).length }])
  return { sha: tree, tree: walk(treeOf(prefixOf(tree)), ''), truncated: false }
}

// GitHub's tarball of a tree, as git archive writes it: its files under one
// top directory, owned by root.
function tarball(tree) {
  const prefix = prefixOf(tree)
  const blocks = []
  const entry = (path, type, body = Buffer.alloc(0), linkname = '') => {
    const header = Buffer.alloc(512)
    header.write(path, 0, 100)
    header.write(type === '5' ? '0000755\0' : type === '2' ? '0000777\0' : '0000644\0', 100)
    header.write('0000000\0', 108)
    header.write('0000000\0', 116)
    header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124)
    header.write('00000000000\0', 136)
    header.fill(32, 148, 156)
    header.write(type, 156)
    header.write(linkname, 157, 100)
    header.write('ustar\0', 257)
    header.write('00', 263)
    header.write('root', 265)
    header.write('root', 297)
    header.write(`${[...header].reduce((a, b) => a + b, 0).toString(8).padStart(6, '0')}\0 `, 148)
    blocks.push(header, body, Buffer.alloc((512 - body.length % 512) % 512))
  }
  entry('org-repo-aaaaaaa/', '5')
  for (const [file, text] of Object.entries(files).filter(([candidate]) => candidate.startsWith(prefix))) entry(`org-repo-aaaaaaa/${file.slice(prefix.length)}`, '0', Buffer.from(text))
  for (const [link, target] of Object.entries(links).filter(([candidate]) => candidate.startsWith(prefix))) entry(`org-repo-aaaaaaa/${link.slice(prefix.length)}`, '2', undefined, target)
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]))
}

// What GitHub is asked: whether its reader may read the repository, the
// default branch's head, a commit's tree, and what `src/allowed` holds.
const ACCESS = '/repos/org/repo'
const HEAD = `${ACCESS}/commits/heads%2Fmain`
const COMMIT = `${ACCESS}/git/commits/${commit}`
const LISTED = `${ACCESS}/git/trees/${treeAt('src/allowed')}?recursive=1`
const tarballOf = path => `${ACCESS}/tarball/${treeAt(path)}`
const times = (asked, path) => asked.filter(entry => entry === path).length
const tarballs = asked => asked.filter(entry => entry.includes('/tarball/')).length

// GitHub, as the reader and upstream's client ask it; `asked` the paths asked
// for, `truncate` cutting recursive listings short, `reads` how many times
// the repository answers before it is gone, `head` the default branch's
// commit, and by a directory's path, `archives` the one whose tarball it
// sends for it, and `hold` what its tarball waits on before it is sent.
function github(t, { truncate = false, reads = Infinity, archives = {}, head = () => commit, hold = {} } = {}) {
  const asked = []
  mockGithub(t, async ({ pathname, search, searchParams }) => {
    // The repository renamed (`org/renamed`) answers as it, by its new name.
    const path = pathname.replace(/^\/repos\/org\/renamed/u, ACCESS)
    asked.push(path + search)
    if (path === ACCESS) return times(asked, ACCESS) > reads ? Response.json({ message: 'Not Found' }, { status: 404 }) : path === pathname ? publicMetadata : { ...publicMetadata, full_name: 'org/renamed' }
    if (path === HEAD) return { sha: await head() }
    if (path === `${ACCESS}/commits/heads%2Ffeature` || path === `${ACCESS}/commits/tags%2Fv1`) return { sha: other }
    const [, kind, id] = /^\/repos\/org\/repo\/(git\/commits|git\/trees|tarball)\/([a-f\d]{40})$/u.exec(path) ?? []
    if (kind === 'git/commits') return id === commit || id === other ? { sha: id, tree: { sha: treeAt('') } } : null
    if (!trees.has(id)) return null
    const recursive = searchParams.get('recursive') === '1'
    if (kind === 'git/trees') return { ...listing(id, recursive), truncated: recursive && truncate }
    const dir = trees.get(id)
    await hold[dir]
    return new Response(tarball(treeAt(archives[dir] ?? dir)))
  })
  return asked
}

async function untilAsked(asked, path) {
  while (!asked.includes(path)) await setImmediate()
}

// The managed server reading the fixture, as `role`, with byte storage for
// the code it keeps where `storage` asks for it (on disk, encrypted with
// `key` where one is given): a request of a directory at a revision, or of
// any `query`. Its `elsewhere()` is another instance: the same database and
// byte storage, none of this one's memory. `settle()` waits for the work done
// behind its answers, `kept()` lists what its byte storage holds, and `post`
// sends an admin's mutation.
async function fixture(t, { role = 'admin', storage = false, key = null } = {}) {
  const db = openDb(t, { storageEncryptionKey: key })
  const session = await signIn(db, 'manager', { role })
  await connectRepo(db, { path: 'src/allowed', member: session })
  let stores = null
  if (storage) {
    if (key) await db.enableStorageEncryption()
    stores = await managedStores(t, createDiskObjectStorage(await tempDir(t)), { db, key, disk: true })
  }
  const pending = []
  const handlerOf = instance => routesOf(instance, { track(work) { pending.push(work) }, ...stores ? { repositoryCodeStorage: stores.repositoryCodeStorage } : {} })
  const handler = handlerOf(db)
  const requestOf = served => {
    const query = async (asked, options) => {
      const answer = await ask(served, `/api/admin/repositories/code?${new URLSearchParams(asked)}`, { session, ...options })
      if (answer.headers['content-encoding'] === 'br') answer.body = JSON.parse(brotliDecompressSync(answer.bytes).toString())
      return answer
    }
    return Object.assign((path, ref = commit) => query({ repoId: '1', ref, path }), { query })
  }
  return Object.assign(requestOf(handler), {
    db, raw: stores?.raw,
    elsewhere: () => requestOf(handlerOf(Object.create(db))),
    // Asks for a directory as a reader who leaves before the answer.
    left: path => requestOf(async (req, res) => { await once(res.destroy(), 'close'); return handler(req, res) })(path),
    settle: async () => { while (pending.length > 0) await Promise.all(pending.splice(0)) },
    // Byte storage's paths, of either generation.
    kept: async () => (await Promise.all(['cache/', 'cache-encrypted-v1/'].map(async prefix => (await stores.raw.list(prefix, null, 100)).objects.map(object => object.key)))).flat(),
    post: async (path, body) => (await ask(handler, path, { method: 'POST', session, body })).status,
  })
}
// The commit of each directory a fixture's byte storage keeps, once all it read is kept.
async function keptCommits(request) {
  await request.settle()
  return (await request.kept()).map(path => /\/repository-code\/1\/([a-f\d]{40})\//u.exec(path)?.[1] ?? path)
}
const refused = (answer, status, error, message) =>
  assert.deepEqual({ ...answer, headers: answer.headers }, { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }, body: { error } }, message)
const paths = answer => answer.body.files.map(([path]) => path)
const digest = text => `sha256-${createHash('sha256').update(text).digest('base64')}`

test('a directory reads at its revision\'s commit, its files as the npm viewer reads a package\'s, by their paths in it', async t => {
  const request = await fixture(t)
  const asked = github(t)
  const { status, headers, body } = await request('src/allowed', 'heads/main')
  assert.equal(status, 200)
  assert.equal(headers['cache-control'], 'private, no-store')
  assert.deepEqual(body, {
    repoId: 1, repo: 'org/repo', commit, path: 'src/allowed', tree: treeAt('src/allowed'),
    files: [['index.js', 19, 'export const a = 1\n'], ['lib/util.js', 19, 'export const b = 2\n'],
      ['logo.png', 4, null, digest('\0PNG')]], executable: [],
  })
  assert.ok(asked.includes(LISTED), 'its size is asked before its tarball')
  assert.ok(asked.indexOf(LISTED) < asked.indexOf(tarballOf('src/allowed')))
})

test('a directory opened again at its commit asks GitHub for neither its tree nor its listing again, its reader\'s access still asked', async t => {
  const request = await fixture(t)
  const asked = github(t, { reads: 4 })
  const first = await request('src/allowed')
  assert.equal(first.status, 200)
  assert.deepEqual([times(asked, COMMIT), times(asked, LISTED), times(asked, ACCESS)], [1, 1, 2])
  const again = await request('src/allowed')
  assert.equal(again.status, 200)
  assert.deepEqual(again.body, first.body)
  assert.deepEqual([times(asked, COMMIT), times(asked, LISTED)], [1, 1], 'the commit\'s tree at the directory, and what it holds, as GitHub answered them')
  assert.equal(times(asked, ACCESS), 4, 'the reader\'s access asked as ever, before and after')
  // The repository gone from GitHub: its reader is refused before anything kept is read.
  const gone = await request('src/allowed')
  assert.notEqual(gone.status, 200)
})

test('a directory too large to read is told so again without its listing asked again', async t => {
  const request = await fixture(t)
  const asked = github(t, { truncate: true })
  assert.equal((await request('src/allowed')).status, 413)
  assert.equal((await request('src/allowed')).status, 413)
  assert.equal((await request.elsewhere()('src/allowed')).status, 413, 'nor by another instance')
  assert.equal(asked.filter(entry => entry.endsWith('?recursive=1')).length, 1)
})

test('an admin reads the whole repository; a manager, or any team member, only the directories their teams reach whole', async t => {
  const admin = await fixture(t)
  github(t)
  const root = await admin.query({ repoId: '1', ref: 'heads/main' })
  assert.equal(root.status, 200)
  assert.deepEqual(paths(root), [...Object.keys(files), ...Object.keys(links)].toSorted(), 'its symlinks too')

  const manager = await fixture(t, { role: 'manage' })
  assert.deepEqual(paths(await manager('src/allowed/lib')), ['util.js'])
  for (const path of ['', 'src', 'src/other']) refused(await manager(path), 404, 'no-directory', path)
  assert.equal((await manager.query({ repoId: '2', ref: commit, path: 'src/allowed' })).body.error, 'no-repository')

  // A member at the view or triage role reads as a manager does; none, nothing.
  for (const role of ['view', 'triage']) {
    const member = await fixture(t, { role })
    assert.deepEqual(paths(await member('src/allowed/lib')), ['util.js'], role)
    assert.equal((await member('')).body.error, 'no-directory', role)
  }
  assert.equal((await (await fixture(t, { role: 'none' }))('src/allowed/lib')).status, 403)
})

test('a directory\'s symlinks may reach the repository\'s root, as a monorepo package\'s LICENSE does, and no further', async t => {
  const request = await fixture(t)
  github(t)
  const target = '../../README.md'
  for (const [path, at] of [['src/linked', 'LICENSE'], ['src', 'linked/LICENSE'], ['', 'src/linked/LICENSE']]) {
    const { status, body } = await request(path)
    assert.equal(status, 200, path)
    assert.deepEqual(body.files.find(([file]) => file === at), [at, target.length, null, digest(target), target], `${path}: a link listed with its target, no text`)
  }
  refused(await request('escape'), 422, 'directory-unreadable', 'a link past the root, as @preventive/archive refuses its tarball')
})

test('a directory\'s tarball holding another tree is GitHub\'s answer gone wrong, not one the viewer cannot read', async t => {
  const request = await fixture(t)
  github(t, { archives: { 'src/allowed': 'src/other' } })
  refused(await request('src/allowed'), 502, 'github-malformed')
})

test('a directory too large to hold, or listed short, is refused before its tarball is asked for', async t => {
  const request = await fixture(t)
  const asked = github(t, { truncate: true })
  assert.deepEqual((await request.query({ repoId: '1', ref: commit })).body, { error: 'directory-too-large', commit })
  assert.equal(tarballs(asked), 0)
  assert.equal(times(asked, ACCESS), 2, 'access is checked again before the commit is named')
  t.mock.restoreAll()
  // Access gone meanwhile names nothing.
  github(t, { truncate: true, reads: 1 })
  const gone = await request.query({ repoId: '1', ref: commit })
  assert.equal(gone.status, 404)
  assert.equal(gone.body.commit, undefined)
  assert.equal(repositoryCodeFits({ files: 80_000, bytes: 256 * 1024 * 1024 }), true)
  assert.equal(repositoryCodeFits({ files: 80_001, bytes: 1 }), false)
  assert.equal(repositoryCodeFits({ files: 1, bytes: 256 * 1024 * 1024 + 1 }), false)
  assert.equal(repositoryCodeFits(null), false)
})

// A directory's tree being read, listed as so many files of so many bytes,
// its tarball `tgz` or a promise of it.
const loading = (tree, count, bytes, tgz) =>
  loadRepositoryCodeBody({ repoId: 1, repo: 'org/repo', commit, path: '', tree: tree.repeat(40), listed: { files: count, bytes } }, () => Promise.resolve(tgz))
const archive = entries => gzipSync(tar(entries.map(([path, data]) => ({ name: `org-repo-aaaaaaa/${path}`, data }))))
async function filesRead(load) {
  try { return JSON.parse(brotliDecompressSync(await load.result).toString()).files } finally { load.release() }
}

test('a directory unpacks within its own bounds, past a package\'s, and no further', async () => {
  const read = async (count, tree) => (await filesRead(loading(tree, count, count, archive(Array.from({ length: count }, (_, i) => [`f${i}`, 'x']))))).length
  assert.equal(await read(MAX_NPM_PACKAGE_FILES + 1, 'b'), MAX_NPM_PACKAGE_FILES + 1)
  await assert.rejects(read(MAX_REPOSITORY_CODE_FILES + 1, 'c'), err => err.status === 413 && err.message === 'directory-too-large')
})

test('a directory reads two files at paths differing only in case, as git holds them, where a package\'s are refused', async () => {
  assert.deepEqual(await filesRead(loading('d', 2, 2, archive([['README.md', 'a'], ['readme.md', 'b']]))), [['README.md', 1, 'a'], ['readme.md', 1, 'b']])
})

test('a directory past a package\'s bounds takes as many places among the active loads as packages its files would fill', async () => {
  const gate = Promise.withResolvers()
  const load = (tree, count, bytes) => loading(tree, count, bytes, gate.promise)
  const busy = /repository-busy/u
  const held = [load('1', 1, 1), load('2', MAX_NPM_PACKAGE_FILES, MAX_NPM_PACKAGE_BYTES)]
  await assert.rejects(load('3', 1, 2 * MAX_NPM_PACKAGE_BYTES + 1).result, busy, 'three packages\' bytes find two places')
  held.push(load('4', MAX_NPM_PACKAGE_FILES + 1, 1))
  await assert.rejects(load('5', 1, 1).result, busy, 'two packages\' files take the other two')
  gate.resolve(archive([['a', 'a']]))
  await Promise.all(held.map(each => each.result))
  for (const each of held) each.release()
  const largest = load('6', MAX_REPOSITORY_CODE_FILES, MAX_REPOSITORY_CODE_BYTES)
  await assert.rejects(load('7', 1, 1).result, busy, 'the largest takes every place')
  await largest.result
  largest.release()
  const after = load('7', 1, 1)
  await after.result
  after.release()
})

test('a directory\'s JSON is held to what its places hold, as its listing cannot tell how far escaping grows it', async () => {
  const size = Math.floor(MAX_NPM_JSON_LENGTH / 6) + 1
  const tgz = archive([['controls', Buffer.alloc(size, 1)]])
  const one = loading('8', 1, size, tgz)
  await assert.rejects(one.result, err => err.status === 413 && err.message === 'directory-too-large', 'one place holds a package\'s JSON')
  one.release()
  const two = loading('9', 1, MAX_NPM_PACKAGE_BYTES + 1, tgz)
  assert.ok((await two.result).byteLength > 0, 'two hold twice that')
  two.release()
})

test('a directory the commit has none at is none to read; bad queries, other methods and signed-out readers are refused', async t => {
  const request = await fixture(t)
  github(t)
  refused(await request('missing'), 404, 'no-directory')
  assert.equal((await request.query({ repoId: 'x' })).status, 400)
  assert.equal((await request.query({ repoId: '1', path: '../src' })).status, 400)
  assert.equal((await request.query({ repoId: '1' }, { method: 'POST' })).status, 405)
  assert.equal((await request.query({ repoId: '1' }, { session: null })).status, 401)
})

test('a directory\'s tree and what it holds, as GitHub answered them, are kept in the database for another instance to read', async t => {
  const request = await fixture(t)
  const asked = github(t)
  const first = await request('src/allowed')
  assert.equal(first.status, 200)
  const again = await request.elsewhere()('src/allowed')
  assert.deepEqual(again.body, first.body)
  assert.deepEqual([times(asked, COMMIT), times(asked, LISTED)], [1, 1], 'neither asked again by an instance that never read them')
  assert.equal(tarballs(asked), 2, 'its files read again, with no byte storage to keep them')
})

test('a directory of the default branch\'s head is kept in byte storage: opened again, by the branch or its commit, on another instance, nothing of it is asked of GitHub again', async t => {
  const request = await fixture(t, { storage: true })
  const asked = github(t)
  const first = await request('src/allowed', '')
  assert.equal(first.status, 200)
  await request.settle()
  const kept = await request.kept()
  assert.equal(kept.length, 1)
  assert.match(kept[0], /^cache\/repository-code\/1\/a{40}\/v3-[a-f\d]{64}\.json\.br$/u, 'by the repository, then the commit')
  const read = asked.length
  const elsewhere = request.elsewhere()
  for (const ref of ['', 'heads/main', commit]) {
    const again = await elsewhere('src/allowed', ref)
    assert.equal(again.status, 200, ref)
    assert.deepEqual(again.headers, first.headers, ref)
    assert.deepEqual(again.bytes, first.bytes, `${ref}: as it was sent`)
  }
  assert.deepEqual(asked.slice(read).filter(entry => entry !== ACCESS), [HEAD, HEAD],
    'by the branch, its head alone: no tree, listing or tarball')
  assert.equal(times(asked, ACCESS), 2 + 3 * 2, 'the reader\'s access asked as ever, before and after')
  // The reader's access gone by the time it is checked again: what is kept is not sent.
  t.mock.restoreAll()
  const later = github(t, { reads: 1 })
  const gone = await elsewhere('src/allowed')
  assert.equal(gone.status, 404)
  assert.equal(gone.body.files, undefined)
  assert.ok(!later.some(entry => entry.includes('/git/') || entry.includes('/tarball/')), 'it was read as kept')
})

test('a kept directory takes a place among the active loads as one read from GitHub does: none left, it is refused as busy, and sent once one is', async t => {
  const request = await fixture(t, { storage: true })
  github(t)
  assert.equal((await request('src/allowed', '')).status, 200)
  await request.settle()
  const elsewhere = request.elsewhere()
  // Every place taken by the largest directory there is, read from GitHub, unanswered.
  const gate = Promise.withResolvers()
  const largest = loadRepositoryCodeBody({ repoId: 2, repo: 'org/other', commit: other, path: '', tree: 'e'.repeat(40),
    listed: { files: MAX_REPOSITORY_CODE_FILES, bytes: MAX_REPOSITORY_CODE_BYTES } }, () => gate.promise)
  const busy = await elsewhere('src/allowed')
  assert.deepEqual([busy.status, busy.body.error], [429, 'repository-busy'])
  gate.reject(new Error('gone'))
  await largest.result.catch(() => {})
  largest.release()
  const sent = await elsewhere('src/allowed')
  assert.equal(sent.status, 200)
})

test('a reader gone before a kept directory is read takes no place among the active loads', async t => {
  const request = await fixture(t, { storage: true })
  github(t)
  const directories = ['src/allowed', 'src/allowed/lib', 'src/linked', 'src/other', 'src']
  for (const path of directories) assert.equal((await request(path, '')).status, 200, path)
  await request.settle()
  assert.equal((await request.kept()).length, directories.length)
  // One for each place among the active loads, each of a different directory.
  for (const path of directories.slice(0, 4)) await request.left(path)
  assert.equal((await request('src')).status, 200)
})

test('only the default branch\'s head is kept: a read of another branch, a tag, or a commit not known as its head keeps nothing', async t => {
  const request = await fixture(t, { storage: true })
  const asked = github(t)
  assert.equal((await request('src/allowed')).status, 200)
  await request.settle()
  assert.deepEqual(await request.kept(), [], 'a commit no read of the default branch has named its head')
  assert.equal((await request('src/allowed', '')).status, 200)
  for (const ref of ['heads/feature', 'tags/v1', other]) assert.equal((await request('src/allowed', ref)).body.commit, other, ref)
  assert.equal((await request('src')).status, 200)
  assert.deepEqual(await keptCommits(request), [commit, commit], 'the head\'s directories, by its branch and by its commit')
  assert.equal(tarballs(asked), 6, 'the others read each time')
})

test('when the default branch moves, a read of it removes what was kept at the head before; one kept for that head meanwhile removes itself', async t => {
  let head = commit
  const slow = Promise.withResolvers()
  const request = await fixture(t, { storage: true })
  const asked = github(t, { head: () => head, hold: { 'src/linked': slow.promise } })
  for (const path of ['src/allowed', 'src']) assert.equal((await request(path, '')).status, 200, path)
  assert.deepEqual(await keptCommits(request), [commit, commit])
  head = other
  assert.equal((await request('src/allowed', 'heads/main')).body.commit, other)
  assert.deepEqual(await keptCommits(request), [other])
  // The head before, by its commit, as an older route names it: read, not kept.
  assert.equal((await request('src')).status, 200)
  assert.deepEqual(await keptCommits(request), [other])
  // A read of the head as kept, its tarball still coming as another instance
  // finds the branch moved: what it keeps goes again.
  const reading = request.elsewhere()('src/linked', other)
  await untilAsked(asked, tarballOf('src/linked'))
  head = commit
  assert.equal((await request('src/allowed', '')).body.commit, commit)
  slow.resolve()
  assert.equal((await reading).body.commit, other)
  assert.deepEqual(await keptCommits(request), [commit])
})

test('a repository renamed has what was kept under its name before removed as a read next names its head, as is one kept under it meanwhile', async t => {
  const request = await fixture(t, { storage: true })
  const slow = Promise.withResolvers()
  const asked = github(t, { hold: { 'src/linked': slow.promise } })
  for (const path of ['src/allowed', 'src']) assert.equal((await request(path, '')).status, 200, path)
  assert.deepEqual(await keptCommits(request), [commit, commit])
  // Another directory of its head, by its name before, its tarball coming as it is renamed.
  const reading = request('src/linked')
  await untilAsked(asked, tarballOf('src/linked'))
  await request.db.selectRepo({ ...repo, fullName: 'org/renamed' }, Date.now())
  const read = await request('src/allowed', '')
  assert.deepEqual([read.status, read.body.repo], [200, 'org/renamed'])
  slow.resolve()
  assert.equal((await reading).status, 409)
  await request.settle()
  // The directory read by its new name, kept unless the read by its name
  // before removed its commit's as it found the name moved on.
  const renamed = `cache/repository-code/1/${commit}/v3-${createHash('sha256').update(JSON.stringify(['org/renamed', 'src/allowed'])).digest('hex')}.json.br`
  assert.deepEqual((await request.kept()).filter(key => key !== renamed), [], 'none kept under its name before')
  assert.equal((await request('src/allowed')).bytes.equals(read.bytes), true, 'read by its new name')
  await request.settle()
})

// The repository deactivated, and removed.
const REMOVALS = [['/api/admin/repositories/select', { repoId: 1, selected: false }],
  ['/api/admin/repositories/remove', { repoId: 1, fullName: 'org/repo', acknowledge: true, deleteTriage: false }]]

test('a repository deactivated or removed has what was kept of its code removed, as is one kept for it meanwhile', async t => {
  for (const [path, body] of REMOVALS) {
    const request = await fixture(t, { storage: true })
    const slow = Promise.withResolvers()
    const asked = github(t, { hold: { 'src/linked': slow.promise } })
    for (const [dir, ref] of [['src/allowed', ''], ['src', commit]]) assert.equal((await request(dir, ref)).status, 200, path)
    assert.deepEqual(await keptCommits(request), [commit, commit], path)
    // Another directory of its head, its tarball coming as the repository goes.
    const reading = request('src/linked')
    await untilAsked(asked, tarballOf('src/linked'))
    assert.equal(await request.post(path, body), 200, path)
    assert.deepEqual(await request.kept(), [], path)
    assert.equal(await codeHeadStore(request.db).read('1'), null, `${path}: nor the commit they were kept at`)
    slow.resolve()
    assert.equal((await reading).status, 404, `${path}: not sent`)
    await request.settle()
    assert.deepEqual(await request.kept(), [], `${path}: what it read kept for none`)
    t.mock.restoreAll()
  }
})

test('a read of the default branch whose head comes as the repository is deactivated or removed keeps nothing, nor its head', async t => {
  for (const [path, body] of REMOVALS) {
    const request = await fixture(t, { storage: true })
    const slow = Promise.withResolvers()
    const asked = github(t, { head: () => slow.promise.then(() => commit) })
    const reading = request('src/allowed', '')
    await untilAsked(asked, HEAD)
    assert.equal(await request.post(path, body), 200, path)
    slow.resolve()
    assert.equal((await reading).status, 404, `${path}: not sent`)
    await request.settle()
    assert.deepEqual(await request.kept(), [], path)
    assert.equal(await codeHeadStore(request.db).read('1'), null, `${path}: nor the commit it read`)
    t.mock.restoreAll()
  }
})

test('a body past MAX_KEPT_CODE_BYTES is not kept, nor one kept past it read', async t => {
  const put = [], work = []
  const storage = {
    put: (key, bytes) => { put.push(bytes.byteLength); return Promise.resolve() },
    open: () => Promise.resolve({ size: MAX_KEPT_CODE_BYTES + 1, stream: Readable.from([]) }),
    delete: () => Promise.resolve(),
  }
  const kept = repositoryCodeKept(storage, codeHeadStore(openDb(t)), () => Promise.resolve(true), job => { work.push(job) })
  const at = { repoId: 1, repo: 'org/repo', commit, path: '' }
  assert.equal(await kept.at(at, '', 'main'), true)
  // Bodies by their sizes alone, as neither keeping one nor this storage reads more of it.
  kept.keep(at, { byteLength: MAX_KEPT_CODE_BYTES + 1 })
  kept.keep({ ...at, path: 'src' }, { byteLength: MAX_KEPT_CODE_BYTES })
  await Promise.all(work)
  assert.deepEqual(put, [MAX_KEPT_CODE_BYTES])
  const read = kept.read(at)
  assert.equal(await read.result, null)
  read.release()
})

test('with storage encrypted, a kept directory is ciphertext at rest, bound to its path, and reads back', async t => {
  const request = await fixture(t, { storage: true, key: storageTestKey })
  const asked = github(t)
  const allowed = await request('src/allowed', '')
  const src = await request('src', '')
  await request.settle()
  const kept = await request.kept()
  assert.equal(kept.length, 2)
  assert.ok(kept.every(path => path.startsWith('cache-encrypted-v1/repository-code/1/')), 'apart from the plaintext generation')
  const stored = await Promise.all(kept.map(async path => {
    const parts = []
    for await (const part of (await request.raw.open(path)).stream) parts.push(part)
    return Buffer.concat(parts)
  }))
  for (const bytes of stored) {
    assert.ok(bytes.subarray(0, STORAGE_MAGIC.length).equals(STORAGE_MAGIC))
    for (const sent of [allowed, src]) assert.equal(bytes.indexOf(sent.bytes.subarray(0, 32)), -1, 'none of a body as sent')
  }
  assert.deepEqual((await request.elsewhere()('src/allowed')).bytes, allowed.bytes)
  assert.equal(tarballs(asked), 2, 'read back as kept')
  // One path's ciphertext in another's place reads as none kept: that
  // directory is read again, its own files sent.
  for (const [i, path] of kept.entries()) await request.raw.put(path, stored[1 - i])
  const again = await request.elsewhere()('src')
  assert.deepEqual(again.body, src.body)
  assert.equal(tarballs(asked), 3)
})
