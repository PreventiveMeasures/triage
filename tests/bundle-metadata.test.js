import assert from 'node:assert/strict'
import { it } from 'node:test'
import { Bundle } from '@exodus/stasis-core/bundle'
import { bundleNeedsSources, computeBundleFileHashes, createBundleMetadata, createBundleSummary, parseBundleMetadata } from '../common/bundle-metadata.js'
import { bundleFileKinds, bundleFileSizes, bundleFilesAsMap, bundlePackageDirs, bundleSourceSizes, bundleSourcesAsMap } from '../common/bundle-sources.js'
import { bundleImportsAsMap } from '../ui/view/bundle-graph-inputs.js'
import { bundleReasons as bundleGraphReasons } from '../common/bundle-reasons.js'
import { computeFileHash } from '@preventive/report'

function details() {
  return { integrity: 'sha512-test', kind: 'stasis', size: 2345, bundle: new Bundle({
    entries: new Set(['src/main.js']),
    modules: new Map([
      ['.', { name: 'app', version: '1', files: { 'src/main.js': 'private source €😀', 'src/empty.js': '', 'icon.png': { base64: 'private asset' } } }],
      ['node_modules/dep', { name: 'dep', version: '2', repo: { github: 'org/dep', directory: 'packages/dep' }, files: { 'a.js': 'private dependency' } }],
    ]),
    formats: new Map([['src/main.js', 'module']]),
    imports: new Map([['node,import', new Map([['src/main.js', new Map([['dep', new Map([['ios', 'node_modules/dep/a.js'], ['android', 'src/empty.js']])]])]])]]),
    reason: { run: ['src/main.js', 'node_modules/dep/a.js'] },
    repo: { github: 'org/app', directory: 'packages/app', commit: 'a'.repeat(40) },
    package: { npm: { name: '@org/app', version: '1.0.0' } },
  }) }
}

it('bundle summaries retain the source commit without the inventory or file hashes', async () => {
  const full = details()
  const summary = createBundleSummary(full)
  assert.equal(summary.commit, full.bundle.repo.commit)
  assert.equal(full.fileHashes, undefined)
  assert.deepEqual(createBundleSummary(full, await createBundleMetadata(full)), summary)
  assert.deepEqual(Object.keys(summary).toSorted(), ['codeFiles', 'commit', 'files', 'lines', 'stasisVersion'])
  assert.equal(summary.stasisVersion, 1)
})

it('round-trips hashes, UTF-8 byte sizes, package identity, imports, reasons, and entries without source bodies', async () => {
  const full = details()
  const data = await createBundleMetadata(full)
  const serialized = JSON.stringify(data)
  assert.ok(!serialized.includes('private'))
  const cached = parseBundleMetadata(JSON.parse(serialized), full.integrity)
  assert.equal(cached.metadataOnly, true)
  assert.deepEqual(bundleFileSizes(cached), bundleFileSizes(full))
  assert.deepEqual(bundleSourceSizes(cached), bundleSourceSizes(full))
  assert.equal(cached.stale, false)
  assert.equal(cached.fileSizes.get('src/main.js'), Buffer.byteLength('private source €😀'))
  assert.equal(cached.fileSizes.get('src/empty.js'), 0)
  assert.equal(cached.fileSizes.get('icon.png'), null)
  // An entry with no body to mount is no file to list, whichever way it is opened.
  assert.equal(bundleFileKinds(full).has('icon.png'), false)
  assert.deepEqual(bundleFileKinds(cached), bundleFileKinds(full))
  assert.equal(cached.lineCounts.get('src/main.js'), 1)
  assert.equal(cached.lineCounts.get('src/empty.js'), 0)
  assert.equal(cached.lineCounts.has('icon.png'), false)
  assert.deepEqual(cached.fileHashes, await computeBundleFileHashes(full))
  assert.deepEqual(bundlePackageDirs(cached), bundlePackageDirs(full))
  assert.deepEqual(bundleImportsAsMap(cached), bundleImportsAsMap(full))
  assert.deepEqual(cached.bundle.entries, full.bundle.entries)
  assert.deepEqual(cached.bundle.repo, full.bundle.repo)
  assert.deepEqual({ ...cached.bundle.modules.get('node_modules/dep').repo }, full.bundle.modules.get('node_modules/dep').repo)
  assert.deepEqual(cached.bundle.package, full.bundle.package)
  assert.deepEqual(bundleGraphReasons(cached, cached.fileHashes.keys()), bundleGraphReasons(full, full.fileHashes.keys()))
  assert.equal(bundleSourcesAsMap(cached).size, 0, 'metadata cannot masquerade as source bodies')
  for (const [file, content] of bundleSourcesAsMap(full)) assert.equal(cached.fileHashes.get(file), await computeFileHash(content))
})

it('supports legacy Stasis bundles and sourcemaps with absent source content', async () => {
  const legacy = { integrity: 'legacy', kind: 'stasis', size: 123, bundle: Bundle.parse(JSON.stringify({
    version: 0, config: { scope: 'node_modules' }, formats: {}, imports: {}, sources: { 'node_modules/dep/a.js': 'secret' },
  })) }
  const legacyMetadata = await createBundleMetadata(legacy)
  const cachedLegacy = parseBundleMetadata(legacyMetadata, 'legacy')
  assert.equal(cachedLegacy.bundle.version, 0)
  assert.equal(createBundleSummary(legacy, legacyMetadata).stasisVersion, 0, 'catalogues learn the format version without the metadata')
  assert.deepEqual(cachedLegacy.fileHashes, legacy.fileHashes)
  assert.deepEqual(bundlePackageDirs(cachedLegacy), bundlePackageDirs(legacy))
  const map = { integrity: 'map', kind: 'sourcemap', size: 200, json: { version: 3, file: 'app.js', sourceRoot: 'root', names: ['foo'], sources: ['a.js', 'b.js', 'c.js'], sourcesContent: ['秘密', null, ''] } }
  const cached = parseBundleMetadata(await createBundleMetadata(map), 'map')
  assert.deepEqual(cached.json.sources, map.json.sources)
  assert.deepEqual(cached.fileSizes, new Map([['a.js', 6], ['b.js', null], ['c.js', 0]]))
  assert.equal(cached.namesCount, 1)
  assert.equal(cached.json.sourcesContent, undefined)
  const duplicate = { integrity: map.integrity, kind: map.kind, size: map.size,
    json: { ...map.json, sources: ['same.js', 'same.js', 'same.js'], sourcesContent: ['a', 'longer', null] } }
  const cachedDuplicate = parseBundleMetadata(await createBundleMetadata(duplicate), 'map')
  assert.deepEqual(cachedDuplicate.json.sources, duplicate.json.sources)
  assert.deepEqual(cachedDuplicate.sourceSizes, [1, 6, null])
  assert.deepEqual(cachedDuplicate.fileHashes, await computeBundleFileHashes(duplicate))
})

it('rejects wrong integrities, versions, invalid sizes/hashes and mismatched inventories', async () => {
  const data = await createBundleMetadata(details())
  for (const corrupt of [
    { ...data, integrity: 'other' }, { ...data, version: 7 },
    { ...data, files: data.files.map((row) => row.slice(0, 3)) },
    { ...data, files: [['src/main.js', -1, 'bad']] },
    { ...data, files: [['src/main.js', 12, 'bad']] },
    { ...data, files: [...data.files, data.files[0]] }, { ...data, files: data.files.slice(1) },
  ]) assert.throws(() => parseBundleMetadata(corrupt, data.integrity))
})

it('shares in-flight hashing and reuses precomputed hashes for source-consuming views', async () => {
  const full = details()
  const a = computeBundleFileHashes(full), b = computeBundleFileHashes(full)
  assert.equal(a, b)
  const hashes = await a
  assert.equal(await computeBundleFileHashes(full), hashes)
  const cached = parseBundleMetadata(await createBundleMetadata(full), full.integrity)
  assert.equal(await computeBundleFileHashes(cached), cached.fileHashes)
  for (const tab of ['terminal', 'code', 'search', 'compare']) assert.equal(bundleNeedsSources(tab), true)
  for (const tab of ['overview', 'graph', 'treemap', 'issues', 'advisories']) {
    assert.equal(bundleNeedsSources(tab), false)
    assert.equal(bundleNeedsSources(tab, 'src/main.js'), true)
  }
})

// The bundle a stale index hid: a directory capture over the directory it
// lists, with a base64 image and a utf8 resource beside the source.
function withResources() {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe])
  return { integrity: 'sha512-resources', kind: 'stasis', size: 999, bundle: Bundle.parse(new Bundle({
    modules: new Map([['.', { name: 'app', version: '1', files: {
      'src/main.js': 'export default 1\n',
      'assets': JSON.stringify(['icon.svg', 'logo.png']),
      'assets/icon.svg': '<svg/>',
      'assets/logo.png': png.toString('base64'),
    } }]]),
    formats: new Map([['src/main.js', 'module'], ['assets', 'directory'], ['assets/icon.svg', 'resource'], ['assets/logo.png', 'resource:base64']]),
    entries: new Set(['src/main.js']),
  }).serialize()) }
}

it('keeps a resource\'s byte size, and no hash or line count, since it is no source', async () => {
  const full = withResources()
  const data = await createBundleMetadata(full)
  assert.equal(data.version, 6)
  const rows = new Map(data.files.map(([path, ...rest]) => [path, rest]))
  assert.deepEqual(rows.get('assets/logo.png'), [7, null, null])
  assert.deepEqual(rows.get('assets/icon.svg'), [6, null, null])
  assert.deepEqual(rows.get('assets'), [null, null, null])
  assert.equal(rows.get('src/main.js')[0], 17)
  const cached = parseBundleMetadata(JSON.parse(JSON.stringify(data)), full.integrity)
  assert.equal(cached.stale, false)
  assert.deepEqual(bundleFileSizes(cached), bundleFileSizes(full))
  assert.deepEqual(bundleFileKinds(cached), bundleFileKinds(full), 'a metadata-only open tells resources apart too')
  assert.deepEqual([...cached.fileHashes.keys()], ['src/main.js'])
})

it('reads version 2 hashes but rebuilds metadata that predates bundle origins', async () => {
  const full = withResources()
  const data = { ...await createBundleMetadata(full), version: 2 }
  const cached = parseBundleMetadata(data, full.integrity)
  assert.equal(cached.stale, true)
  assert.deepEqual(cached.fileHashes, full.fileHashes)
})

it('counts lines of code without blank lines, and rebuilds version 4 metadata that counted them', async () => {
  const full = { integrity: 'sha512-blank', kind: 'stasis', size: 64, bundle: new Bundle({
    modules: new Map([['.', { name: 'app', version: '1', files: { 'src/blank.js': '// comment\n\n  \nexport {}\n\n', 'src/code.js': 'a\r\n\r\nb' } }]]),
  }) }
  const data = await createBundleMetadata(full)
  const lines = new Map(data.files.map(([path, , , count]) => [path, count]))
  assert.equal(lines.get('src/blank.js'), 2, 'the comment and the code, not the blank lines')
  assert.equal(lines.get('src/code.js'), 2)
  assert.equal(data.codeStats.lines, [...lines.values()].reduce((sum, count) => sum + (count ?? 0), 0))
  assert.equal(createBundleSummary(full, data).lines, data.codeStats.lines)
  const cached = parseBundleMetadata({ ...data, version: 4 }, full.integrity)
  assert.equal(cached.stale, true, 'a version 4 count included blank lines')
  assert.deepEqual(cached.fileHashes, await computeBundleFileHashes(full))
})

it('names a language after an extension that is also a property of every object', async () => {
  for (const ext of ['constructor', '__proto__']) {
    const full = { integrity: 'sha512-ext', kind: 'sourcemap', size: 40, json: { sources: ['a.js', `x.${ext}`], sourcesContent: ['one', 'two'] } }
    const data = JSON.parse(JSON.stringify(await createBundleMetadata(full)))
    assert.deepEqual(data.codeStats.languages.map(({ key, label }) => [key, label]).toSorted(), [[`extension:${ext}`, `.${ext}`], ['javascript', 'JavaScript']])
    assert.deepEqual(parseBundleMetadata(data, full.integrity).codeStats, data.codeStats)
  }
})

it('retains an explicit repository root and rebuilds version 3 metadata without dependency repositories', async () => {
  const full = details()
  full.bundle.repo = { github: 'org/app', directory: '' }
  const data = await createBundleMetadata(full)
  assert.equal(parseBundleMetadata(data, full.integrity).bundle.repo.directory, '')
  const legacy = structuredClone(data)
  legacy.version = 3
  delete legacy.bundle.modules['node_modules/dep'].repo
  const cached = parseBundleMetadata(legacy, full.integrity)
  assert.equal(cached.stale, true)
  assert.deepEqual(cached.fileHashes, full.fileHashes)
  const oldBundle = JSON.parse(full.bundle.serialize())
  oldBundle.repo = { github: 'org/app', root: true }
  assert.equal(Bundle.parse(JSON.stringify(oldBundle)).repo.directory, undefined, 'legacy root markers remain unknown')
})

it('records a base64 resource that does not decode without a size, and reads it back', async () => {
  const full = withResources()
  full.bundle = Bundle.parse(JSON.stringify({ ...JSON.parse(full.bundle.serialize()) }))
  full.bundle.modules.get('.').files['assets/logo.png'] = '!!!not base64!!!'
  const data = await createBundleMetadata(full)
  assert.deepEqual(data.files.find(([path]) => path === 'assets/logo.png'), ['assets/logo.png', null, null, null])
  const cached = parseBundleMetadata(JSON.parse(JSON.stringify(data)), full.integrity)
  assert.equal(cached.fileSizes.get('assets/logo.png'), null)
  assert.equal(bundleFileKinds(cached).get('assets/logo.png'), 'resource', 'still a file to list')
})

it('rejects a current index whose hashes disagree with what is source', async () => {
  const data = await createBundleMetadata(withResources())
  const hash = data.files.find(([path]) => path === 'src/main.js')[2]
  const edit = (path, change) => ({ ...data, files: data.files.map((row) => row[0] === path ? change(row) : row) })
  for (const corrupt of [
    edit('assets/logo.png', ([path, size, , lines]) => [path, size, hash, lines]),
    edit('src/main.js', ([path, size, , lines]) => [path, size, null, lines]),
    edit('assets', ([path, , , lines]) => [path, null, hash, lines]),
  ]) assert.throws(() => parseBundleMetadata(corrupt, data.integrity))
})

it('reads a version 1 index for its hashes, but marks it stale', async () => {
  // What the code before #313 wrote for this bundle: the directory
  // capture a file, the image its base64 text, each with a hash.
  const full = withResources()
  const hashOf = (content) => computeFileHash(content)
  const v1 = { version: 1, integrity: full.integrity, kind: 'stasis', size: full.size, bundle: (await createBundleMetadata(full)).bundle, files: [] }
  for (const [path, content] of full.bundle.sources) v1.files.push([path, Buffer.byteLength(content), await hashOf(content), 1])
  const cached = parseBundleMetadata(v1, full.integrity)
  assert.equal(cached.stale, true)
  assert.equal(cached.fileHashes.get('src/main.js'), await hashOf('export default 1\n'), 'hashes still serve report lookups')
  assert.notDeepEqual(cached.fileSizes, bundleFileSizes(full), 'its sizes are the ones that were wrong')
  // Three-column rows are version 1 only, and still read.
  assert.equal(parseBundleMetadata({ ...v1, files: v1.files.map((row) => row.slice(0, 3)) }, full.integrity).stale, true)
})

it('lists exactly the files the terminal mounts, for every entry shape, on a full and a metadata-only open', async () => {
  // Every shape a parsed bundle can carry: `Bundle.parse` does not check a
  // body's type, so a malformed bundle can hold a non-string body under any
  // format.
  const files = {
    'src/a.js': 'export default 1\n',
    'src/odd.js': 42,
    'res/icon.svg': '<svg/>',
    'res/blob.bin': Buffer.from([1, 2, 3]),
    'res/logo.png': Buffer.from([0x89, 0xff]).toString('base64'),
    'res/broken.png': '!!!not base64!!!',
    'res/null.png': null,
    'res': JSON.stringify(['blob.bin', 'broken.png', 'icon.svg', 'logo.png', 'null.png']),
  }
  const formats = new Map([
    ['src/a.js', 'module'], ['src/odd.js', 'module'], ['res/icon.svg', 'resource'], ['res/blob.bin', 'resource'],
    ['res/logo.png', 'resource:base64'], ['res/broken.png', 'resource:base64'], ['res/null.png', 'resource:base64'], ['res', 'directory'],
  ])
  const full = { integrity: 'sha512-shapes', kind: 'stasis', size: 1, bundle: new Bundle({
    modules: new Map([['.', { name: 'app', version: '1', files }]]), formats, entries: new Set(['src/a.js']),
  }) }
  const mounted = [...bundleFilesAsMap(full).keys()].toSorted()
  assert.deepEqual(mounted, ['res/broken.png', 'res/icon.svg', 'res/logo.png', 'src/a.js'])
  assert.deepEqual([...bundleFileKinds(full).keys()].toSorted(), mounted)
  const data = await createBundleMetadata(full)
  assert.deepEqual(data.unsized, ['res/broken.png'])
  const cached = parseBundleMetadata(JSON.parse(JSON.stringify(data)), full.integrity)
  assert.deepEqual(bundleFileKinds(cached), bundleFileKinds(full))
  assert.deepEqual(bundleFileKinds(full), new Map([
    ['src/a.js', 'source'], ['res/icon.svg', 'resource'], ['res/logo.png', 'resource'], ['res/broken.png', 'resource'],
  ]))
})

it('rejects an `unsized` list that names a sized file, a non-base64 path, or a path twice', async () => {
  const full = withResources()
  full.bundle.modules.get('.').files['assets/logo.png'] = '!!!not base64!!!'
  const data = await createBundleMetadata(full)
  assert.doesNotThrow(() => parseBundleMetadata(data, data.integrity))
  for (const unsized of [['src/main.js'], ['assets'], ['assets/logo.png', 'assets/logo.png'], 'assets/logo.png', ['nowhere.png']]) {
    assert.throws(() => parseBundleMetadata({ ...data, unsized }, data.integrity), JSON.stringify(unsized))
  }
})
