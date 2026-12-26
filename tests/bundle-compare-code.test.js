import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { keyed } from 'lit/directives/keyed.js'
import { Bundle } from '@exodus/stasis-core/bundle'
import { computeFileHash } from '@preventive/report'
import { renamedDiff } from '@preventive/compare/names.js'
import { changeBlocks } from '../common/line-diff.js'
import { needsPrettyPrint } from '../common/pretty-print.js'
import { encodeMappings } from '../common/sourcemap-mappings.js'
import { toldVersion } from './_npm-risk.js'
import { typeOnlyRuns, typeOnlyStamped } from '../server-managed/type-only-proof.js'
import { templates } from './_lit.js'

const state = {}
mock.module('../client/index.js', { namedExports: { state, BUNDLE_SOURCE_WRAP_KEY: 'wrap' } })
mock.module('../ui/view/bundle-code-splitter.js', { namedExports: {} })
// The server's pretty-printed copies, by bundle and path, and its diffs of
// two with renamed names hidden, worked out from them as it does
// (@preventive/compare's renamedDiff, whitespace changes shown),
// naming the two files' hashes (each asked for alone noted; an error in place
// of the base's copy fails its diff). A comparison's copies are those of
// either bundle's files, each naming its file's hash, as the view's bundles
// have them (`viewed`, the latest last), but those it leaves out (`unsent`,
// by bundle and path), asked for alone; each comparison asked for noted. Its
// rename diffs, those of its files minified on both sides at one path whose
// copies it has, but those it leaves out (`unsent`), each comparison asked
// for noted (`renameStreams`).
const comparisons = [], pretty = new Map(), renameDiffs = [], renameStreams = [], unsent = new Set(), viewed = new Set()
// Copies' layout blank lines, by `id:path`, as the server tells them; none told where unset.
const blanks = new Map()
// A declaration file's copy's lines that run, by `id:path`, as the server keeps them with it; none told where unset.
const copyRuns = new Map()
// What the server tells with a copy: its layout blank lines and lines that run, where set.
const copyTold = named => ({ ...blanks.has(named) ? { blank: blanks.get(named) } : {}, ...copyRuns.has(named) ? { runs: copyRuns.get(named) } : {} })
// Printed copies kept with their lines that run, `[id:path, text, runs]` each.
const printedCopies = copies => {
  for (const [named, text, runs] of copies) {
    pretty.set(named, text)
    copyRuns.set(named, runs)
  }
}
// Each comparison's proofs of files changed in types alone asked for, as the
// server proves them (type-only-proof.js: @preventive/compare's compareTrees
// `typeOnly`), and of those in types alone but for what runs, with its lines,
// of the view's bundles' files paired as the view pairs them.
const typeProofs = []
// The rename diffs the mock server is working out at once, and the most so far;
// `held`, while set, a promise each waits for before it answers.
const flying = { now: 0, most: 0, held: null }
// Bundles whose diffs the server answers for another base file than the one
// asked about, or (`id:copy`) as worked out from another copy of it.
const misanswered = new Set()
// Files (`id:path`) whose diffs the server gives up on, as it does on copies
// too long to work out in time: the view asks for them as it paints, even
// after their test, and none is worked out for seconds while later tests run.
const tooLong = new Set()
// Files (`id:path`) the server can't diff as code, whose diffs it refuses.
const undiffable = new Set()
// Bundles whose diffs the server answers with blocks that don't take its old side to the new, as a fault
// in it would: none at all.
const unheld = new Set()
// A rename diff as the mock server answers it, of `path` in bundle `id` and
// `otherPath` in `other`, their files' hashes `hash` and `otherHash`.
async function renameAnswer(id, other, path, otherPath, hash, otherHash) {
  if (tooLong.has(`${id}:${path}`)) throw Object.assign(new Error('Comparing this file took too long.'), { status: 504 })
  if (undiffable.has(`${id}:${path}`)) throw Object.assign(new Error("This file couldn't be compared as code."), { status: 422 })
  const [before, after] = [pretty.get(`${id}:${path}`), pretty.get(`${other}:${otherPath}`)]
  if (before instanceof Error) throw before
  flying.most = Math.max(flying.most, ++flying.now)
  await flying.held
  // Answered wrongly as it was once let go, all of one answer alike, however
  // long working it out takes.
  const [otherFile, otherCopy] = [misanswered.has(id), misanswered.has(`${id}:copy`)]
  const { warnings, ...diff } = await renamedDiff(before, after).finally(() => { flying.now-- })
  assert.deepEqual(warnings, [])
  const [prettyHash, otherPrettyHash] = await Promise.all([otherCopy ? `${before}x` : before, after].map(computeFileHash))
  return { ...diff, blocks: unheld.has(id) ? [] : diff.blocks,
    hash: otherFile ? `${hash}x` : hash, otherHash, prettyHash, otherPrettyHash }
}
mock.module('../ui/view/client-managed.js', { namedExports: {
  fetchPrettyBundleFile: (id, path, hash) => (pretty.get(`${id}:${path}`) instanceof Error ? Promise.reject(pretty.get(`${id}:${path}`))
    : Promise.resolve({ text: pretty.get(`${id}:${path}`), source: hash, ...copyTold(`${id}:${path}`) })),
  fetchPrettyNpmFile() {},
  fetchPrettyNpmFiles() {},
  async fetchPrettyBundleChanges(id, other, onLine) {
    comparisons.push({ id, other })
    for (const [side, managedId] of [['base', id], ['other', other]]) {
      const bundle = [...viewed].findLast(held => held?.managedId === managedId)
      for (const [named, copy] of [...pretty].filter(([held]) => held.startsWith(`${managedId}:`) && !unsent.has(held))) {
        const path = named.slice(managedId.length + 1)
        const file = bundle && bundleFilesAsMap(bundle).get(path)
        if (typeof file !== 'string') continue
        const source = await computeFileHash(file)
        await onLine(copy instanceof Error ? { side, path, source, status: copy.status, message: copy.message }
          : { side, path, source, text: copy, ...copyTold(named) })
      }
    }
  },
  fetchPrettyNpmChanges() {},
  fetchBundleRenameDiff(id, other, params) {
    renameDiffs.push({ id, other, ...params })
    return renameAnswer(id, other, params.path, params.otherPath, params.hash, params.otherHash)
  },
  fetchNpmRenameDiff() {},
  async fetchBundleRenameDiffs(id, other, onLine, { scope = '' } = {}) {
    renameStreams.push({ id, other, ...scope ? { scope } : {} })
    const [base, next] = [id, other].map(managedId => [...viewed].findLast(held => held?.managedId === managedId))
    const [olds, news] = [bundleFilesAsMap(base), bundleFilesAsMap(next)]
    for (const path of [...news.keys()].toSorted()) {
      const [before, after] = [olds.get(path), news.get(path)]
      if (typeof before !== 'string' || typeof after !== 'string' || before === after || [id, other].some(held => !pretty.has(`${held}:${path}`) || unsent.has(`${held}:${path}`))
        || ![before, after].every(text => needsPrettyPrint(path, text))) continue
      const [hash, otherHash] = await Promise.all([before, after].map(computeFileHash))
      let answer
      try { answer = { ...await renameAnswer(id, other, path, path, hash, otherHash), path, otherPath: path } }
      catch (err) { answer = { path, hash, otherPath: path, otherHash, status: err.status ?? 422, message: err.message } }
      await onLine(answer)
    }
  },
  fetchNpmRenameDiffs() {},
  async fetchBundleTypeOnly(id, other, onLine, { scope = '' } = {}) {
    typeProofs.push({ id, other, ...scope ? { scope } : {} })
    await typeOnlyAnswer(...[id, other].map(managedId => bundleFilesAsMap([...viewed].findLast(held => held?.managedId === managedId))), onLine)
  },
  // Two versions of a package as the view's have them, or one against no
  // files, `otherVersion` `(empty)`, `version` the one read.
  async fetchNpmTypeOnly(name, version, otherVersion, onLine) {
    typeProofs.push({ name, version, otherVersion })
    const files = at => bundleFilesAsMap([...viewed].findLast(held => held?.npm?.name === name && held.npm.version === at))
    await typeOnlyAnswer(...otherVersion === '(empty)' ? [new Map(), files(version)] : [files(version), files(otherVersion)], onLine)
  },
} })
// The mock server's type-only answer of two sides' files, by path.
async function typeOnlyAnswer(olds, news, onLine) {
  const { changed, onlyBase, onlyOther } = computeBundleDiff(olds, news, () => '.').files
  const pairs = [...changed.map(({ path, basePath = path }) => [basePath, path]), ...onlyBase.map(({ path, basePath = path }) => [basePath, null]), ...onlyOther.map(({ path }) => [null, path])]
  for (const [path, otherPath] of pairs) {
    const [before, after] = [path && olds.get(path), otherPath && news.get(otherPath)]
    if (![before, after].every(text => text === null || typeof text === 'string')) continue
    const file = (name, text) => (name === null ? null : { path: name, text })
    const sides = [file(path, before), file(otherPath, after)]
    const proven = typeOnlyStamped(...sides) || typeOnlyRuns(...sides)
    if (!proven) continue
    const hash = text => (text === null ? null : computeFileHash(text))
    await onLine({ path, hash: await hash(before), otherPath, otherHash: await hash(after), ...proven !== true && proven })
  }
}
mock.module('lit/directives/repeat.js', { namedExports: { repeat: (items, _key, template) => items.map(template) } })
// Prism can't load here, so text is drawn uncolored, unless a test colors it
// with `highlighting.markup`, a text to the markup Prism would give.
const highlighting = { markup: null }
const prism = await import('../ui/view/prism-highlight.js')
mock.module('../ui/view/prism-highlight.js', { namedExports: { ...prism, highlight: code => Promise.resolve(highlighting.markup?.(code) ?? null) } })
// The check a source map's listings' diff is held to, its answer `refusal`
// in place of its own while that is set.
const listingCheck = { refusal: null, asked: 0 }
const prettySourcemap = await import('../common/pretty-sourcemap.js')
mock.module('../common/pretty-sourcemap.js', { namedExports: { ...prettySourcemap,
  sourcemapDiffRebuilds: (...args) => { listingCheck.asked++; return listingCheck.refusal ?? prettySourcemap.sourcemapDiffRebuilds(...args) } } })
const { bundleFileMeta, computeBundleDiff, computeResolutionDiff } = await import('../common/bundle-compare-diff.js')
const { bundleCompareResolutions } = await import('../common/bundle-compare-inputs.js')
const { bundleFilesAsMap } = await import('../common/bundle-sources.js')
const { resolutionRows } = await import('../ui/view/bundle-compare-files.js')
const { npmDependencyFlagTags } = await import('../ui/view/npm-dependency-checks.js')
await import('../ui/view/bundle-compare-code.js')
const { prefs } = await import('../ui/view/bundle-compare-prefs.js')
const CompareCode = customElements.get('bundle-compare-code')
// The bundles each view is drawn with, for the mock server's comparisons.
const willUpdate = CompareCode.prototype.willUpdate
CompareCode.prototype.willUpdate = function (changed) {
  viewed.delete(this.base)
  viewed.delete(this.other)
  viewed.add(this.base).add(this.other)
  return willUpdate.call(this, changed)
}

// Template text with class maps spelled out, so rows can be matched by class,
// and what a `keyed` draws, its key aside.
const KEYED = keyed(null, null)._$litDirective$
function renderText(value) {
  if (Array.isArray(value)) return value.map(renderText).join('')
  if (value?.strings) return value.strings.map((text, i) => text + renderText(value.values[i])).join('')
  if (value?._$litDirective$ === KEYED) return renderText(value.values[1])
  if (value?._$litDirective$) {
    const [first] = value.values
    if (first && typeof first === 'object' && !Array.isArray(first) && !first.strings) {
      return Object.entries(first).filter(([, on]) => on).map(([name]) => name).join(' ')
    }
    return renderText(first)
  }
  return value == null || typeof value === 'symbol' || typeof value === 'function' ? '' : String(value)
}

// A source map's version, by its integrity and files; an npm version's where
// it has a `manifest`.
// An npm version, with a manifest, its risk told as the server tells it
// (_npm-risk.js); else a bundle's files.
const version = (integrity, files, manifest = null) => {
  const read = { integrity, kind: 'sourcemap', json: { version: 3, sources: Object.keys(files), sourcesContent: Object.values(files) } }
  return manifest ? toldVersion({ ...read, npm: { name: 'pkg', version: integrity, manifest } }) : read
}

// Code comparing `base` with `other`, `fields` among its properties, ready to
// render: `render(path)` its text with `path` open, `head(path)` its file's head.
function compareOf(base, other, fields = {}) {
  const element = Object.assign(new CompareCode(), { base, other, resolutions: [],
    files: computeBundleDiff(bundleFilesAsMap(base), bundleFilesAsMap(other), () => '__own__').files, ...fields })
  element.willUpdate(new Map([['base'], ['other'], ['files'], ['resolutions']]))
  const render = path => { element.path = path; return renderText(element.render()) }
  return { element, render, head: path => /<header class="bundle-code-main-bar bundle-compare-code-bar">([^]*?)<\/header>/u.exec(render(path))[1] }
}

function details(integrity, major, extra = {}) {
  const v2 = major === 2
  const own = {
    ...extra,
    'src/api.js': v2 ? 'export const a = 2\nexport const b = 1\n' : 'export const a = 1\nexport const b = 1\n',
    'src/server.js': "import pick from 'lodash/pick'\nexport const start = () => pick\n",
    'assets/logo.png': v2 ? 'AQ==' : 'AA==',
    ...v2 ? { 'src/features/search.js': 'export const search = 1\n' } : { 'src/legacy.js': 'module.exports = 1\n' },
  }
  const modules = new Map([['.', { name: 'app', version: '1.0.0', files: own }],
    v2 ? ['node_modules/zod', { name: 'zod', version: '3.0.0', files: { 'index.js': 'export const z = 1\n' } }]
      : ['node_modules/left-pad', { name: 'left-pad', version: '1.0.0', files: { 'index.js': 'module.exports = 1\n' } }]])
  const imports = new Map([['node, import', new Map([['src/server.js', new Map([['lodash/pick', v2 ? 'node_modules/lodash/pick.js' : 'node_modules/lodash/pick.cjs']])]])]])
  return { integrity, kind: 'stasis', bundle: new Bundle({ modules, imports, formats: new Map([['assets/logo.png', 'resource:base64']]) }) }
}

// Each view's bundles told apart by their integrity, as different texts are,
// so no view is drawn with copies another's comparison brought.
let views = 0
function view(path = null, extra = [{}, {}]) {
  views++
  const base = details(`base-${views}`, 1, extra[0]), other = details(`other-${views}`, 2, extra[1])
  const element = new CompareCode()
  element.base = base
  element.other = other
  element.files = computeBundleDiff(bundleFilesAsMap(base), bundleFilesAsMap(other), file => /^node_modules\/[^/]+/u.exec(file)?.[0] ?? '__own__').files
  element.resolutions = computeResolutionDiff(bundleCompareResolutions(base), bundleCompareResolutions(other)).changed
  element.baseName = 'Before'
  element.otherName = 'After'
  element.path = path
  element.willUpdate(new Map([['base'], ['other'], ['files'], ['resolutions']]))
  return element
}

// Bound attributes render unquoted here: `class=a b data-tooltip=path>`.
const dirMarks = markup => Object.fromEntries([...markup.matchAll(/<summary[^]*?<\/summary>/gu)].map(([summary]) => [
  /data-tooltip-truncated data-tooltip=([^\s>]+)>/u.exec(summary)[1], /bundle-compare-code-letter (\w+)/u.exec(summary)?.[1] ?? null]))
const fileMarks = markup => Object.fromEntries([...markup.matchAll(/<button type="button" class=bundle-code-tree-link[^]*?<\/button>/gu)].map(([row]) => [
  /bundle-code-tree-name[^>]*data-tooltip=([^\s>]+)>/u.exec(row)[1], [...row.matchAll(/bundle-compare-code-letter (\w+)/gu)].map(m => m[1])]))

test('the Code tree keeps a package the base records across a root move, and a removed file its format', () => {
  const base = { integrity: 'base', kind: 'stasis', bundle: new Bundle({
    modules: new Map([['.', { name: 'app', version: '1.0.0', files: { 'a.js': 'a', 'b.js': 'b', 'old.png': 'AA==' } }],
      ['crates/foo', { name: 'foo', version: '0.1.0', ecosystem: 'cargo', files: { 'lib.rs': 'fn a() {}\n', 'old.rs': 'fn o() {}\n' } }]]),
    formats: new Map([['old.png', 'resource:base64']]),
  }) }
  const sources = { 'src/a.js': 'a', 'src/b.js': 'b', 'src/crates/foo/lib.rs': 'fn b() {}\n', __prelude__: 'p' }
  const other = { integrity: 'other', kind: 'sourcemap', json: { version: 3, sources: Object.keys(sources), sourcesContent: Object.values(sources), mappings: '' } }
  const { element } = compareOf(base, other)
  assert.deepEqual(element.files.root, { base: '', other: 'src/' })
  assert.equal(element._tree().tree.dirs.get('src')?.dirs.get('crates')?.dirs.get('foo')?.package?.name, 'foo')
  assert.equal(element._format('src/old.png'), 'resource:base64')
})

test('an npm file either side holds as binary reads `binary` in the Code view, each side under its own path', () => {
  const npm = (integrity, sources, binaries = []) => ({ integrity, kind: 'sourcemap', json: { version: 3, sources: Object.keys(sources), sourcesContent: Object.values(sources), mappings: '' },
    npmBinaries: new Map(binaries.map(path => [path, { size: 4, digest: `sha512-${path}` }])) })
  const { element } = compareOf(npm('base', { 'index.js': 'a\n' }, ['LICENSE']), npm('other', { 'index.js': 'b\n', 'LICENSE': 'MIT\n' }))
  assert.equal(element._entries.get('LICENSE')?.kind, 'changed')
  assert.equal(element._format('LICENSE'), 'binary', 'binary in the base, text in the open one')
  assert.equal(element._format('index.js'), undefined)
})

test('a Stasis file either side holds as not text reads that format in the Code view, though the other holds it as text', () => {
  const stasis = (integrity, files, formats) => ({ integrity, kind: 'stasis', bundle: new Bundle({ modules: new Map([['.', { name: 'app', version: '1.0.0', files }]]), formats: new Map(formats) }) })
  const base = stasis('base', { 'LICENSE': 'AA==', 'a.js': 'a' }, [['LICENSE', 'resource:base64']])
  for (const other of [stasis('other', { 'LICENSE': 'MIT\n', 'a.js': 'b' }, [['LICENSE', 'resource']]),
    { integrity: 'other', kind: 'sourcemap', json: { version: 3, sources: ['LICENSE', 'a.js'], sourcesContent: ['MIT\n', 'b'], mappings: '' } }]) {
    const { element } = compareOf(base, other)
    assert.equal(element._entries.get('LICENSE')?.kind, 'changed', other.kind)
    assert.equal(element._format('LICENSE'), 'resource:base64', other.kind)
  }
})

test('the Code tree keeps a base package outside a stripped root where its files read', () => {
  const base = { integrity: 'base', kind: 'stasis', bundle: new Bundle({
    modules: new Map([['.', { name: 'app', version: '1.0.0', files: { 'src/a.js': 'a', 'src/b.js': 'b' } }],
      ['tools/crate', { name: 'crate', version: '0.1.0', ecosystem: 'cargo', files: { 'lib.rs': 'fn a() {}\n' } }]]),
  }) }
  const sources = { 'a.js': 'a2', 'b.js': 'b' }
  const other = { integrity: 'other', kind: 'sourcemap', json: { version: 3, sources: Object.keys(sources), sourcesContent: Object.values(sources), mappings: '' } }
  const { element } = compareOf(base, other)
  assert.deepEqual(element.files.root, { base: 'src/', other: '' })
  assert.deepEqual(element.files.onlyBase.map(row => row.path), ['../tools/crate/lib.rs'])
  assert.equal(element._tree().tree.dirs.get('..')?.dirs.get('tools')?.dirs.get('crate')?.package?.name, 'crate')
})

test('the Code tree keeps a base package where a colliding fallback placed its files', () => {
  const base = { integrity: 'base', kind: 'stasis', bundle: new Bundle({
    modules: new Map([['.', { name: 'app', version: '1.0.0', files: { 'src/a.js': 'a', 'src/b.js': 'b' } }],
      ['tools/crate', { name: 'crate', version: '0.1.0', ecosystem: 'cargo', files: { 'lib.rs': 'fn a() {}\n' } }]]),
  }) }
  const sources = { 'a.js': 'a2', 'b.js': 'b', '../tools/crate/lib.rs': 'fn other() {}\n' }
  const other = { integrity: 'other', kind: 'sourcemap', json: { version: 3, sources: Object.keys(sources), sourcesContent: Object.values(sources), mappings: '' } }
  const { element } = compareOf(base, other)
  assert.deepEqual(element.files.onlyBase.map(row => row.path), ['../../tools/crate/lib.rs'])
  assert.equal(element._tree().tree.dirs.get('..')?.dirs.get('..')?.dirs.get('tools')?.dirs.get('crate')?.package?.name, 'crate')
})

test('the Code view lists every differing file, repointed importers too, with kind letters on files and on new or gone directories', () => {
  const markup = renderText(view().render())
  const dirs = dirMarks(markup)
  assert.equal(dirs['node_modules/left-pad'], 'removed', 'a package only the base carries is marked D')
  assert.equal(dirs['node_modules/zod'], 'added')
  assert.equal(dirs['src/features'], 'added')
  assert.equal(dirs.src, null, 'a directory both sides carry has no mark')
  assert.deepEqual(fileMarks(markup), {
    'assets/logo.png': ['changed'],
    'node_modules/left-pad/index.js': ['removed'],
    'node_modules/zod/index.js': ['added'],
    'src/features/search.js': ['added'],
    'src/api.js': ['changed'],
    'src/legacy.js': ['removed'],
    'src/server.js': ['repointed'],
  })
  assert.match(markup, /@click=>repointed<\/button>/u, "kind toggles carry no counts: the summary has them")
})

test('a file whose import was repointed shows its imports and its whole source, the importing line marked', () => {
  const markup = renderText(view('src/server.js').render())
  assert.match(markup, /bundle-compare-code-pill repointed>Repointed/u)
  assert.match(markup, /<code[^>]*>lodash\/pick<\/code>/u)
  assert.match(markup, /<h4>Repointed import <b>1<\/b><\/h4>/u)
  assert.match(markup, /Before<\/span><code[^>]*>node_modules\/lodash\/pick\.cjs/u)
  assert.match(markup, /After<\/span><code[^>]*>node_modules\/lodash\/pick\.js/u)
  assert.match(markup, /aria-label=Go to line 1/u)
  const source = markup.slice(markup.indexOf('aria-label="Source"'))
  assert.deepEqual([...source.matchAll(/data-line=(\d+)>/gu)].map(m => m[1]), ['1', '2'], 'every line of the file, in one column')
  assert.match(source, /class=diff-row ctx is-import role="row" data-line=1>/u)
  assert.doesNotMatch(source, /diff-row ctx is-import role="row" data-line=2>/u)
  assert.doesNotMatch(markup, /Unified<\/button>/u, 'no diff layout to choose')
})

test('a changed text file renders its diff and a binary one says so', () => {
  const diff = renderText(view('src/api.js').render())
  assert.match(diff, /class=diff-row del/u)
  assert.match(diff, /class=diff-row add/u)
  assert.match(diff, /class="add">\+1<\/span><span class="del">−1/u)
  const binary = renderText(view('assets/logo.png').render())
  assert.match(binary, /Binary file changed · 1 B → 1 B\. A text diff is not available\./u)
})

// An npm version's JavaScript that is no text, as the server reads it from its bytes (not UTF-8, or holding
// a NUL), is code node runs all the same: told as that, not as a binary file, though no diff of it is shown.
test('code read from bytes that are no text is told as code node runs, not as a binary file', () => {
  const side = (integrity, digest) => ({ ...version(integrity, { 'package.json': '{}' }), npmBinaries: new Map([['index.js', { size: 3, digest }], ['logo.png', { size: 1, digest }]]) })
  const { render } = compareOf(side('a', 'sha256-a'), side('b', 'sha256-b'))
  assert.match(render('index.js'), /Code that isn't text changed · 3 B → 3 B\. A text diff is not available\. It is not UTF-8, or holds a NUL, so it is shown as no text, yet node runs it all the same, decoded as UTF-8\./u)
  assert.match(render('logo.png'), /Binary file changed · 1 B → 1 B\. A text diff is not available\.<\/div>/u, 'what has no code extension a binary file still')
})

test('a symlink is told by where it points, never as a binary file', () => {
  const link = target => ({ size: target.length, digest: `sha256-${target}`, link: target })
  const side = (integrity, binaries, files = {}) => ({ ...version(integrity, { 'package.json': '{}', ...files }), npmBinaries: new Map(Object.entries(binaries)) })
  const { render } = compareOf(side('a', { 'index.js': link('real.js') }, { 'file.js': 'x\n' }), side('b', { 'index.js': link('../other/index.js'), 'file.js': link('real.js') }))
  assert.match(render('index.js'), /Was a symlink to <code>real\.js<\/code>; now a symlink to <code>\.\.\/other\/index\.js<\/code>, out of the package\./u)
  assert.match(render('file.js'), /Was a file; now a symlink to <code>real\.js<\/code>\./u)
  assert.doesNotMatch(render('index.js'), /Binary|isn't text/u)
})

// A minified line is past a word view's reach: as published, a token changed in it is marked where it is,
// between what its two sides share at either end, not left for a reader to find in the whole line.
test('a minified line changed, drawn as published, has what changed in it marked', () => {
  const line = token => `var a=1;${'f(a);'.repeat(500)}${token}${'g(a);'.repeat(500)}\n`
  const markup = renderText(view('dist/app.min.js', [{ 'dist/app.min.js': line('h(1);') }, { 'dist/app.min.js': line('h(2);x();') }]).render())
  assert.match(markup, /h\(<mark class="diff-word">1<\/mark>\);g\(a\)/u, 'the removed side')
  assert.match(markup, /h\(<mark class="diff-word">2\);x\(<\/mark>\);g\(a\)/u, 'the added side')
})

test('minified files diff pretty-printed, and names renamed alike throughout can be hidden', async t => {
  t.after(() => { state.bundleSourcePretty = false; element._setPref('ignoreRenames', false) })
  // A minifier's two builds of a CommonJS module: one function more, and every name after it moved.
  const element = view('dist/app.min.js', [{ 'dist/app.min.js': `var Y=1;function q(n){return Y+n}${'q(Y);'.repeat(250)}module.exports=q;\n` },
    { 'dist/app.min.js': `var X=1;function Z(n){return X+n}${'Z(X);'.repeat(250)}Z(1);module.exports=Z;\n` }])
  element.base.managedId = 'b1'
  element.other.managedId = 'b2'
  pretty.set('b1:dist/app.min.js', 'var Y = 1;\nfunction q(n) {\n  return Y + n;\n}\nq(Y);\nmodule.exports = q;\n')
  pretty.set('b2:dist/app.min.js', 'var X = 1;\nfunction Z(n) {\n  return X + n;\n}\nZ(X);\nZ(1);\nmodule.exports = Z;\n')
  const off = renderText(element.render())
  assert.match(off, /aria-pressed=false aria-busy= aria-label="Pretty-print"/u, 'a minified file offers pretty-printing')
  assert.doesNotMatch(off, /Hide renamed names/u, 'renamed names are hidden in the copies alone')
  state.bundleSourcePretty = 'indented'
  assert.match(renderText(element.render()), /is-loading/u, 'busy while both copies are asked for')
  // Until both copies came, each hashed first.
  for (let i = 0; i < 200 && /is-loading/u.test(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  const formatted = renderText(element.render())
  assert.match(formatted, /class="add">\+6<\/span><span class="del">−5/u, 'each copy line by line')
  element._setPref('ignoreRenames', true)
  // The server diffs the two copies, asked by the files' paths and hashes.
  assert.match(renderText(element.render()), /aria-busy="true">Hiding renamed names…/u)
  for (let i = 0; i < 200 && /Hiding renamed names…/u.test(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  const renames = renderText(element.render())
  assert.match(renames, /class="add">\+1<\/span><span class="del">−0/u, 'what is new alone')
  assert.match(renames, /var X = 1;/u, 'the old side read with the new names')
  assert.doesNotMatch(renames, /var Y = 1;/u)
  assert.match(renames, /\.checked=true accessible-label=Hide renamed names/u)
  const files = bundleFilesAsMap(element.base).get('dist/app.min.js'), others = bundleFilesAsMap(element.other).get('dist/app.min.js')
  assert.deepEqual(renameDiffs, [{ id: 'b1', other: 'b2', path: 'dist/app.min.js', hash: await computeFileHash(files), otherPath: 'dist/app.min.js',
    otherHash: await computeFileHash(others) }], 'the file shown asked for alone once, for the files as published')
  assert.deepEqual(renameStreams.filter(({ id }) => id === 'b1'), [{ id: 'b1', other: 'b2' }], 'and its comparison\'s, once')
  // Whitespace changes hidden, and shown again, from the same answer.
  for (const value of [true, false]) {
    element._setPref('ignoreWhitespace', value)
    assert.match(renderText(element.render()), /var X = 1;/u)
  }
  element._setPref('ignoreRenames', false)
  renderText(element.render())
  element._setPref('ignoreRenames', true)
  renderText(element.render())
  assert.equal(renameDiffs.length, 1, 'kept, for either setting')
  assert.equal(renameStreams.filter(({ id }) => id === 'b1').length, 1)
})

// Until a file's printed copies came (or failed), the view painted meanwhile.
async function untilPrinted(element, path) {
  const copies = () => element._fileState(path, element._entries.get(path)).printing?.copies.status
  for (let i = 0; i < 200 && copies() === 'loading'; i++) {
    renderText(element.render())
    await new Promise(resolve => { setTimeout(resolve, 5) })
  }
  return copies()
}

// Six lines, as written, and with a semicolon each, as the printer has them.
const statements = Array.from({ length: 6 }, (_, i) => `export const v${i} = ${i}`)
const ended = `${statements.join(';\n')};\n`, unended = `${statements.join('\n')}\n`

test('a file whose formatting alone changed is offered pretty-printed once its copies came, the toggle off, and printed says no code changed', async t => {
  t.after(() => { state.bundleSourcePretty = false })
  const element = view('src/ended.js', [{ 'src/ended.js': unended }, { 'src/ended.js': ended }])
  element.base.managedId = 'b41'
  element.other.managedId = 'b42'
  pretty.set('b41:src/ended.js', ended)
  pretty.set('b42:src/ended.js', ended)
  const asked = comparisons.length
  const first = renderText(element.render())
  assert.doesNotMatch(first, /aria-label="Pretty-print"/u, 'not offered while printing it isn\'t known to change its diff')
  assert.deepEqual(comparisons.slice(asked), [{ id: 'b41', other: 'b42' }], 'both bundles\' changed files asked for unasked, the toggle off')
  assert.equal(await untilPrinted(element, 'src/ended.js'), 'ready')
  const offered = renderText(element.render())
  assert.match(offered, /aria-pressed=false aria-busy= aria-label="Pretty-print"/u, 'offered: its copies diff in fewer lines than it')
  assert.match(offered, /class="add">\+6<\/span><span class="del">−6/u, 'drawn as published while off')
  state.bundleSourcePretty = 'indented'
  const on = renderText(element.render())
  assert.match(on, /No actual code changes in this file\./u, 'its copies the same')
  assert.match(on, /aria-pressed=true aria-busy= aria-label="Pretty-print"/u)
  assert.equal(comparisons.length, asked + 1, 'asked for once')
})

test('a file whose copies diff in as many lines as it is not offered pretty-printed, and is drawn as published with the toggle on', async t => {
  t.after(() => { state.bundleSourcePretty = false })
  const element = view('src/number.js', [{ 'src/number.js': 'export const n = 1\n' }, { 'src/number.js': 'export const n = 2\n' }])
  element.base.managedId = 'b43'
  element.other.managedId = 'b44'
  pretty.set('b43:src/number.js', 'export const n = 1;\n')
  pretty.set('b44:src/number.js', 'export const n = 2;\n')
  assert.equal(await untilPrinted(element, 'src/number.js'), 'ready')
  assert.doesNotMatch(renderText(element.render()), /aria-label="Pretty-print"/u, 'printing it would change nothing')
  state.bundleSourcePretty = 'indented'
  const on = renderText(element.render())
  assert.doesNotMatch(on, /aria-label="Pretty-print"/u)
  assert.doesNotMatch(on, /const n = (?:<mark[^>]*>)?2(?:<\/mark>)?;/u, 'not its printed copy')
  assert.match(on, /class="add">\+1<\/span><span class="del">−1/u)
})

test('a file given a semicolon on a line changed otherwise is offered pretty-printed: its copies diff in as many lines, but change less', async t => {
  t.after(() => { state.bundleSourcePretty = false })
  const element = view('src/semi.js', [{ 'src/semi.js': 'export const a = 1\nexport const n = 1\n' }, { 'src/semi.js': 'export const a = 1\nexport const n = 2;\n' }])
  element.base.managedId = 'b93'
  element.other.managedId = 'b94'
  pretty.set('b93:src/semi.js', 'export const a = 1;\nexport const n = 1;\n')
  pretty.set('b94:src/semi.js', 'export const a = 1;\nexport const n = 2;\n')
  assert.equal(await untilPrinted(element, 'src/semi.js'), 'ready')
  assert.match(renderText(element.render()), /aria-pressed=false aria-busy= aria-label="Pretty-print"/u, 'offered: printing takes the semicolon out of its diff')
  state.bundleSourcePretty = 'indented'
  const on = renderText(element.render())
  assert.match(on, /aria-pressed=true aria-busy= aria-label="Pretty-print"/u)
  assert.match(on, /const a = 1;/u, 'its printed copy')
  assert.match(on, /class="add">\+1<\/span><span class="del">−1/u)
})

test('minified JSON is offered pretty-printed at once in any comparison, printed by the viewer, indented then folded', t => {
  t.after(() => { state.bundleSourcePretty = false })
  const json = v => `${JSON.stringify({ items: Array.from({ length: 60 }, (_, id) => ({ id, name: `item ${id}` })), v })}\n`
  const element = view('data/items.json', [{ 'data/items.json': json(1) }, { 'data/items.json': json(2) }])
  const asked = comparisons.length
  assert.match(renderText(element.render()), /aria-pressed=false aria-busy= aria-label="Pretty-print"/u, 'offered in a local comparison, its sides minified')
  state.bundleSourcePretty = 'indented'
  const indented = renderText(element.render())
  assert.match(indented, /class=bundle-compare-code-toggle\s+aria-pressed=true aria-busy= aria-label="Pretty-print"/u)
  assert.match(indented, /<span class=diff-code> {6}"name": "item 59"<\/span>/u, 'each value on a line of its own')
  assert.match(indented, /<span class="diff-sign">−<\/span><span class=diff-code> {2}"v": <mark class="diff-word">1<\/mark><\/span>/u, 'the one line changed')
  state.bundleSourcePretty = 'folded'
  const folded = renderText(element.render())
  assert.match(folded, /class=bundle-compare-code-toggle is-folded\s+aria-pressed=true/u, 'its third state')
  assert.match(folded, /<span class=diff-code> {4}\{ "id": 59, "name": "item 59" \}<\/span>/u, 'each item on a line of its own')
  assert.equal(comparisons.length, asked, 'nothing asked of the server')
})

test('readable JSON, changed or added, is offered pretty-printed too, as the Code tab offers it, its copies made once the toggle is on', t => {
  t.after(() => { state.bundleSourcePretty = false })
  const json = v => `${JSON.stringify({ name: 'pkg', files: ['index.js', 'lib'], v }, null, 4)}\n`
  const element = view('package.json', [{ 'package.json': json(1) }, { 'package.json': json(2) }])
  const asked = comparisons.length
  assert.match(renderText(element.render()), /aria-pressed=false aria-busy= aria-label="Pretty-print"/u, 'offered though neither side is minified')
  state.bundleSourcePretty = 'indented'
  assert.match(renderText(element.render()), /<span class="diff-sign">−<\/span><span class=diff-code> {2}"v": <mark class="diff-word">1<\/mark><\/span>/u, 'its copies drawn, two spaces deep')
  state.bundleSourcePretty = 'folded'
  assert.match(renderText(element.render()), /<span class="diff-sign">−<\/span><span class=diff-code>\{ "name": "pkg", "files": \["index\.js", "lib"\], "v": <mark class="diff-word">1<\/mark> \}<\/span>/u, 'folded onto one line')
  state.bundleSourcePretty = false
  const added = view('data/new.json', [{}, { 'data/new.json': json(1) }])
  assert.match(renderText(added.render()), /aria-pressed=false aria-busy= aria-label="Pretty-print"/u, 'added, as Review shows a version against none')
  state.bundleSourcePretty = 'indented'
  assert.match(renderText(added.render()), /<span class="diff-sign">\+<\/span><span class=diff-code> {2}"files": \[<\/span>/u)
  assert.equal(comparisons.length, asked, 'nothing asked of the server')
})

// JSON of `count` items, each indented on four lines, folded on one: `name` and
// `from` changing two of the four.
const itemsJson = (name, from = 0, count = 20) => `${JSON.stringify({ items: Array.from({ length: count }, (_, id) => ({ id: id + from, name: `${name} ${id}` })) })}\n`

test('Compare offers JSON folded where that saves more than ten lines and a tenth of a side\'s and of its diff\'s, not for a package.json; the Diff view where any file it shows would, folding every JSON file then', async t => {
  t.after(() => { state.bundleSourcePretty = false })
  await import('../ui/view/bundle-compare-all.js')
  // 60 items folded, only `v` changing: as many lines changed either way.
  const valued = v => `${JSON.stringify({ items: Array.from({ length: 60 }, (_, id) => ({ id, name: `item ${id}` })), v })}\n`
  const files = [{ 'data/items.json': itemsJson('item'), 'data/valued.json': valued(1), 'package.json': itemsJson('item') },
    { 'data/items.json': itemsJson('thing', 100), 'data/valued.json': valued(2), 'package.json': itemsJson('thing', 100) }]
  const bar = markup => /<header class="bundle-code-main-bar bundle-compare-code-bar">([^]*?)<\/header>/u.exec(markup)[1]
  const told = markup => /data-tooltip=Pretty-printed, [^.]*\. Press to ([^.]*)\./u.exec(bar(markup))?.[1]
  const press = element => templates(element.render()).find(template => template.strings.join('').includes('aria-label="Pretty-print"')).values.find(value => typeof value === 'function')()
  const element = view('data/items.json', files)
  state.bundleSourcePretty = 'indented'
  assert.equal(told(renderText(element.render())), 'fold what fits on one', '80 lines changed folded to 40, each side 84 lines to 24')
  press(element)
  assert.equal(state.bundleSourcePretty, 'folded')
  assert.match(renderText(element.render()), /<span class=diff-code> {4}\{ "id": <mark class="diff-word">119<\/mark>, "name": "<mark class="diff-word">thing<\/mark> 19" \}<\/span>/u)
  assert.equal(told(renderText(element.render())), 'show as published')
  state.bundleSourcePretty = 'indented'
  element.path = 'data/valued.json'
  assert.equal(told(renderText(element.render())), 'show as published', 'its sides folding enough, but not its diff')
  press(element)
  assert.equal(state.bundleSourcePretty, false, 'off next')
  state.bundleSourcePretty = 'indented'
  element.path = 'package.json'
  assert.equal(told(renderText(element.render())), 'show as published', 'a package.json, as it would fold')
  state.bundleSourcePretty = 'folded'
  assert.match(renderText(element.render()), /<span class=diff-code> {4}\{ "id": <mark class="diff-word">119<\/mark>/u, 'folded once the toggle is')

  const all = new (customElements.get('bundle-compare-all'))()
  for (const name of ['base', 'other', 'files', 'baseName', 'otherName']) all[name] = element[name]
  all.willUpdate(new Map([['base'], ['other'], ['files']]))
  state.bundleSourcePretty = 'indented'
  all._query = 'a/v'
  assert.match(bar(renderText(all.render())), /Press to show as published\.\nAffects files:\ndata\/valued\.json/u, 'none it shows folding enough')
  all._query = 'json'
  assert.equal(told(renderText(all.render())), 'fold what fits on one', 'one it shows folding enough')
  all._query = 'ack'
  assert.equal(told(renderText(all.render())), 'show as published', 'a package.json alone, as it would fold')
  all._query = 'json'
  press(all)
  assert.equal(state.bundleSourcePretty, 'folded')
  const folded = renderText(all.render())
  assert.equal([...folded.matchAll(/<span class=diff-code> {4}\{ "id": <mark class="diff-word">119<\/mark>/gu)].length, 2, 'every JSON file folded, a package.json too')
  assert.match(folded, /<span class=diff-code> {4}\{ "id": 59, "name": "item 59" \}<\/span>/u)
})

// A source map of `ts` built into `js` a line for a line, each mapped from its own.
function builtMap(ts, js) {
  const lines = js.split('\n').map((_, i) => [[0, 0, i, 0]])
  return { 'lib/index.js.map': JSON.stringify({ version: 3, file: 'index.js', sources: ['../src/index.ts'], sourcesContent: [ts], names: [], mappings: encodeMappings(lines) }) }
}

test('a source map is offered pretty-printed at once in any comparison, and diffs as its listings', t => {
  t.after(() => { state.bundleSourcePretty = false })
  const element = view('lib/index.js.map', [builtMap('const a: number = 1\nconst b = 2', 'const a = 1\nconst b = 2'), builtMap('const a: number = 1\nconst b = 3', 'const a = 1\nconst b = 3')])
  const asked = comparisons.length, checked = listingCheck.asked
  assert.match(renderText(element.render()), /aria-pressed=false aria-busy= aria-label="Pretty-print"/u, 'offered in a local comparison, its sides one line each')
  state.bundleSourcePretty = 'indented'
  const drawn = renderText(element.render())
  assert.match(drawn, /class=bundle-compare-code-toggle\s+aria-pressed=true aria-busy= aria-label="Pretty-print"/u)
  assert.match(drawn, /<span class="diff-sign">−<\/span><span class=diff-code> {2}│ const b = <mark class="diff-word">2<\/mark><\/span>/u, 'its source\'s text, a line to a line')
  assert.match(drawn, /class="add">\+1<\/span><span class="del">−1/u, 'its one line changed, its mappings alike')
  assert.ok(listingCheck.asked > checked, 'the diff drawn held to reading back to the new map')
  assert.equal(comparisons.length, asked, 'nothing asked of the server')
})

test('a source map whose listings\' diff would not read back to the new map is drawn as published, its toggle saying why', t => {
  t.after(() => { state.bundleSourcePretty = false; listingCheck.refusal = null })
  const sides = [builtMap('let v = 1', 'let v = 1'), builtMap('let v = 2', 'let v = 2')]
  const element = view('lib/index.js.map', sides)
  state.bundleSourcePretty = 'indented'
  listingCheck.refusal = "the changes drawn don't fit the listings drawn."
  const drawn = renderText(element.render())
  assert.match(drawn, /class=bundle-compare-code-toggle is-error\s+aria-pressed=true/u)
  assert.match(drawn, /data-tooltip=Couldn't pretty-print: Its listings' diff wouldn't show every change: the changes drawn don't fit the listings drawn\./u)
  assert.match(drawn, /<span class=diff-code>\{"version":3,"file":"index\.js",.*"sourcesContent":\["let v = <mark class="diff-word">2<\/mark>"\]/u, 'the new map drawn as published')
  assert.doesNotMatch(drawn, /"mappings": \{/u)
  listingCheck.refusal = null
  assert.match(renderText(element.render()), /is-error/u, 'refused for as long as its sides are the same')
})

test('a readable file added is not offered pretty-printed though its copy is shorter: it has no other side to compare', async () => {
  const element = view('src/added.js', [{}, { 'src/added.js': 'a()\n\n\nb()\n' }])
  element.base.managedId = 'b51'
  element.other.managedId = 'b52'
  pretty.set('b52:src/added.js', 'a();\n\nb();\n')
  assert.equal(element._entries.get('src/added.js')?.kind, 'added')
  assert.equal(await untilPrinted(element, 'src/added.js'), 'ready')
  assert.doesNotMatch(renderText(element.render()), /aria-label="Pretty-print"/u)
})

test('a file minified on one side alone is offered pretty-printed at once, and drawn printed', async t => {
  t.after(() => { state.bundleSourcePretty = false })
  const element = view('dist/half.js', [{ 'dist/half.js': `var Y = 1\n${'q(Y)\n'.repeat(250)}` }, { 'dist/half.js': `var Y=1;${'q(Y);'.repeat(250)}q(2);\n` }])
  element.base.managedId = 'b45'
  element.other.managedId = 'b46'
  pretty.set('b45:dist/half.js', 'var Y = 1;\nq(Y);\n')
  pretty.set('b46:dist/half.js', 'var Y = 1;\nq(Y);\nq(2);\n')
  assert.match(renderText(element.render()), /aria-pressed=false aria-busy= aria-label="Pretty-print"/u, 'offered before its copies came: its new side is minified')
  state.bundleSourcePretty = 'indented'
  assert.equal(await untilPrinted(element, 'dist/half.js'), 'ready')
  assert.match(renderText(element.render()), /class="add">\+1<\/span><span class="del">−0/u, 'its copies diffed')
})

test('a file whose copy a comparison brought none of is asked for alone, and drawn printed', async t => {
  t.after(() => { state.bundleSourcePretty = false; unsent.clear() })
  const element = view('dist/apart.min.js', [{ 'dist/apart.min.js': `var Y=1;${'q(Y);'.repeat(250)}\n` }, { 'dist/apart.min.js': `var Y=1;${'q(Y);'.repeat(250)}q(2);\n` }])
  element.base.managedId = 'b53'
  element.other.managedId = 'b54'
  pretty.set('b53:dist/apart.min.js', 'var Y = 1;\nq(Y);\n')
  pretty.set('b54:dist/apart.min.js', 'var Y = 1;\nq(Y);\nq(2);\n')
  unsent.add('b53:dist/apart.min.js')
  state.bundleSourcePretty = 'indented'
  assert.equal(await untilPrinted(element, 'dist/apart.min.js'), 'ready')
  assert.match(renderText(element.render()), /class="add">\+1<\/span><span class="del">−0/u, 'its base\'s copy asked for alone, then diffed')
})

test('a minified file renamed without changes is not offered pretty-printed: there is no diff to print', () => {
  const moved = `var Y=1;${'q(Y);'.repeat(250)}\n`
  const element = view('dist/moved.min.js', [{ 'dist/kept.min.js': moved }, { 'dist/moved.min.js': moved }])
  element.base.managedId = 'b49'
  element.other.managedId = 'b50'
  assert.equal(element._entries.get('dist/moved.min.js')?.kind, 'renamed')
  const drawn = renderText(element.render())
  assert.match(drawn, /Renamed without changes\./u)
  assert.doesNotMatch(drawn, /aria-label="Pretty-print"/u)
})

test('a file a build rewrote is offered pretty-printed where its copies\' diff changes fewer lines, though it counts more marks: what moved counts nothing within one block', async t => {
  t.after(() => { state.bundleSourcePretty = false })
  // Every line rewritten, so its diff is one block, which counts the functions swapped as nothing.
  const element = view('src/swap.js', [{ 'src/swap.js': 'const a = () =>{\n    x()\n}\nconst b = () =>{\n    y()\n}\n' }, { 'src/swap.js': 'const b = () => {\n  y();\n};\nconst a = () => {\n  x();\n};\n' }])
  element.base.managedId = 'b99'
  element.other.managedId = 'b100'
  pretty.set('b99:src/swap.js', 'const a = () => {\n  x();\n};\nconst b = () => {\n  y();\n};\n')
  pretty.set('b100:src/swap.js', 'const b = () => {\n  y();\n};\nconst a = () => {\n  x();\n};\n')
  assert.equal(await untilPrinted(element, 'src/swap.js'), 'ready')
  assert.match(renderText(element.render()), /aria-pressed=false aria-busy= aria-label="Pretty-print"/u, 'offered: 6 lines changed for 12, if 28 marks for 4')
})

test('whether printing changes a file\'s diff is told as the diff is drawn: with whitespace hidden, a file reindented and changed on one line is drawn as published', async t => {
  t.after(() => { state.bundleSourcePretty = false; element._setPref('ignoreWhitespace', false) })
  const element = view('src/indent.js', [{ 'src/indent.js': '    a()\n    b(x)\n' }, { 'src/indent.js': '  a()\n  b(y)\n' }])
  element.base.managedId = 'b101'
  element.other.managedId = 'b102'
  pretty.set('b101:src/indent.js', 'a();\nb(x);\n')
  pretty.set('b102:src/indent.js', 'a();\nb(y);\n')
  assert.equal(await untilPrinted(element, 'src/indent.js'), 'ready')
  assert.match(renderText(element.render()), /aria-label="Pretty-print"/u, 'with whitespace counted, printing takes the reindented line out')
  element._setPref('ignoreWhitespace', true)
  assert.doesNotMatch(renderText(element.render()), /aria-label="Pretty-print"/u, 'hidden, the same one line changes either way')
})

test('with whitespace hidden, a file whose spaces turned to tabs is told as its diff is drawn, with them shown: offered pretty-printed', async t => {
  t.after(() => { state.bundleSourcePretty = false; element._setPref('ignoreWhitespace', false) })
  const element = view('src/tabs.js', [{ 'src/tabs.js': '  a();\n  b(x);\n' }, { 'src/tabs.js': '\ta();\n\tb(y);\n' }])
  element.base.managedId = 'b103'
  element.other.managedId = 'b104'
  pretty.set('b103:src/tabs.js', 'a();\nb(x);\n')
  pretty.set('b104:src/tabs.js', 'a();\nb(y);\n')
  element._setPref('ignoreWhitespace', true)
  assert.equal(await untilPrinted(element, 'src/tabs.js'), 'ready')
  const drawn = renderText(element.render())
  assert.match(drawn, /class="add">\+2<\/span><span class="del">−2/u, 'as published, every line, as spaces turned to tabs can\'t be hidden')
  assert.match(drawn, /aria-pressed=false aria-busy= aria-label="Pretty-print"/u, 'offered: printed, one line changes')
})

test('a printed diff draws no blank line one side alone has: a file alike but for them and an object\'s line breaks shows no code changes', async t => {
  t.after(() => { state.bundleSourcePretty = false })
  const element = view('src/h.js', [{ 'src/h.js': 'function h() {\n  f.y("/a/b", { a: true, b: g(parameters) })\n\n  return 1\n}\n' },
    { 'src/h.js': 'function h() {\n  f.y("/a/b", {\n    a: true,\n    b: g(parameters)\n  })\n  return 1\n}\n' }])
  element.base.managedId = 'b95'
  element.other.managedId = 'b96'
  pretty.set('b95:src/h.js', 'function h() {\n  f.y("/a/b", { a: true, b: g(parameters) });\n\n  return 1;\n}\n')
  blanks.set('b95:src/h.js', [2])
  pretty.set('b96:src/h.js', 'function h() {\n  f.y("/a/b", { a: true, b: g(parameters) });\n  return 1;\n}\n')
  blanks.set('b96:src/h.js', [])
  assert.equal(await untilPrinted(element, 'src/h.js'), 'ready')
  assert.match(renderText(element.render()), /aria-pressed=false aria-busy= aria-label="Pretty-print"/u, 'offered: printed, its diff changes nothing')
  state.bundleSourcePretty = 'indented'
  assert.match(renderText(element.render()), /No actual code changes in this file\./u)
})

test('a printed diff keeps the blank lines both sides share and those inside a change, and draws one side\'s alone nowhere', async t => {
  t.after(() => { state.bundleSourcePretty = false })
  // Printed as a semicolon added to a() alone is printed away.
  const element = view('src/k.js', [{ 'src/k.js': 'a()\n\nb();\nc();\n\nd();\n' }, { 'src/k.js': 'a();\n\nb();\n\nc();\ne();\n\nf();\n' }])
  element.base.managedId = 'b97'
  element.other.managedId = 'b98'
  pretty.set('b97:src/k.js', 'a();\n\nb();\nc();\n\nd();\n')
  blanks.set('b97:src/k.js', [1, 4])
  pretty.set('b98:src/k.js', 'a();\n\nb();\n\nc();\ne();\n\nf();\n')
  blanks.set('b98:src/k.js', [1, 3, 6])
  assert.equal(await untilPrinted(element, 'src/k.js'), 'ready')
  // As made, the copies' diff adds a blank line alone before c(): a block of its own.
  assert.deepEqual(changeBlocks(pretty.get('b97:src/k.js'), pretty.get('b98:src/k.js')).length, 3)
  state.bundleSourcePretty = 'indented'
  assert.match(renderText(element.render()), /aria-pressed=true aria-busy= aria-label="Pretty-print"/u)
  const file = element._fileState('src/k.js', element._entries.get('src/k.js'))
  assert.equal(file.before, 'a();\n\nb();\nc();\nd();\n', 'the blank line both share kept, the one beside the change gone')
  assert.equal(file.after, 'a();\n\nb();\nc();\ne();\n\nf();\n', 'its own between lines alike gone, the one inside the change kept')
  assert.deepEqual(file.model.blocks, [{ a0: 4, a1: 5, b0: 4, b1: 7 }], 'the change alone')
})

test('the Diff view offers pretty-printing where it changes any file\'s diff, and prints those files alone', async t => {
  t.after(() => { state.bundleSourcePretty = false })
  await import('../ui/view/bundle-compare-all.js')
  const code = view(null, [{ 'src/fa.js': unended, 'src/fb.js': 'export const b = 1\n' }, { 'src/fa.js': ended, 'src/fb.js': 'export const b = 2\n' }])
  code.base.managedId = 'b47'
  code.other.managedId = 'b48'
  pretty.set('b47:src/fa.js', ended)
  pretty.set('b48:src/fa.js', ended)
  pretty.set('b47:src/fb.js', 'export const b = 1;\n')
  pretty.set('b48:src/fb.js', 'export const b = 2;\n')
  const all = new (customElements.get('bundle-compare-all'))()
  for (const name of ['base', 'other', 'files', 'baseName', 'otherName']) all[name] = code[name]
  all.willUpdate(new Map([['base'], ['other'], ['files']]))
  all._query = 'src/f'
  const bar = () => /<header class="bundle-code-main-bar bundle-compare-code-bar">([^]*?)<\/header>/u.exec(renderText(all.render()))[1]
  assert.doesNotMatch(bar(), /aria-label="Pretty-print"/u)
  assert.equal(await untilPrinted(all, 'src/fa.js'), 'ready')
  assert.equal(await untilPrinted(all, 'src/fb.js'), 'ready')
  assert.match(bar(), /aria-pressed=false aria-busy= aria-label="Pretty-print"/u, 'offered: printing changes one file\'s diff')
  state.bundleSourcePretty = 'indented'
  const on = renderText(all.render())
  assert.match(on, /No actual code changes in this file\./u, 'the one it changes printed')
  assert.doesNotMatch(on, /const b = (?:<mark[^>]*>)?2(?:<\/mark>)?;/u, 'the other as published')
})

test('a diff the server could not hide renamed names in says why and shows them', async t => {
  t.after(() => { state.bundleSourcePretty = false; element._setPref('ignoreRenames', false) })
  const element = view('dist/lib.min.js', [{ 'dist/lib.min.js': `var Y=1;${'q(Y);'.repeat(250)}\n` }, { 'dist/lib.min.js': `var X=1;${'q(X);'.repeat(250)}\n` }])
  element.base.managedId = 'b5'
  element.other.managedId = 'b6'
  pretty.set('b5:dist/lib.min.js', 'var Y = 1;\nq(Y);\n')
  pretty.set('b6:dist/lib.min.js', 'var X = 1;\nq(X);\n')
  state.bundleSourcePretty = 'indented'
  for (let i = 0; i < 200 && /is-loading/u.test(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  pretty.set('b5:dist/lib.min.js', Object.assign(new Error('Comparing this file took too long.'), { status: 504 }))
  element._setPref('ignoreRenames', true)
  for (let i = 0; i < 200 && /Hiding renamed names…/u.test(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  const failed = renderText(element.render())
  assert.match(failed, /Couldn't hide renamed names: Comparing this file took too long\./u)
  assert.match(failed, /Show renamed names<\/button>/u)
  element._setPref('ignoreRenames', false)
  assert.match(renderText(element.render()), /class="add">\+2<\/span><span class="del">−2/u, 'shown, as the copies differ')
})

test('names are hidden renamed only as a minifier gave them, each side minified: an author\'s renamed shows', t => {
  t.after(() => { element._setPref('ignoreRenames', false) })
  const element = view('dist/app.js', [{ 'dist/app.js': 'const fn = require("m");\nfn(1);\n' }, { 'dist/app.js': 'const cb = require("m");\ncb(1);\n' }])
  element._setPref('ignoreRenames', true)
  const diff = renderText(element.render())
  assert.match(diff, /class="add">\+2<\/span><span class="del">−2/u)
  assert.doesNotMatch(diff, /Hide renamed names/u, 'nor is it offered')
})

test('names are hidden renamed in JavaScript alone: in CSS a short selector changed shows', t => {
  t.after(() => { element._setPref('ignoreRenames', false) })
  const element = view('dist/app.css', [{ 'dist/app.css': '#foo{color:red}\n' }, { 'dist/app.css': '#bar{color:red}\n' }])
  element._setPref('ignoreRenames', true)
  const diff = renderText(element.render())
  assert.match(diff, /class="add">\+1<\/span><span class="del">−1/u)
  assert.doesNotMatch(diff, /Hide renamed names/u, 'nor is it offered')
})

test('a diff drawn again marks none of its lines again, as a long one takes a while to', t => {
  // The clock stopped: the first render counts the whole tree, however busy
  // the machine, so the next draws nothing new.
  t.mock.method(performance, 'now', () => 0)
  const element = view('dist/app.css', [{ 'dist/app.css': '#foo{color:red}\n' }, { 'dist/app.css': '#bar{color:red}\n' }])
  const code = t.mock.method(element, '_code')
  const first = renderText(element.render())
  const marked = code.mock.callCount()
  assert.ok(marked > 0)
  assert.equal(renderText(element.render()), first)
  assert.equal(code.mock.callCount(), marked, 'each line kept as it was drawn')
})

test('the Diff view pretty-prints every minified file it shows, however many', async t => {
  const files = Array.from({ length: 5 }, (_, i) => `dist/f${i}.min.js`)
  t.after(() => {
    state.bundleSourcePretty = false
    for (const path of files) for (const id of ['b1', 'b2']) pretty.delete(`${id}:${path}`)
  })
  await import('../ui/view/bundle-compare-all.js')
  const code = view(files[0], [Object.fromEntries(files.map(path => [path, `var Y=1;${'q(Y);'.repeat(250)}\n`])),
    Object.fromEntries(files.map(path => [path, `var X=1;${'q(X);'.repeat(250)}\n`]))])
  code.base.managedId = 'b1'
  code.other.managedId = 'b2'
  for (const path of files) {
    pretty.set(`b1:${path}`, 'var Y = 1;\nq(Y);\n')
    pretty.set(`b2:${path}`, 'var X = 1;\nq(X);\n')
  }
  const all = new (customElements.get('bundle-compare-all'))()
  for (const name of ['base', 'other', 'files', 'baseName', 'otherName']) all[name] = code[name]
  all.willUpdate(new Map([['base'], ['other'], ['files']]))
  state.bundleSourcePretty = 'indented'
  assert.match(renderText(all.render()), /is-loading/u, 'each asked for')
  // Two at a time, each hashed as it comes, which can take any number of turns.
  const deadline = Date.now() + 10_000
  const coming = () => files.some(path => all._fileState(path, all._entries.get(path)).pretty.status === 'loading')
  while (coming() && Date.now() < deadline) await new Promise(resolve => { setImmediate(resolve) })
  const markup = renderText(all.render())
  assert.doesNotMatch(markup, /is-loading|is-error|\?disabled=true/u)
  for (const path of files) assert.equal(all._fileState(path, all._entries.get(path)).pretty.status, 'ready', `${path} diffed as its copies have it`)
  assert.match(markup, /aria-label="Pretty-print"[^]*?<\/button>\s*<span class="bundles-overview-sort bundle-compare-code-layout" role="group" aria-label="Diff layout">[^]*?<\/span>\s*<\/header>/u,
    'pretty-print after the toggles pressing it can show or hide, and the layout last in the bar')
  assert.doesNotMatch(markup, /accessible-label=Hide renamed names/u, 'a script\'s top level renamed, no name to hide')
})

test('the Diff view draws its files 40 at a time, more on asking or as one past them opens, counting them all', async () => {
  await import('../ui/view/bundle-compare-all.js')
  const source = (integrity, files) => ({ integrity, kind: 'sourcemap', json: { version: 3, sources: Object.keys(files), sourcesContent: Object.values(files) } })
  const names = Array.from({ length: 95 }, (_, i) => `lib/f${String(i).padStart(2, '0')}.js`)
  const base = source('a', Object.fromEntries(names.map(path => [path, 'a\n']))), other = source('b', Object.fromEntries(names.map(path => [path, 'b\n'])))
  const all = Object.assign(new (customElements.get('bundle-compare-all'))(), { base, other, baseName: 'a', otherName: 'b', resolutions: [],
    files: computeBundleDiff(bundleFilesAsMap(base), bundleFilesAsMap(other), () => '__own__').files })
  all.willUpdate(new Map([['base'], ['other'], ['files'], ['resolutions']]))
  const drawn = () => {
    const markup = renderText(all.render())
    return { files: [...markup.matchAll(/<section class="bundle-compare-all-file" aria-label=([^\s>]+)/gu)].map(match => match[1]),
      more: /Show more files \(([\d,]+) remaining\)/u.exec(markup)?.[1] ?? null, title: /bundle-compare-all-title">([^<]+)</u.exec(markup)?.[1] }
  }
  assert.deepEqual(drawn(), { files: names.slice(0, 40), more: '55', title: '95 files changed' }, 'the first 40, in the tree\'s order, the head counting all')
  all._more()
  assert.deepEqual(drawn().files.length, 80)
  assert.equal(drawn().more, '15')
  // What updated() does once it's drawn, its pane and the sections drawn stood in for.
  const pane = { scrollTop: 0 }, scrolled = []
  all.querySelector = selector => selector === '.bundle-compare-diff' ? pane : null
  all.querySelectorAll = () => drawn().files.map(path => ({ dataset: { path }, scrollIntoView: () => scrolled.push(path) }))
  const afterDraw = () => { pane.scrollTop = 900; all.updated() }
  all._current = 'lib/f75.js'
  all.willUpdate(new Map([['files']]))
  assert.equal(drawn().files.length, 40, 'a comparison anew from 40, not from the file the last one was at')
  assert.equal(all._current, 'lib/f00.js', 'its first file the rail\'s')
  afterDraw()
  assert.equal(pane.scrollTop, 0, 'and the list from its top, however far it was scrolled')
  all.path = 'lib/f85.js'
  all.willUpdate(new Map([['path']]))
  assert.deepEqual(drawn(), { files: names, more: null, title: '95 files changed' }, 'the batches up to a file opened past them')
  afterDraw()
  assert.deepEqual([scrolled.at(-1), pane.scrollTop], ['lib/f85.js', 900], 'scrolled to')
  all.willUpdate(new Map([['files']]))
  assert.deepEqual([drawn().files.length, all._current], [95, 'lib/f85.js'], 'the file last picked reopened in a new comparison, as Code reopens it')
  afterDraw()
  assert.deepEqual([scrolled.length, pane.scrollTop], [2, 900], 'scrolled to it, not to the top')
  all.path = 'lib/gone.js'
  all.willUpdate(new Map([['files']]))
  assert.deepEqual([drawn().files.length, all._current], [40, 'lib/f00.js'], 'one the new comparison lacks not')
  afterDraw()
  assert.deepEqual([scrolled.length, pane.scrollTop], [2, 0], 'its list from its top')
})

test('the Diff view\'s pretty-print toggle shows any file\'s failure, not only the first file\'s state, and how many failed', async t => {
  t.after(() => { state.bundleSourcePretty = false })
  await import('../ui/view/bundle-compare-all.js')
  const files = ['dist/g0.min.js', 'dist/g1.min.js']
  const code = view(files[0], [Object.fromEntries(files.map(path => [path, `var Y=1;${'q(Y);'.repeat(250)}\n`])),
    Object.fromEntries(files.map(path => [path, `var X=1;${'q(X);'.repeat(250)}\n`]))])
  code.base.managedId = 'b3'
  code.other.managedId = 'b4'
  for (const id of ['b3', 'b4']) {
    pretty.set(`${id}:${files[0]}`, 'var Y = 1;\n')
    pretty.set(`${id}:${files[1]}`, Object.assign(new Error("This file couldn't be read as code."), { status: 422 }))
  }
  const all = new (customElements.get('bundle-compare-all'))()
  for (const name of ['base', 'other', 'files', 'baseName', 'otherName']) all[name] = code[name]
  all.willUpdate(new Map([['base'], ['other'], ['files']]))
  state.bundleSourcePretty = 'indented'
  for (let i = 0; i < 200 && /is-loading/u.test(renderText(all.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  assert.match(renderText(all.render()), /is-error[\s\S]*data-tooltip=Couldn't pretty-print 1 of 2 files: This file couldn't be read as code\./u)
})

test('the Diff view marks the renamed lines of every minified file it shows, however many, asking for them all in one request', async t => {
  const files = Array.from({ length: 20 }, (_, i) => `dist/m${i}.min.js`)
  t.after(() => {
    state.bundleSourcePretty = false
    for (const path of files) for (const id of ['b21', 'b22']) pretty.delete(`${id}:${path}`)
  })
  await import('../ui/view/bundle-compare-all.js')
  const code = view(null, [Object.fromEntries(files.map(path => [path, `var Y=1;${'q(Y);'.repeat(250)}module.exports=1;\n`])),
    Object.fromEntries(files.map(path => [path, `var X=1;${'q(X);'.repeat(250)}module.exports=2;\n`]))])
  code.base.managedId = 'b21'
  code.other.managedId = 'b22'
  for (const path of files) {
    pretty.set(`b21:${path}`, 'var Y = 1;\nq(Y);\nh();\nmodule.exports = 1;\n')
    pretty.set(`b22:${path}`, 'var X = 1;\nq(X);\nh();\nmodule.exports = 2;\n')
  }
  const all = new (customElements.get('bundle-compare-all'))()
  for (const name of ['base', 'other', 'files', 'baseName', 'otherName']) all[name] = code[name]
  all.willUpdate(new Map([['base'], ['other'], ['files']]))
  all._query = 'dist/m'
  const asked = renameDiffs.length
  flying.most = 0
  state.bundleSourcePretty = 'indented'
  const states = () => files.map(path => all._fileState(path, all._entries.get(path)))
  const deadline = Date.now() + 20_000
  while (states().some(file => file.changes?.status !== 'ready') && Date.now() < deadline) {
    renderText(all.render())
    await new Promise(resolve => { setTimeout(resolve, 5) })
  }
  assert.ok(states().every(file => file.changes?.status === 'ready' && file.model.marked.size === 1), 'each file\'s renamed lines marked')
  for (let i = 0; i < 5; i++) renderText(all.render())
  await new Promise(resolve => { setTimeout(resolve, 20) })
  renderText(all.render())
  assert.deepEqual(renameDiffs.slice(asked).filter(({ id }) => id === 'b21'), [], 'none asked for alone')
  assert.deepEqual(renameStreams.filter(({ id }) => id === 'b21'), [{ id: 'b21', other: 'b22' }], 'their comparison\'s asked for once, painted again as it may be')
  assert.match(renderText(all.render()), /\.checked=false accessible-label=Hide renamed names/u)
})

// A Diff view of `count` minified files under `dir`, renamed alike, between
// bundles `ids`, opened anew by `opened()`, each file's copies held by the
// mock server; and the comparison's rename diffs asked for since `asked`
// streams and alone requests were, for its base.
function diffViewOf(t, dir, count, ids) {
  const files = Array.from({ length: count }, (_, i) => `${dir}${i}.min.js`)
  t.after(() => {
    state.bundleSourcePretty = false
    for (const path of files) for (const id of ids) pretty.delete(`${id}:${path}`)
  })
  const code = view(null, [Object.fromEntries(files.map(path => [path, `var Y=1;${'q(Y);'.repeat(250)}module.exports=1;\n`])),
    Object.fromEntries(files.map(path => [path, `var X=1;${'q(X);'.repeat(250)}module.exports=2;\n`]))])
  ;[code.base.managedId, code.other.managedId] = ids
  for (const path of files) {
    pretty.set(`${ids[0]}:${path}`, `var Y = 1;\nq(Y);\nh(${JSON.stringify(path)});\nmodule.exports = 1;\n`)
    pretty.set(`${ids[1]}:${path}`, `var X = 1;\nq(X);\nh(${JSON.stringify(path)});\nmodule.exports = 2;\n`)
  }
  const opened = () => {
    const all = new (customElements.get('bundle-compare-all'))()
    for (const name of ['base', 'other', 'files', 'baseName', 'otherName']) all[name] = code[name]
    all.willUpdate(new Map([['base'], ['other'], ['files']]))
    all._query = dir
    return all
  }
  const since = (streams, alone) => ({ streams: renameStreams.slice(streams).filter(({ id }) => id === ids[0]).length, alone: renameDiffs.slice(alone).filter(({ id }) => id === ids[0]).length })
  return { files, opened, since }
}

// Painted until every one of `files` has its rename diff.
async function settledRenames(all, files) {
  const deadline = Date.now() + 20_000
  while (files.some(path => all._fileState(path, all._entries.get(path)).changes?.status !== 'ready') && Date.now() < deadline) {
    renderText(all.render())
    await new Promise(resolve => { setTimeout(resolve, 5) })
  }
  return files.every(path => all._fileState(path, all._entries.get(path)).changes?.status === 'ready')
}

test('the Diff view\'s rename diffs are kept for its comparison: opened again, whitespace hidden, or pretty-print turned off and on, it asks for none again', async t => {
  await import('../ui/view/bundle-compare-all.js')
  const { files, opened, since } = diffViewOf(t, 'dist/k', 20, ['b37', 'b38'])
  const [streams, alone] = [renameStreams.length, renameDiffs.length]
  state.bundleSourcePretty = 'indented'
  const first = opened()
  assert.ok(await settledRenames(first, files), 'each file\'s diff came')
  first.disconnectedCallback()
  const again = opened()
  assert.ok(await settledRenames(again, files), 'opened again, at once')
  again._setPref('ignoreWhitespace', true)
  assert.ok(await settledRenames(again, files), 'with whitespace changes hidden')
  again._setPref('ignoreWhitespace', false)
  state.bundleSourcePretty = false
  renderText(again.render())
  state.bundleSourcePretty = 'indented'
  assert.ok(await settledRenames(again, files), 'pretty-print turned off and on')
  assert.deepEqual(since(streams, alone), { streams: 1, alone: 0 }, 'one request for them all, none alone')
})

test('the Diff view asks alone for a rename diff its comparison\'s came without, or couldn\'t work out then, once they came; one refused is told', async t => {
  await import('../ui/view/bundle-compare-all.js')
  const { files, opened, since } = diffViewOf(t, 'dist/f', 4, ['b39', 'b40'])
  // Left out of the comparison's, as the server pairs it otherwise; given up on there, as the server was busy; refused.
  unsent.add(`b39:${files[1]}`)
  tooLong.add(`b39:${files[2]}`)
  undiffable.add(`b39:${files[3]}`)
  t.after(() => { unsent.delete(`b39:${files[1]}`); tooLong.delete(`b39:${files[2]}`); undiffable.delete(`b39:${files[3]}`) })
  const [streams, alone] = [renameStreams.length, renameDiffs.length]
  state.bundleSourcePretty = 'indented'
  const all = opened()
  const asked = () => renameDiffs.slice(alone).filter(({ id }) => id === 'b39').map(({ path }) => path).toSorted()
  const changes = path => all._fileState(path, all._entries.get(path)).changes
  for (let i = 0; i < 400 && (asked().length < 2 || files.slice(0, 2).some(path => changes(path)?.status !== 'ready')); i++) {
    renderText(all.render())
    await new Promise(resolve => { setTimeout(resolve, 5) })
  }
  assert.deepEqual(files.slice(0, 2).map(path => changes(path)?.status), ['ready', 'ready'], 'the comparison\'s, and the one it came without')
  assert.deepEqual(asked(), files.slice(1, 3), 'those two asked for alone, once the comparison\'s came')
  assert.deepEqual([changes(files[3]).status, changes(files[3]).message], ['error', "This file couldn't be compared as code."], 'the refused one told, not asked again')
  assert.equal(since(streams, alone).streams, 1)
})

test('the Diff view filtered, or with pretty-print turned off, while its rename diffs come asks for none again, and none alone', async t => {
  await import('../ui/view/bundle-compare-all.js')
  const { files, opened, since } = diffViewOf(t, 'dist/s', 10, ['b27', 'b28'])
  // The server's answers held: the first on its way, the rest waiting behind it.
  let release
  flying.held = new Promise(resolve => { release = resolve })
  t.after(() => { release(); flying.held = null })
  const [streams, alone] = [renameStreams.length, renameDiffs.length]
  state.bundleSourcePretty = 'indented'
  const all = opened()
  for (let i = 0; i < 400 && flying.now < 1; i++) {
    renderText(all.render())
    await new Promise(resolve => { setTimeout(resolve, 5) })
  }
  assert.equal(flying.now, 1, 'one on its way')
  // Filtered to one file, and pretty-print turned off and on, painted each time.
  all._query = 'dist/s9.'
  renderText(all.render())
  state.bundleSourcePretty = false
  renderText(all.render())
  state.bundleSourcePretty = 'indented'
  renderText(all.render())
  release()
  flying.held = null
  assert.ok(await settledRenames(all, [files[9]]), 'the file shown marked once its diff came')
  assert.deepEqual(since(streams, alone), { streams: 1, alone: 0 }, 'its comparison\'s asked for once, none alone')
})

test('the Diff view keeps its renamed names toggles where hiding them hides every change listed', async t => {
  t.after(() => { state.bundleSourcePretty = false; all._setPref('ignoreRenames', false) })
  await import('../ui/view/bundle-compare-all.js')
  const code = view(null, [{ 'dist/rn.min.js': `(function(){var Y=1;${'q(Y);'.repeat(250)}})();\n` },
    { 'dist/rn.min.js': `(function(){var X=1;${'q(X);'.repeat(250)}})();\n` }])
  code.base.managedId = 'b13'
  code.other.managedId = 'b14'
  pretty.set('b13:dist/rn.min.js', '(function () {\n  var Y = 1;\n  q(Y);\n})();\n')
  pretty.set('b14:dist/rn.min.js', '(function () {\n  var X = 1;\n  q(X);\n})();\n')
  const all = new (customElements.get('bundle-compare-all'))()
  for (const name of ['base', 'other', 'files', 'baseName', 'otherName']) all[name] = code[name]
  all.willUpdate(new Map([['base'], ['other'], ['files']]))
  all._query = 'rn.min'
  state.bundleSourcePretty = 'indented'
  for (let i = 0; i < 200 && /is-loading/u.test(renderText(all.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  all._setPref('ignoreRenames', true)
  for (let i = 0; i < 200 && /Hiding renamed names…/u.test(renderText(all.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  const markup = renderText(all.render())
  assert.match(markup, /Only renamed names changed in this file\./u, 'its one change hidden')
  const bar = markup.slice(markup.indexOf('bundle-compare-code-bar'), markup.indexOf('bundle-compare-diff"'))
  assert.match(bar, /\.checked=true accessible-label=Hide renamed names/u, 'there to turn off')
  assert.doesNotMatch(bar, /aria-label="Mark renamed lines"/u, 'shown, renamed names are marked')
  assert.match(bar, /<span class="bundle-compare-code-hide" role="group" aria-label="Hide"><span class="bundle-compare-code-hide-label" aria-hidden="true">Hide:<\/span><mode-switch compact borderless \.checked=true accessible-label=Hide renamed names label=Renames @click=><\/mode-switch>/u,
    'one frame, Hide:, its switch named, with no icon and no tooltip')
  all._mode = 'code'
  all._query = 'q(X)'
  assert.match(renderText(all.render()), /bundle-code-search-empty">No matches\./u, 'its lines aren\'t listed: its diff draws no row to open')
})

test('the kind filters hide files, keeping a modified file under Repointed when its imports moved', () => {
  const element = view()
  element._toggleKind('changed')
  element._toggleKind('added')
  element._toggleKind('removed')
  assert.deepEqual(Object.keys(fileMarks(renderText(element.render()))), ['src/server.js'])
})

test('the rail\'s Code mode searches the code the diffs show, each hit signed and numbered as its diff has it, the tree no longer filtered by path', () => {
  const element = view()
  element._query = 'export'
  assert.deepEqual(element._railState().order, [], 'Files mode filters paths, and none holds the query')
  element._mode = 'code'
  assert.equal(element._railState().order.length, 7, 'Code mode filters none')
  const markup = renderText(element.render())
  assert.doesNotMatch(markup, /class=bundle-code-tree-link/u, 'results in place of the tree')
  // Each file's hits as `sign line`, in the order its diff shows them.
  const found = Object.fromEntries([...markup.matchAll(/data-tooltip=([^\s>]+) @click=>[^<]*<\/button>\s*<ul class="bundle-code-search-hits">([^]*?)<\/ul>/gu)].map(([, path, hits]) =>
    [path, [...hits.matchAll(/bundle-code-search-hit-ln">(\d+)<\/span>\s*<span class=bundle-compare-search-sign (\w*) aria-hidden="true">/gu)].map(([, line, sign]) => `${sign} ${line}`)]))
  assert.deepEqual(found, {
    'src/api.js': ['del 1', 'add 1', 'ctx 2'],
    'src/features/search.js': ['add 1'],
    'src/legacy.js': ['del 1'],
    'src/server.js': ['ctx 2'],
    'node_modules/left-pad/index.js': ['del 1'],
    'node_modules/zod/index.js': ['add 1'],
  })
  assert.match(markup, /8 hits in 6 files/u)
  assert.match(markup, /<mark class="bundle-search-mark">export<\/mark>/u)
  element._query = 'nothing like it'
  assert.match(renderText(element.render()), /No matches\./u)
})

test('the rail\'s Files mode finds a file by a path pasted with spaces at either end, and blanks alone filter none', () => {
  const element = view()
  element._query = ' \tsrc/api.js\n'
  assert.deepEqual(element._railState().order, ['src/api.js'])
  assert.deepEqual(Object.keys(fileMarks(renderText(element.render()))), ['src/api.js'])
  element._query = '   '
  assert.equal(element._railState().order.length, 7)
  assert.doesNotMatch(renderText(element.render()), /No changed files match\./u)
})

test('the search diffs a changed file as the view does: a long one\'s removed lines found, a large one\'s once its diff is asked for', () => {
  const text = (lines, line) => Array.from({ length: lines }, (_, i) => i === 7 ? line : `line ${i}`).join('\n') + '\n'
  const hits = (element, path) => element._searchResults(element._railState().order).files.find(file => file.path === path)?.hits.map(hit => `${hit.sign ?? '?'}${hit.side}${hit.line}`)
  // Past the tree's line counts (20,000 lines), short of a diff too large to show unasked.
  const long = view(null, [{ 'src/long.js': text(25_000, 'fetch(old)') }, { 'src/long.js': text(25_000, 'fetch(new)') }])
  long._mode = 'code'
  long._query = 'fetch('
  assert.deepEqual(hits(long, 'src/long.js'), ['−a7', '+b7'])
  // Too large to diff unasked (isLargeDiff): its new text alone, said so, until asked for.
  const large = view(null, [{ 'src/large.js': text(60_000, 'fetch(old)') }, { 'src/large.js': text(60_000, 'fetch(new)') }])
  large._mode = 'code'
  large._query = 'fetch('
  assert.deepEqual(hits(large, 'src/large.js'), ['?b7'])
  assert.match(renderText(large.render()), /A large diff, not shown yet: the lines it removed aren't searched\./u)
  large._forced.add('src/large.js')
  assert.deepEqual(hits(large, 'src/large.js'), ['−a7', '+b7'], 'asked for, it is diffed, and the results with it')
  assert.doesNotMatch(renderText(large.render()), /A large diff, not shown yet/u)
})

test('the search signs a line as the diff shows it with whitespace changes hidden: re-indented, it is unchanged', t => {
  t.after(() => view()._setPref('ignoreWhitespace', false))
  const element = view(null, [{ 'src/indent.js': 'if (a) {\n  fetch(x)\n}\nfetch(old)\n' }, { 'src/indent.js': 'if (a) {\n    fetch(x)\n}\nfetch(new)\n' }])
  element._mode = 'code'
  element._query = 'fetch('
  const signs = () => element._searchResults(element._railState().order).files.find(file => file.path === 'src/indent.js').hits.map(hit => `${hit.sign}${hit.side}${hit.line}`)
  assert.deepEqual(signs(), ['−a1', '+b1', '−a3', '+b3'])
  element._setPref('ignoreWhitespace', true)
  assert.deepEqual(signs(), [' b1', '−a3', '+b3'], 'as its diff has it, the re-indented line unchanged')
  // A file only re-indented shows no rows with them hidden, so isn't listed.
  const only = view(null, [{ 'src/only.js': 'if (a) {\n  fetch(x)\n}\n' }, { 'src/only.js': 'if (a) {\n    fetch(x)\n}\n' }])
  only._mode = 'code'
  only._query = 'fetch('
  only._setPref('ignoreWhitespace', false)
  assert.ok(only._searchResults(only._railState().order).files.some(file => file.path === 'src/only.js'))
  only._setPref('ignoreWhitespace', true)
  assert.ok(!only._searchResults(only._railState().order).files.some(file => file.path === 'src/only.js'))
})

test('a view setting changed in the diff, by its switch, its pretty-print toggle or a file\'s own action, is told with `compare-view-change`, for a page whose URL names it', t => {
  t.after(() => { view()._setPref('ignoreWhitespace', false); state.bundleSourcePretty = false })
  const element = view('src/indent.js', [{ 'src/indent.js': 'if (a) {\n  fetch(x)\n}\n', 'data.json': '{"a":1}\n' }, { 'src/indent.js': 'if (a) {\n    fetch(x)\n}\n', 'data.json': itemsJson('item', 0, 5) }])
  element._mode = 'code'
  const told = []
  element.dispatchEvent = event => { told.push([event.type, event.bubbles, event.composed]) }
  // The function a template drawn calls, the one whose values hold `value`, or whose text `markup`.
  const handler = (find, at = template => template.values.includes(find) || template.strings.join('').includes(find)) => templates(element.render()).find(at)
    ?.values.find(value => typeof value === 'function')
  handler('Hide whitespace changes')()
  assert.equal(prefs.ignoreWhitespace, true, 'its switch pressed')
  assert.match(renderText(element.render()), /Only whitespace changed in this file\./u)
  handler('Show whitespace changes')()
  assert.equal(prefs.ignoreWhitespace, false, 'its file\'s own action')
  assert.deepEqual(told, [['compare-view-change', true, true], ['compare-view-change', true, true]], 'each change told, out of the viewer')
  element.path = 'data.json'
  handler('aria-label="Pretty-print"')()
  assert.equal(state.bundleSourcePretty, 'indented', 'its pretty-print toggle')
  handler('aria-label="Pretty-print"')()
  assert.equal(state.bundleSourcePretty, 'folded', 'on JSON folding enough, folded')
  assert.equal(told.length, 4)
  element.path = 'src/indent.js'
  element._setPref('ignoreTypes', true); element._setPref('ignoreTypes', false)
  assert.equal(told.length, 6, 'type-only changes hidden and shown')
})

test('a hit in a diff too large to show unasked asks for it, and opens at its line', () => {
  const text = line => Array.from({ length: 60_000 }, (_, i) => i === 7 ? line : `line ${i}`).join('\n') + '\n'
  const element = view('src/large.js', [{ 'src/large.js': text('fetch(old)') }, { 'src/large.js': text('fetch(new)') }])
  element._mode = 'code'
  element._query = 'fetch('
  const markup = renderText(element.render())
  assert.match(markup, /This diff is large/u)
  const { hits: [hit] } = element._searchResults(element._railState().order).files.find(file => file.path === 'src/large.js')
  element._seek('src/large.js', hit)
  const shown = renderText(element.render())
  assert.ok(element._forced.has('src/large.js'), 'its diff asked for')
  assert.doesNotMatch(shown, /This diff is large/u)
  const rows = shown.slice(shown.indexOf('aria-label="Diff"')).split('role="row"').slice(1)
  assert.match(rows[element._soughtRow.index], /<span class="diff-num">8<\/span><span class="diff-sign">\+<\/span>[^]*fetch\(<mark class="diff-word">new/u)
})

test('a hit in a file added too large to show unasked asks for its diff too, and opens at its line', () => {
  const text = Array.from({ length: 120_000 }, (_, i) => i === 7 ? 'fetch(new)' : `line ${i}`).join('\n') + '\n'
  const element = view('src/added-large.js', [{}, { 'src/added-large.js': text }])
  element._mode = 'code'
  element._query = 'fetch('
  assert.match(renderText(element.render()), /This diff is large/u)
  const { hits: [hit] } = element._searchResults(element._railState().order).files.find(file => file.path === 'src/added-large.js')
  assert.deepEqual([hit.sign, hit.line], ['+', 7])
  element._seek('src/added-large.js', hit)
  const shown = renderText(element.render())
  assert.ok(element._forced.has('src/added-large.js'))
  assert.doesNotMatch(shown, /This diff is large/u)
  const rows = shown.slice(shown.indexOf('aria-label="Diff"')).split('role="row"').slice(1)
  assert.match(rows[element._soughtRow.index], /<span class="diff-num">8<\/span><span class="diff-sign">\+<\/span>[^]*fetch\(new\)/u)
})

test('a hit in a file whose printed copies make a diff too large to show unasked asks for it, and opens at its line', async t => {
  t.after(() => { state.bundleSourcePretty = false })
  tooLong.add('b21:dist/grown.min.js')
  const element = view('dist/grown.min.js', [{ 'dist/grown.min.js': `var Y=1;${'q(Y);'.repeat(250)}\n` }, { 'dist/grown.min.js': `var X=1;${'q(X);'.repeat(250)}fetch(1);\n` }])
  element.base.managedId = 'b21'
  element.other.managedId = 'b22'
  const printed = last => `${Array.from({ length: 60_000 }, (_, i) => `q(${i});`).join('\n')}\n${last}`
  pretty.set('b21:dist/grown.min.js', printed(''))
  pretty.set('b22:dist/grown.min.js', printed('fetch(1);\n'))
  state.bundleSourcePretty = 'indented'
  for (let i = 0; i < 400 && /is-loading/u.test(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  assert.match(renderText(element.render()), /This diff is large/u, 'large as printed, though small as published')
  element._mode = 'code'
  element._query = 'fetch('
  element.render()
  const { hits: [hit] } = element._searchResults(element._railState().order).files.find(file => file.path === 'dist/grown.min.js')
  element._seek('dist/grown.min.js', hit)
  const shown = renderText(element.render())
  assert.ok(element._forced.has('dist/grown.min.js'))
  assert.doesNotMatch(shown, /This diff is large/u)
  const rows = shown.slice(shown.indexOf('aria-label="Diff"')).split('role="row"').slice(1)
  assert.match(rows[element._soughtRow.index], /<span class="diff-num">60001<\/span>[^]*fetch\(1\)/u)
})

test('a file whose diff is of its pretty-printed copies lists its lines as published, unsigned, saying so', t => {
  t.after(() => { state.bundleSourcePretty = false })
  const element = view(null, [{ 'dist/printed.min.js': `var Y=1;${'q(Y);'.repeat(250)}fetch(1);\n` }, { 'dist/printed.min.js': `var X=1;${'q(X);'.repeat(250)}fetch(2);\n` }])
  // Managed, as the server pretty-prints a managed bundle's files.
  element.base.managedId = 'b9'
  element.other.managedId = 'b10'
  element._mode = 'code'
  element._query = 'fetch('
  const signs = () => element._searchResults(element._railState().order).files.find(file => file.path === 'dist/printed.min.js').hits.map(hit => `${hit.sign ?? '?'}${hit.side}${hit.line}`)
  assert.deepEqual(signs(), ['−a0', '+b0'], 'as published while it is diffed so')
  state.bundleSourcePretty = 'indented'
  assert.deepEqual(signs(), ['?b0'])
  assert.match(renderText(element.render()), /Shown pretty-printed: its lines as published, unsigned, the lines it removed not searched\./u)
})

test('an added file shown pretty-printed lists its lines signed, numbered as published, saying so', t => {
  t.after(() => { state.bundleSourcePretty = false })
  const element = view(null, [{}, { 'dist/added.min.js': `var X=1;${'q(X);'.repeat(250)}fetch(2);\n` }])
  element.base.managedId = 'b11'
  element.other.managedId = 'b12'
  state.bundleSourcePretty = 'indented'
  element._mode = 'code'
  element._query = 'fetch('
  const found = element._searchResults(element._railState().order)
  assert.deepEqual(found.files.find(file => file.path === 'dist/added.min.js').hits.map(hit => `${hit.sign}${hit.side}${hit.line}`), ['+b0'])
  assert.equal(found.unsigned.get('dist/added.min.js'), 'numbered')
  assert.match(renderText(element.render()), /Shown pretty-printed: its lines numbered as published\./u)
})

test('a hit opens at the same match pretty-printed where the printer respaced an earlier one but kept a later', async t => {
  t.after(() => { state.bundleSourcePretty = false })
  const element = view('dist/mixed.min.js', [{ 'dist/mixed.min.js': `var x=a-b;s="a+b";${'q(x);'.repeat(250)}\n` },
    { 'dist/mixed.min.js': `var x=a+b;s="a+b";${'q(x);'.repeat(250)}\n` }])
  element.base.managedId = 'b13'
  element.other.managedId = 'b14'
  pretty.set('b13:dist/mixed.min.js', 'var x = a - b;\ns = "a+b";\nq(x);\n')
  pretty.set('b14:dist/mixed.min.js', 'var x = a + b;\ns = "a+b";\nq(x);\n')
  state.bundleSourcePretty = 'indented'
  for (let i = 0; i < 200 && /is-loading/u.test(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  element._mode = 'code'
  element._query = 'a+b'
  element.render()
  const { hits: [hit] } = element._searchResults(element._railState().order).files.find(file => file.path === 'dist/mixed.min.js')
  assert.deepEqual(hit.ranges[0], [6, 9], 'the expression\'s, the first on the line')
  element._seek('dist/mixed.min.js', hit)
  const markup = renderText(element.render())
  const rows = markup.slice(markup.indexOf('aria-label="Diff"')).split('role="row"').slice(1)
  assert.match(rows[element._soughtRow.index], /<span class="diff-num">1<\/span>[^]*var x = /u, 'the expression\'s line, not the string\'s')
})

test('the search diffs a file anew where another scope pairs it with another old file', () => {
  const lines = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n')
  const now = `${lines}\nfetch(3)\n`, old1 = `${lines}\nfetch(1)\n`, old2 = `fetch(2)\n${lines}\nfetch(3)\n`
  const element = view(null, [{ 'lib/old1.js': old1, 'lib/old2.js': old2 }, { 'lib/new.js': now }])
  // As Compare's scopes list the files: each with one of the two old ones.
  const scoped = path => computeBundleDiff(new Map([[path, path === 'lib/old1.js' ? old1 : old2]]), new Map([['lib/new.js', now]]), () => '__own__').files
  element._mode = 'code'
  element._query = 'fetch('
  const hits = () => element._searchResults(element._railState().order).files.find(file => file.path === 'lib/new.js').hits.map(hit => `${hit.sign}${hit.side}${hit.line}`)
  element.files = scoped('lib/old1.js')
  element.willUpdate(new Map([['files']]))
  assert.equal(element._entries.get('lib/new.js').basePath, 'lib/old1.js')
  assert.deepEqual(hits(), ['−a20', '+b20'])
  // A hit picked there, still to be sought as the scope changes, isn't sought in old2.
  const [removed] = element._searchResults(element._railState().order).files.find(file => file.path === 'lib/new.js').hits
  element._seek('lib/new.js', removed)
  element.files = scoped('lib/old2.js')
  element.willUpdate(new Map([['files']]))
  assert.equal(element._entries.get('lib/new.js').basePath, 'lib/old2.js')
  assert.deepEqual(hits(), ['−a0', ' b20'], 'old2\'s first line removed, the new last line unchanged')
  assert.equal(element._sought, null)
  element.path = 'lib/new.js'
  element.render()
  assert.equal(element._soughtRow, null, 'no row of old2 sought for old1\'s line')
})

test('a line asked for from without, as a new host Compare\'s chip opens, is opened at as a hit is, and once', () => {
  const element = view('src/api.js')
  const seek = { path: 'src/api.js', line: 1, query: 'b = 1' }
  element.seek = seek
  element.willUpdate(new Map([['seek']]))
  assert.deepEqual(element._sought, { path: 'src/api.js', side: 'b', line: 1, at: 13, query: 'b = 1' }, 'at its query\'s match on the line')
  const markup = renderText(element.render())
  const rows = markup.slice(markup.indexOf('aria-label="Diff"')).split('role="row"').slice(1)
  assert.match(rows[element._soughtRow.index], /<span class="diff-num">2<\/span>[^]*export const b = 1/u)
  // Code drawn anew with it, left and come back to, doesn't seek it again.
  const again = view('src/api.js')
  again.seek = seek
  again.willUpdate(new Map([['seek']]))
  assert.equal(again._sought, null)
})

test('a match after letters that lower to two is sought at its own place, as published and pretty-printed', async t => {
  t.after(() => { state.bundleSourcePretty = false })
  const element = view('dist/tr.min.js', [{ 'dist/tr.min.js': `var s="İİİ",a=x(1);${'q(Y);'.repeat(250)}\n` },
    { 'dist/tr.min.js': `var s="İİİİ",a=x(1),b=x(1);${'q(X);'.repeat(250)}\n` }])
  element.base.managedId = 'b51'
  element.other.managedId = 'b52'
  element.seek = { path: 'dist/tr.min.js', line: 0, query: 'b=X(1)' }
  element.willUpdate(new Map([['seek']]))
  assert.equal(element._sought.at, 20)
  pretty.set('b51:dist/tr.min.js', 'var s = "İİİ",\n  a = x(1);\nq(Y);\n')
  pretty.set('b52:dist/tr.min.js', 'var s = "İİİİ",\n  a = x(1),\n  b = x(1);\nq(X);\n')
  state.bundleSourcePretty = 'indented'
  for (let i = 0; i < 200 && /is-loading/u.test(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  const { pretty: copies, model } = element._fileState('dist/tr.min.js', element._entries.get('dist/tr.min.js'))
  element._sought = { path: 'dist/tr.min.js', side: 'b', line: 0, at: 22, query: 'x(1)' }
  assert.deepEqual(element._soughtLine('dist/tr.min.js', element._entries.get('dist/tr.min.js'), copies, model), { side: 'b', line: 2 })
})

// A comparison's files as one of its scopes lists them (bundleCompareFiles):
// `base` and `other` the files the scope's reason names on each side.
const scopeFiles = (base, other) => computeBundleDiff(new Map(Object.entries(base)), new Map(Object.entries(other)), () => '__own__').files

test('a file\'s diff is drawn anew where another scope pairs it with another old file, or with none', () => {
  const lines = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n')
  const now = `${lines}\nfetch(3)\n`, old1 = `${lines}\nfetch(1)\n`, old2 = `fetch(2)\n${lines}\nfetch(3)\n`
  const element = view(null, [{ 'lib/old1.js': old1, 'lib/old2.js': old2, 'lib/x.js': old1 }, { 'lib/new.js': now, 'lib/x.js': now }])
  const shows = (markup, n) => new RegExp(`fetch\\((<mark[^>]*>)?${n}`, 'u').test(markup)
  const scope = (files, path) => {
    element.files = files
    element.willUpdate(new Map([['files']]))
    element.path = path
    return renderText(element.render())
  }
  // Renamed from old1 in one scope, and from old2 in another, which old1 isn't in.
  assert.ok(shows(scope(scopeFiles({ 'lib/old1.js': old1 }, { 'lib/new.js': now }), 'lib/new.js'), 1))
  const repaired = scope(scopeFiles({ 'lib/old2.js': old2 }, { 'lib/new.js': now }), 'lib/new.js')
  assert.ok(shows(repaired, 2), 'old2\'s line removed')
  assert.ok(!shows(repaired, 1), 'not old1\'s')
  // Changed in one scope, and added in another, which its old side isn't in.
  assert.ok(shows(scope(scopeFiles({ 'lib/x.js': old1 }, { 'lib/x.js': now }), 'lib/x.js'), 1))
  const added = scope(scopeFiles({}, { 'lib/x.js': now }), 'lib/x.js')
  assert.equal(element._entries.get('lib/x.js').kind, 'added')
  assert.ok(!shows(added, 1), 'no line removed from a file added')
})

test('the Diff view draws a file anew where another scope pairs it with another old file, its whitespace changes hidden', async t => {
  const { combinedDiffRows } = await import('../ui/view/bundle-compare-all.js')
  const lines = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n')
  const now = `${lines}\nfetch(3)\n`, old1 = `${lines}\nfetch(1)\n`, old2 = `${lines}\nfetch(2)\n`
  const code = view(null, [{ 'lib/old1.js': old1, 'lib/old2.js': old2 }, { 'lib/new.js': now }])
  const all = new (customElements.get('bundle-compare-all'))()
  t.after(() => { all._setPref('ignoreWhitespace', false) })
  for (const name of ['base', 'other', 'baseName', 'otherName']) all[name] = code[name]
  all._setPref('ignoreWhitespace', true)
  const shows = (markup, n) => new RegExp(`fetch\\((<mark[^>]*>)?${n}`, 'u').test(markup)
  // As Compare gives it a scope's files, and the diffs it found counting
  // their rows, which with whitespace changes hidden aren't those drawn.
  const scope = (files, first = false) => {
    all.files = files
    all.models = combinedDiffRows(code.base, code.other, files).models
    all.willUpdate(new Map([...first ? [['base'], ['other']] : [], ['files'], ['models']]))
    return renderText(all.render())
  }
  assert.ok(shows(scope(scopeFiles({ 'lib/old1.js': old1 }, { 'lib/new.js': now }), true), 1))
  const repaired = scope(scopeFiles({ 'lib/old2.js': old2 }, { 'lib/new.js': now }))
  assert.ok(shows(repaired, 2), 'old2\'s line removed')
  assert.ok(!shows(repaired, 1), 'not old1\'s')
})

test('a query of blanks alone lists no file shown pretty-printed, whose blanks the printer respaces, and does one shown as published', t => {
  t.after(() => { state.bundleSourcePretty = false })
  const element = view(null, [{}, { 'dist/blank.min.js': `var X = 1;${'q(X);'.repeat(250)}\n` }])
  element.base.managedId = 'b29'
  element.other.managedId = 'b30'
  element._mode = 'code'
  element._query = ' '
  const listed = () => element._searchResults(element._railState().order).files.some(file => file.path === 'dist/blank.min.js')
  assert.equal(listed(), true)
  state.bundleSourcePretty = 'indented'
  assert.equal(listed(), false)
  element._query = 'X = 1'
  assert.equal(listed(), true, 'a query with more than blanks still is')
})

test('a file\'s diff drawn keeps its blocks for the search, which doesn\'t diff it again', () => {
  const element = view('src/api.js')
  element._mode = 'code'
  element._query = 'export'
  element.render()
  const { model } = element._fileState('src/api.js', element._entries.get('src/api.js'))
  assert.equal(element._blocks.get('false\0src/api.js'), model.blocks, 'the diff\'s own blocks, not another finding of them')
  assert.deepEqual(element._searchResults(element._railState().order).files.find(file => file.path === 'src/api.js').hits.map(hit => `${hit.sign}${hit.side}${hit.line}`),
    ['−a0', '+b0', ' b1'])
})

test('split, the search lists a drawn diff\'s hits in the rows that diff aligned, aligning no block again', t => {
  t.after(() => { prefs.layout = 'unified' })
  prefs.layout = 'split'
  const element = view('src/api.js')
  element.render()
  const { model } = element._fileState('src/api.js', element._entries.get('src/api.js'))
  assert.equal(model.aligned?.size, 1, 'drawn split, its one block aligned')
  // Rows the diff could have aligned otherwise, to tell them from another aligning: the added line first.
  model.aligned.set(0, [[null, 0, false], [0, null, false]])
  element._mode = 'code'
  element._query = 'export const a'
  assert.deepEqual(element._searchResults(element._railState().order).files.find(file => file.path === 'src/api.js').hits.map(hit => `${hit.sign}${hit.side}${hit.line}`),
    ['+b0', '−a0'])
})

test('a hit opened pretty-printed is found in the copy reading its text and matches no further than its own', async t => {
  t.after(() => { state.bundleSourcePretty = false })
  tooLong.add('b27:dist/common.min.js')
  const published = `var X=1;${'x(1);y(22);'.repeat(40_000)}\n`
  const element = view(null, [{ 'dist/common.min.js': `var Y=1;${'x(1);y(22);'.repeat(40_000)}\n` }, { 'dist/common.min.js': published }])
  element.base.managedId = 'b27'
  element.other.managedId = 'b28'
  pretty.set('b27:dist/common.min.js', `var Y = 1;\n${'x(1); y(22);\n'.repeat(40_000)}`)
  pretty.set('b28:dist/common.min.js', `var X = 1;\n${'x(1); y(22);\n'.repeat(40_000)}`)
  state.bundleSourcePretty = 'indented'
  element.path = 'dist/common.min.js'
  for (let i = 0; i < 200 && /is-loading/u.test(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  const { pretty: copies, model } = element._fileState('dist/common.min.js', element._entries.get('dist/common.min.js'))
  element._sought = { path: 'dist/common.min.js', side: 'b', line: 0, at: 30, query: 'x(1)' }
  const indexOf = t.mock.method(String.prototype, 'indexOf'), toLowerCase = t.mock.method(String.prototype, 'toLowerCase')
  let at
  try {
    at = element._soughtLine('dist/common.min.js', element._entries.get('dist/common.min.js'), copies, model)
  } finally {
    indexOf.mock.restore()
    toLowerCase.mock.restore()
  }
  element._sought = null
  // Its third match, after `var X=1;x(1);y(22);x(1);y(22);`: the copy's line 3.
  assert.deepEqual(at, { side: 'b', line: 3 })
  assert.ok(indexOf.mock.calls.filter(call => call.arguments[0] === 'x(1)').length < 20, 'matches past its own not looked for')
  const folded = toLowerCase.mock.calls.reduce((sum, call) => sum + call.this.length, 0)
  assert.ok(folded < published.length / 3, `the texts read no further than a piece past it (${folded} characters)`)
})

test('a file whose printed copy failed shows, and is searched, as published', async t => {
  t.after(() => { state.bundleSourcePretty = false })
  const element = view(null, [{ 'dist/failed.min.js': `var Y=1;${'q(Y);'.repeat(250)}fetch(1);\n` }, { 'dist/failed.min.js': `var X=1;${'q(X);'.repeat(250)}fetch(2);\n` }])
  element.base.managedId = 'b15'
  element.other.managedId = 'b16'
  pretty.set('b15:dist/failed.min.js', Object.assign(new Error('Comparing this file took too long.'), { status: 504 }))
  pretty.set('b16:dist/failed.min.js', 'var X = 1;\nfetch(2);\n')
  state.bundleSourcePretty = 'indented'
  element.path = 'dist/failed.min.js'
  for (let i = 0; i < 200 && /is-loading/u.test(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  assert.match(renderText(element.render()), /is-error/u, 'its copy failed')
  element._mode = 'code'
  element._query = 'fetch('
  const found = element._searchResults(element._railState().order)
  assert.deepEqual(found.files.find(file => file.path === 'dist/failed.min.js').hits.map(hit => `${hit.sign}${hit.side}${hit.line}`), ['−a0', '+b0'])
  assert.equal(found.unsigned.has('dist/failed.min.js'), false)
})

test('a file whose printed copies are the same isn\'t listed once they are kept: its diff draws no change to seek', async t => {
  t.after(() => { state.bundleSourcePretty = false })
  const element = view(null, [{ 'dist/same.min.js': `var X=1;${'q(X);'.repeat(250)}fetch(1);\n` }, { 'dist/same.min.js': `var X=1;${'q(X);'.repeat(250)}fetch( 1 );\n` }])
  element.base.managedId = 'b23'
  element.other.managedId = 'b24'
  pretty.set('b23:dist/same.min.js', 'var X = 1;\nfetch(1);\n')
  pretty.set('b24:dist/same.min.js', 'var X = 1;\nfetch(1);\n')
  state.bundleSourcePretty = 'indented'
  element._mode = 'code'
  element._query = 'fetch('
  const listed = () => element._searchResults(element._railState().order).files.some(file => file.path === 'dist/same.min.js')
  assert.ok(listed(), 'listed, unsigned, while its copies are coming')
  element.path = 'dist/same.min.js'
  for (let i = 0; i < 200 && /is-loading/u.test(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  const drawn = renderText(element.render())
  assert.match(drawn, /No actual code changes in this file\./u, 'its texts differ: not told as the same')
  assert.doesNotMatch(drawn, /The contents are the same/u)
  assert.match(drawn, />Show as published<\/button>/u)
  assert.equal(listed(), false)
})

test('a file whose only changes are renamed names, hidden, isn\'t listed once drawn so, and is again as they show', async t => {
  t.after(() => { state.bundleSourcePretty = false; element._setPref('ignoreRenames', false) })
  const element = view(null, [{ 'dist/renamed.min.js': `(function(){var Y=1;${'q(Y);'.repeat(250)}})();\n` },
    { 'dist/renamed.min.js': `(function(){var X=1;${'q(X);'.repeat(250)}})();\n` }])
  element.base.managedId = 'b25'
  element.other.managedId = 'b26'
  pretty.set('b25:dist/renamed.min.js', '(function () {\n  var Y = 1;\n  q(Y);\n})();\n')
  pretty.set('b26:dist/renamed.min.js', '(function () {\n  var X = 1;\n  q(X);\n})();\n')
  state.bundleSourcePretty = 'indented'
  element._setPref('ignoreRenames', true)
  element._mode = 'code'
  element._query = 'q(X)'
  const listed = () => element._searchResults(element._railState().order).files.some(file => file.path === 'dist/renamed.min.js')
  assert.ok(listed(), 'listed, unsigned, until its diff is drawn')
  element.path = 'dist/renamed.min.js'
  for (let i = 0; i < 200 && /is-loading|Hiding renamed names…/u.test(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  assert.match(renderText(element.render()), /Only renamed names changed in this file\./u)
  assert.equal(listed(), false)
  element._setPref('ignoreRenames', false)
  assert.match(renderText(element.render()), /aria-label="Diff"/u)
  assert.equal(listed(), true)
})

test('a hit in a file whose printed copy is still coming is sought again in the copy once it comes', async t => {
  t.after(() => { state.bundleSourcePretty = false })
  const element = view('src/api.js', [{ 'dist/coming.min.js': `var Y=1;function q(n){return Y+n}${'q(Y);'.repeat(250)}module.exports=q;\n` },
    { 'dist/coming.min.js': `var X=1;function Z(n){return X+n}${'Z(X);'.repeat(250)}Z(1);module.exports=Z;\n` }])
  element.base.managedId = 'b17'
  element.other.managedId = 'b18'
  pretty.set('b17:dist/coming.min.js', 'var Y = 1;\nfunction q(n) {\n  return Y + n;\n}\nq(Y);\nmodule.exports = q;\n')
  pretty.set('b18:dist/coming.min.js', 'var X = 1;\nfunction Z(n) {\n  return X + n;\n}\nZ(X);\nZ(1);\nmodule.exports = Z;\n')
  state.bundleSourcePretty = 'indented'
  element._mode = 'code'
  element._query = 'Z(1)'
  element.render()
  const { hits: [hit] } = element._searchResults(element._railState().order).files.find(file => file.path === 'dist/coming.min.js')
  element._seek('dist/coming.min.js', hit)
  element.path = 'dist/coming.min.js'
  // Opened while its copies are asked for: the published diff's row, the seek kept.
  assert.match(renderText(element.render()), /is-loading/u)
  // As the view does once drawn, the row's scrolling aside (there is no DOM here).
  element._soughtRow = null
  element._scrollSought()
  assert.ok(element._sought, 'kept while the copies come')
  for (let i = 0; i < 200 && /is-loading/u.test(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  const markup = renderText(element.render())
  const rows = markup.slice(markup.indexOf('aria-label="Diff"')).split('role="row"').slice(1)
  assert.match(rows[element._soughtRow.index], /<span class="diff-num">6<\/span>[^]*Z\(1\)/u, 'the copy\'s line 6')
  element._soughtRow = null
  element._scrollSought()
  assert.equal(element._sought, null, 'and done with once found there')
})

test('a hit in a file whose renamed names failed to hide waits, and opens at its line once they are shown', async t => {
  t.after(() => { state.bundleSourcePretty = false; element._setPref('ignoreRenames', false) })
  const element = view('dist/unhidden.min.js', [{ 'dist/unhidden.min.js': `var Y=1;${'q(Y);'.repeat(250)}\n` }, { 'dist/unhidden.min.js': `var X=1;${'q(X);'.repeat(250)}\n` }])
  element.base.managedId = 'b19'
  element.other.managedId = 'b20'
  pretty.set('b19:dist/unhidden.min.js', 'var Y = 1;\nq(Y);\n')
  pretty.set('b20:dist/unhidden.min.js', 'var X = 1;\nq(X);\n')
  state.bundleSourcePretty = 'indented'
  for (let i = 0; i < 200 && /is-loading/u.test(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  pretty.set('b19:dist/unhidden.min.js', Object.assign(new Error('Comparing this file took too long.'), { status: 504 }))
  element._setPref('ignoreRenames', true)
  for (let i = 0; i < 200 && /Hiding renamed names…/u.test(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  assert.match(renderText(element.render()), /Couldn't hide renamed names/u)
  element._mode = 'code'
  element._query = 'q(X)'
  element.render()
  const { hits: [hit] } = element._searchResults(element._railState().order).files.find(file => file.path === 'dist/unhidden.min.js')
  element._seek('dist/unhidden.min.js', hit)
  element.render()
  // As the view does once drawn, the row's scrolling aside (there is no DOM here).
  element._soughtRow = null
  element._scrollSought()
  assert.ok(element._sought, 'kept: its diff isn\'t drawn')
  element._setPref('ignoreRenames', false)
  const markup = renderText(element.render())
  const rows = markup.slice(markup.indexOf('aria-label="Diff"')).split('role="row"').slice(1)
  assert.match(rows[element._soughtRow.index], /<span class="diff-num">2<\/span>[^]*q\(<mark class="diff-word">X/u, 'shown, at the copy\'s line 2')
})

test('however long the search\'s scan takes, each render diffs a file more, and signs its hits', t => {
  // Every reading of the clock past the budget: the scan alone outlasts it.
  let clock = 0
  t.mock.method(performance, 'now', () => (clock += 1000))
  const element = view(null, [{ 'src/one.js': 'a\nfetch(1)\n', 'src/two.js': 'b\nfetch(2)\n' }, { 'src/one.js': 'a\nfetch(10)\n', 'src/two.js': 'b\nfetch(20)\n' }])
  element._mode = 'code'
  element._query = 'fetch('
  const signs = () => element._searchResults(element._railState().order).files.map(file => file.hits.map(hit => hit.sign ?? '?').join(''))
  assert.deepEqual(signs(), ['−+', '?'], 'the first file diffed, the next left for another render')
  assert.deepEqual(signs(), ['−+', '−+'])
  clearTimeout(element._searchLater)
})

test('the Diff view draws the models Compare found counting its rows, not found again', async () => {
  const { combinedDiffRows } = await import('../ui/view/bundle-compare-all.js')
  const code = view()
  const all = new (customElements.get('bundle-compare-all'))()
  for (const name of ['base', 'other', 'files', 'resolutions', 'baseName', 'otherName']) all[name] = code[name]
  const { models } = combinedDiffRows(code.base, code.other, code.files)
  assert.ok(models.size > 0)
  all.models = models
  all.willUpdate(new Map([['base'], ['other'], ['files'], ['resolutions'], ['models']]))
  for (const [path, model] of models) assert.equal(all._fileState(path, all._entries.get(path)).model, model, path)
})

test('the one list\'s search leaves out a file it shows only the imports of: its source isn\'t there to open at', async () => {
  const { combinedDiffRows } = await import('../ui/view/bundle-compare-all.js')
  const code = view()
  const all = new (customElements.get('bundle-compare-all'))()
  for (const name of ['base', 'other', 'files', 'resolutions', 'baseName', 'otherName']) all[name] = code[name]
  all.models = combinedDiffRows(code.base, code.other, code.files).models
  all.willUpdate(new Map([['base'], ['other'], ['files'], ['resolutions']]))
  for (const element of [code, all]) {
    element._mode = 'code'
    element._query = 'export'
  }
  const found = element => element._searchResults(element._railState().order).files.map(file => file.path)
  assert.ok(found(code).includes('src/server.js'), 'a file at a time, its source shows, and is searched')
  assert.ok(!found(all).includes('src/server.js'))
  assert.ok(found(all).includes('src/api.js'))
})

test('a search hit in an unchanged run opens its fold to it, and its row is the one scrolled to', () => {
  const long = (marker, change) => Array.from({ length: 60 }, (_, i) => i === 30 ? `const needle = ${marker}` : i === 59 ? `tail ${change}` : `line ${i}`).join('\n') + '\n'
  const element = view('src/long.js', [{ 'src/long.js': long(1, 'a') }, { 'src/long.js': long(1, 'b') }])
  const numbers = markup => [...markup.slice(markup.indexOf('aria-label="Diff"')).matchAll(/<span class="diff-num">(\d+)<\/span>/gu)].map(m => Number(m[1]))
  assert.ok(!numbers(renderText(element.render())).includes(31), 'line 31 starts folded away')
  element._mode = 'code'
  element._query = 'needle'
  element.render()
  const { hits: [hit] } = element._searchResults(element._railState().order).files.find(file => file.path === 'src/long.js')
  assert.deepEqual([hit.side, hit.line, hit.sign], ['b', 30, ' '])
  element._seek('src/long.js', hit)
  const shown = numbers(renderText(element.render()))
  assert.ok(shown.includes(31), 'its fold opened to it')
  assert.ok(!shown.includes(5), 'and no further than a margin past it')
  const { index } = element._soughtRow
  const rows = renderText(element.render()).slice(renderText(element.render()).indexOf('aria-label="Diff"')).split('role="row"').slice(1)
  assert.match(rows[index], /<span class="diff-num">31<\/span>/u, 'the row scrolled to is line 31')
})

test('a search hit in a minified file opens, pretty-printed, at the line holding the same match', async t => {
  t.after(() => { state.bundleSourcePretty = false })
  const element = view('dist/search.min.js', [{ 'dist/search.min.js': `var Y=1;function q(n){return Y+n}${'q(Y);'.repeat(250)}module.exports=q;\n` },
    { 'dist/search.min.js': `var X=1;function Z(n){return X+n}${'Z(X);'.repeat(250)}Z(1);module.exports=Z;\n` }])
  element.base.managedId = 'b1'
  element.other.managedId = 'b2'
  pretty.set('b1:dist/search.min.js', 'var Y = 1;\nfunction q(n) {\n  return Y + n;\n}\nq(Y);\nmodule.exports = q;\n')
  pretty.set('b2:dist/search.min.js', 'var X = 1;\nfunction Z(n) {\n  return X + n;\n}\nZ(X);\nZ(1);\nmodule.exports = Z;\n')
  state.bundleSourcePretty = 'indented'
  for (let i = 0; i < 200 && /is-loading/u.test(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  element._mode = 'code'
  element._query = 'Z(1)'
  element.render()
  const { hits: [hit] } = element._searchResults(element._railState().order).files.find(file => file.path === 'dist/search.min.js')
  assert.deepEqual([hit.side, hit.line, hit.sign], ['b', 0, null], 'found on the one line of the file as published, unsigned: its diff is of the copies')
  element._seek('dist/search.min.js', hit)
  const markup = renderText(element.render())
  const rows = markup.slice(markup.indexOf('aria-label="Diff"')).split('role="row"').slice(1)
  assert.match(rows[element._soughtRow.index], /<span class="diff-num">6<\/span>[^]*Z\(1\)/u, 'the pretty-printed copy\'s line 6, Z(1);')
})

test('a search hit whose match pretty-printing spaces opens at the line its first character falls on', async t => {
  t.after(() => { state.bundleSourcePretty = false })
  const element = view('dist/spaced.min.js', [{ 'dist/spaced.min.js': `var Y=1;function q(n){return Y+n}${'q(Y);'.repeat(250)}module.exports=q;\n` },
    { 'dist/spaced.min.js': `var X=1;function Z(n){return X+n}${'Z(X);'.repeat(250)}module.exports=Z;\n` }])
  element.base.managedId = 'b7'
  element.other.managedId = 'b8'
  pretty.set('b7:dist/spaced.min.js', 'var Y = 1;\nfunction q(n) {\n  return Y + n;\n}\nq(Y);\nmodule.exports = q;\n')
  pretty.set('b8:dist/spaced.min.js', 'var X = 1;\nfunction Z(n) {\n  return X + n;\n}\nZ(X);\nmodule.exports = Z;\n')
  state.bundleSourcePretty = 'indented'
  for (let i = 0; i < 200 && /is-loading/u.test(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  element._mode = 'code'
  element._query = 'X+n'
  element.render()
  const { hits: [hit] } = element._searchResults(element._railState().order).files.find(file => file.path === 'dist/spaced.min.js')
  element._seek('dist/spaced.min.js', hit)
  const markup = renderText(element.render())
  const rows = markup.slice(markup.indexOf('aria-label="Diff"')).split('role="row"').slice(1)
  assert.match(rows[element._soughtRow.index], /<span class="diff-num">3<\/span>[^]*return [^]*X[^]* \+ n;/u, 'the copy\'s line 3, return X + n')
})

test('a repointed file stays a source view with its line links while whitespace changes are hidden', t => {
  const element = view('src/server.js')
  element._setPref('ignoreWhitespace', true)
  t.after(() => element._setPref('ignoreWhitespace', false))
  const markup = renderText(element.render())
  assert.match(markup, /\?disabled=false\s+aria-label=Go to line 1/u)
  assert.match(markup, /aria-label="Source"/u)
  assert.doesNotMatch(markup, /Unified<\/button>/u)
})

test('the one-list Code lists a file whose only change is a repointed import by its imports alone, counting them', async () => {
  const { combinedDiffRows } = await import('../ui/view/bundle-compare-all.js')
  const CompareAll = customElements.get('bundle-compare-all')
  const code = view()
  const all = new CompareAll()
  for (const name of ['base', 'other', 'files', 'resolutions', 'baseName', 'otherName']) all[name] = code[name]
  all.models = combinedDiffRows(code.base, code.other, code.files).models
  all.willUpdate(new Map([['base'], ['other'], ['files'], ['resolutions']]))
  const sections = Object.fromEntries(renderText(all.render()).split('<section class="bundle-compare-all-file" aria-label=').slice(1)
    .map(part => [part.slice(0, part.indexOf(' ')), part]))
  assert.match(sections['src/server.js'], /Repointed import/u)
  assert.doesNotMatch(sections['src/server.js'], /class=bundle-compare-diff-table|aria-label="Source"/u, 'not its whole source')
  assert.equal(combinedDiffRows(code.base, code.other, code.files, { resolutions: code.resolutions }).rows,
    combinedDiffRows(code.base, code.other, code.files).rows + code.resolutions.length * 2 + 1, 'its head and its imports counted')
})

test('a file\'s head tags how it reads, as the npm Overview does: as it reads now, after how it read where that differs, its controls and long lines beside that, and how its text is encoded beside a tag that says something else', () => {
  const code = Array.from({ length: 40 }, (_, i) => `export const value${i} = ${i}`).join('\n')
  const files = [{ 'src/ctl.js': 'const a = 1\n', 'src/same.js': 'const b = 1\n', 'src/long.js': `${code}\n`, 'src/short.js': `${code}\nconst x = '${'y'.repeat(1001)}'\n${code}\n`,
    'dist/min.js': `${code}\n`, 'dist/min.js.map': '{"version":3,"mappings":"AAAA"}\n', 'dist/kept.min.js': `${'var a=1;'.repeat(200)}\n`, 'dist/wide.min.js': `${'var a=1;'.repeat(200)}\n` },
  { 'src/ctl.js': 'const a = "\u202E1"\n', 'src/same.js': 'const b = 2\n', 'src/new.js': 'const ü = 1\n', 'src/long.js': `${code}\nconst x = '${'y'.repeat(1001)}'\n${code}\n`,
    'src/short.js': `${code}\n`, 'dist/min.js': `var r=/[ \t\f]/;${'var a=1;'.repeat(200)}\n`, 'dist/min.js.map': '{"version":3,"mappings":"AACA"}\n',
    'dist/kept.min.js': `${'var a=2;'.repeat(200)}\n`, 'dist/wide.min.js': `${'var ü=2;'.repeat(200)}\n` }]
  const rendered = path => renderText(view(path, files).render())
  const head = path => /<header class="bundle-code-main-bar bundle-compare-code-bar">([^]*?)<\/header>/u.exec(rendered(path))[1]
  const tags = markup => [...markup.matchAll(/class=npm-encoding-tag[^>]*>([^<]+)</gu)].map(m => m[1])
  const flags = markup => [...markup.matchAll(/class="?npm-flag-tag is-(\w+)"? data-tooltip=[^>]*>([^<]+)</gu)].map(([, mark, tag]) => `${tag} ${mark}`)
  assert.deepEqual(tags(head('src/ctl.js')), ['ASCII', 'UTF-8'], 'how it reads, its controls aside')
  assert.match(head('src/ctl.js'), /bundle-compare-code-readability/u)
  assert.deepEqual(flags(head('src/ctl.js')), ['Controls warn'], 'beside it')
  // Every label a minified file has, as lit-html 2's lit-html.js: a form feed
  // in a regular expression, its long lines, minified code's.
  assert.deepEqual(flags(head('dist/min.js')), ['Controls warn', 'Long lines notice'])
  assert.deepEqual(tags(head('dist/min.js')), ['ASCII', 'Minified', 'ASCII'], 'minified now, its text ASCII still')
  // Minified on both sides: once, its text's encoding kept beside it, its long lines and all.
  assert.deepEqual(flags(head('dist/kept.min.js')), ['Long lines notice'])
  assert.deepEqual(tags(head('dist/kept.min.js')), ['Minified', 'ASCII'])
  assert.doesNotMatch(head('dist/kept.min.js'), /bundle-compare-code-readability/u)
  assert.deepEqual(tags(head('dist/wide.min.js')), ['Minified', 'ASCII', 'Minified', 'UTF-8'], 'its encoding what differs')
  assert.match(head('dist/wide.min.js'), /bundle-compare-code-readability/u)
  assert.deepEqual(tags(head('src/same.js')), ['ASCII'], 'once where it reads alike')
  assert.deepEqual(tags(head('src/new.js')), ['UTF-8'], 'an added file as it reads now')
  assert.deepEqual(tags(head('src/legacy.js')), ['ASCII'], 'a removed one as it read')
  // Long lines don't take the place of how a file reads: beside it, as it reads now.
  const longLines = markup => [...markup.matchAll(/class="?npm-flag-tag is-warn"? data-tooltip=([^>]*)>Long lines</gu)].map(m => m[1])
  assert.deepEqual(longLines(head('src/long.js')), ['1 line over 1000 characters, the longest 1,013, among readable ones'])
  assert.deepEqual(tags(head('src/long.js')), ['ASCII'], 'once, read alike')
  assert.doesNotMatch(head('src/long.js'), /bundle-compare-code-readability/u)
  assert.deepEqual(longLines(head('src/short.js')), [], 'not where it had them')
  const tree = /<ul class=bundle-code-tree root[^]*<\/ul>/u.exec(rendered('src/long.js'))[0]
  const row = name => /<button type="button" class=bundle-code-tree-link[^]*?<\/button>/gu[Symbol.match](tree).find(markup => markup.includes(`data-tooltip=src/${name}.js>`))
  assert.deepEqual(flags(row('long')), ['Long lines warn'])
  assert.doesNotMatch(row('long'), /npm-encoding-tag/u, 'the tree leaving ASCII untagged')
  const minRow = /<button type="button" class=bundle-code-tree-link[^]*?<\/button>/gu[Symbol.match](tree).find(markup => markup.includes('data-tooltip=dist/min.js>'))
  assert.deepEqual(flags(minRow), ['Controls warn'], 'the tree briefer: what it warns of')
  assert.match(minRow, /npm-encoding-tag is-notice[^>]*>Min</u, 'Minified as Min, its head saying it in full')
  assert.doesNotMatch(row('ctl'), /npm-encoding-tag/u, 'its controls alone where it reads as UTF-8')
  assert.deepEqual(flags(row('ctl')), ['Controls warn'])
  // A source map tagged Map in its head, wide enough, not in the tree, where its name says so.
  assert.deepEqual(tags(head('dist/min.js.map')), ['Map', 'ASCII'])
  const mapRow = /<button type="button" class=bundle-code-tree-link[^]*?<\/button>/gu[Symbol.match](tree).find(markup => markup.includes('data-tooltip=dist/min.js.map>'))
  assert.doesNotMatch(mapRow, /npm-encoding-tag/u)
})

test('over the package\'s package.json, its dependencies\' changes as chips under one head, each opening as the Overview\'s do, in either Code', async () => {
  const { combinedDiffRows } = await import('../ui/view/bundle-compare-all.js')
  const base = version('a', { 'package.json': '{"dependencies":{"kept":"^1.0.0","gone":"1.0.0"}}\n', 'lib/package.json': '{}\n' })
  const other = version('b', { 'package.json': '{"dependencies":{"kept":"^1.1.0"},"peerDependencies":{"fresh":"2.0.0"}}\n', 'lib/package.json': '{"a":1}\n' })
  const opened = []
  const shared = { base, other, baseName: 'a', otherName: 'b', resolutions: [],
    files: computeBundleDiff(bundleFilesAsMap(base), bundleFilesAsMap(other), () => '__own__').files,
    dependencies: { removed: [{ key: '\0gone', name: 'gone', kind: null, range: '1.0.0', opens: 'gone' }],
      added: [{ key: 'peer\0fresh', name: 'fresh', kind: 'peer', range: '2.0.0', opens: 'fresh', flags: [] }],
      changed: [{ key: '\0kept', name: 'kept', kind: null, from: '^1.0.0', to: '^1.1.0', opens: 'kept', flags: [] }] },
    openDependency: row => opened.push(row.name),
    dependencyTags: (row, kind) => [npmDependencyFlagTags(row.flags), kind === 'added' ? `[tier ${row.opens}]` : ''] }
  const element = Object.assign(new CompareCode(), shared)
  element.willUpdate(new Map([['base'], ['other'], ['files'], ['resolutions']]))
  const render = path => { element.path = path; return renderText(element.render()) }
  const pkg = render('package.json')
  assert.match(pkg, /class="bundle-compare-code-deps"[^]*<h4>Dependencies <span>1 new · 1 updated · 1 removed<\/span><\/h4>[^]*class=bundle-compare-diff-table/u, 'one head, over its diff')
  const chips = [...pkg.matchAll(/class=bundle-compare-code-dep (is-\w+) aria-label=([^@>]+?) @click=>([^]*?)<\/button>/gu)]
    .map(([, kind, label, content]) => [kind, label.trim(), content.replaceAll(/<[^>]+>/gu, '')])
  assert.deepEqual(chips, [['is-added', 'New: fresh', 'freshpeer2.0.0[tier fresh]'], ['is-changed', 'Updated: kept', 'kept^1.0.0 → ^1.1.0'], ['is-removed', 'Removed: gone', 'gone1.0.0']],
    'new, updated and removed, each its range beside its name, a peer dependency marked, and what the source tags one with')
  assert.doesNotMatch(render('lib/package.json'), /bundle-compare-code-deps/u, 'only over the package\'s own')
  // Each flagged where it calls for a look (npm-dependency-checks.js), the head counting them.
  const source = { check: 'source', label: 'non-registry', tooltip: 'From GitHub, not npm\'s registry: github:a/kept' }
  const unimported = { check: 'unimported', label: 'unimported', tooltip: 'New in b, and nothing of it imports it' }
  element.dependencies = { removed: [], added: [{ ...shared.dependencies.added[0], kind: null, flags: [unimported] }],
    changed: [{ ...shared.dependencies.changed[0], to: 'github:a/kept', flags: [source] }, { key: '\0other', name: 'other', kind: null, from: '1', to: 'github:a/other', opens: null, flags: [source] }] }
  const flagged = render('package.json')
  assert.match(flagged, /<h4>Dependencies <span>1 new · 2 updated<\/span><span class="bundle-compare-code-deps-flagged">1 unimported<\/span><span class="bundle-compare-code-deps-flagged">2 non-registry<\/span><\/h4>/u)
  assert.match(flagged, /aria-label=New: fresh[^]*>fresh<\/span><span class="bundle-compare-code-dep-range">2\.0\.0<\/span><span class=npm-dependency-flag is-unimported data-tooltip=New in b, and nothing of it imports it>unimported<\/span>/u)
  assert.match(flagged, /aria-label=Updated: kept[^]*<b>github:a\/kept<\/b><\/span><span class=npm-dependency-flag is-source data-tooltip=From GitHub, not npm's registry: github:a\/kept>non-registry</u)
  assert.match(flagged, /<span class=bundle-compare-code-dep is-changed aria-label=Updated: other>[^]*non-registry<\/span><\/span>/u, 'one opening nothing')
  element.dependencies = shared.dependencies
  // Each opens as the Overview's rows do.
  const handlers = value => Array.isArray(value) ? value.flatMap(handlers) : value?.values ? value.values.flatMap(handlers) : typeof value === 'function' ? [value] : []
  for (const click of handlers(element._dependencyChanges('package.json'))) click()
  assert.deepEqual(opened, ['fresh', 'kept', 'gone'])
  const all = Object.assign(new (customElements.get('bundle-compare-all'))(), shared)
  all.models = combinedDiffRows(base, other, shared.files).models
  all.willUpdate(new Map([['base'], ['other'], ['files'], ['resolutions']]))
  const sections = Object.fromEntries(renderText(all.render()).split('<section class="bundle-compare-all-file" aria-label=').slice(1)
    .map(part => [part.slice(0, part.indexOf(' ')), part]))
  assert.match(sections['package.json'], /class="bundle-compare-code-deps"[^]*1 new · 1 updated · 1 removed/u, 'in the one-list Code too')
  assert.doesNotMatch(sections['lib/package.json'], /bundle-compare-code-deps/u)
})

test('a file is labelled where a package starts from it, a package.json with its install scripts, and the tree tags what can\'t be read', () => {
  const base = version('a', { 'index.js': 'module.exports = 1\n', 'package.json': '{"scripts":{"preinstall":"x","prepare":"tsc","postinstall":"node a.js"}}\n', 'bin/cli.js': '1\n',
    'LICENSE-MIT': 'MIT\n' }, { main: 'index.js', license: 'MIT' })
  const other = version('b', { 'index.js': 'module.exports = 2\n', 'package.json': '{"scripts":{"postinstall":"node setup.js","prepare":"tsc -b","test":"t"}}\n', 'bin/cli.js': '2\n',
    'dist/app.min.js': `${'var a=1;'.repeat(200)}\n`, 'LICENSE-MIT': 'MIT License\n' }, { main: './index', bin: { tool: './bin/cli.js' }, license: 'MIT',
    github: { github: 'org/pkg' }, gitHead: 'b'.repeat(40) })
  const { element, render, head } = compareOf(base, other, { baseName: 'a', otherName: 'b' })
  const labels = (markup, kind) => [...markup.matchAll(new RegExp(`class="?bundle-compare-code-${kind}[^>]*>([^<]+)<`, 'gu'))].map(m => m[1])
  assert.match(head('index.js'), new RegExp(`class="bundle-code-github-link" href=https://github\\.com/org/pkg/blob/${'b'.repeat(40)}/index\\.js `, 'u'),
    'on GitHub at the commit the open version was published from')
  assert.match(head('index.js'), /<span class="bundle-code-main-path mono"[^>]*>index\.js<\/span>\s*<button type="button" class="bundle-code-copy-path" data-copy-path=index\.js[^]*?<\/button>\s*<a class="bundle-code-github-link"[^]*?<\/a>[^]*?bundle-compare-code-entry/u,
    'as in Code, copy right after the file name, then its GitHub link, then its tags')
  assert.deepEqual(labels(head('index.js'), 'entry'), ['main'], 'as require finds it')
  assert.deepEqual(labels(head('bin/cli.js'), 'entry'), ['bin'])
  assert.deepEqual(labels(head('package.json'), 'entry'), [])
  const pkg = head('package.json')
  assert.deepEqual(labels(pkg, 'install'), ['postinstall', 'preinstall'], 'what runs on install now, then what no longer does; not prepare, run only for a local or git install')
  assert.deepEqual(labels(head('LICENSE-MIT'), 'entry'), ['license'])
  assert.match(head('LICENSE-MIT'), /bundle-compare-code-entry is-license[^]*?data-tooltip=License: MIT>license/u)
  assert.match(pkg, /data-tooltip=node setup\.js, was: node a\.js>postinstall/u)
  assert.match(pkg, /bundle-compare-code-install is-dropped/u)
  const rows = Object.fromEntries([...render('index.js').matchAll(/<button type="button" class=bundle-code-tree-link[^]*?<\/button>/gu)]
    .map(([row]) => [/bundle-code-tree-name[^>]*data-tooltip=([^\s>]+)>/u.exec(row)[1], row]))
  assert.deepEqual(labels(rows['package.json'], 'install'), ['postinstall'], 'the tree tags what runs on install now')
  assert.match(rows['dist/app.min.js'], /class=npm-encoding-tag is-notice[^>]*>Min</u)
  assert.doesNotMatch(rows['index.js'], /npm-encoding-tag|bundle-compare-code-entry/u, 'no tag for what reads as it is, and entry points in the head alone')
  // Alerts on a side's files, as Socket's on an npm version's, in the head and the tree.
  Object.assign(element, { otherAlerts: new Map([['dist/app.min.js', [{ type: 'malware' }]]]), baseAlerts: new Map([['index.js', [{ type: 'gone' }]]]),
    alertTags: alerts => alerts.map(alert => `<alert ${alert.type}>`) })
  assert.match(head('dist/app.min.js'), /<alert malware>/u)
  assert.doesNotMatch(head('index.js'), /<alert/u, 'the open one\'s alerts on a file it has')
  assert.match(render('index.js'), /<alert malware>[^]*?bundle-compare-code-letter added/u, 'in the tree too')
})

test('a file is tagged with the hosts it names that the one compared with named nowhere, as its source finds them, in its head and the tree, in both views', async () => {
  await import('../ui/view/bundle-compare-all.js')
  const base = version('a', { 'lib/api.js': 'get("https://a.dev")\n', 'lib/gone.js': 'get("https://b.dev")\n' })
  const other = version('b', { 'lib/api.js': 'get("https://a.dev")\nget("https://c.dev")\n', 'lib/new.js': 'get("https://d.dev")\nget("https://e.dev")\n' })
  const fields = { newHosts: new Map([['lib/api.js', [{ host: 'c.dev', line: 2 }]], ['lib/new.js', [{ host: 'd.dev', line: 1 }, { host: 'e.dev', line: 2 }]],
    ['lib/gone.js', [{ host: 'b.dev', line: 1 }]]]), newHostTag: hosts => `<new ${hosts.map(({ host, line }) => `${host}:${line}`).join(' ')}>` }
  const { render, head } = compareOf(base, other, fields)
  assert.match(head('lib/api.js'), /<new c\.dev:2>/u)
  assert.match(head('lib/new.js'), /<new d\.dev:1 e\.dev:2>/u)
  assert.doesNotMatch(head('lib/gone.js'), /<new/u, 'none for a file removed')
  const rows = Object.fromEntries([...render('lib/api.js').matchAll(/<button type="button" class=bundle-code-tree-link[^]*?<\/button>/gu)]
    .map(([row]) => [/bundle-code-tree-name[^>]*data-tooltip=([^\s>]+)>/u.exec(row)[1], row]))
  assert.match(rows['lib/new.js'], /<new d\.dev:1 e\.dev:2>/u, 'in the tree too')
  assert.doesNotMatch(rows['lib/gone.js'], /<new/u)
  const all = Object.assign(new (customElements.get('bundle-compare-all'))(), { base, other, resolutions: [],
    files: computeBundleDiff(bundleFilesAsMap(base), bundleFilesAsMap(other), () => '__own__').files, ...fields })
  all.willUpdate(new Map([['base'], ['other'], ['files'], ['resolutions']]))
  const heads = [...renderText(all.render()).matchAll(/<header class="bundle-code-main-bar bundle-compare-all-file-head">([^]*?)<\/header>/gu)].map(([, bar]) => bar)
  assert.deepEqual(heads.map(bar => /<new [^>]*>/u.exec(bar)?.[0] ?? null).toSorted(), ['<new c.dev:2>', '<new d.dev:1 e.dev:2>', null], 'each file\'s head in the Diff view')
  assert.doesNotMatch(compareOf(base, other).head('lib/api.js'), /<new/u, 'none where the source tells of none')
})

test('a file is tagged Large and Obfuscated in its head and the tree, as the npm Files list tags it: as it is now, or as it was, for one removed; the tree tags Large only where a file has no other tag', () => {
  const obfuscated = Array.from({ length: 25 }, (_, i) => `var _0x${(0x1a2b + i).toString(16)}=${i};`).join('')
  const big = '// big\n'.repeat(40_000)
  const base = version('a', { 'lib/gone.js': obfuscated, 'lib/big.js': '// small\n', 'lib/plain.js': 'export const a = 1\n' })
  const other = version('b', { 'dist/payload.js': `${obfuscated}\n${big}`, 'lib/big.js': big, 'dist/big.min.js': `${'var a=1;'.repeat(40_000)}\n`, 'lib/plain.js': 'export const a = 2\n' })
  const { render, head } = compareOf(base, other, { baseName: 'a', otherName: 'b' })
  const flags = markup => [...markup.matchAll(/class="npm-flag-tag (is-\w+)"[^>]*>([^<]+)</gu)].map(([, mark, tag]) => `${tag} ${mark}`)
  assert.deepEqual(flags(head('dist/payload.js')), ['Large is-notice', 'Obfuscated is-warn'])
  assert.match(head('dist/payload.js'), /Obfuscated<\/span>[^]*class=npm-encoding-tag is-notice[^>]*>Minified</u, 'before how it reads')
  assert.deepEqual(flags(head('lib/big.js')), ['Large is-notice'], 'as it is now')
  assert.deepEqual(flags(head('lib/gone.js')), ['Obfuscated is-warn'], 'as it was, removed')
  assert.deepEqual(flags(head('lib/plain.js')), [])
  const rows = Object.fromEntries([...render('lib/plain.js').matchAll(/<button type="button" class=bundle-code-tree-link[^]*?<\/button>/gu)]
    .map(([row]) => [/bundle-code-tree-name[^>]*data-tooltip=([^\s>]+)>/u.exec(row)[1], row]))
  assert.deepEqual(flags(rows['dist/payload.js']), ['Obfuscated is-warn'], 'in the tree too, Large left out beside it')
  assert.deepEqual(flags(rows['lib/big.js']), ['Large is-notice'], 'Large where it is the only tag')
  assert.deepEqual(flags(head('dist/big.min.js')), ['Large is-notice'], 'in its head beside Minified')
  assert.deepEqual(flags(rows['dist/big.min.js']), [], 'not in the tree beside Min')
  assert.match(rows['dist/big.min.js'], /class=npm-encoding-tag is-notice[^>]*>Min</u)
  assert.deepEqual(flags(rows['lib/gone.js']), ['Obfuscated is-warn'])
  assert.deepEqual(flags(rows['lib/plain.js']), [])
})

test('a file is labelled with what its code can run beyond itself, in its head and in the tree, a kind new since saying so', () => {
  const base = version('a', { 'index.js': 'module.exports = eval("1")\n', 'old.js': 'require("child_process")\n', 'plain.js': '1\n' }, {})
  const other = version('b', { 'index.js': 'module.exports = eval("2")\nnew Function("x")\n', 'run.js': 'require("child_process").exec("ls")\n', 'plain.js': '2\n',
    'release.js': 'execSync("npm publish")\nsend(JSON.stringify(process.env))\nreadFileSync(".npmrc")\n' }, {})
  const { render, head } = compareOf(base, other, { baseName: 'a', otherName: 'b' })
  // Each tag, its tooltip in text, and in its styled one a row for each kind
  // and what is new.
  const TAG = /class="?(npm-runs-code[^"\s]*(?: is-\w+)?)"? data-tooltip=(.*?)\s+\.tooltipContent=([^]*?<\/div>)>([^<]+)<\/span>/gu
  const tags = markup => [...markup.matchAll(TAG)].map(([, , tooltip, , tag]) => [tag, tooltip])
  const styled = markup => [...markup.matchAll(TAG)].map(([, , , tip]) => [...tip.matchAll(/compare-tip-path">([^<]+)<\/span><span class="compare-tip-said">([^<]+)</gu)]
    .map(([, name, lines]) => `${name}: ${lines}`).concat([.../compare-tip-notice">([^<]+)</u.exec(tip) ?? []].slice(1)))
  assert.deepEqual(tags(head('index.js')), [['eval', 'Runs a string as code: eval, line 1; Function, line 2 · New in this version: Function']],
    'one tag for a string run as code however, each way named, as it is now, what it held before not new')
  assert.deepEqual(styled(head('index.js')), [['eval: line 1', 'Function: line 2', 'New in this version: Function']], 'a row each, what is new in a line of its own')
  assert.deepEqual([...head('release.js').matchAll(TAG)].map(([, mark, , , tag]) => `${tag}: ${mark}`),
    ['credentials: npm-runs-code', 'whole env: npm-runs-code is-critical', 'publish: npm-runs-code is-critical'], 'the whole environment and publishing marked worse')
  assert.deepEqual(tags(head('run.js')), [['child_process', 'Runs other programs: child_process, line 1 · New in this version']], 'all of an added file\'s new')
  assert.deepEqual(styled(head('run.js')), [['child_process: line 1', 'New in this version']])
  assert.deepEqual(tags(head('old.js')), [['child_process', 'Runs other programs: child_process, line 1']], 'a removed file as it was')
  assert.deepEqual(styled(head('old.js')), [['child_process: line 1']], 'nothing new')
  assert.deepEqual(tags(head('plain.js')), [])
  const rows = Object.fromEntries([...render('index.js').matchAll(/<button type="button" class=bundle-code-tree-link[^]*?<\/button>/gu)]
    .map(([row]) => [/bundle-code-tree-name[^>]*data-tooltip=([^\s>]+)>/u.exec(row)[1], row]))
  assert.deepEqual(tags(rows['run.js']).map(([tag]) => tag), ['child_process'], 'the tree tags it too')
  assert.deepEqual(tags(rows['plain.js']), [])
})

test('a file naming exfiltration hosts is tagged so in its head and the tree, a tag in its level\'s color, a service new to it a level higher', () => {
  const base = version('a', { 'lib/send.js': 'post("https://webhook.site/x")\n', 'lib/gone.js': 'bot("https://api.telegram.org/bot")\nget("https://api.ipify.org")\n' })
  const other = version('b', { 'lib/send.js': 'post("https://webhook.site/x")\nbot("https://api.telegram.org/bot")\nget("https://api.ipify.org")\n' })
  const { render, head } = compareOf(base, other, { baseName: 'a', otherName: 'b' })
  const tags = markup => [...markup.matchAll(/class=npm-exfiltration is-(\w+) data-tooltip=([^>]*)>([^<]+)</gu)].map(m => [m[3], m[1], m[2]])
  const catcher = 'Names a host that catches what is sent to it, as malicious packages send what they take to'
  const remote = 'Names a service malicious packages send what they take to, or fetch what they run from, though code may well use it'
  const lookup = 'Looks up the machine\'s public address, as malicious packages do before sending what they take'
  assert.deepEqual(tags(head('lib/send.js')), [['Exfiltration', 'critical', `${catcher}: webhook.site (line 1)`],
    ['Remote', 'critical', `${remote}: Telegram (line 2, new)`], ['IP lookup', 'high', `${lookup}: ipify (line 3, new)`]], 'red, orange and yellow, those new a level higher')
  assert.deepEqual(tags(head('lib/gone.js')), [['Remote', 'high', `${remote}: Telegram (line 1)`], ['IP lookup', 'moderate', `${lookup}: ipify (line 2)`]],
    'a removed file as it was')
  const row = /<button type="button" class=bundle-code-tree-link[^]*?<\/button>/gu[Symbol.match](render('lib/send.js')).find(markup => markup.includes('data-tooltip=lib/send.js>'))
  assert.equal(tags(row).length, 3, 'in the tree too')
})

test('a Node script with no extension, told by its #! line, hides its indentation', t => {
  const tool = [{ 'bin/tool': '#!/usr/bin/env node\nif (a) {\n  run()\n}\n' }, { 'bin/tool': '#!/usr/bin/env node\nif (a) {\n    run()\n}\n' }]
  const element = view('bin/tool', tool)
  element._setPref('ignoreWhitespace', true)
  t.after(() => element._setPref('ignoreWhitespace', false))
  assert.match(renderText(element.render()), /Only whitespace changed in this file\./u)
})

test('a Java file re-indented hides its indentation, though not blanks between other characters', t => {
  const plain = [{ 'src/A.java': 'class A {\n  void a() {}\n}\n' }, { 'src/A.java': 'class A {\n    void a() {}\n}\n' }]
  assert.match(renderText(view('src/A.java', plain).render()), /accessible-label=Hide whitespace changes/u, 'offered where it hides indentation')
  const element = view('src/A.java', plain)
  element._setPref('ignoreWhitespace', true)
  t.after(() => element._setPref('ignoreWhitespace', false))
  assert.match(renderText(element.render()), /Only whitespace changed in this file\./u)
  const spaced = [{ 'src/C.java': 'int a  = 1;\n' }, { 'src/C.java': 'int a = 1;\n' }]
  assert.match(renderText(view('src/C.java', spaced).render()), /class=diff-row del[^]*class=diff-row add/u, 'blanks between other characters still a change')
})

test('a file whose whitespace changes mix kinds of blank is diffed as it is while whitespace changes are hidden, saying why', async t => {
  const tabbed = [{ 'src/tabs.js': '  a()\n  b()\n' }, { 'src/tabs.js': '\ta()\n\tb()\n' }]
  const spaced = [{ 'src/spaces.js': '  a()\n' }, { 'src/spaces.js': '    a()\n' }]
  const toggle = markup => /<mode-switch compact borderless \.checked=(\w+) accessible-label=Hide whitespace changes/u.exec(markup)
  const mixed = /Whitespace changes are shown: hiding them would hide blanks of more than one kind changing\./u
  const shownAll = renderText(view('src/tabs.js', tabbed).render())
  assert.equal(toggle(shownAll), null, 'not offered while whitespace changes show, as it may hide none here')
  const element = view('src/tabs.js', tabbed)
  element._setPref('ignoreWhitespace', true)
  t.after(() => element._setPref('ignoreWhitespace', false))
  const markup = renderText(element.render())
  assert.match(markup, /class=bundle-compare-diff-table/u, 'its whitespace changes show')
  assert.doesNotMatch(markup, /Only whitespace changed/u)
  assert.equal(toggle(markup), null, 'not offered: it may hide none here')
  assert.match(markup, mixed)
  // A run mixing tabs and spaces made longer mixes kinds too.
  const runs = [{ 'src/runs.js': '\t  a()\n' }, { 'src/runs.js': '\t    a()\n' }]
  const run = renderText(view('src/runs.js', runs).render())
  assert.match(run, /class=bundle-compare-diff-table/u)
  assert.equal(toggle(run), null)
  assert.match(run, mixed)
  const plain = renderText(view('src/spaces.js', spaced).render())
  assert.match(plain, /Only whitespace changed in this file/u, 'one only re-indented hides them')
  assert.equal(toggle(plain)[1], 'true')
  const { combinedDiffRows } = await import('../ui/view/bundle-compare-all.js')
  const CompareAll = customElements.get('bundle-compare-all')
  const code = view(null, [{ ...tabbed[0], ...spaced[0] }, { ...tabbed[1], ...spaced[1] }])
  const all = new CompareAll()
  for (const name of ['base', 'other', 'files', 'baseName', 'otherName']) all[name] = code[name]
  all.models = combinedDiffRows(code.base, code.other, code.files).models
  all.willUpdate(new Map([['base'], ['other'], ['files']]))
  const sections = Object.fromEntries([...renderText(all.render()).matchAll(/<section class="bundle-compare-all-file" aria-label=([^\s>]+) data-path=[^\s>]+>([^]*?)<\/section>/gu)].map(m => [m[1], m[2]]))
  assert.match(sections['src/tabs.js'], mixed, 'the Diff view says so for it')
  assert.match(sections['src/tabs.js'], /class=bundle-compare-diff-table/u)
  assert.doesNotMatch(sections['src/spaces.js'], /Whitespace changes are shown|bundle-compare-diff-table/u)
  // A Diff view listing it alone offers no toggle in its bar: hiding hides none of its files' changes.
  const lone = view(null, tabbed)
  const only = new CompareAll()
  for (const name of ['base', 'other', 'files', 'baseName', 'otherName']) only[name] = lone[name]
  only.models = combinedDiffRows(lone.base, lone.other, lone.files).models
  only.willUpdate(new Map([['base'], ['other'], ['files']]))
  only._query = 'tabs'
  const bar = renderText(only.render())
  assert.doesNotMatch(bar.slice(bar.indexOf('bundle-compare-code-bar'), bar.indexOf('bundle-compare-diff"')), /accessible-label=Hide whitespace changes/u)
  assert.match(bar, mixed)
})

test('Hide whitespace changes is offered only where it hides one, while they show and while they are hidden', async t => {
  const offered = markup => /accessible-label=Hide whitespace changes/u.test(markup)
  const files = [{ 'src/spaces.js': '  a()\n', 'src/eol.js': 'a()', 'src/old.js': 'x\n' }, { 'src/spaces.js': '    a()\n', 'src/eol.js': 'a()\n', 'src/new.js': 'x\n' }]
  const shown = path => renderText(view(path, files).render())
  assert.ok(!offered(shown('src/api.js')), 'not for a change of more than whitespace')
  assert.ok(!offered(shown('src/features/search.js')), 'nor for an added file')
  assert.ok(offered(shown('src/spaces.js')), 'for one re-indented')
  assert.ok(offered(shown('src/eol.js')), 'and for a newline added at the end, which diff -w ignores too')
  const element = view('src/api.js', files)
  element._setPref('ignoreWhitespace', true)
  t.after(() => element._setPref('ignoreWhitespace', false))
  const hidden = path => renderText(view(path, files).render())
  const changed = hidden('src/api.js')
  assert.ok(!offered(changed), 'nor while they are hidden, where hiding them hides none')
  assert.match(changed, /class=bundle-compare-diff-table/u)
  const spaces = hidden('src/spaces.js')
  assert.match(spaces, /\.checked=true\s+accessible-label=Hide whitespace changes/u, 'on, to turn off, where it hides one')
  assert.match(spaces, /Only whitespace changed in this file\.[^]*?Show whitespace changes/u)
  const pure = hidden('src/new.js')
  assert.match(pure, /Renamed without changes\./u)
  assert.ok(!offered(pure))
  assert.doesNotMatch(pure, /Show whitespace changes/u, 'a pure rename hides no whitespace to show')
  // The Diff view's bar, for any file it lists.
  const { combinedDiffRows } = await import('../ui/view/bundle-compare-all.js')
  const CompareAll = customElements.get('bundle-compare-all')
  const bar = (extra, query = '') => {
    const code = view(null, extra)
    const all = new CompareAll()
    for (const name of ['base', 'other', 'files', 'baseName', 'otherName']) all[name] = code[name]
    all.models = combinedDiffRows(code.base, code.other, code.files).models
    all.willUpdate(new Map([['base'], ['other'], ['files']]))
    all._query = query
    const markup = renderText(all.render())
    return markup.slice(markup.indexOf('bundle-compare-code-bar'), markup.indexOf('bundle-compare-diff"'))
  }
  assert.ok(!offered(bar()), 'none of its files hides one')
  assert.ok(offered(bar(files)))
  assert.match(bar(files, 'spaces'), /\.checked=true\s+accessible-label=Hide whitespace changes/u, 'there to turn off where it hides every change listed')
})

test('with renamed names hidden, Hide whitespace changes is offered where the server\'s diff hides one', async t => {
  t.after(() => { state.bundleSourcePretty = false; element._setPref('ignoreRenames', false); element._setPref('ignoreWhitespace', false) })
  const element = view('dist/ws.min.js', [{ 'dist/ws.min.js': `(function(){var Y=1;${'q(Y);'.repeat(250)}})();\n` },
    { 'dist/ws.min.js': `(function(){var X=1;${'q(X);'.repeat(250)}})();\n` }])
  element.base.managedId = 'b9'
  element.other.managedId = 'b10'
  pretty.set('b9:dist/ws.min.js', '(function () {\n  var Y = 1;\n  q(Y);\n  q(Y);\n})();\n')
  pretty.set('b10:dist/ws.min.js', '(function () {\n  var X = 1;\n    q(X);\n  q(X);\n})();\n')
  state.bundleSourcePretty = 'indented'
  for (let i = 0; i < 200 && /is-loading/u.test(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  element._setPref('ignoreRenames', true)
  const settled = async () => {
    for (let i = 0; i < 200 && /Hiding renamed names…/u.test(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
    return renderText(element.render())
  }
  const shown = await settled()
  assert.match(shown, /var X = 1;/u, 'renamed names hidden')
  assert.match(shown, /\.checked=false\s+accessible-label=Hide whitespace changes/u)
  assert.match(shown, /accessible-label=Hide renamed names[^]*accessible-label=Hide whitespace changes[^]*aria-label="Pretty-print"[^]*aria-label="Diff layout"/u,
    'renamed names, then whitespace, then pretty-print, then the layout')
  const asked = [renameDiffs.length, renameStreams.length]
  element._setPref('ignoreWhitespace', true)
  const hidden = await settled()
  assert.deepEqual([renameDiffs.length, renameStreams.length], asked, 'the server\'s diff hid them already: none asked for again')
  assert.match(hidden, /Only whitespace and renamed names changed in this file\./u)
  assert.match(hidden, /\.checked=true\s+accessible-label=Hide whitespace changes/u, 'still there to turn off')
})

test('hidden whitespace changes are how much whitespace a line has alone: blanks put between other characters, or taken from there, show', t => {
  const files = [{ 'src/run.js': 'exec("rm -rf /tmp/x")\n', 'src/ret.js': 'function f(x) {\n  return x\n}\n', 'src/indent.js': 'if (a) {\n  b()\n}\n' },
    { 'src/run.js': 'exec("rm -rf / tmp/x")\n', 'src/ret.js': 'function f(x) {\n  returnx\n}\n', 'src/indent.js': 'if (a) {\n    b()\n}\n' }]
  const element = view('src/run.js', files)
  element._setPref('ignoreWhitespace', true)
  t.after(() => element._setPref('ignoreWhitespace', false))
  for (const path of ['src/run.js', 'src/ret.js']) {
    const markup = renderText(view(path, files).render())
    assert.match(markup, /class=diff-row del[^]*class=diff-row add/u, `${path}: its change shows`)
    assert.doesNotMatch(markup, /Only whitespace changed|accessible-label=Hide whitespace changes/u, `${path}: and nothing is hidden`)
  }
  const indent = renderText(view('src/indent.js', files).render())
  assert.match(indent, /Only whitespace changed in this file\./u, 'a line re-indented reads as unchanged')
  assert.match(indent, /\.checked=true accessible-label=Hide whitespace changes label=Whitespace @click=>/u, 'its switch named so, and no tooltip')
})

test('whitespace changes all show in a file whose whitespace may mean something, hiding them not offered there', async t => {
  const files = [{ 'tools/gen.py': 'if a:\n    b()\n', 'tools/same.py': 'a = 1\n' }, { 'tools/gen.py': 'if a:\n        b()\n', 'tools/same.py': 'a = 2\n' }]
  const off = renderText(view('tools/gen.py', files).render())
  assert.match(off, /class=diff-row del[^]*class=diff-row add/u)
  assert.doesNotMatch(off, /accessible-label=Hide whitespace changes/u, 'not offered: it may hide none here')
  const element = view('tools/gen.py', files)
  element._setPref('ignoreWhitespace', true)
  t.after(() => element._setPref('ignoreWhitespace', false))
  const on = renderText(element.render())
  assert.match(on, /class=diff-row del[^]*class=diff-row add/u, 'its re-indented line shows while whitespace changes are hidden')
  assert.doesNotMatch(on, /Only whitespace changed/u)
  assert.doesNotMatch(on, /accessible-label=Hide whitespace changes|Whitespace changes are shown/u, 'not offered, nor said: plain to see')
  assert.doesNotMatch(renderText(view('tools/same.py', files).render()), /accessible-label=Hide whitespace changes/u, 'nor told where hiding would hide none')
  const script = [{ 'bin/gen': '#!/usr/bin/env python3\nif a:\n    b()\n' }, { 'bin/gen': '#!/usr/bin/env python3\nif a:\n        b()\n' }]
  const gen = renderText(view('bin/gen', script).render())
  assert.doesNotMatch(gen, /accessible-label=Hide whitespace changes/u, 'an extensionless script alike, unless its #! line names Node or a shell')
  assert.match(gen, /class=diff-row del[^]*class=diff-row add/u)
  const node = [{ 'bin/run': '#!/usr/bin/env node\nif (a) {\n  b()\n}\n' }, { 'bin/run': '#!/usr/bin/env node\nif (a) {\n    b()\n}\n' }]
  assert.match(renderText(view('bin/run', node).render()), /Only whitespace changed in this file\./u, 'one whose #! line names Node hides them')
  const { combinedDiffRows } = await import('../ui/view/bundle-compare-all.js')
  const code = view(null, files)
  const all = new (customElements.get('bundle-compare-all'))()
  for (const name of ['base', 'other', 'files', 'baseName', 'otherName']) all[name] = code[name]
  all.models = combinedDiffRows(code.base, code.other, code.files).models
  all.willUpdate(new Map([['base'], ['other'], ['files']]))
  const sections = Object.fromEntries([...renderText(all.render()).matchAll(/<section class="bundle-compare-all-file" aria-label=([^\s>]+) data-path=[^\s>]+>([^]*?)<\/section>/gu)].map(m => [m[1], m[2]]))
  assert.doesNotMatch(sections['tools/gen.py'], /Whitespace changes are shown|accessible-label=Hide whitespace changes/u, 'nor in the Diff view')
  assert.match(sections['tools/gen.py'], /class=bundle-compare-diff-table/u)
})

test('in a stasis bundle, whether whitespace may be hidden is told by the format it records for the file, over its name', t => {
  const reindent = ['if (a) {\n  b()\n}\n', 'if (a) {\n    b()\n}\n']
  const files = [{ 'CMakeLists.txt': reindent[0], 'src/data.js': reindent[0] }, { 'CMakeLists.txt': reindent[1], 'src/data.js': reindent[1] }]
  const formatted = path => {
    const element = view(path, files)
    for (const side of [element.base, element.other]) {
      side.bundle.formats.set('CMakeLists.txt', 'cmake')
      side.bundle.formats.set('src/data.js', 'resource')
    }
    return renderText(element.render())
  }
  const element = view('CMakeLists.txt', files)
  element._setPref('ignoreWhitespace', true)
  t.after(() => element._setPref('ignoreWhitespace', false))
  assert.match(formatted('CMakeLists.txt'), /Only whitespace changed in this file\./u, 'CMake, which a .txt name alone would not say')
  const data = formatted('src/data.js')
  assert.match(data, /class=diff-row del[^]*class=diff-row add/u, 'a .js name carried as a resource shows its whitespace changes')
  assert.doesNotMatch(data, /accessible-label=Hide whitespace changes/u, 'not offered for it')
  assert.match(renderText(view('src/data.js', files).render()), /Only whitespace changed in this file\./u, 'by its name, where the bundle records no format')
})

test('a file whose bytes are the same, its record in the stasis bundle changed, is listed, saying how', () => {
  const same = { 'src/data.js': 'export const data = 1\n', 'bin/run': 'echo run\n', 'src/main.js': 'export default 1\n', 'src/asset.js': 'export {}\n' }
  const recorded = path => {
    const element = view(path, [same, same])
    const { base, other } = element
    base.bundle.formats.set('src/data.js', 'resource')
    base.bundle.formats.set('src/asset.js', 'resource')
    other.bundle.formats.set('src/data.js', 'module')
    other.bundle.executable.add('bin/run')
    other.bundle.entries.add('src/main.js')
    element.files = computeBundleDiff(bundleFilesAsMap(base), bundleFilesAsMap(other), file => /^node_modules\/[^/]+/u.exec(file)?.[0] ?? '__own__', undefined,
      [bundleFileMeta(base), bundleFileMeta(other)]).files
    element.willUpdate(new Map([['files']]))
    return renderText(element.render())
  }
  const data = recorded('src/data.js')
  const marks = fileMarks(data)
  for (const path of ['src/data.js', 'bin/run', 'src/main.js', 'src/asset.js']) assert.deepEqual(marks[path], ['changed'], `${path}: listed as changed`)
  assert.match(data, /bundle-compare-code-meta"?>resource → module</u, 'in its head, with no tooltip')
  assert.match(data, /The contents are the same\. The bundle loads it as module, as resource before, carried as data before, run as code now\./u)
  assert.match(data, /bundle-code-tree-link[^]*?bundle-compare-code-meta"?>format<\/span>\s*<span class="bundle-compare-code-line-counts unchanged" aria-label="No line changes">=/u,
    'and its tree row, its lines the same')
  assert.match(recorded('bin/run'), /The contents are the same\. It is now executable\.[^]*/u)
  assert.match(recorded('bin/run'), /bundle-compare-code-meta"?>\+x</u)
  assert.match(recorded('src/main.js'), /bundle-compare-code-meta"?>new entry</u)
  assert.match(recorded('src/main.js'), /It is now an entry point of the bundle\./u)
  // A resource whose format is dropped: stasis runs a file with none as code.
  const dropped = recorded('src/asset.js')
  assert.match(dropped, /bundle-compare-code-meta"?>resource → none</u)
  assert.match(dropped, /The contents are the same\. The bundle records no format for it now, resource before, carried as data before, run as code now\./u)
})

test('a large file whose bytes are the same, its record changed, says so without asking to diff it', async () => {
  const { combinedDiffRows } = await import('../ui/view/bundle-compare-all.js')
  const big = { 'src/big.js': 'x\n'.repeat(60_000) }
  const element = view('src/big.js', [big, big])
  const { base, other } = element
  base.bundle.formats.set('src/big.js', 'resource')
  other.bundle.formats.set('src/big.js', 'module')
  element.files = computeBundleDiff(bundleFilesAsMap(base), bundleFilesAsMap(other), () => '__own__', undefined, [bundleFileMeta(base), bundleFileMeta(other)]).files
  element.willUpdate(new Map([['files']]))
  const markup = renderText(element.render())
  assert.match(markup, /The contents are the same\. The bundle loads it as module, as resource before, carried as data before, run as code now\./u)
  assert.doesNotMatch(markup, /This diff is large/u)
  assert.ok(Number.isFinite(combinedDiffRows(base, other, element.files).rows), 'and the one list is not too large for it')
})

test('Previous and Next file step through the files in the order the file menu lists them, filtered or not', () => {
  const files = ['a.js', 'a/b.js', 'Z.js', 'src/z/y.js', 'src/b.js', 'lib/x/y/z.js']
  const element = view(null, [Object.fromEntries(files.map(path => [path, '1'])), Object.fromEntries(files.map(path => [path, '2']))])
  const menu = () => [...renderText(element.render()).matchAll(/<button type="button" class=bundle-code-tree-link[^]*?<\/button>/gu)]
    .map(([row]) => /bundle-code-tree-name[^>]*data-tooltip=([^\s>]+)>/u.exec(row)[1])
  const listed = menu()
  assert.deepEqual(element._order, listed)
  assert.deepEqual(listed.slice(0, 3), ['a/b.js', 'assets/logo.png', 'lib/x/y/z.js'], 'directories first, as the menu lists them')
  element._query = 'src/'
  const narrowed = menu()
  assert.deepEqual(element._order, narrowed, 'and as a search narrows it')
  assert.ok(narrowed.length > 0 && narrowed.length < listed.length, narrowed.join())
})

test('a specifier repointed under several conditions links and marks every line that imports it', () => {
  const source = "import pick from 'lodash/pick'\nexport const start = () => pick\nconst again = require('lodash/pick')\n"
  const side = (integrity, target) => ({ integrity, kind: 'stasis', bundle: new Bundle({
    modules: new Map([['.', { name: 'app', version: '1.0.0', files: { 'src/server.js': source } }]]),
    imports: new Map(['node, import', 'node, require'].map(conditions => [conditions, new Map([['src/server.js', new Map([['lodash/pick', target]])]])])),
  }) })
  const base = side('base', 'node_modules/lodash/pick.cjs'), other = side('other', 'node_modules/lodash/pick.js')
  const element = new CompareCode()
  Object.assign(element, { base, other, path: 'src/server.js',
    files: computeBundleDiff(bundleFilesAsMap(base), bundleFilesAsMap(other), () => '__own__').files,
    resolutions: computeResolutionDiff(bundleCompareResolutions(base), bundleCompareResolutions(other)).changed })
  element.willUpdate(new Map([['base'], ['other'], ['files'], ['resolutions']]))
  const markup = renderText(element.render())
  const panel = markup.slice(0, markup.indexOf('aria-label="Source"'))
  assert.equal([...panel.matchAll(/aria-label=Go to line 1 @click/gu)].length, 2, 'each condition set links the first import')
  assert.equal([...panel.matchAll(/aria-label=Go to line 3 @click/gu)].length, 2, 'and the second')
  const marked = [...markup.matchAll(/class=diff-row ctx is-import role="row" data-line=(\d+)>/gu)].map(m => m[1])
  assert.deepEqual(marked, ['1', '3'])
})

test('a file the two hold alike whose imports resolve on one side alone lists them, (none) on the other, its R counting each kind', () => {
  const source = "import pick from 'lodash/pick'\nimport { a } from './a.js'\nimport 'polyfill'\n"
  const side = (integrity, specifiers) => ({ integrity, kind: 'stasis', bundle: new Bundle({
    modules: new Map([['.', { name: 'app', version: '1.0.0', files: { 'src/server.js': source, 'src/a.js': 'export const a = 1\n' } }]]),
    imports: new Map([['node, import', new Map([['src/server.js', new Map(specifiers)]])]]),
  }) })
  const base = side('base-alone', [['lodash/pick', 'node_modules/lodash/pick.cjs'], ['polyfill', 'node_modules/polyfill/index.js']])
  const other = side('other-alone', [['lodash/pick', 'node_modules/lodash/pick.js'], ['./a.js', 'src/a.js']])
  const resolutions = resolutionRows(computeResolutionDiff(bundleCompareResolutions(base), bundleCompareResolutions(other), new Map(), new Map(), null, () => true))
  const { render } = compareOf(base, other, { resolutions })
  const markup = render('src/server.js')
  assert.deepEqual(fileMarks(markup), { 'src/server.js': ['repointed'] }, 'listed, though its contents are the same')
  assert.match(markup, /data-tooltip=Import resolutions: 1 removed, 1 added, 1 repointed>R</u)
  assert.match(markup, /aria-label=Import resolutions>\s*<h4>Import resolutions <b>3<\/b><\/h4>/u)
  assert.match(markup, /<code[^>]*>polyfill<\/code>[^]*?Before<\/span><code[^>]*>node_modules\/polyfill\/index\.js<\/code>[^]*?After<\/span><code class="is-none">\(none\)<\/code>/u)
  assert.match(markup, /<code[^>]*>\.\/a\.js<\/code>[^]*?Before<\/span><code class="is-none">\(none\)<\/code>[^]*?After<\/span><code[^>]*>src\/a\.js<\/code>/u)
  const marked = [...markup.matchAll(/class=diff-row ctx is-import role="row" data-line=(\d+)>/gu)].map(m => m[1])
  assert.deepEqual(marked, ['1', '2', '3'], 'each importing line marked')
})

test('an importer only one bundle carries is highlighted under that bundle', () => {
  const element = view()
  assert.equal(element._textSide('src/legacy.js'), element.base)
  assert.equal(element._textSide('src/features/search.js'), element.other)
  assert.equal(element._textSide('src/api.js'), element.other)
})

// Each file row's line counts, from the tree's markup: what sits between its
// name and its letter, its spans' classes kept (`class=del empty` is unseen).
const rowCounts = markup => Object.fromEntries([...markup.matchAll(/<button type="button" class=bundle-code-tree-link[^]*?<\/button>/gu)].map(([row]) => [
  /bundle-code-tree-name[^>]*data-tooltip=([^\s>]+)>/u.exec(row)[1],
  /class="bundle-compare-code-line-counts[^]*?(?=<span class=(?:"|)bundle-compare-code-letter)/u.exec(row)?.[0].replaceAll(/\s+/gu, ' ').trim() ?? null]))

// Its rows, unified: each line drawn, `[kind, number, code]`, its new side's number, else its old side's, and each run of types set aside, `['types', what it says]`.
const drawnRows = markup => [...markup.matchAll(/<div class="diff-row diff-types" role="row">\s*<span>([^<]*)<\/span>|<div class=(?:"|)diff-row ([^"]*?)(?:"|) role="row"[^]*?<span class="diff-num">(\d*)<\/span><span class="diff-num">(\d*)<\/span><span class="diff-sign">.<\/span><span class=(?:"|)diff-code[^>]*>([^<]*)<\/span>/gu)]
  .map(([, types, kind, old, number, code]) => (types ? ['types', types] : [kind.trim(), number || old, code]))

// The row a search hit picked in a file's new side is taken to.
const soughtRow = (element, path, line, query) => {
  element._sought = { path, side: 'b', line, at: 0, query }
  const markup = renderText(element.render())
  return markup.slice(markup.indexOf('aria-label="Diff"')).split('role="row"').slice(1)[element._soughtRow?.index]
}

test('the tree counts each file\'s lines added and removed before its letter, an added file\'s −0 unseen', () => {
  const renamed = [{ 'src/util.js': 'export const u = 1\nexport const v = 2\n', 'src/same.js': 'x\n' },
    { 'lib/util.ts': 'export const u: number = 1\nexport const v = 2\n', 'lib/same.js': 'x\n' }]
  const counts = rowCounts(renderText(view(null, renamed).render()))
  assert.match(counts['src/api.js'], /class=add>\+1<\/span> <span class=del>−1<\/span>/u, 'modified')
  assert.match(counts['src/features/search.js'], /class=add>\+1<\/span> <span class=del empty>−0<\/span>/u, 'added: its −0 keeps its room unseen')
  assert.match(counts['src/legacy.js'], /class=add>\+0<\/span> <span class=del>−1<\/span>/u, 'removed')
  assert.match(counts['lib/util.ts'], /class=add>\+1<\/span> <span class=del>−1<\/span>/u, 'renamed and modified, against its old contents')
  assert.match(counts['lib/same.js'], /unchanged" aria-label="No line changes">=/u, 'renamed as it was')
  assert.equal(counts['assets/logo.png'], null, 'not text')
  assert.equal(counts['src/server.js'], null, 'its imports repointed alone')
})

// Paints until `done` holds for the markup, or gives up.
async function paintUntil(element, done) {
  for (let i = 0; i < 200 && !done(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  return renderText(element.render())
}

test('the tree counts each file as its diff draws it, pretty-printed: `≈` where printing sets every change aside, the counts as published told', async t => {
  t.after(() => { state.bundleSourcePretty = false })
  const element = view('src/number.js', [{ 'src/ended.js': unended, 'src/number.js': 'export const n = 1\n' }, { 'src/ended.js': ended, 'src/number.js': 'export const n = 2\n' }])
  element.base.managedId = 'b61'
  element.other.managedId = 'b62'
  pretty.set('b61:src/ended.js', ended)
  pretty.set('b62:src/ended.js', ended)
  pretty.set('b61:src/number.js', 'export const n = 1;\n')
  pretty.set('b62:src/number.js', 'export const n = 2;\n')
  assert.match(rowCounts(renderText(element.render()))['src/ended.js'], /class=add>\+6<\/span> <span class=del>−6<\/span>/u, 'as published while off')
  state.bundleSourcePretty = 'indented'
  const counts = rowCounts(await paintUntil(element, markup => /≈/u.test(rowCounts(markup)['src/ended.js'] ?? '')))
  assert.match(counts['src/ended.js'], /unchanged" aria-label=No line changes with Pretty-print data-tooltip=No line changes with Pretty-print As published: \+6 −6>≈/u,
    'its copies the same, though the file is not drawn')
  assert.match(counts['src/number.js'], /class=add>\+1<\/span> <span class=del>−1<\/span>/u, 'printing changes nothing here: as published, no tooltip')
  assert.doesNotMatch(counts['src/number.js'], /data-tooltip=[^\s>]/u)
})

test('the tree counts a file with whitespace changes hidden where its diff hides them: `≈` for those alone, else what is left', t => {
  t.after(() => { element._setPref('ignoreWhitespace', false) })
  const element = view('src/api.js', [{ 'src/spaced.js': 'a()\n  b()\n', 'src/mixed.js': 'a()\n  b()\n' }, { 'src/spaced.js': 'a()\n    b()\n', 'src/mixed.js': 'a()\n    b()\nc()\n' }])
  element._setPref('ignoreWhitespace', true)
  const counts = rowCounts(renderText(element.render()))
  assert.match(counts['src/spaced.js'], /aria-label=No line changes with Hide whitespace changes data-tooltip=No line changes with Hide whitespace changes As published: \+1 −1>≈/u)
  assert.match(counts['src/mixed.js'], /data-tooltip=With Hide whitespace changes As published: \+2 −1> <span class=add>\+1<\/span> <span class=del>−0<\/span>/u, 'the line added alone')
})

// Two sides of a file too large for the tree to count while it draws (over
// 20,000 lines between them), every tenth line changed.
const largeSides = (line = i => `export const v${i} = ${i}\n`) => [Array.from({ length: 12_000 }, (_, i) => line(i)).join(''),
  Array.from({ length: 12_000 }, (_, i) => line(i % 10 === 0 ? `${i}x` : i)).join('')]

test('the tree counts a file too large to count while it draws as its diff drew it, once drawn, and keeps it', t => {
  t.after(() => { element._setPref('ignoreWhitespace', false) })
  const [before, after] = largeSides()
  const element = view('src/api.js', [{ 'src/big.js': before }, { 'src/big.js': after }])
  assert.equal(rowCounts(renderText(element.render()))['src/big.js'], null, 'none till its diff is drawn')
  element.path = 'src/big.js'
  const drawn = renderText(element.render())
  assert.match(/<header class="bundle-code-main-bar bundle-compare-code-bar">([^]*?)<\/header>/u.exec(drawn)[1], /class="add">\+1,200<\/span><span class="del">−1,200<\/span>/u)
  assert.match(rowCounts(drawn)['src/big.js'], /^class="bundle-compare-code-line-counts" aria-label=1200 added, 1200 removed lines data-tooltip=> <span class=add>\+1,200<\/span> <span class=del>−1,200<\/span>/u,
    'as its head counts them, in the same render')
  element.path = 'src/api.js'
  assert.match(rowCounts(renderText(element.render()))['src/big.js'], /\+1,200[^]*−1,200/u, 'kept once another file is drawn')
  element._setPref('ignoreWhitespace', true)
  assert.equal(rowCounts(renderText(element.render()))['src/big.js'], null, 'none under settings it was not drawn with, not counted anew')
  element.path = 'src/big.js'
  assert.match(rowCounts(renderText(element.render()))['src/big.js'], /data-tooltip=With Hide whitespace changes> <span class=add>\+1,200<\/span>/u,
    'drawn again under them: what they set aside said, its counts as published unknown')
})

test('the Diff view\'s tree counts each file it draws, however large', async () => {
  await import('../ui/view/bundle-compare-all.js')
  const [before, after] = largeSides()
  const code = view(null, [{ 'src/big.js': before }, { 'src/big.js': after }])
  const all = new (customElements.get('bundle-compare-all'))()
  for (const name of ['base', 'other', 'files', 'baseName', 'otherName']) all[name] = code[name]
  all.willUpdate(new Map([['base'], ['other'], ['files']]))
  assert.match(rowCounts(renderText(all.render()))['src/big.js'], /<span class=add>\+1,200<\/span> <span class=del>−1,200<\/span>/u)
})

test('the tree marks `≈` a file too large to count whose changes in types alone are hidden, drawn or not', async t => {
  t.after(() => { element._setPref('ignoreTypes', false) })
  const [before, after] = largeSides(i => `export declare const v${i}: ${typeof i === 'string' ? 'string' : 'number'};\n`)
  const element = view('src/api.js', [{ 'types/big.d.ts': before }, { 'types/big.d.ts': after }])
  element.base.managedId = 'b81'
  element.other.managedId = 'b82'
  element.path = 'types/big.d.ts'
  await paintUntil(element, markup => /accessible-label=Hide type-only changes/u.test(markup))
  element.path = 'src/api.js'
  element._setPref('ignoreTypes', true)
  assert.match(rowCounts(renderText(element.render()))['types/big.d.ts'],
    /^class="bundle-compare-code-line-counts unchanged" aria-label=No line changes with Hide type-only changes data-tooltip=No line changes with Hide type-only changes>≈/u,
    'not drawn under them: its proof alone tells, its counts as published unknown')
  element.path = 'types/big.d.ts'
  assert.match(rowCounts(renderText(element.render()))['types/big.d.ts'], /unchanged[^]*>≈/u, 'drawn')
})

test('the tree keeps `=` for a file renamed as it was, whatever the settings', t => {
  t.after(() => { element._setPref('ignoreWhitespace', false) })
  const element = view(null, [{ 'src/same.js': 'x\n' }, { 'lib/same.js': 'x\n' }])
  element._setPref('ignoreWhitespace', true)
  assert.match(rowCounts(renderText(element.render()))['lib/same.js'], /unchanged" aria-label="No line changes">=/u)
})

test('the tree counts a minified file as its head does once the server\'s diff came, its renamed lines marked apart or hidden, though the file is not drawn', async t => {
  t.after(() => { state.bundleSourcePretty = false; element._setPref('ignoreRenames', false) })
  const element = view('src/api.js', [{ 'dist/tree.min.js': `var Y=1;function q(n){return Y+n}${'q(Y);'.repeat(250)}module.exports=q;\n` },
    { 'dist/tree.min.js': `var X=1;function Z(n){return X+n}${'Z(X);'.repeat(250)}Z(1);module.exports=Z;\n` }])
  element.base.managedId = 'b63'
  element.other.managedId = 'b64'
  pretty.set('b63:dist/tree.min.js', 'var Y = 1;\nfunction q(n) {\n  return Y + n;\n}\nq(Y);\nmodule.exports = q;\n')
  pretty.set('b64:dist/tree.min.js', 'var X = 1;\nfunction Z(n) {\n  return X + n;\n}\nZ(X);\nZ(1);\nmodule.exports = Z;\n')
  const [streams, alone] = [renameStreams.length, renameDiffs.length]
  state.bundleSourcePretty = 'indented'
  const marked = rowCounts(await paintUntil(element, markup => /marked/u.test(rowCounts(markup)['dist/tree.min.js'] ?? '')))
  assert.match(marked['dist/tree.min.js'], /data-tooltip=With Pretty-print ≈3 lines differing in renamed names alone, marked As published: \+1 −1> <span class=add>\+3<\/span> <span class=del>−2<\/span>/u,
    'the lines differing in renamed names alone counted apart')
  // As its head counts them, drawn.
  element.path = 'dist/tree.min.js'
  const head = /<header class="bundle-code-main-bar bundle-compare-code-bar">([^]*?)<\/header>/u.exec(await paintUntil(element, markup => /≈3/u.test(markup)))[1]
  assert.match(head, /class="add">\+3<\/span><span class="del">−2<\/span>[^]*≈3/u)
  element.path = 'src/api.js'
  element._setPref('ignoreRenames', true)
  const hidden = rowCounts(await paintUntil(element, markup => /Hide renamed names/u.test(rowCounts(markup)['dist/tree.min.js'] ?? '')))
  assert.match(hidden['dist/tree.min.js'], /data-tooltip=With Pretty-print, Hide renamed names As published: \+1 −1> <span class=add>\+1<\/span> <span class=del>−0<\/span>/u, 'what is new alone')
  for (let i = 0; i < 3; i++) renderText(element.render())
  assert.equal(renameStreams.length - streams, 1, 'its comparison\'s asked for once')
  assert.ok(renameDiffs.length - alone <= 1, 'and the file alone at most once, drawn')
})

test('the Diff view\'s pretty-print toggle lists the files it prints, counted past five', async t => {
  t.after(() => { state.bundleSourcePretty = false })
  await import('../ui/view/bundle-compare-all.js')
  const files = count => Array.from({ length: count }, (_, i) => `dist/p${i}.min.js`)
  const tooltip = async (paths, ids) => {
    const code = view(null, [Object.fromEntries(paths.map(path => [path, `var Y=1;${'q(Y);'.repeat(250)}\n`])), Object.fromEntries(paths.map(path => [path, `var X=1;${'q(X);'.repeat(250)}\n`]))])
    ;[code.base.managedId, code.other.managedId] = ids
    for (const path of paths) {
      pretty.set(`${ids[0]}:${path}`, 'var Y = 1;\nq(Y);\n')
      pretty.set(`${ids[1]}:${path}`, 'var X = 1;\nq(X);\n')
    }
    const all = new (customElements.get('bundle-compare-all'))()
    for (const name of ['base', 'other', 'files', 'baseName', 'otherName']) all[name] = code[name]
    all.willUpdate(new Map([['base'], ['other'], ['files']]))
    for (const path of paths) await untilPrinted(all, path)
    return /aria-label="Pretty-print"\s+data-tooltip=([^>]*?)\s*@click/u.exec(renderText(all.render()))?.[1]
  }
  assert.equal(await tooltip(files(2), ['b65', 'b66']), 'Pretty-print\nAffects files:\ndist/p0.min.js\ndist/p1.min.js', 'up to five listed')
  assert.equal(await tooltip(files(6), ['b67', 'b68']), 'Pretty-print\nAffects files: 6', 'more counted')
})

test('a long tree counts its lines a little at a time, so it paints at once and fills in', t => {
  const all = rowCounts(renderText(view().render()))
  const element = view()
  // Every count outlasts the budget.
  let now = 0
  t.mock.method(performance, 'now', () => (now += 40))
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const update = t.mock.method(element, 'requestUpdate', () => {})
  renderText(element.render())
  assert.equal(element._counted.size, 1, 'the first file is counted, then the budget is spent')
  t.mock.timers.tick(0)
  assert.equal(update.mock.callCount(), 1, 'another render is asked for, once')
  for (let i = 0; i < 20; i++) renderText(element.render())
  assert.deepEqual(rowCounts(renderText(element.render())), all, 'filled in, as counted at once')
  element._counted.clear()
  renderText(element.render())
  element.disconnectedCallback()
  t.mock.timers.tick(0)
  assert.equal(update.mock.callCount(), 1, 'no delayed rendering after leaving the viewer')
  renderText(element.render())
  t.mock.timers.tick(0)
  assert.equal(update.mock.callCount(), 2, 'a reused viewer resumes counting')
})

test('a renamed file lists once at its new path, diffed against its old one; a pure rename says so', () => {
  const renamed = [{ 'src/util.js': 'export const u = 1\nexport const v = 2\n' }, { 'lib/util.ts': 'export const u: number = 1\nexport const v = 2\n' }]
  const markup = renderText(view(null, renamed).render())
  const marks = fileMarks(markup)
  assert.deepEqual(marks['lib/util.ts'], ['renamed'])
  assert.equal(marks['src/util.js'], undefined, 'not also removed')
  assert.match(markup, /class=bundle-compare-code-letter renamed\s+data-tooltip=Renamed and modified from src\/util\.js>→</u)
  assert.match(markup, />util\.ts<\/span>\s*<span class="bundle-compare-code-oldname"[^>]*>← src\/util\.js</u, 'the tree shows the old name too')
  const diff = renderText(view('lib/util.ts', renamed).render())
  assert.match(diff, /bundle-compare-code-pill renamed>Renamed/u)
  assert.match(diff, /data-tooltip=src\/util\.js → lib\/util\.ts>\{<span class="bundle-compare-rename-from">src\/util\.js<\/span> → <span class="bundle-compare-rename-to">lib\/util\.ts<\/span>\}</u,
    'the old part red, the new green')
  assert.match(diff, /class="add">\+1<\/span><span class="del">−1/u, 'the old contents are the before side')
  const pure = renderText(view('lib/same.js', [{ 'src/same.js': 'x\n' }, { 'lib/same.js': 'x\n' }]).render())
  assert.match(pure, /Renamed without changes\./u)
  assert.match(pure, /class=bundle-compare-code-letter renamed pure\s+data-tooltip=Renamed from src\/same\.js>→</u, 'a pure rename reads blue')
  assert.match(pure, /class=bundle-compare-code-pill renamed pure>Renamed/u)
  const ext = renderText(view(null, [{ 'src/a.js': 'x\n' }, { 'src/a.ts': 'x\n' }]).render())
  assert.match(ext, />a\.ts<\/span>\s*<span class="bundle-compare-code-oldname"[^>]*>← a\.js</u, 'the old name, whole')
  const bar = renderText(view('src/a.ts', [{ 'src/a.js': 'x\n' }, { 'src/a.ts': 'x\n' }]).render())
  assert.match(bar, />src\/a\{<span class="bundle-compare-rename-from">\.js<\/span> → <span class="bundle-compare-rename-to">\.ts<\/span>\}</u,
    'the bar narrows an extension change to the extension')
})

test('a renamed file modified too shows under Modified as well as Renamed; a pure rename under Renamed alone', () => {
  const both = [{ 'src/util.js': 'a\n', 'src/same.js': 'x\n' }, { 'lib/util.js': 'b\n', 'lib/same.js': 'x\n' }]
  const shown = (...hidden) => {
    const element = view(null, both)
    for (const kind of hidden) element._toggleKind(kind)
    return Object.keys(fileMarks(renderText(element.render()))).filter(path => path.startsWith('lib/'))
  }
  assert.deepEqual(shown('renamed'), ['lib/util.js'])
  assert.deepEqual(shown('changed'), ['lib/same.js', 'lib/util.js'])
  assert.deepEqual(shown('changed', 'renamed'), [])
})

test('a file holding part of one that keeps the rest lists as copied from it, diffed against it, and under Modified too', () => {
  const fns = from => Array.from({ length: 12 }, (_, i) => `export function f${from + i}() {\n  return ${from + i}\n}\n`).join('')
  const copied = [{ 'src/all.js': fns(0) + fns(12) }, { 'src/all.js': fns(12), 'src/part.js': fns(0) }]
  const markup = renderText(view(null, copied).render())
  const marks = fileMarks(markup)
  assert.deepEqual([marks['src/part.js'], marks['src/all.js']], [['copied'], ['changed']])
  assert.match(markup, /class=bundle-compare-code-letter copied\s+data-tooltip=Copied and modified from src\/all\.js>C</u)
  assert.match(markup, />part\.js<\/span>\s*<span class="bundle-compare-code-oldname"[^>]*data-tooltip=Copied from src\/all\.js>← all\.js</u)
  const diff = renderText(view('src/part.js', copied).render())
  assert.match(diff, /bundle-compare-code-pill copied>Copied/u)
  assert.match(diff, /class="add">\+0<\/span><span class="del">−36/u, 'the rest of what it came from removed')
  const shown = (...hidden) => {
    const element = view(null, copied)
    for (const kind of hidden) element._toggleKind(kind)
    return Object.keys(fileMarks(renderText(element.render()))).filter(path => path === 'src/all.js' || path === 'src/part.js')
  }
  assert.deepEqual([shown('copied'), shown('changed'), shown('changed', 'copied')], [['src/all.js', 'src/part.js'], ['src/part.js'], []])
  const pure = renderText(view('src/two.js', [{ 'src/one.js': fns(0) + fns(12) }, { 'src/one.js': fns(12), 'src/two.js': fns(0) + fns(12) }]).render())
  assert.match(pure, /Copied without changes\./u)
  assert.match(pure, /class=bundle-compare-code-pill copied pure>Copied/u)
})

test('a renamed file whose contents are the same but whose import was repointed reads as its source, its import marked', () => {
  const source = "import pick from 'lodash/pick'\nexport const start = () => pick\n"
  const side = (integrity, parent, target) => ({ integrity, kind: 'stasis', bundle: new Bundle({
    modules: new Map([['.', { name: 'app', version: '1.0.0', files: { [parent]: source } }]]),
    imports: new Map([['node, import', new Map([[parent, new Map([['lodash/pick', target]])]])]]),
  }) })
  const base = side('base', 'src/server.js', 'node_modules/lodash/pick.cjs'), other = side('other', 'lib/server.js', 'node_modules/lodash/pick.js')
  const files = computeBundleDiff(bundleFilesAsMap(base), bundleFilesAsMap(other), () => '__own__').files
  const element = new CompareCode()
  Object.assign(element, { base, other, path: 'lib/server.js', files,
    resolutions: computeResolutionDiff(bundleCompareResolutions(base), bundleCompareResolutions(other),
      new Map(files.changed.map(row => [row.basePath, row.path]))).changed })
  element.willUpdate(new Map([['base'], ['other'], ['files'], ['resolutions']]))
  const markup = renderText(element.render())
  assert.deepEqual(fileMarks(markup)['lib/server.js'], ['repointed', 'renamed'])
  assert.doesNotMatch(markup, /Renamed without changes/u)
  assert.match(markup, /class=diff-row ctx is-import role="row" data-line=1>/u)
  assert.doesNotMatch(markup, /Unified<\/button>/u, 'no diff layout to choose')
})

test('a renamed file whose contents are the same, its import repointed and its record changed, says how its record changed, in Code and in the one list', async () => {
  const { combinedDiffRows } = await import('../ui/view/bundle-compare-all.js')
  const source = "import pick from 'lodash/pick'\nexport const start = () => pick\n"
  const side = (integrity, parent, target, format) => ({ integrity, kind: 'stasis', bundle: new Bundle({
    modules: new Map([['.', { name: 'app', version: '1.0.0', files: { [parent]: source } }]]),
    imports: new Map([['node, import', new Map([[parent, new Map([['lodash/pick', target]])]])]]), formats: new Map([[parent, format]]),
  }) })
  const base = side('base', 'src/server.js', 'node_modules/lodash/pick.cjs', 'resource'), other = side('other', 'lib/server.js', 'node_modules/lodash/pick.js', 'module')
  const files = computeBundleDiff(bundleFilesAsMap(base), bundleFilesAsMap(other), () => '__own__', undefined, [bundleFileMeta(base), bundleFileMeta(other)]).files
  const shared = { base, other, files, baseName: 'a', otherName: 'b',
    resolutions: computeResolutionDiff(bundleCompareResolutions(base), bundleCompareResolutions(other), new Map(files.changed.map(row => [row.basePath, row.path]))).changed }
  const said = /Renamed, its contents the same\. The bundle loads it as module, as resource before, carried as data before, run as code now\./u
  const element = Object.assign(new CompareCode(), shared, { path: 'lib/server.js' })
  element.willUpdate(new Map([['base'], ['other'], ['files'], ['resolutions']]))
  const markup = renderText(element.render())
  assert.match(markup, said)
  assert.match(markup, /Repointed import/u, 'its import listed too')
  const all = Object.assign(new (customElements.get('bundle-compare-all'))(), shared)
  all.models = combinedDiffRows(base, other, files).models
  all.willUpdate(new Map([['base'], ['other'], ['files'], ['resolutions']]))
  const list = renderText(all.render())
  assert.match(list, said, 'in the one list')
  assert.match(list, /Repointed import/u)
})

test('the Diff view lists every changed file\'s diff in one list, in its rail\'s order, and counts the rows it would show', async () => {
  const { COMBINED_DIFF_MAX, combinedDiffRows } = await import('../ui/view/bundle-compare-all.js')
  const CompareAll = customElements.get('bundle-compare-all')
  const code = view()
  const all = new CompareAll()
  for (const name of ['base', 'other', 'files', 'baseName', 'otherName']) all[name] = code[name]
  const counted = combinedDiffRows(code.base, code.other, code.files)
  all.models = counted.models
  all.willUpdate(new Map([['base'], ['other'], ['files']]))
  const markup = renderText(all.render())
  const heads = [...markup.matchAll(/<section class="bundle-compare-all-file" aria-label=([^\s>]+) data-path=\1>/gu)].map(m => m[1])
  assert.deepEqual(heads, ['assets/logo.png', 'node_modules/left-pad/index.js', 'node_modules/zod/index.js', 'src/features/search.js', 'src/api.js', 'src/legacy.js'],
    'every added, removed and changed file, as the rail lists them; a repointed importer has no text that changed')
  const rail = [...markup.matchAll(/<button type="button" class=bundle-code-tree-link[^]*?<\/button>/gu)].map(([row]) => /bundle-code-tree-name[^>]*data-tooltip=([^\s>]+)>/u.exec(row)[1])
  assert.deepEqual(rail, heads, 'the rail lists them beside the list')
  assert.match(markup, /6 files changed/u)
  assert.doesNotMatch(markup, /accessible-label=Hide renamed names/u, 'its JavaScript files, an author\'s names in them, offer no renamed names hidden')
  assert.match(markup, /Binary file changed/u)
  assert.equal([...markup.matchAll(/class=bundle-compare-diff-table/gu)].length, 5, 'a diff for every text file')
  assert.ok(counted.rows > heads.length && counted.rows < COMBINED_DIFF_MAX)
  assert.deepEqual([...counted.models.keys()].toSorted(), heads.filter(path => path !== 'assets/logo.png').toSorted(), 'the line models found counting')
  // Counted only until it passes the limit; two rows a file at least, so too
  // many files for it are told without a diff.
  const capped = combinedDiffRows(code.base, code.other, code.files, { max: 13 })
  assert.ok(capped.rows >= 13 && Number.isFinite(capped.rows), `${capped.rows}`)
  assert.equal(combinedDiffRows(code.base, code.other, code.files, { max: 12 }).rows, Infinity)
})

test('a diff shows control characters as boxes, and a CRLF\'s CR only where it is what changed', () => {
  const before = 'const a = 1\r\nconst b = "\u001B"\r\nconst c = 3\r\n'
  const after = 'const a = 1\nconst b = "\u001B"\r\nconst c = 4\r\n'
  const markup = renderText(view('src/eol.js', [{ 'src/eol.js': before }, { 'src/eol.js': after }]).render())
  const rows = Object.groupBy([...markup.matchAll(/<div class="?diff-row (\w+)[^]*?<\/div>/gu)], ([, kind]) => kind)
  const boxes = row => [...row[0].matchAll(/class="code-control" data-tooltip=[^>]*>(\w+)</gu)].map(m => m[1])
  assert.deepEqual(rows.del.map(boxes), [['CR'], []], 'the CR a line lost shows, not the one both sides end a line with')
  assert.deepEqual(rows.add.map(boxes), [[], []])
  assert.deepEqual(rows.ctx.map(boxes), [['ESC']])
})

test('a rename diff that failed for a reason that may pass is asked for again when renamed names are hidden again', async t => {
  t.after(() => { state.bundleSourcePretty = false; element._setPref('ignoreRenames', false) })
  const element = view('dist/busy.min.js', [{ 'dist/busy.min.js': `var Y=1;${'q(Y);'.repeat(250)}\n` }, { 'dist/busy.min.js': `var X=1;${'q(X);'.repeat(250)}\n` }])
  element.base.managedId = 'b9'
  element.other.managedId = 'b10'
  pretty.set('b9:dist/busy.min.js', 'var Y = 1;\nq(Y);\nmodule.exports = Y;\n')
  pretty.set('b10:dist/busy.min.js', 'var X = 1;\nq(X);\nmodule.exports = X;\n')
  state.bundleSourcePretty = 'indented'
  for (let i = 0; i < 200 && /is-loading/u.test(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  const settle = async () => { for (let i = 0; i < 200 && /Hiding renamed names…/u.test(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) }) }
  pretty.set('b9:dist/busy.min.js', Object.assign(new Error('Too many files are being compared. Try again shortly.'), { status: 429 }))
  element._setPref('ignoreRenames', true)
  await settle()
  assert.match(renderText(element.render()), /Couldn't hide renamed names: Too many files are being compared/u)
  pretty.set('b9:dist/busy.min.js', 'var Y = 1;\nq(Y);\nmodule.exports = Y;\n')
  assert.match(renderText(element.render()), /Couldn't hide renamed names/u, 'kept while shown, not asked for on every paint')
  element._setPref('ignoreRenames', false)
  element._setPref('ignoreRenames', true)
  await settle()
  const shown = renderText(element.render())
  assert.doesNotMatch(shown, /Couldn't hide renamed names/u)
  assert.match(shown, /Only renamed names changed in this file\./u)
})

test('a diff the server answers for other files than those asked about, or of other copies than those drawn, shows the names, and is asked for again', async t => {
  t.after(() => { state.bundleSourcePretty = false; element._setPref('ignoreRenames', false); misanswered.clear() })
  const element = view('dist/told.min.js', [{ 'dist/told.min.js': `var Y=1;${'q(Y);'.repeat(250)}f(1);\n` }, { 'dist/told.min.js': `var X=1;${'q(X);'.repeat(250)}f(2);\n` }])
  element.base.managedId = 'b11'
  element.other.managedId = 'b12'
  pretty.set('b11:dist/told.min.js', 'var Y = 1;\nq(Y);\nf(1);\n')
  pretty.set('b12:dist/told.min.js', 'var X = 1;\nq(X);\nf(2);\n')
  // The server's answers held till it answers wrongly: what the first paints
  // ask for, the comparison's and the file's alone, is answered so too, not
  // rightly first.
  let release
  flying.held = new Promise(resolve => { release = resolve })
  t.after(() => { release(); flying.held = null })
  state.bundleSourcePretty = 'indented'
  for (let i = 0; i < 200 && /is-loading/u.test(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  const settle = async () => { for (let i = 0; i < 200 && /Hiding renamed names…/u.test(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) }) }
  // The answer of another file's diff, or of another copy of this one: drawn, either might hide a change.
  for (const told of ['b11', 'b11:copy']) {
    misanswered.add(told)
    flying.held = null
    release()
    element._setPref('ignoreRenames', true)
    await settle()
    assert.match(renderText(element.render()), /Couldn't hide renamed names: The server's diff doesn't match this file as shown\./u, told)
    misanswered.clear()
    element._setPref('ignoreRenames', false)
  }
  element._setPref('ignoreRenames', true)
  await settle()
  const shown = renderText(element.render())
  assert.doesNotMatch(shown, /Couldn't hide renamed names/u)
  assert.match(shown, /diff-row add/u, 'the change shown')
  assert.doesNotMatch(shown, /Only renamed names changed/u)
})

// A comparison's answer for a file, read while the file is asked for alone
// (as a view drawing it alone asks, the Diff view's waiting for the
// comparison's), leaves it to that newer ask: taken in its place, the
// comparison's would stand, of other copies than those drawn, and the ask's
// own answer, of the copies drawn, be dropped as asked for no longer.
test('a comparison\'s diff of a file asked for alone while it was read leaves the file to that ask', async t => {
  t.after(() => { state.bundleSourcePretty = false; element._setPref('ignoreRenames', false); misanswered.clear() })
  const element = view('dist/late.min.js', [{ 'dist/late.min.js': `var Y=1;${'q(Y);'.repeat(250)}f(1);\n` }, { 'dist/late.min.js': `var X=1;${'q(X);'.repeat(250)}f(2);\n` }])
  element.base.managedId = 'b31'
  element.other.managedId = 'b32'
  pretty.set('b31:dist/late.min.js', 'var Y = 1;\nq(Y);\nf(1);\n')
  pretty.set('b32:dist/late.min.js', 'var X = 1;\nq(X);\nf(2);\n')
  // Both files' hashes as their bundles record them, read at once, but the
  // base's first read once `gate` is set, which waits for it.
  const [hash, otherHash] = await Promise.all([element.base, element.other].map(side => computeFileHash(bundleFilesAsMap(side).get('dist/late.min.js'))))
  element.other.fileHashes = new Map([['dist/late.min.js', otherHash]])
  let gate = null, gated = false
  element.base.fileHashes = new class extends Map {
    get(path) {
      if (path !== 'dist/late.min.js') return super.get(path)
      if (!gate) return hash
      const held = gate
      gate = null
      gated = true
      return held.then(() => hash)
    }
  }()
  const paint = () => renderText(element.render())
  const until = async done => { for (let i = 0; i < 400 && !done(); i++) await new Promise(resolve => { setTimeout(resolve, 5) }) }
  const asked = () => renameDiffs.filter(({ id }) => id === 'b31').length
  // The comparison's answer, of another copy, read while the file is not
  // asked for alone: drawn as the Diff view draws it, waiting for that.
  let release
  flying.held = new Promise(resolve => { release = resolve })
  t.after(() => { release(); flying.held = null })
  misanswered.add('b31:copy')
  element._renamesAlone = false
  element._setPref('ignoreRenames', true)
  state.bundleSourcePretty = 'indented'
  await until(() => !/is-loading/u.test(paint()) && renameStreams.some(({ id }) => id === 'b31'))
  let open
  gate = new Promise(resolve => { open = resolve })
  flying.held = null
  release()
  await until(() => gated)
  assert.ok(gated, 'the comparison\'s answer read, its hash waited for')
  assert.equal(asked(), 0)
  // Meanwhile drawn alone, the file asked for alone, of the copies drawn,
  // its answer held while the comparison's is read on.
  misanswered.clear()
  flying.held = new Promise(resolve => { release = resolve })
  element._renamesAlone = true
  assert.match(paint(), /Hiding renamed names…/u)
  await until(() => asked() === 1)
  assert.equal(asked(), 1, 'asked for alone')
  // Its hashes recorded, the comparison's answer is read on within a turn.
  open()
  await new Promise(resolve => { setTimeout(resolve, 0) })
  flying.held = null
  release()
  await until(() => !/Hiding renamed names…/u.test(paint()))
  const shown = paint()
  assert.doesNotMatch(shown, /Couldn't hide renamed names/u, 'the newer ask answers it')
  assert.match(shown, /diff-row add/u, 'the change shown')
})

test('pretty-printed, a minified file marks its renamed lines unasked, the plain diff drawn till the server answers, Hide renamed names offered once it finds some', async t => {
  t.after(() => { state.bundleSourcePretty = false; element._setPref('ignoreRenames', false); misanswered.clear() })
  const element = view('dist/marked.min.js', [{ 'dist/marked.min.js': `var Y=function(){};${'q(Y);'.repeat(250)}module.exports=1;\n` }, { 'dist/marked.min.js': `var X=function(){};${'q(X);'.repeat(250)}module.exports=2;\n` }])
  element.base.managedId = 'b19'
  element.other.managedId = 'b20'
  pretty.set('b19:dist/marked.min.js', 'var Y = function () {};\nq(Y);\nh();\nmodule.exports = 1;\n')
  pretty.set('b20:dist/marked.min.js', 'var X = function () {};\nq(X);\nh();\nmodule.exports = 2;\n')
  state.bundleSourcePretty = 'indented'
  for (let i = 0; i < 200 && /is-loading/u.test(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  const coming = renderText(element.render())
  assert.match(coming, /aria-label="Diff"/u, 'the plain diff drawn while the server works')
  assert.doesNotMatch(coming, /Marking renamed lines…|Hiding renamed names…|diff-row del renamed|accessible-label=Hide renamed names/u, 'nothing marked, and nothing offered, yet')
  for (let i = 0; i < 200 && !/diff-row del renamed/u.test(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  const marked = renderText(element.render())
  assert.match(marked, /diff-row del renamed/u, 'its renamed lines marked, unasked')
  assert.match(marked, /≈2/u, 'and counted apart')
  assert.match(marked, /class="add">\+1<\/span><span class="del">−1/u, 'what changed besides, counted')
  assert.match(marked, /\.checked=false accessible-label=Hide renamed names/u, 'Hide renamed names offered: the server found some')
  assert.doesNotMatch(marked, /aria-label="Mark renamed lines"/u)
  element._setPref('ignoreRenames', true)
  for (let i = 0; i < 200 && /Hiding renamed names…/u.test(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  const hidden = renderText(element.render())
  assert.doesNotMatch(hidden, /diff-row del renamed/u, 'hidden where asked')
  assert.match(hidden, /\.checked=true accessible-label=Hide renamed names/u)
})

test('a minified file whose rename diff failed for a reason that may pass is asked again a while after, and marked then', async t => {
  const now = Date.now
  t.after(() => { Date.now = now; state.bundleSourcePretty = false; misanswered.clear() })
  const element = view('dist/later.min.js', [{ 'dist/later.min.js': `var Y=function(){};${'q(Y);'.repeat(250)}module.exports=1;\n` }, { 'dist/later.min.js': `var X=function(){};${'q(X);'.repeat(250)}module.exports=2;\n` }])
  element.base.managedId = 'b23'
  element.other.managedId = 'b24'
  const copy = 'var Y = function () {};\nq(Y);\nh();\nmodule.exports = 1;\n'
  pretty.set('b23:dist/later.min.js', copy)
  pretty.set('b24:dist/later.min.js', 'var X = function () {};\nq(X);\nh();\nmodule.exports = 2;\n')
  state.bundleSourcePretty = 'indented'
  for (let i = 0; i < 200 && /is-loading/u.test(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  pretty.set('b23:dist/later.min.js', Object.assign(new Error('The server is busy.'), { status: 503 }))
  const state_ = () => element._fileState('dist/later.min.js', element._entries.get('dist/later.min.js'))
  for (let i = 0; i < 200 && state_().changes?.status !== 'error'; i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  assert.equal(state_().changes.status, 'error')
  const failed = renderText(element.render())
  assert.match(failed, /aria-label="Diff"/u, 'the plain diff drawn')
  assert.doesNotMatch(failed, /diff-row del renamed|Couldn't hide/u)
  pretty.set('b23:dist/later.min.js', copy)
  const asked = renameDiffs.length
  renderText(element.render())
  assert.equal(renameDiffs.length, asked, 'not asked again at once')
  Date.now = () => now() + 6_000
  for (let i = 0; i < 200 && !/diff-row del renamed/u.test(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  assert.equal(renameDiffs.length, asked + 1, 'asked again once due')
  assert.match(renderText(element.render()), /diff-row del renamed/u, 'and marked then')
})

test('a minified file whose rename diff was worked out from other copies than those drawn is asked again a while after, and marked then', async t => {
  const now = Date.now
  t.after(() => { Date.now = now; state.bundleSourcePretty = false; misanswered.clear() })
  const element = view('dist/recopied.min.js', [{ 'dist/recopied.min.js': `var Y=function(){};${'q(Y);'.repeat(250)}module.exports=1;\n` }, { 'dist/recopied.min.js': `var X=function(){};${'q(X);'.repeat(250)}module.exports=2;\n` }])
  element.base.managedId = 'b25'
  element.other.managedId = 'b26'
  pretty.set('b25:dist/recopied.min.js', 'var Y = function () {};\nq(Y);\nh();\nmodule.exports = 1;\n')
  pretty.set('b26:dist/recopied.min.js', 'var X = function () {};\nq(X);\nh();\nmodule.exports = 2;\n')
  misanswered.add('b25:copy')
  state.bundleSourcePretty = 'indented'
  const changes = () => element._fileState('dist/recopied.min.js', element._entries.get('dist/recopied.min.js')).changes
  for (let i = 0; i < 200 && changes()?.status !== 'error'; i++) {
    renderText(element.render())
    await new Promise(resolve => { setTimeout(resolve, 5) })
  }
  assert.equal(changes().status, 'error', 'told as a mismatch')
  assert.doesNotMatch(renderText(element.render()), /diff-row del renamed/u, 'the plain diff drawn')
  // Answered so again once due: it waits twice as long, not as a first failure.
  Date.now = () => now() + 6_000
  for (let i = 0; i < 200 && changes()?.tries !== 2; i++) {
    renderText(element.render())
    await new Promise(resolve => { setTimeout(resolve, 5) })
  }
  assert.equal(changes().tries, 2, 'a second failure in a row')
  assert.ok(changes().until - Date.now() > 5_000, 'waiting longer than after a first failure')
  misanswered.clear()
  const asked = renameDiffs.length
  Date.now = () => now() + 17_000
  for (let i = 0; i < 200 && !/diff-row del renamed/u.test(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  assert.equal(renameDiffs.length, asked + 1, 'asked again once due')
  assert.match(renderText(element.render()), /diff-row del renamed/u, 'and marked then')
})

test('a rename diff that failed for a reason that may pass paints the view opened since once due, the one it failed for gone', async t => {
  const now = Date.now, wait = globalThis.setTimeout
  // The retry's timer kept, to be fired once it is due: the rename diff's, not
  // those of copies earlier tests still ask for.
  const timers = []
  globalThis.setTimeout = (fn, ms, ...rest) => (ms >= 5_000 && new Error().stack.includes('/rename-diff.js') ? (timers.push(fn), {}) : wait(fn, ms, ...rest))
  t.after(() => { Date.now = now; globalThis.setTimeout = wait; state.bundleSourcePretty = false })
  const files = [{ 'dist/reopened.min.js': `var Y=function(){};${'q(Y);'.repeat(250)}module.exports=1;\n` }, { 'dist/reopened.min.js': `var X=function(){};${'q(X);'.repeat(250)}module.exports=2;\n` }]
  // A view of the file, of the bundles another view has where given: theirs
  // alone, so that no other file's copy is asked for.
  const opened = (as = null) => {
    const { element } = compareOf(as?.base ?? version('reopened-a', files[0]), as?.other ?? version('reopened-b', files[1]))
    element.path = 'dist/reopened.min.js'
    element.base.managedId = 'b35'
    element.other.managedId = 'b36'
    return element
  }
  const copy = 'var Y = function () {};\nq(Y);\nh();\nmodule.exports = 1;\n'
  pretty.set('b35:dist/reopened.min.js', copy)
  pretty.set('b36:dist/reopened.min.js', 'var X = function () {};\nq(X);\nh();\nmodule.exports = 2;\n')
  state.bundleSourcePretty = 'indented'
  // The view it failed for, in no page.
  const gone = opened()
  for (let i = 0; i < 200 && /is-loading/u.test(renderText(gone.render())); i++) await new Promise(resolve => { wait(resolve, 5) })
  pretty.set('b35:dist/reopened.min.js', Object.assign(new Error('The server is busy.'), { status: 503 }))
  const status = element => element._fileState('dist/reopened.min.js', element._entries.get('dist/reopened.min.js')).changes?.status
  for (let i = 0; i < 200 && status(gone) !== 'error'; i++) await new Promise(resolve => { wait(resolve, 5) })
  assert.equal(status(gone), 'error')
  assert.equal(timers.length, 1, 'its retry timed')
  // The same file opened again before it is due, shown.
  const shown = opened(gone)
  Object.defineProperty(shown, 'isConnected', { value: true, configurable: true })
  let painted = 0
  shown.requestUpdate = () => { painted++ }
  assert.doesNotMatch(renderText(shown.render()), /diff-row del renamed/u, 'the plain diff drawn')
  pretty.set('b35:dist/reopened.min.js', copy)
  const asked = renameDiffs.length
  Date.now = () => now() + 6_000
  timers.shift()()
  assert.equal(painted, 1, 'painted again once due')
  for (let i = 0; i < 200 && !/diff-row del renamed/u.test(renderText(shown.render())); i++) await new Promise(resolve => { wait(resolve, 5) })
  assert.equal(renameDiffs.length, asked + 1, 'asked again then')
  assert.match(renderText(shown.render()), /diff-row del renamed/u, 'and marked')
})

test('a file\'s line model is found again where its texts, or the blocks or marks the server gave, differ: never drawn for other lines', () => {
  const element = view()
  const first = element._model('k', 'a\nb\n', 'a\nc\n')
  assert.equal(element._model('k', 'a\nb\n', 'a\nc\n'), first, 'kept for the same texts')
  // A copy printed again: its own lines drawn, not those of the copy before.
  const reprinted = element._model('k', 'a\nb\n', 'a\nd\n')
  assert.deepEqual(reprinted.b, ['a', 'd'])
  // Another diff of the same texts: its own marks drawn.
  const marks = [{ a0: 1, a1: 2, b0: 1, b1: 2 }]
  const marked = element._model('k', 'a\nb\n', 'a\nd\n', { marks })
  assert.notEqual(marked, reprinted, 'found again with the marks given')
  assert.equal(element._model('k', 'a\nb\n', 'a\nd\n', { marks }), marked, 'kept for the same marks')
  assert.notEqual(element._model('k', 'a\nb\n', 'a\nd\n', { marks: [...marks] }), marked, 'found again for another diff\'s')
  // What diff -b would hide, likewise: found for the texts asked about.
  assert.equal(element._whitespaceHidden('k', '  a\n', '  a\n').hides, false)
  assert.equal(element._whitespaceHidden('k', '  a\n', '    a\n').hides, true, 'found again for other texts')
})

test('a file shows from its top once it is newly shown, another comparison\'s of the same path too, and stays as scrolled otherwise', () => {
  const element = view('src/api.js'), pane = { scrollTop: 0 }
  // What updated() does once it's drawn, its pane stood in for.
  element.querySelector = selector => selector === '.bundle-compare-diff' ? pane : null
  element.querySelectorAll = () => []
  const scrolled = () => { pane.scrollTop = 900; element.render(); element.updated(); return pane.scrollTop }
  assert.equal(scrolled(), 0)
  assert.equal(scrolled(), 900, 'drawn again')
  element.files = { ...element.files }
  element.willUpdate(new Map([['files']]))
  assert.equal(scrolled(), 900, 'its comparison listed again')
  const next = view('src/api.js')
  for (const name of ['base', 'other', 'files']) element[name] = next[name]
  element.willUpdate(new Map([['base'], ['other'], ['files']]))
  assert.equal(scrolled(), 0, 'the next comparison\'s')
  assert.equal(scrolled(), 900)
  element.path = 'src/server.js'
  element.willUpdate(new Map([['path']]))
  assert.equal(scrolled(), 0, 'another file')
})

test('a side is colored as the text it shows: one printed again under the same name is colored anew, never drawn as the one before', async t => {
  highlighting.markup = code => code.split('\n').map(line => `<b>${line}</b>`).join('\n')
  t.after(() => { highlighting.markup = null })
  const element = view()
  const colored = async text => {
    for (let i = 0; i < 100 && element._highlighted(element.other, 'dist/colored.js', text, 'pretty') === null; i++) await new Promise(resolve => { setTimeout(resolve, 1) })
    return element._highlighted(element.other, 'dist/colored.js', text, 'pretty')
  }
  assert.deepEqual(await colored('var a = 1;\nf(a);\n'), ['<b>var a = 1;</b>', '<b>f(a);</b>', '<b></b>'])
  assert.equal(element._highlighted(element.other, 'dist/colored.js', 'var b = 2;\ng(b);\n', 'pretty'), null, 'not the lines of the copy before')
  assert.deepEqual(await colored('var b = 2;\ng(b);\n'), ['<b>var b = 2;</b>', '<b>g(b);</b>', '<b></b>'], 'its own, once colored')
})

test('every view waiting for a side to be colored is painted again once it is, the one that asked first gone or not', async t => {
  highlighting.markup = code => code
  t.after(() => { highlighting.markup = null })
  const element = view(), painted = []
  const viewers = ['gone', 'shown', 'beside'].map(name => {
    const asking = new CompareCode()
    Object.defineProperty(asking, 'isConnected', { value: name !== 'gone' })
    asking.requestUpdate = () => { painted.push(name) }
    return asking
  })
  const ask = asking => asking._highlighted(element.other, 'dist/waited.js', 'var a = 1;\n')
  assert.deepEqual([...viewers, viewers[1]].map(ask), [null, null, null, null])
  for (let i = 0; i < 100 && ask(element) === null; i++) await new Promise(resolve => { setTimeout(resolve, 1) })
  assert.deepEqual(painted, ['shown', 'beside'], 'each once')
})

test('a view gone is not painted again as a rename diff it asked for comes, so asks for none again', async t => {
  t.after(() => { state.bundleSourcePretty = false })
  const element = view('dist/gone.min.js', [{ 'dist/gone.min.js': `var Y=function(){};${'q(Y);'.repeat(250)}module.exports=1;\n` }, { 'dist/gone.min.js': `var X=function(){};${'q(X);'.repeat(250)}module.exports=2;\n` }])
  element.base.managedId = 'b31'
  element.other.managedId = 'b32'
  pretty.set('b31:dist/gone.min.js', 'var Y = function () {};\nq(Y);\nh();\nmodule.exports = 1;\n')
  pretty.set('b32:dist/gone.min.js', 'var X = function () {};\nq(X);\nh();\nmodule.exports = 2;\n')
  state.bundleSourcePretty = 'indented'
  for (let i = 0; i < 200 && /is-loading/u.test(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  let painted = 0
  element.requestUpdate = () => { painted++ }
  const changes = () => element._fileState('dist/gone.min.js', element._entries.get('dist/gone.min.js')).changes?.status
  for (let i = 0; i < 200 && changes() !== 'ready'; i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  assert.equal(changes(), 'ready')
  assert.equal(painted, 0, 'not painted again: it is in no page')
  element._repaint()
  Object.defineProperty(element, 'isConnected', { value: true, configurable: true })
  element._repaint()
  assert.equal(painted, 1, 'painted again where shown')
})

// The server holds its blocks to taking the old side it gave to the new (rename-diff.ts); the viewer holds
// them so again before drawing them, so that a diff that doesn't is never drawn, as it would hide a change.
test('a diff with renamed names hidden whose blocks don\'t take its old side to the new is not drawn, saying so', async t => {
  t.after(() => { state.bundleSourcePretty = false; element._setPref('ignoreRenames', false); unheld.clear() })
  const element = view('dist/held.min.js', [{ 'dist/held.min.js': `var Y=function(){};${'q(Y);'.repeat(250)}module.exports=1;\n` }, { 'dist/held.min.js': `var X=function(){};${'q(X);'.repeat(250)}module.exports=2;\n` }])
  element.base.managedId = 'b41'
  element.other.managedId = 'b42'
  unheld.add('b41')
  pretty.set('b41:dist/held.min.js', 'var Y = function () {};\nq(Y);\nmodule.exports = 1;\n')
  pretty.set('b42:dist/held.min.js', 'var X = function () {};\nq(X);\nmodule.exports = 2;\n')
  state.bundleSourcePretty = 'indented'
  for (let i = 0; i < 200 && /is-loading/u.test(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  element._setPref('ignoreRenames', true)
  for (let i = 0; i < 200 && /Hiding renamed names…/u.test(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  const shown = renderText(element.render())
  assert.match(shown, /Couldn't hide renamed names: The server's diff doesn't take this file's old side to its new one as shown\./u)
  assert.doesNotMatch(shown, /Only renamed names changed/u, 'no diff it claims drawn')
})

test('names a file reads leave its renamed names hidden, saying what a rename may change, and offer them marked', async t => {
  t.after(() => { state.bundleSourcePretty = false; element._setPref('ignoreRenames', false); misanswered.clear() })
  const element = view('dist/named.min.js', [{ 'dist/named.min.js': `var Y=function(){};${'q(Y);'.repeat(250)}f(Y.name);\n` }, { 'dist/named.min.js': `var X=function(){};${'q(X);'.repeat(250)}f(X.name);\n` }])
  element.base.managedId = 'b13'
  element.other.managedId = 'b14'
  // Three lines differing in names alone, one between them unchanged, and a number changed.
  pretty.set('b13:dist/named.min.js', 'var Y = function () {};\nq(Y);\nf(Y.name);\nh();\ng(1);\nmodule.exports = 1;\n')
  pretty.set('b14:dist/named.min.js', 'var X = function () {};\nq(X);\nf(X.name);\nh();\ng(2);\nmodule.exports = 1;\n')
  state.bundleSourcePretty = 'indented'
  for (let i = 0; i < 200 && /is-loading/u.test(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  const settle = async () => { for (let i = 0; i < 200 && /(?:Hiding renamed names|Marking renamed lines)…/u.test(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) }) }
  element._setPref('ignoreRenames', true)
  await settle()
  const read = renderText(element.render())
  assert.match(read, /Renamed names are hidden, though the file reads \.name, which a rename may change\. <button type="button" @click=>Show them marked<\/button>/u)
  assert.doesNotMatch(read, /diff-row del renamed/u, 'its renamed names hidden')
  assert.match(read, /class="add">\+1<\/span><span class="del">−1/u, 'what changed besides, shown')
  assert.doesNotMatch(read, /aria-label="Mark renamed lines"/u, 'no toggle of its own: shown, renamed names are marked')
  element._setPref('ignoreRenames', false)
  await settle()
  const marked = renderText(element.render())
  assert.match(marked, /var <mark class="diff-word">Y<\/mark> = function/u, 'the old side as it is, marked')
  assert.match(marked, /diff-row del renamed/u)
  assert.match(marked, /≈3/u, 'the renamed lines counted apart')
  assert.doesNotMatch(marked, /Renamed names are hidden, though/u, 'no note where they are marked')
  assert.match(marked, /\.checked=false accessible-label=Hide renamed names/u, 'Hide renamed names there to turn back on')
})

test('a file whose renamed names alone changed says what they may change where it reads a function\'s source', async t => {
  t.after(() => { state.bundleSourcePretty = false; element._setPref('ignoreRenames', false); misanswered.clear() })
  const element = view('dist/same.min.js', [{ 'dist/same.min.js': `var Y=1;${'q(Y);'.repeat(250)}f(Y.toString());module.exports=1;\n` }, { 'dist/same.min.js': `var X=1;${'q(X);'.repeat(250)}f(X.toString());module.exports=1;\n` }])
  element.base.managedId = 'b17'
  element.other.managedId = 'b18'
  pretty.set('b17:dist/same.min.js', 'var Y = 1;\nq(Y);\nf(Y.toString());\nmodule.exports = 1;\n')
  pretty.set('b18:dist/same.min.js', 'var X = 1;\nq(X);\nf(X.toString());\nmodule.exports = 1;\n')
  state.bundleSourcePretty = 'indented'
  for (let i = 0; i < 200 && /is-loading/u.test(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  element._setPref('ignoreRenames', true)
  for (let i = 0; i < 200 && /Hiding renamed names…/u.test(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  const shown = renderText(element.render())
  assert.match(shown, /Only renamed names changed in this file\.<\/p>\s*<p>Renamed names are hidden, though the file reads \.toString, which a rename may change\.<\/p>/u)
  assert.match(shown, />Show renamed names<\/button>/u)
  assert.doesNotMatch(shown, />Mark renamed lines<\/button>/u)
})

// A script whose top level a minifier renamed throughout has its top-level names taken as its own
// (@preventive/compare's `assumed`), which they are not where it runs as a classic script: there they are
// globals, and the new side's `$` stands over another script's. Hidden, that is said.
test('a rename taken as a script\'s own at its top level is said where renamed names are hidden', async t => {
  t.after(() => { state.bundleSourcePretty = false; element._setPref('ignoreRenames', false); misanswered.clear() })
  const names = 'abcdefghijklmnop'.split('')
  const declared = (list, laidOut) => list.map((name, i) => (laidOut ? `var ${name} = function (x) {\n  return x + ${i};\n};\n` : `var ${name}=function(x){return x+${i}};`)).join('')
  const renamed = names.map(name => (name === 'a' ? '$' : name))
  const element = view('dist/globals.min.js', [{ 'dist/globals.min.js': `${declared(names)}${'a(1);'.repeat(250)}\n` },
    { 'dist/globals.min.js': `${declared(renamed)}${'$(1);'.repeat(250)}\n` }])
  element.base.managedId = 'b19'
  element.other.managedId = 'b20'
  pretty.set('b19:dist/globals.min.js', `${declared(names, true)}a(1);\n`)
  pretty.set('b20:dist/globals.min.js', `${declared(renamed, true)}$(1);\n`)
  state.bundleSourcePretty = 'indented'
  for (let i = 0; i < 200 && /is-loading/u.test(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  element._setPref('ignoreRenames', true)
  for (let i = 0; i < 200 && /Hiding renamed names…/u.test(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  const shown = renderText(element.render())
  assert.match(shown, /Only renamed names changed in this file\.<\/p>\s*<p>Renamed names are hidden, though some are names at the top level of a script, taken as its own as a minifier renamed them all: run as a classic script, they are globals, which a rename may change\.<\/p>/u)
  element._setPref('ignoreRenames', false)
  for (let i = 0; i < 200 && /Marking renamed lines…/u.test(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  assert.doesNotMatch(renderText(element.render()), /taken as its own/u, 'no note where they are marked')
})

test('a file renamed from another type to JavaScript offers no renamed names hidden', async t => {
  t.after(() => { state.bundleSourcePretty = false })
  const minifiedLib = name => `var ${name}=1;${`q(${name});`.repeat(250)}module.exports=${name};\n`
  const element = view('dist/lib.min.js', [{ 'dist/lib.min.jsx': minifiedLib('Y') }, { 'dist/lib.min.js': minifiedLib('X') }])
  assert.equal(element._entries.get('dist/lib.min.js')?.basePath, 'dist/lib.min.jsx', 'a re-extensioned file')
  element.base.managedId = 'b11'
  element.other.managedId = 'b12'
  pretty.set('b11:dist/lib.min.jsx', 'var Y = 1;\nq(Y);\nmodule.exports = Y;\n')
  pretty.set('b12:dist/lib.min.js', 'var X = 1;\nq(X);\nmodule.exports = X;\n')
  state.bundleSourcePretty = 'indented'
  for (let i = 0; i < 200 && /is-loading/u.test(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  assert.doesNotMatch(renderText(element.render()), /Hide renamed names/u)
})

test('Hide renamed names, on, stays to be turned off in a minified file whose copies are coming or failed', async t => {
  t.after(() => { state.bundleSourcePretty = false; element._setPref('ignoreRenames', false) })
  const element = view('dist/unprinted.min.js', [{ 'dist/unprinted.min.js': `var Y=1;${'q(Y);'.repeat(250)}module.exports=1;\n` }, { 'dist/unprinted.min.js': `var X=1;${'q(X);'.repeat(250)}module.exports=2;\n` }])
  element.base.managedId = 'b39'
  element.other.managedId = 'b40'
  pretty.set('b39:dist/unprinted.min.js', Object.assign(new Error("This file couldn't be read as code."), { status: 422 }))
  pretty.set('b40:dist/unprinted.min.js', 'var X = 1;\nq(X);\nmodule.exports = 2;\n')
  element._setPref('ignoreRenames', true)
  state.bundleSourcePretty = 'indented'
  const toggle = /\.checked=true accessible-label=Hide renamed names/u
  const coming = renderText(element.render())
  assert.match(coming, /is-loading/u, 'its copies coming')
  assert.match(coming, toggle, 'there to be turned off while they come')
  for (let i = 0; i < 200 && /is-loading/u.test(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  const failed = renderText(element.render())
  assert.match(failed, /is-error/u, 'its copies failed')
  assert.match(failed, toggle, 'and once they failed')
  element._setPref('ignoreRenames', false)
  assert.doesNotMatch(renderText(element.render()), /Hide renamed names/u, 'not offered off: none of its lines marked')
})

test('a file whose names the server could not give the new side\'s says why, its renamed names shown', async t => {
  t.after(() => { state.bundleSourcePretty = false; element._setPref('ignoreRenames', false) })
  const element = view('dist/eval.min.js', [{ 'dist/eval.min.js': `var Y=1;eval("Y");${'q(Y);'.repeat(250)}\n` }, { 'dist/eval.min.js': `var X=1;eval("X");${'q(X);'.repeat(250)}\n` }])
  element.base.managedId = 'b7'
  element.other.managedId = 'b8'
  pretty.set('b7:dist/eval.min.js', 'var Y = 1;\neval("Y");\nq(Y);\n')
  pretty.set('b8:dist/eval.min.js', 'var X = 1;\neval("X");\nq(X);\n')
  state.bundleSourcePretty = 'indented'
  for (let i = 0; i < 200 && /is-loading/u.test(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  element._setPref('ignoreRenames', true)
  for (let i = 0; i < 200 && /Hiding renamed names…/u.test(renderText(element.render())); i++) await new Promise(resolve => { setTimeout(resolve, 5) })
  const shown = renderText(element.render())
  assert.match(shown, /Renamed names are shown: the file reads names by their spelling \(eval or with\)\./u)
  assert.match(shown, /class="add">\+3<\/span><span class="del">−3/u)
  assert.match(shown, /\.checked=true accessible-label=Hide renamed names/u, 'there to be turned off')
  element._setPref('ignoreRenames', false)
  const off = renderText(element.render())
  assert.doesNotMatch(off, /Hide renamed names|Renamed names are shown/u, 'neither, off: none of its lines marked')
})


test('review whole diff keeps actions outside the sticky file content', async () => {
  const { BundleCompareAll } = await import('../ui/view/bundle-compare-all.js')
  const code = view(), viewer = new BundleCompareAll()
  for (const name of ['base', 'other', 'files', 'baseName', 'otherName']) viewer[name] = code[name]
  viewer.extensions = { fileActions: () => 'REVIEW_ACTIONS', filterContent: false }
  viewer.willUpdate(new Map([['base'], ['other'], ['files']]))
  const markup = renderText(viewer.render())
  const sections = [...markup.matchAll(/<section class="bundle-compare-all-file" aria-label=([^\s>]+) data-path=[^\s>]+>([^]*?)<\/section>/gu)]
  assert.equal(sections.length, viewer._entries.size)
  for (const [, , body] of sections) {
    assert.match(body, /<div class="bundle-compare-file-content"><header class="bundle-code-main-bar bundle-compare-all-file-head">/u)
    assert.match(body, /<\/div>\s*REVIEW_ACTIONS\s*$/u, 'actions follow the wrapper that bounds the sticky header')
  }
})

test('review verdict decorations keep file icons and chips in both viewers', async () => {
  const { BundleCompareAll } = await import('../ui/view/bundle-compare-all.js')
  const source = view('added.js', [{}, { 'added.js': 'Function(input)\n' }])
  for (const Component of [CompareCode, BundleCompareAll]) {
    const viewer = Object.assign(new Component(), { base: source.base, other: source.other, files: source.files,
      extensions: { filePrefix: () => 'VERDICT' } })
    viewer.willUpdate(new Map([['files']]))
    const row = [...renderText(viewer.render()).matchAll(/<button type="button" class=bundle-code-tree-link[^]*?<\/button>/gu)]
      .map(([markup]) => markup).find(markup => markup.includes('data-tooltip=added.js>'))
    assert.match(row, /VERDICT<svg class="source-file-icon" data-file-type=js[^]*npm-runs-code/u)
  }
})

test('review filters affect the shared rail without changing file navigation or whole diff contents', async () => {
  const { BundleCompareAll } = await import('../ui/view/bundle-compare-all.js')
  const source = view('src/api.js')
  for (const Component of [CompareCode, BundleCompareAll]) {
    const element = new Component()
    for (const key of ['base', 'other', 'files', 'path']) element[key] = source[key]
    element.extensions = { fullPaths: true, filterContent: false, fileFilter: path => path !== 'src/api.js' }
    element.willUpdate(new Map([['files'], ['path']]))
    const unfiltered = element._railState().allOrder
    element._query = 'legacy'
    assert.deepEqual(element._railState().order, ['src/legacy.js'])
    const markup = renderText(element.render())
    assert.deepEqual(element._order, unfiltered)
    assert.equal(element._current, 'src/api.js')
    assert.match(markup, /export const a/u, 'the selected checked file remains visible')
    if (element instanceof BundleCompareAll) assert.equal((markup.match(/<section class="bundle-compare-all-file"/gu) ?? []).length, unfiltered.length)
  }
})

test('shared whole-diff scrolling updates selection without a scroll feedback loop or bypassing the save guard', async t => {
  const { BundleCompareAll } = await import('../ui/view/bundle-compare-all.js')
  const frames = [], previousFrame = globalThis.requestAnimationFrame
  globalThis.requestAnimationFrame = fn => { frames.push(fn); return frames.length }
  t.after(() => { if (previousFrame) globalThis.requestAnimationFrame = previousFrame; else delete globalThis.requestAnimationFrame })
  const selected = [], viewer = new BundleCompareAll()
  let blocked = false
  viewer.extensions = { canSelect: () => !blocked }
  viewer._order = ['a.js', 'b.js']; viewer._current = 'a.js'
  viewer.dispatchEvent = event => selected.push(event.detail.path)
  viewer.querySelector = () => ({ getBoundingClientRect: () => ({ top: 100, bottom: 500 }), querySelectorAll: () => [
    { dataset: { path: 'a.js' }, getBoundingClientRect: () => ({ top: -200, bottom: 90 }) },
    { dataset: { path: 'b.js' }, getBoundingClientRect: () => ({ top: 95, bottom: 600 }) },
  ] })
  viewer._spy(); frames.shift()()
  assert.deepEqual(selected, ['b.js'])
  viewer.path = 'b.js'; viewer.willUpdate(new Map([['path']]))
  assert.equal(viewer._goTo, undefined, 'the parent accepting a scroll selection must not scroll back to the file header')
  viewer._spy(); frames.shift()()
  assert.deepEqual(selected, ['b.js'], 'unchanged scroll selection does not reset the editor')
  blocked = true
  viewer._spy(); viewer._select('a.js')
  assert.equal(frames.length, 0)
  assert.deepEqual(selected, ['b.js'])
})

test('directories collapsed are closed again once the filter that opened them all is cleared, a file picked or not', async () => {
  const { BundleCompareAll } = await import('../ui/view/bundle-compare-all.js')
  // Each directory's `<details>` as drawn: its path, whether it is open, and what its toggle does.
  const directories = value => templates(value).filter(({ strings }) => strings.some(part => part.includes('@toggle=')))
    .map(({ values: [open, toggle, ...summary] }) => [/data-tooltip=([^\s>]+)>/u.exec(renderText(summary))[1], open.values[0], toggle])
  for (const [Viewer, path] of [[CompareCode, null], [CompareCode, 'src/features/search.js'], [BundleCompareAll, 'src/features/search.js']]) {
    const source = view(path, [{ 'lib/a.js': '1\n', 'other/b.js': '1\n' }, { 'lib/a.js': '2\n', 'other/b.js': '2\n' }]), viewer = new Viewer()
    for (const key of ['base', 'other', 'files', 'path']) viewer[key] = source[key]
    viewer.willUpdate(new Map([['files'], ['path']]))
    // As a browser draws each `<details>`, telling of every one that opens or closes, the filter's too.
    const drawn = new Map()
    const draw = () => {
      const shown = directories(viewer.render())
      viewer._goTo = null; viewer._shownPath = viewer._current
      const toggled = shown.filter(([dir, open]) => (drawn.get(dir) ?? false) !== open)
      for (const [dir, open] of toggled) drawn.set(dir, open)
      for (const [dir, , toggle] of toggled) toggle({ currentTarget: { open: drawn.get(dir) } })
      return Object.fromEntries(shown.map(([dir, open]) => [dir, open]))
    }
    draw()
    viewer._collapseAll(viewer._railState().tree)
    const collapsed = draw()
    assert.deepEqual([...new Set(Object.values(collapsed))], [false], Viewer.name)
    viewer._query = 'b.js'
    assert.deepEqual(draw(), { other: true })
    viewer._query = ''
    assert.deepEqual(draw(), collapsed, `${Viewer.name} at ${path}`)
  }
})

test('collapsing the review tree clears search and stays collapsed until a new file is selected', async () => {
  const { BundleCompareAll } = await import('../ui/view/bundle-compare-all.js')
  const source = view('src/api.js'), viewer = new BundleCompareAll()
  for (const key of ['base', 'other', 'files', 'path']) viewer[key] = source[key]
  viewer.extensions = { fullPaths: true, filterContent: false, collapseClearsSearch: true, treePageSize: 300 }
  viewer.willUpdate(new Map([['files'], ['path']]))
  viewer.render(); viewer._goTo = null; viewer._shownPath = viewer._current
  viewer._query = 'api'; viewer._treeLimit = 900
  viewer._collapseAll(viewer._railState().tree)
  viewer.render()
  assert.equal(viewer._query, '')
  assert.equal(viewer._treeLimit, 300)
  assert.equal(viewer._open.get('src'), false)
  viewer.dispatchEvent = () => {}
  viewer._select('src/features/search.js')
  viewer.render()
  assert.equal(viewer._open.get('src'), true)
  assert.equal(viewer._open.get('src/features'), true)
})

test('changes in types alone, as the server proves them, are hidden where asked: told as such, `≈` in the tree, offered only where there are any', async t => {
  t.after(() => { element._setPref('ignoreTypes', false) })
  const files = [{ 'types/api.d.ts': 'export interface A { a: string }\n', 'types/run.d.ts': 'export interface B {}\n', 'old/gone.d.ts': 'declare const g: number;\n' },
    { 'types/api.d.ts': 'export interface A { a: number }\n', 'types/run.d.ts': 'export interface B {}\nconsole.log(1);\n', 'types/added.d.ts': 'export type C = string;\n' }]
  const element = view('types/api.d.ts', files)
  element.base.managedId = 'b71'
  element.other.managedId = 'b72'
  const proofs = typeProofs.length
  const shown = await paintUntil(element, markup => /accessible-label=Hide type-only changes/u.test(markup))
  assert.match(shown, /\.checked=false accessible-label=Hide type-only changes/u, 'offered, once the server proved it')
  assert.match(shown, /\.checked=false accessible-label=Hide type-only changes label=Type-only @click=>/u, 'named, and no tooltip')
  assert.match(shown, /class=diff-row del/u, 'the change shown till it is pressed')
  element.path = 'types/run.d.ts'
  assert.doesNotMatch(renderText(element.render()), /Hide type-only changes/u, 'not where the change runs code')
  element.path = 'types/api.d.ts'
  element._setPref('ignoreTypes', true)
  const hidden = renderText(element.render())
  assert.match(hidden, /Only types changed in this file\./u)
  assert.doesNotMatch(hidden, /class=diff-row del/u)
  assert.match(hidden, /\.checked=true accessible-label=Hide type-only changes/u, 'still there to turn off')
  assert.doesNotMatch(/<header class="bundle-code-main-bar bundle-compare-code-bar">([^]*?)<\/header>/u.exec(hidden)[1], /class="add">/u, 'no lines counted in its head')
  const counts = rowCounts(hidden)
  for (const [path, published] of [['types/api.d.ts', '+1 −1'], ['types/added.d.ts', '+1 −0'], ['old/gone.d.ts', '+0 −1']]) {
    assert.match(counts[path], new RegExp(`unchanged[^]*data-tooltip=No line changes with Hide type-only changes As published: \\${published}>≈`, 'u'), `${path}: ≈`)
  }
  assert.match(counts['types/run.d.ts'], /class=add>\+1<\/span>/u, 'the one that runs code counted')
  element.path = 'types/run.d.ts'
  assert.match(renderText(element.render()), /class=diff-row add/u, 'and drawn')
  assert.equal(typeProofs.length - proofs, 1, 'asked for once, for the comparison')
})

// A zod schema's declarations, as tsc emits them: its import of zod, its
// types, and its source map pragma.
const zodDeclarations = `import { z } from 'zod';
export declare const UserSchema: z.ZodObject<{
    id: z.ZodString;
    name: z.ZodString;
}, "strip", z.ZodTypeAny, {
    id: string;
    name: string;
}, {
    id: string;
    name: string;
}>;
export type User = z.infer<typeof UserSchema>;
//# sourceMappingURL=user.d.ts.map
`

test('a declaration file that changed in types alone but for what runs shows, its type-only changes hidden, its imports alone, a row where its types stand', async t => {
  t.after(() => { element._setPref('ignoreTypes', false); prefs.layout = 'unified' })
  // Added, as a zod schema's; an import added beside its types changing; one
  // too large for the tree to count, likewise; a type-only import given an
  // inline type specifier, which loads its module, and one taken the other
  // way; and one whose types are as they were, an import added alone.
  const [big, bigger] = largeSides(i => `export declare const v${i}: ${typeof i === 'string' ? 'string' : 'number'};\n`)
  const files = [{ 'types/api.d.ts': 'import { z } from \'zod\';\nexport declare const A: z.ZodString;\n', 'types/index.d.ts': 'export * from \'./a\';\nexport type X = 1;\n',
    'types/big.d.ts': `import { z } from 'zod';\n${big}`, 'types/load.d.ts': 'import type { A } from \'./a\';\nexport declare const x: A;\n',
    'types/unload.d.ts': 'import { type A } from \'./a\';\nexport declare const x: A;\n' },
  { 'types/user.d.ts': zodDeclarations, 'types/api.d.ts': 'import { z } from \'zod\';\nimport { B } from \'./b\';\nexport declare const A: z.ZodNumber;\nexport declare const C: B;\n',
    'types/index.d.ts': 'export * from \'./a\';\nexport * from \'./b\';\nexport type X = 1;\n', 'types/big.d.ts': `import { z } from 'zod';\nimport { y } from 'y';\n${bigger}`,
    'types/load.d.ts': 'import { type A } from \'./a\';\nexport declare const x: A | null;\n', 'types/unload.d.ts': 'import type { A } from \'./a\';\nexport declare const x: A | null;\n' }]
  const element = view('types/user.d.ts', files)
  element.base.managedId = 'b91'
  element.other.managedId = 'b92'
  const shown = await paintUntil(element, markup => /accessible-label=Hide type-only changes/u.test(markup))
  assert.match(shown, /\.checked=false accessible-label=Hide type-only changes/u, 'offered, once the server proved it')
  assert.match(shown, /UserSchema: z\.ZodObject/u, 'its types shown till it is pressed')
  element._setPref('ignoreTypes', true)
  const added = renderText(element.render())
  assert.deepEqual(drawnRows(added), [['add', '1', "import { z } from 'zod';"], ['types', 'Only types here · lines 2–13']],
    'its import as added, numbered as in the file, its types a row saying so, with the comment naming its own map that ends it')
  assert.match(added, /Only types here · lines 2–13<\/span>\s*<button type="button" class="bundle-compare-code-action" @click=>Show type-only changes<\/button>/u, 'and how to show them')
  assert.match(/<header class="bundle-code-main-bar bundle-compare-code-bar">([^]*?)<\/header>/u.exec(added)[1], /<span class="add">\+1<\/span><span class="del">−0<\/span>/u, 'the lines that run counted in its head')
  assert.match(added, /\.checked=true accessible-label=Hide type-only changes/u, 'still there to turn off')
  const counts = rowCounts(added)
  assert.match(counts['types/user.d.ts'], /data-tooltip=With Hide type-only changes As published: \+13 −0>[^]*class=add>\+1<\/span>/u, 'counted in the tree as drawn')
  assert.match(counts['types/api.d.ts'], /data-tooltip=With Hide type-only changes As published: \+3 −1>[^]*class=add>\+1<\/span>/u)
  element.path = 'types/api.d.ts'
  assert.deepEqual(drawnRows(renderText(element.render())), [['ctx', '1', "import { z } from 'zod';"], ['add', '2', "import { B } from './b';"], ['types', 'Only types here · lines 3–4']],
    'its types where they stand on both sides, told as the new side numbers them')
  prefs.layout = 'split'
  assert.equal(renderText(element.render()).match(/<div class="diff-row diff-types" role="row">\s*<span>Only types here · lines 3–4<\/span>/gu)?.length, 1, 'split, across both sides')
  prefs.layout = 'unified'
  // A search hit picked in it is taken to its line where that is shown, else to the row standing for the types it is among.
  assert.match(soughtRow(element, 'types/api.d.ts', 1, 'e'), /<span class="diff-num">2<\/span><span class="diff-sign">\+<\/span>[^]*import \{ B \} from/u, 'a hit in a line that runs, at its line')
  assert.match(soughtRow(element, 'types/api.d.ts', 3, 'e'), /Only types here · lines 3–4/u, 'one among its types set aside, at the row that says so and how to show them')
  element._sought = element._soughtRow = null
  element.path = 'types/big.d.ts'
  const large = renderText(element.render())
  assert.deepEqual(drawnRows(large), [['ctx', '1', "import { z } from 'zod';"], ['add', '2', "import { y } from 'y';"], ['types', 'Only types here · lines 3–12002']], 'drawn at once, however large')
  assert.match(rowCounts(large)['types/big.d.ts'], /data-tooltip=With Hide type-only changes>[^]*class=add>\+1<\/span>/u, 'and counted in the tree, too large to count as published, as it drew')
  element.path = 'types/load.d.ts'
  const load = renderText(element.render())
  assert.deepEqual(drawnRows(load), [['add', '1', "import { type A } from './a';"], ['types', 'Only types here · line 2']], 'an inline type specifier loads its module: shown')
  assert.doesNotMatch(load, /import type \{ A \}/u, 'the type-only import it was, which loaded nothing, among types')
  element.path = 'types/unload.d.ts'
  assert.deepEqual(drawnRows(renderText(element.render())), [['del', '1', "import { type A } from './a';"], ['types', 'Only types here · lines 1–2']], 'and its load gone, shown')
  element.path = 'types/index.d.ts'
  const index = renderText(element.render())
  assert.doesNotMatch(index, /Only types here/u, 'nothing set aside where its types are as they were')
  assert.match(index, /class=diff-row add role="row"[^]*?<span class="diff-num">2<\/span><span class="diff-sign">\+<\/span><span class=diff-code>export \* from '\.\/b';/u, 'its diff drawn whole')
  assert.doesNotMatch(index, /accessible-label=Hide type-only changes/u, 'and not offered for it')
})

test('a declaration file pretty-printed folds by its printed copies\' lines that run, as the server kept them: hidden where those read alike', async t => {
  t.after(() => { element._setPref('ignoreTypes', false); state.bundleSourcePretty = false; prefs.layout = 'split' })
  prefs.layout = 'unified'
  const files = [{ 'types/x.d.ts': 'declare const x: { a: string };\nexport default x\n', 'types/y.d.ts': "import { a } from 'a'\ndeclare const y: A\nexport default y\n",
    'types/z.d.ts': 'declare const z: A\nexport default z\n', 'types/v.d.ts': 'declare const v: {a:string}\nexport default v\n',
    'types/u.d.ts': 'declare const u: {a:string}\nexport default u\n',
    'types/t.d.ts': "import { Q } from 'q'\nexport declare function t(options: Options<TData, TError>, client?: Client): Result<TData, TError>\nexport default t\n" },
  { 'types/x.d.ts': 'declare const x: { a: number };\nexport default x;\n', 'types/y.d.ts': "import { a } from 'a'\nimport { b } from 'b'\ndeclare const y: B\nexport default y;\n",
    'types/z.d.ts': 'declare const z: B\nexport default z;\n', 'types/v.d.ts': 'declare const v: { a: string };\nexport default v;\n',
    'types/u.d.ts': "import { b } from 'b'\ndeclare const u: { a: string };\nexport default u;\n",
    'types/t.d.ts': "import { Q } from 'q'\nexport declare function t(options: Opts<TData, TError>, client?: Clients): Results<TData, TError>\nexport default t;\n" }]
  const element = view('types/x.d.ts', files)
  element.base.managedId = 'b105'
  element.other.managedId = 'b106'
  printedCopies([['b105:types/x.d.ts', 'declare const x: { a: string };\nexport default x;\n', [[1, 2]]],
    ['b106:types/x.d.ts', 'declare const x: { a: number };\nexport default x;\n', [[1, 2]]],
    ['b105:types/y.d.ts', "import { a } from 'a';\ndeclare const y: A;\nexport default y;\n", [[0, 1], [2, 3]]],
    ['b106:types/y.d.ts', "import { a } from 'a';\nimport { b } from 'b';\ndeclare const y: B;\nexport default y;\n", [[0, 2], [3, 4]]],
    ['b105:types/v.d.ts', 'declare const v: { a: string };\nexport default v;\n', [[1, 2]]], ['b106:types/v.d.ts', 'declare const v: { a: string };\nexport default v;\n', [[1, 2]]],
    ['b105:types/u.d.ts', 'declare const u: { a: string };\nexport default u;\n', [[1, 2]]],
    ['b106:types/u.d.ts', "import { b } from 'b';\ndeclare const u: { a: string };\nexport default u;\n", [[0, 1], [2, 3]]],
    ['b105:types/t.d.ts', "import { Q } from 'q';\nexport declare function t(\n  options: Options<TData, TError>,\n  client?: Client,\n): Result<TData, TError>;\nexport default t;\n", [[0, 1], [5, 6]]],
    ['b106:types/t.d.ts', "import { Q } from 'q';\nexport declare function t(\n  options: Opts<TData, TError>,\n  client?: Clients,\n): Results<TData, TError>;\nexport default t;\n", [[0, 1], [5, 6]]]])
  // Its copies kept no lines that run, as where none could be told.
  pretty.set('b105:types/z.d.ts', 'declare const z: A;\nexport default z;\n')
  pretty.set('b106:types/z.d.ts', 'declare const z:\n  B;\nexport default z;\n')
  await paintUntil(element, markup => /accessible-label=Hide type-only changes/u.test(markup))
  assert.equal(await untilPrinted(element, 'types/x.d.ts'), 'ready')
  element._setPref('ignoreTypes', true)
  assert.match(renderText(element.render()), /export default x<mark class="diff-word">;<\/mark>/u, 'as published, its semicolon told apart')
  state.bundleSourcePretty = 'indented'
  const hidden = renderText(element.render())
  assert.match(hidden, /Only types changed in this file\./u, 'printed, what runs reads alike: hidden')
  assert.match(hidden, /aria-label="Pretty-print"/u, 'its toggle kept, to draw it as published')
  element.path = 'types/v.d.ts'
  assert.match(await paintUntil(element, markup => /Only types changed in this file\./u.test(markup)), /Only types changed in this file\./u,
    'and where its copies read alike, printing leaving none apart')
  element.path = 'types/t.d.ts'
  assert.match(await paintUntil(element, markup => /Only types changed in this file\./u.test(markup)), /Only types changed in this file\./u,
    'and where printing wraps its types onto more lines than they were published on')
  element.path = 'types/u.d.ts'
  assert.equal(await untilPrinted(element, 'types/u.d.ts'), 'ready')
  assert.deepEqual(drawnRows(renderText(element.render())), [['add', '1', "import { b } from 'b';"], ['ctx', '2', 'declare const u: { a: string };'], ['ctx', '3', 'export default u;']],
    'and as printed where printing leaves its types alike, no folds to draw')
  assert.match(renderText(element.render()), /\.checked=true accessible-label=Hide type-only changes/u, 'its toggle still there to turn off')
  element.path = 'types/y.d.ts'
  assert.equal(await untilPrinted(element, 'types/y.d.ts'), 'ready')
  assert.deepEqual(drawnRows(renderText(element.render())), [['ctx', '1', "import { a } from 'a';"], ['add', '2', "import { b } from 'b';"], ['types', 'Only types here · line 3'], ['ctx', '4', 'export default y;']],
    'else folded by its printed lines that run, numbered as printed')
  // A search hit picked in it, at its line where that is shown, else at the row standing for the types it is among.
  assert.match(soughtRow(element, 'types/y.d.ts', 3, 'export default'), /<span class="diff-num">4<\/span><span class="diff-sign"> <\/span><span class=diff-code>export default y;/u, 'a line that runs, after types')
  assert.match(soughtRow(element, 'types/y.d.ts', 2, 'declare'), /Only types here · line 3/u, 'a line of types')
  element._sought = element._soughtRow = null
  element.path = 'types/z.d.ts'
  assert.equal(await untilPrinted(element, 'types/z.d.ts'), 'ready')
  assert.match(renderText(element.render()), /export default z<mark class="diff-word">;<\/mark>/u, 'and by its lines that run as published where its copies kept none, drawn as published')
  assert.match(soughtRow(element, 'types/z.d.ts', 1, 'export default'), /export default z/u, 'a hit sought there as published')
  assert.doesNotMatch(renderText(element.render()), /aria-label="Pretty-print"/u, 'and no toggle shown on for it')
  element._sought = element._soughtRow = null
})

test('a declaration file folded by its printed lines that run is colored as its printed copies, whose lines its folds pick', async t => {
  highlighting.markup = code => code.split('\n').map(line => `<b>${line}</b>`).join('\n')
  t.after(() => { highlighting.markup = null; element._setPref('ignoreTypes', false); state.bundleSourcePretty = false })
  const element = view('types/w.d.ts', [{ 'types/w.d.ts': "import { a } from 'a'\ndeclare const w: {\n  a: A\n}\nexport default w\n" },
    { 'types/w.d.ts': "import { a } from 'a'\nimport { b } from 'b'\ndeclare const w: {\n  a: B\n}\nexport default w;\n" }])
  element.base.managedId = 'b107'
  element.other.managedId = 'b108'
  printedCopies([['b107:types/w.d.ts', "import { a } from 'a';\ndeclare const w: { a: A };\nexport default w;\n", [[0, 1], [2, 3]]],
    ['b108:types/w.d.ts', "import { a } from 'a';\nimport { b } from 'b';\ndeclare const w: { a: B };\nexport default w;\n", [[0, 2], [3, 4]]]])
  await paintUntil(element, markup => /accessible-label=Hide type-only changes/u.test(markup))
  assert.equal(await untilPrinted(element, 'types/w.d.ts'), 'ready')
  element._setPref('ignoreTypes', true)
  state.bundleSourcePretty = 'indented'
  const colored = await paintUntil(element, markup => /<b>/u.test(markup))
  assert.match(colored, /Only types here · line 3/u)
  assert.match(colored, /<span class="diff-num">4<\/span><span class="diff-sign"> <\/span><span class=diff-code><b>export default w;<\/b>/u)
  assert.doesNotMatch(colored, /<b> {2}a: [AB]<\/b>/u, 'no line of the file as published')
})

test('a search is made again as type-only changes are hidden, signed where that has a file drawn as published', async t => {
  t.after(() => { prefs.ignoreTypes = false; state.bundleSourcePretty = false })
  const element = view('types/s.d.ts', [{ 'types/s.d.ts': 'declare const s: A\nexport default s\n' }, { 'types/s.d.ts': 'declare const s: B\nexport default s;\n' }])
  element.base.managedId = 'b109'
  element.other.managedId = 'b110'
  // Its copies kept no lines that run, so it is drawn as published once its types are hidden.
  pretty.set('b109:types/s.d.ts', 'declare const s: A;\nexport default s;\n')
  pretty.set('b110:types/s.d.ts', 'declare const s:\n  B;\nexport default s;\n')
  await paintUntil(element, markup => /accessible-label=Hide type-only changes/u.test(markup))
  assert.equal(await untilPrinted(element, 'types/s.d.ts'), 'ready')
  state.bundleSourcePretty = 'indented'
  element._mode = 'code'
  element._query = 'export default'
  const found = () => {
    renderText(element.render())
    const { files, unsigned } = element._searchResults(element._railState().order)
    return [files.flatMap(file => file.hits.map(hit => `${hit.sign ?? '?'}${hit.side}${hit.line}`)), [...unsigned.values()]]
  }
  assert.deepEqual(found(), [['?b1'], ['printed']], 'drawn pretty-printed')
  prefs.ignoreTypes = true
  assert.deepEqual(found(), [['−a1', '+b1'], []], 'as its diff now shows them')
  prefs.ignoreTypes = false
  assert.deepEqual(found(), [['?b1'], ['printed']])
})

test('a search lists no file whose changes, in types alone, are hidden, as published or as printed', async t => {
  t.after(() => { prefs.ignoreTypes = false; state.bundleSourcePretty = false })
  const element = view('types/q.d.ts', [
    { 'types/p.d.ts': 'export interface P { a: string }\n', 'types/q.d.ts': 'declare const q: { a: string }\nexport default q\n', 'types/run.d.ts': 'export interface R {}\n', 'old/gone.d.ts': 'export interface G {}\n' },
    { 'types/p.d.ts': 'export interface P { a: number }\n', 'types/q.d.ts': 'declare const q: { a: number }\nexport default q;\n', 'types/run.d.ts': 'export interface R {}\nconsole.log(1);\n' }])
  element.base.managedId = 'b111'
  element.other.managedId = 'b112'
  // Printed, what runs in it reads alike.
  printedCopies([['b111:types/q.d.ts', 'declare const q: { a: string };\nexport default q;\n', [[1, 2]]],
    ['b112:types/q.d.ts', 'declare const q: { a: number };\nexport default q;\n', [[1, 2]]]])
  prefs.ignoreTypes = true
  element._mode = 'code'
  element._query = 'e'
  const found = () => {
    renderText(element.render())
    return element._searchResults(element._railState().order).files.map(file => file.path).filter(path => path.endsWith('.d.ts')).toSorted()
  }
  assert.deepEqual(found(), ['old/gone.d.ts', 'types/p.d.ts', 'types/q.d.ts', 'types/run.d.ts'], 'till the server proves them')
  await paintUntil(element, markup => /accessible-label=Hide type-only changes/u.test(markup))
  assert.equal(await untilPrinted(element, 'types/q.d.ts'), 'ready')
  assert.deepEqual(found(), ['types/q.d.ts', 'types/run.d.ts'], 'what runs changed in these as published')
  state.bundleSourcePretty = 'indented'
  assert.match(renderText(element.render()), /Only types changed in this file\./u)
  assert.deepEqual(found(), ['types/run.d.ts'])
  prefs.ignoreTypes = false
  assert.deepEqual(found(), ['old/gone.d.ts', 'types/p.d.ts', 'types/q.d.ts', 'types/run.d.ts'])
})

test('a version reviewed with no base has its declaration files proven against none, as against an empty file each', async t => {
  t.after(() => { element._setPref('ignoreTypes', false) })
  // As Review's base where it has none (npm-review.js EMPTY_REVIEW_BASE).
  const empty = { integrity: '(empty)', kind: 'sourcemap', json: { version: 3, sources: [], sourcesContent: [] }, fileSizes: new Map() }
  const other = version('9.0.0', { 'types/user.d.ts': zodDeclarations, 'types/plain.d.ts': 'export type P = 1;\n', 'index.js': 'module.exports = 1\n' }, {})
  const { element, render } = compareOf(empty, other)
  const proofs = typeProofs.length
  element.path = 'types/user.d.ts'
  const shown = await paintUntil(element, markup => /accessible-label=Hide type-only changes/u.test(markup))
  assert.match(shown, /\.checked=false accessible-label=Hide type-only changes/u, 'offered, once the server proved it')
  assert.deepEqual(typeProofs.slice(proofs), [{ name: 'pkg', version: '9.0.0', otherVersion: '(empty)' }], 'the version asked about against none')
  element._setPref('ignoreTypes', true)
  assert.match(render('types/user.d.ts'), /<span>Only types here · lines 2–13<\/span>/u, 'its imports alone shown, its types a row')
  assert.match(render('types/plain.d.ts'), /Only types changed in this file\./u, 'one of types alone hidden whole')
  assert.match(render('index.js'), /module\.exports = 1/u, 'code drawn')
})

test('the Diff view offers to hide changes in types alone where any file it shows has them', async t => {
  t.after(() => { all._setPref('ignoreTypes', false) })
  await import('../ui/view/bundle-compare-all.js')
  const code = view(null, [{ 'types/x.d.ts': 'export type X = 1;\n', 'types/y.d.ts': 'export type Y = 1;\n' }, { 'types/x.d.ts': 'export type X = 2;\n', 'types/y.d.ts': 'export type Y = 1;\nfoo();\n' }])
  code.base.managedId = 'b73'
  code.other.managedId = 'b74'
  const all = new (customElements.get('bundle-compare-all'))()
  for (const name of ['base', 'other', 'files', 'baseName', 'otherName']) all[name] = code[name]
  all.willUpdate(new Map([['base'], ['other'], ['files']]))
  all._query = 'types/'
  const offered = await paintUntil(all, markup => /accessible-label=Hide type-only changes/u.test(markup))
  assert.match(offered, /\.checked=false accessible-label=Hide type-only changes/u)
  all._setPref('ignoreTypes', true)
  const hidden = renderText(all.render())
  assert.equal(hidden.match(/Only types changed in this file\./gu)?.length, 1, 'the one changed in types alone')
  assert.match(hidden, /foo\(\);/u, 'the other drawn')
})

test('a comparison within a reason scope asks for its rename diffs and type-only files within it, apart from the whole bundles\'', async t => {
  t.after(() => { state.bundleSourcePretty = false })
  const files = [{ 'dist/sc.min.js': `var Y=1;${'q(Y);'.repeat(250)}module.exports=1;\n`, 'types/sc.d.ts': 'export type S = 1;\n' },
    { 'dist/sc.min.js': `var X=1;${'q(X);'.repeat(250)}module.exports=2;\n`, 'types/sc.d.ts': 'export type S = 2;\n' }]
  pretty.set('b75:dist/sc.min.js', 'var Y = 1;\nq(Y);\nmodule.exports = 1;\n')
  pretty.set('b76:dist/sc.min.js', 'var X = 1;\nq(X);\nmodule.exports = 2;\n')
  t.after(() => { pretty.delete('b75:dist/sc.min.js'); pretty.delete('b76:dist/sc.min.js') })
  const element = view('dist/sc.min.js', files)
  ;[element.base.managedId, element.other.managedId] = ['b75', 'b76']
  const [streams, proofs] = [renameStreams.length, typeProofs.length]
  state.bundleSourcePretty = 'indented'
  // Within a scope, painted again within it, then across the whole bundles.
  for (const scope of ['reason:web', 'reason:web', '']) {
    element.scope = scope
    element.path = 'dist/sc.min.js'
    await paintUntil(element, () => element._fileState('dist/sc.min.js', element._entries.get('dist/sc.min.js')).changes?.status === 'ready')
    element.path = 'types/sc.d.ts'
    renderText(element.render())
  }
  assert.deepEqual(renameStreams.slice(streams).filter(({ id }) => id === 'b75').map(({ scope = '' }) => scope).toSorted(), ['', 'reason:web'], 'once within the scope, once across the bundles')
  assert.deepEqual(typeProofs.slice(proofs).filter(({ id }) => id === 'b75').map(({ scope = '' }) => scope).toSorted(), ['', 'reason:web'])
})
