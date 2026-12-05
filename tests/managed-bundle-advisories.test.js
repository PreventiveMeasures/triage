import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Bundle } from '@exodus/stasis-core/bundle'
import { bundleAdvisoryInventory } from '../server-managed/bundle-advisory-inventory.ts'
import { fetchBundleAdvisories } from '../server-managed/bundle-advisories.ts'
import { bundleSummary } from '../server-managed/bundle-cache.ts'

const ghsa = 'GHSA-2345-6789-cfgh'
const signal = () => new AbortController().signal
// The repository a request for its refs on github.com asks of, as upstream
// asks with no credentials whether github.com serves a `github` package's to
// anyone, before it asks OSV of it; else null.
const refsOf = url => /^https:\/\/github\.com\/([^/?]+\/[^/?]+)\.git\/info\/refs\?service=git-upload-pack$/u.exec(String(url))?.[1] ?? null
// github.com's answer for a repository it serves anyone, where `url` asks
// for its refs; else null.
const publicRepo = url => refsOf(url) && new Response('001e# service=git-upload-pack\n0000', { status: 200 })
function mixedBundle() {
  return { kind: 'stasis', bundle: Bundle.parse(new Bundle({ modules: new Map([
    ['.', { ecosystem: 'npm', name: 'app', version: '1.0.0', files: { 'app.js': 'private source' } }],
    ['node_modules/log', { name: 'log', version: '1.0.0', files: { 'index.js': 'npm one' } }],
    ['node_modules/tool/node_modules/log', { name: 'log', version: '2.0.0', files: { 'index.js': 'npm two' } }],
    ['vendor/log', { ecosystem: 'cargo', name: 'log', version: '0.4.22', files: { 'src/lib.rs': 'cargo source' } }],
    ['vendor/vendor/pkg', { ecosystem: 'composer', name: 'vendor/pkg', version: '1.2.3', files: { 'src/file.php': 'php source' } }],
    ['dependencies/solpkg', { ecosystem: 'soldeer', name: 'solpkg', version: '1.0.0', files: { 'src/File.sol': 'solidity source' } }],
    ['dependencies/repo', { ecosystem: 'github', name: 'org/dep', version: 'main', files: { 'src/File.sol': 'git source' } }],
    ['dependencies/repo-copy', { ecosystem: 'github', name: 'ORG/DEP', version: 'main', files: { 'src/File.sol': 'git source' } }],
    ['vendor/unknown', { ecosystem: 'go', name: 'unknown', version: '1.0.0', files: {} }],
    ['workspace', { name: 'own-package', version: '1.0.0', files: {} }],
  ]) }).serialize()) }
}

test('advisory inventory separates ecosystems, merges versions, and selects exact reason files', () => {
  const details = mixedBundle()
  const { packages } = bundleAdvisoryInventory(details)
  assert.deepEqual(packages.map(pkg => [pkg.ecosystem, pkg.name]), [
    ['cargo', 'log'], ['composer', 'vendor/pkg'], ['github', 'org/dep'], ['npm', 'log'], ['soldeer', 'solpkg'],
  ])
  assert.deepEqual(packages.find(pkg => pkg.ecosystem === 'npm').versions, ['1.0.0', '2.0.0'])
  assert.deepEqual(bundleAdvisoryInventory(details, new Set(['vendor/log/src/lib.rs'])).packages, [
    { ecosystem: 'cargo', name: 'log', versions: ['0.4.22'] },
  ])
  assert.deepEqual(bundleAdvisoryInventory(details, new Set(['node_modules/tool/node_modules/log/index.js'])).packages, [
    { ecosystem: 'npm', name: 'log', versions: ['2.0.0'] },
  ])
  assert.deepEqual(bundleAdvisoryInventory(details, new Set(['app.js'])).packages, [])
  assert.deepEqual(bundleAdvisoryInventory({ kind: 'sourcemap' }).packages, [])
})

function inventoryOf(modules, paths = null) {
  const bundle = Bundle.parse(new Bundle({ modules: new Map(modules) }).serialize())
  return bundleAdvisoryInventory({ kind: 'stasis', bundle }, paths)
}

test('advisory inventory leaves out a package installed from a directory, the repository’s own code', () => {
  // As a Stasis that records `directory` parses one; 1.0.0-rc.6 drops it.
  const parsed = (modules, paths = null) => bundleAdvisoryInventory({ kind: 'stasis', bundle: { modules: new Map(modules) } }, paths)
  const directory = { name: 'log', version: '1.0.0', ecosystem: 'npm:directory', directory: 'vendor/log', files: { 'index.js': 'own source' } }
  const modules = [
    ['node_modules/.pnpm/log@file+vendor+log/node_modules/log', directory],
    ['node_modules/other', { name: 'other', version: '1.0.0', files: { 'index.js': 'npm source' } }],
  ]
  assert.deepEqual(parsed(modules), { packages: [{ ecosystem: 'npm', name: 'other', versions: ['1.0.0'] }], skipped: [] }, 'neither audited nor skipped')
  assert.deepEqual(parsed(modules, ['node_modules/.pnpm/log@file+vendor+log/node_modules/log/index.js']), { packages: [], skipped: [] })
  for (const malformed of [{ ...directory, integrity: `sha512-${'A'.repeat(86)}==` }, { ...directory, directory: undefined }]) {
    assert.deepEqual(parsed([['node_modules/log', malformed]]), { packages: [], skipped: [{ ecosystem: 'npm:directory', name: 'log', version: '1.0.0',
      because: 'Recorded as installed from a directory, but with an integrity or naming no directory.' }] }, 'malformed, skipped: its bundle’s review fails')
  }
})

test('advisory inventory retains dependency repository hints across ecosystems and versions', () => {
  const modules = ['npm', 'cargo', 'composer', 'soldeer', 'github'].map(ecosystem => [
    `dependencies/${ecosystem}`, { ecosystem, name: ecosystem === 'composer' || ecosystem === 'github' ? 'org/dep' : 'dep',
      version: '1.0.0', repo: { github: `org/${ecosystem}` }, files: { 'code': 'source' } },
  ])
  modules.push(['node_modules/dep', { name: 'dep', version: '2.0.0', repo: { github: 'ORG/NPM' }, files: { 'index.js': 'source' } }])
  modules.push(['node_modules/other/node_modules/dep', { name: 'dep', version: '3.0.0', files: { 'index.js': 'source' } }])
  const { packages } = inventoryOf(modules)
  assert.deepEqual(packages.map(pkg => [pkg.ecosystem, pkg.github]), [
    ['cargo', 'org/cargo'], ['composer', 'org/composer'], ['github', undefined], ['npm', 'ORG/NPM'], ['soldeer', 'org/soldeer'],
  ])
  assert.deepEqual(packages.find(pkg => pkg.ecosystem === 'npm').versions, ['1.0.0', '2.0.0', '3.0.0'])
})

test('conflicting repository hints fall back to discovery without affecting reason-scoped hints', () => {
  const modules = ['org/original', 'org/moved', 'org/original'].map((github, index) => [
    `node_modules/copy${index}/node_modules/dep`, { name: 'dep', version: `${index + 1}.0.0`, repo: { github }, files: { 'index.js': 'source' } },
  ])
  assert.deepEqual(inventoryOf(modules).packages, [{ ecosystem: 'npm', name: 'dep', versions: ['1.0.0', '2.0.0', '3.0.0'] }])
  assert.deepEqual(inventoryOf(modules, ['node_modules/copy1/node_modules/dep/index.js']).packages,
    [{ ecosystem: 'npm', name: 'dep', versions: ['2.0.0'], github: 'org/moved' }])
})

test('npm packages without a recorded repository use the one their bundled package.json names', () => {
  // Records from before Stasis recorded `repo`, carrying their package.json.
  const withManifest = (name, repository, text = JSON.stringify({ name, version: '1.0.0', repository })) =>
    [`node_modules/${name}`, { name, version: '1.0.0', files: { 'index.js': 'source', 'package.json': text } }]
  const modules = [
    withManifest('from-manifest', { type: 'git', url: 'git+https://github.com/org/from-manifest.git' }),
    withManifest('recorded', 'github:other/recorded'),
    withManifest('not-github', 'https://gitlab.com/org/not-github'),
    withManifest('bad-json', undefined, '{'),
    withManifest('bom', undefined, `\uFEFF${JSON.stringify({ name: 'bom', version: '1.0.0', repository: 'github:org/bom' })}`),
    ['vendor/org/php', { ecosystem: 'composer', name: 'org/php', version: '1.0.0', files: { 'a.php': 'source', 'package.json': JSON.stringify({ repository: 'org/js' }) } }],
  ]
  modules[1][1].repo = { github: 'org/recorded' }
  assert.deepEqual(inventoryOf(modules).packages.map(pkg => [pkg.name, pkg.github]), [
    ['org/php', undefined], ['bad-json', undefined], ['bom', 'org/bom'], ['from-manifest', 'org/from-manifest'], ['not-github', undefined], ['recorded', 'org/recorded'],
  ])
  // A manifest's hint conflicts with a recorded one like any other.
  const split = [withManifest('dep', 'github:org/old'), ['node_modules/a/node_modules/dep', { name: 'dep', version: '2.0.0', repo: { github: 'org/new' }, files: { 'index.js': 'source' } }]]
  assert.equal(inventoryOf(split).packages[0].github, undefined)
})

test('audit presence and reason scopes require code evidence, including version-bounded browser corrections', () => {
  const modules = [
    ['node_modules/ws', { name: 'ws', version: '8.21.1', files: { 'package.json': '{}', 'browser.js': 'stub', 'lib/websocket.js': 'code' } }],
    ['node_modules/node-fetch', { name: 'node-fetch', version: '2.7.0', files: { 'nested/package.json': '{}', 'browser.js': 'stub' } }],
    ['node_modules/latest/node_modules/ws', { name: 'ws', version: '8.22.0', files: { 'browser.js': 'stub' } }],
    ['node_modules/future/node_modules/ws', { name: 'ws', version: '8.22.1', files: { 'browser.js': 'unverified' } }],
    ['node_modules/future/node_modules/node-fetch', { name: 'node-fetch', version: '2.7.1', files: { 'browser.js': 'unverified' } }],
    ['node_modules/unknown/node_modules/ws', { name: 'ws', version: 'unknown', files: { 'browser.js': 'unverified' } }],
    ['vendor/ws', { ecosystem: 'cargo', name: 'ws', version: '1.0.0', files: { 'browser.js': 'not an npm correction' } }],
    ['node_modules/added', { name: 'added', version: '1.0.0', files: { 'index.js': 'manually added code without an import edge' } }],
    ['node_modules/empty', { name: 'empty', version: '1.0.0', files: {} }],
    ['node_modules/manifests', { name: 'manifests', version: '1.0.0', files: { 'package.json': '{}', 'nested/package.json': '{}' } }],
    ['vendor/manifests', { ecosystem: 'cargo', name: 'manifests', version: '1.0.0', files: { 'Cargo.toml': '', 'Cargo.lock': '', '.cargo-checksum.json': '{}' } }],
    ['vendor/vendor/manifests', { ecosystem: 'composer', name: 'vendor/manifests', version: '1.0.0', files: { 'composer.json': '{}', 'nested/composer.lock': '{}' } }],
    ...['soldeer', 'github'].map(ecosystem => [`lib/${ecosystem}`, { ecosystem, name: ecosystem === 'github' ? 'org/manifests' : 'manifests', version: '1.0.0',
      files: { 'package.json': '{}', 'foundry.toml': '', 'remappings.txt': '', 'soldeer.toml': '' } }]),
  ]
  assert.deepEqual(inventoryOf(modules), { packages: [
    { ecosystem: 'cargo', name: 'ws', versions: ['1.0.0'] },
    { ecosystem: 'npm', name: 'added', versions: ['1.0.0'] },
    { ecosystem: 'npm', name: 'node-fetch', versions: ['2.7.1'] },
    { ecosystem: 'npm', name: 'ws', versions: ['8.21.1', '8.22.1', 'unknown'] },
  ], skipped: [] })
  assert.deepEqual(inventoryOf(modules, ['node_modules/ws/package.json', 'node_modules/ws/browser.js']), { packages: [], skipped: [] })
  assert.deepEqual(inventoryOf(modules, ['node_modules/ws/lib/websocket.js']), { packages: [{ ecosystem: 'npm', name: 'ws', versions: ['8.21.1'] }], skipped: [] })
})

test('bundle summaries count the name@version pairs the unscoped audit covers, audited or skipped', () => {
  const count = modules => bundleSummary({ integrity: 'hash', kind: 'stasis', size: 1,
    bundle: Bundle.parse(new Bundle({ modules: new Map(modules) }).serialize()) }).versionedPackages
  assert.equal(bundleSummary({ ...mixedBundle(), integrity: 'hash', size: 1 }).versionedPackages, 6,
    'each npm log version counts; the GitHub copies on one branch, and modules with no evidence or ecosystem, do not')
  assert.equal(count([
    ['release/vendor/pkg', { ecosystem: 'composer', name: 'vendor/pkg', version: '1.2.3', files: { 'file.php': 'release source' } }],
    ['vendor/private-crate', { ecosystem: 'cargo-git', name: 'private-crate', version: '1.0.0', files: { 'src/lib.rs': 'private source' } }],
  ]), 2, 'a skipped package is listed by Advisories too')
  assert.equal(count([['.', { name: 'app', version: '1.0.0', files: { 'app.js': 'app' } }]]), 0, 'the bundle\'s own package is never audited')
  assert.equal(bundleSummary({ integrity: 'hash', kind: 'sourcemap', size: 1, json: { version: 3, sources: [] } }).versionedPackages, undefined)
})

test('Composer dev versions and unregistered crates are reported without preventing release audits', async t => {
  const modules = [
    ['vendor/vendor/pkg', { ecosystem: 'composer', name: 'vendor/pkg', version: 'dev-main#abc123', files: { 'file.php': 'private source' } }],
    ['vendor/other/pkg', { ecosystem: 'composer', name: 'other/pkg', version: '1.x-dev#abc123', files: { 'file.php': 'private source' } }],
    ['copy/vendor/pkg', { ecosystem: 'composer', name: 'vendor/pkg', version: 'dev-main#abc123', files: { 'file.php': 'private source' } }],
    ['release/vendor/pkg', { ecosystem: 'composer', name: 'vendor/pkg', version: '1.2.3', files: { 'file.php': 'release source' } }],
    ['vendor/private-crate', { ecosystem: 'cargo-git', name: 'private-crate', version: '1.0.0', files: { 'src/lib.rs': 'private source' } }],
    ['vendor/unknown-crate', { ecosystem: 'cargo-unknown', name: 'unknown-crate', version: '1.0.0', files: { 'src/lib.rs': 'private source' } }],
    ['vendor/unsupported', { ecosystem: 'other', name: 'unsupported', version: '1.0.0', files: { 'source': 'private source' } }],
  ]
  const { packages, skipped } = inventoryOf(modules)
  assert.deepEqual(packages, [{ ecosystem: 'composer', name: 'vendor/pkg', versions: ['1.2.3'] }])
  assert.deepEqual(skipped.map(({ ecosystem, name, version }) => [ecosystem, name, version]), [
    ['cargo-git', 'private-crate', '1.0.0'], ['cargo-unknown', 'unknown-crate', '1.0.0'],
    ['composer', 'other/pkg', '1.x-dev#abc123'], ['composer', 'vendor/pkg', 'dev-main#abc123'], ['other', 'unsupported', '1.0.0'],
  ])
  assert.ok(skipped.every(pkg => pkg.because.length > 0))
  const calls = []
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (url === 'https://packagist.org/api/security-advisories/') {
      calls.push({ url, body: new TextDecoder().decode(options.body) })
      return Promise.resolve(Response.json({ advisories: [] }))
    }
    calls.push({ url, body: JSON.parse(options.body) })
    return Promise.resolve(Response.json({ results: [{}] }))
  })
  assert.deepEqual(await fetchBundleAdvisories(packages, signal()), { status: 200, body: [] })
  assert.deepEqual(calls.toSorted((a, b) => a.url.localeCompare(b.url)), [
    { url: 'https://api.osv.dev/v1/querybatch', body: { queries: [{ package: { ecosystem: 'Packagist', name: 'vendor/pkg' }, version: '1.2.3' }] } },
    { url: 'https://packagist.org/api/security-advisories/', body: 'packages%5B%5D=vendor%2Fpkg' },
  ], 'OSV, and Packagist as composer audit asks it, of the release alone')
  const scoped = inventoryOf(modules, ['vendor/private-crate/src/lib.rs'])
  assert.deepEqual(scoped, { packages: [], skipped: [skipped[0]] })
  assert.deepEqual(await fetchBundleAdvisories(scoped.packages, signal()), { status: 200, body: [] })
  assert.equal(calls.length, 2, 'a skipped-only scope never contacts upstream')
})

test('GitHub branch dot is normalized to the unknown-version placeholder and conservatively matches ranges', async t => {
  const { packages } = inventoryOf([
    ['lib/repo', { ecosystem: 'github', name: 'org/dep', version: '.', files: { 'src/File.sol': 'code' } }],
    ['lib/copy', { ecosystem: 'github', name: 'ORG/DEP', version: '0.0.0', files: { 'src/File.sol': 'code' } }],
  ])
  assert.deepEqual(packages, [{ ecosystem: 'github', name: 'ORG/DEP', versions: ['0.0.0'] }])
  t.mock.method(globalThis, 'fetch', (url, options) => Promise.resolve(url.endsWith('/v1/querybatch')
    ? Response.json({ results: JSON.parse(options.body).queries.map(() => ({})) })
    : publicRepo(url) ?? Response.json([{ ghsa_id: ghsa, state: 'published', summary: 'Repository vulnerability', vulnerabilities: [{ vulnerable_version_range: '>=3.0.0, <4.0.0' }] }])))
  const result = await fetchBundleAdvisories(packages, signal())
  assert.equal(result.status, 200)
  assert.deepEqual(result.body[0].versions, ['0.0.0'])
})

test('managed audits use the real upstream API and authenticate only GitHub across all five ecosystems', async t => {
  const requests = []
  t.mock.method(globalThis, 'fetch', (url, options) => {
    const parsed = new URL(url)
    requests.push({ url, options })
    assert.equal(new Headers(options.headers).get('authorization'), parsed.hostname === 'api.github.com' ? 'Bearer viewer-token' : null)
    if (parsed.hostname === 'registry.npmjs.org') {
      assert.deepEqual(JSON.parse(options.body), { log: ['1.0.0', '2.0.0'] })
      return Promise.resolve(Response.json({ log: [{ id: 1, title: 'npm vulnerability', severity: 'high',
        url: `https://github.com/advisories/${ghsa}`, vulnerable_versions: '<2.0.0' }] }))
    }
    if (parsed.pathname === '/v1/querybatch') {
      // npm's packages anyone may read too, and the github package as an
      // Action, by its name alone, OSV having nothing of either here.
      const { queries } = JSON.parse(options.body)
      assert.ok(queries.every(query => ['crates.io', 'Packagist', 'npm', 'GitHub Actions'].includes(query.package.ecosystem)))
      assert.ok(queries.every(query => (query.package.ecosystem === 'GitHub Actions') === (query.version === undefined)))
      return Promise.resolve(Response.json({ results: queries.map(query => ['npm', 'GitHub Actions'].includes(query.package.ecosystem) ? {}
        : { vulns: [{ id: query.package.ecosystem === 'crates.io' ? 'RUSTSEC-2026-0001' : ghsa }] }) }))
    }
    if (parsed.hostname === 'packagist.org') return Promise.resolve(Response.json({ advisories: [] }))
    if (parsed.pathname.startsWith('/v1/vulns/')) {
      const id = parsed.pathname.split('/').at(-1)
      return Promise.resolve(Response.json({ id, aliases: [], details: '# OSV details', affected: [{
        package: { ecosystem: 'crates.io', name: 'log' }, database_specific: { informational: 'unmaintained' },
      }] }))
    }
    if (parsed.hostname === 'api.soldeer.xyz') {
      assert.equal(parsed.searchParams.get('project_name'), 'solpkg')
      return Promise.resolve(Response.json({ data: [{ name: 'solpkg', github_url: 'https://github.com/org/dep' }] }))
    }
    if (publicRepo(url)) return Promise.resolve(publicRepo(url))
    assert.equal(parsed.pathname, '/repos/org/dep/security-advisories')
    assert.equal(parsed.searchParams.get('state'), 'published')
    assert.equal(options.redirect, 'manual')
    return Promise.resolve(Response.json([{ ghsa_id: ghsa, state: 'published', summary: 'Repository vulnerability', description: '# Repository details',
      severity: 'medium', vulnerabilities: [{ vulnerable_version_range: '<2.0.0' }] }]))
  })
  const result = await fetchBundleAdvisories(bundleAdvisoryInventory(mixedBundle()).packages, signal(), { githubToken: 'viewer-token' })
  assert.equal(result.status, 200)
  assert.deepEqual(result.body.map(row => row.ecosystem), ['cargo', 'composer', 'github', 'npm', 'soldeer'])
  assert.deepEqual(result.body.find(row => row.ecosystem === 'npm').versions, ['1.0.0'])
  assert.equal(result.body.find(row => row.ecosystem === 'cargo').informational, 'unmaintained')
  assert.equal(result.body.find(row => row.ecosystem === 'github').severity, 'moderate')
  assert.equal(result.body.find(row => row.ecosystem === 'github').url, `https://github.com/org/dep/security/advisories/${ghsa}`)
  assert.equal(result.body.find(row => row.ecosystem === 'npm').url, `https://github.com/advisories/${ghsa}`)
  assert.equal(result.body.find(row => row.ecosystem === 'cargo').url, 'https://osv.dev/vulnerability/RUSTSEC-2026-0001')
  assert.ok(requests.some(request => request.url.startsWith('https://api.osv.dev/')))
  assert.ok(requests.every(request => !request.options.body?.includes('private source')))
  assert.ok(result.body.every(row => row.details === undefined), 'initial lookups omit full text')
  const detailed = await fetchBundleAdvisories(bundleAdvisoryInventory(mixedBundle()).packages, signal(), { githubToken: 'viewer-token', details: true })
  assert.equal(detailed.status, 200)
  assert.deepEqual(detailed.body.map(row => [row.ecosystem, row.details]), [
    ['cargo', '# OSV details'], ['composer', '# OSV details'], ['github', '# Repository details'],
    ['npm', '# OSV details'], ['soldeer', '# Repository details'],
  ])
})

test('npm packages anyone may read are asked of OSV too, its malware with them, a private one\'s name never', async t => {
  const calls = []
  t.mock.method(globalThis, 'fetch', (url, options = {}) => {
    calls.push({ url: String(url), method: options.method ?? 'GET', body: options.body && JSON.parse(options.body) })
    const { pathname } = new URL(url)
    if (options.method === 'HEAD') return Promise.resolve(new Response(null, { status: pathname === '/@acme/secret' ? 404 : 200 }))
    if (pathname.endsWith('/latest')) {
      const name = pathname.slice(1, -'/latest'.length)
      return Promise.resolve(name === '@acme/secret' ? Response.json({ error: 'Not found' }, { status: 404 }) : Response.json({ name, version: '1.0.0' }))
    }
    if (pathname.endsWith('/advisories/bulk')) return Promise.resolve(Response.json({}))
    if (pathname === '/v1/querybatch') {
      return Promise.resolve(Response.json({ results: JSON.parse(options.body).queries.map(({ package: { name } }) => name === 'nx' ? { vulns: [{ id: 'MAL-2025-41443' }] } : {}) }))
    }
    if (pathname === '/v1/vulns/MAL-2025-41443') return Promise.resolve(Response.json({ id: 'MAL-2025-41443', summary: 'Malicious code in nx (npm)', aliases: ['GHSA-cxm3-wv7p-598c'] }))
    throw new Error(`unexpected ${url}`)
  })
  const packages = ['nx@21.5.0', '@acme/open@1.0.0', '@acme/secret@1.0.0'].map(spec => {
    const at = spec.lastIndexOf('@')
    return { ecosystem: 'npm', name: spec.slice(0, at), versions: [spec.slice(at + 1)] }
  })
  const result = await fetchBundleAdvisories(packages, signal())
  assert.equal(result.status, 200)
  assert.deepEqual(result.body.map(({ name, source, id, versions, malware }) => ({ name, source, id, versions, malware })),
    [{ name: 'nx', source: 'osv', id: 'MAL-2025-41443', versions: ['21.5.0'], malware: true }], 'told of malware as upstream tells it')
  assert.deepEqual(calls.filter(call => call.url.endsWith('/v1/querybatch')).flatMap(call => call.body.queries.map(query => query.package.name)).toSorted(), ['@acme/open', 'nx'],
    'a private package\'s name never sent to OSV')
  assert.deepEqual(calls.filter(call => call.url.endsWith('/latest')).map(call => call.url).toSorted(),
    ['https://registry.npmjs.org/@acme/open/latest', 'https://registry.npmjs.org/@acme/secret/latest', 'https://registry.npmjs.org/nx/latest'],
    'npm asked of each package, scoped or not, whether anyone may read it')
})

test('a package npm can\'t be asked of is taken as private, the audit going on', async t => {
  const calls = []
  t.mock.method(globalThis, 'fetch', (url, options = {}) => {
    calls.push({ url: String(url), method: options.method ?? 'GET', body: options.body && JSON.parse(options.body) })
    if (String(url).endsWith('/latest')) return new URL(url).pathname === '/@slow/pkg/latest' ? Promise.reject(new TypeError('fetch failed')) : Promise.resolve(Response.json({ name: 'open', version: '1.0.0' }))
    if (String(url).endsWith('/advisories/bulk')) return Promise.resolve(Response.json({}))
    if (String(url).endsWith('/v1/querybatch')) return Promise.resolve(Response.json({ results: JSON.parse(options.body).queries.map(() => ({})) }))
    throw new Error(`unexpected ${url}`)
  })
  assert.deepEqual(await fetchBundleAdvisories([{ ecosystem: 'npm', name: '@slow/pkg', versions: ['1.0.0'] }, { ecosystem: 'npm', name: 'open', versions: ['1.0.0'] }], signal()),
    { status: 200, body: [] })
  assert.deepEqual(calls.filter(call => call.url.endsWith('/v1/querybatch')).flatMap(call => call.body.queries.map(query => query.package.name)), ['open'],
    'its name never sent to OSV, the one npm answers for still')
})

test('empty, canceled and invalid inventories never send requests', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('must not contact upstream') })
  assert.deepEqual(await fetchBundleAdvisories([], signal()), { status: 200, body: [] })
  const packages = [{ ecosystem: 'npm', name: 'invalid package name', versions: ['1.0.0'] }]
  assert.equal((await fetchBundleAdvisories(packages, signal())).status, 502)
  assert.equal((await fetchBundleAdvisories(packages, AbortSignal.abort())).status, 502)
  assert.equal(fetch.mock.callCount(), 0)
})

test('repository rechecks enrich npm, Cargo and Composer with matching maintainer advisories and deduplicate known ones', async t => {
  const packages = [
    { ecosystem: 'npm', name: 'log', versions: ['1.0.0', '2.0.0'] },
    { ecosystem: 'cargo', name: 'log', versions: ['0.4.22'] },
    { ecosystem: 'composer', name: 'vendor/pkg', versions: ['1.2.3'] },
  ]
  const calls = [], repositoryGhsa = 'GHSA-3456-789c-fghj'
  t.mock.method(globalThis, 'fetch', (url, options) => {
    calls.push(url)
    const { hostname, pathname } = new URL(url)
    assert.equal(new Headers(options.headers).get('authorization'), null)
    if (pathname.endsWith('/advisories/bulk')) {
      return Promise.resolve(Response.json({ log: [{ id: 1, title: 'Registry vulnerability', severity: 'high',
        url: `https://github.com/advisories/${ghsa}`, vulnerable_versions: '<2.0.0' }] }))
    }
    if (pathname === '/v1/querybatch') return Promise.resolve(Response.json({ results: JSON.parse(options.body).queries.map(() => ({})) }))
    if (hostname === 'registry.npmjs.org') {
      assert.equal(pathname, '/log/2.0.0', 'the newest version asked names the repository')
      return Promise.resolve(Response.json({ name: 'log', version: '2.0.0', repository: 'https://github.com/org/npm-log' }))
    }
    if (hostname === 'crates.io') return Promise.resolve(Response.json({ crates: [{ id: 'log', repository: 'https://github.com/org/cargo-log' }] }))
    if (hostname === 'repo.packagist.org') return Promise.resolve(Response.json({ packages: { 'vendor/pkg': [{ source: { url: 'https://github.com/org/composer-pkg' } }] } }))
    if (hostname === 'packagist.org') return Promise.resolve(Response.json({ advisories: [] }))
    assert.equal(hostname, 'api.github.com')
    const ecosystem = pathname.includes('npm-log') ? 'npm' : pathname.includes('cargo-log') ? 'rust' : 'composer'
    const name = ecosystem === 'composer' ? 'vendor/pkg' : 'log'
    const advisory = id => ({ ghsa_id: id, state: 'published', summary: 'Maintainer vulnerability',
      vulnerabilities: [{ package: { ecosystem, name }, vulnerable_version_range: '<2.0.0' }] })
    return Promise.resolve(Response.json([advisory(repositoryGhsa), ...(ecosystem === 'npm' ? [advisory(ghsa)] : []),
      { ...advisory('GHSA-4567-89cf-ghjm'), vulnerabilities: [{ package: { ecosystem, name: 'unrelated' }, vulnerable_version_range: '*' }] }]))
  })
  const normal = await fetchBundleAdvisories(packages, signal())
  assert.equal(normal.status, 200)
  assert.equal(normal.body.length, 1)
  assert.equal(calls.length, 5, 'the default audit only asks npm, OSV of each ecosystem, npm\'s packages anyone may read among them, and Packagist')
  const rechecked = await fetchBundleAdvisories(packages, signal(), { repoAdvisories: true })
  assert.equal(rechecked.status, 200)
  assert.equal(rechecked.body.length, 4)
  assert.deepEqual(rechecked.body.filter(row => row.source === 'repository').map(row => [row.ecosystem, row.id, row.versions]), [
    ['cargo', repositoryGhsa, ['0.4.22']], ['composer', repositoryGhsa, ['1.2.3']], ['npm', repositoryGhsa, ['1.0.0']],
  ])
  assert.equal(rechecked.body.filter(row => row.id === ghsa).length, 1, 'the registry GHSA is not repeated from the repository')
})

test('repository rechecks retry a rejected GitHub token anonymously without repeating npm requests', async t => {
  const calls = []
  t.mock.method(globalThis, 'fetch', (url, options) => {
    const authorization = new Headers(options.headers).get('authorization')
    calls.push({ url, authorization })
    if (new URL(url).hostname !== 'api.github.com') {
      assert.equal(authorization, null)
      if (url.endsWith('/v1/querybatch')) return Promise.resolve(Response.json({ results: [{}] }))
      return Promise.resolve(Response.json(url.endsWith('/advisories/bulk') ? {} : { name: 'dep', version: '1.0.0', repository: 'https://github.com/org/dep' }))
    }
    if (authorization) return Promise.resolve(Response.json({ message: 'Bad credentials' }, { status: 401 }))
    return Promise.resolve(Response.json([{ ghsa_id: ghsa, state: 'published', summary: 'Public advisory',
      vulnerabilities: [{ package: { ecosystem: 'npm', name: 'dep' }, vulnerable_version_range: '*' }] }]))
  })
  const result = await fetchBundleAdvisories([{ ecosystem: 'npm', name: 'dep', versions: ['1.0.0'] }], signal(), { repoAdvisories: true, githubToken: 'revoked' })
  assert.equal(result.status, 200)
  assert.equal(result.body[0].title, 'Public advisory')
  const github = calls.filter(call => new URL(call.url).hostname === 'api.github.com')
  assert.deepEqual(github.map(call => call.authorization), ['Bearer revoked', null])
  assert.equal(github[0].url, github[1].url, 'retry only the rejected repository lookup')
  assert.equal(calls.length - github.length, 4, 'npm\'s advisories, whether anyone may read it, OSV\'s and the version naming the repository, each asked once')
})

test('a rejected token is not reused for later repositories in the same audit', async t => {
  const packages = Array.from({ length: 8 }, (_, i) => ({ ecosystem: 'github', name: `org/dep${i}`, versions: ['1.0.0'] }))
  const anonymous = new Set()
  let rejected = 0
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (url.endsWith('/v1/querybatch')) return Promise.resolve(Response.json({ results: JSON.parse(options.body).queries.map(() => ({})) }))
    if (new Headers(options.headers).has('authorization')) {
      assert.equal(anonymous.size, 0, 'stop using the token once anonymous fallback has started')
      rejected++
      return Promise.resolve(Response.json({ message: 'Bad credentials' }, { status: 401 }))
    }
    if (publicRepo(url)) return Promise.resolve(publicRepo(url))
    anonymous.add(new URL(url).pathname)
    return Promise.resolve(Response.json([]))
  })
  assert.deepEqual(await fetchBundleAdvisories(packages, signal(), { githubToken: 'revoked' }), { status: 200, body: [] })
  assert.equal(anonymous.size, packages.length, 'each listing asked anonymously')
  assert.ok(rejected > 0 && rejected < packages.length, 'queued repositories use the anonymous client directly')
})

test('a github package is asked of OSV only where github.com serves its repository to anyone, one private or gone of its own listing alone', async t => {
  const listed = [], osv = [], served = []
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (url.endsWith('/v1/querybatch')) {
      const { queries } = JSON.parse(options.body)
      osv.push(...queries.map(query => query.package.name))
      return Promise.resolve(Response.json({ results: queries.map(() => ({})) }))
    }
    const { pathname } = new URL(url)
    // As github.com answers anyone: a private repository with 401, one gone with 404.
    const repo = refsOf(url)
    if (repo) {
      served.push(repo)
      assert.equal(new Headers(options?.headers).get('authorization'), null, 'github.com asked with no credentials')
      return Promise.resolve(repo === 'org/secret' ? new Response('', { status: 401 }) : repo === 'org/gone' ? new Response('', { status: 404 }) : publicRepo(url))
    }
    listed.push(pathname)
    return Promise.resolve(Response.json(pathname === '/repos/org/secret/security-advisories' ? [{ ghsa_id: ghsa, state: 'published', summary: 'Private advisory',
      vulnerabilities: [{ package: { ecosystem: 'actions', name: 'org/secret' }, vulnerable_version_range: '< 2.0.0' }] }] : []))
  })
  const packages = ['org/open', 'org/secret', 'org/gone'].map(name => ({ ecosystem: 'github', name, versions: ['1.0.0'] }))
  // One said internal, as an Actions scan knows, is never asked of OSV, nor github.com asked of it.
  const told = [{ ecosystem: 'github', name: 'org/said-open', versions: ['1.0.0'], internal: false }, { ecosystem: 'github', name: 'org/said-internal', versions: ['1.0.0'], internal: true }]
  assert.equal((await fetchBundleAdvisories(told, signal(), { githubToken: 'viewer-token' })).status, 200)
  assert.deepEqual([osv, listed.toSorted(), served], [['org/said-open'], ['/repos/org/said-internal/security-advisories', '/repos/org/said-open/security-advisories'], ['org/said-open']])
  osv.length = listed.length = served.length = 0
  const result = await fetchBundleAdvisories(packages, signal(), { githubToken: 'viewer-token' })
  assert.equal(result.status, 200)
  assert.deepEqual(result.body.map(({ name, source, id, versions }) => [name, source, id, versions]), [['org/secret', 'repository', ghsa, ['1.0.0']]],
    'a private repository\'s own advisories read all the same')
  assert.deepEqual(osv, ['org/open'], 'a private repository\'s name, or one GitHub has none of, never sent to OSV')
  assert.deepEqual(listed.toSorted(), ['/repos/org/gone/security-advisories', '/repos/org/open/security-advisories', '/repos/org/secret/security-advisories'])
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ message: 'API rate limit exceeded' }, { status: 403 })))
  assert.deepEqual(await fetchBundleAdvisories(packages, signal(), { githubToken: 'viewer-token' }),
    { status: 502, body: { error: 'upstream-unavailable' }, why: { error: 'upstream-unavailable', detail: 'GitHub answered 403' } },
    'where github.com doesn\'t say, the audit fails, none sent to OSV')
})

for (const status of [401, 403, 429, 500]) {
  test(`GitHub advisory failure ${status} retries only an authenticated 401, once`, async t => {
    const credentials = []
    t.mock.method(globalThis, 'fetch', (url, options) => {
      if (url.endsWith('/v1/querybatch')) return Promise.resolve(Response.json({ results: JSON.parse(options.body).queries.map(() => ({})) }))
      if (publicRepo(url)) return Promise.resolve(publicRepo(url))
      credentials.push(new Headers(options.headers).get('authorization'))
      return Promise.resolve(Response.json({ message: 'Rejected' }, { status }))
    })
    const result = await fetchBundleAdvisories([{ ecosystem: 'github', name: 'org/dep', versions: ['1.0.0'] }], signal(), { githubToken: 'viewer-token' })
    assert.deepEqual(result, { status: 502, body: { error: 'upstream-unavailable' },
      why: { error: status === 429 ? 'upstream-busy' : 'upstream-unavailable', detail: `GitHub answered ${status}` } })
    assert.deepEqual(credentials, status === 401 ? ['Bearer viewer-token', null] : ['Bearer viewer-token'])
  })
}

test('an aborted audit does not retry a rejected GitHub token', async t => {
  const controller = new AbortController()
  let calls = 0
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (url.endsWith('/v1/querybatch')) return Promise.resolve(Response.json({ results: JSON.parse(options.body).queries.map(() => ({})) }))
    if (publicRepo(url)) return Promise.resolve(publicRepo(url))
    calls++
    controller.abort()
    return Promise.resolve(Response.json({ message: 'Bad credentials' }, { status: 401 }))
  })
  const result = await fetchBundleAdvisories([{ ecosystem: 'github', name: 'org/dep', versions: ['1.0.0'] }], controller.signal, { githubToken: 'revoked' })
  assert.deepEqual(result, { status: 502, body: { error: 'upstream-unavailable' }, why: { error: 'upstream-unavailable' } })
  assert.equal(calls, 1)
})

test('an aborted caller stops waiting for an audit and late transport failures are handled', async t => {
  const controller = new AbortController(), started = Promise.withResolvers(), transport = Promise.withResolvers()
  t.mock.method(globalThis, 'fetch', () => { started.resolve(); return transport.promise })
  const result = fetchBundleAdvisories([{ ecosystem: 'npm', name: 'dep', versions: ['1.0.0'] }], controller.signal)
  await started.promise
  controller.abort()
  assert.deepEqual(await result, { status: 502, body: { error: 'upstream-unavailable' }, why: { error: 'upstream-unavailable' } })
  transport.reject(new Error('late network failure'))
})

test('a registry response for a package outside the authorized inventory fails the audit', async t => {
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ other: [] })))
  assert.deepEqual(await fetchBundleAdvisories([{ ecosystem: 'npm', name: 'dep', versions: ['1.0.0'] }], signal()),
    { status: 502, body: { error: 'upstream-unavailable' }, why: { error: 'upstream-unavailable', detail: 'the registry answered for "other", which was not asked' } },
    'what upstream found wrong with the answer told, never what it said')
})

test('a failed audit is told why for the server\'s own telling: past its deadline, which service answered what, or the connection lost', async t => {
  const npm = [{ ecosystem: 'npm', name: 'dep', versions: ['1.0.0'] }]
  const answering = answer => t.mock.method(globalThis, 'fetch', (url, options) => {
    const told = answer(String(url), options)
    if (told) return told
    if (String(url).endsWith('/latest')) return Promise.resolve(Response.json({ name: 'dep', version: '1.0.0' }))
    if (String(url).endsWith('/advisories/bulk')) return Promise.resolve(Response.json({}))
    return Promise.resolve(Response.json({ results: JSON.parse(options.body).queries.map(() => ({})) }))
  })
  answering(url => url.endsWith('/v1/querybatch') ? Promise.resolve(Response.json({ code: 3, message: 'Invalid query' }, { status: 400 })) : null)
  assert.deepEqual((await fetchBundleAdvisories(npm, signal())).why, { error: 'upstream-unavailable', detail: 'OSV answered 400' })
  t.mock.restoreAll()
  answering(url => url.endsWith('/advisories/bulk') ? Promise.resolve(new Response('Too Many Requests', { status: 429 })) : null)
  assert.deepEqual((await fetchBundleAdvisories(npm, signal())).why, { error: 'upstream-busy', detail: 'npm’s registry answered 429' })
  t.mock.restoreAll()
  answering(() => Promise.reject(new TypeError('fetch failed', { cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) })))
  assert.deepEqual((await fetchBundleAdvisories(npm, signal())).why, { error: 'upstream-unavailable', detail: 'No connection (ECONNRESET)' })
  t.mock.restoreAll()
  answering(() => new Promise(() => {}))
  const late = await fetchBundleAdvisories(npm, AbortSignal.timeout(20))
  assert.deepEqual([late.status, late.why], [502, { error: 'upstream-timeout' }], 'past its deadline')
})
