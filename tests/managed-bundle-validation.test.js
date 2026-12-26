// A Stasis bundle validated as the app reads its repository
// (server-managed/bundle-validation.ts), and kept and told (GET and POST
// /api/bundles/:id/validation). Stasis's rules themselves are its own tests'.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { brotliCompressSync } from 'node:zlib'
import { Bundle } from '@exodus/stasis-core/bundle'
import { gitBlobId } from '@exodus/stasis/validate'
import { people } from './_managed-repository-dependency-reviews.js'
import { REGISTRY, packageOf } from './_managed-npm.js'
import { answerFetch } from './_fetch.js'
import { ask, openDb, routesOf } from './_managed-server.js'
import { publicMetadata } from './_managed-repository.js'

const commit = '7'.repeat(40)
const id = '00000000-0000-4000-8000-000000000002'
const sha256 = text => createHash('sha256').update(text).digest('hex')
const blob = text => gitBlobId(Buffer.from(text))
// ms@2.1.3 as published, and as its patch changes it.
const MS = { 'index.js': 'one\ntwo\nthree\n', 'package.json': '{"name":"ms","version":"2.1.3"}\n', 'readme.md': 'left out of the bundle\n' }
const MS_PATCH = `diff --git a/index.js b/index.js
index 1111111..2222222 100644
--- a/index.js
+++ b/index.js
@@ -1,3 +1,3 @@
 one
-two
+TWO
 three
`
// The bundle, built in `web`: its own code; ms patched; left with a file
// changed and one its package hasn't; gone, published nowhere; a Composer
// package; and Stasis's empty placeholder, which is allowed.
function details() {
  const bundle = new Bundle({
    repo: { github: 'org/repo', directory: 'web', commit },
    modules: new Map(Object.entries({
      '.': { name: 'app', version: '1.0.0', files: { 'src/main.js': 'main\n', 'src/changed.js': 'edited here\n', 'src/extra.js': 'not on GitHub\n',
        'src/link.js': 'linked\n', 'src/crlf.js': 'a\r\nb\r\n', 'vendor/sub/x.js': 'in a submodule\n', 'patches/ms@2.1.3.patch': MS_PATCH,
        '.stasis/empty-module.js': '', 'icon.png': 'AP8=' } },
      'node_modules/ms': { name: 'ms', version: '2.1.3', files: { 'index.js': 'one\nTWO\nthree\n', 'package.json': MS['package.json'] } },
      'node_modules/left': { name: 'left', version: '1.0.0', files: { 'index.js': 'tampered\n', 'injected.js': 'x\n' } },
      'node_modules/gone': { name: 'gone', version: '1.0.0', files: { 'index.js': '\n' } },
      'vendor/org/php': { ecosystem: 'composer', name: 'org/php', version: '1.0.0', files: { 'a.php': '<?php\n' } },
    })),
    formats: new Map([['patches/ms@2.1.3.patch', 'patch'], ['icon.png', 'resource:base64'], ['src', 'directory']]),
  })
  return { kind: 'stasis', bundle: Bundle.parse(bundle.serialize()) }
}
// A file's entry in a tree of git's.
const fileOf = text => ({ sha: blob(text), mode: '100644', type: 'blob' })
// The commit's tree under `web`, as GitHub lists it.
const TREE = {
  'web/src/main.js': fileOf('main\n'),
  'web/src/changed.js': fileOf('as committed\n'),
  'web/src/link.js': { sha: blob('../linked.js'), mode: '120000', type: 'blob' },
  'web/src/crlf.js': fileOf('a\nb\n'),
  'web/vendor/sub': { sha: 'c'.repeat(40), mode: '160000', type: 'commit' },
  'web/patches/ms@2.1.3.patch': fileOf(MS_PATCH),
  'web/icon.png': { sha: gitBlobId(Buffer.from('AP8=', 'base64')), mode: '100644', type: 'blob' },
}
// git's id of a tree of `entries` (each `{ path: its name, mode, sha }`), in
// git's order, a tree's name with a `/` after it.
function treeIdOf(entries) {
  const name = entry => Buffer.from(entry.mode === '040000' ? `${entry.path}/` : entry.path)
  const body = Buffer.concat(entries.toSorted((a, b) => Buffer.compare(name(a), name(b)))
    .map(entry => Buffer.concat([Buffer.from(`${entry.mode.replace(/^0/u, '')} ${entry.path}\0`), Buffer.from(entry.sha, 'hex')])))
  return createHash('sha1').update(`tree ${body.length}\0`).update(body).digest('hex')
}
// The tree of `files` (by path) as GitHub lists it whole: its id, and each
// entry, a tree's too, by its path.
function treeOf(files) {
  const listed = []
  const build = (prefix, paths) => {
    const entries = [...Map.groupBy(Object.entries(paths), ([path]) => path.split('/')[0])].map(([name, group]) => (group.length === 1 && group[0][0] === name
      ? { path: name, ...group[0][1] }
      : { path: name, mode: '040000', type: 'tree', sha: build(`${prefix}${name}/`, Object.fromEntries(group.map(([path, entry]) => [path.slice(name.length + 1), entry]))) }))
    listed.push(...entries.map(entry => ({ ...entry, path: `${prefix}${entry.path}` })))
    return treeIdOf(entries)
  }
  return { id: build('', files), tree: listed }
}
// npm's packages, as published.
const PACKAGES = { ms: packageOf('ms', '2.1.3', MS), left: packageOf('left', '1.0.0', { 'index.js': 'original\n', 'other.js': 'never bundled\n' }) }

// The app's API as `who` asks it, over a bundle stored at org/repo's `web`,
// GitHub's tree at its commit (with `repoFiles` beside TREE, their contents
// read there too), its main branch's head at `head` (whose history holds the
// commit where it is the commit itself), and npm's registry as PACKAGES says,
// the registry answering once `gate` settles.
async function fixture(t, { repo = true, gate = Promise.resolve(), repoFiles = {}, head = commit } = {}) {
  const db = openDb(t)
  const users = await people(db)
  const bytes = brotliCompressSync(Buffer.from(details().bundle.serialize()))
  await db.insertBundle({ id, integrity: 'sha512-validated', filename: 'web.stasis.code.br', kind: 'stasis', byteSize: bytes.length, uploadedBy: users.admin.userId,
    uploadedByLogin: 'admin', repoId: repo ? 1 : null, repoDirectory: repo ? 'web' : '' }, Date.now())
  const asked = []
  const listing = treeOf({ ...TREE, ...Object.fromEntries(Object.entries(repoFiles).map(([path, text]) => [path, fileOf(text)])) })
  answerFetch(t, href => {
    const url = new URL(href)
    asked.push(`${url.host}${url.pathname}${url.search}`)
    if (url.host === 'api.github.com') {
      if (url.pathname === '/repos/org/repo') return publicMetadata
      if (url.pathname === '/repos/org/repo/git/ref/heads/main') return { ref: 'refs/heads/main', object: { type: 'commit', sha: head } }
      if (url.pathname === '/repos/org/repo/tags') return []
      if (url.pathname === '/repos/org/repo/branches') return [{ name: 'main', commit: { sha: head } }]
      if (url.pathname === `/repos/org/repo/git/commits/${commit}`) return { sha: commit, tree: { sha: listing.id } }
      if (url.pathname === `/repos/org/repo/git/trees/${listing.id}` && url.search === '?recursive=1') {
        return { sha: listing.id, truncated: false, tree: listing.tree }
      }
      const path = decodeURIComponent(url.pathname.slice('/repos/org/repo/contents/'.length))
      if (url.pathname.startsWith('/repos/org/repo/contents/') && url.searchParams.get('ref') === commit && typeof repoFiles[path] === 'string') {
        const text = Buffer.from(repoFiles[path])
        return { type: 'file', path, size: text.length, sha: gitBlobId(text), encoding: 'base64', content: text.toString('base64') }
      }
      // A commit of none of its history (a fork's), GitHub's compare finding none in common with a ref.
      return Response.json({ message: 'Not Found' }, { status: 404 })
    }
    for (const { doc, tgz } of Object.values(PACKAGES)) {
      if (href === `${REGISTRY}/${doc.name}/${doc.version}`) return gate.then(() => doc)
      if (href === doc.dist.tarball) return new Response(tgz)
    }
    return Response.json({ error: 'Not found' }, { status: 404 })
  })
  const handler = routesOf(db, { bundleStore: { get: () => Promise.resolve(bytes) } })
  const send = (who, method, options) => ask(handler, `/api/bundles/${id}/validation`, { method, session: users[who], ...options })
  return { db, send, asked, listing }
}
// `team` given only the bundle's directory of the repository it has all of.
async function narrow(db, team) {
  await db.removeTeamRepo(team, 1)
  await db.setTeamRepo(team, 1, 'web')
}
// Has `change` made once the kept validations are next read, before what is read of them is told.
function onceRead(t, db, change) {
  const read = db.getFirstUpstreamCacheEntries.bind(db)
  t.mock.method(db, 'getFirstUpstreamCacheEntries', async (...keys) => {
    const found = await read(...keys)
    await change()
    return found
  }, { times: 1 })
}

test('a bundle validated on request: its own code too for a reader of all of its repository, kept and told again without fetching anything', async t => {
  const { db, send, asked, listing } = await fixture(t)
  assert.deepEqual((await send('alice')).body, { validation: null }, 'none yet')
  assert.equal((await send('alice', 'POST', { csrf: null })).status, 403, 'a validation needs the CSRF token')
  const run = await send('alice', 'POST')
  assert.equal(run.status, 200)
  const { validation } = run.body
  assert.deepEqual([validation.status, validation.own.checked, validation.counts.matched, validation.counts.differs, validation.counts.unexpected, validation.counts.unverified],
    ['invalid', true, 6, 3, 3, 2])
  assert.deepEqual([validation.own.ref, validation.lockfiles, validation.lockfileError], [{ branch: 'main' }, null, 'no-lockfile'],
    'the commit main\'s; no lockfile at it, its dependencies held to their registry alone')
  assert.deepEqual(validation.packages.find(pkg => pkg.name === 'ms').patch, { path: 'patches/ms@2.1.3.patch', from: 'bundle', verified: true, applied: true },
    'the bundle\'s patch as the repository has it')
  assert.ok(asked.includes(`registry.npmjs.org/ms/2.1.3`) && asked.includes(`api.github.com/repos/org/repo/git/trees/${listing.id}?recursive=1`), 'npm and GitHub asked')
  asked.length = 0
  assert.deepEqual((await send('alice')).body, { validation }, 'kept')
  assert.deepEqual(asked.filter(path => !path.startsWith('api.github.com/repos/org/repo')), [], 'nothing fetched to tell it')

  // A reader of only part of the repository is told none of it, and validates its dependencies alone.
  await db.setTeamRepo('two', 1, 'web')
  assert.deepEqual((await send('manager')).body, { validation: null })
  const theirs = (await send('manager', 'POST')).body.validation
  // Own code's 8, Composer's, gone's, and ms's 2, which only the bundle's patch, unverified with no repository read, makes as they should be.
  assert.deepEqual([theirs.own, theirs.counts.unverified, theirs.lockfiles], [{ checked: false, reason: 'no-access' }, 12, null])
  assert.ok(!theirs.problems.some(problem => problem.of === 'own'))
  assert.deepEqual((await send('manager')).body.validation, theirs)
  assert.deepEqual((await send('alice')).body.validation, validation, 'hers still the one checking its own code')
  assert.equal((await send('carol', 'POST')).status, 404, 'one of no bundle')

  // Her team narrowed to the bundle's directory as the kept one is read: told the one that didn't check own code.
  onceRead(t, db, () => narrow(db, 'one'))
  assert.deepEqual((await send('alice')).body.validation, theirs, 'none of own code told her')

  await db.setTeamRepo('one', 1, null)

  // The bundle moved as the kept one is read: refused, as one of another place.
  onceRead(t, db, () => db.setBundleRepo(id, 1, 'other'))
  const moved = await send('alice')
  assert.deepEqual([moved.status, moved.body], [409, { error: 'repository-changed' }])
  await db.setBundleRepo(id, 1, 'web')

  // Her team narrowed as her new one is kept, after her run checked her access: refused it.
  const write = db.setUpstreamCacheEntry.bind(db)
  let narrowed = false
  t.mock.method(db, 'setUpstreamCacheEntry', async (key, ...rest) => {
    await write(key, ...rest)
    if (narrowed || !key.startsWith('bundles/validations')) return
    narrowed = true
    await narrow(db, 'one')
  })
  const refused = await send('alice', 'POST')
  assert.deepEqual([narrowed, refused.status, refused.body], [true, 404, { error: 'no-directory' }])
})

test('a validation of own code is shared by its reader\'s requests alone, each reader\'s access checked again after their own run', async t => {
  const gate = Promise.withResolvers()
  const { db, send, asked } = await fixture(t, { gate: gate.promise })
  await db.setTeamRepo('two', 1, null) // his team reads all of the repository, as hers does
  const runs = () => asked.filter(path => path === 'registry.npmjs.org/ms/2.1.3').length
  const started = (count, message) => t.waitFor(() => assert.equal(runs(), count, message), { interval: 5, timeout: 10_000 })
  const hers = send('alice', 'POST')
  await started(1, 'hers under way')
  const his = send('manager', 'POST')
  await started(2, 'run apart, his request not sharing hers')
  // His access narrowed to the bundle's directory while his run reads the repository.
  await narrow(db, 'two')
  gate.resolve()
  const [her, him] = await Promise.all([hers, his])
  assert.deepEqual([her.status, her.body.validation.own.checked], [200, true])
  assert.deepEqual([him.status, him.body], [404, { error: 'no-directory' }], 'none of own code told him')
})

test('a bundle of no repository has its dependencies validated, its own code told unverified, and the files only its own patch makes', async t => {
  const { send } = await fixture(t, { repo: false })
  const { validation } = (await send('admin', 'POST')).body
  assert.deepEqual([validation.status, validation.own, validation.lockfiles], ['invalid', { checked: false, reason: 'no-repository' }, null])
  const ms = validation.packages.find(pkg => pkg.name === 'ms')
  assert.deepEqual([ms.status, ms.reason, ms.patch], ['unverified', 'patch-unverified', { path: 'patches/ms@2.1.3.patch', from: 'bundle', verified: false }])
})

// org/repo's pnpm-lock.yaml at the commit: ms patched by the bundle's patch, left as published, each
// with its tarball's integrity; gone, which it locks none of.
const PNPM_LOCK = () => {
  const integrity = name => PACKAGES[name].doc.dist.integrity
  return `lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\n\npatchedDependencies:\n  ms@2.1.3:\n    hash: ${sha256(MS_PATCH)}\n`
    + `    path: web/patches/ms@2.1.3.patch\n\nimporters:\n\n  web:\n    dependencies:\n      left:\n        specifier: 1.0.0\n        version: 1.0.0\n      ms:\n        specifier: 2.1.3\n`
    + `        version: 2.1.3(patch_hash=${sha256(MS_PATCH)})\n\npackages:\n\n  left@1.0.0:\n    resolution: {integrity: ${integrity('left')}}\n\n  ms@2.1.3:\n`
    + `    resolution: {integrity: ${integrity('ms')}}\n\nsnapshots:\n\n  left@1.0.0: {}\n\n  ms@2.1.3(patch_hash=${sha256(MS_PATCH)}): {}\n`
}

test('a bundle\'s dependencies held to the lockfile installing it at its commit: each fetched with the integrity it locks, one it locks none of failing', async t => {
  const { send, asked } = await fixture(t, { repoFiles: { 'pnpm-lock.yaml': PNPM_LOCK(), 'pnpm-workspace.yaml': 'packages:\n  - web\n' } })
  const { validation } = (await send('alice', 'POST')).body
  assert.deepEqual([validation.status, validation.lockfiles, validation.lockfileError, validation.counts.lockFailures], ['invalid', ['pnpm-lock.yaml'], undefined, 1])
  assert.deepEqual(validation.packages.map(pkg => [pkg.name, pkg.status, pkg.reason ?? null]), [['gone', 'invalid', 'not-locked'], ['left', 'invalid', null],
    ['org/php', 'unverified', 'unsupported'], ['ms', 'valid', null]])
  assert.deepEqual(validation.packages.find(pkg => pkg.name === 'ms').patch, { hash: sha256(MS_PATCH), path: 'patches/ms@2.1.3.patch', from: 'bundle', verified: true, applied: true })
  assert.ok(asked.includes('registry.npmjs.org/ms/2.1.3') && asked.includes('registry.npmjs.org/ms/-/ms-2.1.3.tgz'), 'the integrity locked held to the registry\'s, then its tarball fetched with it')
  assert.ok(!asked.some(path => path.startsWith('registry.npmjs.org/gone')), 'gone, locked by none, never fetched')
})

test('a commit of no branch or tag of the repository (a fork\'s, which GitHub serves through its name too, or one it has none of) leaves own code unverified, its lockfile not held to', async t => {
  const { send, asked } = await fixture(t, { head: 'e'.repeat(40), repoFiles: { 'pnpm-lock.yaml': PNPM_LOCK() } })
  const { validation } = (await send('alice', 'POST')).body
  assert.deepEqual([validation.status, validation.own, validation.lockfiles], ['invalid', { checked: false, reason: 'commit-not-in-history' }, null])
  assert.ok(asked.includes(`api.github.com/repos/org/repo/compare/${commit}...main?per_page=1`), 'held to main\'s history')
})
