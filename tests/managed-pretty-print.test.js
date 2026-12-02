import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer, request } from 'node:http'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { brotliCompressSync, brotliDecompressSync } from 'node:zlib'
import { Bundle } from '@exodus/stasis-core/bundle'
import { format, layoutBlankLines } from '@preventive/compare/pretty.js'
import { bundleIntegrity } from '../server-managed/bundle.ts'
import { createBundleCache } from '../server-managed/bundle-cache.ts'
import { validateCacheKey } from '../server-managed/cache-storage.ts'
import { openSqliteManagedDb } from '../server-managed/db.ts'
import { createManagedRequestHandler } from '../server-managed/http.ts'
import { createDiskObjectStorage } from '../server-managed/object-storage-disk.ts'
import { PRETTY_VERSION } from '../server-managed/pretty-format.js'
import { compared, createPrettyCache, opened as openedBody, prettyBody, prettyCopy, prettyFile, stalePrettyRemover } from '../server-managed/pretty-print.ts'
import { renameDiffOf } from '../server-managed/rename-diff.ts'
import { createSession } from '../server-managed/session.ts'
import { MAX_PRETTY_BYTES, prettyExtension } from '../common/pretty-print.js'
import { changeBlocks } from '../common/line-diff.js'
import { parseBundleContents } from '../common/bundle-metadata.js'
import { prepareComparison } from '../common/bundle-comparison.js'
import { bundleCompareScopes } from '../common/bundle-compare-inputs.js'
import { storageTestKey as key } from './_managed-storage-db.js'
import { managedStores } from './_managed-storage.js'
import { packageOf, registry, withToken } from './_managed-npm.js'

// Where copies are kept, as the formatter now writes them.
const PRETTY = `pretty-v${PRETTY_VERSION}`

const config = {
  port: 0, host: '127.0.0.1', dbPath: ':memory:', debug: false,
  githubClientId: 'cid', githubClientSecret: 'secret', oauthCallbackUrl: 'http://localhost/api/oauth/github/callback',
  cookieSecure: false, sessionCookieName: 'sid', sessionTtlMs: 3_600_000,
  maxReportBytes: 10_485_760, maxBundleBytes: 104_857_600, allowShare: true,
}
const minified = 'function add(a,b){return a+b}const s=css`a{color:red}`;export const x=add(1,2),y=[1,2,3].map(n=>n*2);\n'
const fileHash = text => `sha512-${createHash('sha512').update(text).digest('base64')}`
const formatted = async text => (await format(text, 'js')).code
// A copy's text and layout blank lines, as a line and a copy alone have them; and a copy's, from its body.
const copied = async text => {
  const code = await formatted(text)
  return { text: code, blank: await layoutBlankLines(code, 'js') }
}
const bodyOf = body => JSON.parse(brotliDecompressSync(body).toString())

// A package's tarball downloads among the registry's calls.
const downloads = (calls, { doc }) => calls.filter(call => call.url === doc.dist.tarball).length

// A managed server on disk storage, encrypted as a deployment with a key is.
async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'triage-pretty-'))
  const db = openSqliteManagedDb(':memory:', { storageEncryptionKey: key })
  await db.enableStorageEncryption()
  const stores = await managedStores(t, createDiskObjectStorage(dir), { db, key, disk: true })
  const bundleCache = createBundleCache(stores.cacheStorage, db, stores.bundleStore)
  const prettyCache = createPrettyCache(stores.cacheStorage, stores.npmCacheStorage, db, stores.bundleStore)
  const server = createServer(createManagedRequestHandler({
    config, db, bundleStore: stores.bundleStore, reportStore: stores.reportStore, bundleCache, prettyCache, npmCacheStorage: stores.npmCacheStorage,
    avatarStore: { get: () => Promise.resolve(null) }, originGate: { isOriginAllowed: () => true },
    isShuttingDown: () => false, track: () => {},
  }))
  await new Promise(resolve => { server.listen(0, '127.0.0.1', resolve) })
  t.after(async () => {
    const stopping = new Promise(resolve => { server.close(resolve) })
    server.closeAllConnections()
    await stopping
    await db.close()
    await rm(dir, { recursive: true, force: true })
  })
  const users = {}
  for (const [i, role] of ['admin', 'view', 'view'].entries()) {
    const session = await createSession(config, db, { githubUserId: i + 1, login: `user${i}`, name: null, avatarUrl: null }, Date.now())
    await db.setUserRole(session.userId, role)
    users[['admin', 'viewer', 'outsider'][i]] = { ...session, cookie: session.setCookie.split(';')[0] }
  }
  await db.selectRepo({ repoId: 1, fullName: 'org/repo', private: true, installationId: null, defaultBranch: 'main', htmlUrl: 'h', addedBy: users.admin.userId }, Date.now())
  const team = randomUUID()
  await db.createTeam(team, 'Team', Date.now())
  await db.setTeamRepo(team, 1, null)
  await db.setTeamMember(team, users.viewer.userId, { dependencies: true, security: true })
  function send(path, who = 'viewer', { method = 'GET', headers = {}, body } = {}) {
    const user = users[who]
    return new Promise((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port: server.address().port, path, method, headers: {
        ...(user ? { cookie: user.cookie, 'x-csrf-token': user.csrfToken } : {}), ...headers,
      } }, res => {
        const chunks = []
        res.on('data', chunk => chunks.push(chunk))
        res.on('end', () => {
          const bytes = Buffer.concat(chunks)
          const decoded = () => (res.headers['content-encoding'] === 'br' ? brotliDecompressSync(bytes) : bytes).toString()
          resolve({ status: res.statusCode, headers: res.headers, bytes, text: decoded, json: () => JSON.parse(decoded()) })
        })
      })
      req.on('error', reject)
      req.end(body)
    })
  }
  async function seed(sources) {
    const bytes = Buffer.from(JSON.stringify({ version: 3, sources: Object.keys(sources), sourcesContent: Object.values(sources), names: [], mappings: 'AAAA' }))
    const id = randomUUID()
    const dataKey = await stores.bundleStore.put(id, bytes, 'sourcemap')
    await db.insertBundle({ id, integrity: bundleIntegrity(bytes), filename: 'app.map', kind: 'sourcemap', byteSize: bytes.length, dataKey,
      uploadedBy: users.admin.userId, uploadedByLogin: 'admin', repoId: 1, repoDirectory: '' }, Date.now())
    return id
  }
  // A Stasis bundle of `files`, each tree of it (`reason`) naming its paths.
  async function seedStasis(files, reason) {
    const bytes = brotliCompressSync(Buffer.from(new Bundle({ modules: new Map([['.', { name: 'app', version: '1', files }]]), reason }).serialize()))
    const id = randomUUID()
    const dataKey = await stores.bundleStore.put(id, bytes, 'stasis')
    await db.insertBundle({ id, integrity: bundleIntegrity(bytes), filename: 'app.stasis.code.br', kind: 'stasis', byteSize: bytes.length, dataKey,
      uploadedBy: users.admin.userId, uploadedByLogin: 'admin', repoId: 1, repoDirectory: '' }, Date.now())
    return id
  }
  return { dir, db, raw: stores.raw, stores, users, send, seed, seedStasis, team }
}

const npmPretty = (name, version) => `/api/npm/pretty?${new URLSearchParams({ name, version })}`
// A response's lines, each a file's.
const linesOf = res => res.text().split('\n').filter(Boolean).map(line => JSON.parse(line))
// Minified enough to be pretty-printed (needsPrettyPrint), as `minified` alone
// is not; and as long, but not code.
const long = `var a=[${Array.from({ length: 400 }, (_, i) => i).join(',')}];function f(b){return a.map(c=>c*b)}export{f};\n`
const broken = long.replace('function f(b)', 'function (')
const bundlePretty = (id, path, hash) => `/api/bundles/${id}/pretty?${new URLSearchParams({ path, hash })}`
const bundleRenameDiff = (id, other, params) => `/api/bundles/${id}/rename-diff?${new URLSearchParams({ other, ...params })}`
const npmRenameDiff = (name, version, otherVersion, params) => `/api/npm/rename-diff?${new URLSearchParams({ name, version, otherVersion, ...params })}`

// What a rename diff of the two builds below answers: the old one with the
// new one's names, formatted, diffed with the new one, whitespace changes
// shown and hidden, the two files' hashes and those of the two copies diffed.
async function renamedBuilds() {
  const before = (await formatted(built)).replace('add(a, b)', 'add(c, d)').replace('a + b', 'c + d')
  const after = await formatted(rebuilt)
  // No name read, none taken for a script's own (a module's names are); the function's first two lines
  // differ in its renamed names alone.
  const marks = [{ a0: 0, a1: 2, b0: 0, b1: 2 }]
  return { before, blocks: changeBlocks(before, after), reason: null, reads: [], assumed: [], marks, ignoringWhitespace: { blocks: changeBlocks(before, after, true), marks },
    hash: fileHash(built), otherHash: fileHash(rebuilt), prettyHash: fileHash(await formatted(built)), otherPrettyHash: fileHash(after) }
}
// A minifier's two builds of a module: a function's names renamed, a number changed.
const built = 'function add(a,b){return a+b}export const x=add(1,2),y=[1,2,3].map(n=>n*2);\n'
const rebuilt = 'function add(c,d){return c+d}export const x=add(1,2),y=[1,2,3].map(n=>n*3);\n'
const builds = (path = 'dist/app.min.js', otherPath = path) => ({ path, hash: fileHash(built), otherPath, otherHash: fileHash(rebuilt) })

test('pretty-printing takes code by extension, up to a size, and leaves template literals as they are', async () => {
  assert.deepEqual(['a.min.js', 'b.MJS', 'c.d.ts', 'd.tsx', 'e.css', 'f.json', 'g.md', 'h', 'i.js.map'].map(prettyExtension),
    ['js', 'mjs', 'ts', 'tsx', 'css', null, null, null, null], 'JSON is the viewer\'s')
  const { text, blank } = bodyOf(await prettyBody(minified, 'js'))
  assert.equal(text, await formatted(minified))
  assert.deepEqual(blank, [])
  assert.deepEqual(bodyOf(await prettyBody('a()\n\nconst s = `x\n\ny`\n\nb()\n', 'js')),
    { text: 'a();\n\nconst s = `x\n\ny`;\n\nb();\n', blank: [1, 5] }, 'its blank lines that are its layout alone kept with it, not a template\'s')
  assert.ok(text.split('\n').length > 5)
  assert.match(text, /css`a\{color:red\}`/u, 'an embedded stylesheet is not reformatted')
  await assert.rejects(prettyBody('function (', 'js'), { status: 422, message: 'unformattable' })
  await assert.rejects(prettyBody('x'.repeat(MAX_PRETTY_BYTES + 1), 'js'), { status: 413, message: 'file-too-large' })
})

test('a declaration file\'s copy keeps its lines that run, as the type-only proof finds them, for Compare to fold it by', async () => {
  const text = "import { a } from 'a'\ndeclare const x: A\nexport default x\n"
  const body = await prettyBody(text, 'ts', 'types/x.d.ts')
  assert.deepEqual(bodyOf(body), { text: "import { a } from 'a';\ndeclare const x: A;\nexport default x;\n", blank: [], runs: [[0, 1], [2, 3]] })
  assert.deepEqual(await prettyCopy(openedBody(body)), bodyOf(body), 'read back as kept')
  assert.equal(bodyOf(await prettyBody(text, 'ts', 'src/x.ts')).runs, undefined, 'none kept for other code')
  const mapped = `${text}//# sourceMappingURL=x.d.ts.map\n`
  assert.deepEqual(bodyOf(await prettyBody(mapped, 'ts', 'types/x.d.ts')).runs, [[0, 1], [2, 3]], 'its own map comment among its types')
  assert.deepEqual(bodyOf(await prettyBody(mapped, 'ts', 'types/y.d.ts')).runs, [[0, 1], [2, 4]], 'another file\'s not')
  const copy = path => prettyFile({ path, hash: fileHash(text), extension: 'ts' })
  assert.notEqual(copy('src/x.ts'), copy('types/x.d.ts'), 'kept apart from the same text that is no declaration')
  assert.notEqual(copy('types/x.d.ts'), copy('types/y.d.ts'), 'and by its name, which its own map comment names')
  assert.equal(copy('esm/x.d.ts'), copy('cjs/x.d.ts'), 'shared where named alike')
  assert.equal(validateCacheKey(copy('types/x_y.d.ts')), copy('types/x_y.d.ts'), 'a key, its name holding what keys take not')
  assert.notEqual(copy('types/x_y.d.ts'), copy('types/x-y.d.ts'))
  assert.equal(copy(`types/${'x'.repeat(200)}.d.ts`).length, copy('types/x.d.ts').length, 'as long, however long its name')
})

test('an object pretty-prints by its width alone, not kept over lines where the file breaks one after its `{`', async () => {
  const printed = async (text, extension = 'js') => (await format(text, extension)).code
  assert.equal(await printed('f.y("/a/b", {\n  a: true,\n  b: g(parameters)\n})\n'), 'f.y(\'/a/b\', { a: true, b: g(parameters) });\n')
  assert.equal(await printed('const o = { a: {\n  b: 1 } }\n'), 'const o = { a: { b: 1 } };\n', 'nested')
  assert.equal(await printed('type T = {\n  a: string; b: number }\n', 'ts'), 'type T = { a: string; b: number };\n', 'an object type')
  const wide = 'x({ alpha: alphaAlphaAlphaAlpha, beta: betaBetaBetaBeta, gamma: gammaGammaGammaGamma, delta: deltaDeltaDelta })\n'
  assert.equal(await printed(wide.replace('{ ', '{\n')), await printed(wide), 'one too wide for a line wraps alike')
  assert.ok((await printed(wide)).split('\n').length > 3)
})

test('an import\'s empty braces after its default, as TypeScript leaves `{ type B }`, pretty-print dropped, only where the copy has the import without them', async () => {
  for (const [extension, text, copy] of [
    ['js', 'import x from "@a/b"\nimport createF, {} from "@a/c/d"\nexport default createF(x)\n', 'import x from \'@a/b\';\nimport createF from \'@a/c/d\';\nexport default createF(x);\n'],
    ['js', 'import a, { } from "x"\n', 'import a from \'x\';\n'],
    ['js', 'import a, {\n} from "x"\n', 'import a from \'x\';\n'],
    ['js', 'import a, {} from "x" with { type: "json" }\n', 'import a from \'x\' with { type: \'json\' };\n'],
    ['ts', 'import a, {} from "x"\nexport const b: number = a\n', 'import a from \'x\';\nexport const b: number = a;\n'],
  ]) assert.deepEqual(await format(text, extension), { code: copy }, text)
  assert.deepEqual(await format('import a, { /* c */ } from "x"\n', 'js'), { error: 'pretty-mismatch' }, 'a comment between them is the file\'s')
  assert.deepEqual(await format('import {} from "x"\n', 'js'), { code: 'import {} from \'x\';\n' }, 'braces alone, kept as written')
  // The check, held to copies oxfmt doesn't write: exported by @preventive/compare's module for tests alone.
  const { sameCode } = await import(new URL('./src/pretty.js', import.meta.resolve('@preventive/compare/pretty.js')).href)
  const text = 'import a, {} from "x"\nimport b, {} from "y"\na(b)\n'
  assert.ok(sameCode(text, 'import a from "x";\nimport b from "y";\na(b);\n'), 'both dropped')
  assert.ok(sameCode(text, 'import a, {} from "x";\nimport b from "y";\na(b);\n'), 'one kept, one dropped')
  assert.ok(sameCode(text, `${text.replaceAll('\n', ';\n')}`), 'both kept')
  assert.ok(!sameCode('import a from "x"\na()\n', 'import a, {} from "x";\na();\n'), 'braces the file hasn\'t, added')
  assert.ok(!sameCode(text, 'import b from "y";\na(b);\n'), 'an import missed')
  assert.ok(!sameCode(text, 'import a from "x";\nimport b from "z";\na(b);\n'), 'another module')
  assert.ok(!sameCode(text, 'import c from "x";\nimport b from "y";\na(b);\n'), 'another default')
  assert.ok(!sameCode('import {} from "x"\n', 'import "x";\n'), 'braces alone are kept: TypeScript drops `import {} from` and keeps `import "x"`')
})

test('published minified code and styles pretty-print, checked by @preventive/compare to change their layout alone', async () => {
  const require = createRequire(import.meta.url)
  for (const file of ['prismjs/components/prism-core.min.js', 'prismjs/components/prism-javascript.min.js', 'prismjs/themes/prism.min.css']) {
    const text = await readFile(require.resolve(file), 'utf8')
    const pretty = bodyOf(await prettyBody(text, prettyExtension(file))).text
    assert.ok(pretty.split('\n').length > text.split('\n').length, file)
  }
})

test('formats past those running wait their turn, and past those waiting are refused', async () => {
  const results = await Promise.allSettled(Array.from({ length: 19 }, () => prettyBody(minified, 'js')))
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 18)
  assert.deepEqual(results.filter(result => result.status === 'rejected').map(({ reason }) => [reason.status, reason.message]), [[429, 'pretty-busy']])
})

test('a public npm version\'s files that need it are pretty-printed in one request, each kept unencrypted by its hash', async t => {
  const h = await setup(t)
  const pkg = packageOf('lib', '1.0.0', { 'dist/lib.min.js': long, 'README.md': '# lib\n', 'dist/other.min.js': long, 'src/index.js': 'export const a = 1\n', 'dist/bad.min.js': broken })
  registry(t, [pkg])
  const hash = fileHash(long), pretty = await copied(long)
  const first = await h.send(npmPretty('lib', '1.0.0'))
  assert.equal(first.status, 200)
  assert.equal(first.headers['content-encoding'], 'br')
  assert.equal(first.headers['content-type'], 'application/x-ndjson')
  assert.equal(first.headers['cache-control'], 'private, no-store')
  assert.deepEqual(linesOf(first), [
    { path: 'dist/bad.min.js', source: fileHash(broken), error: 'unformattable', status: 422 },
    { path: 'dist/lib.min.js', source: hash, ...pretty },
    { path: 'dist/other.min.js', source: hash, ...pretty },
  ], 'its minified files alone, in path order, each naming the file it was formatted from')
  // Kept in the public namespace, the same text once.
  assert.deepEqual(await readdir(join(h.dir, 'cache', 'npm', PRETTY)), [`${Buffer.from(hash.slice(7), 'base64').toString('hex')}.js.br`])
  assert.deepEqual(linesOf(await h.send(npmPretty('lib', '1.0.0'))), linesOf(first), 'and read from there')
})

test('a public npm version\'s files are pretty-printed without reading the reader\'s team scopes a line, nor at all for an unscoped package', async t => {
  const h = await setup(t)
  registry(t, ['lib', '@acme/lib'].map(name => packageOf(name, '1.0.0', { 'a.min.js': long, 'b.min.js': long })))
  const listScopes = h.db.listUserNpmScopes.bind(h.db)
  let reads = 0
  t.mock.method(h.db, 'listUserNpmScopes', user => { reads++; return listScopes(user) })
  assert.equal(linesOf(await h.send(npmPretty('lib', '1.0.0'))).length, 2)
  assert.equal(reads, 0, 'an unscoped one')
  assert.equal(linesOf(await h.send(npmPretty('@acme/lib', '1.0.0'))).length, 2)
  assert.equal(reads, 1, 'a scoped one: as it is asked of npm alone')
})

test('maintenance removes the public npm copies of earlier versions, once a process, the current ones kept', async t => {
  const h = await setup(t)
  registry(t, [packageOf('lib', '1.0.0', { 'lib.min.js': long })])
  assert.equal((await h.send(npmPretty('lib', '1.0.0'))).status, 200)
  const current = await readdir(join(h.dir, 'cache', 'npm', PRETTY))
  for (let version = 1; version < PRETTY_VERSION; version++) await h.raw.put(`cache/npm/pretty-v${version}/${'ab'.repeat(64)}.js.br`, Buffer.from('old'))
  const removeStale = stalePrettyRemover(h.stores.npmCacheStorage)
  await removeStale()
  assert.deepEqual(await readdir(join(h.dir, 'cache', 'npm')), [PRETTY], 'earlier versions\' copies gone')
  assert.deepEqual(await readdir(join(h.dir, 'cache', 'npm', PRETTY)), current, 'the current version\'s kept')
  await h.raw.put(`cache/npm/pretty-v1/${'cd'.repeat(64)}.js.br`, Buffer.from('old'))
  await removeStale()
  assert.deepEqual((await readdir(join(h.dir, 'cache', 'npm'))).toSorted(), ['pretty-v1', PRETTY], 'and not asked again in the same process')
})

test('npm pretty-print refuses what it cannot answer', async t => {
  const h = await setup(t)
  registry(t, [packageOf('lib', '1.0.0', { 'lib.min.js': long }), packageOf('plain', '1.0.0', { 'index.js': 'export const a = 1\n' })])
  const missing = await h.send(npmPretty('lib', '2.0.0'))
  assert.equal(missing.status, 404)
  assert.equal(missing.json().error, 'package-not-found')
  assert.equal((await h.send(npmPretty('lib', '1.0.0'), null)).status, 401)
  assert.equal((await h.send(npmPretty('lib', '1.0.0'), 'viewer', { method: 'POST' })).status, 405)
  const plain = await h.send(npmPretty('plain', '1.0.0'))
  assert.equal(plain.status, 200)
  assert.deepEqual(linesOf(plain), [], 'a version with nothing minified has no lines')
  await assert.rejects(readdir(join(h.dir, 'cache', 'npm')), { code: 'ENOENT' }, 'refusals keep nothing')
})

test('a private npm version is formatted for each reader who may read it and never kept', async t => {
  const h = await setup(t)
  withToken(t)
  const pkg = { ...packageOf('@corp/lib', '1.0.0', { 'lib.min.js': long }), private: true }
  const calls = registry(t, [pkg])
  assert.equal((await h.send(npmPretty('@corp/lib', '1.0.0'))).status, 404, 'a reader without private access gets nothing')
  for (let i = 0; i < 2; i++) {
    const res = await h.send(npmPretty('@corp/lib', '1.0.0'), 'admin')
    assert.equal(res.status, 200)
    assert.deepEqual(linesOf(res), [{ path: 'lib.min.js', source: fileHash(long), ...await copied(long) }])
  }
  assert.equal(downloads(calls, pkg), 2)
  await assert.rejects(readdir(join(h.dir, 'cache', 'npm')), { code: 'ENOENT' })
})

test('a bundle file is formatted once, kept encrypted in its cache, and removed with the bundle', async t => {
  const h = await setup(t)
  const id = await h.seed({ 'dist/app.min.js': minified, 'src/b.js': 'export const b = 1\n' })
  const hash = fileHash(minified)
  const reads = t.mock.method(h.stores.bundleStore, 'get')
  // Readers asking at once share one copy.
  const [first, twin] = await Promise.all([h.send(bundlePretty(id, 'dist/app.min.js', hash)), h.send(bundlePretty(id, 'dist/app.min.js', hash), 'admin')])
  assert.equal(first.status, 200)
  assert.deepEqual(twin.bytes, first.bytes)
  assert.equal(first.headers['content-encoding'], 'br')
  assert.equal(first.headers['content-type'], 'application/json', '{ text, blank }')
  assert.equal(first.headers['x-source-hash'], hash, 'naming the file it was formatted from')
  assert.deepEqual(first.json(), await copied(minified))
  const copy = `${Buffer.from(hash.slice(7), 'base64').toString('hex')}.js.br`
  const kept = await readdir(join(h.dir, 'cache-encrypted-v1', 'bundles', id, PRETTY))
  assert.deepEqual(kept, [copy])
  const stored = await h.raw.open(`cache-encrypted-v1/bundles/${id}/${PRETTY}/${copy}`)
  const chunks = []
  for await (const chunk of stored.stream) chunks.push(chunk)
  assert.equal(Buffer.concat(chunks).subarray(0, 16).toString(), 'DeepView.storage')
  const again = await h.send(bundlePretty(id, 'dist/app.min.js', hash))
  assert.deepEqual(again.bytes, first.bytes)
  assert.equal(again.headers['x-source-hash'], hash, 'from the kept copy too')
  const head = await h.send(bundlePretty(id, 'dist/app.min.js', hash), 'viewer', { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.headers['content-length'], String(first.bytes.length))
  assert.equal(head.bytes.length, 0)
  assert.equal(reads.mock.callCount(), 1, 'the bundle is decoded only for the first')
  assert.equal((await h.send(`/api/admin/bundles/${id}`, 'admin', { method: 'DELETE' })).status, 200)
  await assert.rejects(readdir(join(h.dir, 'cache-encrypted-v1', 'bundles', id)), { code: 'ENOENT' })
})

test('bundle pretty-print checks access and refuses what it cannot answer', async t => {
  const h = await setup(t)
  const id = await h.seed({ 'dist/app.min.js': minified, 'bad.js': 'function (' })
  const hash = fileHash(minified)
  assert.equal((await h.send(bundlePretty(id, 'dist/app.min.js', hash), 'outsider')).status, 404, 'no team grants the outsider the repository')
  const cases = [
    [bundlePretty(id, 'dist/app.min.js', 'sha512-nope'), 400, 'bad-file'],
    [bundlePretty(id, 'dist/missing.js', hash), 404, 'no-file'],
    [bundlePretty(id, 'dist/app.min.js', fileHash('else')), 409, 'hash-mismatch'],
    [bundlePretty(id, 'bad.js', fileHash('function (')), 422, 'unformattable'],
    [bundlePretty(randomUUID(), 'dist/app.min.js', hash), 404, 'no-bundle'],
  ]
  for (const [path, status, error] of cases) {
    const res = await h.send(path)
    assert.equal(res.status, status, path)
    assert.equal(res.json().error, error, path)
  }
  assert.equal((await h.send(bundlePretty(id, 'dist/app.min.js', hash), 'viewer', { method: 'POST' })).status, 405)
})

test('a public link reads its bundles\' files pretty-printed', async t => {
  const h = await setup(t)
  const id = await h.seed({ 'dist/app.min.js': minified })
  const share = (await h.send(`/api/teams/${h.team}/share`, 'admin', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })).json()
  const headers = { 'x-deepview-share': share.path.split('.').at(-1) }
  const res = await h.send(bundlePretty(id, 'dist/app.min.js', fileHash(minified)), null, { headers })
  assert.equal(res.status, 200)
  assert.deepEqual(res.json(), await copied(minified))
  const refused = await h.send(bundlePretty(id, 'dist/app.min.js', 'sha512-nope'), null, { headers })
  assert.equal(refused.status, 400)
})

const bundleChanges = (id, other) => `/api/bundles/${id}/pretty?${new URLSearchParams({ other })}`
const npmChanges = (name, version, otherVersion) => `/api/npm/pretty?${new URLSearchParams({ name, version, otherVersion })}`
// Two builds' files: one minified and changed, its old text kept again at a
// new path; one plain and changed; one changed into what can't be formatted;
// and, left out, one the same, one renamed unchanged, one changed but not
// formattable.
const longer = long.replace('c*b', 'c*b*2')
const comparedBuilds = [
  { 'dist/app.min.js': long, 'bad.js': 'export const c = 1\n', 'src/edit.js': 'export const b = 1\n', 'src/same.js': 'export const s = 1\n', 'src/old.js': 'export const o = 1\n', 'README.md': '# a\n' },
  { 'dist/app.min.js': longer, 'dist/backup.min.js': long, 'bad.js': 'function (', 'src/edit.js': 'export const b = 2\n', 'src/same.js': 'export const s = 1\n', 'src/new.js': 'export const o = 1\n', 'README.md': '# b\n' },
]
// The lines for those files, by side and path, as the first request has them:
// the minified first, then the rest in path order, the base's before the other's.
async function comparedLines() {
  const line = async (side, path, text) => ({ side, path, source: fileHash(text), ...await copied(text) })
  return [await line('base', 'dist/app.min.js', long), await line('other', 'dist/app.min.js', longer), await line('other', 'dist/backup.min.js', long),
    await line('base', 'bad.js', 'export const c = 1\n'), { side: 'other', path: 'bad.js', source: fileHash('function ('), error: 'unformattable', status: 422 },
    await line('base', 'src/edit.js', 'export const b = 1\n'), await line('other', 'src/edit.js', 'export const b = 2\n')]
}
// Those lines as kept copies are read: in path order, the base's first where
// both have one, then any formatted again, as one that failed is.
const keptOrder = lines => [...lines.filter(line => !line.error).toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)), ...lines.filter(line => line.error)]

test('the files that changed between two bundles are pretty-printed in one request, kept ones first, the minified before the rest', async t => {
  const h = await setup(t)
  const [base, other] = [await h.seed(comparedBuilds[0]), await h.seed(comparedBuilds[1])]
  const first = await h.send(bundleChanges(base, other))
  assert.equal(first.status, 200)
  assert.equal(first.headers['content-type'], 'application/x-ndjson')
  assert.equal(first.headers['content-encoding'], 'br')
  assert.equal(first.headers['cache-control'], 'private, no-store')
  const lines = await comparedLines()
  assert.deepEqual(linesOf(first), lines, 'each side\'s changed files that can be formatted, each naming the file it was formatted from: one whose old text the other keeps elsewhere too among them')
  // Kept in each bundle's cache, as one file's are, and read from there.
  assert.equal((await readdir(join(h.dir, 'cache-encrypted-v1', 'bundles', base, PRETTY))).length, 3)
  assert.equal((await readdir(join(h.dir, 'cache-encrypted-v1', 'bundles', other, PRETTY))).length, 3)
  const reads = t.mock.method(h.stores.bundleStore, 'get')
  const one = await h.send(bundlePretty(other, 'src/edit.js', fileHash('export const b = 2\n')))
  assert.deepEqual(one.json(), await copied('export const b = 2\n'))
  assert.equal(reads.mock.callCount(), 0, 'a copy the comparison made, read alone without decoding the bundle')
  assert.deepEqual(linesOf(await h.send(bundleChanges(base, other))), keptOrder(lines), 'the kept first, the one that failed formatted again after')
})

// A side of `paths` each changed and each kept, a storage round trip opening
// each copy, `opened` naming those opened and `open` counting those opening.
function keptSide(name, paths, opened, open) {
  const textOf = path => `export const ${name} = '${path}'\n`
  return {
    side: name, packageDirs: null,
    files: paths.map(path => ({ path, hash: fileHash(textOf(path)), extension: 'js', text: textOf(path) })),
    hashes: new Map(paths.map(path => [path, fileHash(textOf(path))])),
    async kept({ path }) {
      opened.push(`${name} ${path}`)
      open.now++
      open.most = Math.max(open.most, open.now)
      await new Promise(resolve => { setImmediate(resolve) })
      open.now--
      const body = brotliCompressSync(JSON.stringify({ text: `${name} ${path}`, blank: [] }))
      return { size: body.byteLength, stream: Readable.from([body]) }
    },
    made() { throw new Error('every copy is kept') },
  }
}

test('a comparison reads its kept copies a few ahead of the line it sends, sends them in their order, and reads no further once left', async () => {
  const paths = Array.from({ length: 20 }, (_, i) => `f${String(i).padStart(2, '0')}.js`)
  const open = { most: 0, now: 0 }, opened = []
  const sides = () => [keptSide('base', paths, opened, open), keptSide('other', paths, opened, open)]
  const sent = []
  for await (const line of compared(sides())) sent.push(`${line.side} ${line.path} ${line.text}`)
  assert.deepEqual(sent, paths.flatMap(path => [`base ${path} base ${path}`, `other ${path} other ${path}`]), 'in path order, the base\'s first, each its own copy')
  assert.equal(open.most, 8, 'eight opened at once, not one after another')

  opened.length = 0
  const left = compared(sides())
  await left.next()
  await left.next()
  await left.return()
  const asked = opened.length
  await new Promise(resolve => { setTimeout(resolve, 20) })
  assert.equal(opened.length, asked, 'none opened once the stream is left')
  assert.ok(asked <= 2 + 8, `the two sent and those read ahead of them alone: ${asked}`)

  const [failing, other] = sides()
  const keptOne = failing.kept
  failing.kept = wanted => (wanted.path === 'f05.js' ? Promise.reject(new Error('storage unreachable')) : keptOne(wanted))
  const before = []
  await assert.rejects(async () => { for await (const line of compared([failing, other])) before.push(line.path) }, /storage unreachable/u)
  assert.equal(before.length, 10, 'a copy that fails to open fails the stream in its turn, those before it sent')
})

test('a comparison leaves out what moved unchanged, its text at a path its side alone has, however many copies share it', async t => {
  const h = await setup(t)
  // Two copies of one file, one of them moved: which pairs with which, if
  // any, is the viewer's to say, which asks for one it pairs otherwise alone.
  const [base, other] = [await h.seed({ 'a.min.js': long, 'b.min.js': long, 'c.js': 'export const c = 1\n' }), await h.seed({ 'd.min.js': long, 'c.js': 'export const c = 1\n' })]
  assert.deepEqual(linesOf(await h.send(bundleChanges(base, other))), [])
})

test('an npm version\'s file is pretty-printed alone, as a bundle\'s is', async t => {
  const h = await setup(t)
  registry(t, [packageOf('lib', '1.0.0', { 'src/edit.js': 'export const b = 1\n' })])
  const npmFile = (path, hash) => `/api/npm/pretty?${new URLSearchParams({ name: 'lib', version: '1.0.0', path, hash })}`
  const res = await h.send(npmFile('src/edit.js', fileHash('export const b = 1\n')))
  assert.equal(res.status, 200)
  assert.equal(res.headers['x-source-hash'], fileHash('export const b = 1\n'))
  assert.deepEqual(res.json(), await copied('export const b = 1\n'))
  const cases = [
    [npmFile('src/edit.js', 'sha512-nope'), 400, 'bad-file'],
    [npmFile('src/missing.js', fileHash('x')), 404, 'no-file'],
    [npmFile('src/edit.js', fileHash('else')), 409, 'hash-mismatch'],
  ]
  for (const [path, status, error] of cases) {
    const reply = await h.send(path)
    assert.equal(reply.status, status, path)
    assert.equal(reply.json().error, error, path)
  }
})

test('a comparison\'s pretty-printed files check access to both bundles and refuse what they cannot answer', async t => {
  const h = await setup(t)
  const [base, other] = [await h.seed(comparedBuilds[0]), await h.seed(comparedBuilds[1])]
  const cases = [
    [bundleChanges(base, 'nope'), 'viewer', 400, 'bad-bundle'],
    [bundleChanges(base, randomUUID()), 'viewer', 404, 'no-bundle'],
    [bundleChanges(randomUUID(), other), 'viewer', 404, 'no-bundle'],
    [bundleChanges(base, other), 'outsider', 404, 'no-bundle'],
  ]
  for (const [path, who, status, error] of cases) {
    const res = await h.send(path, who)
    assert.equal(res.status, status, `${who} ${path}`)
    assert.equal(res.json().error, error, `${who} ${path}`)
  }
  assert.equal((await h.send(bundleChanges(base, other), null)).status, 401)
  assert.equal((await h.send(bundleChanges(base, other), 'viewer', { method: 'HEAD' })).status, 405)
})

test('the files that changed between two npm versions are pretty-printed in one request, as two bundles\' are', async t => {
  const h = await setup(t)
  registry(t, [packageOf('lib', '1.0.0', comparedBuilds[0]), packageOf('lib', '1.1.0', comparedBuilds[1])])
  const first = await h.send(npmChanges('lib', '1.0.0', '1.1.0'))
  assert.equal(first.status, 200)
  assert.equal(first.headers['content-type'], 'application/x-ndjson')
  const lines = await comparedLines()
  assert.deepEqual(linesOf(first), lines)
  assert.equal((await readdir(join(h.dir, 'cache', 'npm', PRETTY))).length, 5, 'a public version\'s kept by their hashes')
  assert.deepEqual(linesOf(await h.send(npmChanges('lib', '1.0.0', '1.1.0'))), keptOrder(lines))
  const missing = await h.send(npmChanges('lib', '1.0.0', '2.0.0'))
  assert.equal(missing.status, 404)
  assert.equal(missing.json().error, 'package-not-found')
  assert.equal((await h.send(npmChanges('lib', '1.0.0', '>=<'))).status, 400)
  assert.equal((await h.send(npmChanges('lib', '1.0.0', '1.1.0'), null)).status, 401)
})

test('a version\'s line count keeps the copies it prints as Compare keeps them, which Compare then serves', async t => {
  const h = await setup(t)
  const after = 'call(\n  first,\n  second,\n  fourth\n)\nother()\n', before = 'call(first, second, third)\nother()\n'
  registry(t, [packageOf('lib', '1.0.0', { 'src/call.js': before }), packageOf('lib', '1.1.0', { 'src/call.js': after })])
  const counted = await h.send(`/api/npm/delta?${new URLSearchParams({ name: 'lib', version: '1.1.0', otherVersion: '1.0.0' })}`)
  assert.deepEqual(counted.json().best, { additions: 1, deletions: 1 })
  const name = text => `${Buffer.from(fileHash(text).slice(7), 'base64').toString('hex')}.js.br`
  assert.deepEqual((await readdir(join(h.dir, 'cache', 'npm', PRETTY))).toSorted(), [name(before), name(after)].toSorted(), 'both sides\' kept')
  assert.deepEqual(linesOf(await h.send(npmChanges('lib', '1.0.0', '1.1.0'))), [{ side: 'base', path: 'src/call.js', source: fileHash(before), ...await copied(before) },
    { side: 'other', path: 'src/call.js', source: fileHash(after), ...await copied(after) }], 'served as Compare makes them')
})

test('a public link pretty-prints the files that changed between its own bundles alone', async t => {
  const h = await setup(t)
  const [base, other] = [await h.seed(comparedBuilds[0]), await h.seed(comparedBuilds[1])]
  const share = (await h.send(`/api/teams/${h.team}/share`, 'admin', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })).json()
  const headers = { 'x-deepview-share': share.path.split('.').at(-1) }
  const res = await h.send(bundleChanges(base, other), null, { headers })
  assert.equal(res.status, 200)
  assert.deepEqual(linesOf(res), await comparedLines())
  assert.equal((await h.send(bundleChanges(base, randomUUID()), null, { headers })).status, 404)
})

test('a bundle file is diffed with another bundle\'s, both pretty-printed, renamed names hidden', async t => {
  const h = await setup(t)
  const [base, other] = [await h.seed({ 'dist/app.min.js': built }), await h.seed({ 'dist/app.min.js': rebuilt })]
  const res = await h.send(bundleRenameDiff(base, other, builds()))
  assert.equal(res.status, 200)
  assert.equal(res.headers['content-type'], 'application/json')
  assert.equal(res.headers['content-encoding'], 'br')
  const expected = await renamedBuilds()
  assert.deepEqual(res.json(), expected)
  assert.equal(expected.blocks.length, 1, 'the renamed lines alike, the changed one shown')
  // Both copies were kept, as the pretty-print toggle's are.
  for (const id of [base, other]) assert.equal((await readdir(join(h.dir, 'cache-encrypted-v1', 'bundles', id, PRETTY))).length, 1)
  assert.deepEqual((await h.send(bundleRenameDiff(base, other, builds()), 'admin')).json(), expected, 'kept, for any reader of both')
})

test('a rename diff is kept by both files\' types as well as their texts: a script\'s top level is not a module\'s', async t => {
  const h = await setup(t)
  const [before, after] = ['let a=1;f(a);\n', 'let b=1;f(b);\n']
  const [base, other] = [await h.seed({ 'a.js': before, 'a.mjs': before }), await h.seed({ 'a.js': after, 'a.mjs': after })]
  const params = path => ({ path, hash: fileHash(before), otherPath: path, otherHash: fileHash(after) })
  const script = (await h.send(bundleRenameDiff(base, other, params('a.js')))).json()
  assert.equal(script.blocks.length, 1, 'a script\'s top-level names are globals, kept')
  const module = (await h.send(bundleRenameDiff(base, other, params('a.mjs')))).json()
  assert.deepEqual(module.blocks, [], 'a module\'s are its own, renamed')
})

// A Diff view's four files, built (0) and rebuilt (1), and each one's diff's parameters.
const files = n => Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`dist/${i}.min.js`, n === 0 ? built.replace('n*2', `n*${i + 2}`) : rebuilt.replace('n*3', `n*${i + 9}`)]))
const fileDiffs = () => Object.keys(files(0)).map(path => ({ path, hash: fileHash(files(0)[path]), otherPath: path, otherHash: fileHash(files(1)[path]) }))

test('rename diffs asked for at once past the workers running wait their turn', async t => {
  const h = await setup(t)
  const [base, other] = [await h.seed(files(0)), await h.seed(files(1))]
  // Each copy pretty-printed first, as the view has them by then.
  for (const [id, texts] of [[base, files(0)], [other, files(1)]]) for (const [path, text] of Object.entries(texts)) assert.equal((await h.send(bundlePretty(id, path, fileHash(text)))).status, 200)
  const asked = await Promise.all(fileDiffs().map(params => h.send(bundleRenameDiff(base, other, params))))
  assert.deepEqual(asked.map(res => res.status), [200, 200, 200, 200], 'a Diff view\'s four files')
})

test('a private npm version\'s files diffed at once are formatted in their turns, none refused, and nothing kept', async t => {
  const h = await setup(t)
  withToken(t)
  registry(t, [{ ...packageOf('@corp/lib', '1.0.0', files(0)), private: true }, { ...packageOf('@corp/lib', '1.1.0', files(1)), private: true }])
  const diff = params => npmRenameDiff('@corp/lib', '1.0.0', '1.1.0', params)
  assert.equal((await h.send(diff(fileDiffs()[0]))).status, 404, 'a reader without private access gets nothing')
  // Each side is formatted again for its diff, two formats at most at once.
  const asked = await Promise.all(fileDiffs().map(params => h.send(diff(params), 'admin')))
  assert.deepEqual(asked.map(res => res.status), [200, 200, 200, 200], 'a Diff view\'s four files')
  await assert.rejects(readdir(join(h.dir, 'cache', 'npm')), { code: 'ENOENT' })
})

// A rename diff's answer, read.
async function renameDiffRead(job) {
  const chunks = []
  for await (const chunk of (await job).stream) chunks.push(chunk)
  return JSON.parse(brotliDecompressSync(Buffer.concat(chunks)).toString())
}
const diffSide = text => ({ path: 'a.js', hash: fileHash(text), extension: 'js' })
const diffed = { base: diffSide(built), other: diffSide(rebuilt) }
const readBuilds = () => Promise.resolve([built, rebuilt])

test('a rename diff with whitespace changes hidden hides how much whitespace a line has alone, as diff -b', async () => {
  // A blank put into a string, which diff -w would read as no change.
  const rerun = 'function f(b){return exec("rm -rf / tmp/x",b)}export{f};\n', run = 'function f(a){return exec("rm -rf /tmp/x",a)}export{f};\n'
  const asked = { base: diffSide(run), other: diffSide(rerun) }
  const copies = await Promise.all([run, rerun].map(text => formatted(text)))
  const answer = await renameDiffRead(renameDiffOf(asked, () => Promise.resolve(copies), false))
  assert.equal(answer.reason, null, 'its names given')
  for (const { blocks } of [answer, answer.ignoringWhitespace]) {
    assert.equal(blocks.length, 1, 'the string\'s change shown, whitespace changes shown or hidden')
    assert.match(answer.before.split('\n')[blocks[0].a0], /'rm -rf \/tmp\/x'/u)
  }
})

test('a rename diff waiting its turn has its minute run out there, and leaves the queue', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 30_000 })
  let release
  const held = new Promise(resolve => { release = resolve })
  // Both workers' turns taken by diffs whose sides (a private version's, so
  // read in their turn) are still being read, their minutes running past
  // those of the diffs then queued behind them: the clock set back once they
  // have their turns.
  const running = [0, 1].map(() => renameDiffOf(diffed, () => held, false))
  await new Promise(resolve => { setImmediate(resolve) })
  t.mock.timers.setTime(0)
  const queued = Array.from({ length: 16 }, () => renameDiffOf(diffed, readBuilds, false))
  await assert.rejects(renameDiffOf(diffed, readBuilds, false), { status: 429, message: 'diff-busy' })
  t.mock.timers.tick(60_000)
  for (const job of queued) await assert.rejects(job, { status: 504, message: 'diff-timeout' })
  // Gone from the queue: the next one waits its turn, and gets it.
  const next = renameDiffOf(diffed, readBuilds, false)
  release([built, rebuilt])
  const answers = await Promise.all([...running, next].map(renameDiffRead))
  for (const answer of answers) assert.deepEqual(answer, answers[0])
  assert.equal(answers[0].reason, null, 'each one diffed, its names given')
})

test('a private rename diff still reading its sides when its minute runs out answers 504 and gives up its turn', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  // Its version's files still downloading, say.
  const running = [0, 1].map(() => renameDiffOf(diffed, () => new Promise(() => {}), false))
  await new Promise(resolve => { setImmediate(resolve) })
  t.mock.timers.tick(60_000)
  for (const job of running) await assert.rejects(job, { status: 504, message: 'diff-timeout' })
  assert.equal((await renameDiffRead(renameDiffOf(diffed, readBuilds, false))).reason, null, 'the next one has a turn at once')
})

test('a bundle rename diff checks access to both bundles and refuses what it cannot answer', async t => {
  const h = await setup(t)
  const [base, other] = [await h.seed({ 'dist/app.min.js': built, 'app.css': 'a{b:c}' }), await h.seed({ 'dist/app.min.js': rebuilt })]
  // Diffed once, so that a refusal below is no kept diff's.
  assert.equal((await h.send(bundleRenameDiff(base, other, builds()))).status, 200)
  assert.equal((await h.send(bundleRenameDiff(base, other, builds()), 'outsider')).status, 404, 'no team grants the outsider the repository')
  assert.equal((await h.send(bundleRenameDiff(base, other, builds()), null)).status, 401)
  const cases = [
    [bundleRenameDiff(base, other, { ...builds(), hash: 'sha512-nope' }), 400, 'bad-file'],
    [bundleRenameDiff(base, other, { ...builds(), path: 'app.css', hash: fileHash('a{b:c}') }), 400, 'bad-file'],
    [bundleRenameDiff(base, 'nope', builds()), 400, 'bad-file'],
    [bundleRenameDiff(base, randomUUID(), builds()), 404, 'no-bundle'],
    // A copy is its text's, at any path (as above): a file no copy is kept of.
    [bundleRenameDiff(base, other, { ...builds('dist/missing.js', 'dist/app.min.js'), hash: fileHash('missing') }), 404, 'no-file'],
    [bundleRenameDiff(base, other, { ...builds(), otherHash: fileHash('else') }), 409, 'hash-mismatch'],
    // Each side is its own bundle's: the other's file named on this one is none of its.
    [bundleRenameDiff(other, base, builds()), 409, 'hash-mismatch'],
  ]
  for (const [path, status, error] of cases) {
    const res = await h.send(path)
    assert.equal(res.status, status, path)
    assert.equal(res.json().error, error, path)
  }
  assert.equal((await h.send(bundleRenameDiff(base, other, builds()), 'viewer', { method: 'HEAD' })).status, 405)
})

test('an npm file is diffed with another version\'s, both pretty-printed, renamed names hidden', async t => {
  const h = await setup(t)
  registry(t, [packageOf('lib', '1.0.0', { 'dist/lib.min.js': built }), packageOf('lib', '1.1.0', { 'dist/lib.min.js': rebuilt })])
  const res = await h.send(npmRenameDiff('lib', '1.0.0', '1.1.0', builds('dist/lib.min.js')))
  assert.equal(res.status, 200)
  assert.deepEqual(res.json(), await renamedBuilds())
  const cases = [
    [npmRenameDiff('lib', '1.0.0', '', builds('dist/lib.min.js')), 400, 'bad-package'],
    [npmRenameDiff('lib', '1.0.0', '1.1.0', { ...builds('dist/lib.min.js'), otherHash: 'sha512-nope' }), 400, 'bad-file'],
    [npmRenameDiff('lib', '1.0.0', '2.0.0', builds('dist/lib.min.js')), 404, 'package-not-found'],
    [npmRenameDiff('lib', '1.0.0', '1.1.0', { ...builds('dist/lib.min.js', 'dist/missing.js'), otherHash: fileHash('missing') }), 404, 'no-file'],
    [npmRenameDiff('lib', '1.0.0', '1.1.0', { ...builds('dist/lib.min.js'), otherHash: fileHash('else') }), 409, 'hash-mismatch'],
  ]
  for (const [path, status, error] of cases) {
    const reply = await h.send(path)
    assert.equal(reply.status, status, path)
    assert.equal(reply.json().error, error, path)
  }
  assert.equal((await h.send(npmRenameDiff('lib', '1.0.0', '1.1.0', builds('dist/lib.min.js')), null)).status, 401)
})

test('a public link diffs its bundles\' files with renamed names hidden, between its own bundles alone', async t => {
  const h = await setup(t)
  const [base, other] = [await h.seed({ 'dist/app.min.js': built }), await h.seed({ 'dist/app.min.js': rebuilt })]
  const share = (await h.send(`/api/teams/${h.team}/share`, 'admin', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })).json()
  const headers = { 'x-deepview-share': share.path.split('.').at(-1) }
  const res = await h.send(bundleRenameDiff(base, other, builds()), null, { headers })
  assert.equal(res.status, 200)
  assert.deepEqual(res.json(), await renamedBuilds())
  assert.equal((await h.send(bundleRenameDiff(base, randomUUID(), builds()), null, { headers })).status, 404)
  assert.equal((await h.send(bundleRenameDiff(base, other, { ...builds(), hash: 'nope' }), null, { headers })).status, 400)
})

const bundleRenameDiffs = (id, other) => `/api/bundles/${id}/rename-diff?${new URLSearchParams({ other })}`
const npmRenameDiffs = (name, version, otherVersion) => `/api/npm/rename-diff?${new URLSearchParams({ name, version, otherVersion })}`
// Two builds' minified files, as the viewer diffs them with renamed names
// hidden: one at a path both have, its names renamed and a number changed;
// one renamed with them, a chunk's hash in its name; and one changed into
// what can't be formatted. Left out: one the same, one plain, one minified
// on one side alone, and one not JavaScript.
const renamedLong = long.replace('var a=', 'var q=').replace('a.map(c=>c*b)', 'q.map(r=>r*b*2)')
const chunk = long.replace('function f', 'function g').replace('export{f}', 'export{g}')
const pairedBuilds = [
  { 'dist/app.min.js': long, 'dist/chunk-1a2b.js': chunk, 'dist/broken.js': long, 'dist/same.js': long, 'src/edit.js': 'export const b = 1\n',
    'dist/half.js': long, 'dist/app.min.css': 'a{b:c}' },
  { 'dist/app.min.js': renamedLong, 'dist/chunk-3c4d.js': chunk.replace('c*b', 'c*b+1'), 'dist/broken.js': broken, 'dist/same.js': long,
    'src/edit.js': 'export const b = 2\n', 'dist/half.js': 'export const h = 1\n', 'dist/app.min.css': 'a{b:d}' },
]
// Each pair's line: as its diff alone answers, naming its two files.
async function pairedLines(h, base, other) {
  const named = (path, otherPath) => ({ path, hash: fileHash(pairedBuilds[0][path]), otherPath, otherHash: fileHash(pairedBuilds[1][otherPath]) })
  const alone = async (path, otherPath) => ({ ...(await h.send(bundleRenameDiff(base, other, named(path, otherPath)))).json(), path, otherPath })
  return [await alone('dist/app.min.js', 'dist/app.min.js'), { ...named('dist/broken.js', 'dist/broken.js'), error: 'unformattable', status: 422 },
    await alone('dist/chunk-1a2b.js', 'dist/chunk-3c4d.js')]
}

test('the pairs of minified JavaScript files that changed between two bundles are diffed with renamed names hidden in one request, paired as the viewer pairs them', async t => {
  const h = await setup(t)
  const [base, other] = [await h.seed(pairedBuilds[0]), await h.seed(pairedBuilds[1])]
  const res = await h.send(bundleRenameDiffs(base, other))
  assert.equal(res.status, 200)
  assert.equal(res.headers['content-type'], 'application/x-ndjson')
  assert.equal(res.headers['content-encoding'], 'br')
  assert.equal(res.headers['cache-control'], 'private, no-store')
  const lines = linesOf(res)
  assert.deepEqual(lines, await pairedLines(h, base, other), 'in path order, the one that couldn\'t be formatted told')
  assert.equal(lines[0].reason, null)
  assert.equal(lines[0].blocks.length, 1, 'its renamed names hidden, its changed line shown')
  assert.ok(lines[0].ignoringWhitespace.blocks.length === 1 && lines[0].marks.length > 0, 'whitespace changes hidden too, and renamed lines marked')
  const opens = t.mock.method(h.stores.cacheStorage, 'open')
  assert.deepEqual(linesOf(await h.send(bundleRenameDiffs(base, other))), lines)
  const copyOf = hash => `${PRETTY}/${Buffer.from(hash.slice(7), 'base64').toString('hex')}.js.br`
  const failed = new Set(lines.filter(line => line.error).flatMap(line => [line.hash, line.otherHash].map(copyOf)))
  const read = opens.mock.calls.map(call => call.arguments[1]).filter(file => file.startsWith('pretty-'))
  assert.ok(read.length > 0 && read.every(file => failed.has(file)), 'diffs kept answered without reading their copies, those of one that failed read again')
  assert.equal((await h.send(bundleRenameDiffs(base, other), 'outsider')).status, 404)
  assert.equal((await h.send(bundleRenameDiffs(base, other), null)).status, 401)
  assert.equal((await h.send(bundleRenameDiffs(base, 'nope'))).status, 400)
  assert.equal((await h.send(bundleRenameDiffs(base, randomUUID()))).status, 404)
})

test('an npm version\'s pairs are diffed against another\'s in one request, a private one\'s kept nowhere', async t => {
  const h = await setup(t)
  withToken(t)
  registry(t, [packageOf('lib', '1.0.0', pairedBuilds[0]), packageOf('lib', '1.1.0', pairedBuilds[1]),
    { ...packageOf('@corp/lib', '1.0.0', pairedBuilds[0]), private: true }, { ...packageOf('@corp/lib', '1.1.0', pairedBuilds[1]), private: true }])
  const [base, other] = [await h.seed(pairedBuilds[0]), await h.seed(pairedBuilds[1])]
  const expected = await pairedLines(h, base, other)
  const res = await h.send(npmRenameDiffs('lib', '1.0.0', '1.1.0'))
  assert.equal(res.status, 200)
  assert.deepEqual(linesOf(res), expected, 'as a bundle\'s')
  await rm(join(h.dir, 'cache', 'npm'), { recursive: true, force: true })
  assert.equal((await h.send(npmRenameDiffs('@corp/lib', '1.0.0', '1.1.0'))).status, 404, 'a reader without private access gets nothing')
  assert.deepEqual(linesOf(await h.send(npmRenameDiffs('@corp/lib', '1.0.0', '1.1.0'), 'admin')), expected)
  await assert.rejects(readdir(join(h.dir, 'cache', 'npm')), { code: 'ENOENT' })
  assert.equal((await h.send(npmRenameDiffs('lib', '1.0.0', ''))).status, 400)
  assert.equal((await h.send(npmRenameDiffs('lib', '1.0.0', '1.1.0'), null)).status, 401)
})

test('a public link diffs the pairs of its own bundles\' files in one request', async t => {
  const h = await setup(t)
  const [base, other] = [await h.seed(pairedBuilds[0]), await h.seed(pairedBuilds[1])]
  const share = (await h.send(`/api/teams/${h.team}/share`, 'admin', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })).json()
  const headers = { 'x-deepview-share': share.path.split('.').at(-1) }
  const res = await h.send(bundleRenameDiffs(base, other), null, { headers })
  assert.equal(res.status, 200)
  assert.deepEqual(linesOf(res), await pairedLines(h, base, other))
  assert.equal((await h.send(bundleRenameDiffs(base, randomUUID()), null, { headers })).status, 404)
})

const bundleTypeOnly = (id, other) => `/api/bundles/${id}/type-only?${new URLSearchParams({ other })}`
const npmTypeOnly = (name, version, otherVersion) => `/api/npm/type-only?${new URLSearchParams({ name, version, otherVersion })}`
// Two builds' TypeScript files: changed in types alone, at one path, renamed,
// added and removed, and added with nothing but an `export {}` left once its
// types are stripped; and, left out, one that runs code once changed, one whose
// `export {}` goes, which then runs otherwise once transpiled to CommonJS, two
// not named as declaration files, and one the same.
const members = Array.from({ length: 12 }, (_, i) => `  m${i}: string;\n`).join('')
const typedBuilds = [
  { 'types/index.d.ts': 'export interface A { a: string }\n', 'types/old-name.d.ts': `export interface R {\n${members}}\n`, 'lib/gone.d.ts': 'declare const x: number;\n',
    'types/run.d.ts': 'export interface B {}\n', 'types/inert.d.ts': 'export interface X {}\nexport {};\n', 'src/app.ts': 'export type T = 1;\n', 'types/same.d.ts': 'export type S = 1;\n' },
  { 'types/index.d.ts': 'export interface A { a: number }\n', 'types/new-name.d.ts': `export interface R {\n${members}  m12: number;\n}\n`, 'lib/added.d.ts': 'export type C = string;\n',
    'types/run.d.ts': 'export interface B {}\nconsole.log(1);\n', 'types/inert.d.ts': 'export interface X { y: 1 }\n', 'src/app.ts': 'export type T = 2;\n', 'types/same.d.ts': 'export type S = 1;\n',
    'types/global.d.ts': 'declare global {\n  interface Window { z: 1 }\n}\nexport {};\n', 'src/empty.ts': 'export {};\n' },
]
// Those changed in types alone, in path order, a side not there null.
const typedLines = () => {
  const [olds, news] = typedBuilds
  const line = (path, otherPath) => ({ path, hash: path && fileHash(olds[path]), otherPath, otherHash: otherPath && fileHash(news[otherPath]) })
  return [line(null, 'lib/added.d.ts'), line('lib/gone.d.ts', null), line(null, 'types/global.d.ts'), line('types/index.d.ts', 'types/index.d.ts'),
    line('types/old-name.d.ts', 'types/new-name.d.ts')]
}

test('the files that changed between two bundles in types alone are told in one request, as @preventive/compare proves them', async t => {
  const h = await setup(t)
  const [base, other] = [await h.seed(typedBuilds[0]), await h.seed(typedBuilds[1])]
  const res = await h.send(bundleTypeOnly(base, other))
  assert.equal(res.status, 200)
  assert.equal(res.headers['content-type'], 'application/x-ndjson')
  assert.equal(res.headers['cache-control'], 'private, no-store')
  assert.deepEqual(linesOf(res), typedLines(), 'added, an `export {}` alone left of one, removed, at one path and renamed; none that runs code, drops an `export {}` or is no declaration file')
  assert.deepEqual(linesOf(await h.send(bundleTypeOnly(other, other))), [], 'none between a bundle and itself')
  assert.equal((await h.send(bundleTypeOnly(base, other), 'outsider')).status, 404)
  assert.equal((await h.send(bundleTypeOnly(base, other), null)).status, 401)
  assert.equal((await h.send(bundleTypeOnly(base, 'nope'))).status, 400)
  assert.equal((await h.send(bundleTypeOnly(base, randomUUID()))).status, 404)
  const share = (await h.send(`/api/teams/${h.team}/share`, 'admin', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })).json()
  const headers = { 'x-deepview-share': share.path.split('.').at(-1) }
  assert.deepEqual(linesOf(await h.send(bundleTypeOnly(base, other), null, { headers })), typedLines(), 'a public link\'s own bundles')
})

test('the files that changed between two npm versions in types alone are told in one request, a private one\'s to its readers alone', async t => {
  const h = await setup(t)
  withToken(t)
  registry(t, [packageOf('lib', '1.0.0', typedBuilds[0]), packageOf('lib', '1.1.0', typedBuilds[1]),
    { ...packageOf('@corp/lib', '1.0.0', typedBuilds[0]), private: true }, { ...packageOf('@corp/lib', '1.1.0', typedBuilds[1]), private: true }])
  const res = await h.send(npmTypeOnly('lib', '1.0.0', '1.1.0'))
  assert.equal(res.status, 200)
  assert.deepEqual(linesOf(res), typedLines())
  assert.equal((await h.send(npmTypeOnly('@corp/lib', '1.0.0', '1.1.0'))).status, 404, 'a reader without private access gets nothing')
  assert.deepEqual(linesOf(await h.send(npmTypeOnly('@corp/lib', '1.0.0', '1.1.0'), 'admin')), typedLines())
  assert.equal((await h.send(npmTypeOnly('lib', '1.0.0', ''))).status, 400)
  assert.equal((await h.send(npmTypeOnly('lib', '1.0.0', '1.1.0'), null)).status, 401)
})

// Two builds' declaration files: one a zod schema's, added, its import of
// zod and its source map pragma what runs; one an import added as its types
// changed; one changed in types alone; one whose import alone changed, its
// types as they were, told as the others are (the viewer, finding no type
// changed, draws it whole); and, left out however asked, one that runs code
// once changed.
const zodDeclarations = "import { z } from 'zod';\nexport declare const UserSchema: z.ZodObject<{\n    id: z.ZodString;\n}>;\nexport type User = z.infer<typeof UserSchema>;\n//# sourceMappingURL=user.d.ts.map\n"
const runBuilds = [
  { 'types/api.d.ts': "import { z } from 'zod';\nexport declare const A: z.ZodString;\n", 'types/index.d.ts': 'export interface A { a: string }\n', 'types/run.d.ts': "import { z } from 'zod';\n",
    'types/reexport.d.ts': "export * from './a';\nexport type X = 1;\n" },
  { 'types/user.d.ts': zodDeclarations, 'types/api.d.ts': "import { z } from 'zod';\nimport {\n  type B,\n  C,\n} from './b';\nexport declare const A: z.ZodNumber;\n",
    'types/index.d.ts': 'export interface A { a: number }\n', 'types/run.d.ts': "import { z } from 'zod';\nz.object({});\n", 'types/reexport.d.ts': "export * from './a';\nexport * from './b';\nexport type X = 1;\n" },
]
const runLines = () => {
  const [olds, news] = runBuilds
  const line = (path, otherPath, runs) => ({ path, hash: path && fileHash(olds[path]), otherPath, otherHash: otherPath && fileHash(news[otherPath]), ...runs })
  return [line('types/api.d.ts', 'types/api.d.ts', { runs: [[0, 1]], otherRuns: [[0, 5]] }), line('types/index.d.ts', 'types/index.d.ts'),
    line('types/reexport.d.ts', 'types/reexport.d.ts', { runs: [[0, 1]], otherRuns: [[0, 2]] }), line(null, 'types/user.d.ts', { runs: [], otherRuns: [[0, 1]] })]
}

test('asked, the files that changed in types alone but for what runs are told too, with the lines that hold it on either side; unasked, none of them', async t => {
  const h = await setup(t)
  const [base, other] = [await h.seed(runBuilds[0]), await h.seed(runBuilds[1])]
  const asked = path => `${path}&runs=1`
  assert.deepEqual(linesOf(await h.send(asked(bundleTypeOnly(base, other)))), runLines(),
    'a load added as its types changed, a multi-line one told whole; a file added that loads one; none that runs code')
  assert.deepEqual(linesOf(await h.send(bundleTypeOnly(base, other))), [runLines()[1]], 'unasked, those in types alone alone, as a viewer that does not ask takes every line for one')
  const share = (await h.send(`/api/teams/${h.team}/share`, 'admin', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })).json()
  const headers = { 'x-deepview-share': share.path.split('.').at(-1) }
  assert.deepEqual(linesOf(await h.send(asked(bundleTypeOnly(base, other)), null, { headers })), runLines(), 'a public link\'s own bundles')
  assert.deepEqual(linesOf(await h.send(bundleTypeOnly(base, other), null, { headers })), [runLines()[1]])
  withToken(t)
  registry(t, [packageOf('lib', '1.0.0', runBuilds[0]), packageOf('lib', '1.1.0', runBuilds[1])])
  assert.deepEqual(linesOf(await h.send(asked(npmTypeOnly('lib', '1.0.0', '1.1.0')))), runLines(), 'two npm versions\'')
  assert.deepEqual(linesOf(await h.send(npmTypeOnly('lib', '1.0.0', '1.1.0'))), [runLines()[1]])
})

test('a version against no files, as Review reads one with no base, has each declaration file added, in types alone or but for what runs; a private one\'s for its readers alone', async t => {
  const h = await setup(t)
  withToken(t)
  registry(t, [packageOf('lib', '1.1.0', runBuilds[1]), { ...packageOf('@corp/lib', '1.1.0', runBuilds[1]), private: true }])
  const added = (otherPath, runs) => ({ path: null, hash: null, otherPath, otherHash: fileHash(runBuilds[1][otherPath]), ...runs })
  const lines = [added('types/api.d.ts', { runs: [], otherRuns: [[0, 5]] }), added('types/index.d.ts'),
    added('types/reexport.d.ts', { runs: [], otherRuns: [[0, 2]] }), added('types/user.d.ts', { runs: [], otherRuns: [[0, 1]] })]
  assert.deepEqual(linesOf(await h.send(`${npmTypeOnly('lib', '1.1.0', '(empty)')}&runs=1`)), lines, 'as against an empty file each: none that runs code')
  assert.deepEqual(linesOf(await h.send(npmTypeOnly('lib', '1.1.0', '(empty)'))), [lines[1]], 'unasked, those in types alone alone')
  assert.equal((await h.send(npmTypeOnly('@corp/lib', '1.1.0', '(empty)'))).status, 404, 'a reader without private access gets nothing')
  assert.deepEqual(linesOf(await h.send(`${npmTypeOnly('@corp/lib', '1.1.0', '(empty)')}&runs=1`, 'admin')), lines)
  assert.equal((await h.send(`/api/npm/rename-diff?${new URLSearchParams({ name: 'lib', version: '1.1.0', otherVersion: '(empty)' })}`)).status, 400, 'nor is another comparison against none')
})

test('a comparison\'s files are paired renamed within a package alone, as the viewer pairs them', async t => {
  const h = await setup(t)
  // A chunk renamed within its package, and one like it gone from one package and come in another.
  const [base, other] = [await h.seed({ 'node_modules/a/dist/x-1a2b.js': chunk, 'node_modules/c/dist/y-1a2b.js': long }),
    await h.seed({ 'node_modules/b/dist/x-3c4d.js': chunk.replace('c*b', 'c*b+1'), 'node_modules/c/dist/y-3c4d.js': renamedLong })]
  const pairs = linesOf(await h.send(bundleRenameDiffs(base, other))).map(({ path, otherPath }) => [path, otherPath])
  assert.deepEqual(pairs, [['node_modules/c/dist/y-1a2b.js', 'node_modules/c/dist/y-3c4d.js']], 'none across packages')
})

test('a scoped comparison\'s pairs and type-only files are of the files it compares within its scope', async t => {
  const h = await setup(t)
  // In the web tree, a minified file gone and one like it come, and a
  // declaration file come: across the whole bundles, the one unchanged, the
  // other added, and the declaration file unchanged.
  const declared = 'export type W = string;\n'
  const [base, other] = [await h.seedStasis({ 'dist/a.js': long, 'dist/b.js': renamedLong, 'types/w.d.ts': declared }, { web: ['dist/a.js'] }),
    await h.seedStasis({ 'dist/a.js': long, 'dist/b.js': renamedLong, 'types/w.d.ts': declared }, { web: ['dist/b.js', 'types/w.d.ts'] })]
  const scoped = path => `${path}&${new URLSearchParams({ scope: 'reason:web' })}`
  const pairs = async path => linesOf(await h.send(path)).map(({ path: from, otherPath }) => [from, otherPath])
  assert.deepEqual(await pairs(bundleRenameDiffs(base, other)), [], 'nothing changed across the whole bundles')
  assert.deepEqual(await pairs(scoped(bundleRenameDiffs(base, other))), [['dist/a.js', 'dist/b.js']], 'within the web tree, one renamed')
  assert.deepEqual(await pairs(bundleTypeOnly(base, other)), [])
  assert.deepEqual(await pairs(scoped(bundleTypeOnly(base, other))), [[null, 'types/w.d.ts']], 'within it, a declaration file added, in types alone')
  const share = (await h.send(`/api/teams/${h.team}/share`, 'admin', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })).json()
  const headers = { 'x-deepview-share': share.path.split('.').at(-1) }
  assert.deepEqual(linesOf(await h.send(scoped(bundleTypeOnly(base, other)), null, { headers })).map(({ otherPath }) => otherPath), ['types/w.d.ts'], 'a public link\'s alike')
})

const bundleComparison = (id, other, scope = '') => `/api/bundles/${id}/comparison?${new URLSearchParams({ other, ...scope ? { scope } : {} })}`
const npmComparison = params => `/api/npm/comparison?${new URLSearchParams(params)}`
// A comparison as the server sends it: its `files.basePaths` as pairs where
// the two sides' roots differ, none else, and nothing JSON can't carry.
const sent = comparison => JSON.parse(JSON.stringify({ ...comparison, files: { ...comparison.files, basePaths: comparison.files.root ? [...comparison.files.basePaths] : [] } }))
// A managed bundle's details as its viewer reads them, from its contents.
async function viewed(h, id, kind = 'sourcemap') {
  const res = await h.send(`/api/bundles/${id}/contents`)
  assert.equal(res.status, 200)
  return parseBundleContents(res.text(), { integrity: id, kind, size: 0 })
}
// An npm version's details as its viewer reads them (ui/view/npm-package.js
// npmPackageDetails), from the files the server sends with it.
async function viewedNpm(h, name, version) {
  const { files: rows } = (await h.send(`/api/npm/package?${new URLSearchParams({ name, version })}`)).json()
  return { integrity: `${name}@${version}`, kind: 'sourcemap', size: 0,
    json: { version: 3, sources: rows.map(([path]) => path), sourcesContent: rows.map(([, , text]) => (typeof text === 'string' ? text : null)) },
    npmBinaries: new Map(rows.filter(([, , text]) => typeof text !== 'string').map(([path, size, , digest]) => [path, { size, digest }])) }
}

test('two bundles\' files are paired by the server, as the viewer paired them, for a reader of both', async t => {
  const h = await setup(t)
  const [base, other] = [await h.seed(typedBuilds[0]), await h.seed(typedBuilds[1])]
  const res = await h.send(bundleComparison(base, other))
  assert.equal(res.status, 200)
  assert.equal(res.headers['content-type'], 'application/json')
  assert.equal(res.headers['content-encoding'], 'br')
  assert.equal(res.headers['cache-control'], 'private, no-store')
  const comparison = res.json()
  assert.deepEqual(comparison, sent(prepareComparison(await viewed(h, base), await viewed(h, other))))
  assert.deepEqual(comparison.files.changed.filter(row => row.renamedFrom).map(row => [row.renamedFrom, row.path]), [['types/old-name.d.ts', 'types/new-name.d.ts']], 'renamed, as paired')
  assert.equal((await h.send(bundleComparison(base, other), 'outsider')).status, 404)
  assert.equal((await h.send(bundleComparison(base, other), null)).status, 401)
  assert.equal((await h.send(bundleComparison(base, 'nope'))).status, 400)
  assert.equal((await h.send(bundleComparison(base, randomUUID()))).status, 404)
  assert.equal((await h.send(`/api/bundles/${base}/comparison?other=${other}`, 'viewer', { method: 'POST' })).status, 405)
  const share = (await h.send(`/api/teams/${h.team}/share`, 'admin', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })).json()
  const headers = { 'x-deepview-share': share.path.split('.').at(-1) }
  assert.deepEqual((await h.send(bundleComparison(base, other), null, { headers })).json(), comparison, 'a public link\'s own bundles')
  assert.equal((await h.send(bundleComparison(base, randomUUID()), null, { headers })).status, 404)
})

test('a comparison\'s requests decode each bundle once, asked at once or one after another, its details kept a little while', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const h = await setup(t)
  const [base, other] = [await h.seed(typedBuilds[0]), await h.seed(typedBuilds[1])]
  const reads = t.mock.method(h.stores.bundleStore, 'get')
  const asked = await Promise.all([h.send(bundleComparison(base, other)), h.send(bundleChanges(base, other)), h.send(bundleTypeOnly(base, other))])
  assert.deepEqual(asked.map(res => res.status), [200, 200, 200])
  assert.equal(reads.mock.callCount(), 2, 'each bundle decoded once for them all')
  assert.equal((await h.send(bundleRenameDiffs(base, other))).status, 200)
  assert.equal(reads.mock.callCount(), 2, 'and kept for the next to ask')
  assert.equal((await h.send(bundleComparison(base, other), 'outsider')).status, 404, 'each reader\'s access checked as ever')
  t.mock.timers.tick(60_000)
  assert.equal((await h.send(bundleComparison(base, other))).status, 200)
  assert.equal(reads.mock.callCount(), 4, 'and no longer')
})

test('a comparison sends where the two sides\' roots differ how each base file reads, and is of the files within its scope', async t => {
  const h = await setup(t)
  // The other build's files under `src/`: the base's read there.
  const [base, other] = [await h.seed({ 'a.js': 'a\n', 'b.js': 'b\n' }), await h.seed({ 'src/a.js': 'a\n', 'src/b.js': 'b2\n' })]
  const moved = (await h.send(bundleComparison(base, other))).json()
  assert.deepEqual(moved.files.root, { base: '', other: 'src/' })
  assert.deepEqual(moved.files.basePaths, [['a.js', 'src/a.js'], ['b.js', 'src/b.js']])
  assert.deepEqual(moved, sent(prepareComparison(await viewed(h, base), await viewed(h, other))))
  const tree = { 'dist/a.js': 'a\n', 'types/w.d.ts': 'export type W = string;\n' }
  const [web, wider] = [await h.seedStasis(tree, { web: ['dist/a.js'] }), await h.seedStasis(tree, { web: ['dist/a.js', 'types/w.d.ts'] })]
  const scoped = (await h.send(bundleComparison(web, wider, 'reason:web'))).json()
  assert.deepEqual(scoped.files.onlyOther.map(row => row.path), ['types/w.d.ts'], 'within the web tree, a file come')
  assert.equal(scoped.scope, 'reason:web')
  assert.deepEqual(scoped, sent(prepareComparison(await viewed(h, web, 'stasis'), await viewed(h, wider, 'stasis'), 'reason:web')))
  assert.equal((await h.send(bundleComparison(web, wider))).json().totals.identical, true, 'the whole bundles the same')
})

test('a scoped comparison with a bundle whose one tree holds all its files, the other naming none of it, reads that one within its tree', async t => {
  const h = await setup(t)
  // The minified file renamed in the web tree, the other's node tree apart.
  const tree = { 'dist/a.js': long, 'types/w.d.ts': 'export type W = string;\n' }
  const [whole, trees] = [await h.seedStasis(tree, { bundle: Object.keys(tree) }),
    await h.seedStasis({ 'dist/b.js': renamedLong, 'types/w.d.ts': tree['types/w.d.ts'], 'cli.js': 'cli\n' }, { web: ['dist/b.js', 'types/w.d.ts'], node: ['cli.js'] })]
  const scoped = (await h.send(bundleComparison(whole, trees, 'reason:web'))).json()
  assert.deepEqual([scoped.totals.baseFiles, scoped.totals.otherFiles, scoped.totals.unchangedFiles], [2, 2, 1], 'its every file against the web tree')
  assert.equal(scoped.scope, 'reason:web')
  assert.deepEqual(scoped, sent(prepareComparison(await viewed(h, whole, 'stasis'), await viewed(h, trees, 'stasis'), 'reason:web')))
  const web = path => `${path}&${new URLSearchParams({ scope: 'reason:web' })}`
  const pairs = async path => linesOf(await h.send(path)).map(({ path: from, otherPath }) => [from, otherPath])
  assert.deepEqual(await pairs(web(bundleRenameDiffs(whole, trees))), [['dist/a.js', 'dist/b.js']])
  assert.deepEqual(await pairs(web(bundleRenameDiffs(trees, whole))), [['dist/b.js', 'dist/a.js']], 'on either side')
})

test('a comparison within a pair of trees, one named by each side alone, reads each side within its own of them', async t => {
  const h = await setup(t)
  // The minified file renamed from the one's metro tree to the other's bundle tree, both naming run.
  const [metro, bundle] = [await h.seedStasis({ 'dist/a.js': long, 'cli.js': 'cli\n' }, { metro: ['dist/a.js'], run: ['cli.js'] }),
    await h.seedStasis({ 'dist/b.js': renamedLong, 'cli.js': 'cli\n', 'tool.js': 'tool\n' }, { bundle: ['dist/b.js'], run: ['cli.js'], build: ['tool.js'] })]
  const sides = await Promise.all([viewed(h, metro, 'stasis'), viewed(h, bundle, 'stasis')])
  const pair = bundleCompareScopes(...sides).find(scope => scope.label === 'metro → bundle').id
  const scoped = (await h.send(bundleComparison(metro, bundle, pair))).json()
  assert.deepEqual([scoped.totals.baseFiles, scoped.totals.otherFiles], [1, 1], 'the metro tree against the bundle tree')
  assert.equal(scoped.scope, pair)
  assert.deepEqual(scoped, sent(prepareComparison(...sides, pair)))
  const within = path => `${path}&${new URLSearchParams({ scope: pair })}`
  const pairs = async path => linesOf(await h.send(path)).map(({ path: from, otherPath }) => [from, otherPath])
  assert.deepEqual(await pairs(within(bundleRenameDiffs(metro, bundle))), [['dist/a.js', 'dist/b.js']])
  assert.deepEqual(await pairs(within(bundleRenameDiffs(bundle, metro))), [['dist/b.js', 'dist/a.js']], 'the same pair whichever side is the base')
})

test('two npm versions\' files are paired by the server, against another package\'s or none, a private one\'s for its readers alone', async t => {
  const h = await setup(t)
  withToken(t)
  registry(t, [packageOf('lib', '1.0.0', typedBuilds[0]), packageOf('lib', '1.1.0', typedBuilds[1]), packageOf('fork', '2.0.0', typedBuilds[0]),
    { ...packageOf('@corp/lib', '1.0.0', typedBuilds[0]), private: true }, { ...packageOf('@corp/lib', '1.1.0', typedBuilds[1]), private: true }])
  const [old, now] = [await viewedNpm(h, 'lib', '1.0.0'), await viewedNpm(h, 'lib', '1.1.0')]
  const res = await h.send(npmComparison({ name: 'lib', version: '1.1.0', otherVersion: '1.0.0' }))
  assert.equal(res.status, 200)
  assert.equal(res.headers['content-encoding'], 'br')
  assert.deepEqual(res.json(), sent(prepareComparison(old, now)), 'the version shown against the one compared with')
  const empty = { integrity: '(empty)', kind: 'sourcemap', size: 0, json: { version: 3, sources: [], sourcesContent: [] } }
  const first = (await h.send(npmComparison({ name: 'lib', version: '1.1.0', otherVersion: '(empty)' }))).json()
  assert.deepEqual(first, sent(prepareComparison(empty, now)), 'against none, as Review reads a first version')
  assert.equal(first.files.onlyOther.length, Object.keys(typedBuilds[1]).length)
  const fork = (await h.send(npmComparison({ name: 'lib', version: '1.1.0', otherVersion: '2.0.0', otherName: 'fork' }))).json()
  assert.deepEqual(fork, sent(prepareComparison(await viewedNpm(h, 'fork', '2.0.0'), now)), 'against another package\'s version')
  const corp = npmComparison({ name: '@corp/lib', version: '1.1.0', otherVersion: '1.0.0' })
  assert.equal((await h.send(corp)).status, 404, 'a reader without private access gets nothing')
  assert.equal((await h.send(corp, 'admin')).status, 200)
  assert.equal((await h.send(npmComparison({ name: 'lib', version: '1.1.0', otherVersion: '1.0.0', otherName: '@corp/lib' }))).status, 404, 'nor where the other side is private')
  assert.equal((await h.send(npmComparison({ name: 'lib', version: '1.1.0', otherVersion: '' }))).status, 400)
  assert.equal((await h.send(npmComparison({ name: 'lib', version: '1.1.0', otherVersion: '1.0.0', otherName: 'Not a name' }))).status, 400)
  assert.equal((await h.send(npmComparison({ name: 'lib', version: '1.1.0', otherVersion: '1.0.0' }), null)).status, 401)
})
