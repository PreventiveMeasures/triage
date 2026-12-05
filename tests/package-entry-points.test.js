import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MAX_PACKAGE_BYTES, configEntryPoints, packageEntryPoints, readConfigEntryPoints, readPackageEntryPoints } from '../server-managed/package-entry-points.ts'
import { MAX_STASIS_CONFIG_BYTES } from '../server-managed/stasis-config.ts'
import { GithubApiError } from '../server-managed/github-errors.ts'

test('package declarations support main, nested conditional exports, arrays, and binary maps', () => {
  assert.deepEqual(packageEntryPoints({
    main: 'index.js',
    exports: { '.': { types: './index.d.ts', import: './index.js', require: './index.cjs' }, './extra': [null, { browser: './browser.js', default: './extra.js' }], './package.json': './package.json' },
    bin: { cli: './cli.js', alias: 'cli.js', tool: './tools/run' },
  }, 'packages/app'), ['packages/app/index.js', 'packages/app/index.cjs', 'packages/app/browser.js', 'packages/app/extra.js', 'packages/app/cli.js', 'packages/app/tools/run'])
  assert.deepEqual(packageEntryPoints({ exports: './src/index.ts', bin: 'cli.js' }, ''), ['src/index.ts', 'cli.js'])
  assert.deepEqual(packageEntryPoints({ main: './src/./entry.js', bin: './src/entry.js' }, ''), ['src/entry.js'])
})

test('suggestions omit unsafe, blocked, type-only, wildcard, and invalid declarations', () => {
  for (const path of ['../outside.js', './src/../../outside.js', '/absolute.js', 'https://example.com/x.js', './src/*.js', 'C:\\file.js', './x\ny.js', '.', './dir/', 'file.js ', 'x'.repeat(501)]) {
    assert.deepEqual(packageEntryPoints({ main: path, exports: path, bin: path }, 'packages/app'), [], path)
  }
  for (const manifest of [null, [], 'text', 123, {}, { main: {}, exports: { types: './x.d.ts', 'types@>=5': './new.d.ts', './blocked': null }, bin: ['bad.js'] }]) {
    assert.deepEqual(packageEntryPoints(manifest, ''), [])
  }
  assert.deepEqual(packageEntryPoints({ exports: { './x': 'some-dependency' }, scripts: { start: 'node server.js' } }, ''), [])
  const bin = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`cmd${i}`, `bin/${i}.js`]))
  assert.equal(packageEntryPoints({ bin }, '').length, 100)
})

test('manifest reads use the listed immutable blob and ignore malformed or oversized data', async () => {
  const sha = 'b'.repeat(40)
  const bytes = Buffer.from(JSON.stringify({ main: './index.js' }))
  const blob = { encoding: 'base64', size: bytes.length, content: bytes.toString('base64') }
  const read = suffix => { assert.equal(suffix, `/git/blobs/${sha}`); return Promise.resolve(blob) }
  assert.deepEqual(await readPackageEntryPoints(sha, 'pkg', read), ['pkg/index.js'])
  for (const invalid of [null, {}, { ...blob, encoding: 'utf-8' }, { ...blob, size: MAX_PACKAGE_BYTES + 1 }, { ...blob, size: 1 }, { encoding: 'base64', size: 1, content: 'ew==' }]) {
    assert.deepEqual(await readPackageEntryPoints(sha, '', () => Promise.resolve(invalid)), [])
  }
  assert.deepEqual(await readPackageEntryPoints(sha, '', () => Promise.reject(new Error('unavailable'))), [])
})

test('stasis.config.json suggests the entries it lists that a build takes, as repository paths', async () => {
  const text = JSON.stringify({ scope: 'full', entries: {
    './src/index.ts': {}, 'bin/../cli.js': { conditions: ['node'] }, 'contracts/Token.sol': {}, 'Token.SOL': {}, 'main.rs': {}, 'run.sh': {},
    'src/view.TSX': { jsx: true }, '.': {}, 'contracts': {}, 'odd\\name.js': {}, 'app.js': { babel: true },
  } })
  assert.deepEqual(await configEntryPoints(text, 'packages/app'), ['packages/app/src/index.ts', 'packages/app/cli.js', 'packages/app/contracts/Token.sol',
    'packages/app/src/view.TSX', 'packages/app/app.js'])
  assert.deepEqual(await configEntryPoints(JSON.stringify({ entries: { 'index.js': {} } }), ''), ['index.js'])
  assert.deepEqual(await configEntryPoints(JSON.stringify({ scope: 'full' }), ''), [])
  assert.deepEqual(await configEntryPoints(JSON.stringify({ entries: { 'index.js': { unknown: true } } }), ''), ['index.js'], 'their options are Stasis’s to check')
  await assert.rejects(configEntryPoints(JSON.stringify({ entries: { '../index.js': {} } }), ''), /within it/u)
  const many = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`src/${i}.js`, {}]))
  assert.equal((await configEntryPoints(JSON.stringify({ entries: many }), '')).length, 100)
  // A build's (strict): all, or none built.
  await assert.rejects(configEntryPoints(JSON.stringify({ entries: many }), '', undefined, true), /too-many-entries/u)
  const most = Object.fromEntries(Object.entries(many).slice(0, 100))
  assert.equal((await configEntryPoints(JSON.stringify({ entries: most }), '', undefined, true)).length, 100)
  // Nor some of them, for a pattern not expanded here.
  for (const pattern of ['src/**/*.ts', 'src/*.{js,ts}']) {
    const globbed = JSON.stringify({ entries: { 'index.js': {}, [pattern]: {} } })
    assert.deepEqual(await configEntryPoints(globbed, ''), ['index.js'], pattern)
    await assert.rejects(configEntryPoints(globbed, '', undefined, true), /config-patterns/u, pattern)
  }
})

test('a stasis.config.json’s patterns suggest the files they match, read from its listing and the trees it names, never the pattern', async () => {
  const sha = 'c'.repeat(40)
  const tree = name => name.padEnd(40, '0')
  const blobOf = text => {
    const bytes = Buffer.from(text)
    return { encoding: 'base64', size: bytes.length, content: bytes.toString('base64') }
  }
  // GitHub's: a directory's contents by path, a tree's names by `path`.
  const trees = {
    [tree('a')]: [{ path: 'main.ts', type: 'blob', mode: '100644', sha: 'f'.repeat(40) }, { path: 'link.ts', type: 'blob', mode: '120000' },
      { path: 'nested', type: 'tree', sha: tree('b') }, { path: 'vendored.ts', type: 'commit' }, { path: '.hidden.ts', type: 'blob' }, { path: 'x/y.ts', type: 'blob' }],
    [tree('c')]: [{ path: 'index.js', type: 'blob' }],
  }
  const reads = []
  const read = suffix => {
    reads.push(suffix)
    if (suffix === `/git/blobs/${sha}`) return Promise.resolve(blobOf(JSON.stringify({ entries: { 'src/*.ts': {}, '*/index.js': {}, 'none/*.ts': {}, '*.md': {}, 'src/**/*.ts': {} } })))
    const listed = trees[suffix.replace('/git/trees/', '')]
    return listed ? Promise.resolve({ sha: suffix.slice(-40), tree: listed, truncated: false }) : Promise.reject(new Error('unavailable'))
  }
  const listing = directory => [
    { name: 'src', path: `${directory}src`, type: 'dir', sha: tree('a') }, { name: 'bin', path: `${directory}bin`, type: 'dir', sha: tree('c') },
    { name: 'gone', path: `${directory}gone`, type: 'dir', sha: tree('d') }, { name: 'module', path: `${directory}module`, type: 'file', sha: tree('e'), submodule_git_url: 'x' },
    { name: 'README.md', path: `${directory}README.md`, type: 'file', sha: 'e'.repeat(40) }, { name: 'odd', path: 'elsewhere/odd', type: 'dir', sha: tree('a') },
  ]
  assert.deepEqual(await readConfigEntryPoints(sha, 'pkg', read, listing('pkg/')), ['pkg/src/link.ts', 'pkg/src/main.ts', 'pkg/bin/index.js'])
  assert.deepEqual(reads.toSorted(), [`/git/blobs/${sha}`, `/git/trees/${tree('a')}`, `/git/trees/${tree('c')}`, `/git/trees/${tree('d')}`],
    'each tree once, of the directories a pattern descends into; one that can’t be read lists none')
  assert.deepEqual(await readConfigEntryPoints(sha, '', read, listing('')), ['src/link.ts', 'src/main.ts', 'bin/index.js'])
  assert.deepEqual(await readConfigEntryPoints(sha, '', read), [], 'none without its listing, and never a pattern itself')

  const many = Array.from({ length: 30 }, (_, i) => ({ name: `d${String(i).padStart(2, '0')}`, path: `d${String(i).padStart(2, '0')}`, type: 'dir', sha: tree('c') }))
  const fanned = []
  const fanning = suffix => {
    fanned.push(suffix)
    return suffix.startsWith('/git/blobs/') ? Promise.resolve(blobOf(JSON.stringify({ entries: { '*/*.js': {} } }))) : Promise.resolve({ tree: trees[tree('c')] })
  }
  // Each directory read is the config’s own listing beside at most 19 trees.
  assert.deepEqual(await readConfigEntryPoints(sha, '', fanning, many), many.slice(0, 19).map(({ name }) => `${name}/index.js`))
  assert.equal(fanned.length, 20)

  // A build's (strict) has them all: more directories, or a tree GitHub failed to read, fail it.
  await assert.rejects(readConfigEntryPoints(sha, '', fanning, many, true), /too-many-entries/u)
  // Its config without the `**` a build's refuses (config-patterns).
  const failing = suffix => suffix === `/git/trees/${tree('d')}` ? Promise.reject(new GithubApiError(502, 'github-unreachable'))
    : suffix === `/git/blobs/${sha}` ? Promise.resolve(blobOf(JSON.stringify({ entries: { '*/index.js': {} } }))) : read(suffix)
  await assert.rejects(readConfigEntryPoints(sha, 'pkg', failing, listing('pkg/'), true), /github-unreachable/u)
  assert.deepEqual(await readConfigEntryPoints(sha, 'pkg', failing, listing('pkg/')), ['pkg/bin/index.js'], 'browsing lists those it read')
})

test('config reads use the listed immutable blob and list none where Stasis can’t tell its entries', async () => {
  const sha = 'c'.repeat(40)
  const bytes = Buffer.from(JSON.stringify({ entries: { 'index.js': {} } }))
  const blob = { encoding: 'base64', size: bytes.length, content: bytes.toString('base64') }
  const read = suffix => { assert.equal(suffix, `/git/blobs/${sha}`); return Promise.resolve(blob) }
  assert.deepEqual(await readConfigEntryPoints(sha, 'pkg', read), ['pkg/index.js'])
  const refused = Buffer.from(JSON.stringify({ entries: ['index.js'] }))
  for (const invalid of [null, { ...blob, size: MAX_STASIS_CONFIG_BYTES + 1 }, { ...blob, size: 1 }, { encoding: 'base64', size: 1, content: 'ew==' },
    { encoding: 'base64', size: refused.length, content: refused.toString('base64') }]) {
    assert.deepEqual(await readConfigEntryPoints(sha, '', () => Promise.resolve(invalid)), [])
  }
  assert.deepEqual(await readConfigEntryPoints(sha, '', () => Promise.reject(new Error('unavailable'))), [])
})
