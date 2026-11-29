// `common/bundle-sources.js` — the shared bundle-shape extractors the
// Code tab, finding tree, graph data, treemap, and in-shell FS all read
// through. Pure (no Lit / DOM / `state`), so the test imports it straight
// and feeds it hand-built `details` shapes.
//
// `bundlePackageDirs` is the piece exercised here: it mirrors a stasis
// `Bundle.sources` getter's path construction (`dir/rel`, or bare `rel`
// for the `.` root) to map every source path back to the package dir
// that owns it — the authoritative separation the package views bucket
// by. Only stasis bundles carry that metadata; sourcemaps return null.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

const { Bundle } = await import('@exodus/stasis-core/bundle')
const { createTerminal } = await import('@preventive/terminal')
const { bundleFileKinds, bundleFileLink, bundleFileSizes, bundleFilesAsMap, bundlePackageDirs, bundlePackageVersions, bundleSourceSizes, bundleSourcesAsMap, fileRowDetails,
  symlinkTarget } = await import('../common/bundle-sources.js')

// A real Bundle, because the point of these cases is what the package
// actually stores: `Bundle.sources` is the raw content of every entry,
// resources included, so only `Bundle.formats` separates source from
// the rest.
function bundleWith(files, formats) {
  return { kind: 'stasis', bundle: new Bundle({
    config: { scope: 'full' },
    modules: new Map([['.', { name: 'app', version: '1.0.0', files }]]),
    formats: new Map(Object.entries(formats)),
  }) }
}

// Minimal stand-in for an `@exodus/stasis-core` Bundle: the helper only
// touches `.modules` (a Map<dir, { files }>), so that's all we build.
function stasisDetails(modules) {
  return { kind: 'stasis', bundle: { modules: new Map(modules) } }
}

describe('bundlePackageDirs', () => {
  it('maps `.` root files to bare relative paths', () => {
    const map = bundlePackageDirs(stasisDetails([
      ['.', { files: { 'index.php': 'a', 'src/App.php': 'b' } }],
    ]))
    assert.equal(map.get('index.php'), '.')
    assert.equal(map.get('src/App.php'), '.')
  })

  it('prefixes non-root package files with the package dir', () => {
    const map = bundlePackageDirs(stasisDetails([
      ['vendor/aws/aws-crt-php', { files: { 'src/AWS.php': 'a' } }],
      ['vendor/aws/aws-sdk-php', { files: { 'src/S3/S3Client.php': 'b' } }],
    ]))
    // The two sibling workspace packages stay distinct — the whole
    // point of following stasis separation over the path heuristic
    // (which would collapse both under `vendor`).
    assert.equal(map.get('vendor/aws/aws-crt-php/src/AWS.php'), 'vendor/aws/aws-crt-php')
    assert.equal(map.get('vendor/aws/aws-sdk-php/src/S3/S3Client.php'), 'vendor/aws/aws-sdk-php')
  })

  it('lines up with the `dir/rel` keys callers look up by', () => {
    const map = bundlePackageDirs(stasisDetails([
      ['.', { files: { 'index.js': 'x' } }],
      ['node_modules/foo', { files: { 'index.js': 'y' } }],
    ]))
    assert.deepEqual([...map.keys()].toSorted(), ['index.js', 'node_modules/foo/index.js'])
    assert.equal(map.get('node_modules/foo/index.js'), 'node_modules/foo')
  })

  it('returns null for sourcemap bundles (no package metadata)', () => {
    assert.equal(bundlePackageDirs({ kind: 'sourcemap', json: { sources: ['a.js'] } }), null)
  })

  it('returns null when there is no parsed bundle', () => {
    assert.equal(bundlePackageDirs({ kind: 'stasis' }), null)
    assert.equal(bundlePackageDirs(null), null)
    assert.equal(bundlePackageDirs(undefined), null)
  })
})

describe('bundlePackageVersions', () => {
  it('maps each node_modules dependency to its version set', () => {
    const versions = bundlePackageVersions(stasisDetails([
      ['node_modules/lodash', { name: 'lodash', version: '4.17.21', files: {} }],
      ['node_modules/@scope/pkg', { name: '@scope/pkg', version: '1.2.0', files: {} }],
    ]))
    assert.deepEqual([...versions.get('lodash')], ['4.17.21'])
    assert.deepEqual([...versions.get('@scope/pkg')], ['1.2.0'])
  })

  it('collects duplicate majors of one package into a single set', () => {
    const versions = bundlePackageVersions(stasisDetails([
      ['node_modules/.pnpm/foo@1.0.0/node_modules/foo', { name: 'foo', version: '1.0.0', files: {} }],
      ['node_modules/.pnpm/foo@2.0.0/node_modules/foo', { name: 'foo', version: '2.0.0', files: {} }],
    ]))
    assert.deepEqual([...versions.get('foo')].toSorted(), ['1.0.0', '2.0.0'])
  })

  it('skips workspace / own-source entries and versionless modules', () => {
    const versions = bundlePackageVersions(stasisDetails([
      ['.', { name: null, version: null, files: {} }],                       // own source
      ['vendor/aws/aws-sdk-php', { name: 'aws-sdk-php', version: '3.0.0', files: {} }], // workspace, not node_modules
      ['node_modules/bar', { name: 'bar', version: '', files: {} }],          // no concrete version
      ['node_modules/baz', { name: 'baz', version: '1.0.0', files: {} }],     // kept
    ]))
    assert.deepEqual([...versions.keys()], ['baz'])
  })

  it('returns an empty map for sourcemaps and unparsed bundles', () => {
    assert.equal(bundlePackageVersions({ kind: 'sourcemap', json: {} }).size, 0)
    assert.equal(bundlePackageVersions({ kind: 'stasis' }).size, 0)
    assert.equal(bundlePackageVersions(null).size, 0)
  })
})

describe('bundleSourcesAsMap — what counts as a source', () => {
  it('keeps ordinary source entries', () => {
    const map = bundleSourcesAsMap(bundleWith({ 'index.js': 'export const a = 1\n' }, { 'index.js': 'commonjs' }))
    assert.deepEqual([...map], [['index.js', 'export const a = 1\n']])
  })

  // The reported bug: a readdir capture's content is a JSON array of
  // names, which is a string, so a type check waves it through and the
  // terminal mounts a file where a directory belongs.
  it('drops a `directory` capture rather than calling its listing a file', () => {
    const map = bundleSourcesAsMap(bundleWith(
      { 'index.js': 'x\n', 'assets': JSON.stringify(['a.png', 'b.png']) },
      { 'index.js': 'commonjs', 'assets': 'directory' },
    ))
    assert.deepEqual([...map.keys()], ['index.js'])
    assert.equal(map.get('assets'), undefined, 'the listing is not source')
  })

  it('drops resources, base64 ones included', () => {
    // `resource` is bytes and was already skipped by type; `resource:base64`
    // is stored as base64 TEXT and was not, despite every consumer being
    // told resources are absent.
    const map = bundleSourcesAsMap(bundleWith(
      { 'index.js': 'x\n', 'logo.png': 'iVBORw0KGgoAAAANSUhEUg==', 'blob.bin': Buffer.from([1, 2, 3]) },
      { 'index.js': 'commonjs', 'logo.png': 'resource:base64', 'blob.bin': 'resource' },
    ))
    assert.deepEqual([...map.keys()], ['index.js'])
  })

  it('keeps every entry of a bundle that records no formats (v0)', () => {
    // v0 bundles carry no per-file formats: `formats.get` is undefined,
    // which is not a resource format, so nothing is newly dropped.
    const map = bundleSourcesAsMap(bundleWith({ 'index.js': 'x\n', 'other.js': 'y\n' }, {}))
    assert.deepEqual([...map.keys()].toSorted(), ['index.js', 'other.js'])
  })

  it('leaves sourcemap bundles alone', () => {
    const map = bundleSourcesAsMap({ kind: 'sourcemap', json: { sources: ['a.js', 'b.js'], sourcesContent: ['A', null] } })
    assert.deepEqual([...map], [['a.js', 'A']], 'an omitted sourcesContent slot is still skipped')
  })
})

describe('bundleSourcesAsMap — the filesystem the terminal is handed', () => {
  // A directory capture keyed at a path real files also live under is
  // the damaging shape: before the format check the terminal saw both a
  // file and a directory at `lib`.
  const details = bundleWith(
    {
      'index.js': 'x\n',
      'lib/util.js': 'y\n',
      'lib': JSON.stringify(['util.js']),
    },
    { 'index.js': 'commonjs', 'lib/util.js': 'commonjs', 'lib': 'directory' },
  )

  const terminal = () => createTerminal(bundleSourcesAsMap(details), { mount: '/sources', home: '/', writable: '/tmp/' })

  it('lists the directory once, not once per role', async () => {
    assert.deepEqual((await terminal().run('ls')).stdout, 'index.js\nlib\n')
  })

  it('lets the directory be listed, which the phantom file prevented', async () => {
    assert.deepEqual((await terminal().run('ls lib')).stdout, 'util.js\n')
  })

  it('reports the path as a directory rather than reading a listing out of it', async () => {
    const r = await terminal().run('cat lib')
    assert.equal(r.stdout, '')
    assert.match(r.stderr, /Is a directory/u)
  })

  it('walks each path exactly once', async () => {
    const paths = (await terminal().run('find /sources')).stdout.trim().split('\n')
    assert.deepEqual(paths, [...new Set(paths)], 'no path appears twice')
    assert.deepEqual(paths.toSorted(), [
      '/sources', '/sources/index.js', '/sources/lib', '/sources/lib/util.js',
    ])
  })
})

describe('bundleFilesAsMap — the filesystem, not just the source', () => {
  // Stasis stores a resource as text when its bytes are valid UTF-8 and
  // as base64 when they are not, so the two formats need opposite
  // treatment. A round trip through the package's own serializer is
  // what proves which is which.
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x01])
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"/>'

  const details = () => {
    const bundle = new Bundle({
      config: { scope: 'full' },
      modules: new Map([['.', { name: 'app', version: '1.0.0', files: {
        'index.js': 'export const a = 1\n',
        'logo.png': Buffer.from(png).toString('base64'),
        'icon.svg': svg,
        'assets': JSON.stringify(['a.png']),
      } }]]),
      formats: new Map([
        ['index.js', 'commonjs'], ['logo.png', 'resource:base64'],
        ['icon.svg', 'resource'], ['assets', 'directory'],
      ]),
    })
    return { kind: 'stasis', bundle: Bundle.parse(bundle.serialize()) }
  }

  it('hands a base64 resource over still spelt base64, for the terminal to decode', () => {
    // Undecoded on purpose since 2.0: the terminal decodes on first
    // read, so a bundle of images costs strings rather than buffers.
    const logo = bundleFilesAsMap(details()).get('logo.png')
    assert.deepEqual(logo, { format: 'base64', data: Buffer.from(png).toString('base64') })
  })

  it('leaves a utf8 resource as the text it already is', () => {
    // `resource` is not base64 — decoding it would corrupt a readable file.
    assert.equal(bundleFilesAsMap(details()).get('icon.svg'), svg)
  })

  it('still skips directory captures', () => {
    assert.equal(bundleFilesAsMap(details()).has('assets'), false)
  })

  it('carries the source entries too', () => {
    assert.equal(bundleFilesAsMap(details()).get('index.js'), 'export const a = 1\n')
  })

  it('leaves bundleSourcesAsMap textual, which its readers rely on', () => {
    // render-bundle.js tells the language bar resources are absent.
    assert.deepEqual([...bundleSourcesAsMap(details()).keys()], ['index.js'])
  })

  it('passes a corrupt base64 spelling along, which the terminal refuses', () => {
    // Stasis never writes one. Decoding here could only drop the file
    // silently, so it is passed on as spelt and the terminal, which decodes
    // its sources as it is made, refuses the tree rather than mounting it.
    const broken = { kind: 'stasis', bundle: new Bundle({
      config: { scope: 'full' },
      modules: new Map([['.', { name: 'app', version: '1.0.0', files: { 'index.js': 'x\n', 'bad.png': '!!!not base64!!!' } }]]),
      formats: new Map([['index.js', 'commonjs'], ['bad.png', 'resource:base64']]),
    }) }
    const files = bundleFilesAsMap(broken)
    assert.deepEqual([...files.keys()].toSorted(), ['bad.png', 'index.js'], 'the file is still there')
    assert.throws(() => createTerminal(files, { mount: '/sources', home: '/', writable: '/tmp/' }), {
      name: 'TypeError', message: /"bad\.png" declares base64 that does not decode/u,
    })
  })
})

describe('bundleFilesAsMap — what the terminal makes of the bytes', () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x01])
  const files = () => bundleFilesAsMap({ kind: 'stasis', bundle: new Bundle({
    config: { scope: 'full' },
    modules: new Map([['.', { name: 'app', version: '1.0.0', files: {
      'index.js': 'export const a = 1\n',
      'logo.png': Buffer.from(png).toString('base64'),
    } }]]),
    formats: new Map([['index.js', 'commonjs'], ['logo.png', 'resource:base64']]),
  }) })
  const terminal = () => createTerminal(files(), { mount: '/sources', home: '/', writable: '/tmp/' })

  it('sizes the file by its bytes, not by the base64 that carried it', async () => {
    // 12 bytes; the base64 spelling of them is 16 characters.
    assert.equal((await terminal().run('wc -c logo.png')).stdout.trim().split(/\s+/u)[0], String(png.length))
  })

  it('declines to print bytes that spell no text', async () => {
    const r = await terminal().run('cat logo.png')
    assert.equal(r.stdout, '', 'nothing is printed')
    assert.notEqual(r.exitCode, 0, 'and the command fails')
    assert.match(r.stderr, /^cat: /u, 'saying which command refused')
    // The wording is the package's and has already been rephrased once
    // between betas, so what is pinned here is that refusing is
    // *reported* — on stderr and on the diagnostic channel — rather
    // than the file being printed as mojibake.
    assert.notEqual(r.unsupported.length, 0, 'and reported as a gap')
  })

  it('round-trips the bytes back out through base64', async () => {
    const out = (await terminal().run('base64 logo.png')).stdout.trim()
    assert.deepEqual([...Uint8Array.fromBase64(out)], [...png])
  })

  it('lists it beside the source, as a file like any other', async () => {
    assert.equal((await terminal().run('ls')).stdout, 'index.js\nlogo.png\n')
  })
})

describe('bundleFileSizes — what the Overview and Treemap weigh', () => {
  // The shape that split two near-identical bundles 5 MB / 219 MB for the
  // same directory: a directory capture at `a/b/c` over the real files
  // under it, most of them images. The terminal is the reference — `du`
  // and `wc -c` there are what the views have to agree with.
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x01, 0x02])
  const details = () => {
    const bundle = new Bundle({
      config: { scope: 'full' },
      modules: new Map([['.', { name: 'app', version: '1.0.0', files: {
        'index.js': 'export const a = "€"\n',
        'a/b/c': JSON.stringify(['icon.svg', 'logo.png', 'util.js']),
        'a/b/c/icon.svg': '<svg>€</svg>',
        'a/b/c/logo.png': Buffer.from(png).toString('base64'),
        'a/b/c/util.js': 'module.exports = 1\n',
      } }]]),
      formats: new Map([
        ['index.js', 'module'], ['a/b/c', 'directory'], ['a/b/c/icon.svg', 'resource'],
        ['a/b/c/logo.png', 'resource:base64'], ['a/b/c/util.js', 'commonjs'],
      ]),
    })
    return { kind: 'stasis', bundle: Bundle.parse(bundle.serialize()) }
  }
  const terminal = (d) => createTerminal(bundleFilesAsMap(d), { mount: '/sources', home: '/', writable: '/tmp/' })

  it('weighs every file by the bytes `wc -c` reports for it', async () => {
    const d = details()
    const sizes = bundleFileSizes(d)
    const t = terminal(d)
    for (const path of bundleFilesAsMap(d).keys()) {
      const wc = (await t.run(`wc -c ${path}`)).stdout.trim().split(/\s+/u)[0]
      assert.equal(sizes.get(path), Number(wc), path)
    }
  })

  it('weighs a base64 resource by its bytes, not by its base64 or not at all', () => {
    const logo = bundleFileSizes(details()).get('a/b/c/logo.png')
    assert.equal(logo, png.length)
    assert.notEqual(logo, Buffer.from(png).toString('base64').length)
  })

  it('weighs a utf8 resource by the UTF-8 it encodes to', () => {
    assert.equal(bundleFileSizes(details()).get('a/b/c/icon.svg'), Buffer.byteLength('<svg>€</svg>'))
  })

  it('gives a directory capture no size, so it cannot pass for a file over its own directory', () => {
    const sizes = bundleFileSizes(details())
    assert.equal(sizes.has('a/b/c'), true, 'the inventory still records it')
    assert.equal(sizes.get('a/b/c'), null)
  })

  it('adds up to the files the terminal holds, and only those', async () => {
    const d = details()
    const files = [...bundleFileSizes(d)].filter(([, size]) => size !== null)
    const found = (await terminal(d).run('find /sources -type f')).stdout.trim().split('\n')
    assert.deepEqual(files.map(([path]) => `/sources/${path}`).toSorted(), found.toSorted())
    const total = files.reduce((sum, [, size]) => sum + size, 0)
    const wc = (await terminal(d).run(`wc -c ${found.join(' ')}`)).stdout.trim().split('\n').at(-1)
    assert.equal(total, Number(wc.trim().split(/\s+/u)[0]))
  })

  it('narrows to source for the import graph, which draws no images', () => {
    const sizes = bundleSourceSizes(details())
    assert.deepEqual([...sizes.keys()].toSorted(), ['a/b/c/util.js', 'index.js'])
  })

  it('preserves unknown source sizes separately from resources and known empty files', () => {
    const sizes = bundleSourceSizes(bundleWith({ 'missing.js': null, 'empty.js': '', 'image.png': null, dir: null },
      { 'missing.js': 'commonjs', 'image.png': 'resource:base64', dir: 'directory' }))
    assert.deepEqual(sizes, new Map([['missing.js', null], ['empty.js', 0]]))
  })

  it('keeps every entry of a bundle that records no formats (v0)', () => {
    const v0 = { kind: 'stasis', bundle: Bundle.parse(JSON.stringify({
      version: 0, config: { scope: 'node_modules' }, formats: {}, imports: {}, sources: { 'node_modules/dep/a.js': 'abc' },
    })) }
    assert.deepEqual(bundleFileSizes(v0), new Map([['node_modules/dep/a.js', 3]]))
    assert.deepEqual(bundleSourceSizes(v0), bundleFileSizes(v0))
  })
})

describe('bundleFileSizes — a base64 spelling the terminal cannot read has no size', () => {
  // Every spelling here is checked against the terminal itself: where
  // `wc -c` reads the file, the size is what it says; where it refuses
  // the spelling, there is no size to report rather than an invented one.
  const spellings = {
    'padded.bin': Buffer.from([1, 2, 3, 4]).toString('base64'),
    'unpadded.bin': Buffer.from([1, 2, 3, 4]).toString('base64').replace(/=+$/u, ''),
    'two-bytes.bin': Buffer.from([0xff, 0xfe]).toString('base64'),
    'empty.bin': '',
    'bad-char.bin': '!!!not base64!!!',
    'space.bin': 'AQID BA==',
    'stray-bits.bin': 'QR==',
    'stray-bits-2.bin': 'QUJ=',
    'triple-pad.bin': 'Q===',
    'short.bin': 'QUJDR',
    'misplaced-pad.bin': 'QQ==QUJD',
  }
  const details = () => ({ kind: 'stasis', bundle: new Bundle({
    config: { scope: 'full' },
    modules: new Map([['.', { name: 'app', version: '1.0.0', files: spellings }]]),
    formats: new Map(Object.keys(spellings).map((path) => [path, 'resource:base64'])),
  }) })

  it('agrees with `wc -c` wherever the terminal takes the file, and gives no size where it refuses it', async () => {
    const sizes = bundleFileSizes(details())
    const files = bundleFilesAsMap(details())
    for (const path of Object.keys(spellings)) {
      // The terminal decodes its sources as it is made, so each spelling
      // gets a terminal of its own: one it refuses leaves no size.
      let expected = null
      try {
        const t = createTerminal(new Map([[path, files.get(path)]]), { mount: '/sources', home: '/', writable: '/tmp/' })
        const r = await t.run(`wc -c ${path}`)
        assert.equal(r.exitCode, 0, r.stderr)
        expected = Number(r.stdout.trim().split(/\s+/u)[0])
      } catch (error) {
        if (!(error instanceof TypeError) || !/declares base64 that does not decode/u.test(error.message)) throw error
      }
      assert.equal(sizes.get(path), expected, `${path} (${JSON.stringify(spellings[path])})`)
    }
    // And the cases are not all one kind.
    assert.deepEqual([...sizes].filter(([, size]) => size !== null).map(([path]) => path).toSorted(),
      ['empty.bin', 'padded.bin', 'two-bytes.bin', 'unpadded.bin'])
  })

  it('still lists the file, as the terminal does', () => {
    assert.equal(bundleFileKinds(details()).get('bad-char.bin'), 'resource')
  })
})

describe('bundleFileKinds — what the Overview lists, and which rows open a source', () => {
  const details = () => bundleWith(
    {
      'index.js': 'x\n',
      'lib': JSON.stringify(['logo.png', 'icon.svg']),
      'lib/logo.png': Buffer.from([0x89, 0xff]).toString('base64'),
      'lib/icon.svg': '<svg/>',
    },
    { 'index.js': 'commonjs', 'lib': 'directory', 'lib/logo.png': 'resource:base64', 'lib/icon.svg': 'resource' },
  )

  it('tells source from resource, and leaves the directory capture out', () => {
    assert.deepEqual(bundleFileKinds(details()), new Map([
      ['index.js', 'source'], ['lib/logo.png', 'resource'], ['lib/icon.svg', 'resource'],
    ]))
  })

  it('lists exactly the files the terminal mounts', () => {
    assert.deepEqual([...bundleFileKinds(details()).keys()].toSorted(), [...bundleFilesAsMap(details()).keys()].toSorted())
  })

  it('calls everything source where no format says otherwise (v0, sourcemaps)', () => {
    const v0 = { kind: 'stasis', bundle: Bundle.parse(JSON.stringify({
      version: 0, config: { scope: 'node_modules' }, formats: {}, imports: {}, sources: { 'node_modules/dep/a.js': 'abc' },
    })) }
    assert.deepEqual(bundleFileKinds(v0), new Map([['node_modules/dep/a.js', 'source']]))
  })

  it('leaves out a source with no body to mount, which the terminal does not list either', () => {
    // A sourcemap entry whose content was left out, and a stasis entry whose
    // body is no string under no resource format: neither is a file.
    const map = { kind: 'sourcemap', json: { sources: ['a.js', 'b.js'], sourcesContent: ['a', null] } }
    assert.deepEqual(bundleFileKinds(map), new Map([['a.js', 'source']]))
    assert.deepEqual([...bundleFileKinds(map).keys()], [...bundleFilesAsMap(map).keys()])
    const odd = bundleWith({ 'a.js': 'x', 'odd.png': { base64: 'x' } }, { 'a.js': 'module' })
    assert.deepEqual(bundleFileKinds(odd), new Map([['a.js', 'source']]))
    assert.deepEqual([...bundleFileKinds(odd).keys()], [...bundleFilesAsMap(odd).keys()])
  })

  it('leaves out a resource whose body is no string, under either resource format', () => {
    const odd = bundleWith(
      { 'a.js': 'x', 'blob.bin': Buffer.from([1, 2, 3]), 'raw.png': 7, 'bad.png': '!!!' },
      { 'a.js': 'module', 'blob.bin': 'resource', 'raw.png': 'resource:base64', 'bad.png': 'resource:base64' },
    )
    assert.deepEqual(bundleFileKinds(odd), new Map([['a.js', 'source'], ['bad.png', 'resource']]))
    assert.deepEqual([...bundleFileKinds(odd).keys()], [...bundleFilesAsMap(odd).keys()])
  })
})

describe('npm package binaries', () => {
  it('are files with a size and digest, resources rather than sources', () => {
    const details = { kind: 'sourcemap', json: { version: 3, sources: ['a.js', 'logo.png'], sourcesContent: ['x', null] },
      fileSizes: new Map([['a.js', 1], ['logo.png', 9]]), npmBinaries: new Map([['logo.png', { size: 9, digest: 'sha256-abc' }]]) }
    assert.deepEqual([...bundleSourcesAsMap(details)], [['a.js', 'x']])
    assert.deepEqual([...bundleFilesAsMap(details)], [['a.js', 'x'], ['logo.png', { format: 'digest', size: 9, digest: 'sha256-abc' }]])
    assert.deepEqual([...bundleFileKinds(details)], [['a.js', 'source'], ['logo.png', 'resource']])
  })
})

describe('symlinks among a package\'s files', () => {
  it('reads a symlink\'s row as a file with no text, its target beside its size and digest', () => {
    const details = fileRowDetails({ integrity: 'sha512-x', size: 1 }, [['index.js', 7, null, 'sha256-a', 'real.js'], ['logo.png', 1, null, 'sha256-b'], ['real.js', 2, 'x\n']])
    assert.deepEqual(details.json.sourcesContent, [null, null, 'x\n'])
    assert.deepEqual(bundleFilesAsMap(details).get('index.js'), { format: 'digest', size: 7, digest: 'sha256-a', link: 'real.js' })
    assert.deepEqual(['index.js', 'logo.png', 'real.js'].map(path => bundleFileLink(details, path)), ['real.js', undefined, undefined])
  })

  it('tells where a symlink lands from its own directory, null out of the package', () => {
    assert.equal(symlinkTarget('lib/a.js', 'b.js'), 'lib/b.js')
    assert.equal(symlinkTarget('lib/a.js', './../src//b.js'), 'src/b.js')
    assert.equal(symlinkTarget('lib', '.'), '', 'the package\'s own directory')
    assert.equal(symlinkTarget('index.js', '../other/index.js'), null, 'another package')
    assert.equal(symlinkTarget('lib/a.js', '../../.npmrc'), null, 'past node_modules')
    assert.equal(symlinkTarget('a.js', '/etc/passwd'), null, 'absolute')
  })
})
