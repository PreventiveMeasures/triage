import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { mkdir, readFile, stat, truncate, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { brotliDecompressSync, gzipSync } from 'node:zlib'
import { getTarball, setCacheDir } from '@preventive/upstream/npm.js'
import { MAX_NPM_JSON_LENGTH, MAX_NPM_PACKAGE_BYTES, MAX_NPM_TAR_ENTRIES, NpmPackageError, canReadPrivateNpm, npmExecutablePaths, npmFileText, npmPublishTime, npmTarballFilename, readNpmPackument, readNpmTaggedPackument, readNpmTar, readNpmVersion,
  readNpmVersions, readTogether, setNpmDocumentCache } from '../server-managed/npm-packages.ts'
import { npmManifest, npmVersionFields } from '../server-managed/npm-manifest.ts'
import { npmPublishTimeStore, npmVersionStore, ownKeptPrunes, riskLineStore } from '../server-managed/npm-kept.ts'
import { MAX_TAR_BYTES, loadNpmFiles, loadNpmPackageBody, loadNpmTarball, setNpmTarballCache } from '../server-managed/npm-loads.ts'
import { npmAdvisories, npmCommitTags, npmGithubStats, npmKnown } from '../server-managed/npm-insights.ts'
import { npmKeptRepositories, npmReadyScanDownload, npmReadyScanDownloads, npmRisk, npmRiskAsKept, npmRiskCache, npmRiskRemoved } from '../server-managed/npm-risk.ts'
import { NpmRiskError } from '../risk/index.js'
import { MAX_TEAM_NPM_SCOPES, isNpmPackageName, isNpmPackageSpec, normalizeNpmScope, npmPackageScope } from '../common/managed/npm-packages.js'
import { checkTeamNpmScopes } from './_managed-team-npm-scopes.js'
import { ADVISORIES, OSV, REGISTRY, intercept, packageOf, registry, tar, withEnv, withToken } from './_managed-npm.js'
import { askDecoded } from './_managed-npm-server.js'
import { serverConfig as config } from './_managed-repository.js'
import { openDb, routesOf, signIn } from './_managed-server.js'
import { tempDir } from './_temp-dir.js'

const HOUR = 60 * 60_000
const DAY = 24 * HOUR
// No reader of what this is given with gives up on it.
const { signal } = new AbortController()
// A pax record, its length counting its bytes, the length's own digits among them.
const paxRecord = (key, value) => { const record = ` ${key}=${value}\n`; let length = Buffer.byteLength(record); length += String(length + String(length).length).length; return `${length}${record}` }
// The files an archive of `entries` is read as: their paths, bytes and any symlink's target.
const laidOut = entries => readNpmTar(tar(entries)).map(file => [file.path, Buffer.from(file.bytes).toString(), ...file.link === undefined ? [] : [file.link]])
const npmError = (status, message) => err => err instanceof NpmPackageError && err.status === status && err.message === message
const riskError = code => err => err instanceof NpmRiskError && err.code === code
const sha512Hex = ({ dist }) => Buffer.from(dist.integrity.slice('sha512-'.length), 'base64').toString('hex')

// A package of one empty file, and `extra` of its version's document, as
// `ofRepo` names its repository.
const empty = (name, version = '1.0.0', extra = {}) => packageOf(name, version, { 'index.js': '' }, extra)
const ofRepo = repo => ({ repository: { type: 'git', url: `git+https://github.com/${repo}.git` } })
// A package's version as readNpmVersion gives it to those that load or assess
// it, telling no size.
const versionOf = ({ doc }, more = {}) => ({ ...doc, private: false, dist: { ...doc.dist, unpackedSize: null, fileCount: null }, manifest: {}, ...more })
// What `load` loads, let go of once read.
async function loaded(load) {
  try { return await load.result } finally { load.release() }
}
const tarballOf = async version => Buffer.from(await loaded(loadNpmTarball(version)))

// npm's downloads of `name`, as its API answers them, of `days`' counts.
const dailyDownloads = (name, days) => ({ start: Object.keys(days)[0], end: Object.keys(days).at(-1), package: name,
  downloads: Object.entries(days).map(([day, downloads]) => ({ day, downloads })) })
// npm's downloads API, counting none of any package; and a risk assessment's
// options, a database that keeps nothing among them.
const DOWNLOADS = 'https://api.npmjs.org/downloads/range/'
const uncounted = url => url.startsWith(DOWNLOADS) ? { start: '2026-08-01', end: '2026-10-11', package: 'x', downloads: [] } : null
const KEEPS_NONE = { getUpstreamCacheEntry: () => Promise.resolve(null), setUpstreamCacheEntry: () => Promise.resolve() }
const ASSESSED = { db: KEEPS_NONE, teamScoped: false, privileged: false, signal }

// The reads and writes of what `db` keeps, each as what it did and to how many entries.
function queriesOf(t, db) {
  const queries = []
  for (const [method, did] of [['getUpstreamCacheEntries', 'read'], ['getUpstreamCacheEntry', 'read'], ['setUpstreamCacheEntries', 'write'], ['setUpstreamCacheEntry', 'write']]) {
    const run = db[method].bind(db)
    t.mock.method(db, method, (entries, ...rest) => { queries.push(`${did} ${Array.isArray(entries) ? entries.length : 1}`); return run(entries, ...rest) })
  }
  return queries
}

async function setup(t) {
  const db = openDb(t), users = {}
  for (const [i, role] of ['admin', 'manage', 'triage', 'view', 'none'].entries()) users[role] = await signIn(db, role, { role, githubUserId: i + 1, config })
  await db.createTeam('team', 'Team', Date.now())
  for (const role of ['triage', 'view']) await db.setTeamMember('team', users[role].userId, { dependencies: false, security: false })
  const handler = routesOf(db, { config })
  const send = (path, who = 'view', options = {}) => askDecoded(handler, path, { session: users[who], ...options })
  return { db, users, send, json: async (...args) => (await send(...args)).json() }
}

const packagePath = (name, version) => `/api/npm/package?${new URLSearchParams({ name, ...(version ? { version } : {}) })}`
// Until `check` holds, as work the server leaves running behind a response.
async function until(check) {
  for (let n = 0; n < 200; n++) { if (await check()) return; await delay(5) }
  assert.fail('timed out')
}

test('names, specs and scopes follow npm', () => {
  for (const name of ['lodash', '@babel/core', 'JSONStream', 'a.b-c_d', '@scope/name.js']) assert.equal(isNpmPackageName(name), true, name)
  for (const name of ['', '.hidden', '_under', '-dash', '@scope', '@scope/', '../etc', 'a/b', 'a b', 'x'.repeat(215), 3]) assert.equal(isNpmPackageName(name), false, String(name))
  for (const spec of ['1.2.3', '1.0.0-beta.1+build.5', 'latest', 'next']) assert.equal(isNpmPackageSpec(spec), true, spec)
  for (const spec of ['', '^1.0.0', '1.x || 2', '../1', '.1']) assert.equal(isNpmPackageSpec(spec), false, spec)
  assert.equal(npmPackageScope('@Acme/pkg'), '@acme')
  assert.equal(npmPackageScope('pkg'), null)
  assert.equal(normalizeNpmScope(' Acme '), '@acme')
  assert.equal(normalizeNpmScope('@my-org'), '@my-org')
  for (const bad of ['', '@', '@a/b', '@.x', 'a b', null]) assert.equal(normalizeNpmScope(bad), null, String(bad))
  assert.equal(npmTarballFilename('@babel/core', '7.24.0'), 'babel-core-7.24.0.tgz')
})

test('private access: admins and managers, or a member of a team listing the scope', () => {
  const none = new Set()
  assert.equal(canReadPrivateNpm({ role: 'admin', scopes: none }, '@x/y'), true)
  assert.equal(canReadPrivateNpm({ role: 'manage', scopes: none }, 'y'), true)
  assert.equal(canReadPrivateNpm({ role: 'view', scopes: none }, '@x/y'), false)
  assert.equal(canReadPrivateNpm({ role: 'triage', scopes: new Set(['@x']) }, '@X/y'), true)
  assert.equal(canReadPrivateNpm({ role: 'triage', scopes: new Set(['@x']) }, 'x'), false, 'scopes cover scoped names alone')
})

test('tarballs unpack to package paths, as installers lay them out', () => {
  assert.deepEqual(laidOut([
    { name: 'package/', type: '5' },
    { name: 'package/index.js', data: 'module.exports = 1\n' },
    { name: 'package/link', type: '2', linkname: 'index.js' },
    { name: 'package/./a/./b.js', data: 'b' },
    { name: 'package/a/b.js', data: 'b' },
    { name: 'deep/name.js', prefix: 'package/very/long', data: 'prefixed' },
    { name: 'PaxHeader', type: 'x', data: paxRecord('path', 'package/from-pax.js') },
    { name: 'package/short', data: 'pax' },
    { name: 'PaxHeader', type: 'x', data: paxRecord('path', 'package/文档/说明.md') + paxRecord('mtime', '1700000000') },
    { name: 'package/short-utf8', data: 'utf8' },
    { name: '././@LongLink', type: 'L', data: 'package/from-gnu.js\0' },
    { name: 'package/trunc', data: 'gnu' },
    { name: 'top.js', data: 'at the top' },
    { name: 'other-root/index.js', data: 'module.exports = 1\n' },
    { name: 'other-root/bin.dat', data: Buffer.from([0, 1, 2]) },
  ]), [
    ['a/b.js', 'b'], ['bin.dat', '\0\u0001\u0002'], ['from-gnu.js', 'gnu'], ['from-pax.js', 'pax'], ['index.js', 'module.exports = 1\n'], ['link', 'index.js', 'index.js'],
    ['top.js', 'at the top'], ['very/long/deep/name.js', 'prefixed'], ['文档/说明.md', 'utf8'],
  ], 'pax lengths count bytes, not characters; a symlink its target, its bytes that target\'s')
  assert.equal(npmFileText(Buffer.from([0, 1, 2])), null, 'binary has no text')
  assert.equal(npmFileText(Buffer.from([0xff, 0xfe])), null)
  assert.equal(npmFileText(Buffer.from('\uFEFFtext')), '\uFEFFtext', 'a BOM is kept, as the bytes have it')
  const refused = npmError(422, 'bad-tarball')
  assert.throws(() => readNpmTar(tar([{ name: 'package/a', data: 'abc' }]).subarray(0, 514)), refused, 'truncated')
  for (const [entries, why] of [
    [[{ name: 'package/../escape.js', data: 'nope' }], 'a name climbing out'],
    [[{ name: 'package/index.js', data: 'one' }, { name: 'package/index.js', data: 'two' }], 'a name repeated as another entry'],
    [[{ name: 'package/a', data: 'file' }, { name: 'package/a/b.js', data: 'inside' }], 'an entry inside a file'],
    [[{ name: 'package/link', type: '2', linkname: '/etc/passwd' }], 'an absolute symlink'],
  ]) assert.throws(() => readNpmTar(tar(entries)), refused, why)
  assert.throws(() => readNpmTar(tar([{ name: 'package/a', data: Buffer.alloc(MAX_NPM_PACKAGE_BYTES + 1) }])), /package-too-large/u)
  // Directories count as entries, though none is a file: given up on at the one past the bound.
  const dirs = Array.from({ length: MAX_NPM_TAR_ENTRIES + 1 }, (_, i) => ({ name: `package/d${i}/`, type: '5' }))
  assert.throws(() => readNpmTar(tar(dirs)), npmError(413, 'package-too-large'))
  // A package's symlink is read wherever it points, as Yarn installs it there; a directory's climbs above it only where
  // the caller lets it.
  const above = tar([{ name: 'package/LICENSE', type: '2', linkname: '../../../.npmrc' }])
  assert.deepEqual(readNpmTar(above).map(file => [file.path, file.link]), [['LICENSE', '../../../.npmrc']])
  assert.throws(() => readNpmTar(above, { symlinksAbove: 1 }), refused)
  assert.deepEqual(readNpmTar(above, { symlinksAbove: 2 }).map(file => file.link), ['../../../.npmrc'])
})

// npm and pnpm each drop the first component of a name as stored, whatever it is, and pnpm installs a file under no
// directory at its name, which npm leaves out: ejs's, jake's, filelist's and ftp's tarballs have their own top
// directory (`ejs-v3.1.10/`), and a package packed from within itself has `.`.
test('tarballs read as npm and pnpm lay them out, whatever their top directory', () => {
  assert.deepEqual(laidOut([{ name: 'ejs-v3.1.10/package.json', data: '{}' }, { name: 'ejs-v3.1.10/lib/ejs.js', data: 'ejs' }]),
    [['lib/ejs.js', 'ejs'], ['package.json', '{}']], "a release's own top directory")
  assert.deepEqual(laidOut([{ name: './', type: '5' }, { name: './package.json', data: '{}' }, { name: './lib/a.js', data: 'a' }]),
    [['lib/a.js', 'a'], ['package.json', '{}']], 'packed from within, under `.`')
  assert.deepEqual(laidOut([{ name: './package/package.json', data: '{}' }]), [['package/package.json', '{}']], '`.` its first component, so `package/` is a directory in it')
  assert.deepEqual(laidOut([{ name: 'package.json', data: '{}' }, { name: 'index.js', data: '1' }, { name: 'lib/a.js', data: 'a' }]),
    [['a.js', 'a'], ['index.js', '1'], ['package.json', '{}']], 'under no top directory, as pnpm installs it: files at the top at their names, the rest past their first component')
  assert.deepEqual(laidOut([{ name: 'package/index.js', data: '1' }, { name: 'index.js', data: '1' }, { name: 'other/index.js', data: '1' }, { name: 'other/b.js', data: 'b' }]),
    [['b.js', 'b'], ['index.js', '1']], 'the same file at one path again, at the top or under another top directory, read once beside that one\'s own')
})

// Every file is read, whether or not an installer installs it: npm and pnpm 12 skip a hard link and pnpm 10 and 11
// write it empty, but tar gives it its target's bytes; npm, pnpm and bun skip a symlink, which Yarn installs.
// pnpm installs a file with any execute bit 755 and npm keeps its bits: an executable file either way.
test('a file is executable where its mode has an execute bit, a hard link as its target, and one twice at a path held to one mode', () => {
  const files = readNpmTar(tar([{ name: 'package/run.sh', data: 'run', mode: '755' }, { name: 'package/own.sh', data: 'own', mode: '744' },
    { name: 'package/odd.sh', data: 'odd', mode: '701' }, { name: 'package/a.js', data: 'a' }, { name: 'package/again.sh', type: '1', linkname: 'package/run.sh' }]))
  assert.deepEqual(files.map(({ path, executable }) => [path, executable ?? false]), [['a.js', false], ['again.sh', true], ['odd.sh', true], ['own.sh', true], ['run.sh', true]])
  assert.deepEqual(npmExecutablePaths(files), ['again.sh', 'odd.sh', 'own.sh', 'run.sh'])
  assert.throws(() => readNpmTar(tar([{ name: 'package/run.sh', data: 'run', mode: '755' }, { name: 'other/run.sh', data: 'run' }])),
    npmError(422, 'tarball-conflict'), 'the same bytes, but installed of another mode')
})

test('a hard link is read as a file with its target\'s bytes, and a file stored as `package/.` at `package`', () => {
  assert.deepEqual(laidOut([{ name: 'package/real.js', data: 'real' }, { name: 'package/index.js', type: '1', linkname: 'package/real.js' },
    { name: 'package/again.js', type: '1', linkname: 'package/index.js' }, { name: 'other/real.js', type: '1', linkname: './package/real.js' }]),
  [['again.js', 'real'], ['index.js', 'real'], ['real.js', 'real']], 'a link to a link, and one under another top directory at a path the same file holds')
  assert.deepEqual(laidOut([{ name: 'package/index.js', data: '1' }, { name: 'package/link', type: '2', linkname: 'index.js' },
    { name: 'package/hard', type: '1', linkname: 'package/link' }]), [['hard', 'index.js', 'index.js'], ['index.js', '1'], ['link', 'index.js', 'index.js']],
  'a hard link to a symlink is that symlink again')
  assert.deepEqual(laidOut([{ name: 'package/.', data: 'file' }]), [['package', 'file']], 'at its name in the archive, as no installer installs it')
  assert.throws(() => readNpmTar(tar([{ name: 'package/real.js', data: 'real' }, { name: 'other/real.js', data: 'fake' },
    { name: 'package/x', type: '1', linkname: 'package/real.js' }])), npmError(422, 'tarball-conflict'))
})

test('a tarball installers would install other than one set of files from is refused, never read as one of them does', () => {
  for (const [entries, why] of [
    [[{ name: 'package/index.js', data: '1' }, { name: 'index.js', data: 'other' }], 'a file at the top after the one it replaces under pnpm, which npm leaves out'],
    [[{ name: 'index.js', data: 'other' }, { name: 'package/index.js', data: '1' }], 'a file at the top before one at its path'],
    [[{ name: 'package/index.js', data: '1' }, { name: 'other/index.js', data: 'other' }], 'two top directories with files that differ at one path, the last of which installers install'],
    [[{ name: 'package/lib', data: 'file' }, { name: 'other/lib/a.js', data: 'a' }], 'a file within another, which npm keeps and pnpm makes a directory'],
    [[{ name: 'other/lib/a.js', data: 'a' }, { name: 'package/lib', data: 'file' }], 'a file where another lies within it'],
    [[{ name: 'package/real.js', data: 'real' }, { name: 'other/index.js', type: '1', linkname: 'package/real.js' }, { name: 'package/index.js', data: '1' }],
      'a hard link with other bytes than the file at its path'],
    [[{ name: 'package/.', data: 'file' }, { name: 'other/package', data: 'other' }], 'a file stored as `package/.` at a path another file holds'],
    [[{ name: 'package/index.js', data: '' }, { name: 'other/index.js', type: '2', linkname: '../package/index.js' }], 'a symlink at a path a file holds'],
    [[{ name: 'package/a.js', type: '2', linkname: 'b.js' }, { name: 'other/a.js', type: '2', linkname: 'c.js' }], 'two symlinks at one path pointing apart'],
    [[{ name: 'package/lib', type: '2', linkname: 'src' }, { name: 'other/lib/a.js', data: 'a' }], 'a file past a symlink'],
    [[{ name: 'package/index.js', data: '1' }, { name: 'package/Index.js', data: '2' }], 'two files at paths differing in case, one on macOS and Windows'],
    [[{ name: 'package/caf\u00E9.js', data: '1' }, { name: 'package/cafe\u0301.js', data: '2' }], 'NFC against NFD, one on macOS'],
    [[{ name: 'package/stra\u00DFe.js', data: '1' }, { name: 'package/STRASSE.js', data: '2' }], '`ß` against `SS`'],
    [[{ name: 'package/STRA\u1E9EE.js', data: '1' }, { name: 'package/STRASSE.js', data: '2' }], '`ẞ` against `SS`'],
    [[{ name: 'package/\u212Aey.js', data: '1' }, { name: 'package/key.js', data: '2' }], 'the Kelvin sign against `k`'],
    [[{ name: 'package/run.sh', data: 'run', mode: '755' }, { name: 'package/RUN.sh', data: 'run' }], 'the same bytes across case, of another mode'],
    [[{ name: 'package/lib', data: 'file' }, { name: 'package/Lib/a.js', data: 'a' }], 'a file against a directory across case'],
    [[{ name: 'package/src/Lib/a.js', data: 'a' }, { name: 'package/SRC/lib', data: 'file' }], 'a directory against a file across case, deeper'],
  ]) assert.throws(() => readNpmTar(tar(entries)), npmError(422, 'tarball-conflict'), why)
  assert.deepEqual(readNpmTar(tar([{ name: 'package/index.js', data: '1' }, { name: 'package/Index.js', data: '1' }])).map(file => file.path), ['Index.js', 'index.js'],
    'the same file under two cases, which installs as either, read at both')
  assert.deepEqual(readNpmTar(tar([{ name: 'package/', type: '5' }, { name: 'link', type: '2', linkname: 'package/index.js' }, { name: 'package/index.js', data: '' },
    { name: 'package/fifo', type: '6' }, { name: 'other/link', type: '2', linkname: 'package/index.js' }])).map(file => [file.path, file.link]),
  [['index.js', undefined], ['link', 'package/index.js']], 'a directory and a device skipped, as they hold no bytes; a symlink twice at one path, to one target, read once')
})

test('the viewer reads an exact public version\'s document from the database once npm answered it; a dist-tag from npm each time', async t => {
  const h = await setup(t)
  const calls = registry(t, [empty('kept-viewed')])
  const asked = () => calls.filter(call => call.url === `${REGISTRY}/kept-viewed/1.0.0`).length
  for (const path of [packagePath('kept-viewed', '1.0.0'), '/api/npm/tags?name=kept-viewed&version=1.0.0', packagePath('kept-viewed', '1.0.0')]) {
    assert.equal((await h.send(path)).status, 200)
  }
  assert.equal(asked(), 1, 'its document asked of npm once')
  const tagged = () => calls.filter(call => call.url === `${REGISTRY}/kept-viewed/latest`).length
  await h.send(packagePath('kept-viewed', 'latest'))
  const once = tagged()
  await h.send(packagePath('kept-viewed', 'latest'))
  assert.ok(once > 0 && tagged() > once, 'asked of npm on every view')
})

test('anyone with workspace access opens a public version, asked of the registry without credentials', async t => {
  const h = await setup(t)
  withToken(t)
  const pkg = packageOf('@pub/pkg', '1.2.3', { 'lib/index.js': 'export default 1\n', 'package.json': '{"name":"@pub/pkg"}', 'logo.png': Buffer.from([137, 80, 78, 71, 0]) })
  const calls = registry(t, [pkg])
  for (const who of ['view', 'triage']) {
    calls.length = 0
    const res = await h.send(packagePath('@pub/pkg', 'latest'), who)
    assert.equal(res.status, 200)
    assert.equal(res.headers['content-encoding'], 'br')
    assert.equal(res.headers['cache-control'], 'private, no-store')
    const body = res.json()
    assert.equal(body.version, '1.2.3')
    assert.equal(body.private, false)
    assert.equal(body.integrity, pkg.doc.dist.integrity)
    assert.equal(body.tarballSize, pkg.tgz.length)
    const png = `sha256-${createHash('sha256').update(Buffer.from([137, 80, 78, 71, 0])).digest('base64')}`
    assert.deepEqual(body.files, [['lib/index.js', 17, 'export default 1\n'], ['logo.png', 5, null, png], ['package.json', 19, '{"name":"@pub/pkg"}']],
      'a file that is not text carries its digest instead')
    assert.deepEqual(body.manifest, { description: '@pub/pkg for tests', license: 'MIT', main: 'lib/index.js', gitHead: 'a'.repeat(40), publisher: 'publisher-1',
      dependencies: { dep: '^1.0.0' }, installScripts: { postinstall: 'node setup.js' }, github: { github: 'org/repo', directory: 'packages/pkg' } }, 'the publisher\'s account, never their email')
    assert.equal(calls[0].url, `${REGISTRY}/@pub/pkg/latest`)
    assert.equal(calls[0].auth, null, 'the version document is asked for anonymously')
  }
  const versions = await h.send('/api/npm/versions?name=%40pub%2Fpkg')
  assert.deepEqual(versions.json(), { name: '@pub/pkg', private: false, distTags: { latest: '1.2.3' }, versions: ['1.2.3'], times: { '1.2.3': '2025-01-01T00:00:00.000Z' },
    created: '2020-01-01T00:00:00.000Z', teamScoped: false }, 'tags of unlisted versions are left out; when each was published, and its first was, from the whole document')
  assert.equal((await h.json(packagePath('@pub/pkg', '1.2.3'))).published, '2025-01-01T00:00:00.000Z', 'kept, once a whole document said it, for the version to carry')
  await until(async () => await npmPublishTimeStore(h.db).read('@pub/pkg', '1.2.3') === '2025-01-01T00:00:00.000Z')
  const download = await h.send('/api/npm/download?name=%40pub%2Fpkg&version=1.2.3')
  assert.equal(download.status, 200)
  assert.equal(download.headers['content-type'], 'application/gzip')
  assert.match(download.headers['content-disposition'], /filename="pub-pkg-1\.2\.3\.tgz"/u)
  assert.deepEqual(download.bytes, pkg.tgz)
})

test('a version\'s risk is told on the server, as risk tells it, for whoever can read the version', async t => {
  const h = await setup(t)
  withToken(t)
  registry(t, [packageOf('@pub/pkg', '1.2.3', { 'lib/index.js': 'require("child_process")\n', 'package.json': '{"name":"@pub/pkg"}' })])
  const riskPath = params => `/api/npm/risk?${new URLSearchParams({ name: '@pub/pkg', ...params })}`
  const res = await h.send(riskPath({ version: '1.2.3' }))
  assert.equal(res.status, 200)
  const body = res.json()
  assert.deepEqual([body.name, body.version, body.oldVersion, body.published], ['@pub/pkg', '1.2.3', null, '2025-01-01T00:00:00.000Z'])
  assert.deepEqual(body.findings.map(({ id }) => id), ['held-install-scripts', 'held-runs-code', 'held-unused-deps', 'popularity'],
    'what it holds: its postinstall, child_process, and a dependency nothing imports; npm counting none of its downloads')
  assert.deepEqual(body.files['lib/index.js'].stamps, [{ name: 'child_process', severity: 'high' }])
  const fromEmpty = await h.send(riskPath({ version: '1.2.3', otherVersion: '(empty)' }))
  assert.equal(fromEmpty.status, 200)
  assert.ok(fromEmpty.json().findings.some(finding => finding.id === 'held-runs-code' && finding.severity === 'critical' && finding.files.every(row => row.added)),
    'blank-base reviews assess all files as added: what runs code red, each file new')
  assert.deepEqual((await h.json(riskPath({ version: '1.2.3' }))).findings, body.findings, 'the empty comparison has its own cache entry')
  assert.deepEqual(body.dependencies.added.map(({ name, flags }) => [name, flags.map(({ check }) => check)]), [['dep', ['unimported']]])
  assert.equal((await h.send(riskPath({ version: '1.2.3' }), 'nobody')).status, 401)
  assert.equal((await h.send(riskPath({ version: '1.2.3', otherVersion: 'not a version' }))).status, 400)
  assert.equal((await h.send(riskPath({ version: '9.9.9' }))).status, 404)
  const huge = packageOf('@pub/huge', '1.0.0', { 'package.json': '{}' })
  huge.doc.dist.unpackedSize = 65 * 1024 * 1024
  const calls = registry(t, [huge])
  const refused = await h.send(`/api/npm/risk?${new URLSearchParams({ name: '@pub/huge', version: '1.0.0' })}`)
  assert.deepEqual([refused.status, refused.json()], [413, { error: 'package-too-large' }], 'its tarball read as the viewer loads one, refused as it would be')
  assert.ok(!calls.some(call => call.url === huge.doc.dist.tarball))
})

test('a version\'s risk asked alone is told against the version risk picks, its document read for its tarball; Compare\'s against the one it names', async t => {
  const h = await setup(t)
  const old = packageOf('picked', '1.0.0', { 'package.json': '{}', 'index.js': 'module.exports = 1\n' }, { scripts: {}, dependencies: {} })
  const open = packageOf('picked', '1.1.0', { 'package.json': '{}', 'index.js': 'require("child_process").exec(x)\n' }, { scripts: {}, dependencies: {} })
  const calls = registry(t, [{ ...open, versions: ['1.0.0', '1.1.0'] }, old])
  const alone = await h.json('/api/npm/risk?name=picked&version=1.1.0')
  assert.equal(alone.oldVersion, '1.0.0', 'the version risk picks, said')
  assert.deepEqual(alone.findings.filter(({ id }) => id === 'held-runs-code').map(({ severity, files }) => [severity, files.map(({ path, added }) => [path, Object.keys(added)])]),
    [['critical', [['index.js', ['child-process']]]]], 'what it holds, red where it is new since')
  for (const read of [`${REGISTRY}/picked/1.0.0`, old.doc.dist.tarball]) assert.ok(calls.some(call => call.url === read), `its document read, then its tarball: ${read}`)
  const named = await h.json('/api/npm/risk?name=picked&version=1.1.0&otherVersion=1.0.0')
  assert.deepEqual([named.oldVersion, named.findings], ['1.0.0', alone.findings], 'Compare\'s, against the one it names')
})

test('a version\'s risk counts the malware its repository publishes: its listing asked of GitHub and waited on where it isn\'t fresh, the last kept where GitHub fails', async t => {
  const h = await setup(t)
  // mono's versions both name org/mono, which publishes malware of 1.0.0;
  // down's names org/down, whose listing GitHub fails to give.
  const [first, fixed, down] = [['mono', '1.0.0', 'org/mono'], ['mono', '1.0.1', 'org/mono'], ['down', '1.0.0', 'org/down']]
    .map(([name, version, repo]) => packageOf(name, version, { 'package.json': '{}' }, { scripts: {}, dependencies: {}, repository: `github:${repo}` }))
  registry(t, [{ ...fixed, versions: ['1.0.0', '1.0.1'] }, first, down])
  const listed = []
  intercept(t, url => {
    const repo = /^https:\/\/api\.github\.com\/repos\/(org\/\w+)\/security-advisories/u.exec(url)?.[1]
    if (!repo) return null
    listed.push(repo)
    return repo === 'org/down' ? Response.json({ message: 'unavailable' }, { status: 503 }) : [{ ghsa_id: 'GHSA-2345-6789-cfgh',
      state: 'published', summary: 'Compromised versions of mono published', cwe_ids: ['CWE-506'], vulnerabilities: [{ package: { ecosystem: 'npm', name: 'mono' }, vulnerable_version_range: '< 1.0.1' }] }]
  })
  const malware = async (name, version) => (await h.json(`/api/npm/risk?name=${name}&version=${version}`)).findings.find(({ id }) => id === 'malware')?.advisories.map(({ id }) => id)
  assert.deepEqual(await malware('mono', '1.0.0'), ['GHSA-2345-6789-cfgh'])
  assert.deepEqual(listed, ['org/mono'], 'not kept: asked, and waited on')
  assert.equal(await malware('mono', '1.0.1'), undefined, 'one it was fixed in')
  assert.deepEqual(listed, ['org/mono'], 'fresh: not asked again')
  await h.db.setUpstreamCacheEntry('github/advisories/org/down', JSON.stringify({ v: 3, at: Date.now() - 3 * HOUR, name: 'org/down',
    advisories: [{ ghsa: 'GHSA-3456-789c-fghj', title: 'Malware in down', cwe: ['CWE-506'], ranges: [{ ecosystem: 'npm', name: 'down', range: '<2.0.0' }] }] }), Date.now())
  assert.deepEqual(await malware('down', '1.0.0'), ['GHSA-3456-789c-fghj'], 'GitHub failing, the last kept')
  assert.deepEqual(listed, ['org/mono', 'org/down'])
})

test('a team\'s own package isn\'t flagged as few download it, as it isn\'t as just published', async t => {
  const pkg = packageOf('quiet-own', '1.0.0', { 'package.json': '{}' })
  registry(t, [pkg])
  intercept(t, uncounted)
  const unpopular = async teamScoped => (await npmRisk(versionOf(pkg), null, { ...ASSESSED, teamScoped })).findings.some(({ id }) => id === 'popularity')
  assert.equal(await unpopular(false), true, 'anyone else\'s is')
  assert.equal(await unpopular(true), false)
})

test('a new dependency on a package of a scope a team lists is told no tier nor age, as the team\'s own package isn\'t', async t => {
  const before = packageOf('own-app', '1.0.0', { 'package.json': '{}', 'index.js': '' }, { dependencies: {} })
  const after = packageOf('own-app', '1.1.0', { 'package.json': '{}', 'index.js': 'require("@own/helper")\nrequire("stranger")\n' },
    { dependencies: { '@own/helper': '^1.0.0', stranger: '^1.0.0' } })
  registry(t, [{ ...after, versions: ['1.0.0', '1.1.0'] }, before])
  const asked = intercept(t, url => uncounted(url) ?? (url.endsWith('/stranger') ? { name: 'stranger', versions: {}, time: { created: '2025-01-01T00:00:00.000Z' } } : null))
  const scopes = []
  const ownScope = scope => { scopes.push(scope); return Promise.resolve(scope === '@own') }
  const { added } = (await npmRisk(versionOf(after), versionOf(before), { ...ASSESSED, ownScope })).dependencies
  const byName = Object.fromEntries(added.map(row => [row.name, row]))
  assert.equal(byName.stranger.level, 'is-unpopular', 'anyone else\'s is told its tier')
  assert.equal(byName['@own/helper'].level, undefined)
  assert.deepEqual(scopes, ['@own'], 'a scope asked of the teams once, an unscoped package none')
  assert.ok(!asked.some(url => url.includes('@own')), 'nor npm asked of its package')
})

test('a risk assessment whose reader is gone stops waiting on its tarball, which loads on for others', async t => {
  const pkg = packageOf('slow-risk', '1.0.0', { 'package.json': '{}' })
  registry(t, [pkg])
  const arrived = Promise.withResolvers(), gate = Promise.withResolvers()
  intercept(t, url => {
    if (url !== pkg.doc.dist.tarball) return null
    arrived.resolve()
    return gate.promise
  })
  const controller = new AbortController()
  const assessed = npmRisk(versionOf(pkg), null, { ...ASSESSED, signal: controller.signal })
  await arrived.promise
  controller.abort(new Error('reader gone'))
  await assert.rejects(assessed, /reader gone/u, 'given up on while its tarball is still on its way')
  const load = loadNpmTarball(versionOf(pkg))
  gate.resolve()
  assert.equal((await loaded(load)).byteLength, pkg.tgz.byteLength, 'the load went on for whoever else reads it')
})

test('a version npm removed is assessed as a scan\'s others are, within the spare assessments the server makes at once', async t => {
  const pkgs = ['spare-one', 'spare-two'].map(name => packageOf(name, '1.0.0', { 'package.json': '{}' }))
  const placeholder = packageOf('spare-gone', '0.0.1-security', { 'package.json': '{}' },
    { description: 'security holding package', _npmUser: { name: 'npm', email: 'npm@npmjs.com' } })
  registry(t, [...pkgs, { ...placeholder, time: { '0.0.1-security': '2025-02-01T00:00:00.000Z', '1.0.0': '2025-01-01T00:00:00.000Z' } }])
  const gate = Promise.withResolvers(), tarballs = pkgs.map(({ doc }) => doc.dist.tarball)
  const asked = intercept(t, url => tarballs.includes(url) ? gate.promise : uncounted(url))
  const busy = pkgs.map(pkg => npmRisk(versionOf(pkg), null, { ...ASSESSED, spare: true }))
  await until(() => tarballs.every(url => asked.includes(url)))
  await assert.rejects(npmRiskRemoved('spare-gone', '1.0.0', ASSESSED), /npm-busy/u, 'two spare in flight: none more')
  gate.resolve()
  await Promise.all(busy)
  assert.deepEqual((await npmRiskRemoved('spare-gone', '1.0.0', ASSESSED)).findings, [{ id: 'malware', severity: 'critical', takenDown: true }], 'once they are done')
})

test('a version npm removed is told of by OSV\'s malware where anyone can read its package, as nx\'s are, a private one\'s name never sent it', async t => {
  withToken(t)
  const removed = { time: { '1.0.1': '2025-02-01T00:00:00.000Z' } }
  const calls = registry(t, [{ ...packageOf('gone-open', '1.0.0', { 'package.json': '{}' }), ...removed }, { ...packageOf('@acme/gone', '1.0.0', { 'package.json': '{}' }), ...removed, private: true }])
  intercept(t, (url, init) => {
    if (url === OSV && JSON.parse(init.body).queries.every(({ package: { name } }) => name === 'gone-open')) return { results: [{ vulns: [{ id: 'MAL-2025-41443' }] }] }
    return url === 'https://api.osv.dev/v1/vulns/MAL-2025-41443' ? { id: 'MAL-2025-41443', summary: 'Malicious code in gone-open (npm)', aliases: [] } : null
  })
  const options = { ...ASSESSED, privileged: true }
  assert.deepEqual((await npmRiskRemoved('gone-open', '1.0.1', options)).findings, [{ id: 'malware', severity: 'critical',
    advisories: [{ id: 'MAL-2025-41443', url: 'https://osv.dev/vulnerability/MAL-2025-41443', title: 'Malicious code in gone-open (npm)' }] }])
  await assert.rejects(npmRiskRemoved('@acme/gone', '1.0.1', options), riskError('version-not-found'), 'a private one\'s told of by npm alone')
  assert.ok(!calls.some(({ url }) => url === OSV), 'its name never left for OSV')
})

test('a removed version\'s package npm has none of anonymously is asked of npm again only where its token reads more', async t => {
  withToken(t)
  const calls = registry(t, [])
  const removed = (name, privileged) => npmRiskRemoved(name, '1.0.0', { ...ASSESSED, privileged })
  const missing = riskError('package-not-found')
  const asked = name => calls.filter(({ url }) => url === `${REGISTRY}/${name}`).map(({ auth }) => auth)
  await assert.rejects(removed('nowhere', true), missing)
  assert.deepEqual(asked('nowhere'), [null], 'an unscoped one: anonymously, once')
  await assert.rejects(removed('@acme/nowhere', false), missing)
  assert.deepEqual(asked('@acme/nowhere'), [null], 'a scoped one, for a reader without private access: anonymously, once')
  await assert.rejects(removed('@acme/hidden', true), missing)
  assert.deepEqual(asked('@acme/hidden'), [null, 'Bearer server-token'], 'for one with it: then with the token')
})

test('a private version is read with the token for admins and managers only, even with its tarball cached', async t => {
  const h = await setup(t)
  withToken(t)
  const cache = await tempDir(t)
  setCacheDir(cache)
  setNpmTarballCache(cache)
  t.after(() => { setCacheDir(false); setNpmTarballCache(null) })
  const pkg = { ...packageOf('@acme/secret', '2.0.0', { 'index.js': 'secret source' }), private: true }
  const calls = registry(t, [pkg])
  for (const who of ['admin', 'manage']) {
    const res = await h.send(packagePath('@acme/secret', '2.0.0'), who)
    assert.equal(res.status, 200, who)
    assert.equal(res.json().private, true)
    assert.deepEqual(res.json().files, [['index.js', 13, 'secret source']])
  }
  assert.ok(calls.some(call => call.url === pkg.doc.dist.tarball), 'the tarball was fetched with the token')
  // The viewer kept the tarball, and a bundle build fills upstream's cache
  // using the token too, which leaves it readable without one. A reader
  // without private access is answered by the anonymous registry all the same.
  await getTarball('@acme/secret', '2.0.0', { tarball: pkg.doc.dist.tarball, integrity: pkg.doc.dist.integrity })
  for (const who of ['view', 'triage']) {
    calls.length = 0
    for (const path of [packagePath('@acme/secret', '2.0.0'), packagePath('@acme/secret'), '/api/npm/download?name=%40acme%2Fsecret&version=2.0.0', '/api/npm/versions?name=%40acme%2Fsecret']) {
      const res = await h.send(path, who)
      assert.equal(res.status, 404, `${who} ${path}`)
      assert.deepEqual(res.json(), { error: 'package-not-found' })
    }
    assert.ok(calls.length > 0 && calls.every(call => call.auth === null && call.url !== pkg.doc.dist.tarball), 'never with the token, nor the tarball')
  }
  // Admins do see it as private in the version list.
  assert.equal((await h.json('/api/npm/versions?name=%40acme%2Fsecret', 'admin')).private, true)
  const unauthenticated = await h.send(packagePath('@acme/secret', '2.0.0'), 'nobody')
  assert.equal(unauthenticated.status, 401)
  assert.equal((await h.send(packagePath('@acme/secret', '2.0.0'), 'none')).status, 403)
})

test('a team listing the scope lets its members read it, while the team is visible', async t => {
  const h = await setup(t)
  withToken(t)
  const pkg = { ...packageOf('@acme/secret', '2.0.0', { 'index.js': 'secret' }), private: true }
  const other = { ...packageOf('@other/secret', '1.0.0', { 'index.js': 'other' }), private: true }
  registry(t, [pkg, other])
  const set = scopes => h.send('/api/admin/teams/set-npm-scopes', 'admin', { method: 'POST', body: { teamId: 'team', scopes } })
  assert.equal((await set(['ACME'])).status, 200)
  for (const who of ['view', 'triage']) {
    const res = await h.send(packagePath('@acme/secret', '2.0.0'), who)
    assert.equal(res.status, 200, who)
    assert.equal(res.json().private, true)
    assert.equal((await h.send(packagePath('@other/secret', '1.0.0'), who)).status, 404, 'another scope stays closed')
  }
  // Its releases are the team's own, whoever reads them.
  for (const who of ['view', 'admin']) assert.equal((await h.json('/api/npm/versions?name=%40acme%2Fsecret', who)).teamScoped, true, who)
  await h.db.setTeamHidden('team', true, Date.now())
  assert.equal((await h.send(packagePath('@acme/secret', '2.0.0'))).status, 404, 'a hidden team grants nothing')
  assert.equal((await h.json('/api/npm/versions?name=%40acme%2Fsecret', 'admin')).teamScoped, false, 'nor lists its scope')
  await h.db.setTeamHidden('team', false, Date.now())
  assert.equal((await set([])).status, 200)
  assert.equal((await h.send(packagePath('@acme/secret', '2.0.0'))).status, 404)
})

test('a reader\'s team scopes are read only where they count: a scoped package read below manager, and again only for a private answer', async t => {
  const h = await setup(t)
  withToken(t)
  registry(t, [empty('open-lib'), empty('@acme/open'),
    { ...packageOf('@acme/secret', '1.0.0', { 'index.js': 'secret' }), private: true }])
  assert.equal((await h.send('/api/admin/teams/set-npm-scopes', 'admin', { method: 'POST', body: { teamId: 'team', scopes: ['@acme'] } })).status, 200)
  const listScopes = h.db.listUserNpmScopes.bind(h.db)
  let reads = 0
  t.mock.method(h.db, 'listUserNpmScopes', user => { reads++; return listScopes(user) })
  const readsOf = async (name, who) => {
    reads = 0
    assert.equal((await h.send(packagePath(name, '1.0.0'), who)).status, 200, `${name}, read by ${who}`)
    return reads
  }
  assert.equal(await readsOf('open-lib', 'triage'), 0, 'an unscoped package')
  assert.equal(await readsOf('@acme/secret', 'manage'), 0, 'a manager')
  assert.equal(await readsOf('@acme/open', 'triage'), 1, 'a public scoped one: as it is asked of npm, its public answer not')
  assert.equal(await readsOf('@acme/secret', 'triage'), 2, 'a private one: again before it is answered')
})

test('a private package is read with its scope\'s own token, else PREVENTIVE_MEASURES_NPM_TOKEN before NPM_TOKEN', async t => {
  const h = await setup(t)
  for (const name of ['ACME_NPM_TOKEN', 'NPM_TOKEN_OTHER', 'PREVENTIVE_MEASURES_NPM_TOKEN', 'STASIS_NPM_TOKEN']) withEnv(t, name, null)
  withToken(t)
  withToken(t, 'acme-token', 'ACME_NPM_TOKEN')
  withToken(t, 'other-token', 'NPM_TOKEN_OTHER')
  const pkgs = [{ ...packageOf('@acme/secret', '2.0.0', { 'index.js': 'acme' }), private: 'acme-token' },
    { ...packageOf('@other/secret', '1.0.0', { 'index.js': 'other' }), private: 'other-token' },
    { ...packageOf('@third/secret', '1.0.0', { 'index.js': 'third' }), private: 'pm-token' }]
  const calls = registry(t, pkgs)
  for (const [name, version] of [['@acme/secret', '2.0.0'], ['@other/secret', '1.0.0']]) {
    assert.equal((await h.send(packagePath(name, version), 'admin')).status, 200, name)
  }
  assert.ok(calls.some(call => call.url.endsWith('/@acme/secret/-/secret-2.0.0.tgz') && call.auth === 'Bearer acme-token'), 'its tarball with the scope\'s token too')
  assert.equal((await h.send(packagePath('@third/secret', '1.0.0'), 'admin')).status, 404, 'NPM_TOKEN reads none of it')
  withToken(t, 'pm-token', 'PREVENTIVE_MEASURES_NPM_TOKEN')
  assert.equal((await h.send(packagePath('@third/secret', '1.0.0'), 'admin')).status, 200, 'PREVENTIVE_MEASURES_NPM_TOKEN before it')
})

test('without a token, private packages stay closed to every role', async t => {
  const h = await setup(t)
  withEnv(t, 'NPM_TOKEN', null)
  const pkg = { ...packageOf('@acme/secret', '2.0.0', { 'index.js': 'secret' }), private: true }
  const calls = registry(t, [pkg])
  assert.equal((await h.send(packagePath('@acme/secret', '2.0.0'), 'admin')).status, 404)
  assert.ok(calls.every(call => call.auth === null))
})

test('access is checked again once the registry answers', async t => {
  const h = await setup(t)
  withToken(t)
  const pkg = { ...packageOf('@acme/secret', '2.0.0', { 'index.js': 'secret' }), private: true }
  registry(t, [pkg])
  // Demoted while the tarball downloads.
  intercept(t, async url => { if (url === pkg.doc.dist.tarball) await h.db.setUserRole(h.users.manage.userId, 'view') })
  const res = await h.send(packagePath('@acme/secret', '2.0.0'), 'manage')
  assert.equal(res.status, 404)
  assert.deepEqual(res.json(), { error: 'package-not-found' })
})

test('risk\'s records kept in memory are held to a length, the first kept going first', async () => {
  const cache = npmRiskCache({ db: KEEPS_NONE }, false)
  const MiB = 1024 * 1024, part = 'p'.repeat(7 * MiB)
  await cache.write('risk/npm/assessments', 'too-large', 'x'.repeat(9 * MiB))
  assert.equal(await cache.read('risk/npm/assessments', 'too-large'), null, 'past an eighth of what memory holds: not kept')
  for (let i = 0; i < 10; i++) await cache.write('risk/npm/assessments', `part-${i}`, part)
  assert.deepEqual(await Promise.all([0, 1, 9].map(async i => (await cache.read('risk/npm/assessments', `part-${i}`))?.length ?? null)), [null, 7 * MiB, 7 * MiB],
    'ten of 7 MiB: the first gone for the 64 MiB memory holds')
})

test('risk\'s downloads of a public package are kept in the database, for another instance, a private one\'s not, and removed eight days on', async t => {
  const db = openDb(t)
  const now = Date.now()
  const counted = { start: '2026-08-01', end: '2026-10-11', days: [1, 2] }
  await npmRiskCache({ db }, true).write('risk/npm/downloads', 'left-pad@2026-08-01:2026-10-11', counted)
  await npmRiskCache({ db }, false).write('risk/npm/downloads', '@acme/secret@2026-08-01:2026-10-11', counted)
  assert.deepEqual(await npmRiskCache({ db }, true).read('risk/npm/downloads', 'left-pad@2026-08-01:2026-10-11'), counted, 'read by another instance')
  const kept = () => db.getUpstreamCacheEntries(['risk/npm/downloads/left-pad@2026-08-01:2026-10-11', 'risk/npm/downloads/@acme/secret@2026-08-01:2026-10-11',
    'risk/npm/downloads/is-number@2026-08-01:2026-10-13']).then(rows => [...rows.keys()])
  assert.deepEqual(await kept(), ['risk/npm/downloads/left-pad@2026-08-01:2026-10-11'], 'a private package\'s kept in memory alone')
  t.mock.timers.enable({ apis: ['Date'], now: now + 9 * DAY })
  await npmRiskCache({ db }, true).write('risk/npm/downloads', 'is-number@2026-08-01:2026-10-13', counted)
  assert.deepEqual(await kept(), ['risk/npm/downloads/is-number@2026-08-01:2026-10-13'], 'nine days on, the first removed as another is written')
})

// Where risk's hourly records are kept in the database: by a hash of their
// type and key (npm-risk.ts databaseKey).
const hourlyKey = (type, key) => `risk/hourly/${createHash('sha256').update(`${type}\0${key}`).digest('hex')}`

test('risk\'s hourly records of a public package kept in the database too, for a cold instance, read of it once; a private one\'s, and one past 256 KiB, in memory alone; removed a month on', async t => {
  const db = openDb(t)
  const now = Date.now()
  const record = { at: now, deprecated: {}, takenDown: false, removed: {} }
  const long = { ...record, deprecated: Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [`1.0.${i}`, 'x'.repeat(100)])) }
  await npmRiskCache({ db }, true).write('risk/npm/packages', 'hourly-pad', record)
  await npmRiskCache({ db }, false).write('risk/npm/packages', '@acme/hourly-secret', record)
  await npmRiskCache({ db }, true).write('risk/npm/packages', 'hourly-long', long)
  const kept = names => db.getUpstreamCacheEntries(names.map(([type, key]) => hourlyKey(type, key)))
  const rows = await kept([['risk/npm/packages', 'hourly-pad'], ['risk/npm/packages', '@acme/hourly-secret'], ['risk/npm/packages', 'hourly-long']])
  assert.deepEqual([...rows.keys()], [hourlyKey('risk/npm/packages', 'hourly-pad')], 'a public one\'s alone, not a private one\'s, nor one past 256 KiB')
  assert.deepEqual(JSON.parse(rows.get(hourlyKey('risk/npm/packages', 'hourly-pad'))), record)
  assert.deepEqual(await npmRiskCache({ db }, true).read('risk/npm/packages', 'hourly-long'), long, 'that one held in memory')
  assert.deepEqual(await npmRiskCache({ db }, false).read('risk/npm/packages', '@acme/hourly-secret'), record, 'a private one in memory, as before')
  assert.equal(await npmRiskCache({ db }, true).read('risk/npm/packages', '@acme/hourly-secret'), null, 'apart from public ones')

  // As a cold instance reads one another kept: of the database once, then of memory.
  const reads = t.mock.method(db, 'getUpstreamCacheEntry')
  const advised = { at: now, osv: true, rows: [] }
  await db.setUpstreamCacheEntry(hourlyKey('risk/npm/advisories', 'hourly-cold@1.0.0'), JSON.stringify(advised), now)
  for (let i = 0; i < 2; i++) assert.deepEqual(await npmRiskCache({ db }, true).read('risk/npm/advisories', 'hourly-cold@1.0.0'), advised)
  assert.deepEqual(reads.mock.calls.map(call => call.arguments[0]), [hourlyKey('risk/npm/advisories', 'hourly-cold@1.0.0')], 'the database read once')

  t.mock.timers.enable({ apis: ['Date'], now: now + 29 * DAY })
  await npmRiskCache({ db }, true).write('risk/npm/public', 'hourly-within', { at: now + 29 * DAY, created: '2020-01-01T00:00:00.000Z' })
  assert.equal((await kept([['risk/npm/packages', 'hourly-pad']])).size, 1, 'within it, kept: npm is asked only whether it changed')
  t.mock.timers.setTime(now + 31 * DAY)
  await npmRiskCache({ db }, true).write('risk/npm/public', 'hourly-later', { at: now + 31 * DAY, created: '2020-01-01T00:00:00.000Z' })
  assert.deepEqual([...(await kept([['risk/npm/packages', 'hourly-pad'], ['risk/npm/advisories', 'hourly-cold@1.0.0'], ['risk/npm/public', 'hourly-later']])).keys()],
    [hourlyKey('risk/npm/public', 'hourly-later')], 'past it, those before removed as another is written')
})

test('an assessment keeps a public package\'s hourly records in the database, a private one\'s none, nor is OSV asked of it', async t => {
  const open = packageOf('hourly-open', '1.0.0', { 'package.json': '{}' }, { dependencies: {} }), own = packageOf('@acme/hourly-own', '1.0.0', { 'package.json': '{}' }, { dependencies: {} })
  const calls = registry(t, [open, own])
  const db = openDb(t)
  for (const [pkg, isPrivate] of [[open, false], [own, true]]) await npmRisk(versionOf(pkg, { private: isPrivate }), null, { ...ASSESSED, db })
  const keys = ['hourly-open', '@acme/hourly-own'].flatMap(name => [hourlyKey('risk/npm/packages', name), hourlyKey('risk/npm/advisories', `${name}@1.0.0`)])
  assert.deepEqual([...(await db.getUpstreamCacheEntries(keys)).keys()].toSorted(), keys.slice(0, 2).toSorted(), 'the public package\'s record and advisories alone')
  assert.equal(calls.filter(({ url }) => url === OSV).length, 1, 'OSV asked of the public one alone')
})

test('risk\'s records of any types read of the database at once, those memory holds since left out, a private package\'s none', async t => {
  const db = openDb(t)
  const fact = { manifest: {}, published: null, dist: {} }, pkg = { at: Date.now(), deprecated: {}, takenDown: false, removed: {} }
  await db.setUpstreamCacheEntry(hourlyKey('risk/npm/packages', 'each-pad'), JSON.stringify(pkg), Date.now())
  await db.setUpstreamCacheEntry('risk/npm/versions/each-pad@1.0.0', JSON.stringify(fact), Date.now())
  const queries = queriesOf(t, db)
  const entries = [['risk/npm/packages', 'each-pad'], ['risk/npm/versions', 'each-pad@1.0.0'], ['risk/npm/versions', 'each-pad@2.0.0']]
  assert.deepEqual(await npmRiskCache({ db }, true).readEach(entries), [pkg, fact, null])
  assert.deepEqual(queries, ['read 3'], 'one read of all three')
  queries.length = 0
  assert.deepEqual(await npmRiskCache({ db }, true).readEach(entries), [pkg, fact, null])
  assert.deepEqual(queries, ['read 2'], 'the package\'s record held in memory since')
  queries.length = 0
  assert.deepEqual(await npmRiskCache({ db }, false).readEach([['risk/npm/packages', '@acme/each'], ['risk/npm/versions', '@acme/each@1.0.0']]), [null, null])
  assert.deepEqual(queries, [], 'a private package\'s read of memory alone')
})

test('a scan reads the database once and writes it once a lookup of npm\'s downloads, as a request\'s queries take turns', async t => {
  const db = openDb(t)
  const queries = queriesOf(t, db)
  intercept(t, url => Object.fromEntries(url.split('/').at(-1).split(',').map(name => [name, dailyDownloads(name, { '2026-08-01': 5 })])))
  const names = Array.from({ length: 130 }, (_, i) => `pkg-${i}`)
  const ready = []
  await npmReadyScanDownloads(names, name => { ready.push(name) }, { db }, signal)
  assert.deepEqual(queries, ['read 128', 'write 128', 'read 2', 'write 2'])
  assert.equal(ready.length, 130)
  queries.length = 0
  await npmReadyScanDownloads(names, () => {}, { db }, signal)
  assert.deepEqual(queries, ['read 128', 'read 2'], 'again, all kept: read alone')
})

test('a scan keeps a scoped package\'s downloads where public ones are only where npm counts some, never a private one\'s none', async t => {
  const db = openDb(t)
  intercept(t, url => url.endsWith('/@acme%2fsecret') ? Response.json({ error: 'package @acme/secret not found' }, { status: 404 })
    : dailyDownloads('@scope/open', { '2026-08-01': 5 }))
  for (const name of ['@acme/secret', '@scope/open']) await npmReadyScanDownload(name, { db }, signal)
  // Kept by name, as risk keys them.
  const keyOf = name => `risk/npm/downloads/${name}`
  assert.deepEqual([...(await db.getUpstreamCacheEntries(['@acme/secret', '@scope/open'].map(keyOf))).keys()], [keyOf('@scope/open')])
})

test('risk lines kept in the database are read many at once, by key, however old, and removed once older than they are kept', async t => {
  const db = openDb(t)
  const now = Date.now()
  const lines = riskLineStore(db, 30 * DAY)
  await lines.write('left-pad@1.3.0', { score: 7 }, now - 10 * DAY)
  await lines.write('is-number@7.0.0', { score: 0 }, now)
  assert.deepEqual(await lines.readMany(['left-pad@1.3.0', 'is-number@7.0.0', 'gone@1.0.0']),
    new Map([['left-pad@1.3.0', { at: now - 10 * DAY, value: { score: 7 } }], ['is-number@7.0.0', { at: now, value: { score: 0 } }]]))
  t.mock.timers.enable({ apis: ['Date'], now: now + 31 * DAY })
  await lines.write('ms@2.1.3', { score: 0 }, now + 31 * DAY)
  assert.deepEqual([...(await lines.readMany(['left-pad@1.3.0', 'is-number@7.0.0', 'ms@2.1.3'])).keys()], ['ms@2.1.3'], 'a month on, the older removed')
})

test('a kept write is done before its prune, which runs behind it once an hour', async () => {
  const now = Date.now()
  const pruning = [], written = []
  let release
  const db = {
    setUpstreamCacheEntry(key) { written.push(key); return Promise.resolve() },
    deleteUpstreamCacheEntries(prefix, before) {
      pruning.push([prefix, before])
      return new Promise(resolve => { release = resolve })
    },
  }
  const owned = []
  ownKeptPrunes(db, prune => { owned.push(prune) })
  const lines = riskLineStore(db, 30 * DAY)
  await lines.write('left-pad@1.3.0', { score: 7 }, now)
  assert.equal(written.length, 1, 'written')
  assert.deepEqual(pruning, [['repository-risk/lines/', now - 30 * DAY]], 'its prune started, and still running')
  assert.equal(owned.length, 1, 'handed to its database\'s owner, which sees it through')
  let settled = false
  void (async () => { await owned[0]; settled = true })()
  await lines.write('ms@2.1.3', { score: 0 }, now + 1)
  assert.equal(pruning.length, 1, 'none started again within the hour, the first one under way')
  assert.equal(owned.length, 1, 'nor handed over again')
  assert.equal(settled, false)
  release()
  await owned[0]
  assert.equal(settled, true, 'the owner\'s promise settles with the prune')
})

test('the request handler sees its database\'s prunes through: tracked, and kept alive past the answer on serverless', async t => {
  const db = openDb(t)
  const retained = [], tracked = []
  routesOf(db, { config: { ...config, serverless: true }, track(work) { tracked.push(work) }, waitUntil(work) { retained.push(work) } })
  await riskLineStore(db, DAY).write('left-pad@1.3.0', { score: 7 }, Date.now())
  assert.equal(tracked.length, 1, 'tracked, so the database outlives it')
  assert.deepEqual(retained, tracked, 'and retained by the function past its answer')
  await Promise.all(retained)
})

test('risk lines kept for good are never removed, however old', async t => {
  const db = openDb(t)
  const now = Date.now()
  const lines = riskLineStore(db, Infinity)
  await lines.write('left-pad@1.3.0', { score: 7 }, now)
  t.mock.timers.enable({ apis: ['Date'], now: now + 400 * DAY })
  await lines.write('ms@2.1.3', { score: 0 }, now + 400 * DAY)
  assert.deepEqual([...(await lines.readMany(['left-pad@1.3.0', 'ms@2.1.3'])).keys()], ['left-pad@1.3.0', 'ms@2.1.3'])
})

test('risk against a private version is checked again for it once told', async t => {
  const h = await setup(t)
  withToken(t)
  const open = { ...packageOf('@acme/mixed', '2.0.0', { 'index.js': 'open' }), versions: ['1.0.0', '2.0.0'] }
  const secret = { ...packageOf('@acme/mixed', '1.0.0', { 'index.js': 'secret' }), private: true }
  registry(t, [open, secret])
  // Demoted while the private version's tarball downloads.
  intercept(t, async url => { if (url === secret.doc.dist.tarball) await h.db.setUserRole(h.users.manage.userId, 'view') })
  const res = await h.send(`/api/npm/risk?${new URLSearchParams({ name: '@acme/mixed', version: '2.0.0', otherVersion: '1.0.0' })}`, 'manage')
  assert.deepEqual([res.status, res.json()], [404, { error: 'package-not-found' }])
})

test('oversized, malformed and unreachable packages are refused without their files', async t => {
  const h = await setup(t)
  const big = packageOf('big', '1.0.0', { 'a.js': 'a' }, {})
  big.doc.dist.unpackedSize = MAX_NPM_PACKAGE_BYTES + 1
  const wrong = packageOf('wrong', '1.0.0', { 'a.js': 'a' })
  wrong.doc = { ...wrong.doc, name: 'other' }
  // Within the unpacked limit, but six times larger once escaped as JSON.
  const controls = packageOf('controls', '1.0.0', { 'a.txt': Buffer.alloc(Math.floor(MAX_NPM_JSON_LENGTH / 6) + 1, 1) })
  const plain = packageOf('plain', '1.0.0', { 'a.txt': Buffer.alloc(Math.floor(MAX_NPM_JSON_LENGTH / 6) + 1, 'a') })
  const calls = registry(t, [big, wrong, controls, plain])
  assert.deepEqual(await h.json(packagePath('big', '1.0.0')), { error: 'package-too-large' })
  assert.ok(!calls.some(call => call.url === big.doc.dist.tarball), 'a declared size refuses before download')
  assert.deepEqual(await h.json(packagePath('controls', '1.0.0')), { error: 'package-too-large' })
  assert.equal((await h.send(packagePath('plain', '1.0.0'))).status, 200, 'the same bytes as plain text fit')
  assert.equal((await h.send(packagePath('wrong', '1.0.0'))).status, 404, 'the registry answering for another name')
  for (const path of [packagePath('../x', '1.0.0'), packagePath('ok', '^1.0.0'), '/api/npm/package', '/api/npm/versions?name=.x']) {
    assert.deepEqual(await h.json(path), { error: 'bad-package' }, path)
  }
  assert.equal((await h.send(packagePath('ok', '1.0.0'), 'view', { method: 'POST' })).status, 405)
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(new Response('oops', { status: 503 })))
  assert.deepEqual(await h.json(packagePath('down', '1.0.0')), { error: 'upstream-unavailable' })
})

test('reads of a version share its load and its encoded body; four load at once, each held until its readers are done', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pkgs = ['a', 'b', 'c', 'd', 'e'].map(name => packageOf(`shared-${name}`, '1.0.0', { 'index.js': `module.exports = '${name}'\n` }))
  registry(t, pkgs)
  // Tarballs answer once released, holding their loads in flight meanwhile.
  const gate = Promise.withResolvers()
  const downloads = intercept(t, () => gate.promise)
  const version = pkg => versionOf(pkg, { manifest: { description: pkg.doc.description } })
  const downloadsOf = pkg => downloads.filter(url => url === pkg.doc.dist.tarball).length
  const reads = Array.from({ length: 6 }, () => loadNpmPackageBody(version(pkgs[0])))
  const others = pkgs.slice(1, 4).map(pkg => loadNpmPackageBody(version(pkg)))
  await assert.rejects(loadNpmPackageBody(version(pkgs[4])).result, /npm-busy/u)
  await assert.rejects(loadNpmTarball(version(pkgs[4])).result, /npm-busy/u, 'downloads count among them')
  // A version's tarball and files, beside its body, take its place, and read its tarball with it.
  const files = loadNpmFiles(version(pkgs[0])), tarball = loadNpmTarball(version(pkgs[0]))
  gate.resolve()
  assert.deepEqual(Buffer.from(await loaded(tarball)), pkgs[0].tgz)
  assert.deepEqual((await loaded(files)).map(file => file.path), ['index.js'])
  const bodies = await Promise.all(reads.map(read => read.result))
  assert.ok(bodies.every(body => body === bodies[0]), 'one encoded body for every reader')
  assert.equal(downloadsOf(pkgs[0]), 1)
  assert.deepEqual(JSON.parse(brotliDecompressSync(bodies[0])), { name: 'shared-a', version: '1.0.0', private: false, integrity: pkgs[0].doc.dist.integrity,
    tarballSize: pkgs[0].tgz.length, published: null, manifest: { description: 'shared-a for tests' }, files: [['index.js', 21, "module.exports = 'a'\n"]], executable: [], known: {} })
  await Promise.all(others.map(other => other.result))
  // Done, but their readers are still writing them out.
  await assert.rejects(loadNpmTarball(version(pkgs[4])).result, /npm-busy/u, 'a body still being written keeps its place')
  const late = loadNpmPackageBody(version(pkgs[0]))
  assert.equal(await late.result, bodies[0], 'a reader meanwhile shares it')
  reads[0].release()
  reads[0].release()
  for (const read of reads.slice(1)) read.release()
  const again = loadNpmPackageBody(version(pkgs[0]))
  await again.result
  assert.equal(downloadsOf(pkgs[0]), 1, 'held while one reader remains, however often another releases')
  late.release()
  again.release()
  for (const other of others) other.release()
  assert.deepEqual(await tarballOf(version(pkgs[4])), pkgs[4].tgz, 'a place frees once its readers are done')
  await loaded(loadNpmPackageBody(version(pkgs[0])))
  assert.equal(downloadsOf(pkgs[0]), 1, 'its files kept a little while after')
  t.mock.timers.tick(60_000)
  await loaded(loadNpmPackageBody(version(pkgs[0])))
  assert.equal(downloadsOf(pkgs[0]), 2, 'and no longer')
})

test('a load its readers abandon keeps its place until its work is done', async t => {
  const pkgs = ['a', 'b', 'c', 'd', 'e'].map(name => empty(`abandoned-${name}`))
  registry(t, pkgs)
  const gate = Promise.withResolvers()
  intercept(t, () => gate.promise)
  const loads = pkgs.slice(0, 4).map(pkg => loadNpmTarball(versionOf(pkg)))
  for (const load of loads) load.release()
  await assert.rejects(loadNpmTarball(versionOf(pkgs[4])).result, /npm-busy/u)
  gate.resolve()
  await Promise.all(loads.map(load => load.result))
  assert.deepEqual(await tarballOf(versionOf(pkgs[4])), pkgs[4].tgz)
})

test('a tarball is read from the package\'s own path on the registry, bounded as it arrives and held to its sha512 and shasum', async t => {
  const pkg = packageOf('bounded', '1.0.0', { 'index.js': 'x' })
  const version = (dist = {}) => versionOf({ doc: { ...pkg.doc, dist: { ...pkg.doc.dist, ...dist } } })
  let answer = () => new Response(pkg.tgz), pulled = 0
  const calls = []
  t.mock.method(globalThis, 'fetch', (input, init) => { calls.push([String(input), new Headers(init.headers).get('authorization')]); return Promise.resolve(answer()) })
  assert.deepEqual(await tarballOf(version()), pkg.tgz)
  assert.deepEqual(calls, [[pkg.doc.dist.tarball, null]], 'a public tarball is asked for without credentials')
  // Sizes the document leaves out, or understates, bound nothing: the bytes do.
  answer = () => new Response(new ReadableStream({ pull(controller) { pulled++; controller.enqueue(new Uint8Array(1024 * 1024)) } }))
  await assert.rejects(tarballOf(version()), /package-too-large/u)
  assert.ok(pulled > MAX_TAR_BYTES / (1024 * 1024) && pulled < MAX_TAR_BYTES / (1024 * 1024) + 8, `stopped at the limit, after ${pulled} MiB`)
  answer = () => new Response('', { headers: { 'content-length': String(MAX_TAR_BYTES + 1) } })
  await assert.rejects(tarballOf(version()), /package-too-large/u, 'a declared length past it is refused unread')
  answer = () => new Response(gzipSync('other'))
  await assert.rejects(tarballOf(version()), /upstream-invalid/u, 'bytes the integrity does not name')
  answer = () => new Response(pkg.tgz)
  await assert.rejects(tarballOf(version({ shasum: createHash('sha1').update('other').digest('hex') })), /upstream-invalid/u,
    'bytes the integrity names, but not the shasum')
  assert.deepEqual(await tarballOf(version({ shasum: null })), pkg.tgz, 'held to the integrity alone where npm tells no shasum')
  calls.length = 0
  for (const dist of [{ tarball: 'https://example.com/bounded/-/bounded-1.0.0.tgz' }, { tarball: `${REGISTRY}/other/-/other-1.0.0.tgz` },
    { tarball: `${REGISTRY}/bounded/-/../../other.tgz` }, { integrity: 'sha1-abc=' }, { shasum: 'not-a-sha1' }, { shasum: pkg.doc.dist.shasum.toUpperCase() }]) {
    await assert.rejects(tarballOf(version(dist)), /upstream-invalid/u, JSON.stringify(dist))
  }
  assert.deepEqual(calls, [], 'nothing off the package\'s path is asked for')
})

test('tarballs are kept where bundle builds keep theirs, and served from there or npm\'s cache only when they match the sha512', async t => {
  const cache = await tempDir(t), npmCache = await tempDir(t)
  withEnv(t, 'npm_config_cache', npmCache)
  t.after(() => { setCacheDir(false); setNpmTarballCache(null) })
  const [kept, built, npm] = [packageOf('@kept/pkg', '1.0.0', { 'index.js': 'kept' }), packageOf('@built/pkg', '2.0.0', { 'index.js': 'built' }),
    packageOf('from-npm', '3.0.0', { 'index.js': 'npm' })]
  const calls = registry(t, [kept, built, npm])
  const downloads = () => calls.filter(call => call.url.includes('/-/')).length
  assert.deepEqual(await tarballOf(versionOf(kept)), kept.tgz)
  assert.equal(downloads(), 1, 'no cache set, nothing kept')
  setNpmTarballCache(cache)
  const file = join(cache, 'npm', 'tarballs', '@kept+pkg@1.0.0.tgz')
  assert.deepEqual(await tarballOf(versionOf(kept)), kept.tgz)
  assert.deepEqual(await readFile(file), kept.tgz, 'kept under upstream\'s name for it')
  assert.deepEqual(await tarballOf(versionOf(kept)), kept.tgz)
  assert.equal(downloads(), 2, 'then read from the cache')
  await writeFile(file, gzipSync('other'))
  assert.deepEqual(await tarballOf(versionOf(kept)), kept.tgz, 'bytes the integrity does not name are passed over')
  assert.equal(downloads(), 3)
  assert.deepEqual(await readFile(file), kept.tgz, 'and replaced')
  await truncate(file, MAX_TAR_BYTES + 1)
  assert.deepEqual(await tarballOf(versionOf(kept)), kept.tgz, 'as is a file past the tar stream\'s bound, unread')
  assert.equal(downloads(), 4)
  // What a bundle build fetched is read as it left it.
  setCacheDir(cache)
  await getTarball('@built/pkg', '2.0.0', { tarball: built.doc.dist.tarball, integrity: built.doc.dist.integrity })
  calls.length = 0
  assert.deepEqual(await tarballOf(versionOf(built)), built.tgz)
  // npm files a tarball by its sha512.
  const hex = sha512Hex(npm.doc)
  const content = join(npmCache, '_cacache', 'content-v2', 'sha512', hex.slice(0, 2), hex.slice(2, 4))
  await mkdir(content, { recursive: true })
  await writeFile(join(content, hex.slice(4)), npm.tgz)
  assert.deepEqual(await tarballOf(versionOf(npm)), npm.tgz)
  assert.equal(downloads(), 0, 'neither was downloaded')
  // A shasum the bytes kept don't match passes them over, as it does those downloaded.
  await assert.rejects(tarballOf(versionOf({ doc: { ...npm.doc, dist: { ...npm.doc.dist, shasum: createHash('sha1').update('other').digest('hex') } } })), /upstream-invalid/u)
  assert.equal(downloads(), 1)
  await assert.rejects(stat(join(cache, 'npm', 'tarballs', 'from-npm@3.0.0.tgz')), { code: 'ENOENT' }, 'and none is kept')
})

test('a package\'s whole document asked for at once is asked of npm once, each reader giving up on it alone', async t => {
  const calls = registry(t, [empty('whole-shared')])
  const asked = () => calls.filter(call => call.url === `${REGISTRY}/whole-shared`).length
  const [versions, packument] = await Promise.all([readNpmVersions('whole-shared', false, signal, { times: true }), readNpmPackument('whole-shared', false, signal)])
  assert.deepEqual([versions.versions, packument.name], [['1.0.0'], 'whole-shared'])
  assert.equal(asked(), 1)
  const gone = new AbortController()
  const left = readNpmPackument('whole-shared', false, gone.signal), stays = readNpmPackument('whole-shared', false, signal)
  gone.abort()
  await assert.rejects(left, { name: 'AbortError' })
  assert.equal((await stays).name, 'whole-shared', 'the other answered')
  assert.equal(asked(), 2)
  const alone = new AbortController()
  const abandoned = readNpmPackument('whole-shared', false, alone.signal)
  alone.abort()
  await assert.rejects(abandoned, { name: 'AbortError' })
  assert.equal((await readNpmPackument('whole-shared', false, signal)).name, 'whole-shared', 'one all its readers gave up on is asked afresh')
  assert.equal(asked(), 4)
})

test('registry documents read at once are held to a budget: four version lists, or their bytes in versions', async t => {
  const pkgs = ['a', 'b', 'c', 'd', 'e'].map(name => empty(`listed-${name}`))
  registry(t, pkgs)
  // The registry answers once released, holding the reads in flight meanwhile.
  const gate = Promise.withResolvers()
  intercept(t, () => gate.promise)
  const lists = pkgs.slice(0, 4).map(pkg => readNpmVersions(pkg.doc.name, false, signal))
  await assert.rejects(readNpmVersions('listed-e', false, signal), /npm-busy/u)
  await assert.rejects(readNpmVersion('listed-e', '1.0.0', false, signal), /npm-busy/u, 'version documents count among them')
  const store = npmVersionStore(openDb(t))
  await store.write('listed-e', '1.0.0', npmVersionFields(pkgs[4].doc))
  await assert.rejects(readNpmVersion('listed-e', '1.0.0', false, signal, store), /npm-busy/u, 'kept ones too')
  gate.resolve()
  assert.deepEqual((await Promise.all(lists)).map(list => list.versions), [['1.0.0'], ['1.0.0'], ['1.0.0'], ['1.0.0']])
  assert.equal((await readNpmVersion('listed-e', '1.0.0', false, signal)).version, '1.0.0', 'a read frees its bytes once done')
})

test('versions read together are read of those kept at once, others alone', async t => {
  const pkgs = ['1.0.0', '2.0.0', '3.0.0'].map(version => packageOf('together', version, { 'index.js': version }))
  const calls = registry(t, pkgs.slice(2))
  const db = openDb(t)
  const store = npmVersionStore(db)
  for (const { doc } of pkgs.slice(0, 2)) await store.write('together', doc.version, npmVersionFields(doc))
  const many = t.mock.method(db, 'getUpstreamCacheEntries'), one = t.mock.method(db, 'getUpstreamCacheEntry')
  const both = readTogether(store, [{ name: 'together', version: '1.0.0' }, { name: 'together', version: '2.0.0' }])
  const docs = await Promise.all(['1.0.0', '2.0.0'].map(version => readNpmVersion('together', version, false, signal, both)))
  assert.deepEqual(docs.map(doc => doc.dist.integrity), pkgs.slice(0, 2).map(({ doc }) => doc.dist.integrity))
  assert.deepEqual([many.mock.callCount(), one.mock.callCount(), calls.length], [1, 0, 0], 'one read of the database, none of npm')
  assert.equal((await readNpmVersion('together', '3.0.0', false, signal, both)).version, '3.0.0')
  assert.deepEqual([many.mock.callCount(), one.mock.callCount()], [1, 1], 'another read alone')
  assert.equal(readTogether(store, [{ name: 'together', version: '1.0.0' }, { name: 'together', version: 'latest' }]), store, 'a tag is no version kept')
})

// A disk cache for whole documents, set as the server sets it off Vercel.
async function documentCache(t) {
  const dir = await tempDir(t)
  setNpmDocumentCache(dir)
  t.after(() => { setNpmDocumentCache(null) })
  return dir
}

// npm's whole document of `name`, as `answer()` has it now ({ etag, doc }, a
// `status` it fails with, or null for none), answered 304 to its own ETag; each
// request noted with the ETag it gave and what was answered.
function wholeDocuments(t, name, answer) {
  const asked = []
  t.mock.method(globalThis, 'fetch', (input, init = {}) => {
    const headers = new Headers(init.headers)
    const given = headers.get('if-none-match'), now = answer(headers.get('authorization'))
    const status = String(input) !== `${REGISTRY}/${name}` || !now ? 404 : now.status ?? (given === now.etag ? 304 : 200)
    asked.push([given, status])
    return Promise.resolve(status === 200 ? Response.json(now.doc, { headers: { etag: now.etag } }) : new Response(null, { status }))
  })
  return asked
}
const wholeOf = ({ doc }) => ({ name: doc.name, versions: { [doc.version]: doc }, time: { [doc.version]: '2025-01-01T00:00:00.000Z' } })

test('off Vercel, a public package\'s whole document is kept on disk and asked for again with its ETag, read from npm only once changed', async t => {
  const dir = await documentCache(t)
  const listing = versions => ({ name: 'kept-doc', versions: Object.fromEntries(versions.map(v => [v, { name: 'kept-doc', version: v }])), time: { [versions[0]]: '2025-01-01T00:00:00.000Z' } })
  let now = { etag: 'W/"one"', doc: listing(['1.0.0']) }
  const asked = wholeDocuments(t, 'kept-doc', () => now)
  assert.deepEqual(await readNpmPackument('kept-doc', false, signal), now.doc)
  assert.deepEqual(await readNpmPackument('kept-doc', false, signal), now.doc, 'the kept one, npm answering 304')
  assert.deepEqual((await readNpmVersions('kept-doc', false, signal, { times: true })).versions, ['1.0.0'], 'the viewer\'s read of it kept alike')
  now = { etag: 'W/"two"', doc: listing(['1.0.0', '1.1.0']) }
  assert.deepEqual(await readNpmPackument('kept-doc', false, signal), now.doc, 'changed, read again')
  assert.deepEqual(await readNpmPackument('kept-doc', false, signal), now.doc)
  assert.deepEqual(asked, [[null, 200], ['W/"one"', 304], ['W/"one"', 304], ['W/"one"', 200], ['W/"two"', 304]])
  await readFile(join(dir, 'npm/packuments', 'kept-doc.json.gz'))
  now = null
  assert.equal(await readNpmPackument('kept-doc', false, signal), null)
  await assert.rejects(readFile(join(dir, 'npm/packuments', 'kept-doc.json.gz')), { code: 'ENOENT' }, 'one npm has none of no longer kept')
  setNpmDocumentCache(null)
  now = { etag: 'W/"three"', doc: listing(['2.0.0']) }
  await readNpmPackument('kept-doc', false, signal)
  await readNpmPackument('kept-doc', false, signal)
  assert.deepEqual(asked.slice(-2), [[null, 200], [null, 200]], 'on Vercel none kept, none asked conditionally')
})

// A version's document as npm answers it: what readNpmVersion and the viewer
// read of it, and what neither does.
const fullVersion = empty('kept-version', '1.2.3', {
  author: { name: 'Ada', email: 'ada@example.com' }, maintainers: [{ name: 'publisher-1', email: 'p@example.com' }], keywords: ['k'], bin: 'cli.js',
  homepage: 'https://github.com/org/repo/tree/main/packages/pkg#readme', bugs: { url: 'https://github.com/org/repo/issues' }, engines: { node: '>=20' },
  peerDependencies: { peer: '^2.0.0' }, optionalDependencies: { opt: '^3.0.0' }, hasInstallScript: true, types: 'index.d.ts', module: 'index.mjs', type: 'module',
  readme: 'x'.repeat(10_000), _id: 'kept-version@1.2.3', _nodeVersion: '22.0.0', devDependencies: { big: '^1.0.0' },
}).doc
fullVersion.dist = { ...fullVersion.dist, signatures: [{ keyid: 'k', sig: 's' }], attestations: { url: 'https://registry.npmjs.org/-/npm/v1/attestations/x', provenance: { predicateType: 'p' } } }

test('a version\'s document is kept of only the fields read of it, read alike', () => {
  const kept = npmVersionFields(fullVersion)
  assert.deepEqual(npmManifest(kept), npmManifest(fullVersion))
  for (const key of ['readme', '_id', '_nodeVersion', 'devDependencies']) assert.equal(key in kept, false, key)
  assert.deepEqual(kept.scripts, { postinstall: 'node setup.js' }, 'only the scripts npm runs installing it')
  assert.deepEqual(kept.dist, { tarball: fullVersion.dist.tarball, integrity: fullVersion.dist.integrity, shasum: fullVersion.dist.shasum, unpackedSize: 100, fileCount: 2,
    attestations: { provenance: {} } })
  assert.ok(JSON.stringify(kept).length < JSON.stringify(fullVersion).length / 5)
})

test('with a store, a public version\'s document is kept and read from it, never asked of npm again; a private one, and a dist-tag, asked each time', async t => {
  withToken(t)
  const store = npmVersionStore(openDb(t))
  const secret = empty('@team/secret')
  const calls = registry(t, [{ doc: fullVersion }, { ...secret, private: true }])
  const fresh = await readNpmVersion('kept-version', '1.2.3', false, signal, store)
  assert.deepEqual(await readNpmVersion('kept-version', '1.2.3', false, signal), fresh, 'as read without a store')
  const asked = calls.length
  assert.deepEqual(await readNpmVersion('kept-version', '1.2.3', false, signal, store), fresh)
  assert.equal(calls.length, asked, 'read from the store')
  assert.equal((await store.read('kept-version', '1.2.3')).readme, undefined)
  await readNpmVersion('kept-version', 'latest', false, signal, store)
  assert.equal(calls.length, asked + 1, 'a dist-tag asked of npm')
  assert.equal((await readNpmVersion('@team/secret', '1.0.0', true, signal, store)).private, true)
  assert.equal(await store.read('@team/secret', '1.0.0'), null, 'one only the token reads not kept')
})

test('a kept version is asked of npm again a day on, as npm lets a scoped package be made private, or a version deprecated', async t => {
  withToken(t)
  const store = npmVersionStore(openDb(t))
  const scoped = empty('@org/turned')
  let secret = false
  const calls = registry(t, [{ ...scoped, get private() { return secret } }])
  assert.equal((await readNpmVersion('@org/turned', '1.0.0', true, signal, store)).private, false)
  const asked = calls.length
  await readNpmVersion('@org/turned', '1.0.0', true, signal, store)
  assert.equal(calls.length, asked, 'kept within the day')
  secret = true
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 25 * HOUR })
  assert.equal((await readNpmVersion('@org/turned', '1.0.0', true, signal, store)).private, true, 'asked again, and private now')
  assert.ok(calls.length > asked)
})

test('a version kept with no shasum, as none was before one was kept, is asked of npm again, and kept with it', async t => {
  const store = npmVersionStore(openDb(t))
  const pkg = empty('kept-unhashed')
  const calls = registry(t, [pkg])
  const { shasum, ...dist } = pkg.doc.dist
  await store.write('kept-unhashed', '1.0.0', npmVersionFields({ ...pkg.doc, dist }))
  assert.equal((await readNpmVersion('kept-unhashed', '1.0.0', false, signal, store)).dist.shasum, shasum)
  assert.equal(calls.length, 1, 'asked of npm')
  assert.equal((await store.read('kept-unhashed', '1.0.0')).json.dist.shasum, shasum, 'and kept with its shasum')
  assert.equal((await readNpmVersion('kept-unhashed', '1.0.0', false, signal, store)).dist.shasum, shasum)
  assert.equal(calls.length, 1, 'then read of the store')
})

test('an unscoped version deprecated after it was kept shows its deprecation a day on', async t => {
  const store = npmVersionStore(openDb(t))
  const pkg = empty('deprecated-later')
  registry(t, [pkg])
  assert.equal((await readNpmVersion('deprecated-later', '1.0.0', false, signal, store)).manifest.deprecated, undefined)
  pkg.doc.deprecated = 'use deprecated-now'
  assert.equal((await readNpmVersion('deprecated-later', '1.0.0', false, signal, store)).manifest.deprecated, undefined, 'kept within the day')
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 25 * HOUR })
  assert.equal((await readNpmVersion('deprecated-later', '1.0.0', false, signal, store)).manifest.deprecated, 'use deprecated-now')
})

test('a store removes its rows kept longer than they count as it writes, at most once an hour', async t => {
  const db = openDb(t)
  const store = npmVersionStore(db)
  const now = Date.now()
  await db.setUpstreamCacheEntry('npm/version-documents/stale', '{}', now - DAY - 1)
  await db.setUpstreamCacheEntry('npm/version-documents/fresh', '{}', now - 1)
  await db.setUpstreamCacheEntry('repository-risk/lines/other', '{}', now - DAY - 1)
  const left = () => db.getUpstreamCacheEntries(['npm/version-documents/stale', 'npm/version-documents/fresh', 'repository-risk/lines/other']).then(rows => [...rows.keys()].toSorted())
  await store.write('pruning', '1.0.0', { name: 'pruning', version: '1.0.0' })
  assert.deepEqual(await left(), ['npm/version-documents/fresh', 'repository-risk/lines/other'], 'its own kind\'s, older than a day')
  await db.setUpstreamCacheEntry('npm/version-documents/stale', '{}', now - DAY - 1)
  await store.write('pruning', '1.0.1', { name: 'pruning', version: '1.0.1' })
  assert.ok((await left()).includes('npm/version-documents/stale'), 'not again within the hour')
  t.mock.timers.enable({ apis: ['Date'], now: now + 61 * 60_000 })
  await npmVersionStore(db).write('pruning', '1.0.2', { name: 'pruning', version: '1.0.2' })
  assert.ok(!(await left()).includes('npm/version-documents/stale'), 'again an hour on, whatever store of the database writes')
})

test('a private package\'s whole document, read with the server\'s token, is never kept', async t => {
  withToken(t)
  const dir = await documentCache(t)
  const doc = { name: '@team/secret', versions: { '1.0.0': {} } }
  const asked = wholeDocuments(t, '@team/secret', auth => auth === 'Bearer server-token' ? { etag: 'W/"private"', doc } : null)
  assert.deepEqual(await readNpmPackument('@team/secret', true, signal), doc)
  assert.deepEqual(await readNpmPackument('@team/secret', true, signal), doc)
  assert.deepEqual(asked, [[null, 404], [null, 200], [null, 404], [null, 200]], 'asked anonymously, then with the token, never with an ETag')
  await assert.rejects(readFile(join(dir, 'npm/packuments', '@team+secret.json.gz')), { code: 'ENOENT' })
  assert.equal(await readNpmTaggedPackument('@team/secret', true, signal, { etag: 'W/"private"' }), 'unchanged', 'but with the one risk keeps')
  assert.deepEqual(asked.slice(-2), [['W/"private"', 404], ['W/"private"', 304]])
})

test('a scan past the hour asks npm only whether its package\'s document changed, by the ETag risk keeps, and reads no files\' stamps', async t => {
  const pkg = packageOf('scan-tagged', '1.0.0', { 'package.json': '{}', 'index.js': 'eval(x)\n' }, { dependencies: {} })
  const asked = wholeDocuments(t, 'scan-tagged', () => ({ etag: 'W/"one"', doc: wholeOf(pkg) }))
  intercept(t, url => url === pkg.doc.dist.tarball ? new Response(pkg.tgz) : uncounted(url))
  const db = openDb(t)
  const scan = () => npmRisk(versionOf(pkg), 'pick', { ...ASSESSED, db, spare: true })
  const first = await scan()
  assert.deepEqual([first.findings.some(({ id }) => id === 'held-runs-code'), first.files], [true, {}])
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 2 * HOUR })
  assert.deepEqual((await scan()).findings, first.findings)
  assert.deepEqual(asked, [[null, 200], ['W/"one"', 304]])
})

test('a package npm says is unchanged is assessed again of what is kept alone, as a scan would; one changed, gone, of another integrity or whose downloads are past their week left to it', async t => {
  const pkg = packageOf('scan-kept', '1.0.0', { 'package.json': '{}', 'index.js': 'eval(x)\n' }, { dependencies: {}, repository: 'github:org/kept' })
  let now = { etag: 'W/"one"' }
  const documents = wholeDocuments(t, 'scan-kept', () => ({ doc: wholeOf(pkg), ...now }))
  const asked = intercept(t, url => url === pkg.doc.dist.tarball ? new Response(pkg.tgz) : uncounted(url))
  // The addresses asked for since last told, and how the document among them was.
  const since = () => [asked.splice(0), documents.splice(0)]
  const db = openDb(t), start = Date.now()
  const scan = more => npmRisk(versionOf(pkg), 'pick', { ...ASSESSED, db, spare: true, ...more })
  const asKept = (options = {}, version = '1.0.0') => npmRiskAsKept('scan-kept', version, { db, teamScoped: false, signal, ...options })
  assert.equal(await asKept(), null, 'none kept of it')
  assert.deepEqual(since(), [[], []], 'npm asked nothing')
  await scan()
  t.mock.timers.enable({ apis: ['Date'], now: start + 2 * HOUR })
  assert.equal(await asKept({ integrity: `sha512-${'A'.repeat(86)}==` }), null, 'a mirror\'s copy that isn\'t npm\'s')
  assert.equal(await asKept({}, '2.0.0'), null, 'a version not assessed before')
  since()
  const kept = await asKept({ integrity: pkg.doc.dist.integrity })
  assert.deepEqual(since(), [[`${REGISTRY}/scan-kept`], [['W/"one"', 304]]], 'npm asked only whether its document changed')
  assert.ok(kept.findings.some(({ id }) => id === 'held-runs-code'))
  assert.deepEqual(kept, await scan(), 'told as a scan tells it')
  const own = await asKept({ teamScoped: true })
  assert.deepEqual(own, await scan({ teamScoped: true }), 'and of a team\'s own')
  assert.deepEqual(await npmKeptRepositories(['scan-kept@1.0.0', 'scan-kept@2.0.0'], { db }), new Map([['scan-kept@1.0.0', 'org/kept']]))

  t.mock.timers.setTime(start + 4 * HOUR)
  since()
  for (const answer of [{ status: 404 }, { status: 401 }, { etag: 'W/"two"' }]) {
    now = answer
    assert.equal(await asKept(), null, `answered ${answer.status ?? 'another'}`)
    assert.deepEqual(since(), [[`${REGISTRY}/scan-kept`], [['W/"one"', answer.status ?? 200]]], `answered ${answer.status ?? 'another'}`)
  }
  now = { status: 503 }
  await assert.rejects(asKept(), { message: 'upstream-unavailable' }, 'npm failing told apart')
  now = { etag: 'W/"one"' }
  assert.ok(await asKept(), 'and none the worse once it answers')
  t.mock.timers.setTime(start + 9 * DAY)
  since()
  assert.equal(await asKept(), null, 'its downloads to be asked again')
  assert.ok(!asked.some(url => url.startsWith(DOWNLOADS)), 'by what readies them')
})

test('a package\'s first version was published when the earliest time its whole document lists says, one since unpublished among them', async t => {
  // As plain-crypto-js's, once npm took it down: its placeholder listed,
  // npm's `created` the placeholder's, the versions it replaced timed still.
  registry(t, [{ ...empty('taken-down', '0.0.1-security'), time: { created: '2026-03-31T04:26:32.907Z', modified: '2026-03-31T04:26:33.055Z',
    '4.2.0': '2026-03-30T05:57:32.867Z', '4.2.1': '2026-03-30T23:59:12.278Z', '0.0.1-security': '2026-03-31T03:25:11.636Z', unpublished: { time: '2026-03-31T03:25:11.636Z' } } }])
  const list = await readNpmVersions('taken-down', false, signal, { times: true })
  assert.equal(list.created, '2026-03-30T05:57:32.867Z')
  assert.deepEqual(list.times, { '0.0.1-security': '2026-03-31T03:25:11.636Z' }, 'times only for the versions it lists')
  assert.equal((await readNpmVersions('taken-down', false, signal)).created, undefined, 'none from the abbreviated document')
})

test('a public version\'s publish time is kept in the database once its whole document says it, read of the database once', async t => {
  const db = openDb(t)
  const calls = [], kept = npmPublishTimeStore(db)
  const store = { read: (...args) => { calls.push('read'); return kept.read(...args) }, write: (...args) => { calls.push('write'); return kept.write(...args) } }
  registry(t, [empty('timed')])
  const doc = { name: 'timed', version: '1.0.0', private: false }
  assert.equal(await npmPublishTime(doc, store).read(), null, 'none before its whole document is read')
  await npmPublishTime(doc, store).keep()
  assert.deepEqual(calls, ['read', 'read'], 'read at once, nothing kept where nothing is noted')
  calls.length = 0
  const late = npmPublishTime(doc, store)
  await readNpmVersions('timed', false, signal, { times: true })
  assert.equal(await late.read(), '2025-01-01T00:00:00.000Z', 'noted here once the database had none, by a whole document read meanwhile')
  await late.keep()
  assert.deepEqual(calls, ['read', 'write'], 'the database read once, and kept where it had none')
  assert.equal(await kept.read('timed', '1.0.0'), '2025-01-01T00:00:00.000Z')
  calls.length = 0
  const again = npmPublishTime(doc, store)
  await again.keep()
  await again.read()
  assert.deepEqual(calls, ['read'], 'read once, nothing written where it is kept')
  await kept.write('elsewhere', '2.0.0', '2024-06-01T00:00:00.000Z')
  assert.equal(await npmPublishTime({ name: 'elsewhere', version: '2.0.0', private: false }, store).read(), '2024-06-01T00:00:00.000Z', 'as another instance kept it')
  calls.length = 0
  assert.equal(await npmPublishTime({ name: 'elsewhere', version: '2.0.0', private: true }, store).read(), null, 'a private version\'s never read of the database')
  const secret = npmPublishTime({ ...doc, private: true }, store)
  assert.equal(await secret.read(), '2025-01-01T00:00:00.000Z', 'but as noted here')
  await secret.keep()
  assert.deepEqual(calls, [], 'nor kept there')
})

test('a public version opened on an instance that never read its time carries the one the database keeps', async t => {
  const h = await setup(t)
  withToken(t)
  // Their whole documents list no time for the version.
  registry(t, [{ ...empty('kept-when'), time: { '1.0.0': 'unknown' } },
    { ...empty('@team/kept-when'), private: true, time: { '1.0.0': 'unknown' } }])
  const store = npmPublishTimeStore(h.db)
  await store.write('kept-when', '1.0.0', '2024-06-01T00:00:00.000Z')
  await store.write('@team/kept-when', '1.0.0', '2024-06-01T00:00:00.000Z')
  assert.equal((await h.json(packagePath('kept-when', '1.0.0'))).published, '2024-06-01T00:00:00.000Z')
  const secret = await h.json(packagePath('@team/kept-when', '1.0.0'), 'admin')
  assert.deepEqual([secret.private, secret.published], [true, null], 'a private version\'s never read of it')
})

test('a version\'s time its whole document notes while its tarball is read comes with it, the database having none', async t => {
  const h = await setup(t)
  const pkg = empty('noted-late')
  registry(t, [pkg])
  // Its tarball answered once the whole document read beside it has noted
  // the time, the database long since read.
  intercept(t, async url => {
    if (url === pkg.doc.dist.tarball) await until(async () => await npmPublishTime({ name: 'noted-late', version: '1.0.0', private: false }).read() !== null)
  })
  assert.equal((await h.json(packagePath('noted-late', '1.0.0'))).published, '2025-01-01T00:00:00.000Z')
})

test('a read no reader waits on leaves room for two version lists of readers\' own', async t => {
  const pkgs = ['a', 'b', 'c'].map(name => empty(`spare-${name}`))
  registry(t, pkgs)
  const gate = Promise.withResolvers()
  intercept(t, () => gate.promise)
  const lists = [readNpmVersions('spare-a', false, signal), readNpmVersions('spare-b', false, signal, { spare: true })]
  await assert.rejects(readNpmVersions('spare-c', false, signal, { spare: true }), /npm-busy/u, 'two in flight leave room for two more, not three')
  lists.push(readNpmVersions('spare-c', false, signal))
  gate.resolve()
  assert.deepEqual((await Promise.all(lists)).map(list => list.name), ['spare-a', 'spare-b', 'spare-c'])
})

// npm's downloads API, GitHub, OSV, Socket and npm's bulk advisories, beside
// the registry `registry` mocks; what each was asked, with its credentials.
// `osvHits` are the ids OSV has of a `name@version`, `osv` its records of ids.
function insights(t, { downloads = {}, repos = {}, advisories = {}, repoAdvisories = {}, osv = {}, osvHits = {}, socket = {}, badges = {}, provenance = {} }) {
  const asked = []
  // Each by what it is asked for, that said by the end of its URL.
  const sources = [
    ['osv', /^https:\/\/api\.osv\.dev\/v1\/vulns\/(.+)$/u, id => osv[id] && { id, ...typeof osv[id] === 'string' ? { details: osv[id] } : osv[id] }],
    ['provenance', /^https:\/\/registry\.npmjs\.org\/-\/npm\/v1\/attestations\/(.+)$/u, id => provenance[id]],
    ['badge', /^https:\/\/badge\.socket\.dev\/npm\/package\/(.+)$/u, id => badges[id] instanceof Response ? badges[id]
      : new Response(`<svg role="img" aria-label="Socket: ${badges[id] ?? 'not found'}"><title>Socket: ${badges[id] ?? 'not found'}</title></svg>`,
        { status: badges[id] === undefined ? 404 : 200, headers: { 'content-type': 'image/svg+xml' } })],
    ['socket', /^https:\/\/firewall-api\.socket\.dev\/purl\/(.+)$/u, id => new Response(socket[id] ? `${JSON.stringify(socket[id])}\n` : '',
      { status: socket[id] ? 200 : 500, headers: { 'content-type': 'application/x-ndjson' } })],
    ['repository', /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)\/security-advisories\?/u, repo => repoAdvisories[repo] ?? []],
    ['downloads', /^https:\/\/api\.npmjs\.org\/downloads\/range\/(.+)$/u, id => downloads[id]],
    ['pulls', /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/?]+)\/pulls\?state=open&per_page=1$/u, repo => {
      const pulls = repos[repo]?.pulls
      return pulls === undefined ? null : Response.json(pulls > 0 ? [{}] : [],
        { headers: pulls > 1 ? { link: `<https://api.github.com/repositories/1/pulls?state=open&per_page=1&page=${pulls}>; rel="last"` } : {} })
    }],
    // A repository by its name, or by its id, where GitHub redirects one
    // renamed or transferred (`location`, with a 301 or its `status`); public
    // unless it says.
    ['github', /^https:\/\/api\.github\.com\/(?:repos\/)?([^/]+\/[^/?]+)$/u, repo => {
      const [name, answer] = Object.entries(repos).find(([known, { id }]) => repo === known || repo === `repositories/${id}`) ?? []
      if (answer?.location) return Response.json({ message: 'Moved', url: answer.location }, { status: answer.status ?? 301, headers: { location: answer.location } })
      return answer && { full_name: name, private: false, visibility: 'public', ...answer }
    }],
  ]
  intercept(t, (url, init) => {
    const auth = new Headers(init.headers).get('authorization')
    if (url === OSV) {
      return { results: JSON.parse(init.body).queries.map(({ package: { name }, version }) => {
        const ids = osvHits[`${name}@${version}`]
        return ids ? { vulns: ids.map(id => ({ id })) } : {}
      }) }
    }
    if (url === ADVISORIES) {
      const names = Object.keys(JSON.parse(init.body))
      asked.push(['advisories', names, auth])
      return Object.fromEntries(names.map(name => [name, advisories[name] ?? []]))
    }
    for (const [what, pattern, answer] of sources) {
      const [, id] = pattern.exec(url) ?? []
      if (id === undefined) continue
      asked.push([what, decodeURIComponent(id), auth])
      return answer(decodeURIComponent(id)) ?? Response.json({ message: 'Not Found' }, { status: 404 })
    }
    return null
  })
  return asked
}
const askedOf = (asked, ...kinds) => asked.filter(([what]) => kinds.includes(what))
// An advisory as npm's audit has it; as the repository that publishes it does,
// `affecting` packages; and one of npm's as our server tells it.
const npmAdvisory = (ghsa, more = {}) => ({ id: 1, url: `https://github.com/advisories/${ghsa}`, title: 'Reviewed', severity: 'low', vulnerable_versions: '*', cwe: [], ...more })
const affecting = (name, range, more = {}) => ({ package: { ecosystem: 'npm', name }, vulnerable_version_range: range, ...more })
const repoAdvisory = (ghsa, vulnerabilities, more = {}) => ({ ghsa_id: ghsa, state: 'published', summary: 'Unreviewed', severity: 'high', cwe_ids: [], vulnerabilities, ...more })
const toldOf = (ghsa, more) => ({ id: ghsa, source: 'registry', ghsa, url: `https://github.com/advisories/${ghsa}`, ...more })
const rateLimited = () => Response.json({ message: 'API rate limit exceeded' }, { status: 403, headers: { 'x-ratelimit-remaining': '0' } })
// Every request for `failed` answered `status` from here on.
const failing = (t, failed, status) => intercept(t, url => url === failed ? Response.json({ message: 'unavailable' }, { status }) : null)

test('a package\'s figures: its downloads, and its public repository\'s, asked without credentials', async t => {
  const h = await setup(t)
  withToken(t)
  const calls = registry(t, [empty('@pub/figures', '1.0.0', ofRepo('org/figures'))])
  const asked = insights(t, {
    downloads: { 'last-year/@pub/figures': dailyDownloads('@pub/figures', { '2026-01-01': 5, '2026-01-03': 7, '2026-01-04': 9 }) },
    repos: { 'org/figures': { stargazers_count: 1200, forks_count: 30, open_issues_count: 4, archived: false, pushed_at: '2026-09-01T00:00:00Z', pulls: 3 } },
  })
  const res = await h.send('/api/npm/stats?name=%40pub%2Ffigures')
  assert.equal(res.status, 200)
  assert.deepEqual(res.json(), {
    name: '@pub/figures',
    downloads: { start: '2026-01-01', end: '2026-01-04', days: [5, 0, 7, 9] },
    github: { repo: 'org/figures', stars: 1200, forks: 30, openIssues: 4, openPulls: 3, archived: false, pushedAt: '2026-09-01T00:00:00Z' },
  }, 'a day npm leaves out counts none')
  assert.deepEqual(asked, [['downloads', 'last-year/@pub/figures', null], ['github', 'org/figures', null], ['pulls', 'org/figures', null]])
  // Kept an hour; the access check is not.
  calls.length = 0
  assert.equal((await h.send('/api/npm/stats?name=%40pub%2Ffigures')).status, 200)
  assert.equal(asked.length, 3, 'figures are kept')
  assert.deepEqual(calls.map(call => [call.url, call.auth]), [[`${REGISTRY}/@pub/figures/latest`, null]], 'the registry is asked again, anonymously')
})

test('a year of downloads reaches back to the first of the month it starts in, so that month is whole', async t => {
  const h = await setup(t)
  registry(t, [empty('monthly'), empty('half-month')])
  const year = name => dailyDownloads(name, { '2026-01-03': 3, '2026-01-04': 4, '2026-01-05': 5 })
  const asked = insights(t, { downloads: { 'last-year/monthly': year('monthly'), 'last-year/half-month': year('half-month'),
    '2026-01-01:2026-01-02/monthly': dailyDownloads('monthly', { '2026-01-01': 1, '2026-01-02': 2 }) } })
  assert.deepEqual((await h.json('/api/npm/stats?name=monthly')).downloads, { start: '2026-01-01', end: '2026-01-05', days: [1, 2, 3, 4, 5] })
  assert.deepEqual((await h.json('/api/npm/stats?name=half-month')).downloads, { start: '2026-01-03', end: '2026-01-05', days: [3, 4, 5] },
    'without the days before it, the year as npm has it')
  assert.deepEqual(askedOf(asked, 'downloads').map(([, name]) => name),
    ['last-year/monthly', '2026-01-01:2026-01-02/monthly', 'last-year/half-month', '2026-01-01:2026-01-02/half-month'])
})

test('a private repository, or a package npm has no downloads for, has no figures', async t => {
  const h = await setup(t)
  registry(t, [empty('quiet-figures', '1.0.0', ofRepo('org/hidden')), empty('internal-figures', '1.0.0', ofRepo('org/internal'))])
  insights(t, { repos: {
    'org/hidden': { private: true, visibility: 'private', stargazers_count: 9 },
    'org/internal': { visibility: 'internal', stargazers_count: 9 },
  } })
  assert.deepEqual(await h.json('/api/npm/stats?name=quiet-figures'), { name: 'quiet-figures', downloads: null, github: null })
  assert.equal((await h.json('/api/npm/stats?name=internal-figures')).github, null, 'an internal repository answers private: false, and is no more public')
})

test('advisories cover every published version, each naming the versions it affects', async t => {
  const h = await setup(t)
  registry(t, [{ ...empty('advised', '1.2.0'), versions: ['1.0.0', '1.1.0', '1.2.0'] }])
  const asked = insights(t, { repos: { 'org/repo': {} }, advisories: { advised: [
    npmAdvisory('GHSA-aaaa-bbbb-cccc', { title: 'Prototype pollution', severity: 'high', vulnerable_versions: '<1.1.0', cwe: ['CWE-1321'], cvss: { score: 7.5, vectorString: 'CVSS:3.1/AV:N' } }),
    npmAdvisory('GHSA-dddd-eeee-ffff', { id: 2, title: 'ReDoS', severity: 'moderate', vulnerable_versions: '>=1.1.0 <1.3.0', cvss: { score: 0 } }),
  ] } })
  const res = await h.send('/api/npm/advisories?name=advised')
  assert.equal(res.status, 200)
  const body = res.json()
  assert.deepEqual(body.versions, ['1.2.0', '1.1.0', '1.0.0'], 'newest first, as the version list has them')
  assert.deepEqual(body.advisories, [
    toldOf('GHSA-aaaa-bbbb-cccc', { title: 'Prototype pollution', severity: 'high', cvss: 7.5, cwe: ['CWE-1321'], range: '<1.1.0', affected: [2] }),
    toldOf('GHSA-dddd-eeee-ffff', { title: 'ReDoS', severity: 'moderate', cwe: [], range: '>=1.1.0 <1.3.0', affected: [0, 1] }),
  ])
  assert.equal(body.repository, true)
  assert.deepEqual(asked.filter(([what]) => what !== 'pulls'), [['github', 'org/repo', null], ['advisories', ['advised'], null],
    ['osv', 'GHSA-aaaa-bbbb-cccc', null], ['osv', 'GHSA-dddd-eeee-ffff', null], ['repository', 'org/repo', null]],
    'its repository found public first; every version asked at once, then each advisory\'s text, without credentials')
})

test('an advisory npm answers once a range it covers is one row, its ranges, versions and CWEs together', async t => {
  const h = await setup(t)
  registry(t, [{ ...empty('ranged', '4.5.0'), versions: ['3.10.0', '4.0.0', '4.4.0', '4.5.0'] }])
  insights(t, { advisories: { ranged: [
    npmAdvisory('GHSA-gpvr-g6gh-9mc2', { title: 'No charset', severity: 'moderate', vulnerable_versions: '>=4.0.0 <4.5.0', cwe: ['CWE-79'], cvss: { score: 6.1 } }),
    npmAdvisory('GHSA-gpvr-g6gh-9mc2', { id: 2, title: 'No charset', severity: 'moderate', vulnerable_versions: '<3.11.0', cwe: ['CWE-79', 'CWE-20'], cvss: { score: 0 } }),
  ] } })
  const body = await h.json('/api/npm/advisories?name=ranged')
  assert.deepEqual(body.advisories, [toldOf('GHSA-gpvr-g6gh-9mc2', { title: 'No charset', severity: 'moderate', cvss: 6.1, cwe: ['CWE-79', 'CWE-20'],
    range: '>=4.0.0 <4.5.0 || <3.11.0', affected: [1, 2, 3] })])
})

test('an advisory OSV\'s record covers beyond npm\'s range for it is still one row, npm\'s, with the versions either covers', async t => {
  const h = await setup(t)
  registry(t, [{ ...empty('hermes-like', '0.5.2'), versions: ['0.4.3', '0.5.0', '0.5.2'] }])
  // As hermes-engine's: npm's range ends at the last version known affected,
  // OSV's record of the same GHSA at the one fixed.
  const asked = insights(t, {
    advisories: { 'hermes-like': [npmAdvisory('GHSA-f5x2-xv93-4p23', { title: 'Type confusion', severity: 'critical',
      vulnerable_versions: '<=0.4.3', cwe: ['CWE-843'], cvss: { score: 9.8 } })] },
    osvHits: { 'hermes-like@0.4.3': ['GHSA-f5x2-xv93-4p23'], 'hermes-like@0.5.0': ['GHSA-f5x2-xv93-4p23'] },
    osv: { 'GHSA-f5x2-xv93-4p23': 'Prior to commit fe52854.' },
  })
  const body = await h.json('/api/npm/advisories?name=hermes-like')
  assert.deepEqual(body.versions, ['0.5.2', '0.5.0', '0.4.3'])
  assert.deepEqual(body.advisories, [toldOf('GHSA-f5x2-xv93-4p23', { title: 'Type confusion', severity: 'critical', cvss: 9.8, cwe: ['CWE-843'],
    range: '<=0.4.3', details: 'Prior to commit fe52854.', affected: [1, 2] })])
  assert.deepEqual(askedOf(asked, 'osv'), [['osv', 'GHSA-f5x2-xv93-4p23', null]], 'its record read once')
})

test('an advisory of npm\'s an OSV record of malware names is told of malware, as upstream tells it, whatever its title and CWEs', async t => {
  const h = await setup(t)
  registry(t, [{ ...empty('nx-like', '21.5.0'), versions: ['21.4.0', '21.5.0'] }])
  // As nx's: npm's advisory names no malware, OSV's MAL- record names it.
  insights(t, {
    advisories: { 'nx-like': [npmAdvisory('GHSA-cxm3-wv7p-598c', { title: 'Malicious versions of nx-like', severity: 'critical', vulnerable_versions: '=21.5.0' })] },
    osvHits: { 'nx-like@21.5.0': ['MAL-2025-41443'] },
    osv: { 'MAL-2025-41443': { summary: 'Malicious code in nx-like (npm)', aliases: ['GHSA-cxm3-wv7p-598c'] } },
  })
  const body = await h.json('/api/npm/advisories?name=nx-like')
  assert.deepEqual(body.advisories.map(({ id, malware, affected }) => ({ id, malware, affected })), [{ id: 'GHSA-cxm3-wv7p-598c', malware: true, affected: [0] }])
})

test('advisories its repository publishes on GitHub join npm\'s, its listing kept as bundle advisories keep it', async t => {
  const h = await setup(t)
  registry(t, [{ ...empty('repo-advised', '1.2.0', ofRepo('org/advised')), versions: ['1.0.0', '1.1.0', '1.2.0'] }])
  const unreviewed = (ghsa, name, range) => repoAdvisory(ghsa, [affecting(name, range)], { summary: `Unreviewed ${ghsa}`, severity: 'medium', cwe_ids: ['CWE-79'] })
  const asked = insights(t, {
    repos: { 'org/advised': {} },
    advisories: { 'repo-advised': [npmAdvisory('GHSA-aaaa-bbbb-cccc', { severity: 'high', vulnerable_versions: '<1.1.0' })] },
    repoAdvisories: { 'org/advised': [
      unreviewed('GHSA-gggg-hhhh-jjjj', 'repo-advised', '< 1.2.0'), unreviewed('GHSA-kkkk-mmmm-pppp', 'other-package', '< 9.0.0'),
      // Already reviewed into npm's for the versions npm reports it on.
      unreviewed('GHSA-aaaa-bbbb-cccc', 'repo-advised', '< 1.1.0'),
    ] },
  })
  const body = await h.json('/api/npm/advisories?name=repo-advised')
  assert.deepEqual(body.advisories, [
    toldOf('GHSA-aaaa-bbbb-cccc', { title: 'Reviewed', severity: 'high', cwe: ['CWE-79'], range: '<1.1.0', affected: [2] }),
    toldOf('GHSA-gggg-hhhh-jjjj', { source: 'repository', url: 'https://github.com/org/advised/security/advisories/GHSA-gggg-hhhh-jjjj', title: 'Unreviewed GHSA-gggg-hhhh-jjjj',
      severity: 'moderate', cwe: ['CWE-79'], range: '< 1.2.0', affected: [1, 2] }),
  ], 'only those naming the package, and only versions npm does not report under the same GHSA, whose CWEs its record gives npm\'s')
  assert.equal(body.repository, true)
  assert.deepEqual(askedOf(asked, 'repository'), [['repository', 'org/advised', null]])
  assert.ok(await h.db.getUpstreamCacheEntry('github/advisories/org/advised'), 'the listing is kept where bundle advisories keep it')
})

test('an advisory its repository rates worse for versions beyond npm\'s range is one row, as the worse of the two', async t => {
  const h = await setup(t)
  registry(t, [{ ...empty('rated-advised', '1.2.0', ofRepo('org/rated')), versions: ['1.0.0', '1.1.0', '1.2.0'] }])
  insights(t, {
    repos: { 'org/rated': {} },
    advisories: { 'rated-advised': [npmAdvisory('GHSA-aaaa-bbbb-cccc', { severity: 'moderate', vulnerable_versions: '<1.1.0', cvss: { score: 5.3 } })] },
    repoAdvisories: { 'org/rated': [repoAdvisory('GHSA-aaaa-bbbb-cccc', [affecting('rated-advised', '< 1.2.0')], { severity: 'critical' })] },
  })
  const body = await h.json('/api/npm/advisories?name=rated-advised')
  // 1.1.0 is the repository's alone, critical by it: the row says so.
  assert.deepEqual(body.advisories, [toldOf('GHSA-aaaa-bbbb-cccc', { title: 'Reviewed', severity: 'critical', cvss: 5.3, cwe: [], range: '<1.1.0 || < 1.2.0', affected: [1, 2] })])
})

test('advisories carry their text where their source has one: OSV\'s record of npm\'s, the repository\'s own', async t => {
  const h = await setup(t)
  registry(t, [{ ...empty('texted', '1.1.0', ofRepo('org/texted')), versions: ['1.0.0', '1.1.0'] }])
  const asked = insights(t, {
    repos: { 'org/texted': {} },
    advisories: { texted: [
      npmAdvisory('GHSA-aaaa-bbbb-cccc', { title: 'Described', severity: 'high', vulnerable_versions: '<1.1.0' }),
      npmAdvisory('GHSA-dddd-eeee-ffff', { id: 2, title: 'Undescribed', vulnerable_versions: '<1.1.0' }),
    ] },
    osv: { 'GHSA-aaaa-bbbb-cccc': '## Impact\n\nPrototype pollution.' },
    repoAdvisories: { 'org/texted': [repoAdvisory('GHSA-gggg-hhhh-jjjj', [affecting('texted', '< 1.2.0')], { description: 'Found in `parse`.', severity: 'low' })] },
  })
  const { advisories } = await h.json('/api/npm/advisories?name=texted')
  assert.deepEqual(advisories.map(({ id, details }) => [id, details]), [
    ['GHSA-aaaa-bbbb-cccc', '## Impact\n\nPrototype pollution.'], ['GHSA-dddd-eeee-ffff', undefined], ['GHSA-gggg-hhhh-jjjj', 'Found in `parse`.'],
  ], 'none where OSV has no record')
  assert.ok(askedOf(asked, 'osv').every(([, , auth]) => auth === null), 'OSV asked without credentials')
})

test('Socket\'s scores and alerts for a public version, the file each names as the package has it', async t => {
  const h = await setup(t)
  withToken(t)
  registry(t, [empty('scored'), empty('@pub/scored', '2.0.0'), empty('unseen'), empty('capped')])
  const score = { overall: 0.5, supplyChain: 0.25, vulnerability: 1, quality: 0.86, maintenance: 0.8, license: 1 }
  const asked = insights(t, { badges: { 'scored/1.0.0': 26, '@pub/scored/2.0.0': 10, 'capped/1.0.0': 40 }, socket: {
    'pkg:npm/scored@1.0.0': { id: '1', type: 'npm', name: 'scored', version: '1.0.0', score, alerts: [
      { type: 'installScripts', severity: 'middle', category: 'supplyChainRisk' },
      { type: 'malware', severity: 'critical', category: 'supplyChainRisk', file: 'package/lib/index.js', props: { note: 'Steals tokens.' } },
      { type: 'unknownSeverity', severity: 'bogus' },
    ] },
    'pkg:npm/@pub/scored@2.0.0': { id: '2', type: 'npm', namespace: '@pub', name: 'scored', version: '2.0.0', score, alerts: [] },
    'pkg:npm/unseen@1.0.0': { id: 'synthetic:notFound:1', type: 'npm', name: 'unseen', version: '1.0.0', alerts: [] },
    'pkg:npm/capped@1.0.0': { id: '3', type: 'npm', name: 'capped', version: '1.0.0', score, alerts: [] },
  } })
  assert.deepEqual(await h.json('/api/npm/socket?name=scored&version=1.0.0'), { name: 'scored', version: '1.0.0', socket: { scores: { ...score, supplyChain: 0.26 }, alerts: [
    { type: 'malware', severity: 'critical', category: 'supplyChainRisk', file: 'lib/index.js', note: 'Steals tokens.' },
    { type: 'installScripts', severity: 'middle', category: 'supplyChainRisk', file: null, note: null },
  ] } }, 'most severe first; one of a severity Socket doesn\'t name left out; supply chain as the badge rounds it')
  assert.deepEqual((await h.json('/api/npm/socket?name=%40pub%2Fscored&version=2.0.0')).socket, { scores: { ...score, supplyChain: 0.1 }, alerts: [] },
    'a badge lower than the score wins')
  assert.deepEqual((await h.json('/api/npm/socket?name=capped&version=1.0.0')).socket.scores.supplyChain, 0.26, 'one higher at most')
  assert.equal((await h.json('/api/npm/socket?name=unseen&version=1.0.0')).socket, null, 'a version Socket hasn\'t seen')
  await h.send('/api/npm/socket?name=scored&version=1.0.0')
  assert.deepEqual(askedOf(asked, 'socket').map(([, id, auth]) => [id, auth]),
    [['pkg:npm/scored@1.0.0', null], ['pkg:npm/@pub/scored@2.0.0', null], ['pkg:npm/capped@1.0.0', null], ['pkg:npm/unseen@1.0.0', null]], 'asked without credentials, and kept')
  assert.deepEqual(askedOf(asked, 'badge').map(([, id, auth]) => [id, auth]),
    [['scored/1.0.0', null], ['@pub/scored/2.0.0', null], ['capped/1.0.0', null], ['unseen/1.0.0', null]], 'its badge too, kept with it')
})

test('a report whose badge couldn\'t be had is answered with Socket\'s own score, and asked again next time', async t => {
  const h = await setup(t)
  registry(t, [empty('flaky')])
  const score = { overall: 0.79, supplyChain: 0.79, vulnerability: 1, quality: 0.99, maintenance: 0.82, license: 1 }
  const badges = { 'flaky/1.0.0': new Response('', { status: 429 }) }
  const asked = insights(t, { badges, socket: { 'pkg:npm/flaky@1.0.0': { id: '1', type: 'npm', name: 'flaky', version: '1.0.0', score, alerts: [] } } })
  const supplyChain = async () => (await h.json('/api/npm/socket?name=flaky&version=1.0.0')).socket.scores.supplyChain
  assert.equal(await supplyChain(), 0.79, 'Socket\'s own, a point low at most')
  badges['flaky/1.0.0'] = 80
  assert.equal(await supplyChain(), 0.8, 'as the badge rounds it, once it answers')
  assert.equal(await supplyChain(), 0.8)
  assert.equal(askedOf(asked, 'socket').length, 2, 'kept from then on')
})

test('a version carries what is kept about its package, each part as its own route answers it, and asks for the rest as it loads', async t => {
  const h = await setup(t)
  withToken(t)
  const bare = empty('known-bare', '1.0.0', { repository: undefined }), secret = { ...empty('@acme/known'), private: true }
  registry(t, [{ ...empty('known-pkg', '1.1.0', ofRepo('org/known')), versions: ['1.0.0', '1.1.0'] }, empty('known-pkg', '1.0.0', ofRepo('org/known')), bare, secret])
  const asked = insights(t, {
    downloads: { 'last-year/known-pkg': dailyDownloads('known-pkg', { '2026-01-01': 5 }) },
    repos: { 'org/known': { stargazers_count: 1, forks_count: 0, open_issues_count: 0, archived: false, pushed_at: '2026-09-01T00:00:00Z', pulls: 0 } },
    advisories: { 'known-pkg': [] },
    socket: { 'pkg:npm/known-pkg@1.1.0': { id: '1', type: 'npm', name: 'known-pkg', version: '1.1.0', alerts: [{ type: 'malware', severity: 'critical', category: 'supplyChainRisk' }] } },
  })
  // The registry answers at once; npm's downloads and advisories, GitHub and
  // Socket once the gate opens.
  let gate = Promise.withResolvers()
  const requested = intercept(t, url => url.startsWith(`${REGISTRY}/`) && url !== ADVISORIES ? null : gate.promise)
  const knownOf = async (name, version, who) => (await h.json(packagePath(name, version), who)).known
  assert.deepEqual(await knownOf('known-pkg', '1.1.0'), {}, 'nothing kept yet, nor answered before its files are')
  assert.ok(requested.some(url => url.includes('/downloads/range/last-year/known-pkg')) && requested.some(url => url.includes('pkg%3Anpm%2Fknown-pkg%401.1.0')),
    'its downloads and Socket\'s report asked for as it loaded')
  gate.resolve()
  const stats = await h.json('/api/npm/stats?name=known-pkg')
  const advisories = await h.json('/api/npm/advisories?name=known-pkg')
  const socket = await h.json('/api/npm/socket?name=known-pkg&version=1.1.0')
  assert.deepEqual(asked.map(([what]) => what).filter(what => ['downloads', 'advisories', 'socket'].includes(what)).toSorted(), ['advisories', 'downloads', 'socket'],
    'the viewer\'s own requests share what the version asked for')
  const answered = asked.length
  assert.deepEqual(await knownOf('known-pkg', '1.1.0'), { stats, advisories, socket }, 'the tags of its commit need the reader\'s token, so none are kept')
  assert.equal(asked.length, answered, 'nothing kept is asked for again')
  assert.deepEqual(await knownOf('known-pkg', '1.0.0'), { stats, advisories }, 'Socket\'s report is on the version')
  gate = Promise.withResolvers()
  assert.deepEqual(await knownOf('known-bare', '1.0.0'), { tags: { name: 'known-bare', version: '1.0.0', tags: [] } }, 'a version naming no repository has no tags to ask for')
  assert.deepEqual(await knownOf('@acme/known', '1.0.0', 'admin'), { socket: { name: '@acme/known', version: '1.0.0', socket: null },
    provenance: { name: '@acme/known', version: '1.0.0', provenance: null } }, 'nor a private package a report, nor provenance')
  assert.ok(!requested.some(url => url.includes('socket.dev') && url.includes('acme')), 'Socket is never asked about it')
  gate.resolve()
})

test('npm\'s provenance for a public version: where it was built, read only from a statement naming its tarball, never asked for a private one', async t => {
  const h = await setup(t)
  withToken(t)
  const version = (name, content) => {
    const pkg = packageOf(name, '1.0.0', { 'index.js': content })
    pkg.doc.dist.attestations = { url: 'https://registry.npmjs.org/-/npm/v1/attestations/x', provenance: { predicateType: 'https://slsa.dev/provenance/v1' } }
    return pkg
  }
  const forged = version('forged', '3'), lab = version('attested-gitlab', '6'), old = version('attested-v02', '2')
  const pkg = version('attested', '1')
  const secret = { ...version('@acme/attested', '5'), private: true }
  registry(t, [pkg, old, lab, forged, packageOf('unattested', '1.0.0', { 'index.js': '4' }), secret])
  // A signing certificate's DER, around Fulcio's Runner Environment extension.
  const certificate = runner => Buffer.concat([Buffer.from('3082ffff', 'hex'), Buffer.from('060a2b0601040183bf30010b', 'hex'),
    Buffer.from([0x04, runner.length + 2, 0x0c, runner.length]), Buffer.from(runner), Buffer.from('3000', 'hex')]).toString('base64')
  const envelope = (doc, predicateType, predicate, digest = sha512Hex(doc), material = {}) => ({ attestations: [
    { predicateType: 'https://github.com/npm/attestation/tree/main/specs/publish/v0.1', bundle: {} },
    { predicateType, bundle: { verificationMaterial: { tlogEntries: [{ logIndex: '42' }], ...material }, dsseEnvelope: { payload: Buffer.from(JSON.stringify({
      subject: [{ name: `pkg:npm/${doc.name.replace(/^@/u, '%40')}@${doc.version}`, digest: { sha512: digest } }], predicate })).toString('base64') } } },
  ] })
  // Its build's parameters long enough that the statement passes 2,048 characters, as one may.
  const v1 = { buildDefinition: { externalParameters: { workflow: { repository: 'https://github.com/org/repo', path: '.github/workflows/release.yml', ref: 'refs/tags/v1.0.0' } },
    internalParameters: { github: { event_name: 'push', repository_id: '1'.repeat(2000) } },
    resolvedDependencies: [{ uri: 'git+https://github.com/org/repo@refs/tags/v1.0.0', digest: { gitCommit: 'b'.repeat(40) } }] },
    runDetails: { builder: { id: 'https://github.com/actions/runner/github-hosted' }, metadata: { invocationId: 'https://github.com/org/repo/actions/runs/7/attempts/1' } } }
  const v02 = { builder: { id: 'https://github.com/actions/runner' }, invocation: { configSource: { uri: 'git+https://github.com/org/repo@refs/heads/main', digest: { sha1: 'c'.repeat(40) },
    entryPoint: '.github/workflows/publish.yml' } }, metadata: { buildInvocationId: '9-2' } }
  // As npm writes GitLab's: its project with no ref, its job's URL as its run.
  const v02GitLab = { builder: { id: 'https://gitlab.com/group/project/-/runners/12345' },
    invocation: { configSource: { uri: 'git+https://gitlab.com/group/project', digest: { sha1: 'd'.repeat(40) }, entryPoint: 'publish' } },
    metadata: { buildInvocationId: 'https://gitlab.com/group/project/-/jobs/678' } }
  const asked = insights(t, { provenance: {
    'attested@1.0.0': envelope(pkg.doc, 'https://slsa.dev/provenance/v1', v1, undefined, { certificate: { rawBytes: certificate('github-hosted') } }),
    'attested-v02@1.0.0': envelope(old.doc, 'https://slsa.dev/provenance/v0.2', v02),
    'attested-gitlab@1.0.0': envelope(lab.doc, 'https://slsa.dev/provenance/v0.2', v02GitLab, undefined,
      { x509CertificateChain: { certificates: [{ rawBytes: certificate('self-hosted') }] } }),
    'forged@1.0.0': envelope(forged.doc, 'https://slsa.dev/provenance/v1', v1, '00'.repeat(64)),
    '@acme/attested@1.0.0': envelope(secret.doc, 'https://slsa.dev/provenance/v1', v1),
  } })
  const provenanceOf = (name, who) => h.json(`/api/npm/provenance?name=${encodeURIComponent(name)}&version=1.0.0`, who)
  assert.equal((await h.json(packagePath('attested', '1.0.0'))).manifest.provenance, true, 'its manifest says npm keeps provenance for it')
  assert.equal((await h.json(packagePath('unattested', '1.0.0'))).manifest.provenance, undefined)
  assert.ok(envelope(pkg.doc, 'https://slsa.dev/provenance/v1', v1).attestations[1].bundle.dsseEnvelope.payload.length > 2048)
  assert.deepEqual(await provenanceOf('attested'), { name: 'attested', version: '1.0.0', provenance: {
    repository: 'https://github.com/org/repo', commit: 'b'.repeat(40), workflow: '.github/workflows/release.yml', ref: 'refs/tags/v1.0.0',
    builder: 'https://github.com/actions/runner/github-hosted', run: 'https://github.com/org/repo/actions/runs/7/attempts/1', logIndex: 42, runner: 'github-hosted' } },
  'whose runner built it, as its certificate says')
  assert.deepEqual((await provenanceOf('attested-v02')).provenance, { repository: 'https://github.com/org/repo', commit: 'c'.repeat(40),
    workflow: '.github/workflows/publish.yml', ref: 'refs/heads/main', builder: 'https://github.com/actions/runner',
    run: 'https://github.com/org/repo/actions/runs/9/attempts/2', logIndex: 42, runner: null }, 'as SLSA v0.2 says it, its run GitHub\'s; no certificate, no runner')
  assert.deepEqual((await provenanceOf('attested-gitlab')).provenance, { repository: 'https://gitlab.com/group/project', commit: 'd'.repeat(40),
    workflow: 'publish', ref: null, builder: 'https://gitlab.com/group/project/-/runners/12345', run: 'https://gitlab.com/group/project/-/jobs/678', logIndex: 42,
    runner: 'self-hosted' }, 'as npm writes GitLab\'s: no ref, its job\'s URL its run; its runner from a certificate chain')
  assert.equal((await provenanceOf('forged')).provenance, null, 'a statement naming another tarball is not read')
  assert.equal((await provenanceOf('unattested')).provenance, null)
  assert.equal((await provenanceOf('@acme/attested', 'admin')).provenance, null, 'none for a private package')
  await provenanceOf('attested')
  const provenanceAsked = askedOf(asked, 'provenance')
  assert.deepEqual(provenanceAsked.map(([, id]) => id).toSorted(), ['attested-gitlab@1.0.0', 'attested-v02@1.0.0', 'attested@1.0.0', 'forged@1.0.0'],
    'asked once each, kept; not about a version npm keeps none for, nor a private one')
  assert.ok(provenanceAsked.every(([, , auth]) => auth === null), 'asked without credentials')
})

test('Socket is never asked about a private package, whoever reads it', async t => {
  const h = await setup(t)
  withToken(t)
  registry(t, [{ ...empty('@acme/secret'), private: true }])
  const asked = insights(t, {})
  assert.deepEqual(await h.json('/api/npm/socket?name=%40acme%2Fsecret&version=1.0.0', 'view'), { error: 'package-not-found' })
  assert.deepEqual(await h.json('/api/npm/socket?name=%40acme%2Fsecret&version=1.0.0', 'admin'), { name: '@acme/secret', version: '1.0.0', socket: null })
  assert.deepEqual(asked, [], 'its name never leaves for Socket')
})

test('OSV is never asked about a private package\'s risk, whoever reads it, as a public one\'s is', async t => {
  const h = await setup(t)
  withToken(t)
  const calls = registry(t, [{ ...packageOf('@acme/secret', '1.0.0', { 'package.json': '{}' }), private: true }, packageOf('@pub/open', '1.0.0', { 'package.json': '{}' })])
  for (const name of ['@acme/secret', '@pub/open']) assert.equal((await h.send(`/api/npm/risk?${new URLSearchParams({ name, version: '1.0.0' })}`, 'admin')).status, 200, name)
  assert.deepEqual(calls.filter(({ url }) => url === OSV).length, 1, 'its name never leaves for OSV, the public one\'s does')
})

test('a repository advisory\'s range with no upper bound ends below the version GitHub names as patched', async t => {
  const h = await setup(t)
  registry(t, [{ ...empty('patched', '5.0.3', ofRepo('org/patched')), versions: ['4.1.10', '4.1.11', '5.0.0-beta.1', '5.0.0-rc.2', '5.0.3'] }])
  insights(t, {
    repos: { 'org/patched': {} },
    repoAdvisories: { 'org/patched': [repoAdvisory('GHSA-82fw-gwwq-j7x9', [
      affecting('patched', '>= 2.1.0, < 4.1.11', { patched_versions: '4.1.11' }), affecting('patched', '>= 5.0.0-beta.1', { patched_versions: '5.0.0-rc.2' }),
    ])] },
  })
  const body = await h.json('/api/npm/advisories?name=patched')
  assert.deepEqual(body.versions, ['5.0.3', '5.0.0-rc.2', '5.0.0-beta.1', '4.1.11', '4.1.10'])
  assert.deepEqual(body.advisories.map(({ range, affected }) => [range, affected.map(at => body.versions[at])]),
    [['>= 2.1.0, < 4.1.11 || >= 5.0.0-beta.1, < 5.0.0-rc.2', ['5.0.0-beta.1', '4.1.10']]], '5.0.3 and the patched versions are not affected')
})

test('npm\'s advisories are answered while GitHub refuses, and its repository asked again next time', async t => {
  const h = await setup(t)
  registry(t, [empty('rate-limited', '1.0.0', ofRepo('org/limited'))])
  const repoAdvisories = { 'org/limited': rateLimited() }
  const asked = insights(t, { repos: { 'org/limited': {} }, advisories: { 'rate-limited': [npmAdvisory('GHSA-aaaa-bbbb-cccc')] }, repoAdvisories })
  const refused = await h.json('/api/npm/advisories?name=rate-limited')
  assert.equal(refused.repository, false)
  assert.deepEqual(refused.advisories.map(row => row.id), ['GHSA-aaaa-bbbb-cccc'])
  repoAdvisories['org/limited'] = []
  const answered = await h.json('/api/npm/advisories?name=rate-limited')
  assert.equal(answered.repository, true)
  assert.equal(askedOf(asked, 'repository').length, 2)
})

test('where GitHub refuses the listing, or can\'t say whether the repository is public, its listing as last kept is shown, however old', async t => {
  const h = await setup(t)
  const names = ['kept-a', 'kept-b', 'kept-c', 'kept-d']
  registry(t, names.map(name => empty(name, '1.0.0', ofRepo('org/kept'))))
  const repos = { 'org/kept': {} }
  const repoAdvisories = { 'org/kept': [repoAdvisory('GHSA-gggg-hhhh-jjjj', names.map(name => affecting(name, '< 2.0.0')))] }
  const asked = insights(t, { repos, repoAdvisories })
  const listings = () => askedOf(asked, 'repository').length
  const ids = body => body.advisories.map(row => `${row.source} ${row.id}`)
  const fresh = await h.json('/api/npm/advisories?name=kept-a')
  assert.deepEqual([fresh.repository, fresh.keptAt, ids(fresh)], [true, undefined, ['repository GHSA-gggg-hhhh-jjjj']])
  // Three hours on, past the 90 minutes upstream takes a listing for, GitHub refuses it.
  const at = Date.now() - 3 * HOUR, key = 'github/advisories/org/kept'
  await h.db.setUpstreamCacheEntry(key, JSON.stringify({ ...JSON.parse(await h.db.getUpstreamCacheEntry(key)), at }), Date.now())
  repoAdvisories['org/kept'] = rateLimited()
  const refused = await h.json('/api/npm/advisories?name=kept-b')
  assert.deepEqual([refused.repository, refused.keptAt, ids(refused)], [true, new Date(at).toISOString(), ['repository GHSA-gggg-hhhh-jjjj']])
  assert.equal(listings(), 2, 'GitHub refusing it once, the kept listing is taken without asking again')
  assert.equal(JSON.parse(await h.db.getUpstreamCacheEntry(key)).at, at, 'and left as it was kept')
  repoAdvisories['org/kept'] = rateLimited()
  assert.equal((await h.json('/api/npm/advisories?name=kept-b')).keptAt, new Date(at).toISOString())
  assert.equal(listings(), 3, 'such a list isn\'t kept: GitHub is asked again next time')
  // GitHub's answer for the repository fails: it can't be told public.
  let unsaid = true
  intercept(t, url => unsaid && url === 'https://api.github.com/repos/org/kept' ? Response.json({ message: 'Server Error' }, { status: 500 }) : null)
  const untold = await h.json('/api/npm/advisories?name=kept-c')
  assert.deepEqual([untold.repository, untold.keptAt, ids(untold)], [true, new Date(at).toISOString(), ['repository GHSA-gggg-hhhh-jjjj']])
  assert.equal(listings(), 3)
  // GitHub says it isn't public: its kept listing is never taken.
  unsaid = false
  Object.assign(repos['org/kept'], { private: true, visibility: 'private' })
  const hidden = await h.json('/api/npm/advisories?name=kept-d')
  assert.deepEqual([hidden.repository, hidden.keptAt, ids(hidden)], [true, undefined, []])
  assert.equal(listings(), 3)
})

test('where npm\'s audit fails, advisories and risk answer 502 with its code alone, and log why', async t => {
  const h = await setup(t)
  registry(t, [packageOf('unlogged', '1.0.0', { 'package.json': '{}', 'index.js': '' }, { dependencies: {} })])
  insights(t, {})
  failing(t, ADVISORIES, 503)
  const logged = t.mock.method(console, 'error', () => {}), warned = t.mock.method(console, 'warn', () => {})
  const advisories = await h.send('/api/npm/advisories?name=unlogged')
  assert.deepEqual([advisories.status, advisories.json()], [502, { error: 'upstream-unavailable' }])
  const [label, cause] = warned.mock.calls.at(-1).arguments
  assert.equal(label, 'managed: advisories failed:')
  assert.match(cause, /503/u, 'upstream\'s message, npm\'s answer in it')
  const risk = await h.send('/api/npm/risk?name=unlogged&version=1.0.0')
  assert.deepEqual([risk.status, risk.json()], [502, { error: 'upstream-unavailable' }], 'what the reader is told is the code')
  assert.equal(logged.mock.calls.at(-1).arguments[0], 'managed: npm risk failed (upstream-unavailable):')
  assert.match(logged.mock.calls.at(-1).arguments[1], /^advisories of unlogged@1\.0\.0 couldn't be had: /u, 'the logs say why')
  logged.mock.resetCalls()
  assert.equal((await h.send('/api/npm/risk?name=unlogged&version=9.9.9')).status, 404)
  assert.equal(logged.mock.callCount(), 0, 'nor one the reader asked for wrong')
})

test('a kept listing asks GitHub nothing: where npm\'s audit fails, it isn\'t asked a third time, and where upstream won\'t take the listing, npm\'s are alone', async t => {
  const h = await setup(t)
  const names = { unaudited: 'org/unaudited', outdated: 'org/outdated' }
  registry(t, Object.entries(names).map(([name, repo]) => empty(name, '1.0.0', ofRepo(repo))))
  const at = Date.now() - 3 * HOUR
  // Kept as upstream keeps a listing, but for `outdated` one kept differently, which upstream won't take.
  for (const [name, repo] of Object.entries(names)) {
    await h.db.setUpstreamCacheEntry(`github/advisories/${repo}`, JSON.stringify({ at, name: repo, v: name === 'outdated' ? 1 : 2, advisories: [] }), at)
  }
  const repoAdvisories = {}
  const asked = insights(t, { repos: { 'org/unaudited': {}, 'org/outdated': {} }, repoAdvisories, advisories: { outdated: [npmAdvisory('GHSA-aaaa-bbbb-cccc')] } })
  const audits = []
  intercept(t, (url, init) => {
    if (url !== ADVISORIES) return null
    const [name] = Object.keys(JSON.parse(init.body))
    audits.push(name)
    return name === 'unaudited' ? Response.json({ error: 'unavailable' }, { status: 503 }) : null
  })
  repoAdvisories['org/unaudited'] = rateLimited()
  assert.equal((await h.send('/api/npm/advisories?name=unaudited')).status, 502)
  assert.deepEqual(audits, ['unaudited', 'unaudited'], 'with its repository\'s, then with the kept listing, and no more')
  repoAdvisories['org/outdated'] = rateLimited()
  const alone = await h.json('/api/npm/advisories?name=outdated')
  assert.deepEqual([alone.repository, alone.keptAt, alone.advisories.map(row => row.id)], [false, undefined, ['GHSA-aaaa-bbbb-cccc']])
  assert.deepEqual(audits.slice(2), ['outdated', 'outdated', 'outdated'], 'its kept listing not taken, npm\'s are asked for alone')
  assert.deepEqual(askedOf(asked, 'repository').map(([, repo]) => repo), ['org/outdated'], 'GitHub asked for a listing only once npm answered, and only by the reader\'s audit')
})

test('advisories of a repository that isn\'t public, an internal one included, are not asked for, nor where GitHub can\'t say', async t => {
  const h = await setup(t)
  const reviewed = [npmAdvisory('GHSA-aaaa-bbbb-cccc')]
  registry(t, [empty('hidden-advised', '1.0.0', ofRepo('org/hidden')), empty('untold-advised', '1.0.0', ofRepo('org/untold'))])
  const asked = insights(t, {
    repos: { 'org/hidden': { visibility: 'internal' } },
    advisories: { 'hidden-advised': reviewed, 'untold-advised': reviewed },
    repoAdvisories: { 'org/hidden': [repoAdvisory('GHSA-xxxx-yyyy-zzzz', [affecting('hidden-advised', '< 2.0.0')])] },
  })
  const hiddenBody = await h.json('/api/npm/advisories?name=hidden-advised')
  assert.deepEqual(hiddenBody.advisories.map(row => row.id), ['GHSA-aaaa-bbbb-cccc'], 'npm\'s alone')
  assert.equal(hiddenBody.repository, true, 'there is no public repository to ask')
  assert.equal(askedOf(asked, 'repository').length, 0, 'the internal repository\'s listing is never asked for, though it answers private: false')
  // GitHub's answer for the repository fails: it can't be told public.
  failing(t, 'https://api.github.com/repos/org/untold', 500)
  const untoldBody = await h.json('/api/npm/advisories?name=untold-advised')
  assert.deepEqual(untoldBody.advisories.map(row => row.id), ['GHSA-aaaa-bbbb-cccc'])
  assert.equal(untoldBody.repository, false, 'not kept, so asked again next time')
  assert.equal(askedOf(asked, 'repository').length, 0)
})

test('a repository\'s visibility is asked afresh for its advisories, not taken from its kept figures', async t => {
  const h = await setup(t)
  registry(t, [empty('turned-private', '1.0.0', ofRepo('org/turned'))])
  const repos = { 'org/turned': {} }
  const asked = insights(t, { repos, repoAdvisories: { 'org/turned': [] } })
  assert.equal((await h.json('/api/npm/stats?name=turned-private')).github.repo, 'org/turned', 'kept as public')
  Object.assign(repos['org/turned'], { private: true, visibility: 'private' })
  const body = await h.json('/api/npm/advisories?name=turned-private')
  assert.equal(body.repository, true)
  assert.equal(asked.filter(([what, repo]) => what === 'github' && repo === 'org/turned').length, 2, 'GitHub asked again')
  assert.equal(askedOf(asked, 'repository').length, 0, 'and the now private repository\'s listing never asked for')
})

test('a repository renamed or transferred is followed once, by its id, to its name now: its figures, and its listing asked under that name', async t => {
  const h = await setup(t)
  registry(t, [empty('moved', '1.0.0', ofRepo('old/name'))])
  const asked = insights(t, {
    repos: {
      'old/name': { location: 'https://api.github.com/repositories/1' },
      'new/name': { id: 1, stargazers_count: 40, forks_count: 2, open_issues_count: 3, archived: false, pushed_at: '2026-09-01T00:00:00Z', pulls: 1 },
    },
    repoAdvisories: { 'new/name': [repoAdvisory('GHSA-gggg-hhhh-jjjj', [affecting('moved', '< 2.0.0')])] },
  })
  assert.deepEqual((await h.json('/api/npm/stats?name=moved')).github,
    { repo: 'new/name', stars: 40, forks: 2, openIssues: 3, openPulls: 1, archived: false, pushedAt: '2026-09-01T00:00:00Z' })
  assert.deepEqual(askedOf(asked, 'github', 'pulls'),
    [['github', 'old/name', null], ['github', 'repositories/1', null], ['pulls', 'new/name', null]], 'then by its id, and by its name now')
  const body = await h.json('/api/npm/advisories?name=moved')
  assert.equal(body.repository, true)
  assert.deepEqual(body.advisories.map(row => [row.source, row.url]), [['repository', 'https://github.com/new/name/security/advisories/GHSA-gggg-hhhh-jjjj']])
  assert.deepEqual(askedOf(asked, 'repository'), [['repository', 'new/name', null]], 'its listing asked under its name now')
  assert.ok(await h.db.getUpstreamCacheEntry('github/advisories/new/name'), 'and kept so')
})

test('a redirect to a repository that isn\'t public, anywhere but a repository by its id on GitHub\'s API, or on again, leaves no figures, and npm\'s advisories alone', async t => {
  const h = await setup(t)
  const names = { 'moved-private': 'old/private', 'moved-elsewhere': 'old/elsewhere', 'moved-twice': 'old/twice' }
  const calls = registry(t, Object.entries(names).map(([name, repo]) => empty(name, '1.0.0', ofRepo(repo))))
  const reviewed = [npmAdvisory('GHSA-aaaa-bbbb-cccc')]
  const listing = name => [repoAdvisory('GHSA-xxxx-yyyy-zzzz', [affecting(name, '< 2.0.0')])]
  const asked = insights(t, {
    repos: {
      'old/private': { location: 'https://api.github.com/repositories/1' },
      'new/private': { id: 1, private: true, visibility: 'private', stargazers_count: 9 },
      'old/elsewhere': { location: 'https://example.com/repositories/2', status: 307 },
      'old/twice': { location: 'https://api.github.com/repositories/3' },
      'new/twice': { id: 3, location: 'https://api.github.com/repositories/4' },
      'newer/twice': { id: 4, stargazers_count: 9 },
    },
    advisories: Object.fromEntries(Object.keys(names).map(name => [name, reviewed])),
    repoAdvisories: { 'new/private': listing('moved-private'), 'newer/twice': listing('moved-twice') },
  })
  for (const name of Object.keys(names)) {
    assert.equal((await h.json(`/api/npm/stats?name=${name}`)).github, null, name)
    const body = await h.json(`/api/npm/advisories?name=${name}`)
    assert.deepEqual([body.repository, body.advisories.map(row => row.id)], [true, ['GHSA-aaaa-bbbb-cccc']], `${name}: there is no public repository to ask`)
  }
  assert.deepEqual(askedOf(asked, 'github').map(([, repo]) => repo), [
    'old/private', 'repositories/1', 'old/private', 'repositories/1', 'old/elsewhere', 'old/elsewhere', 'old/twice', 'repositories/3', 'old/twice', 'repositories/3',
  ], 'for its figures, then afresh for its advisories, a second redirect never followed')
  assert.ok(!calls.some(call => call.url.startsWith('https://example.com/')), 'nor one off GitHub\'s API')
  assert.equal(askedOf(asked, 'repository').length, 0, 'no listing asked for')
})

test('a redirect is followed with the reader\'s token where GitHub takes it, and without where it refuses it', async t => {
  registry(t, [])
  const repos = { 'new/tokened': { id: 5, stargazers_count: 5 } }
  for (const repo of ['old/tokened', 'old/revoked']) repos[repo] = { location: 'https://api.github.com/repositories/5' }
  const asked = insights(t, { repos })
  intercept(t, (_url, init) => new Headers(init.headers).get('authorization') === 'Bearer revoked' ? Response.json({ message: 'Bad credentials' }, { status: 401 }) : null)
  assert.equal((await npmGithubStats('old/tokened', () => Promise.resolve('user-token')))?.repo, 'new/tokened')
  assert.equal((await npmGithubStats('old/revoked', () => Promise.resolve('revoked')))?.repo, 'new/tokened')
  assert.deepEqual(askedOf(asked, 'github'), [
    ['github', 'old/tokened', 'Bearer user-token'], ['github', 'repositories/5', 'Bearer user-token'],
    ['github', 'old/revoked', null], ['github', 'repositories/5', null],
  ])
})

test('a version\'s publish commit\'s tags, from a public repository, asked with a token', async t => {
  const other = 'd'.repeat(40), sha = 'c'.repeat(40)
  const asked = []
  let errors, repository = null
  t.mock.method(globalThis, 'fetch', (input, init = {}) => {
    asked.push({ url: String(input), auth: new Headers(init.headers).get('authorization'), body: JSON.parse(init.body) })
    return Promise.resolve(Response.json({ data: { repository }, errors }))
  })
  const token = value => () => Promise.resolve(value)
  const commit = oid => ({ __typename: 'Commit', oid })
  const annotated = target => ({ __typename: 'Tag', oid: 'e'.repeat(40), target })
  repository = { visibility: 'PUBLIC', refs: { nodes: [
    { name: 'v1.2.3', target: commit(sha) },
    { name: 'pkg@1.2.3', target: annotated(commit(sha)) },
    { name: 'nested@1.2.3', target: annotated(annotated(commit(sha))) },
    { name: 'v1.2.3-rc.1', target: commit(other) },
  ] } }
  assert.deepEqual(await npmCommitTags('Org/Tagged', sha, '1.2.3', token('user-token')), ['nested@1.2.3', 'pkg@1.2.3', 'v1.2.3'], 'annotated tags followed to their commit, others left out')
  assert.equal(asked.length, 1)
  assert.equal(asked[0].url, 'https://api.github.com/graphql')
  assert.equal(asked[0].auth, 'Bearer user-token')
  assert.deepEqual(asked[0].body.variables, { owner: 'Org', name: 'Tagged', query: '1.2.3' })
  assert.deepEqual(await npmCommitTags('org/tagged', sha, '1.2.3', token('another-token')), ['nested@1.2.3', 'pkg@1.2.3', 'v1.2.3'])
  assert.equal(asked.length, 1, 'kept for the repository and commit, whoever asks')
  repository = { visibility: 'PRIVATE', refs: { nodes: [{ name: 'v2.0.0', target: commit(sha) }] } }
  assert.deepEqual(await npmCommitTags('org/private', sha, '2.0.0', token('user-token')), [], 'a private repository\'s tags are no one\'s to see here')
  repository = { visibility: 'INTERNAL', refs: { nodes: [{ name: 'v2.0.0', target: commit(sha) }] } }
  assert.deepEqual(await npmCommitTags('org/internal', sha, '2.0.0', token('user-token')), [], 'nor an internal one\'s')
  repository = null
  assert.deepEqual(await npmCommitTags('org/gone', sha, '2.0.0', token('user-token')), [])
  errors = [{ type: 'NOT_FOUND', path: ['repository'] }]
  assert.deepEqual(await npmCommitTags('org/unnamed', sha, '2.0.0', token('user-token')), [], 'nor one GitHub has none of')
  for (const type of ['RATE_LIMITED', 'FORBIDDEN', undefined]) {
    errors = [{ type, message: 'no' }]
    await assert.rejects(npmCommitTags('org/refused', sha, '2.0.0', token('user-token')), { message: 'upstream-unavailable' }, `${type}, answered with a 200`)
  }
  errors = undefined
  repository = { visibility: 'PUBLIC', refs: { nodes: [{ name: 'v2.0.0', target: commit(sha) }] } }
  assert.deepEqual(await npmCommitTags('org/refused', sha, '2.0.0', token('another-token')), ['v2.0.0'], 'what one reader is refused isn\'t kept for the next')
  asked.length = 0
  assert.deepEqual(await npmCommitTags('org/untold', sha, '3.0.0', token(null)), [])
  assert.equal(asked.length, 0, 'GraphQL needs a token: without one, nothing is asked')
  repository = { visibility: 'PUBLIC', refs: { nodes: [{ name: 'v3.0.0', target: commit(sha) }] } }
  assert.deepEqual(await npmCommitTags('org/untold', sha, '3.0.0', token('user-token')), ['v3.0.0'], 'nor kept for a reader with one')
  let tokensAsked = 0
  await npmCommitTags('org/untold', sha, '3.0.0', () => { tokensAsked++; return Promise.resolve('user-token') })
  assert.equal(tokensAsked, 0, 'a token is asked for only where the tags are not kept')
})

test('the tags route reads the version as the reader may, and asks GitHub only with their token', async t => {
  const h = await setup(t)
  const calls = registry(t, [empty('tagged-route')])
  const res = await h.send('/api/npm/tags?name=tagged-route&version=1.0.0')
  assert.equal(res.status, 200)
  assert.deepEqual(res.json(), { name: 'tagged-route', version: '1.0.0', tags: [] })
  assert.ok(!calls.some(call => call.url.includes('api.github.com')), 'a reader without a GitHub token asks GitHub nothing')
  assert.deepEqual(await h.json('/api/npm/tags?name=missing-package&version=1.0.0'), { error: 'package-not-found' })
})

test('figures and advisories of a private package stay closed to readers without private access', async t => {
  const h = await setup(t)
  withToken(t)
  registry(t, [{ ...empty('@acme/insight'), private: true }])
  const asked = insights(t, { downloads: { 'last-year/@acme/insight': { start: '2026-01-01', end: '2026-01-01', downloads: [] } } })
  for (const path of ['/api/npm/stats?name=%40acme%2Finsight', '/api/npm/advisories?name=%40acme%2Finsight', '/api/npm/tags?name=%40acme%2Finsight&version=1.0.0']) {
    assert.deepEqual(await h.json(path, 'view'), { error: 'package-not-found' }, path)
    assert.equal((await h.send(path, 'admin')).status, 200, path)
  }
  assert.ok(asked.every(([, , auth]) => auth === null), 'never with the server\'s token')
  assert.deepEqual(await h.json('/api/npm/stats?name=..%2Fx'), { error: 'bad-package' })
})

test('team npm scopes are admin-only, normalized, listed with teams and recorded', async t => {
  const h = await setup(t)
  const path = '/api/admin/teams/set-npm-scopes'
  const set = (scopes, { who = 'admin', teamId = 'team', ...options } = {}) => h.send(path, who, { method: 'POST', body: { teamId, scopes }, ...options })
  assert.equal((await set(['@a'], { who: 'manage' })).status, 403)
  assert.equal((await set(['@a'], { csrf: false })).status, 403)
  assert.equal((await h.send(path, 'admin', { method: 'GET' })).status, 405)
  assert.deepEqual((await set(['@bad scope'])).json(), { error: 'bad-scope' })
  assert.deepEqual((await set([], { teamId: 'missing' })).json(), { error: 'no-team' })
  assert.deepEqual((await set(['Tools', '@acme'])).json(), { ok: true, scopes: ['@acme', '@tools'] })
  const teams = (await h.json('/api/admin/teams', 'admin')).teams
  assert.deepEqual(teams.map(team => [team.id, team.npmScopes]), [['team', ['@acme', '@tools']]])
  await set(['@acme', '@new'])
  const history = await h.db.listActivity({ page: 1, limit: 10, kind: 'all', query: '', contexts: null })
  assert.deepEqual(history.history.map(row => row.action).filter(action => action.includes('npm')), [
    "changed team Team's npm scopes: added @new; removed @tools",
    "changed team Team's npm scopes: added @acme, @tools",
  ])
})

test('as many npm scopes as a team may list, as long as npm\'s names may be, are saved, one removed too', async t => {
  const h = await setup(t)
  const save = scopes => h.send('/api/admin/teams/set-npm-scopes', 'admin', { method: 'POST', body: { teamId: 'team', scopes } })
  const scopes = Array.from({ length: MAX_TEAM_NPM_SCOPES }, (_, n) => `@${'a'.repeat(209)}-${String(n).padStart(3, '0')}`)
  for (const list of [scopes, scopes.slice(1)]) {
    const res = await save(list)
    assert.equal(res.status, 200)
    assert.deepEqual(res.json().scopes, list)
  }
})

test('SQLite team npm scopes normalize, follow membership and hidden teams, and need an admin', async t => {
  await checkTeamNpmScopes(openDb(t))
})

test('a homepage that leads only where the repository does is left out of the manifest', () => {
  const repository = (url, directory) => ({ repository: { type: 'git', url, ...directory ? { directory } : {} } })
  const homepage = json => npmManifest(json).homepage ?? null
  const axios = repository('git+https://github.com/axios/axios.git')
  assert.equal(homepage({ ...axios, homepage: 'https://github.com/axios/axios#readme' }), null, 'npm\'s default homepage')
  assert.equal(homepage({ ...axios, homepage: 'https://github.com/Axios/axios' }), null)
  assert.equal(homepage({ ...axios, homepage: 'https://axios-http.com' }), 'https://axios-http.com')
  assert.equal(homepage({ ...axios, homepage: 'https://github.com/axios/axios/wiki' }), 'https://github.com/axios/axios/wiki')
  const core = repository('git+https://github.com/babel/babel.git', 'packages/babel-core')
  assert.equal(homepage({ ...core, homepage: 'https://github.com/babel/babel/tree/main/packages/babel-core#readme' }), null, 'its directory')
  assert.equal(homepage({ ...core, homepage: 'https://github.com/babel/babel/tree/main/packages/babel-parser' }),
    'https://github.com/babel/babel/tree/main/packages/babel-parser', 'another package\'s directory')
  assert.equal(homepage({ homepage: 'https://example.com/' }), 'https://example.com/', 'no repository')
})

test('a GitLab project a package names as its repository is kept, in any form npm takes, for its provenance to be matched with', () => {
  const gitlab = repository => npmManifest({ repository }).gitlab ?? null
  for (const [repository, project] of [
    ['gitlab:group/project', 'group/project'], ['git@gitlab.com:group/sub/project.git', 'group/sub/project'],
    ['git+https://gitlab.com/group/project.git', 'group/project'], [{ type: 'git', url: 'git+ssh://git@gitlab.com/Group/Project.git' }, 'Group/Project'],
    ['https://gitlab.com/group/project/-/tree/main/packages/x', 'group/project'],
    ['https://github.com/org/repo', null], ['https://gitlab.com/group', null], ['https://gitlab.com/../x', null], ['https://gitlab.example.com/a/b', null], [3, null],
  ]) assert.equal(gitlab(repository), project, JSON.stringify(repository))
})

test('a `bin` of one file is a command by the package\'s name, its scope aside, as npm installs it', () => {
  const bin = name => npmManifest({ name, bin: './cli.js' }).bin
  assert.deepEqual(['doctor', '@yarnpkg/doctor'].map(bin), [{ doctor: './cli.js' }, { doctor: './cli.js' }])
})

test('a CI npm trusts to publish is named as npm names it, never as an account', () => {
  const manifest = npmManifest({ _npmUser: { name: 'GitHub Actions', email: 'npm-oidc-no-reply@github.com', trustedPublisher: { id: 'github', oidcConfigId: 'oidc:1' } } })
  assert.equal(manifest.trustedPublisher, 'GitHub Actions')
  assert.equal(manifest.publisher, undefined)
  const circle = npmManifest({ author: 'CircleCI', maintainers: [{ name: 'alice', email: 'a@example.com' }], _npmUser: { name: 'CircleCI', email: 'npm-oidc-no-reply@github.com', trustedPublisher: { id: 'circleci', oidcConfigId: 'oidc:1' } } })
  assert.deepEqual([circle.trustedPublisher, circle.publisher, circle.authorAccount], ['CircleCI', undefined, undefined], 'one named in a word, as an account is')
  assert.equal(npmManifest({ _npmUser: { name: 'Not An Account', email: 'x@example.com' } }).trustedPublisher, undefined, 'only where npm says it trusted it')
  assert.equal(npmManifest({ _npmUser: { name: 'alice', email: 'a@example.com', trustedPublisher: { id: 'github' } } }).trustedPublisher, undefined, 'an account is named as one')
})

test('the accounts known to publish one of npm\'s most downloaded packages are named so, whatever their case', () => {
  const known = json => npmManifest(json).knownAccounts ?? []
  assert.deepEqual(known({ author: 'Sindre <s@example.com>', _npmUser: { name: 'sindresorhus', email: 's@example.com' } }), ['sindresorhus'], 'once, both author and publisher')
  assert.deepEqual(known({ _npmUser: { name: 'LJHarb', email: 'l@example.com' } }), ['LJHarb'])
  assert.deepEqual(known({ _npmUser: { name: 'someone-new-0000', email: 'n@example.com' } }), [])
  assert.deepEqual(known({ author: 'Sindre <s@example.com>', _npmUser: { name: 'someone-new-0000', email: 'n@example.com' },
    maintainers: [{ name: 'sindresorhus', email: 's@example.com' }] }), ['sindresorhus'], 'its author\'s account alone, published by another')
})

test('an author is named, with their npm account where the publisher or a maintainer is them, and no email kept', () => {
  const people = json => { const { author, authorAccount, publisher } = npmManifest(json); return { author, authorAccount, publisher } }
  const _npmUser = { name: 'maxogden', email: 'max@example.com' }
  const maintainers = [{ name: 'substack', email: 'mail@substack.net' }, _npmUser]
  assert.deepEqual(people({ author: 'James Halliday <mail@substack.net> (http://substack.net)', _npmUser, maintainers }),
    { author: 'James Halliday', authorAccount: 'substack', publisher: 'maxogden' }, 'a maintainer by their email, published by another')
  assert.deepEqual(people({ author: 'substack', _npmUser, maintainers }),
    { author: 'substack', authorAccount: 'substack', publisher: 'maxogden' }, 'a maintainer by their account\'s name')
  assert.deepEqual(people({ author: { name: 'Max', email: 'MAX@example.com' }, _npmUser }),
    { author: 'Max', authorAccount: 'maxogden', publisher: 'maxogden' }, 'the publisher, emails told apart regardless of case')
  assert.deepEqual(people({ author: 'Someone Else', _npmUser, maintainers }),
    { author: 'Someone Else', authorAccount: undefined, publisher: 'maxogden' }, 'no account where none is theirs')
  assert.ok(!JSON.stringify(npmManifest({ author: 'A <a@example.com>', _npmUser: { name: 'a', email: 'a@example.com' }, maintainers })).includes('@example.com'))
})

test('a package\'s advisories kept are told with its version as long as their list is, whichever were read since', async () => {
  // None of an exact version: answered without asking.
  const ask = name => npmAdvisories(name, ['x'], {})
  for (let at = 0; at < 100; at++) await ask(`kept-${at}`)
  assert.ok(npmKnown('kept-0', 'x', false, null, null).advisories)
  await ask('kept-100')
  assert.deepEqual(['kept-0', 'kept-1', 'kept-100'].map(name => npmKnown(name, 'x', false, null, null).advisories?.name), [undefined, 'kept-1', 'kept-100'])
})
