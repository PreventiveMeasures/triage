import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import { beforeEach, mock, test } from 'node:test'

const state = { bundleSourcePretty: false }
mock.module('../client/index.js', { exports: { state } })
// Each request is answered by the next of `answers`: a text (or a promise of
// one) named as the copy of the file asked for, `{ text, source }` naming
// the file it was formatted from, or an error.
const answers = [], requests = []
const answer = hash => {
  const next = answers.shift() ?? new Error('unexpected request')
  return next instanceof Error ? Promise.reject(next) : Promise.resolve(next).then(text => (typeof text === 'string' ? { text, source: hash } : text))
}
// An npm version's request for all its copies, or a comparison's for its
// changed files', its lines sent, and the request ended or failed, by the test.
const changeRequests = [], npmRequests = []
const lines = (...asked) => {
  requests.push(asked.filter(part => typeof part === 'string'))
  return new Promise((end, fail) => { changeRequests.push({ send: asked.find(part => typeof part === 'function'), end, fail }) })
}
mock.module('../ui/view/client-managed.js', { exports: {
  fetchPrettyBundleFile: (...args) => { requests.push(['bundle', ...args]); return answer(args[2]) },
  fetchPrettyNpmFiles: (name, version, onLine) => {
    requests.push(['npm', name, version])
    return new Promise((end, fail) => { npmRequests.push({ send: onLine, end, fail }) })
  },
  fetchPrettyNpmFile: (...args) => { requests.push(['npm file', ...args]); return answer(args[3]) },
  fetchPrettyBundleChanges: (id, other, onLine) => lines('bundle changes', id, other, onLine),
  fetchPrettyNpmChanges: (name, version, otherVersion, onLine) => lines('npm changes', name, version, otherVersion, onLine),
  // rename-diff.js's, which pretty-source.js reads renameDiffable of.
  fetchBundleRenameDiff: () => Promise.reject(new Error('unexpected request')),
  fetchBundleRenameDiffs: () => Promise.reject(new Error('unexpected request')),
  fetchNpmRenameDiff: () => Promise.reject(new Error('unexpected request')),
  fetchNpmRenameDiffs: () => Promise.reject(new Error('unexpected request')),
} })
// JSON's copies, counted as they are made.
const prettyJson = await import('../common/pretty-json.js')
let jsonCopies = 0
mock.module('../common/pretty-json.js', { exports: { ...prettyJson, prettyJsonText: (...args) => { jsonCopies++; return prettyJson.prettyJsonText(...args) } } })
const { comparedCopy, comparedListingRefusal, comparedPrintable, prettyCopy: copyOf, prettyFolds, prettyPrintable, prettySettled, prettyTooltip, togglePrettySource } = await import('../ui/view/pretty-source.js')
const { changeBlocks, textLines } = await import('../common/line-diff.js')
const { renameDiffable } = await import('../ui/view/rename-diff.js')
// Each copy asked for here notes its path once it comes, as a view repaints,
// in the list of the test that asked: one that comes after its test ended
// counts for no later test.
let renders = []
const prettyCopy = (details, entry, path, content) => {
  const painted = renders
  return copyOf(details, entry, path, content, () => painted.push(path))
}

const minified = `${'var a=1;'.repeat(200)}\n`
const readable = 'export const a = 1\n'
const hashOf = text => `sha512-${createHash('sha512').update(text).digest('base64')}`
let serial = 0
// A managed bundle's details, its files' hashes from its metadata.
function bundleOf(files) {
  const json = { version: 3, sources: Object.keys(files), sourcesContent: Object.values(files) }
  return { kind: 'sourcemap', integrity: `sha512-bundle-${++serial}`, json, fileHashes: new Map(Object.entries(files).map(([path, text]) => [path, hashOf(text)])) }
}
const managed = { managedId: 'bundle-1' }
// An npm version's details, its files' texts, which carry no hashes.
const npmOf = files => ({ integrity: `sha512-npm-${++serial}`, kind: 'sourcemap', npm: { name: '@scope/lib', version: '2.0.0' },
  json: { version: 3, sources: Object.keys(files), sourcesContent: Object.values(files) } })
const MISMATCH = "The server's copy is of another file than the one open."
const settled = () => setImmediate()
// Turns until `done()` holds, for a copy asked for only once its file is
// hashed (an npm version's details carry no hashes), which on a loaded
// machine can take any number of turns.
async function settledUntil(done) {
  const deadline = Date.now() + 10_000
  while (!done()) {
    assert.ok(Date.now() < deadline, `not in ten seconds: ${done}`)
    await settled()
  }
}
// What a comparison's views are told by, which it holds weakly: held till the
// next test, as a page holds the views it shows.
const views = []

beforeEach(() => {
  state.bundleSourcePretty = false
  requests.length = 0
  answers.length = 0
  npmRequests.length = 0
  changeRequests.length = 0
  views.length = 0
  renders = []
})

// Two managed bundles of a comparison, and a side's file asked for, as
// Compare asks whatever the toggle.
function comparisonOf(baseFiles, otherFiles) {
  const base = { ...bundleOf(baseFiles), managedId: 'bundle-1' }, other = { ...bundleOf(otherFiles), managedId: 'bundle-2' }
  const painted = renders
  const copy = (side, path, content = (side === 'base' ? baseFiles : otherFiles)[path]) => {
    const view = () => painted.push(`${side} ${path}`)
    views.push(view)
    return comparedCopy(base, other, side, path, content, view)
  }
  return { base, other, copy }
}

test('a comparison\'s changed files come in one request, both sides\', whether or not the toggle is on, each checked against its side\'s file, one it brought none of asked for alone', async t => {
  // Copies come close together are told of 30 ms after the first of them.
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { copy } = comparisonOf({ 'a.js': readable, 'b.min.js': minified, 'c.js': 'c' }, { 'a.js': `${readable}a`, 'b.min.js': `${minified}b`, 'c.js': 'cc' })
  assert.equal(state.bundleSourcePretty, false)
  assert.deepEqual(['base a.js', 'other a.js', 'base b.min.js', 'other b.min.js'].map(asked => copy(...asked.split(' ')).status), ['loading', 'loading', 'loading', 'loading'])
  assert.deepEqual(requests, [['bundle changes', 'bundle-1', 'bundle-2']], 'one request for both sides\' files, the toggle off')
  const [asked] = changeRequests
  const settledBefore = prettySettled()
  await asked.send({ side: 'base', path: 'a.js', source: hashOf(readable), text: 'export const a = 1;\n', blank: [] })
  await asked.send({ side: 'other', path: 'a.js', source: hashOf(readable), text: 'export const a = 1;\n' })
  await asked.send({ side: 'base', path: 'b.min.js', source: hashOf(minified), status: 422, message: "This file couldn't be read as code." })
  // A side named as neither, its copy of no file of either.
  await asked.send({ side: '__proto__', path: 'c.js', source: hashOf('c'), text: 'c;\n' })
  assert.deepEqual(copy('base', 'a.js'), { status: 'ready', text: 'export const a = 1;\n', hash: hashOf('export const a = 1;\n'), blank: [] }, 'with its layout blank lines')
  assert.deepEqual(copy('other', 'a.js'), { status: 'error', message: MISMATCH, retry: true }, 'one naming another file than its side\'s is refused')
  assert.deepEqual(copy('base', 'b.min.js'), { status: 'error', message: "This file couldn't be read as code.", retry: false })
  assert.equal(copy('other', 'b.min.js').status, 'loading', 'one still coming waits')
  assert.equal(prettySettled(), settledBefore + 4)
  t.mock.timers.tick(30)
  assert.deepEqual(renders, ['other b.min.js'], 'the view that asked repaints once, for copies that come close together')
  asked.end()
  await settledUntil(() => prettySettled() > settledBefore + 4)
  t.mock.timers.tick(30)
  assert.equal(renders.length, 2, 'and once it ended')
  t.mock.timers.reset()
  answers.push('var b = 2;\n', 'c;\n')
  assert.deepEqual(copy('other', 'b.min.js'), { status: 'loading' }, 'one it brought none of, asked for alone once it ended')
  assert.deepEqual(copy('base', 'c.js'), { status: 'loading' }, 'one under a side named as neither too')
  assert.deepEqual(requests.slice(1), [['bundle', 'bundle-2', 'b.min.js', hashOf(`${minified}b`)], ['bundle', 'bundle-1', 'c.js', hashOf('c')]])
  await settledUntil(() => copy('other', 'b.min.js').status === 'ready')
  assert.equal(copy('other', 'b.min.js').text, 'var b = 2;\n')
  assert.deepEqual(copy('base', 'a.js', `${readable}x`), { status: 'error', message: MISMATCH, retry: false }, 'a text other than its side\'s file has none')
  assert.equal(requests.length, 3)
})

test('an npm comparison\'s changed files are asked of the two versions', async () => {
  const files = { 'a.min.js': minified }
  const [base, other] = [npmOf(files), { ...npmOf(files), npm: { name: '@scope/lib', version: '3.0.0' } }]
  assert.equal(comparedCopy(base, other, 'other', 'a.min.js', minified, () => {}).status, 'loading')
  assert.deepEqual(requests, [['npm changes', '@scope/lib', '2.0.0', '3.0.0']])
  await changeRequests[0].send({ side: 'other', path: 'a.min.js', source: hashOf(minified), text: 'var a = 1;\n' })
  await settledUntil(() => comparedCopy(base, other, 'other', 'a.min.js', minified, () => {}).status === 'ready')
  assert.equal(comparedCopy(base, other, 'other', 'a.min.js', minified, () => {}).text, 'var a = 1;\n', 'checked against a file it hashes itself')
  changeRequests[0].end()
  await settled()
  answers.push('var a = 1;\n')
  assert.equal(comparedCopy(base, other, 'base', 'a.min.js', minified, () => {}).status, 'loading')
  await settledUntil(() => requests.length > 1)
  assert.deepEqual(requests[1], ['npm file', '@scope/lib', '2.0.0', 'a.min.js', hashOf(minified)], 'one it brought none of asked of its version alone')
  await settledUntil(() => comparedCopy(base, other, 'base', 'a.min.js', minified, () => {}).status === 'ready')
})

test('an npm comparison with a side as a pnpm patch changes it, a review\'s patched base\'s, is formatted and diffed by none of the registry\'s requests, whose files are npm\'s', () => {
  const files = { 'a.min.js': minified }
  const [base, other] = [npmOf(files), { ...npmOf(files), npm: { name: '@scope/lib', version: '3.0.0' } }]
  const patched = { ...base, npmPatch: { name: '@scope/lib', version: '2.0.0', integrity: base.integrity, patch: { hash: 'a'.repeat(64) } } }
  assert.deepEqual([[base, other], [patched, other], [other, patched]].map(([one, two]) => [comparedPrintable(one, two, 'other', 'a.min.js', minified), renameDiffable(one, two)]),
    [[true, true], [false, false], [false, false]])
  assert.equal(requests.length, 0)
})

// Timers set for a failure to be asked again, kept to be fired by the test.
function retryTimers(t) {
  const timers = [], wait = globalThis.setTimeout
  globalThis.setTimeout = (fn, ms, ...rest) => (ms >= 5_000 ? (timers.push({ fn, ms }), {}) : wait(fn, ms, ...rest))
  t.after(() => { globalThis.setTimeout = wait })
  return timers
}

test('a comparison\'s request that fails fails each file, and is asked again whole a while after where that may succeed', async t => {
  const timers = retryTimers(t)
  const { copy } = comparisonOf({ 'a.js': readable }, { 'a.js': `${readable}a` })
  assert.equal(copy('base', 'a.js').status, 'loading')
  changeRequests[0].fail(Object.assign(new Error('The server is busy.'), { status: 503 }))
  await settledUntil(() => copy('base', 'a.js').status === 'error')
  assert.deepEqual(copy('base', 'a.js'), { status: 'error', message: 'The server is busy.', retry: true })
  assert.equal(requests.length, 1, 'not asked again at once')
  assert.deepEqual(timers.map(({ ms }) => ms), [5_000])
  await settledUntil(() => renders.length > 0)
  timers.shift().fn()
  assert.deepEqual(renders, ['base a.js', 'base a.js'], 'the view that last asked painted once it failed, and again once due')
  assert.equal(copy('base', 'a.js').status, 'loading', 'and asked again')
  assert.equal(requests.length, 2)
  changeRequests[1].fail(Object.assign(new Error('The server is busy.'), { status: 503 }))
  await settledUntil(() => timers.length > 0)
  assert.deepEqual(timers.map(({ ms }) => ms), [10_000], 'twice as long, failed again')
})

test('a comparison\'s file the server was too busy to make is asked for alone once it ended, and asked again a while after where that fails too', async t => {
  const timers = retryTimers(t)
  const { copy } = comparisonOf({ 'a.js': readable }, { 'a.js': `${readable}a` })
  assert.equal(copy('base', 'a.js').status, 'loading')
  await changeRequests[0].send({ side: 'base', path: 'a.js', source: hashOf(readable), status: 429, message: 'Too many files are being pretty-printed.' })
  changeRequests[0].end()
  await settled()
  answers.push(Object.assign(new Error('The server is busy.'), { status: 503 }))
  assert.equal(copy('base', 'a.js').status, 'loading', 'asked for alone')
  await settledUntil(() => copy('base', 'a.js').status === 'error')
  assert.deepEqual(requests.slice(1), [['bundle', 'bundle-1', 'a.js', hashOf(readable)]])
  assert.deepEqual(timers.map(({ ms }) => ms), [5_000])
  answers.push('export const a = 1;\n')
  timers.shift().fn()
  assert.equal(copy('base', 'a.js').status, 'loading', 'asked again once due')
  await settledUntil(() => copy('base', 'a.js').status === 'ready')
  assert.equal(requests.length, 3)
})

test('only a managed bundle\'s or npm version\'s minified code is offered pretty-printed', () => {
  const details = bundleOf({ 'dist/app.min.js': minified, 'src/a.js': readable, 'dist/app.js.map': minified, 'dist/notes.md': minified, 'dist/one.js': `${minified}${readable.repeat(400)}` })
  assert.equal(prettyPrintable(details, managed, 'dist/app.min.js', minified), true)
  assert.equal(prettyPrintable(details, {}, 'dist/app.min.js', minified), false, 'a local bundle has no server to ask')
  assert.equal(prettyPrintable(details, managed, 'src/a.js', readable), false, 'readable code')
  assert.equal(prettyPrintable(details, managed, 'dist/app.js.map', minified), false, 'a source map')
  assert.equal(prettyPrintable(details, managed, 'dist/notes.md', minified), false, 'prose')
  assert.equal(prettyPrintable(details, managed, 'dist/one.js', `${minified}${readable.repeat(400)}`), false, 'one long line among many short ones')
  assert.equal(prettyPrintable(details, managed, 'src/a.js', null), false, 'a file with no text')
  const huge = `${'x'.repeat(4 * 1024 * 1024)}\n`
  assert.equal(prettyPrintable(bundleOf({ 'big.min.js': huge }), managed, 'big.min.js', huge), false, 'past what the server formats')
  const npm = { integrity: 'sha512-npm', kind: 'sourcemap', npm: { name: 'lib', version: '1.0.0' }, json: { version: 3, sources: ['lib.min.js', 'index.js'], sourcesContent: [minified, readable] } }
  assert.equal(prettyPrintable(npm, { npm: npm.npm }, 'lib.min.js', minified), true)
  assert.equal(prettyPrintable(npm, { npm: npm.npm }, 'index.js', readable), false)
})

test('JSON is pretty-printed here, in any bundle, its copy made once the toggle is on, nothing asked of the server', () => {
  const files = { 'data.json': '{"a":1,"b":[1,2]}\n', 'laid.json': '{ "a": 1, "b": [1, 2] }\n', 'twice.json': '{"a":1,"a":2}', 'conf.json': '{ // c\n}' }
  const details = bundleOf(files), printable = path => prettyPrintable(details, {}, path, files[path])
  const made = jsonCopies
  assert.equal(printable('data.json'), true, 'a local bundle\'s too')
  assert.equal(printable('laid.json'), true, 'any JSON')
  assert.equal(printable('conf.json'), false, 'not JSON')
  assert.equal(printable('twice.json'), true, 'offered, to say why it can\'t be')
  assert.equal(prettyCopy(details, {}, 'data.json', files['data.json']), null, 'none while the toggle is off')
  assert.equal(jsonCopies, made, 'none made while it is off')
  state.bundleSourcePretty = 'indented'
  const refused = prettyCopy(details, {}, 'twice.json', files['twice.json'])
  assert.equal(refused.status, 'error')
  assert.match(prettyTooltip(refused, true), /^Couldn't pretty-print: The copy would change more than its layout/u)
  const nested = `${'['.repeat(500)}${'0,'.repeat(100_000)}0${']'.repeat(500)}`
  assert.match(prettyTooltip(prettyCopy(bundleOf({ 'deep.json': nested }), {}, 'deep.json', nested)), /would run past 16,777,216 characters/u, 'nested past what its copy may run to')
  const huge = JSON.stringify(['x'.repeat(4 * 1024 * 1024)])
  assert.equal(prettyPrintable(bundleOf({ 'big.json': huge }), {}, 'big.json', huge), false, 'past what is formatted')
  assert.deepEqual(requests, [])
  assert.equal(renders.length, 0)
})

// JSON of `count` items, each four lines indented and one folded.
const listed = count => `${JSON.stringify({ items: Array.from({ length: count }, (_, id) => ({ id, name: `item ${id}` })) })}\n`

test('the toggle on JSON goes on to fold it where that saves more than ten of its lines and a tenth: indented as JSON.stringify writes it, then folded, then off; each layout\'s copy kept', () => {
  const text = listed(5)
  const details = bundleOf({ 'data.json': text })
  const copy = () => prettyCopy(details, {}, 'data.json', text)
  const folds = () => prettyFolds(details, 'data.json', text)
  const made = jsonCopies
  assert.equal(folds(), false, 'not asked while off')
  assert.equal(prettyTooltip(copy(), true, folds()), 'Pretty-print')
  assert.equal(jsonCopies, made, 'none made while off')
  togglePrettySource(folds())
  assert.equal(state.bundleSourcePretty, 'indented')
  assert.deepEqual(copy(), { status: 'ready', text: `${JSON.stringify(JSON.parse(text), undefined, 2)}\n` })
  assert.equal(folds(), true, '24 lines folded to 9')
  assert.equal(prettyTooltip(copy(), true, folds()), 'Pretty-printed, each value on a line of its own. Press to fold what fits on one.')
  togglePrettySource(folds())
  assert.equal(state.bundleSourcePretty, 'folded')
  assert.match(copy().text, /^ {4}\{ "id": 4, "name": "item 4" \}$/mu)
  assert.equal(folds(), false, 'folded, it turns off next')
  assert.equal(prettyTooltip(copy(), true, folds()), 'Pretty-printed, what fits on a line folded onto it. Press to show as published.')
  togglePrettySource(folds())
  assert.equal(state.bundleSourcePretty, false)
  assert.equal(copy(), null)
  assert.equal(jsonCopies, made + 2, 'each layout made once')
  togglePrettySource()
  assert.equal(folds(), true)
  togglePrettySource(true)
  copy()
  assert.equal(jsonCopies, made + 2, 'each kept')
  state.bundleSourcePretty = 'folded'
  togglePrettySource()
  assert.equal(state.bundleSourcePretty, false, 'off from either state where the toggle is other code\'s')
  togglePrettySource()
  togglePrettySource()
  assert.equal(state.bundleSourcePretty, false, 'which has two')
})

test('JSON folding no more than ten of its lines, or a tenth, or a package.json\'s, isn\'t offered folded; folded already, it is', () => {
  // Long strings a line each either way, then numbers indented a line each, folded onto one: 15 lines saved.
  const strings = count => `${JSON.stringify({ list: Array.from({ length: count }, (_, i) => `${i} ${'x'.repeat(96)}`), small: Array.from({ length: 14 }, (_, i) => i) })}\n`
  const files = { 'small.json': '{"a":1,"b":[1,2]}\n', 'long.json': strings(150), 'short.json': strings(100), 'package.json': listed(5), 'lib/package.json': listed(5) }
  const details = bundleOf(files)
  const folds = path => prettyFolds(details, path, files[path])
  state.bundleSourcePretty = 'indented'
  assert.deepEqual(Object.keys(files).map(folds), [false, false, true, false, false], 'not 7 lines to 1, nor 170 to 155, but 120 to 105; no package.json')
  assert.equal(prettyTooltip(prettyCopy(details, {}, 'small.json', files['small.json']), true, folds('small.json')),
    'Pretty-printed, each value on a line of its own. Press to show as published.')
  togglePrettySource(folds('package.json'))
  assert.equal(state.bundleSourcePretty, false, 'off next')
  state.bundleSourcePretty = 'folded'
  assert.deepEqual(prettyCopy(details, {}, 'small.json', files['small.json']), { status: 'ready', text: '{ "a": 1, "b": [1, 2] }\n' }, 'folded where the toggle is')
  assert.match(prettyCopy(details, {}, 'package.json', files['package.json']).text, /^ {4}\{ "id": 4, "name": "item 4" \}$/mu, 'a package.json too')
  assert.match(prettyTooltip(prettyCopy(details, {}, 'package.json', files['package.json']), true, folds('package.json')), /^Pretty-printed, what fits on a line folded onto it\./u)
})

test('a comparison\'s JSON is pretty-printed here, in any comparison, once the toggle is on, nothing asked of the server', () => {
  const base = bundleOf({ 'a.json': '{"v":1}\n' }), other = bundleOf({ 'a.json': '{"v":2}\n' })
  const made = jsonCopies
  assert.deepEqual(comparedCopy(base, other, 'base', 'a.json', '{"v":1}\n', () => {}), { status: 'off' }, 'not made while the toggle is off')
  assert.equal(jsonCopies, made)
  state.bundleSourcePretty = 'indented'
  assert.deepEqual(comparedCopy(base, other, 'base', 'a.json', '{"v":1}\n', () => {}), { status: 'ready', text: '{\n  "v": 1\n}\n' })
  state.bundleSourcePretty = 'folded'
  assert.deepEqual(comparedCopy(base, other, 'other', 'a.json', '{"v":2}\n', () => {}), { status: 'ready', text: '{ "v": 2 }\n' })
  assert.equal(comparedPrintable(base, other, 'other', 'a.json', '{"v":2}\n'), true)
  assert.equal(comparedPrintable(base, other, 'other', 'a.json', 'v = 2'), false, 'a text that isn\'t JSON')
  assert.equal(comparedPrintable(base, other, 'other', 'a.min.js', minified), false, 'other code only between managed bundles')
  assert.deepEqual(requests, [])
  assert.equal(changeRequests.length, 0)
})

// A source map, its source's text holding `value`.
const mapFiles = value => ({ 'lib/index.js.map': JSON.stringify({ version: 3, file: 'index.js', sources: ['../src/index.ts'], sourcesContent: [`export function f() { return ${value} }\n`], names: [], mappings: 'AAAA' }) })

test('a source map is listed here, in any bundle, once the toggle is on, nothing asked of the server', () => {
  const files = { ...mapFiles(1), 'lib/spaced.js.map': JSON.stringify(JSON.parse(mapFiles(1)['lib/index.js.map']), null, 2), 'lib/data.map': '{"a":1}' }
  const details = bundleOf(files), map = files['lib/index.js.map']
  assert.equal(prettyPrintable(details, {}, 'lib/index.js.map', map), true, 'a local bundle\'s too')
  assert.equal(prettyPrintable(details, managed, 'lib/index.js.map', map), true)
  assert.equal(prettyPrintable(details, {}, 'lib/data.map', files['lib/data.map']), false, 'JSON that is no source map')
  assert.equal(prettyPrintable(details, {}, 'lib/spaced.js.map', files['lib/spaced.js.map']), true, 'offered, to say why it can\'t be')
  assert.equal(prettyCopy(details, {}, 'lib/index.js.map', map), null, 'none while the toggle is off')
  state.bundleSourcePretty = 'indented'
  const copy = prettyCopy(details, {}, 'lib/index.js.map', map)
  assert.equal(copy.status, 'ready')
  assert.match(copy.text, /^ {2}│ export function f\(\) \{ return 1 \}$/mu)
  assert.equal(prettyCopy(details, {}, 'lib/index.js.map', map), copy, 'kept')
  const spaced = prettyCopy(details, {}, 'lib/spaced.js.map', files['lib/spaced.js.map'])
  assert.equal(spaced.status, 'error')
  assert.match(prettyTooltip(spaced), /^Couldn't pretty-print: Its text isn't written as JSON\.stringify writes its JSON/u)
  assert.deepEqual(requests, [])
  assert.equal(renders.length, 0)
})

test('a comparison\'s source map is listed here once the toggle is on, its diff held to reading back to the new map', () => {
  const [baseFiles, otherFiles] = [mapFiles(1), mapFiles(2)]
  const base = { ...bundleOf(baseFiles), managedId: 'bundle-1' }, other = { ...bundleOf(otherFiles), managedId: 'bundle-2' }
  const copy = (side, content) => comparedCopy(base, other, side, 'lib/index.js.map', content, () => {})
  assert.deepEqual(copy('base', baseFiles['lib/index.js.map']), { status: 'off' })
  assert.equal(comparedPrintable(base, other, 'other', 'lib/index.js.map', otherFiles['lib/index.js.map']), true, 'in any comparison')
  state.bundleSourcePretty = 'indented'
  const [a, b] = [copy('base', baseFiles['lib/index.js.map']), copy('other', otherFiles['lib/index.js.map'])]
  assert.match(a.text, /^ {2}│ export function f\(\) \{ return 1 \}$/mu)
  assert.match(b.text, /^ {2}│ export function f\(\) \{ return 2 \}$/mu)
  const contents = { before: baseFiles['lib/index.js.map'], after: otherFiles['lib/index.js.map'] }
  const drawn = { a: textLines(a.text), b: textLines(b.text), blocks: changeBlocks(a.text, b.text) }
  assert.equal(comparedListingRefusal(base, other, 'lib/index.js.map', 'lib/index.js.map', contents, drawn), null)
  assert.match(comparedListingRefusal(base, other, 'lib/index.js.map', 'lib/index.js.map', contents, { ...drawn, blocks: [] }), /^the changes drawn don't take the old map's listing to the new side drawn\.$/u, 'no change drawn')
  assert.match(comparedListingRefusal(base, other, 'lib/index.js.map', 'lib/index.js.map', { ...contents, after: contents.before }, drawn), /^the new side drawn isn't the new map's listing\.$/u, 'held to the very map on the new side')
  assert.deepEqual(requests, [])
  assert.equal(changeRequests.length, 0)
})

test('a bundle file\'s copy is asked for by its metadata hash once the toggle is on, and kept', async () => {
  const details = bundleOf({ 'dist/app.min.js': minified })
  assert.equal(prettyCopy(details, managed, 'dist/app.min.js', minified), null, 'off by default')
  assert.equal(requests.length, 0)
  togglePrettySource()
  answers.push({ text: 'var a = 1;\n', source: hashOf(minified), blank: [] })
  assert.deepEqual(prettyCopy(details, managed, 'dist/app.min.js', minified), { status: 'loading' })
  // Hashed as it comes, which can take any number of turns.
  await settledUntil(() => renders.length > 0)
  assert.deepEqual(requests, [['bundle', 'bundle-1', 'dist/app.min.js', hashOf(minified)]])
  assert.deepEqual(renders, ['dist/app.min.js'], 'the view that asked repaints with its copy')
  assert.deepEqual(prettyCopy(details, managed, 'dist/app.min.js', minified), { status: 'ready', text: 'var a = 1;\n', hash: hashOf('var a = 1;\n'), blank: [] }, 'with its own hash and layout blank lines')
  togglePrettySource()
  assert.equal(prettyCopy(details, managed, 'dist/app.min.js', minified), null)
  togglePrettySource()
  assert.equal(prettyCopy(details, managed, 'dist/app.min.js', minified).status, 'ready')
  assert.equal(requests.length, 1, 'turned back on, a kept copy is not asked for again')
})

test('an npm version\'s copies come in one request, all its files that need it, each as it comes', async () => {
  const files = { 'a.min.js': minified, 'b.min.js': `${minified}b`, 'c.min.js': `${minified}c`, 'd.min.js': `${minified}d`, 'index.js': readable }
  const npm = npmOf(files)
  const copy = path => prettyCopy(npm, { npm: npm.npm }, path, files[path])
  assert.equal(copy('a.min.js'), null, 'off by default')
  togglePrettySource()
  assert.deepEqual(['a.min.js', 'b.min.js', 'c.min.js', 'd.min.js'].map(path => copy(path).status), ['loading', 'loading', 'loading', 'loading'])
  assert.deepEqual(requests, [['npm', '@scope/lib', '2.0.0']], 'one request for them all')
  const asked = npmRequests[0]
  const settledBefore = prettySettled()
  await asked.send({ path: 'a.min.js', source: hashOf(minified), text: 'var a = 1;\n', blank: [] })
  assert.deepEqual(renders, ['a.min.js'], 'the view that asked repaints as each comes')
  assert.deepEqual(copy('a.min.js'), { status: 'ready', text: 'var a = 1;\n', hash: hashOf('var a = 1;\n'), blank: [] }, 'with its own hash and layout blank lines')
  assert.equal(copy('b.min.js').status, 'loading', 'one still coming waits')
  assert.equal(prettySettled(), settledBefore + 1, 'counted as come, for a view to tell its own work stale by')
  await asked.send({ path: 'b.min.js', source: hashOf('another file'), text: 'var b = 2;\n' })
  assert.deepEqual(copy('b.min.js'), { status: 'error', message: MISMATCH, retry: true }, 'one the server names as another file\'s is refused')
  await asked.send({ path: 'c.min.js', source: hashOf(`${minified}c`), status: 422, message: "This file couldn't be read as code." })
  assert.deepEqual(copy('c.min.js'), { status: 'error', message: "This file couldn't be read as code.", retry: false })
  asked.end()
  await settledUntil(() => renders.length === 4)
  assert.deepEqual(copy('d.min.js'), { status: 'error', message: "The server didn't pretty-print this file.", retry: false }, 'one it brought none of')
  assert.deepEqual(prettyCopy(npm, { npm: npm.npm }, 'a.min.js', `${minified}x`), { status: 'error', message: MISMATCH, retry: false },
    'a text other than the version\'s file has none')
  togglePrettySource()
  togglePrettySource()
  assert.equal(copy('a.min.js').status, 'loading', 'turned back on, a version is asked again whole where a copy failed for a reason that may pass')
  assert.equal(requests.length, 2)
  npmRequests[1].end()
  await settledUntil(() => copy('a.min.js').status !== 'loading')
})

test('an npm version\'s request that fails fails each file, and is asked again whole where that may succeed', async () => {
  togglePrettySource()
  const files = { 'a.min.js': minified }
  const npm = npmOf(files)
  const copy = () => prettyCopy(npm, { npm: npm.npm }, 'a.min.js', minified)
  copy()
  npmRequests[0].fail(Object.assign(new Error('Too many packages are loading. Try again shortly.'), { status: 429 }))
  await settledUntil(() => copy().status !== 'loading')
  assert.deepEqual(copy(), { status: 'error', message: 'Too many packages are loading. Try again shortly.', retry: true })
  assert.deepEqual(renders, ['a.min.js'])
  togglePrettySource()
  togglePrettySource()
  assert.equal(copy().status, 'loading')
  assert.equal(requests.length, 2, 'asked again whole')
  await npmRequests[1].send({ path: 'a.min.js', source: hashOf(minified), text: 'var a = 1;\n' })
  npmRequests[1].end()
  assert.equal(copy().text, 'var a = 1;\n')
  const gone = npmOf(files)
  prettyCopy(gone, { npm: gone.npm }, 'a.min.js', minified)
  npmRequests[2].fail(Object.assign(new Error('No such package version, or it is not available to you.'), { status: 404 }))
  await settledUntil(() => prettyCopy(gone, { npm: gone.npm }, 'a.min.js', minified).status !== 'loading')
  togglePrettySource()
  togglePrettySource()
  assert.equal(prettyCopy(gone, { npm: gone.npm }, 'a.min.js', minified).retry, false, 'one that is not there stays so')
  assert.equal(requests.length, 3)
})

test('an npm version\'s request a session change aborted is asked again on the next paint', async () => {
  togglePrettySource()
  const npm = npmOf({ 'a.min.js': minified })
  const copy = () => prettyCopy(npm, { npm: npm.npm }, 'a.min.js', minified)
  copy()
  npmRequests[0].fail(new DOMException('Managed session changed', 'AbortError'))
  await settled()
  assert.deepEqual(renders, [], 'an aborted request paints nothing')
  assert.equal(copy().status, 'loading')
  assert.equal(requests.length, 2)
  npmRequests[1].end()
  await settledUntil(() => copy().status !== 'loading')
})

test('bundle copies are asked of the server two at a time, the rest in turn as they were asked', async () => {
  togglePrettySource()
  const files = Array.from({ length: 4 }, (_, i) => `h${i}.min.js`)
  const details = bundleOf(Object.fromEntries(files.map((path, i) => [path, `${minified}${i}`])))
  const comes = []
  for (let i = 0; i < files.length; i++) answers.push(new Promise(resolve => { comes.push(resolve) }))
  for (const [i, path] of files.entries()) prettyCopy(details, managed, path, `${minified}${i}`)
  await settledUntil(() => requests.length === 2)
  await settled()
  assert.deepEqual(requests.map(([, , path]) => path), ['h0.min.js', 'h1.min.js'])
  comes[1]('copy 1')
  await settledUntil(() => requests.length === 3)
  assert.equal(requests[2][2], 'h2.min.js', 'the next as one came')
  for (const [i, come] of comes.entries()) come(`copy ${i}`)
  await settledUntil(() => renders.length === files.length)
  assert.equal(requests.length, 4)
})

test('a copy the server names as another file\'s, or as none, is refused', async () => {
  togglePrettySource()
  const details = bundleOf({ 'a.min.js': minified, 'b.min.js': `${minified}\n` })
  answers.push({ text: 'var b = 2;\n', source: hashOf('another file') }, { text: 'var b = 2;\n', source: null })
  const copies = () => [prettyCopy(details, managed, 'a.min.js', minified), prettyCopy(details, managed, 'b.min.js', `${minified}\n`)]
  copies()
  await settledUntil(() => copies().every(copy => copy.status !== 'loading'))
  for (const copy of copies()) assert.deepEqual(copy, { status: 'error', message: "The server's copy is of another file than the one open.", retry: true })
})

test('a failure is shown, and asked again only where asking again may succeed', async () => {
  togglePrettySource()
  const details = bundleOf({ 'a.min.js': minified, 'b.min.js': `${minified}\n` })
  answers.push(Object.assign(new Error("This file couldn't be read as code."), { status: 422 }), Object.assign(new Error('Busy'), { status: 429 }))
  prettyCopy(details, managed, 'a.min.js', minified)
  prettyCopy(details, managed, 'b.min.js', `${minified}\n`)
  await settled()
  assert.deepEqual(prettyCopy(details, managed, 'a.min.js', minified), { status: 'error', message: "This file couldn't be read as code.", retry: false })
  assert.equal(prettyCopy(details, managed, 'b.min.js', `${minified}\n`).retry, true)
  togglePrettySource()
  togglePrettySource()
  answers.push('b')
  assert.equal(prettyCopy(details, managed, 'a.min.js', minified).status, 'error', 'a file that is not code stays so')
  assert.equal(prettyCopy(details, managed, 'b.min.js', `${minified}\n`).status, 'loading', 'a busy server is asked again')
  // Until it came and was hashed, which can take any number of turns.
  await settledUntil(() => prettyCopy(details, managed, 'b.min.js', `${minified}\n`).status !== 'loading')
  assert.equal(prettyCopy(details, managed, 'b.min.js', `${minified}\n`).text, 'b')
  assert.equal(requests.length, 3)
})

test('a view asking for more copies than are kept keeps every one it waits for', async () => {
  togglePrettySource()
  // Compare's Diff view: both sides of five minified files, in one paint.
  const files = Array.from({ length: 10 }, (_, i) => `f${i}.min.js`)
  const details = bundleOf(Object.fromEntries(files.map((path, i) => [path, `${minified}${i}`])))
  for (let i = 0; i < files.length; i++) answers.push(`copy ${i}`)
  const paint = () => files.map((path, i) => prettyCopy(details, managed, path, `${minified}${i}`).status)
  assert.deepEqual(new Set(paint()), new Set(['loading']))
  // Each repaints its view once it came and was hashed, which can take any number of turns.
  await settledUntil(() => renders.length === files.length)
  assert.deepEqual(new Set(paint()), new Set(['ready']), 'none dropped while it came')
  await new Promise(resolve => { setTimeout(resolve, 1) })
  assert.deepEqual(new Set(paint()), new Set(['ready']), 'nor on a later paint')
  assert.equal(requests.length, 10, 'and none asked for twice')
})

test('copies that come once their view moved on are dropped past those kept', async () => {
  togglePrettySource()
  // The Code view, one file after another, each asked for in a paint of its own before any came.
  const files = Array.from({ length: 10 }, (_, i) => `g${i}.min.js`)
  const details = bundleOf(Object.fromEntries(files.map((path, i) => [path, `${minified}${i}`])))
  const comes = []
  for (let i = 0; i < files.length; i++) answers.push(new Promise(resolve => { comes.push(resolve) }))
  for (let i = 0; i < files.length; i++) {
    prettyCopy(details, managed, files[i], `${minified}${i}`)
    await new Promise(resolve => { setTimeout(resolve, 1) })
  }
  // In order, each repainting its view once it came and was hashed.
  const painted = renders
  for (const [i, come] of comes.entries()) {
    come(`copy ${i}`)
    await settledUntil(() => painted.length === i + 1)
  }
  answers.push('again')
  assert.equal(prettyCopy(details, managed, files[0], `${minified}0`).status, 'loading', 'the first, dropped once it came, is asked for again')
  assert.equal(requests.length, 11)
  await settledUntil(() => renders.length === files.length + 1)
})

test('a request a session change aborted is asked again on the next paint', async () => {
  togglePrettySource()
  const details = bundleOf({ 'a.min.js': minified })
  answers.push(new DOMException('Managed session changed', 'AbortError'), 'again')
  prettyCopy(details, managed, 'a.min.js', minified)
  await settled()
  assert.deepEqual(renders, [], 'an aborted request paints nothing')
  assert.equal(prettyCopy(details, managed, 'a.min.js', minified).status, 'loading')
  // Hashed as it comes, which can take any number of turns.
  await settledUntil(() => prettyCopy(details, managed, 'a.min.js', minified).status !== 'loading')
  assert.equal(prettyCopy(details, managed, 'a.min.js', minified).text, 'again')
})
