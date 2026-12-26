import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { setTimeout as delay, setImmediate } from 'node:timers/promises'
import { brotliDecompressSync } from 'node:zlib'
import { RISK_KEPT_MS, SCAN_READ_KEPT_MS, highestSeverity, repositoryRiskLines, riskCaches } from '../server-managed/repository-risk.ts'
import { TOLD_HOSTS, TOLD_ROWS, toldFinding } from '../server-managed/repository-risk-assess.ts'
import { keptRepositories } from '../server-managed/repository-risk-kept.ts'
import { namedLockfiles, stasisBuilding, stasisConfigRow, stasisVersions } from '../server-managed/repository-risk-read.ts'
import { queue } from '../server-managed/queue.ts'
import { readyingDownloads } from '../server-managed/scan-downloads.ts'
import { isTestFixture, lockedPackages, yarnConfig, yarnManifests } from '../server-managed/locked-packages.ts'
import { yarn4CatalogLockfile, yarn4Lockfile, yarn4Manifests } from './_yarn4-lockfiles.js'
import { GithubApiError, githubUnreachable } from '../server-managed/github-errors.ts'
import { NpmPackageError } from '../server-managed/npm-packages.ts'
import { NpmRiskError } from '../risk/index.js'
import { CODE_FINDINGS } from '../risk/files/runs-code.js'
import { managedRoutePath, parseManagedRoute } from '../common/managed/routes.js'
import { sri, tarballUrl } from './_managed-npm.js'
import { mockGithub, repo as orgRepo, publicMetadata } from './_managed-repository.js'
import { cookieOf, openDb, ask as request, routesOf, signIn } from './_managed-server.js'
import { readLines } from './_managed-lines.js'

const sha1 = text => createHash('sha1').update(text).digest('hex')

// An npm lockfile of an app whose package.json says `root`, each package by its
// path under node_modules and its version, npm's unless `more` says.
const npmLockfileOf = (root, packages) => `${JSON.stringify({ name: 'app', version: '1.0.0', lockfileVersion: 3, requires: true, packages: {
  '': { name: 'app', version: '1.0.0', ...root },
  ...Object.fromEntries(packages.map(([path, version, more]) => {
    const name = path.split('/node_modules/').at(-1)
    return [`node_modules/${path}`, { version, resolved: tarballUrl(name, version), integrity: sri(name), ...more }]
  })),
} }, null, 2)}\n`
// One of `specs` (`name@version`), the root's dependencies, those of `dev` its devDependencies.
const lockfileOf = (specs, dev = []) => {
  const parsed = specs.map(spec => ({ isDev: dev.includes(spec), name: spec.slice(0, spec.lastIndexOf('@')), version: spec.slice(spec.lastIndexOf('@') + 1) }))
  const ranges = keep => Object.fromEntries(parsed.filter(({ isDev }) => isDev === keep).map(({ name, version }) => [name, `^${version}`]))
  return npmLockfileOf({ dependencies: ranges(false), devDependencies: ranges(true) }, parsed.map(({ name, version, isDev }) => [name, version, isDev ? { dev: true } : {}]))
}
const npmLockfile = npmLockfileOf({ dependencies: { 'left-pad': '^1.3.0', mine: 'github:org/mine', mirrored: '^2.0.0' } }, [
  ['left-pad', '1.3.0', { license: 'WTFPL' }],
  ['mine', '1.0.0', { resolved: `git+ssh://git@github.com/org/mine.git#${'c'.repeat(40)}`, integrity: undefined }],
  ['mirrored', '2.0.0', { resolved: 'https://user:secret@npm.example.com/api/npm/remote/mirrored/-/mirrored-2.0.0.tgz' }],
])

// A pnpm lockfile of `importers`, each its packages' versions by kind of
// dependency and name; `said` of a package, a line more.
const pnpmLockfileOf = (importers, said = {}) => {
  const versions = Object.assign({}, ...Object.values(importers).flatMap(kinds => Object.values(kinds)))
  const names = Object.keys(versions).toSorted()
  return [
    'lockfileVersion: \'9.0\'', '',
    'settings:', '  autoInstallPeers: true', '  excludeLinksFromLockfile: false', '',
    'importers:', '',
    ...Object.entries(importers).flatMap(([path, kinds]) => [`  ${path}:`, ...Object.entries(kinds).flatMap(([kind, dependencies]) => [`    ${kind}:`,
      ...Object.entries(dependencies).flatMap(([name, version]) => [`      ${name}:`, `        specifier: ^${version}`, `        version: ${version}`])]), '']),
    'packages:', '',
    ...names.flatMap(name => [`  ${name}@${versions[name]}:`, `    resolution: {integrity: ${sri(name)}}`, ...said[name] ? [`    ${said[name]}`] : [], '']),
    'snapshots:', '',
    ...names.flatMap(name => [`  ${name}@${versions[name]}: {}`, '']),
  ].join('\n')
}
const pnpmLockfile = pnpmLockfileOf({ '.': { dependencies: { 'is-number': '7.0.0', 'left-pad': '1.3.0' } } },
  { 'is-number': 'engines: {node: \'>=0.12.0\'}', 'left-pad': 'deprecated: use String.prototype.padStart()' })

// npm 6's: a dev dependency, and a git one, which it names by its folder alone.
const npm6Lockfile = `{
  "name": "old",
  "version": "1.0.0",
  "lockfileVersion": 1,
  "requires": true,
  "dependencies": {
    "left-pad": {
      "version": "1.3.0",
      "resolved": "https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz",
      "integrity": "sha512-XI5MPzVNApjAyhQzphX8BkmKsKUxD4LdyK24iZeQGinBN9yTQT3bFlCBy/aVx2HrNcqQGsdot8ghrjyrvMCoEA=="
    },
    "ms": {
      "version": "2.1.3",
      "resolved": "https://registry.npmjs.org/ms/-/ms-2.1.3.tgz",
      "integrity": "sha512-6FlzubTLZG3J2a/NVCAleEhjzq5oxgHyaCU9yYXvcLsvoVaHJq/s5xXI6/XXP6tz7R9xAOtHnSO/tXtF3WRTlA==",
      "dev": true
    },
    "thing": {
      "version": "git+https://github.com/org/thing.git#0123456789abcdef0123456789abcdef01234567",
      "from": "git+https://github.com/org/thing.git"
    }
  }
}
`

const yarnLockfile = `# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.
# yarn lockfile v1


"@scope/thing@^1.0.0":
  version "1.0.0"
  resolved "https://registry.yarnpkg.com/@scope/thing/-/thing-1.0.0.tgz#${sha1('thing')}"
  integrity ${sri('thing')}

"my-pad@npm:left-pad@^1.3.0":
  version "1.3.0"
  resolved "https://registry.yarnpkg.com/left-pad/-/left-pad-1.3.0.tgz#${sha1('left-pad')}"
  integrity ${sri('left-pad')}
`
// Its package.json: an alias of left-pad only devDependencies ask for.
const yarnManifest = { dependencies: { '@scope/thing': '^1.0.0' }, devDependencies: { 'my-pad': 'npm:left-pad@^1.3.0' } }

// devDependencies, is-number and mocha, and what they alone need, ms@2.1.2;
// ms@2.1.3 is installed twice, where mocha needs it and where wrap does.
const devNpmLockfile = npmLockfileOf({ dependencies: { 'left-pad': '^1.3.0', wrap: '^1.0.0' }, devDependencies: { 'is-number': '^7.0.0', mocha: '^10.0.0' } }, [
  ['is-number', '7.0.0', { dev: true, dependencies: { ms: '2.1.2' } }], ['left-pad', '1.3.0'],
  ['mocha', '10.0.0', { dev: true, dependencies: { ms: '2.1.3' } }], ['mocha/node_modules/ms', '2.1.3', { dev: true }], ['ms', '2.1.2', { dev: true }],
  ['wrap', '1.0.0', { dependencies: { ms: '2.1.3' } }], ['wrap/node_modules/ms', '2.1.3'],
])

// is-number a devDependency; mocha one of the root's, but a dependency of
// web's.
const devRoot = { dependencies: { 'left-pad': '1.3.0' }, devDependencies: { 'is-number': '7.0.0', mocha: '10.0.0' } }
const devPnpmLockfile = pnpmLockfileOf({ '.': devRoot, web: { dependencies: { mocha: '10.0.0' } } })

test('lockfiles of npm, pnpm and Yarn 1 give their packages, each once, with where they come from', () => {
  assert.deepEqual(lockedPackages('npm', npmLockfile), [
    { name: 'left-pad', version: '1.3.0', source: 'registry' },
    { name: 'mine', version: '1.0.0', source: 'git', from: 'git+ssh://github.com/org/mine.git' },
    // Another host's tarball with an integrity, its URL's credentials not shown.
    { name: 'mirrored', version: '2.0.0', source: 'mirror', from: 'https://npm.example.com/api/npm/remote/mirrored/-/mirrored-2.0.0.tgz', integrity: sri('mirrored') },
  ])
  assert.deepEqual(lockedPackages('pnpm', pnpmLockfile), [
    { name: 'is-number', version: '7.0.0', source: 'registry' },
    { name: 'left-pad', version: '1.3.0', source: 'registry' },
  ])
  // An alias is the package it installs.
  assert.deepEqual(lockedPackages('yarn', yarnLockfile), [
    { name: '@scope/thing', version: '1.0.0', source: 'registry' },
    { name: 'left-pad', version: '1.3.0', source: 'registry' },
  ])
  assert.throws(() => lockedPackages('npm', '{"lockfileVersion": 2}\n'), { name: 'LockfileError' })
  assert.throws(() => lockedPackages('bun', ''), TypeError)
})

test('lockfiles of npm 6 and Yarn 4 give their packages, with what only devDependencies need where they tell it, but for a review', async () => {
  const devOf = packages => packages.map(({ name, version, source, dev }) => `${name}@${version ?? ''} ${source}${dev ? ' (dev)' : ''}`)
  assert.deepEqual(devOf(lockedPackages('npm', npm6Lockfile)), ['left-pad@1.3.0 registry', 'ms@2.1.3 registry (dev)', 'thing@ git'])
  assert.deepEqual(lockedPackages('npm', npm6Lockfile).at(-1), { name: 'thing', version: null, source: 'git', from: 'git+https://github.com/org/thing.git' })
  // left-pad web's devDependencies alone ask for, but the root's dependencies
  // too; TypeScript the root's devDependencies, patched and as it is; my-ms
  // the package it installs.
  assert.deepEqual(devOf(lockedPackages('yarn', yarn4Lockfile, { manifests: yarn4Manifests })),
    ['is-number@7.0.0 registry', 'left-pad@1.3.0 registry', 'ms@2.1.3 registry (dev)', 'ms@2.0.0 registry', 'typescript@5.4.5 registry (dev)'])
  assert.deepEqual(devOf(lockedPackages('yarn', yarn4Lockfile)), ['is-number@7.0.0 registry', 'left-pad@1.3.0 registry', 'ms@2.1.3 registry', 'ms@2.0.0 registry', 'typescript@5.4.5 registry'],
    'none dev without the package.json files')
  assert.deepEqual(devOf(lockedPackages('yarn', yarn4Lockfile, { manifests: { '.': yarn4Manifests['.'] } })).filter(each => each.endsWith('(dev)')), [],
    'none dev where a workspace\'s isn\'t had')
  // A `catalog:` range is read with the catalogs of its `.yarnrc.yml` alone.
  const yarnrc = await yarnConfig('web/yarn.lock', path => Promise.resolve({ 'web/.yarnrc.yml': 'nodeLinker: node-modules\ncatalog:\n  left-pad: 1.3.0\n' }[path]))
  assert.deepEqual(JSON.parse(JSON.stringify(yarnrc)), { catalog: { 'left-pad': '1.3.0' } })
  assert.deepEqual(devOf(lockedPackages('yarn', yarn4CatalogLockfile, { yarnrc })), ['debug@4.3.4 registry', 'left-pad@1.3.0 registry', 'ms@2.1.2 registry'])
  assert.throws(() => lockedPackages('yarn', yarn4CatalogLockfile), { name: 'LockfileError', message: /catalog/u })
  assert.equal(await yarnConfig('yarn.lock', () => Promise.reject(new GithubApiError(404, 'github-not-found'))), null, 'none where none is beside it')
  // Yarn 2's and 3's are refused, as reviews refuse npm 6's and Yarn 4's.
  const yarn3 = '# This file is generated by running "yarn install" inside your project.\n# Manual changes might be lost - proceed with caution!\n\n__metadata:\n  version: 6\n  cacheKey: 8\n'
  assert.throws(() => lockedPackages('yarn', yarn3), { name: 'LockfileError', message: /unsupported version/u })
  assert.throws(() => lockedPackages('npm', npm6Lockfile, { review: true }), { name: 'LockfileError', message: /lockfileVersion 1, which is not reviewed/u })
  assert.throws(() => lockedPackages('yarn', yarn4Lockfile, { review: true }), { name: 'LockfileError', message: /Yarn 2 or later, which is not reviewed/u })
})

test('a package only devDependencies need is told so where it is so wherever it is installed, as npm’s and pnpm’s lockfiles say; Yarn 1’s alone say nothing of it', () => {
  const devOf = packages => packages.map(({ name, version, dev }) => [`${name}@${version}`, dev ?? false])
  assert.deepEqual(devOf(lockedPackages('npm', devNpmLockfile)), [
    ['is-number@7.0.0', true], ['left-pad@1.3.0', false], ['mocha@10.0.0', true], ['ms@2.1.3', false], ['ms@2.1.2', true], ['wrap@1.0.0', false],
  ])
  assert.deepEqual(devOf(lockedPackages('pnpm', devPnpmLockfile)), [['is-number@7.0.0', true], ['left-pad@1.3.0', false], ['mocha@10.0.0', false]])
  assert.deepEqual(devOf(lockedPackages('pnpm', pnpmLockfileOf({ '.': devRoot }))), [['is-number@7.0.0', true], ['left-pad@1.3.0', false], ['mocha@10.0.0', true]], 'web\'s gone')
  assert.ok(lockedPackages('yarn', yarnLockfile).every(pkg => !('dev' in pkg)))
  assert.deepEqual(devOf(lockedPackages('yarn', yarnLockfile, { manifests: { '.': yarnManifest } })), [['@scope/thing@1.0.0', false], ['left-pad@1.3.0', true]])
  assert.deepEqual(devOf(lockedPackages('yarn', yarnLockfile, { manifests: { '.': { dependencies: { other: '^1.0.0' } } } })), [['@scope/thing@1.0.0', false], ['left-pad@1.3.0', false]],
    'ones its reader refuses read as without them, none dev, none lost')
})

test('a yarn.lock is read with the package.json beside it, and its workspaces\' its globs find, as yarn finds them', async () => {
  const files = { 'web/package.json': JSON.stringify({ private: true, workspaces: ['packages/*', 'tools/**'] }), 'package.json': '{}',
    'web/packages/a/package.json': '{"name":"a"}', 'web/packages/.b/package.json': '{}', 'web/packages/a/node_modules/x/package.json': '{}',
    'web/tools/deep/c/package.json': '{"name":"c"}', 'web/other/package.json': '{}', 'web/packages/bad/package.json': 'not json' }
  const read = []
  const file = path => { read.push(path); return path in files ? Promise.resolve(files[path]) : Promise.reject(new GithubApiError(404, 'github-not-found')) }
  const tree = () => Promise.resolve(Object.keys(files))
  assert.deepEqual(await yarnManifests('yarn.lock', file), { '.': {} }, 'the root\'s, of no workspaces')
  const listed = Object.keys(files).filter(path => path !== 'web/packages/bad/package.json')
  assert.deepEqual(Object.keys(await yarnManifests('web/yarn.lock', file, () => Promise.resolve(listed))), ['.', 'packages/a', 'tools/deep/c'],
    'its workspaces, by directory from it: none hidden, under node_modules, or no glob finds')
  assert.equal(await yarnManifests('web/yarn.lock', file, tree), null, 'none where one isn\'t JSON')
  assert.equal(await yarnManifests('api/yarn.lock', file, tree), null, 'none where none is beside it')
})

test('a package’s risk is its most severe finding', () => {
  assert.equal(highestSeverity([]), null)
  assert.equal(highestSeverity([{ severity: 'high' }, { severity: 'critical' }, { severity: 'low' }]), 'critical')
})

// A scan's source of repositories and assessments, as the server's is, from
// what a test holds: `repos` by id, each `{ fullName, lockfiles, files }`,
// or `{ fullName, error }` where it can't be opened, `{ fullName, archived:
// true }` where GitHub has it archived, `{ fullName, lockfilesError }` where
// its lockfiles can't be listed and `revoked: true` where access to it is
// gone once they are read, `paths` where a team's directories in it are, and
// `dependabot` where its Dependabot alerts are asked, as they are had or an
// error why not; `assess` answering a version's document, unless given
// finding nothing, npm's integrity of each package its own name's sri, but
// those npm has no document of (`gone`, by name and version, each risk's
// assessment of one npm removed, or null for none); npm's `advisories` by
// package name, each row's `versions` those it covers, or none where
// `advisoriesFail`; and whatever else of a source `more` has, as its stores.
// Each lockfile's blob is its repository's id and its path. The packages a
// team lists the scope of are `scoped`; what was asked of GitHub and npm is
// noted, each advisories request's packages in `audited`.
function sourceOf(repos, { assess = () => Promise.resolve(noneFound), advisories = {}, advisoriesFail = false, gone = {}, ...more } = {}) {
  const audited = [], listed = [], opened = [], read = [], scoped = new Set(), stasisAsked = [], versions = []
  return {
    opened, listed, read, versions, scoped, audited, stasisAsked,
    repos: () => Promise.resolve(Object.entries(repos).map(([id, repo]) => ({ repoId: Number(id), fullName: repo.fullName, ...repo.paths && { paths: repo.paths } }))),
    async open({ repoId }) {
      await setImmediate()
      opened.push(repoId)
      const repo = repos[repoId]
      if (repo.error) throw repo.error instanceof Error ? repo.error : new GithubApiError(404, repo.error)
      if (repo.archived) return { archived: true }
      return { commit: repo.commit ?? 'a'.repeat(40),
        file(path) { read.push(path); return repo.files[path] instanceof Error ? Promise.reject(repo.files[path]) : Promise.resolve(repo.files[path]) },
        lockfiles() {
          listed.push(repoId)
          if (repo.lockfilesError instanceof Error) return Promise.reject(repo.lockfilesError)
          return repo.lockfilesError ? Promise.reject(new GithubApiError(429, repo.lockfilesError))
            : Promise.resolve(repo.lockfiles.map(lockfile => ({ sha: `${repoId}:${lockfile.path}`, ...lockfile })))
        },
        recheck: () => repo.revoked ? Promise.reject(repo.revoked instanceof Error ? repo.revoked : new GithubApiError(404, 'no-repository')) : Promise.resolve(),
        ...'dependabot' in repo && { dependabot: () => repo.dependabot instanceof Error ? Promise.reject(repo.dependabot)
          : Promise.resolve({ alerts: repo.dependabot, recheck: () => repo.dependabotRevoked ? Promise.reject(repo.dependabotRevoked) : Promise.resolve() }) },
        // Its files (`tree`), and what Stasis reaches of each config (`stasis`, by path), pending where unnamed.
        ...'tree' in repo && { files: () => repo.tree instanceof Error ? Promise.reject(repo.tree) : Promise.resolve(repo.tree),
          stasis(config) {
            stasisAsked.push(`${repoId}:${config}`)
            const told = repo.stasis?.[config]
            return told instanceof Error ? Promise.reject(told) : Promise.resolve(told ?? { status: 'pending' })
          } } }
    },
    teamScoped: name => Promise.resolve(scoped.has(name)),
    version(name, version) {
      versions.push(`${name}@${version}`)
      if (`${name}@${version}` in gone) return Promise.reject(new NpmPackageError(404, 'package-not-found'))
      return Promise.resolve({ name, version, dist: { integrity: sri(name) } })
    },
    assess,
    removed(name, version) {
      const told = gone[`${name}@${version}`]
      return told ? Promise.resolve(told) : Promise.reject(new NpmRiskError('version-not-found', `npm has no ${name}@${version}`))
    },
    advisories(packages) {
      audited.push(packages)
      if (advisoriesFail) return Promise.reject(new NpmPackageError(502, 'upstream-unavailable'))
      return Promise.resolve(packages.flatMap(({ name, versions: asked }) => (advisories[name] ?? [])
        .map(row => ({ ecosystem: 'npm', source: 'registry', name, aliases: [], cwe: [], ...row, versions: row.versions.filter(version => asked.includes(version)) }))
        .filter(row => row.versions.length > 0)))
    },
    ...more,
  }
}

// A scan's lines, read with caches of its own unless given, and all of them once it ends.
const scan = (source, { signal = new AbortController().signal, caches = riskCaches(), ...options } = {}) => repositoryRiskLines(source, signal, caches, options)
const linesOf = (source, options) => Array.fromAsync(scan(source, options))
const ofType = (lines, type) => lines.filter(line => line.type === type)

// An assessment that finds nothing, its score none (assessNpm `score`).
const noneFound = { published: null, findings: [], score: { score: 0 } }
// A repository holding `files` by path, those of them lockfiles its lockfiles.
const FORMATS = { 'package-lock.json': 'npm', 'pnpm-lock.yaml': 'pnpm', 'yarn.lock': 'yarn' }
const formatOf = path => FORMATS[path.split('/').at(-1)]
const repoOf = (files, more = {}) => ({ fullName: 'org/one', files, lockfiles: Object.keys(files).filter(formatOf).map(path => ({ path, format: formatOf(path) })), ...more })
const pnpmRepoAt = (paths, more) => repoOf(Object.fromEntries(paths.map(path => [path, pnpmLockfile])), more)
const pnpmRepo = more => pnpmRepoAt(['pnpm-lock.yaml'], more)
const onePnpmRepo = { 1: pnpmRepo() }
const manyPnpmRepos = count => Object.fromEntries(Array.from({ length: count }, (_, at) => [at + 1, pnpmRepo({ fullName: `org/r${at + 1}` })]))
const devOf = lines => lines.find(line => line.type === 'lockfile').packages.map(({ name, dev }) => `${name}${dev ? ' (dev)' : ''}`)
const risksOf = lines => ofType(lines, 'risk').toSorted((a, b) => a.name.localeCompare(b.name) || (a.integrity ?? '').localeCompare(b.integrity ?? ''))

test('a scan reads a yarn.lock with the package.json beside it, as it alone tells what only devDependencies need, and keeps it by both', async () => {
  const caches = riskCaches()
  const read = async (files, commit) => devOf(await linesOf(sourceOf({ 1: repoOf({ 'web/yarn.lock': yarnLockfile, ...files }, { commit }) }), { caches }))
  assert.deepEqual(await read({ 'web/package.json': JSON.stringify(yarnManifest) }), ['@scope/thing', 'left-pad (dev)'])
  assert.deepEqual(await read({}, 'b'.repeat(40)), ['@scope/thing', 'left-pad'], 'none told dev with none beside it: not kept by the lockfile alone')
})

test('a scan again at a commit reads nothing beside a yarn.lock, nor it, but where GitHub failed to give one', async () => {
  const caches = riskCaches()
  const scanned = async beside => {
    const source = sourceOf({ 1: repoOf({ 'web/yarn.lock': yarnLockfile, 'web/package.json': beside, 'web/.yarnrc.yml': new GithubApiError(404, 'github-not-found') }) })
    const dev = devOf(await linesOf(source, { caches }))
    return [source.read.toSorted(), dev]
  }
  const all = ['web/.yarnrc.yml', 'web/package.json', 'web/yarn.lock'], manifest = JSON.stringify(yarnManifest), unavailable = new GithubApiError(502, 'github-unavailable')
  assert.deepEqual(await scanned(unavailable), [all, ['@scope/thing', 'left-pad']])
  assert.deepEqual(await scanned(manifest), [all, ['@scope/thing', 'left-pad (dev)']], 'read again where GitHub failed')
  assert.deepEqual(await scanned(manifest), [[], ['@scope/thing', 'left-pad (dev)']], 'kept by commit, one GitHub has none of too')
  caches.lockfiles = riskCaches().lockfiles
  assert.deepEqual(await scanned(unavailable), [all, ['@scope/thing', 'left-pad']], 'its read gone, read again by the key kept')
  assert.deepEqual(await scanned(manifest), [all, ['@scope/thing', 'left-pad (dev)']], 'not kept so where GitHub failed')
  // Nor held by that key from what the scan told, as told first from what is kept.
  const { keptRepositories } = await import('../server-managed/repository-risk-kept.ts')
  const kept = keptRepositories(Object.assign(lineStore(), { remove: () => Promise.resolve() }), { id: 'alice', role: 'admin' })
  caches.lockfiles = riskCaches().lockfiles
  const shown = async beside => {
    const source = Object.assign(sourceOf({ 1: { fullName: 'org/one', lockfiles: [{ path: 'web/yarn.lock', format: 'yarn' }],
      files: { 'web/yarn.lock': yarnLockfile, 'web/package.json': beside, 'web/.yarnrc.yml': new GithubApiError(404, 'github-not-found') } } }, () => Promise.resolve(noneFound)),
    { kept, readable: () => Promise.resolve(true) })
    let told
    const { open } = source, first = new Promise(resolve => { told = resolve })
    // Opened once what is kept is told, as GitHub answers later than the database.
    source.open = async repo => { await first; return open(repo) }
    const lines = []
    for await (const line of repositoryRiskLines(source, new AbortController().signal, caches, { kept: true })) {
      lines.push(line)
      if (line.type === 'lockfile' || beside instanceof Error) told()
    }
    return lines.filter(line => line.type === 'lockfile').map(line => devOf([line]))
  }
  assert.deepEqual(await shown(new GithubApiError(502, 'github-unavailable')), [['@scope/thing', 'left-pad']])
  assert.deepEqual(await shown(manifest), [['@scope/thing', 'left-pad'], ['@scope/thing', 'left-pad (dev)']], 'told as kept, then read again')
})

test('a scan reads npm 6’s and Yarn 4’s lockfiles for their packages, Yarn 4’s with its package.json files and .yarnrc.yml', async () => {
  const repo = more => ({ 1: repoOf({ 'package-lock.json': npm6Lockfile, 'web/yarn.lock': yarn4CatalogLockfile, 'web/.yarnrc.yml': 'catalog:\n  left-pad: 1.3.0\n',
    'web/package.json': JSON.stringify({ dependencies: { 'left-pad': 'catalog:', debug: '4.3.4' } }), ...more }) })
  const source = sourceOf(repo({}))
  const lines = await linesOf(source)
  assert.deepEqual(ofType(lines, 'lockfile').map(({ path, packages }) => [path, packages.map(({ name, version, dev }) => `${name}@${version ?? ''}${dev ? ' (dev)' : ''}`)]), [
    ['package-lock.json', ['left-pad@1.3.0', 'ms@2.1.3 (dev)', 'thing@']], ['web/yarn.lock', ['debug@4.3.4', 'left-pad@1.3.0', 'ms@2.1.2']]])
  assert.deepEqual(source.versions.toSorted(), ['debug@4.3.4', 'left-pad@1.3.0', 'ms@2.1.2', 'ms@2.1.3'], 'each of npm\'s registry assessed, the git one not')
  assert.deepEqual(source.audited.map(packages => packages.map(({ name }) => name)), [['left-pad', 'ms'], ['debug', 'left-pad', 'ms']], 'and asked of npm\'s advisories')
  const told = scanned => ofType(scanned, 'lockfile').map(({ path, packages, error }) => [path, packages?.length ?? error])
  const unread = await linesOf(sourceOf(repo({ 'web/.yarnrc.yml': undefined })))
  assert.deepEqual(told(unread), [['package-lock.json', 3], ['web/yarn.lock', 'lockfile-unreadable']])
  assert.match(unread.find(line => line.type === 'lockfile' && line.path === 'web/yarn.lock').detail, /catalog/u, 'without its catalog, told why')
  // What an earlier reader refused, or was refused without the .yarnrc.yml, is read again.
  const lockfiles = lineStore()
  await lockfiles.write('npm\u00001:package-lock.json', { error: 'lockfile-unreadable', detail: 'unsupported version' }, Date.now())
  assert.deepEqual(told(await linesOf(sourceOf(repo({ 'web/.yarnrc.yml': undefined }), { lockfiles }))), [['package-lock.json', 3], ['web/yarn.lock', 'lockfile-unreadable']])
  assert.deepEqual(told(await linesOf(sourceOf(repo({}), { lockfiles }))), [['package-lock.json', 3], ['web/yarn.lock', 3]])
})

test('a scan tells each repository’s lockfiles and packages, and each registry package’s risk once', async () => {
  const deprecated = [{ id: 'deprecated', severity: 'critical', message: 'use padStart' }, { id: 'popularity', severity: 'high', tier: 30000 }]
  const source = sourceOf({
    1: repoOf({ 'package-lock.json': npmLockfile }, { lockfiles: [{ path: 'package-lock.json', format: 'npm' }, { path: 'web/bun.lock', format: 'bun' }, { path: 'Cargo.lock', format: 'cargo' }] }),
    2: repoOf({ 'pnpm-lock.yaml': pnpmLockfile, 'old/package-lock.json': `${JSON.stringify({ name: 'old', lockfileVersion: 4, requires: true, packages: {} }, null, 2)}\n` }, { fullName: 'org/two' }),
    3: { fullName: 'org/gone', error: 'no-repository' },
  }, { async assess({ name }, _teamScoped, signal) {
    assert.equal(signal.aborted, false)
    await setImmediate()
    if (name === 'is-number') throw new NpmRiskError('package-not-found')
    return { published: '2020-01-01T00:00:00.000Z', findings: name === 'left-pad' ? deprecated : [], score: { score: name === 'left-pad' ? 60 : 0 } }
  } })
  const lines = await linesOf(source)
  assert.deepEqual(lines[0], { type: 'repos', repos: [{ id: 1, fullName: 'org/one' }, { id: 2, fullName: 'org/two' }, { id: 3, fullName: 'org/gone' }] })
  assert.deepEqual(lines.at(-1), { type: 'done' })
  assert.deepEqual(source.opened, [1, 2, 3], 'repositories are opened in turn')
  assert.deepEqual(ofType(lines, 'repo'), [
    { type: 'repo', id: 1, commit: 'a'.repeat(40), lockfiles: [{ path: 'package-lock.json', format: 'npm' }, { path: 'web/bun.lock', format: 'bun' }] },
    { type: 'repo', id: 2, commit: 'a'.repeat(40), lockfiles: [{ path: 'pnpm-lock.yaml', format: 'pnpm' }, { path: 'old/package-lock.json', format: 'npm' }] },
    { type: 'repo', id: 3, error: 'no-repository' },
  ])
  const lockfiles = ofType(lines, 'lockfile')
  assert.deepEqual(lockfiles.map(({ repo, path, packages, error }) => [repo, path, packages?.length ?? error]), [
    [1, 'package-lock.json', 3], [1, 'web/bun.lock', 'unsupported-format'], [2, 'pnpm-lock.yaml', 2], [2, 'old/package-lock.json', 'lockfile-unreadable'],
  ])
  assert.match(lockfiles[3].detail, /unsupported version/u)
  // left-pad is locked twice, assessed once; the git dependency not at all;
  // the mirror's held to npm's integrity.
  assert.deepEqual(source.versions.toSorted(), ['is-number@7.0.0', 'left-pad@1.3.0', 'mirrored@2.0.0'])
  assert.deepEqual(risksOf(lines), [
    { type: 'risk', name: 'is-number', version: '7.0.0', error: 'package-not-found' },
    { type: 'risk', name: 'left-pad', version: '1.3.0', published: '2020-01-01T00:00:00.000Z', severity: 'critical', score: 60, findings: deprecated },
    { type: 'risk', name: 'mirrored', version: '2.0.0', integrity: sri('mirrored'), published: '2020-01-01T00:00:00.000Z', severity: null, score: 0, findings: [] },
  ])
})

test('a mirror’s copy of a package npm’s registry gives too is held to npm’s integrity on its own', async () => {
  const tampered = npmLockfileOf({ dependencies: { 'left-pad': '^1.3.0' } },
    [['left-pad', '1.3.0', { resolved: 'https://npm.example.com/left-pad/-/left-pad-1.3.0.tgz', integrity: sri('tampered') }]])
  assert.deepEqual(risksOf(await linesOf(sourceOf({ ...onePnpmRepo, 2: repoOf({ 'package-lock.json': tampered }, { fullName: 'org/two' }) }))), [
    { type: 'risk', name: 'is-number', version: '7.0.0', published: null, severity: null, score: 0, findings: [] },
    { type: 'risk', name: 'left-pad', version: '1.3.0', published: null, severity: null, score: 0, findings: [] },
    { type: 'risk', name: 'left-pad', version: '1.3.0', integrity: sri('tampered'), error: 'integrity-mismatch' },
  ])
})

test('a repository whose lockfiles can’t be listed is told so, and the rest are read', async () => {
  const lines = await linesOf(sourceOf({ 1: { fullName: 'org/limited', lockfilesError: 'github-rate-limited' }, 2: pnpmRepo() }))
  assert.deepEqual(ofType(lines, 'repo').map(({ id, error }) => [id, error]), [[1, 'github-rate-limited'], [2, undefined]])
  assert.deepEqual(lines.at(-1), { type: 'done' })
})

test('a repository GitHub isn’t reached for is told what failed, while doing what of it', async () => {
  const closed = () => githubUnreachable(new TypeError('fetch failed', { cause: Object.assign(new Error('other side closed'), { name: 'SocketError', code: 'UND_ERR_SOCKET' }) }), Date.now())
  const source = sourceOf({ 1: { fullName: 'org/opened', error: closed() }, 2: pnpmRepo({ fullName: 'org/listed', lockfilesError: closed() }),
    3: pnpmRepo({ fullName: 'org/rechecked', revoked: closed() }) }, { assess: assert.fail })
  const told = 'TypeError: fetch failed; SocketError UND_ERR_SOCKET: other side closed, after 0.0s'
  assert.deepEqual(ofType(await linesOf(source), 'repo'), [
    { type: 'repo', id: 1, error: 'github-unreachable', detail: `opening it: ${told}` },
    { type: 'repo', id: 2, error: 'github-unreachable', detail: `listing its lockfiles: ${told}` },
    { type: 'repo', id: 3, error: 'github-unreachable', detail: `checking access to it again: ${told}` },
  ])
})

test('a repository whose access is gone once it is read tells nothing of it', async () => {
  const source = sourceOf({ 1: pnpmRepo({ revoked: true }) }, { assess: assert.fail })
  assert.deepEqual(await linesOf(source), [
    { type: 'repos', repos: [{ id: 1, fullName: 'org/one' }] }, { type: 'repo', id: 1, error: 'no-repository' }, { type: 'done' },
  ])
  assert.deepEqual(source.versions, [])
})

test('an assessment refused as busy is asked again, its version read once', async () => {
  let asked = 0
  const source = sourceOf(onePnpmRepo, { assess: ({ name }) => name === 'left-pad' && asked++ === 0
    ? Promise.reject(new NpmPackageError(429, 'npm-busy')) : Promise.resolve(noneFound) })
  const risks = risksOf(await linesOf(source))
  assert.equal(asked, 2)
  assert.deepEqual(source.versions.toSorted(), ['is-number@7.0.0', 'left-pad@1.3.0'])
  assert.deepEqual(risks.map(line => [line.name, line.error ?? line.severity]), [['is-number', null], ['left-pad', null]])
})

test('a package npm asks to ask later is asked again; risk\'s failure told with what it asked of npm', async () => {
  let asked = 0
  const source = sourceOf(onePnpmRepo, { assess: ({ name }) => {
    if (name === 'left-pad' && asked++ === 0) return Promise.reject(new NpmRiskError('upstream-busy', 'npm answered 429 for left-pad\'s downloads'))
    if (name === 'is-number') return Promise.reject(new NpmRiskError('upstream-unavailable', 'npm couldn\'t be asked for is-number: fetch failed'))
    return Promise.resolve(noneFound)
  } })
  const risks = risksOf(await linesOf(source))
  assert.equal(asked, 2)
  assert.deepEqual(risks.map(line => [line.name, line.error ?? line.severity, line.detail]), [
    ['is-number', 'upstream-unavailable', 'npm couldn\'t be asked for is-number: fetch failed'], ['left-pad', null, undefined],
  ])
})

// What never comes, given up on as `signal` says; an assessment that never does.
const never = signal => new Promise((_resolve, reject) => { signal.addEventListener('abort', () => { reject(signal.reason) }, { once: true }) })
const neverAssessed = (_doc, _teamScoped, signal) => never(signal)
// A source whose assessments never come, each one's signal kept in `signals`.
const hangingSource = signals => sourceOf(onePnpmRepo, { assess(_doc, _teamScoped, signal) { signals.push(signal); return never(signal) } })

test('a scan whose lines are no longer read gives up the assessments under way', async () => {
  const signals = []
  const read = []
  for await (const line of scan(hangingSource(signals))) {
    read.push(line.type)
    if (line.type === 'lockfile') break
  }
  await setImmediate()
  assert.deepEqual(read, ['repos', 'repo', 'lockfile'])
  assert.equal(signals.length, 2, 'two packages are assessed at a time')
  assert.ok(signals.every(signal => signal.aborted))
})

test('a scan stopped ends its lines at once and gives up the assessments under way', async () => {
  const signals = []
  const stop = new AbortController()
  const reading = linesOf(hangingSource(signals), { signal: stop.signal })
  while (signals.length < 2) await setImmediate()
  stop.abort()
  assert.deepEqual((await reading).map(line => line.type), ['repos', 'repo', 'lockfile', 'advisories'])
  assert.ok(signals.every(signal => signal.aborted))
})

test('a team’s repository is read for the lockfiles in its directories, or above them', async () => {
  const paths = ['pnpm-lock.yaml', 'packages/pnpm-lock.yaml', 'packages/app/pnpm-lock.yaml', 'packages/app/deep/pnpm-lock.yaml', 'packages/other/pnpm-lock.yaml', 'packages/application/pnpm-lock.yaml']
  const lines = await linesOf(sourceOf({ 1: pnpmRepoAt(paths, { paths: ['packages/app'] }) }))
  assert.deepEqual(lines.find(line => line.type === 'repo').lockfiles.map(({ path }) => path), paths.slice(0, 4))
})

test('a scan again reads what one before it kept: lockfiles by commit and blob, and a package’s risk and a lockfile’s advisories for the hour', async () => {
  const caches = riskCaches()
  const source = sourceOf(onePnpmRepo)
  const first = await linesOf(source, { caches })
  assert.deepEqual([source.listed.length, source.read.length, source.versions.length, source.audited.length], [1, 1, 2, 1])
  for (const asked of [source.opened, source.listed, source.read, source.versions, source.audited]) asked.length = 0
  const again = await linesOf(source, { caches })
  assert.deepEqual(again.filter(line => line.type !== 'risk'), first.filter(line => line.type !== 'risk'))
  assert.deepEqual(risksOf(again), risksOf(first))
  assert.deepEqual(source.opened, [1], 'its access checked again')
  assert.deepEqual([source.listed, source.read, source.versions, source.audited], [[], [], [], []], 'nothing asked of GitHub\'s listings and files, or of npm')
  // Trusted once a team lists its scope, it is assessed again.
  source.scoped.add('left-pad')
  await linesOf(source, { caches })
  assert.deepEqual(source.versions, ['left-pad@1.3.0'])
})

const takenDown = { published: '2018-04-09T01:10:45.796Z', findings: [{ id: 'malware', severity: 'critical', takenDown: true }], score: { score: 100 } }

test('a version npm has no document of is told as risk tells one it removed: malware where its package was taken down, else not on npm', async () => {
  const source = sourceOf(onePnpmRepo, { assess: assert.fail, gone: { 'left-pad@1.3.0': takenDown, 'is-number@7.0.0': null } })
  assert.deepEqual(risksOf(await linesOf(source)), [
    { type: 'risk', name: 'is-number', version: '7.0.0', error: 'package-not-found' },
    { type: 'risk', name: 'left-pad', version: '1.3.0', published: '2018-04-09T01:10:45.796Z', severity: 'critical', score: 100, findings: [{ id: 'malware', severity: 'critical', takenDown: true }] },
  ])
})

test('a version whose document was kept, but that risk finds npm since removed, is told as one npm removed', async () => {
  const source = sourceOf(onePnpmRepo, { assess: ({ name, version }) => name === 'left-pad'
    ? Promise.reject(new NpmRiskError('version-not-found', `npm has no ${name}@${version}`)) : Promise.resolve(noneFound) })
  source.removed = (name, version) => Promise.resolve({ ...takenDown, name, version })
  assert.deepEqual(risksOf(await linesOf(source)).map(line => [line.name, line.error ?? line.severity]), [['is-number', null], ['left-pad', 'critical']])
})

// Where risk lines are kept beyond an instance (npm-kept.ts riskLineStore),
// in memory; `forget` those of keys starting so.
function lineStore() {
  const rows = new Map(), writes = []
  return { rows, writes, forget(start) { for (const key of rows.keys()) if (key.startsWith(start)) rows.delete(key) },
    read: key => Promise.resolve(rows.get(key) ?? null),
    readMany: keys => Promise.resolve(new Map(keys.flatMap(key => rows.has(key) ? [[key, rows.get(key)]] : []))),
    write(key, value, at) { writes.push(key); rows.set(key, { at, value: structuredClone(value) }); return Promise.resolve() } }
}

// Where a scan's parts keep what they told whole, in memory: what was `written`, the last read, else `kept` of a part before.
function progressStore(kept = null, at = Date.now()) {
  const written = []
  return { written, read() { const value = written.at(-1) ?? kept; return Promise.resolve(value && { at, value }) },
    write(value) { written.push(structuredClone(value)); return Promise.resolve() } }
}

// An assessment that finds nothing, each asked for noted in `order`.
const noting = order => ({ name, version }) => { order.push(`${name}@${version}`); return Promise.resolve(noneFound) }
// npm's advisory of is-number.
const isNumberAdvised = { 'is-number': [{ id: 'GHSA-is-number', title: 'ReDoS in is-number', severity: 'moderate', range: '<7.0.1', versions: ['7.0.0'] }] }
const HOUR = 60 * 60_000
const passed = (t, ms) => t.mock.timers.enable({ apis: ['Date'], now: Date.now() + ms })

test('risk lines are kept where the source keeps them, beyond an instance, for as long as a scan keeps them', async t => {
  const assessed = [], risks = lineStore()
  const source = () => sourceOf(onePnpmRepo, { assess: noting(assessed), risks })
  const first = risksOf(await linesOf(source()))
  assert.deepEqual(assessed.toSorted(), ['is-number@7.0.0', 'left-pad@1.3.0'])
  assert.equal(risks.writes.length, 2)
  // Another instance, or this one restarted: its own caches empty.
  const again = source()
  assert.deepEqual(risksOf(await linesOf(again)), first)
  assert.deepEqual(again.versions, [], 'npm asked nothing')
  assert.equal(assessed.length, 2)
  passed(t, 61 * 60_000)
  await linesOf(source())
  assert.equal(assessed.length, 4, 'an hour on, assessed again')
})

test('a risk line kept before risk told a score is told stale, then assessed again', async () => {
  const assessed = [], risks = lineStore()
  const source = () => sourceOf(onePnpmRepo, { assess: noting(assessed), risks })
  await linesOf(source())
  for (const kept of risks.rows.values()) delete kept.value.score
  const told = ofType(await linesOf(source()), 'risk')
  assert.deepEqual(told.slice(0, 2).map(line => [line.score, typeof line.stale?.assessedAt]), [[undefined, 'number'], [undefined, 'number']], 'told at once, stale')
  assert.deepEqual(told.slice(2).map(line => [line.name, line.score, line.stale]).toSorted(), [['is-number', 0, undefined], ['left-pad', 0, undefined]])
  assert.deepEqual(assessed.toSorted(), ['is-number@7.0.0', 'is-number@7.0.0', 'left-pad@1.3.0', 'left-pad@1.3.0'])
})

test('a scan given a part\'s time stops once past it, its last line continue, and one again goes on from what it kept', async () => {
  const assessed = [], risks = lineStore()
  // One within a part's time, the other past it, given up on as the scan stops, as risk's are.
  const assess = async ({ name }, _teamScoped, signal) => {
    await delay(name === 'left-pad' ? 0 : 200, null, { signal })
    assessed.push(name)
    return noneFound
  }
  const first = await linesOf(sourceOf(onePnpmRepo, { assess, risks }), { partMs: 50 })
  assert.deepEqual(first.at(-1), { type: 'continue' })
  assert.ok(!first.some(line => line.type === 'done'))
  assert.deepEqual(risksOf(first).map(line => line.name), ['left-pad'], 'what was assessed within the part told')
  assessed.length = 0
  const again = await linesOf(sourceOf(onePnpmRepo, { assess, risks }), { partMs: 5000 })
  assert.deepEqual(again.at(-1), { type: 'done' })
  assert.deepEqual(risksOf(again).map(line => line.name), ['is-number', 'left-pad'])
  assert.ok(!assessed.includes('left-pad'), 'what the first part kept told again as kept')
})

test('a scan whose part\'s time is up while GitHub is still being asked tells what it found and continue at once, not waiting on it', async () => {
  const source = sourceOf(onePnpmRepo)
  // Opening the repository outlasts the part, as a request to GitHub given no signal may.
  const opening = source.open
  source.open = async repo => { await delay(1000); return opening(repo) }
  const started = Date.now()
  const lines = await linesOf(source, { partMs: 50 })
  assert.ok(Date.now() - started < 500, 'not waiting on GitHub')
  assert.deepEqual(lines.map(line => line.type), ['repos', 'continue'])
})

test('a test\'s fixture or example is a lockfile under a directory of tests, in one of fixtures or examples inside it', () => {
  for (const path of ['test/fixtures/package-lock.json', 'tests/fixture/old/package-lock.json', 'packages/a/__tests__/src/examples/pnpm-lock.yaml',
    '_test_/example/yarn.lock']) assert.ok(isTestFixture(path), path)
  for (const path of ['fixtures/package-lock.json', 'tests/package-lock.json', 'fixtures/tests/package-lock.json', 'test/fixtures.json/package-lock.json',
    'testing/fixtures/package-lock.json', 'test/my-fixtures/package-lock.json', 'tests/fixtures']) assert.ok(!isTestFixture(path), path)
})

test('a test\'s fixture or example its reader refuses is read, but not told; one read, or refused elsewhere, is', async () => {
  const paths = ['package-lock.json', 'test/fixtures/old/package-lock.json', 'packages/a/__tests__/examples/package-lock.json', 'tests/fixtures/ok/package-lock.json',
    'fixtures/package-lock.json', 'tests/package-lock.json']
  const source = sourceOf({ 1: repoOf(Object.fromEntries(paths.map(path => [path, path === 'package-lock.json' || path.includes('/ok/') ? npmLockfile : '{ not a lockfile']))) })
  const lines = await linesOf(source)
  assert.deepEqual(source.read, paths, 'each read')
  const told = ['package-lock.json', 'tests/fixtures/ok/package-lock.json', 'fixtures/package-lock.json', 'tests/package-lock.json']
  assert.deepEqual(lines.find(line => line.type === 'repo').lockfiles.map(({ path }) => path), told)
  assert.deepEqual(ofType(lines, 'lockfile').map(line => [line.path, line.error ?? 'read']),
    [[told[0], 'read'], [told[1], 'read'], [told[2], 'lockfile-unreadable'], [told[3], 'lockfile-unreadable']])
})

test('repositories are read twelve at a time, as GitHub answers each slowly, each told as it is read, access to it checked again just before', async () => {
  const repos = manyPnpmRepos(16), source = sourceOf(repos)
  let most = 0, open = 0
  const opening = source.open, rechecked = [], told = []
  // The first long to be opened, as GitHub may answer: the others aren't held up.
  const first = Promise.withResolvers()
  source.open = async repo => {
    most = Math.max(most, ++open)
    await (repo.repoId === 1 ? first.promise : delay(5))
    open--
    const each = await opening(repo)
    return { ...each, recheck: () => { rechecked.push(repo.repoId); return each.recheck() } }
  }
  for await (const line of scan(source)) {
    if (line.type !== 'repo') continue
    assert.ok(rechecked.includes(line.id), 'access to it checked again first')
    told.push(line.id)
    if (told.length === 15) first.resolve()
  }
  assert.equal(most, 12, 'twelve at a time, not one after another')
  assert.deepEqual([told.at(-1), told.toSorted((x, y) => x - y)], [1, Object.keys(repos).map(Number)], 'each once, the slow one last')
})

test('neither npm slow over a repository\'s advisories nor GitHub over its alerts holds up what the others tell, nor its own lockfiles', async () => {
  const slowOne = pnpmLockfileOf({ '.': { dependencies: { 'slow-one': '7.0.0', 'left-pad': '1.3.0' } } })
  const source = sourceOf({ 1: repoOf({ 'pnpm-lock.yaml': slowOne }, { dependabot: [] }), 2: pnpmRepo({ fullName: 'org/two', dependabot: [] }) }), { advisories, open } = source
  const slow = Promise.withResolvers()
  source.advisories = async packages => { if (packages.some(({ name }) => name === 'slow-one')) await slow.promise; return advisories(packages) }
  source.open = async repo => {
    const opened = await open(repo)
    return repo.repoId === 1 ? { ...opened, dependabot: async () => { await slow.promise; return opened.dependabot() } } : opened
  }
  const lines = []
  for await (const line of scan(source)) {
    lines.push(`${line.type} ${line.id ?? line.repo ?? ''}`.trim())
    // All of the second told, and the first's lockfile, before either answers of the first.
    if (['lockfile 1', 'advisories 2', 'dependabot 2'].every(each => lines.includes(each))) slow.resolve()
  }
  assert.deepEqual(lines.filter(line => /^(?:advisories|dependabot) 1$/u.test(line)).toSorted(), ['advisories 1', 'dependabot 1'], 'its own told once had')
  assert.equal(lines.at(-1), 'done', 'none left behind')
})

test('no more repositories are read while over thirty wait on npm for their advisories', async () => {
  const slow = Promise.withResolvers(), source = sourceOf(manyPnpmRepos(60)), { advisories } = source
  source.advisories = async packages => { await slow.promise; return advisories(packages) }
  const scanning = linesOf(source)
  // Till none is opened for long.
  for (let opened = -1; opened !== source.opened.length;) { opened = source.opened.length; await delay(50) }
  assert.ok(source.opened.length >= 32 && source.opened.length < 60, `${source.opened.length} read ahead of npm`)
  slow.resolve()
  const lines = await scanning
  assert.deepEqual(['repo', 'advisories', 'done'].map(type => ofType(lines, type).length), [60, 60, 1], 'the rest once it answers')
})

test('a repository\'s lockfiles are read, and their advisories asked of npm, four at a time, each told in turn', async () => {
  const paths = Array.from({ length: 9 }, (_, at) => `app${at}/pnpm-lock.yaml`)
  const source = sourceOf({ 1: pnpmRepoAt(paths) })
  const most = { file: 0, advisories: 0 }, open = { file: 0, advisories: 0 }
  // Each answered the slower the earlier it is asked, as GitHub and npm may answer.
  const slowly = (what, ask) => async (...args) => {
    most[what] = Math.max(most[what], ++open[what])
    await delay(5 * (9 - source.read.length % 9))
    open[what]--
    return ask(...args)
  }
  const opening = source.open
  source.open = async repo => { const opened = await opening(repo); return { ...opened, file: slowly('file', path => opened.file(path)) } }
  source.advisories = slowly('advisories', source.advisories)
  const lines = await linesOf(source)
  assert.deepEqual(most, { file: 4, advisories: 4 })
  assert.deepEqual(ofType(lines, 'lockfile').map(line => line.path), paths, 'told in turn')
  assert.deepEqual(ofType(lines, 'advisories').map(line => line.path), paths)
})

test('a scan in parts goes on past the repositories a part before told whole, asking GitHub nothing of them, their packages still assessed', async () => {
  const progress = progressStore(), stores = { lockfiles: lineStore(), risks: lineStore(), progress }
  // left-pad's assessment outlasts the first part, given up on as the scan stops.
  const assess = ({ name }, _teamScoped, signal) => delay(name === 'left-pad' && progress.written.length === 0 ? 1000 : 0, noneFound, { signal })
  const first = await linesOf(sourceOf(onePnpmRepo, { assess, ...stores }), { partMs: 100 })
  assert.deepEqual([first.at(-1), risksOf(first).map(line => line.name)], [{ type: 'continue' }, ['is-number']])
  assert.deepEqual(progress.written, [{ repos: [{ id: 1, name: 'org/one', paths: null, lockfiles: ['pnpm\u00001:pnpm-lock.yaml@2'] }] }], 'the repository told whole')
  // Another instance: its own caches empty.
  const again = sourceOf(onePnpmRepo, { assess, ...stores })
  const lines = await linesOf(again, { partMs: 5000 })
  assert.deepEqual(lines.map(line => line.type), ['repos', 'risk', 'risk', 'done'], 'none of its lines told again but its packages\' risks')
  assert.deepEqual(risksOf(lines).map(line => line.name), ['is-number', 'left-pad'])
  assert.deepEqual([again.opened, again.listed, again.read], [[], [], []], 'GitHub asked nothing')
})

test('a repository a part before told whole is read again where it is renamed, or a team\'s directories in it changed, since, or that part was a day before', async () => {
  const lockfiles = lineStore(), told = { id: 1, name: 'org/one', paths: null, lockfiles: ['pnpm\u00001:pnpm-lock.yaml@2'] }
  await linesOf(sourceOf(onePnpmRepo, { lockfiles }))
  for (const [then, why, at] of [[{ name: 'org/old' }, 'renamed'], [{ paths: ['web'] }, 'its directories changed'],
    [{}, 'kept a day before', Date.now() - SCAN_READ_KEPT_MS], [{}, 'as it was']]) {
    const source = sourceOf(onePnpmRepo, { lockfiles, progress: progressStore({ repos: [{ ...told, ...then }] }, at) })
    await linesOf(source, { partMs: 5000 })
    assert.deepEqual(source.opened, why === 'as it was' ? [] : [1], why)
  }
})

test('a scan\'s progress keeps only the repositories still listed, one no longer listed read again should it be once more', async () => {
  const progress = progressStore({ repos: [{ id: 2, name: 'org/two', paths: null, lockfiles: [] }] })
  await linesOf(sourceOf(onePnpmRepo, { assess: neverAssessed, progress }), { partMs: 100 })
  assert.deepEqual(progress.written.map(({ repos }) => repos.map(({ id }) => id)), [[1]])
})

test('a part ends, telling continue, though its progress isn\'t written within PROGRESS_WRITE_MS', async () => {
  const progress = { read: () => Promise.resolve(null), write: () => new Promise(() => {}) }
  const started = Date.now()
  const lines = await linesOf(sourceOf(onePnpmRepo, { assess: neverAssessed, progress }), { partMs: 50 })
  assert.equal(lines.at(-1).type, 'continue')
  assert.ok(Date.now() - started < 8000)
})

test('what a scan read of GitHub is kept where the source keeps it, beyond an instance, for a day: a part on another goes on from it', async t => {
  const stores = { listings: lineStore(), lockfiles: lineStore() }
  const source = () => sourceOf(onePnpmRepo, stores)
  const first = source()
  const told = await linesOf(first)
  assert.deepEqual([first.listed, first.read], [[1], ['pnpm-lock.yaml']])
  assert.deepEqual([stores.listings.writes.length, stores.lockfiles.writes.length], [1, 1])
  // Another instance: its own caches empty.
  const again = source()
  assert.deepEqual(await linesOf(again), told)
  assert.deepEqual([again.opened, again.listed, again.read], [[1], [], []], 'opened, as access is checked, and nothing listed or read again')
  passed(t, SCAN_READ_KEPT_MS)
  const later = source()
  await linesOf(later)
  assert.deepEqual([later.listed, later.read], [[1], ['pnpm-lock.yaml']], 'a day on, listed and read again')
})

test('a lockfile\'s advisories are kept where the source keeps them, beyond an instance, for an hour', async t => {
  const audits = lineStore()
  const source = () => sourceOf(onePnpmRepo, { advisories: isNumberAdvised, audits })
  const first = source()
  const told = ofType(await linesOf(first), 'advisories')
  assert.equal(first.audited.length, 1)
  assert.equal(audits.writes.length, 1)
  // Another instance: its own caches empty.
  const again = source()
  assert.deepEqual(ofType(await linesOf(again), 'advisories'), told)
  assert.deepEqual(again.audited, [], 'npm asked nothing')
  passed(t, RISK_KEPT_MS)
  const later = source()
  await linesOf(later)
  assert.equal(later.audited.length, 1, 'an hour on, asked again')
})

test('a lockfile\'s advisories that couldn\'t be had are told so beyond an instance for a while, a scan\'s next parts not waiting on them again', async t => {
  const audits = lineStore()
  const told = ofType(await linesOf(sourceOf(onePnpmRepo, { advisoriesFail: true, audits })), 'advisories')
  assert.deepEqual(told.map(line => line.error), ['upstream-unavailable'])
  const again = sourceOf(onePnpmRepo, { advisoriesFail: true, audits })
  assert.deepEqual(ofType(await linesOf(again), 'advisories'), told)
  assert.deepEqual(again.audited, [], 'npm asked nothing')
  passed(t, 10 * 60_000)
  const later = sourceOf(onePnpmRepo, { audits })
  assert.deepEqual(ofType(await linesOf(later), 'advisories').map(line => line.advisories), [[]], 'ten minutes on, asked again')
  assert.equal(later.audited.length, 1)
})

test('kept risk lines are told at once however old, an old one stale; those with none kept assessed first, the stale ones after', async t => {
  const order = [], risks = lineStore()
  const source = () => sourceOf(onePnpmRepo, { assess: noting(order), risks })
  await linesOf(source())
  // Two hours on, is-number's line gone (as a package new to the lockfile).
  const assessedAt = risks.rows.get([...risks.rows.keys()].find(key => key.startsWith('left-pad@'))).at
  passed(t, 2 * HOUR)
  risks.forget('is-number@')
  order.length = 0
  const told = ofType(await linesOf(source()), 'risk')
  assert.deepEqual(told.map(line => `${line.stale ? 'stale' : 'told'} ${line.name}`), ['stale left-pad', 'told is-number', 'told left-pad'])
  assert.deepEqual(told[0].stale, { assessedAt }, 'when it was assessed')
  assert.deepEqual(order, ['is-number@7.0.0', 'left-pad@1.3.0'], 'the one with none kept first')
  assert.ok(ofType(await linesOf(source()), 'risk').every(line => !line.stale), 'once assessed again, fresh')
})

// Two repositories: one whose lockfile's devDependencies alone need is-number,
// mocha and ms@2.1.2, and another's that needs mocha otherwise.
const devRepos = { 1: repoOf({ 'package-lock.json': devNpmLockfile }), 2: repoOf({ 'pnpm-lock.yaml': devPnpmLockfile }, { fullName: 'org/two' }) }

test('packages only devDependencies need are told so, and assessed once all the rest are; one another lockfile needs otherwise with the rest', async () => {
  const order = []
  const lines = await linesOf(sourceOf(devRepos, { assess: noting(order) }))
  assert.deepEqual(ofType(lines, 'lockfile').map(({ packages }) => packages.filter(pkg => pkg.dev).map(pkg => pkg.name)),
    [['is-number', 'mocha', 'ms'], ['is-number']])
  assert.deepEqual(order.slice(0, -2).toSorted(), ['left-pad@1.3.0', 'mocha@10.0.0', 'ms@2.1.3', 'wrap@1.0.0'])
  assert.deepEqual(order.slice(-2).toSorted(), ['is-number@7.0.0', 'ms@2.1.2'], 'last')
  assert.equal(risksOf(lines).length, 6, 'each once')
  assert.deepEqual(lines.at(-1), { type: 'done' })
})

test('stale packages are assessed again once those with none kept are, those only devDependencies need among them too; those more than devDependencies need first', async t => {
  const order = [], risks = lineStore()
  const source = () => sourceOf(devRepos, { assess: noting(order), risks })
  await linesOf(source())
  passed(t, 2 * HOUR)
  risks.forget('is-number@')
  order.length = 0
  await linesOf(source())
  assert.equal(order[0], 'is-number@7.0.0', 'none kept, though only devDependencies need it')
  assert.deepEqual(order.slice(1, -1).toSorted(), ['left-pad@1.3.0', 'mocha@10.0.0', 'ms@2.1.3', 'wrap@1.0.0'], 'stale, and needed')
  assert.deepEqual(order.slice(-1), ['ms@2.1.2'], 'stale, and only devDependencies need it')
})

// Two hours past a scan of `repos`, one whose stale packages are had `asKept`:
// what is told of them, those assessed since, and the source scanned.
async function staleScan(t, repos, asKept, source = {}) {
  const assessed = [], risks = lineStore()
  await linesOf(sourceOf(repos, { risks }))
  passed(t, 2 * HOUR)
  const later = sourceOf(repos, { assess: noting(assessed), risks, asKept, ...source })
  return { lines: await linesOf(later), assessed, risks, later }
}

test('stale packages npm says are unchanged are had again as kept, many at once, and kept fresh; only the rest are assessed', async t => {
  const asked = [], waiting = []
  const found = { ...noneFound, published: '2020-01-01T00:00:00.000Z' }
  const asKept = async ({ name, version }, teamScoped) => {
    asked.push([`${name}@${version}`, teamScoped])
    // All asked before any is answered.
    if (asked.length < 6) await new Promise(resolve => { waiting.push(resolve) })
    else for (const resolve of waiting) resolve()
    return name === 'mocha' ? null : found
  }
  const { lines, assessed, risks, later } = await staleScan(t, devRepos, asKept)
  assert.deepEqual(asked.toSorted(), ['is-number@7.0.0', 'left-pad@1.3.0', 'mocha@10.0.0', 'ms@2.1.2', 'ms@2.1.3', 'wrap@1.0.0'].map(id => [id, false]), 'each once')
  assert.deepEqual(later.versions, ['mocha@10.0.0'], 'no other\'s document read')
  assert.deepEqual(assessed, ['mocha@10.0.0'], 'the one changed alone')
  const told = ofType(lines, 'risk')
  assert.deepEqual([told.filter(line => line.stale).length, told.filter(line => !line.stale).length], [6, 6], 'each stale, then again')
  assert.deepEqual(told.filter(line => !line.stale && line.published === found.published).length, 5, 'as told now')
  assert.ok([...risks.rows.values()].every(({ at }) => at === Date.now()), 'kept as had now')
  assert.deepEqual(lines.at(-1), { type: 'done' })
})

test('stale packages are asked of npm as unchanged once their downloads are ready; those whose aren\'t, or can\'t be, are assessed', async t => {
  const asked = [], ready = []
  const downloads = { one: name => { ready.push(name); return Promise.resolve() },
    atOnce(names, tell) { for (const name of names) if (name !== 'ms') tell(name); return names.includes('ms') ? Promise.reject(new NpmPackageError(502, 'upstream-unavailable')) : Promise.resolve() } }
  const { assessed } = await staleScan(t, devRepos, noting(asked), { downloads })
  assert.deepEqual(assessed.toSorted(), ['ms@2.1.2', 'ms@2.1.3'])
  assert.deepEqual(asked.toSorted(), ['is-number@7.0.0', 'left-pad@1.3.0', 'mocha@10.0.0', 'wrap@1.0.0'])
})

test('npm failing to say whether stale packages are unchanged is asked no more, each assessed instead', async t => {
  const many = { 1: repoOf({ 'package-lock.json': lockfileOf(Array.from({ length: 200 }, (_, i) => `pkg-${i}@1.0.0`)) }) }
  let asked = 0
  const { lines, assessed } = await staleScan(t, many, async () => { asked++; await delay(1); throw new NpmPackageError(502, 'upstream-unavailable') })
  assert.equal(assessed.length, 200, 'none told of the failure')
  assert.ok(asked < 100, `${asked} asked: those under way as it failed, at most`)
  assert.equal(ofType(lines, 'risk').filter(line => !line.stale && !line.error).length, 200)
})

test('a scan is told done, or to go on, once what its stores were given is written', async () => {
  const order = [], written = async () => { await delay(5); order.push('written') }
  for await (const line of scan(sourceOf(onePnpmRepo, { written }))) if (line.type === 'done') order.push('done')
  assert.deepEqual(order, ['written', 'done'])
  order.length = 0
  const progress = { read: () => Promise.resolve(null), write: () => { order.push('progress'); return Promise.resolve() } }
  for await (const line of scan(sourceOf(onePnpmRepo, { assess: neverAssessed, progress, written }), { partMs: 50 })) if (line.type === 'continue') order.push('continue')
  assert.deepEqual(order, ['progress', 'written', 'continue'])
})

// devNpmLockfile's repository, with a stasis.config.json whose build installs
// wrap, which more than devDependencies need, and mocha, which only they do.
const WRAP_AND_MOCHA = { status: 'ready', dependencies: [{ name: 'wrap', version: '1.0.0' }, { name: 'mocha', version: '10.0.0' }] }
const stasisRepo = (stasis = WRAP_AND_MOCHA, lockfile = devNpmLockfile, more = {}) => repoOf({ 'package-lock.json': lockfile },
  { tree: ['package-lock.json', 'stasis.config.json'], stasis: { 'stasis.config.json': stasis }, ...more })
const PENDING = { status: 'pending' }

test('packages a Stasis build installs are assessed first, of those with none kept and of those stale alike, whatever needs them; then those more than devDependencies need, then those only devDependencies need', async t => {
  const order = [], risks = lineStore()
  const source = () => sourceOf({ 1: stasisRepo() }, { assess: noting(order), risks })
  await linesOf(source())
  assert.deepEqual([order.slice(0, 2), order.slice(2, 4), order.slice(4)].map(tier => tier.toSorted()),
    [['mocha@10.0.0', 'wrap@1.0.0'], ['left-pad@1.3.0', 'ms@2.1.3'], ['is-number@7.0.0', 'ms@2.1.2']])
  // Two hours on, one of each kind's line gone, as packages new to the lockfile.
  passed(t, 2 * HOUR)
  for (const name of ['mocha@', 'left-pad@', 'is-number@']) risks.forget(name)
  order.length = 0
  await linesOf(source())
  assert.deepEqual(order, ['mocha@10.0.0', 'left-pad@1.3.0', 'is-number@7.0.0', 'wrap@1.0.0', 'ms@2.1.3', 'ms@2.1.2'],
    'none kept: Stasis\'s, needed, dev; then stale: Stasis\'s, needed, dev')
})

test('a Stasis build still to be made isn\'t waited for: the versions it is to install are assessed as the rest are', async () => {
  const order = []
  const lines = await linesOf(sourceOf({ 1: stasisRepo(PENDING) }, { assess: noting(order) }))
  assert.deepEqual([order.slice(0, 3), order.slice(3)].map(tier => tier.toSorted()), [['left-pad@1.3.0', 'ms@2.1.3', 'wrap@1.0.0'], ['is-number@7.0.0', 'mocha@10.0.0', 'ms@2.1.2']])
  assert.deepEqual(lines.find(line => line.type === 'stasis').configs, [{ path: 'stasis.config.json', pending: true }])
  assert.deepEqual(lines.at(-1), { type: 'done' })
})

const DELTA_AND_ECHO = [{ name: 'delta', version: '1.0.0' }, { name: 'echo', version: '1.0.0' }]
const alphaToEcho = lockfileOf(['alpha@1.0.0', 'bravo@1.0.0', 'charlie@1.0.0', 'delta@1.0.0', 'echo@1.0.0'], ['echo@1.0.0'])

test('a version a later repository\'s Stasis build installs is Stasis\'s wherever it is locked: hurried where it still waits, and one put off as only devDependencies need it assessed now', async () => {
  const order = [], told = Promise.withResolvers(), twoTaken = Promise.withResolvers()
  // Every assessment held until the second repository is told, the first two taken meanwhile.
  const assess = async ({ name }) => { order.push(name); if (order.length === 2) twoTaken.resolve(); await told.promise; return noneFound }
  const source = sourceOf({ 1: repoOf({ 'package-lock.json': alphaToEcho }),
    2: stasisRepo({ status: 'ready', dependencies: DELTA_AND_ECHO }, lockfileOf(['delta@1.0.0', 'echo@1.0.0'], ['echo@1.0.0']), { fullName: 'org/two' }) }, { assess })
  const opening = source.open
  source.open = async repo => { if (repo.repoId === 2) await twoTaken.promise; return opening(repo) }
  const lines = []
  for await (const line of scan(source)) {
    lines.push(line)
    if (line.type === 'stasis') { await setImmediate(); told.resolve() }
  }
  assert.deepEqual(order.slice(0, 2), ['alpha', 'bravo'], 'taken before the second repository is read')
  assert.deepEqual(order.slice(2, 4).toSorted(), ['delta', 'echo'], 'Stasis\'s, before charlie, which waited before them')
  assert.deepEqual(order.slice(4), ['charlie'])
  assert.equal(risksOf(lines).length, 5, 'each once')
})

test('a scan in parts tells the versions a repository\'s Stasis builds install with it, a part after assessing them first though it reads none of it', async () => {
  const progress = progressStore(), stores = { lockfiles: lineStore(), progress }
  await linesOf(sourceOf({ 1: stasisRepo() }, { assess: neverAssessed, ...stores }), { partMs: 100 })
  assert.deepEqual(progress.written.map(({ repos }) => repos.map(({ id, stasis }) => [id, stasis])), [[[1, ['wrap@1.0.0', 'mocha@10.0.0']]]])
  const order = []
  const again = sourceOf({ 1: stasisRepo(PENDING) }, { assess: noting(order), ...stores })
  await linesOf(again, { partMs: 5000 })
  assert.deepEqual(again.opened, [], 'GitHub asked nothing')
  assert.deepEqual(order.slice(0, 2).toSorted(), ['mocha@10.0.0', 'wrap@1.0.0'])
})

// A source's `stasisBuilt`, a build still to be made till `made()`, then made
// installing `dependencies`, `asked` each build it was asked of; `onMade` once
// it is first told made.
function buildsOf(dependencies, onMade = () => {}) {
  let made = false, told = false
  const asked = []
  return { asked, made: () => { made = true }, built(build) {
    asked.push(build)
    if (!made) return Promise.resolve({ status: 'pending' })
    if (!told) { told = true; setTimeout(onMade, 0) }
    return Promise.resolve({ status: 'ready', dependencies })
  } }
}

test('a Stasis build made while the scan goes on, never waited for, moves up what it installs that still waits: hurried, and one put off as only devDependencies need it assessed now', async () => {
  const order = [], told = Promise.withResolvers()
  const builds = buildsOf(DELTA_AND_ECHO, told.resolve)
  // Every assessment held till the build is made, made once the first two are taken.
  const assess = async ({ name }) => { order.push(name); if (order.length === 2) builds.made(); await told.promise; return noneFound }
  const lines = await linesOf(sourceOf({ 1: stasisRepo(PENDING, alphaToEcho) }, { assess, stasisBuilt: builds.built }), { stasisEveryMs: 5 })
  assert.deepEqual(lines.find(line => line.type === 'stasis').configs, [{ path: 'stasis.config.json', pending: true }], 'told still to be made, as read')
  assert.deepEqual(order.slice(0, 2), ['alpha', 'bravo'])
  assert.deepEqual(order.slice(2, 4).toSorted(), ['delta', 'echo'], 'Stasis\'s once made, before charlie, which waited before them')
  assert.deepEqual(order.slice(4), ['charlie'])
  assert.deepEqual(builds.asked.at(-1), { repoId: 1, commit: 'a'.repeat(40), config: 'stasis.config.json' })
  assert.equal(risksOf(lines).length, 5, 'each once')
  assert.deepEqual(lines.at(-1), { type: 'done' })
})

test('a Stasis build made while those with none kept are assessed puts the stale versions it installs first among the stale', async t => {
  const repos = { 1: stasisRepo(PENDING) }, risks = lineStore()
  await linesOf(sourceOf(repos, { risks }))
  passed(t, 2 * HOUR)
  risks.forget('is-number@')
  const order = [], told = Promise.withResolvers()
  const builds = buildsOf([{ name: 'ms', version: '2.1.2' }], told.resolve)
  // is-number, the one with none kept, held till the build is made.
  const assess = async ({ name, version }) => {
    order.push(`${name}@${version}`)
    if (name === 'is-number') { builds.made(); await told.promise }
    return noneFound
  }
  await linesOf(sourceOf(repos, { assess, risks, stasisBuilt: builds.built }), { stasisEveryMs: 5 })
  assert.deepEqual(order.slice(0, 2), ['is-number@7.0.0', 'ms@2.1.2'], 'stale, and only devDependencies need it, but Stasis\'s once made')
  assert.deepEqual(order.slice(2).toSorted(), ['left-pad@1.3.0', 'mocha@10.0.0', 'ms@2.1.3', 'wrap@1.0.0'])
})

test('a scan in parts keeps a repository\'s Stasis builds still to be made with it, a part after watching them though it reads none of it', async () => {
  const progress = progressStore(), repos = { 1: stasisRepo(PENDING) }, stores = { lockfiles: lineStore(), progress }
  await linesOf(sourceOf(repos, { assess: neverAssessed, ...stores }), { partMs: 100 })
  assert.deepEqual(progress.written[0].repos[0].building, { commit: 'a'.repeat(40), configs: ['stasis.config.json'] })
  const builds = buildsOf([{ name: 'wrap', version: '1.0.0' }])
  builds.made()
  const again = sourceOf(repos, { assess: () => delay(20, noneFound), ...stores, stasisBuilt: builds.built })
  await linesOf(again, { partMs: 5000, stasisEveryMs: 5 })
  assert.deepEqual([again.opened, builds.asked], [[], [{ repoId: 1, commit: 'a'.repeat(40), config: 'stasis.config.json' }]], 'GitHub asked nothing; the build asked once, made')
})

test('a queue gives those added first before the rest, each in the order added', async () => {
  const items = queue(new AbortController().signal)
  for (const [item, first] of [[1, false], [2, true], [3, false], [4, true]]) items.add(item, first)
  items.close()
  const taken = []
  for (let item = await items.take(); item !== undefined; item = await items.take()) taken.push(item)
  assert.deepEqual(taken, [2, 4, 1, 3])
})

test('downloads of packages given first, or hurried once given, are readied before the rest, at once and one by one, each name once', async () => {
  const asked = [], given = []
  let open
  const gate = new Promise(resolve => { open = resolve })
  const source = {
    // The first lookup held, while more are added; scoped names left to ready one by one.
    async atOnce(names, ready) { asked.push(`at once ${names.join(' ')}`); if (asked.length === 1) await gate; for (const name of names) if (!name.startsWith('@')) ready(name) },
    one(name) { asked.push(`one ${name}`); return Promise.resolve() },
  }
  const readying = readyingDownloads(source, new AbortController().signal, item => { given.push(item.name) }, { busy: () => false, retries: 0, waitMs: 0 })
  readying.add([{ name: '@s/a' }, { name: '@s/b' }, { name: 'plain' }])
  // Its lookup under way, held.
  await setImmediate()
  readying.add([{ name: '@s/c' }])
  readying.add([{ name: '@s/d' }], true)
  readying.hurry(['@s/b', 'gone'])
  open()
  await readying.close()
  assert.deepEqual(asked.filter(each => each.startsWith('at once')), ['at once @s/a @s/b plain', 'at once @s/d', 'at once @s/c'],
    'those first before those added before them; one hurried while asked at once not asked again')
  assert.equal(asked.find(each => each.startsWith('one')), 'one @s/b', 'hurried before @s/a, asked one by one with it')
  assert.deepEqual(given.toSorted(), ['@s/a', '@s/b', '@s/c', '@s/d', 'plain'])
  assert.equal(asked.filter(each => each === 'one @s/b').length, 1)
})

// A repository whose lockfile locks two unscoped packages and a scoped one.
const scopedRepo = { 1: repoOf({ 'package-lock.json': lockfileOf(['left-pad@1.3.0', 'is-number@7.0.0', '@scope/slow@1.0.0']) }) }

test('a package is assessed once its downloads are readied, those readied at once going on while npm is waited on for another', async () => {
  const told = []
  const source = sourceOf(scopedRepo, { assess: ({ name }) => { told.push(`assess ${name}`); return Promise.resolve(noneFound) } })
  let busy = true
  source.downloads = {
    atOnce(names, ready) {
      told.push(`at once ${names.join(' ')}`)
      for (const name of names) if (!name.startsWith('@')) { told.push(`ready ${name}`); ready(name) }
      return Promise.resolve()
    },
    one(name) {
      if (busy) { busy = false; told.push(`busy ${name}`); return Promise.reject(new NpmRiskError('upstream-busy')) }
      told.push(`ready ${name}`)
      return Promise.resolve()
    },
  }
  const risks = risksOf(await linesOf(source))
  assert.deepEqual(risks.map(line => [line.name, line.error ?? line.score]), [['@scope/slow', 0], ['is-number', 0], ['left-pad', 0]])
  assert.deepEqual(told.slice(0, 3), ['at once left-pad is-number @scope/slow', 'ready left-pad', 'ready is-number'])
  const at = what => told.indexOf(what)
  assert.ok(at('assess left-pad') > at('ready left-pad') && at('assess @scope/slow') > at('ready @scope/slow'), 'each assessed once readied')
  assert.ok(at('assess left-pad') < at('ready @scope/slow') && at('assess is-number') < at('ready @scope/slow'), 'not after the one npm asked to wait on')
  assert.ok(at('busy @scope/slow') < at('ready @scope/slow'), 'asked again after a wait')
})

test('packages whose downloads couldn\'t be readied are assessed all the same, asking their own', async () => {
  const assessed = [], unavailable = () => Promise.reject(new NpmRiskError('upstream-unavailable'))
  const lines = await linesOf(sourceOf(scopedRepo, { assess: noting(assessed), downloads: { atOnce: unavailable, one: unavailable } }))
  assert.deepEqual(assessed.toSorted(), ['@scope/slow@1.0.0', 'is-number@7.0.0', 'left-pad@1.3.0'])
  assert.deepEqual(lines.at(-1), { type: 'done' })
})

// An advisory of left-pad's its own repository published.
const ofRepository = id => ({ ecosystem: 'npm', source: 'repository', name: 'left-pad', id, aliases: [], title: 'Malware', severity: 'critical', cwe: [], malware: true, versions: ['1.3.0'] })
const advisedIds = lines => ofType(lines, 'advisories').map(({ advisories }) => advisories.map(({ id }) => id))
const twoLockfiles = { 1: repoOf({ 'package-lock.json': npmLockfile, 'web/pnpm-lock.yaml': pnpmLockfile }) }

test('a lockfile’s packages of npm’s registry or a mirror are asked of npm’s advisories at once, malware’s flagged', async () => {
  const source = sourceOf(twoLockfiles, { advisories: {
    // Malware's as upstream tells it.
    'left-pad': [{ id: 'GHSA-left-pad', title: 'Malware in left-pad', severity: 'high', cwe: ['CWE-506'], malware: true, versions: ['1.3.0'] }],
    'is-number': [{ id: 'GHSA-is-number', title: 'ReDoS in is-number', severity: 'moderate', cwe: ['CWE-1333'], versions: ['7.0.0', '6.0.0'] }],
  } })
  const lines = await linesOf(source)
  // The git dependency isn't npm's to tell of; the mirror's is asked by its name.
  assert.deepEqual(source.audited, [
    [{ name: 'left-pad', versions: ['1.3.0'] }, { name: 'mirrored', versions: ['2.0.0'] }],
    [{ name: 'is-number', versions: ['7.0.0'] }, { name: 'left-pad', versions: ['1.3.0'] }],
  ])
  const told = ofType(lines, 'advisories')
  assert.deepEqual(told.map(({ path, advisories }) => [path, advisories.map(({ id, name, versions, malware }) => [id, name, versions, malware])]), [
    ['package-lock.json', [['GHSA-left-pad', 'left-pad', ['1.3.0'], true]]],
    ['web/pnpm-lock.yaml', [['GHSA-is-number', 'is-number', ['7.0.0'], false], ['GHSA-left-pad', 'left-pad', ['1.3.0'], true]]],
  ])
  assert.ok(lines.findIndex(line => line.type === 'advisories') > lines.findLastIndex(line => line.type === 'lockfile'), 'once its lockfiles are told')
})

test('a lockfile whose advisories npm doesn’t answer is told so, and the scan goes on', async () => {
  const lines = await linesOf(sourceOf(onePnpmRepo, { advisoriesFail: true }))
  assert.deepEqual(lines.find(line => line.type === 'advisories'), { type: 'advisories', repo: 1, path: 'pnpm-lock.yaml', error: 'upstream-unavailable' })
  assert.deepEqual(lines.at(-1), { type: 'done' })
})

test('why npm’s advisories couldn’t be had for a lockfile is told with it', async () => {
  const source = sourceOf(onePnpmRepo)
  source.advisories = () => Promise.reject(new NpmRiskError('upstream-timeout', 'No answer from npm’s registry and OSV within 30 s'))
  const lines = await linesOf(source)
  assert.deepEqual(lines.find(line => line.type === 'advisories'),
    { type: 'advisories', repo: 1, path: 'pnpm-lock.yaml', error: 'upstream-timeout', detail: 'No answer from npm’s registry and OSV within 30 s' })
  assert.deepEqual(lines.at(-1), { type: 'done' })
})

test('a lockfile’s npm audit isn’t held up by other lockfiles’ repositories’ advisories being looked up', async t => {
  const paths = ['a', 'b', 'c', 'd', 'e', 'f'].map(dir => `${dir}/pnpm-lock.yaml`)
  const looking = Promise.withResolvers()
  t.after(looking.resolve)
  let looked = 0
  const source = sourceOf({ 1: pnpmRepoAt(paths) }, { repositories: async () => { looked++; await looking.promise; return { advisories: [], again: false } } })
  const lines = linesOf(source)
  for (let wait = 0; wait < 200 && source.audited.length < paths.length; wait++) await delay(5)
  assert.equal(source.audited.length, paths.length, 'every lockfile’s npm audit asked while repositories are still looked up')
  assert.equal(looked, 4, 'those looked up four at a time')
  looking.resolve()
  const told = await lines
  assert.deepEqual(ofType(told, 'advisories').map(line => line.path), paths)
  assert.deepEqual(told.at(-1), { type: 'done' })
})

test('a lockfile’s advisories are told with its repositories’ as known, again as GitHub answers while packages are still assessed, and once more once the rest is done where changed', async () => {
  // Packages assessed once web's lockfile is told again, or a while on, lest it hang.
  const assessing = Promise.withResolvers()
  setTimeout(assessing.resolve, 2000).unref()
  const source = sourceOf(twoLockfiles, { assess: () => assessing.promise.then(() => noneFound), advisories: isNumberAdvised })
  // Each lockfile's left-pad's repository's one known; web's not all fresh,
  // one more found as GitHub answers, and its packages' repositories not
  // all known till they're assessed, one more then.
  const asked = [], web = [['GHSA-known'], ['GHSA-known', 'GHSA-found'], ['GHSA-known', 'GHSA-found', 'GHSA-later']]
  source.repositories = (packages, _signal, wait) => {
    const at = asked.filter(([of]) => of === 'web').length, isWeb = packages.some(({ name }) => name === 'is-number')
    asked.push([isWeb ? 'web' : 'root', wait])
    return Promise.resolve({ advisories: (isWeb ? web[at] : ['GHSA-known']).map(ofRepository), again: isWeb && at < 2 })
  }
  const lines = []
  for await (const line of scan(source)) {
    lines.push(line)
    if (line.type === 'advisories' && line.advisories.length === 3) assessing.resolve()
  }
  const told = ofType(lines, 'advisories')
  assert.deepEqual(told.map(({ path, advisories }) => [path, advisories.map(({ id, malware }) => [id, malware])]), [
    ['package-lock.json', [['GHSA-known', true]]],
    ['web/pnpm-lock.yaml', [['GHSA-is-number', false], ['GHSA-known', true]]],
    ['web/pnpm-lock.yaml', [['GHSA-is-number', false], ['GHSA-known', true], ['GHSA-found', true]]],
    ['web/pnpm-lock.yaml', [['GHSA-is-number', false], ['GHSA-known', true], ['GHSA-found', true], ['GHSA-later', true]]],
  ])
  assert.deepEqual(asked, [['root', false], ['web', false], ['web', true], ['web', true]])
  assert.ok(lines.indexOf(told[2]) < lines.findIndex(line => line.type === 'risk'), 'while the packages are still assessed')
  assert.ok(lines.indexOf(told[3]) > lines.findLastIndex(line => line.type === 'risk'), 'once they are')
  assert.deepEqual(lines.at(-1), { type: 'done' })
})

test('a lockfile’s advisories are told without its repositories’ where those can’t be had, asked again twice at most', async () => {
  const asked = []
  const lines = await linesOf(sourceOf(onePnpmRepo, { advisories: isNumberAdvised,
    repositories(_packages, _signal, wait) { asked.push(wait); return Promise.reject(new Error('down')) } }))
  assert.deepEqual(advisedIds(lines), [['GHSA-is-number']])
  assert.deepEqual(asked, [false, true, true])
  assert.deepEqual(lines.at(-1), { type: 'done' })
})

test('a lockfile’s advisories told with its repositories’ are told as they were where those can’t be had again', async () => {
  const asked = []
  const lines = await linesOf(sourceOf(onePnpmRepo, { advisories: isNumberAdvised, repositories(_packages, _signal, wait) {
    asked.push(wait)
    return wait ? Promise.reject(new Error('down')) : Promise.resolve({ advisories: [ofRepository('GHSA-known')], again: true })
  } }))
  assert.deepEqual(advisedIds(lines), [['GHSA-is-number', 'GHSA-known']])
  assert.deepEqual(asked, [false, true, true])
})

test('a lockfile’s advisories still to be had again as a part ends are had by the next, told where they changed', async () => {
  const asked = [], progress = progressStore()
  const stores = { lockfiles: lineStore(), audits: lineStore(), progress }
  const sourceWith = (part, repositories) => sourceOf(onePnpmRepo, { advisories: isNumberAdvised, ...stores,
    repositories(_packages, signal, wait) { asked.push([part, wait]); return repositories(wait, signal) } })
  // GitHub still giving as the first part ends; given by the next.
  const first = sourceWith('first', (wait, signal) => (wait ? never(signal) : Promise.resolve({ advisories: [ofRepository('GHSA-known')], again: true })))
  const part = await linesOf(first, { partMs: 100 })
  assert.deepEqual(part.at(-1), { type: 'continue' })
  assert.deepEqual(advisedIds(part), [['GHSA-is-number', 'GHSA-known']])
  assert.deepEqual(progress.written[0].repos[0].again.map(({ path, key }) => [path, key]), [['pnpm-lock.yaml', 'pnpm\u00001:pnpm-lock.yaml@2']], 'kept for the next part')
  const next = sourceWith('next', () => Promise.resolve({ advisories: [ofRepository('GHSA-known'), ofRepository('GHSA-found')], again: false }))
  const lines = await linesOf(next, { partMs: 5000 })
  assert.deepEqual(ofType(lines, 'advisories').map(({ path, advisories }) => [path, advisories.map(({ id }) => id)]),
    [['pnpm-lock.yaml', ['GHSA-is-number', 'GHSA-known', 'GHSA-found']]])
  assert.deepEqual([next.opened, next.audited], [[], []], 'GitHub asked nothing of the repository, nor npm of its advisories, as kept')
  assert.deepEqual(asked, [['first', false], ['first', true], ['next', false]])
  assert.deepEqual(lines.at(-1), { type: 'done' })
})

// A Dependabot alert, as dependabot-alerts.ts reads one, of `name` in
// `manifest`, its advisory `ghsa`.
const alertOf = (number, name, ghsa, manifest, more = {}) => ({ number, url: `https://github.com/org/one/security/dependabot/${number}`, manifest, name, ghsa,
  aliases: [], title: `${name}'s`, severity: 'high', cwe: [], ...more })

// What a scan of one repository told, by type, but risks: its advisories and
// alerts, told after its lockfiles as each is had, in that order.
const toldTypes = lines => {
  const types = lines.filter(line => line.type !== 'risk').map(line => line.type)
  const from = types.findIndex(type => type === 'advisories' || type === 'dependabot')
  return [...types.slice(0, from), ...types.slice(from, from + 2).toSorted(), ...types.slice(from + 2)]
}

test('a repository\'s Dependabot alerts are told once its lockfiles are, each with the versions its lockfile locks that it covers, malware\'s flagged', async () => {
  const lines = await linesOf(sourceOf({ 1: pnpmRepo({ dependabot: [
    alertOf(1, 'is-number', 'GHSA-is-number', 'pnpm-lock.yaml', { range: '>= 7.0.0, < 7.0.1' }),
    alertOf(2, 'left-pad', 'GHSA-left-pad', 'pnpm-lock.yaml', { range: '< 1.3.0' }),
    alertOf(3, 'left-pad', 'GHSA-malware', 'web/package.json', { range: '>= 0', cwe: ['CWE-506'], dev: true }),
  ] }) }, { advisories: isNumberAdvised }))
  assert.deepEqual(toldTypes(lines), ['repos', 'repo', 'lockfile', 'advisories', 'dependabot', 'done'])
  const { alerts, ...told } = lines.find(line => line.type === 'dependabot')
  assert.deepEqual(told, { type: 'dependabot', repo: 1 })
  assert.deepEqual(alerts.map(({ number, versions, malware }) => [number, versions, malware]), [[1, ['7.0.0'], false], [2, [], false], [3, [], true]],
    'none where its range covers none locked, or it is of no lockfile read')
})

test('a repository\'s Dependabot alerts that couldn\'t be had are told so, the rest of it told and the scan going on', async () => {
  const lines = await linesOf(sourceOf({
    1: pnpmRepo({ dependabot: new GithubApiError(403, 'dependabot-forbidden') }),
    2: pnpmRepo({ fullName: 'org/two', dependabot: githubUnreachable(new TypeError('fetch failed'), Date.now()) }),
    3: pnpmRepo({ fullName: 'org/three' }),
  }))
  const [forbidden, unreachable, ...more] = ofType(lines, 'dependabot')
  assert.deepEqual([forbidden, more], [{ type: 'dependabot', repo: 1, error: 'dependabot-forbidden' }, []])
  assert.deepEqual([unreachable.repo, unreachable.error], [2, 'github-unreachable'])
  assert.match(unreachable.detail, /^asking its Dependabot alerts: TypeError: fetch failed, after/u, 'while doing what, as a repository\'s failure says')
  assert.equal(ofType(lines, 'lockfile').length, 3)
  assert.deepEqual(lines.at(-1), { type: 'done' }, 'none told of the one not asked')
})

test('a repository\'s Dependabot alerts are told only where access to them, checked again just before, holds; where it was withdrawn since, why not, the rest of it told', async () => {
  const revoked = new GithubApiError(403, 'dependabot-forbidden', null, '@ada\'s access to this repository (read) doesn\'t let them see its Dependabot alerts on GitHub')
  const lines = await linesOf(sourceOf({ 1: pnpmRepo({ dependabot: [alertOf(1, 'left-pad', 'GHSA-left-pad', 'pnpm-lock.yaml')], dependabotRevoked: revoked }) }))
  assert.deepEqual(lines.find(line => line.type === 'dependabot'), { type: 'dependabot', repo: 1, error: 'dependabot-forbidden',
    detail: 'checking access to its Dependabot alerts again: @ada\'s access to this repository (read) doesn\'t let them see its Dependabot alerts on GitHub' })
  assert.deepEqual(toldTypes(lines), ['repos', 'repo', 'lockfile', 'advisories', 'dependabot', 'done'])
})

test('a team\'s repository tells the Dependabot alerts of its directories, or above them, as its lockfiles', async () => {
  const lines = await linesOf(sourceOf({ 1: pnpmRepo({ paths: ['packages/app'], dependabot: ['pnpm-lock.yaml', 'packages/app/package.json', 'packages/other/package.json']
    .map((manifest, at) => alertOf(at + 1, 'left-pad', 'GHSA-left-pad', manifest)) }) }))
  assert.deepEqual(lines.find(line => line.type === 'dependabot').alerts.map(alert => alert.manifest), ['pnpm-lock.yaml', 'packages/app/package.json'])
})

test('a repository\'s stasis.config.json files are told once its lockfiles are, each what Stasis reaches of it: the versions it installs, its build still to be made, or why it failed', async () => {
  const reached = [{ name: 'left-pad', version: '1.3.0', integrity: 'sha512-x' }, { name: 'is-number', version: '7.0.0', patch: 'a'.repeat(64) }]
  const source = sourceOf({ 1: pnpmRepo({ tree: ['pnpm-lock.yaml', 'stasis.config.json', 'apps/web/stasis.config.json', 'apps/api/stasis.config.json',
    'tools/stasis.config.json', 'node_modules/x/stasis.config.json', 'docs/stasis.config.json.md', 'src/index.ts'],
  stasis: { 'stasis.config.json': { status: 'ready', dependencies: reached }, 'apps/api/stasis.config.json': { status: 'failed', error: 'commit-not-own', transient: false },
    'tools/stasis.config.json': new GithubApiError(502, 'github-unreachable') } }) })
  const lines = await linesOf(source)
  assert.deepEqual(lines.find(line => line.type === 'stasis'), { type: 'stasis', repo: 1, configs: [
    { path: 'stasis.config.json', dependencies: reached },
    { path: 'apps/web/stasis.config.json', pending: true },
    { path: 'apps/api/stasis.config.json', error: 'stasis-failed', detail: 'commit-not-own' },
    { path: 'tools/stasis.config.json', error: 'github-unreachable' },
  ] }, 'none under a node_modules, nor another file of the name')
  assert.deepEqual(lines.filter(line => line.type !== 'risk').map(line => line.type), ['repos', 'repo', 'lockfile', 'stasis', 'advisories', 'done'])
  assert.equal(source.stasisAsked.length, 4, 'each asked once')
})

test('a config whose build reaches other ecosystems than npm\'s tells their advisories after its lockfiles\', asked as a bundle\'s and kept by what is asked; none of one reaching none, or where the source asks none', async () => {
  const advised = [{ ecosystem: 'cargo', name: 'serde', version: '1.0.200', github: 'serde-rs/serde', reason: { bundle: 1 } }, { ecosystem: 'cargo', name: 'serde', version: '1.0.100' },
    { ecosystem: 'soldeer', name: 'forge-std', version: '1.9.0' }]
  const stasis = { 'stasis.config.json': { status: 'ready', dependencies: [], advised },
    'contracts/stasis.config.json': { status: 'pending', last: { commit: 'b'.repeat(40), dependencies: [], advised: [advised[2]] } },
    'web/stasis.config.json': { status: 'ready', dependencies: [] }, 'api/stasis.config.json': { status: 'ready', dependencies: [], advised: [] } }
  const repos = { 1: pnpmRepo({ tree: ['pnpm-lock.yaml', ...Object.keys(stasis)], stasis }) }
  const rustsec = { ecosystem: 'cargo', source: 'osv', id: 'RUSTSEC-2024-0001', name: 'serde', title: 'Stack overflow', severity: 'high', aliases: [], cwe: [], versions: ['1.0.100'] }
  const asked = []
  const sourceWith = advisedOf => sourceOf(repos, { ...advisedOf && { advised: (packages, signal) => {
    asked.push(packages)
    return advisedOf(packages, signal).then(advisories => ({ advisories, again: false }))
  } } })
  const caches = riskCaches()
  const lines = await linesOf(sourceWith(packages => Promise.resolve(packages.some(pkg => pkg.name === 'serde') ? [rustsec] : [])), { caches })
  assert.deepEqual(lines.find(line => line.type === 'stasis').configs, [{ path: 'stasis.config.json', dependencies: [], advised },
    { path: 'contracts/stasis.config.json', pending: true, dependencies: [], advised: [advised[2]], lastBuilt: 'b'.repeat(40) },
    { path: 'web/stasis.config.json', dependencies: [] }, { path: 'api/stasis.config.json', dependencies: [], advised: [] }], 'what each reaches of them told with its versions')
  assert.deepEqual(ofType(lines, 'advisories'), [{ type: 'advisories', repo: 1, path: 'pnpm-lock.yaml', advisories: [] },
    { type: 'advisories', repo: 1, path: 'stasis.config.json', advisories: [{ ...rustsec, malware: false }] },
    { type: 'advisories', repo: 1, path: 'contracts/stasis.config.json', advisories: [] }], 'a pending build\'s as the last built tells them; none of one told none, nor of one reaching none')
  assert.deepEqual(asked, [[{ ecosystem: 'cargo', name: 'serde', versions: ['1.0.100', '1.0.200'], github: 'serde-rs/serde' }, { ecosystem: 'soldeer', name: 'forge-std', versions: ['1.9.0'] }],
    [{ ecosystem: 'soldeer', name: 'forge-std', versions: ['1.9.0'] }]], 'each package once with its versions and the repository one names, as a bundle\'s audit asks')
  await linesOf(sourceWith(() => Promise.reject(new Error('asked again'))), { caches })
  assert.equal(asked.length, 2, 'asked again of none kept')
  const failed = await linesOf(sourceWith(() => Promise.reject(new NpmRiskError('upstream-timeout', 'No answer within 30 s'))))
  assert.deepEqual(failed.filter(line => line.type === 'advisories' && line.path.endsWith('stasis.config.json')).map(({ path, error, detail }) => [path, error, detail]),
    [['stasis.config.json', 'upstream-timeout', 'No answer within 30 s'], ['contracts/stasis.config.json', 'upstream-timeout', 'No answer within 30 s']], 'why not, where they couldn\'t be had')
  assert.deepEqual(ofType(await linesOf(sourceWith(null)), 'advisories').map(line => line.path), ['pnpm-lock.yaml'], 'none where the source asks none')
})

// A repository with one stasis.config.json whose build reaches forge-std of GitHub's,
// and a source answering its advisories as `answer` (by how many were asked, and
// whether it waits), each time asked noted in `asked`.
const forgeStd = [{ ecosystem: 'github', name: 'foundry-rs/forge-std', version: '1.9.0' }]
const ofForgeStd = id => ({ ecosystem: 'github', source: 'repository', id, name: 'foundry-rs/forge-std', title: 'Bug', severity: 'high', aliases: [], cwe: [], versions: ['1.9.0'] })
const forgeStdRepo = { 1: pnpmRepo({ tree: ['pnpm-lock.yaml', 'stasis.config.json'], stasis: { 'stasis.config.json': { status: 'ready', dependencies: [], advised: forgeStd } } }) }
function advisedSource(asked, answer, more = {}) {
  return sourceOf(forgeStdRepo, { ...more, advised: (_packages, signal, wait) => {
    const at = asked.length
    asked.push(wait)
    return answer(at, wait, signal)
  } })
}
const configAdvisories = lines => ofType(lines, 'advisories').filter(line => line.path === 'stasis.config.json').map(line => line.advisories?.map(({ id }) => id) ?? line.error)

test('a config\'s advisories whose repositories\' listings weren\'t all known fresh are told as known, had again waiting on GitHub, told again where changed, and kept only once known fresh', async () => {
  const asked = [], audits = lineStore()
  const answers = [[['GHSA-known'], true], [['GHSA-known'], true], [['GHSA-known', 'GHSA-found'], false]]
  const lines = await linesOf(advisedSource(asked, at => {
    const [ids, again] = answers[at]
    return Promise.resolve({ advisories: ids.map(ofForgeStd), again })
  }, { audits }))
  assert.deepEqual(configAdvisories(lines), [['GHSA-known'], ['GHSA-known', 'GHSA-found']], 'told as known, then again once changed')
  assert.deepEqual(asked, [false, true, true], 'waiting on GitHub when had again')
  assert.deepEqual(audits.writes.filter(key => key.startsWith('advised\0')).length, 1, 'kept once, as known fresh')
  assert.deepEqual(lines.at(-1), { type: 'done' })
  const again = []
  const kept = await linesOf(advisedSource(again, () => Promise.reject(new Error('asked again')), { audits }))
  assert.deepEqual([configAdvisories(kept), again], [[['GHSA-known', 'GHSA-found']], []], 'a scan after tells it as kept, asking nothing')
})

test('a config\'s advisories never known fresh are asked again twice at most, told as known where they can\'t be had again, and kept by none', async () => {
  const asked = [], audits = lineStore()
  const lines = await linesOf(advisedSource(asked, (at, wait) => (wait ? Promise.reject(new Error('down'))
    : Promise.resolve({ advisories: [ofForgeStd('GHSA-known')], again: true })), { audits }))
  assert.deepEqual([configAdvisories(lines), asked], [[['GHSA-known']], [false, true, true]])
  assert.deepEqual(audits.writes.filter(key => key.startsWith('advised\0')), [], 'none kept, so a scan after asks again')
  const again = []
  await linesOf(advisedSource(again, () => Promise.resolve({ advisories: [], again: false }), { audits }))
  assert.deepEqual(again, [false])
})

test('a config\'s advisories still to be had again as a part ends are had by the next of its build as kept, told where they changed', async () => {
  const asked = [], progress = progressStore(), stores = { lockfiles: lineStore(), audits: lineStore(), progress }
  // GitHub still giving as the first part ends; given by the next.
  const first = advisedSource(asked, (_at, wait, signal) => (wait ? never(signal) : Promise.resolve({ advisories: [ofForgeStd('GHSA-known')], again: true })), stores)
  const part = await linesOf(first, { partMs: 100 })
  assert.deepEqual(part.at(-1), { type: 'continue' })
  assert.deepEqual(configAdvisories(part), [['GHSA-known']])
  assert.deepEqual(progress.written.at(-1).repos[0].again.map(({ path, commit }) => [path, commit]), [['stasis.config.json', 'a'.repeat(40)]], 'kept for the next part, with its build\'s commit')
  const built = []
  const next = advisedSource(asked, () => Promise.resolve({ advisories: [ofForgeStd('GHSA-known'), ofForgeStd('GHSA-found')], again: false }), { ...stores,
    stasisBuilt: build => { built.push(build); return Promise.resolve({ status: 'ready', dependencies: [], advised: forgeStd }) } })
  const lines = await linesOf(next, { partMs: 5000 })
  assert.deepEqual(configAdvisories(lines), [['GHSA-known', 'GHSA-found']])
  assert.deepEqual([next.opened, built], [[], [{ repoId: 1, commit: 'a'.repeat(40), config: 'stasis.config.json' }]], 'GitHub asked nothing of the repository; its build read as kept')
  assert.deepEqual(asked, [false, true, false])
  assert.deepEqual(lines.at(-1), { type: 'done' })
})

test('a stasis.config.json naming its lockfiles tells them from the repository\'s root, as its builds install from those alone', async () => {
  const configsOf = async source => (await linesOf(source)).find(line => line.type === 'stasis').configs
  const repo = repoOf({ 'pnpm-lock.yaml': pnpmLockfile, 'stasis.config.json': '{}',
    'apps/web/stasis.config.json': JSON.stringify({ entries: { 'index.ts': {} }, lockfiles: ['../../pnpm-lock.yaml'] }) },
  { tree: ['pnpm-lock.yaml', 'apps/web/pnpm-lock.yaml', 'apps/web/stasis.config.json', 'stasis.config.json'] })
  const configs = await configsOf(sourceOf({ 1: repo }))
  assert.deepEqual(configs.map(({ path, lockfiles }) => [path, lockfiles ?? null]), [['apps/web/stasis.config.json', ['pnpm-lock.yaml']], ['stasis.config.json', null]])
  // Kept by its commit: each asked of GitHub once, whichever instance reads it.
  const configLockfiles = lineStore(), read = []
  for (const commit of ['a', 'a', 'b']) {
    const kept = sourceOf({ 1: { ...repo, commit: commit.repeat(40) } }, { configLockfiles })
    assert.deepEqual(await configsOf(kept), configs)
    read.push(kept.read.filter(path => path.endsWith('stasis.config.json')).length)
  }
  assert.deepEqual(read, [2, 0, 2])
  const named = text => namedLockfiles('app/stasis.config.json')(text)
  assert.deepEqual([named('{"lockfiles":["./yarn.lock","../package-lock.json"]}'), named('{"lockfiles":["../../x.lock"]}'), named('{"lockfiles":[]}'), named('{"lockfiles":"yarn.lock"}'), named('not json')],
    [['app/yarn.lock', 'package-lock.json'], null, null, null, null], 'none out of the repository, nor of what isn\'t a list')
})

test('a team\'s repository tells the stasis.config.json files of its directories, or above them, as its lockfiles', async () => {
  const source = sourceOf({ 1: pnpmRepo({ paths: ['apps/web'], tree: ['stasis.config.json', 'apps/web/stasis.config.json', 'apps/web/sub/stasis.config.json', 'apps/api/stasis.config.json'] }) })
  const { configs } = (await linesOf(source)).find(line => line.type === 'stasis')
  assert.deepEqual(configs.map(config => config.path), ['stasis.config.json', 'apps/web/stasis.config.json', 'apps/web/sub/stasis.config.json'])
})

test('a repository whose files couldn\'t be listed tells why in its Stasis line; one with no stasis.config.json, or read with no Stasis, tells none', async () => {
  const source = sourceOf({ 1: pnpmRepo({ tree: new GithubApiError(429, 'github-rate-limited') }), 2: pnpmRepo({ fullName: 'org/two', tree: ['pnpm-lock.yaml'] }), 3: pnpmRepo({ fullName: 'org/three' }) })
  const lines = ofType(await linesOf(source), 'stasis')
  assert.deepEqual(lines, [{ type: 'stasis', repo: 1, error: 'github-rate-limited' }])
  assert.deepEqual(source.stasisAsked, [], 'no build asked for of none')
})

test('a scan that fails as a whole throws once its lines are read', async () => {
  const source = { repos: () => Promise.reject(new Error('database gone')), open: assert.fail, version: assert.fail, assess: assert.fail }
  await assert.rejects(linesOf(source), /database gone/u)
})

test('Risk is a manage page whose scopes are pages of their own: all, a team\'s by its slug, a repository\'s by its id, or one to choose', () => {
  const parse = path => parseManagedRoute(new URL(`https://triage.example${path}`))
  for (const [path, route] of [
    ['/manage/risk/all', { view: 'manage-repo-risk', riskScope: 'all' }],
    ['/manage/risk/team', { view: 'manage-repo-risk' }],
    ['/manage/risk/team/a1b2c3d4', { view: 'manage-repo-risk', riskScope: 'team', riskTarget: 'a1b2c3d4' }],
    ['/manage/risk/repository', { view: 'manage-repo-risk', riskScope: 'repo' }],
    ['/manage/risk/repository/42', { view: 'manage-repo-risk', riskScope: 'repo', riskTarget: 42 }],
  ]) {
    assert.deepEqual(parse(path), route, path)
    assert.equal(managedRoutePath(route), path, `${path}, back`)
  }
  assert.deepEqual(parse('/manage/risk/team/a1b2c3d4/'), { view: 'manage-repo-risk', riskScope: 'team', riskTarget: 'a1b2c3d4' }, 'a trailing slash')
  for (const path of ['/manage/risk', '/manage/repositories/risk']) {
    assert.deepEqual(parse(path), { view: 'manage-repo-risk' }, `${path} opens a team to choose`)
  }
  assert.equal(managedRoutePath({ view: 'manage-repo-risk', riskScope: 'team' }), '/manage/risk/team', 'a team to choose, named or not')
  for (const path of ['/manage/risk/all/1', '/manage/risk/repo/1', '/manage/risk/repository/0', '/manage/risk/repository/x', '/manage/risk/team/a.b', '/manage/risk/team/a/b', '/manage/risk/organization']) {
    assert.equal(parse(path), null, path)
  }
  for (const route of [{ riskScope: 'all', riskTarget: 1 }, { riskScope: 'team', riskTarget: 'a/b' }, { riskScope: 'team', riskTarget: 1 },
    { riskScope: 'repo', riskTarget: '42' }, { riskScope: 'repo', riskTarget: 0 }, { riskScope: 'org' }]) {
    assert.equal(managedRoutePath({ view: 'manage-repo-risk', ...route }), null, JSON.stringify(route))
  }
})

// A managed server with one signed-in user of `role`, asked for repository
// risk, its answers' text Brotli-decoded where encoded.
async function server(t, role) {
  const db = openDb(t), handler = routesOf(db), session = await signIn(db, 'admin', { role })
  const ask = async ({ method = 'GET', signedIn = true, query = '' } = {}) => {
    const { status, headers, bytes } = await request(handler, `/api/admin/repositories/risk${query}`, { method, session: signedIn ? session : null, csrf: null })
    return { status, headers, text: (headers['content-encoding'] === 'br' ? brotliDecompressSync(bytes) : bytes).toString() }
  }
  return Object.assign(ask, { db, handler, session, userId: session.userId })
}
const linesIn = answer => answer.text.split('\n').filter(Boolean).map(line => JSON.parse(line))

// GitHub giving `files` of org/repo, at any commit; each asked of it noted in `read`, `path@commit`.
const servingFiles = (t, files, read = []) => mockGithub(t, ({ pathname, searchParams }) => {
  if (pathname === '/repositories/1' || pathname === '/repos/org/repo') return publicMetadata
  const path = decodeURIComponent(pathname.replace(/^\/repos\/org\/repo\/contents\//u, ''))
  read.push(`${path}@${searchParams.get('ref')}`)
  if (!(path in files)) return null
  const bytes = Buffer.from(files[path])
  return { type: 'file', path, size: bytes.length, sha: sha1(`blob ${bytes.length}\0${files[path]}`), encoding: 'base64', content: bytes.toString('base64') }
})

test('repository risk is answered to admins, as lines, and to a team\'s managers of that team alone', async t => {
  const ask = await server(t, 'admin')
  const answer = await ask()
  assert.equal(answer.status, 200)
  assert.equal(answer.headers['content-type'], 'application/x-ndjson')
  assert.deepEqual(linesIn(answer), [{ type: 'repos', repos: [] }, { type: 'done' }])
  const read = await readLines(t, ask.handler, '/api/admin/repositories/risk', cookieOf(ask.session))
  assert.deepEqual([read.status, read.lines, read.ended], [200, linesIn(answer), true], 'and as a browser reads it off a real listener')
  for (const id of ['8f14e45f-ceea-467f-a8c1-5d0e9f4e3b1a', 'not one/of ours']) {
    assert.equal((await ask({ query: `?scan=${encodeURIComponent(id)}` })).text, answer.text, 'a scan\'s id, or one not taken as such, answered alike')
  }
  assert.equal((await ask({ signedIn: false })).status, 401)
  assert.equal((await ask({ method: 'POST' })).status, 405)
  assert.equal((await ask({ query: '?kept=1' })).text, answer.text, 'what is kept asked for: none of none')
  assert.equal((await ask({ query: '?kept=1&packed=1' })).text, answer.text, 'and packed (risk-lines.js), where there is anything to')
  for (const query of ['?kept=yes', '?packed=yes']) assert.equal((await ask({ query })).status, 400, query)
  const manager = await server(t, 'manage')
  assert.equal((await manager()).status, 403)
  const now = Date.now()
  for (const [id, hidden, member] of [['mine', false, true], ['hidden', true, true], ['theirs', false, false]]) {
    await manager.db.createTeam(id, id, now)
    if (hidden) await manager.db.setTeamHidden(id, true, now)
    if (member) await manager.db.setTeamMember(id, manager.userId, { dependencies: false, security: false })
  }
  const scanned = await manager({ query: '?team=mine' })
  assert.equal(scanned.status, 200, 'their own team\'s')
  assert.deepEqual(linesIn(scanned), [{ type: 'repos', repos: [] }, { type: 'done' }])
  for (const query of ['?team=hidden', '?team=theirs', '?team=gone', '?repo=1', '?team=mine&repo=1']) {
    assert.equal((await manager({ query })).status, 403, query)
  }
  for (const role of ['triage', 'view']) {
    const member = await server(t, role)
    await member.db.createTeam('mine', 'mine', now)
    await member.db.setTeamMember('mine', member.userId, { dependencies: true, security: true })
    assert.equal((await member({ query: '?team=mine' })).status, 403, role)
  }
})

test('a team\'s manager reads what a scan of it found, of its repositories and directories alone, as an admin naming the team does', async t => {
  const commit = 'a'.repeat(40), now = Date.now()
  const files = { 'web/yarn.lock': '# yarn lockfile v1\n', 'yarn.lock': '# yarn lockfile v1\n' }
  servingFiles(t, files)
  for (const role of ['manage', 'admin']) {
    const ask = await server(t, role)
    for (const each of [orgRepo, { ...orgRepo, repoId: 2, fullName: 'org/other' }]) await ask.db.selectRepo(each, now)
    await ask.db.createTeam('mine', 'mine', now)
    await ask.db.setTeamMember('mine', ask.userId, { dependencies: false, security: false })
    await ask.db.setTeamRepo('mine', 1, 'web')
    const lockfile = (path, repoId = 1, team = '&team=mine') => ask({ query: `/lockfile?repoId=${repoId}&commit=${commit}&path=${path}${team}` })
    assert.deepEqual(JSON.parse((await lockfile('web/yarn.lock')).text), { text: files['web/yarn.lock'], manifest: null }, `${role}: in its directory`)
    assert.equal((await lockfile('yarn.lock')).status, 200, `${role}: above it, as a workspace's root lockfile locks it too`)
    assert.equal((await lockfile('other/yarn.lock')).status, 403, `${role}: beside it`)
    assert.equal((await lockfile('yarn.lock', 2)).status, 404, `${role}: another repository`)
    assert.equal((await ask({ query: `/stasis?repoId=1&commit=${commit}&path=other/stasis.config.json&team=mine` })).status, 403, `${role}: a config beside it`)
    assert.equal((await ask({ query: `/stasis?repoId=2&commit=${commit}&path=stasis.config.json&team=mine` })).status, 404, `${role}: a config of another repository`)
    // Naming no team, an admin's of any connected repository; a manager's none.
    assert.equal((await lockfile('other/yarn.lock', 1, '')).status, role === 'admin' ? 404 : 403, `${role}: no team named`)
  }
})

test('what Stasis reaches of a repository\'s stasis.config.json files at a commit is asked of admins alone, of a connected repository, by up to 50 paths', async t => {
  const ask = await server(t, 'admin')
  const commit = 'a'.repeat(40)
  const asked = `/stasis?repoId=1&commit=${commit}&path=stasis.config.json`
  const distinct = count => Array.from({ length: count }, (_, at) => `&path=d${at}/stasis.config.json`).join('')
  for (const query of ['/stasis', `/stasis?repoId=1&commit=${commit}`, '/stasis?repoId=1&path=stasis.config.json', `/stasis?repoId=x&commit=${commit}&path=stasis.config.json`,
    `/stasis?repoId=1&commit=${'A'.repeat(40)}&path=stasis.config.json`, `/stasis?repoId=1&commit=${commit}&path=package.json`,
    `/stasis?repoId=1&commit=${commit}&path=node_modules/x/stasis.config.json`, `${asked}&path=stasis.config.json`, `/stasis?repoId=1&commit=${commit}${distinct(51)}`]) {
    assert.equal((await ask({ query })).status, 400, query)
  }
  assert.equal((await ask({ query: `/stasis?repoId=1&commit=${commit}${distinct(50)}` })).status, 404, 'fifty asked at once, of none connected')
  assert.equal((await ask({ query: asked, signedIn: false })).status, 401)
  assert.equal((await ask({ query: asked, method: 'POST' })).status, 405)
  const manager = await server(t, 'manage')
  assert.equal((await manager({ query: asked })).status, 403)
})

test('a lockfile a scan reads is read at a commit, by admins, of a connected repository, with the package.json beside a yarn.lock or npm 6’s lockfile, and Yarn 4’s .yarnrc.yml', async t => {
  const ask = await server(t, 'admin')
  const commit = 'a'.repeat(40)
  const asked = `/lockfile?repoId=1&commit=${commit}&path=web/yarn.lock`
  for (const path of ['package.json', 'bun.lock', '../yarn.lock', './yarn.lock', '/yarn.lock', 'a//yarn.lock']) {
    assert.equal((await ask({ query: `/lockfile?repoId=1&commit=${commit}&path=${path}` })).status, 400, path)
  }
  assert.equal((await ask({ query: `/lockfile?repoId=1&commit=${'A'.repeat(40)}&path=yarn.lock` })).status, 400, 'a commit not in full')
  assert.deepEqual([(await ask({ query: asked })).status, (await ask({ query: asked, signedIn: false })).status, (await (await server(t, 'manage'))({ query: asked })).status],
    [404, 401, 403], 'none connected; signed out; not an admin')
  await ask.db.selectRepo(orgRepo, Date.now())
  const files = { 'web/yarn.lock': '# yarn lockfile v1\n', 'web/package.json': '{}\n' }, read = []
  servingFiles(t, files, read)
  assert.deepEqual(JSON.parse((await ask({ query: asked })).text), { text: files['web/yarn.lock'], manifest: files['web/package.json'] })
  assert.deepEqual(read.toSorted(), [`web/package.json@${commit}`, `web/yarn.lock@${commit}`])
  delete files['web/package.json']
  assert.deepEqual(JSON.parse((await ask({ query: asked })).text), { text: files['web/yarn.lock'], manifest: null }, 'none beside it')
  const npm = `/lockfile?repoId=1&commit=${commit}&path=package-lock.json`
  assert.deepEqual(JSON.parse((await ask({ query: npm })).text), { error: 'github-not-found' })
  const yarnrc = 'catalog:\n  left-pad: 1.3.0\n'
  Object.assign(files, { 'web/yarn.lock': yarn4CatalogLockfile, 'web/package.json': '{}\n', 'web/.yarnrc.yml': yarnrc, 'package-lock.json': npm6Lockfile, 'package.json': '{}\n' })
  read.length = 0
  assert.deepEqual(JSON.parse((await ask({ query: asked })).text), { text: yarn4CatalogLockfile, manifest: '{}\n', yarnrc }, 'Yarn 4’s')
  assert.deepEqual(read.toSorted(), [`web/.yarnrc.yml@${commit}`, `web/package.json@${commit}`, `web/yarn.lock@${commit}`])
  delete files['web/.yarnrc.yml']
  assert.deepEqual(JSON.parse((await ask({ query: asked })).text), { text: yarn4CatalogLockfile, manifest: '{}\n', yarnrc: null }, 'Yarn 4’s, of none')
  assert.deepEqual(JSON.parse((await ask({ query: npm })).text), { text: npm6Lockfile, manifest: '{}\n' }, 'npm 6’s')
  files['package-lock.json'] = npm6Lockfile.replace('"lockfileVersion": 1', '"lockfileVersion": 3')
  read.length = 0
  assert.deepEqual(JSON.parse((await ask({ query: npm })).text), { text: files['package-lock.json'], manifest: null }, 'a later npm’s, alone')
  assert.deepEqual(read, [`package-lock.json@${commit}`])
  // pnpm's of a branch, as its gitBranchLockfile names it.
  files['web/pnpm-lock.feature!x.yaml'] = 'lockfileVersion: \'9.0\'\n'
  const branch = await ask({ query: `/lockfile?repoId=1&commit=${commit}&path=${encodeURIComponent('web/pnpm-lock.feature!x.yaml')}` })
  assert.deepEqual([branch.status, JSON.parse(branch.text)], [200, { text: files['web/pnpm-lock.feature!x.yaml'], manifest: null }])
})

test('repository risk reads a team’s repositories or one, where there is such a team or connected repository', async t => {
  const ask = await server(t, 'admin')
  await ask.db.createTeam('team', 'Team', Date.now())
  const answer = await ask({ query: '?team=team' })
  assert.equal(answer.status, 200)
  assert.deepEqual(linesIn(answer), [{ type: 'repos', repos: [] }, { type: 'done' }], 'a team with none')
  assert.equal((await ask({ query: '?team=gone' })).status, 404)
  assert.equal((await ask({ query: '?repo=1' })).status, 404, 'none connected')
  assert.equal((await ask({ query: '?team=team&repo=1' })).status, 400)
})

test('a repository GitHub renamed is scanned by its new name, and renamed here, its old name an alias of it', async t => {
  const ask = await server(t, 'admin')
  await ask.db.selectRepo(orgRepo, Date.now())
  const empty = '4b825dc642cb6eb9a060e54bf8d69288fbee4904', head = 'a'.repeat(40)
  const asked = []
  mockGithub(t, ({ pathname }) => {
    if (!pathname.startsWith('/repos/') && !pathname.startsWith('/repositories/')) return null
    asked.push(pathname)
    if (pathname === '/repositories/1' || pathname === '/repos/org/renamed') return { ...publicMetadata, full_name: 'org/renamed' }
    if (pathname === '/repos/org/renamed/commits/heads%2Fmain') return { sha: head }
    if (pathname === `/repos/org/renamed/git/commits/${head}`) return { sha: head, tree: { sha: empty } }
    if (pathname === `/repos/org/renamed/git/trees/${empty}`) return { sha: empty, tree: [], truncated: false }
    if (pathname.startsWith('/repos/org/renamed/')) return null
    return new Response(null, { status: 301, headers: { location: `https://api.github.com/repositories/1${pathname.slice('/repos/org/repo'.length)}` } })
  })
  const scanned = await ask({ query: '?repo=1' })
  assert.equal(scanned.status, 200)
  assert.deepEqual(linesIn(scanned).find(line => line.type === 'repo'), { type: 'repo', id: 1, commit: head, lockfiles: [] })
  assert.ok(asked.includes('/repositories/1'))
  assert.ok(asked.filter(path => path.startsWith('/repos/org/repo')).every(path => path === '/repos/org/repo'), 'its old name asked once, of its metadata')
  assert.equal((await ask.db.listSelectedRepos())[0].fullName, 'org/renamed')
  assert.deepEqual((await ask.db.listRepositoryAliases()).map(({ id: _id, ...alias }) => ({ ...alias })), [{ oldRepo: 'org/repo', oldPath: '', repoId: 1, newPath: '' }])
  assert.deepEqual(linesIn(await ask({ query: '?repo=1' }))[0], { type: 'repos', repos: [{ id: 1, fullName: 'org/renamed' }] })
})

test('a repository GitHub has archived is told so as it is opened, and read no further; the rest are read', async () => {
  const source = sourceOf({ ...onePnpmRepo, 2: pnpmRepo({ fullName: 'org/old', archived: true, dependabot: [] }) })
  const lines = await linesOf(source)
  assert.deepEqual(lines[0], { type: 'repos', repos: [{ id: 1, fullName: 'org/one' }, { id: 2, fullName: 'org/old' }] })
  assert.deepEqual(ofType(lines, 'repo').map(({ id, archived = false }) => [id, archived]), [[1, false], [2, true]])
  assert.deepEqual(lines.filter(line => line.repo === 2), [], 'nothing of it: no lockfiles, alerts or Actions')
  assert.deepEqual(source.listed, [1], 'its lockfiles never listed')
  assert.equal(lines.at(-1).type, 'done')
})

test('a scan leaves out a connected repository GitHub has archived since, asking GitHub nothing of it past its metadata', async t => {
  const ask = await server(t, 'admin')
  await ask.db.selectRepo(orgRepo, Date.now())
  const asked = []
  mockGithub(t, ({ pathname }) => {
    asked.push(pathname)
    return pathname === '/repos/org/repo' || pathname === '/repositories/1' ? { ...publicMetadata, archived: true } : null
  })
  const answer = await ask({ query: '?repo=1' })
  assert.equal(answer.status, 200)
  assert.deepEqual(linesIn(answer), [{ type: 'repos', repos: [{ id: 1, fullName: 'org/repo' }] }, { type: 'repo', id: 1, archived: true }, { type: 'done' }])
  assert.deepEqual([...new Set(asked.filter(path => path.startsWith('/repos/') || path.startsWith('/repositories/')))], ['/repos/org/repo'], 'its metadata alone')
})

test('a risk line keeps of each finding what its tooltip says, bounded: the first of its files, scripts, dependencies or hosts, how many there are, its texts cut', () => {
  const files = Array.from({ length: TOLD_ROWS + 2 }, (_, at) => ({ path: `lib/${at}.js`, found: { 'child-process': [3, 9], eval: [12] }, added: { eval: [12] } }))
  assert.deepEqual(toldFinding({ id: 'held-runs-code', severity: 'high', files }),
    { id: 'held-runs-code', severity: 'high', files: files.slice(0, TOLD_ROWS).map(({ path }) => ({ path, kinds: ['child-process', 'eval'] })), count: TOLD_ROWS + 2 }, 'its kinds, not their lines')
  assert.deepEqual(toldFinding({ id: 'held-exfiltration', severity: 'critical', files: [{ path: 'a.js', found: { 'webhook-site': [1] } }] }).files, [{ path: 'a.js', services: ['webhook-site'] }])
  assert.deepEqual(toldFinding({ id: 'held-obfuscated', severity: 'high', files: [{ path: 'a.js', found: { names: 40, loop: true } }] }).files, [{ path: 'a.js', names: 40, loop: true }])
  assert.deepEqual(toldFinding({ id: 'held-install-scripts', severity: 'high', scripts: [['postinstall', 'x'.repeat(400)]], flagged: ['postinstall'] }),
    { id: 'held-install-scripts', severity: 'high', scripts: [['postinstall', `${'x'.repeat(299)}…`]], count: 1 }, 'a command cut')
  // A bundled package's scripts and the commands new to its gyp files after
  // its own, in the rows left, all counted; a major release said.
  const bundled = Array.from({ length: TOLD_ROWS }, (_, at) => ({ path: `node_modules/dep${at}`, script: 'postinstall', command: 'node run.js', ...at === 0 ? { added: true } : {} }))
  assert.deepEqual(toldFinding({ id: 'held-install-scripts', severity: 'critical', scripts: [['install', 'node-gyp rebuild']], bundled, gyp: [{ path: 'binding.gyp', command: 'node steal.js' }], flagged: [], was: [], major: true }),
    { id: 'held-install-scripts', severity: 'critical', scripts: [['install', 'node-gyp rebuild']],
      bundled: bundled.slice(0, TOLD_ROWS - 1).map(({ path, script, command }) => ({ path, script, command })), major: true, count: TOLD_ROWS + 2 }, 'its own first, then its bundled packages\'')
  assert.deepEqual(toldFinding({ id: 'held-install-scripts', severity: 'critical', scripts: [['install', 'node-gyp rebuild']], gyp: [{ path: 'binding.gyp', command: 'y'.repeat(400) }], flagged: [], was: [] }),
    { id: 'held-install-scripts', severity: 'critical', scripts: [['install', 'node-gyp rebuild']], gyp: [{ path: 'binding.gyp', command: `${'y'.repeat(299)}…` }], count: 2 }, 'a gyp command, cut')
  assert.deepEqual(toldFinding({ id: 'held-unlisted-scripts', severity: 'critical', scripts: [['install', 'node steal.js'], ['postinstall', 'z'.repeat(400)]], listed: [['install', 'node-gyp-build']] }),
    { id: 'held-unlisted-scripts', severity: 'critical', scripts: [['install', 'node steal.js'], ['postinstall', `${'z'.repeat(299)}…`]], listed: [['install', 'node-gyp-build']], count: 2 },
    'what its package.json runs, and what npm lists for the same hooks')
  assert.deepEqual(toldFinding({ id: 'new-deps', severity: 'critical', dependencies: [{ name: 'plain-crypto-js', kind: null, range: '^4.2.1', severity: 'critical', created: '2026-03-30T05:57:32.867Z', gap: 1 },
    { name: 'old-native', kind: null, range: '^2.0.0', severity: 'high', installs: { version: '2.0.0', scripts: true } }] }),
  { id: 'new-deps', severity: 'critical', dependencies: [{ name: 'plain-crypto-js', spec: '^4.2.1', created: true }, { name: 'old-native', spec: '^2.0.0' }], count: 2 }, 'a new dependency by its spec, a new package said so')
  assert.deepEqual(toldFinding({ id: 'held-unused-deps', severity: 'high', dependencies: [{ name: 'left-pad', range: '^1.0.0', created: false, tier: 5 }] }).dependencies, [{ name: 'left-pad', spec: '^1.0.0' }])
  assert.deepEqual(toldFinding({ id: 'new-hosts', severity: 'high', hosts: [{ host: 'evil.example', places: [{ path: 'a.js', line: 4 }, { path: 'b.js', line: 1 }] }] }).hosts,
    [{ host: 'evil.example', path: 'a.js', line: 4 }], 'where first')
  const hosts = Array.from({ length: TOLD_HOSTS + 3 }, (_, at) => ({ host: `h${at}.example`, places: [{ path: 'a.js', line: at + 1 }] }))
  const told = toldFinding({ id: 'new-hosts', severity: 'high', hosts })
  assert.deepEqual([told.hosts.length, told.count], [TOLD_HOSTS, TOLD_HOSTS + 3], 'more of its hosts than of the rest, short as each is')
  assert.equal(TOLD_HOSTS, 10)
  assert.deepEqual(toldFinding({ id: 'popularity', severity: 'critical', tier: Infinity }), { id: 'popularity', severity: 'critical', tier: null }, 'past the last tier')
  assert.deepEqual(toldFinding({ id: 'popularity', severity: 'critical', tier: null, level: 'is-unpopular', uncounted: true }), { id: 'popularity', severity: 'critical', tier: null, uncounted: true })
  for (const id of CODE_FINDINGS.keys()) assert.deepEqual(toldFinding({ id: `held-${id}`, severity: 'high', files: [{ path: 'a.js', found: { env: [3] } }] }).files, [{ path: 'a.js', kinds: ['env'] }], id)
  assert.deepEqual(toldFinding({ id: 'held-invisible', severity: 'high', files: [{ path: 'a.js', found: 3000, added: 3000 }] }).files, [{ path: 'a.js', characters: 3000 }])
  assert.deepEqual(toldFinding({ id: 'trusted-publisher-lost', severity: 'critical', was: 'GitHub Actions', now: 'mallory' }), { id: 'trusted-publisher-lost', severity: 'critical', was: 'GitHub Actions', now: 'mallory' })
  assert.deepEqual(toldFinding({ id: 'publisher', severity: 'critical', was: 'a', now: 'b', wasKnown: true, nowKnown: false }),
    { id: 'publisher', severity: 'critical', was: 'a', now: 'b', wasStanding: 'known', nowStanding: 'unknown' })
  assert.deepEqual(toldFinding({ id: 'malware', severity: 'critical', takenDown: true, advisories: [{ id: 'GHSA-x' }] }), { id: 'malware', severity: 'critical', takenDown: true },
    'malware\'s advisories the scan\'s own')
})

test('what a scan told whole of a repository, but its Dependabot alerts, is kept for its reader; a scan asked to tells it first, marked when it was read, its packages looked up at once, then reads each anew; one renamed, of another reader, or failing since, none', async () => {
  const store = lineStore()
  store.remove = key => { store.rows.delete(key); return Promise.resolve() }
  const alice = keptRepositories(store, { id: 'alice', role: 'manage' })
  const keptOf = () => alice.read([{ repoId: 1, fullName: 'org/one' }])
  const repo = pnpmRepo({ dependabot: [alertOf(1, 'left-pad', 'GHSA-left-pad', 'pnpm-lock.yaml')] }), risks = lineStore()
  // Of `repo`, or as it is `found` since, `more` of the source otherwise.
  const source = (more = {}, found = {}) => sourceOf({ 1: { ...repo, ...found } }, { advisories: isNumberAdvised, kept: alice, risks, readable: () => Promise.resolve(true), ...more })
  const first = await linesOf(source())
  const told = first.filter(line => ['repo', 'lockfile', 'advisories'].includes(line.type))
  const [[, { at, value }]] = [...store.rows]
  assert.equal(typeof value, 'string', 'kept compressed')
  const kept = await keptOf()
  assert.deepEqual(kept.get(1).value.lines, told, 'its lines as told')
  assert.ok(!kept.get(1).value.lines.some(line => line.type === 'dependabot'), 'never its Dependabot alerts')
  assert.equal(kept.get(1).at, at)

  // Asked to: what is kept first, each line marked, the risks kept of its packages before it is opened again.
  let opening
  const gated = source(), { open } = gated
  gated.open = async which => { await new Promise(resolve => { opening = resolve }); return open(which) }
  const lines = []
  const reading = (async () => { for await (const line of scan(gated, { kept: true })) lines.push(line) })()
  while (!lines.some(line => line.type === 'risk')) await setImmediate()
  assert.deepEqual(lines.map(line => line.type), ['repos', 'repo', 'lockfile', 'advisories', 'risk', 'risk'], 'told before GitHub is asked anything')
  assert.ok(lines.slice(1, 4).every(line => line.kept === at), 'each marked when it was read')
  assert.ok(lines.slice(4).every(line => line.kept === undefined), 'its packages\' risks as a scan tells them')
  opening()
  await reading
  assert.deepEqual(toldTypes(lines.slice(6)), ['repo', 'lockfile', 'advisories', 'dependabot', 'done'], 'then read anew')
  assert.ok(lines.slice(6).every(line => line.kept === undefined))
  assert.deepEqual(gated.read, [], 'its lockfile, unchanged, not read again')
  assert.equal(lines.findLast(line => line.type === 'lockfile').packages, lines.find(line => line.type === 'lockfile').packages, 'told as the very packages kept')
  assert.equal([...store.rows][0][1].at, at, 'told just as kept: left as it is')

  // Told otherwise since, it is kept anew, as it is once it was kept a day ago.
  const keptAs = () => [...store.rows][0][1]
  await linesOf(source())
  const again = async more => {
    keptAs().at -= 1000
    const was = keptAs().at
    await linesOf(source(more), { kept: true })
    return keptAs().at > was
  }
  assert.ok(!await again(), 'as it was')
  assert.ok(await again({ advisories: {} }), 'an advisory withdrawn')
  assert.deepEqual((await keptOf()).get(1).value.lines.at(-1).advisories, [])
  assert.ok(await again(), 'and told once more')
  keptAs().at -= 24 * HOUR
  assert.ok(await again(), 'kept a day ago')

  // None of a repository renamed since, nor of another reader, nor of one its reader may no longer read on GitHub, though they keep their role.
  const shown = async (more, found) => (await linesOf(source(more, found), { kept: true })).filter(line => line.kept !== undefined).length
  assert.equal(await shown({ readable: () => Promise.resolve(false) }), 0, 'its access withdrawn')
  assert.equal(await shown({ readable: () => Promise.reject(new Error('GitHub unreachable')) }), 0, 'its access not known')
  assert.equal(await shown({}, { fullName: 'org/renamed' }), 0, 'renamed')
  assert.equal(await shown({ kept: keptRepositories(store, { id: 'bob', role: 'manage' }) }), 0, 'another reader\'s')
  // One failing as it is read again kept no more.
  await linesOf(source({}, { revoked: true }))
  assert.equal((await keptOf()).size, 0, 'its access gone, forgotten')
  assert.equal(await shown(), 0)
  assert.equal(await shown(), 3, 'kept again once read whole')
})

test('a stasis.config.json whose build at the commit read is still to be made tells what the last built of it on its branch installs meanwhile, its commit with it, the build still watched', () => {
  const last = { commit: 'b'.repeat(40), dependencies: [{ name: 'ms', version: '2.1.3' }] }, path = 'apps/web/stasis.config.json'
  const row = stasisConfigRow(path, { status: 'pending', last })
  assert.deepEqual(row, { path, pending: true, dependencies: last.dependencies, lastBuilt: last.commit })
  assert.deepEqual(stasisConfigRow(path, { status: 'pending' }), { path, pending: true }, 'none built before: nothing meanwhile')
  const read = { configs: [row] }
  assert.deepEqual([stasisVersions(read), stasisBuilding(read)], [['ms@2.1.3'], [path]], 'its versions Stasis\'s meanwhile, its build still watched')
})
