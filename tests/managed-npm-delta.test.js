// The lines a version changes against another, or against none, a whole
// package's (GET /api/npm/delta, server-managed/npm-delta.ts): added and
// removed, of its text files, as git's --numstat counts them, and of each
// file as Compare draws it with the fewest; whether a binary file changed; kept by both sides' integrities, each version's
// access checked as it is asked.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { openSqliteManagedDb } from '../server-managed/db.ts'
import { createManagedRequestHandler } from '../server-managed/http.ts'
import { createSession } from '../server-managed/session.ts'
import { packageOf, registry, withToken } from './_managed-npm.js'
import { readLines } from './_managed-lines.js'

async function fixture(t) {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const config = { sessionCookieName: 'sid', sessionTtlMs: 3600000 }
  const sessions = {}
  for (const [i, role] of ['admin', 'triage'].entries()) {
    const session = await createSession(config, db, { githubUserId: i + 1, login: role, name: null, avatarUrl: null }, Date.now())
    await db.setUserRole(session.userId, role)
    sessions[role] = session
  }
  const handler = createManagedRequestHandler({ db, config, originGate: { isOriginAllowed: () => true }, isShuttingDown: () => false, track() {} })
  // A streamed answer's lines, off a real listener.
  const lines = (path, who = 'triage') => readLines(t, handler, path, sessions[who]?.setCookie.split(';')[0])
  return Object.assign(async (path, who = 'triage') => {
    const session = sessions[who]
    const req = Object.assign(Readable.from([]), { url: path, method: 'GET', headers: session ? { cookie: session.setCookie.split(';')[0] } : {} })
    // ServerResponse exposes Node's EventEmitter contract.
    // eslint-disable-next-line unicorn/prefer-event-target
    const res = Object.assign(new EventEmitter(), { status: 0, headers: {}, body: '', setTimeout() {},
      writeHead(status, headers) { this.status = status; this.headers = headers }, end(value) { this.body = JSON.parse(value); this.writableEnded = true } })
    await handler(req, res)
    return res
  }, { lines, db })
}
const delta = (name, version, otherVersion) => `/api/npm/delta?${new URLSearchParams({ name, version, otherVersion })}`

// Two versions: a script changed, a declaration file changed in types alone,
// one the same, and a binary changed.
const versions = [
  { 'index.js': 'a\nb\n', 'types/index.d.ts': 'export interface A { a: string }\n', 'README.md': 'x\n', 'logo.bin': Buffer.from([0, 1]) },
  { 'index.js': 'a\nc\nd\n', 'types/index.d.ts': 'export interface A { a: number }\n', 'README.md': 'x\n', 'logo.bin': Buffer.from([0, 2]) },
]

test('a version\'s lines against another, and at their fewest, a declaration file changed in types alone none; against none, its whole package\'s; kept, a private one\'s to its readers', async t => {
  const send = await fixture(t)
  withToken(t)
  const calls = registry(t, [packageOf('lib', '1.0.0', versions[0]), packageOf('lib', '1.1.0', versions[1]), packageOf('plain', '1.0.0', { 'a.js': 'a\n' }),
    packageOf('plain', '2.0.0', { 'a.js': 'b\n' }), { ...packageOf('@corp/lib', '1.1.0', versions[1]), private: true }])
  const res = await send(delta('lib', '1.1.0', '1.0.0'))
  assert.equal(res.status, 200)
  assert.deepEqual(res.body, { name: 'lib', version: '1.1.0', otherVersion: '1.0.0', additions: 3, deletions: 2, best: { additions: 2, deletions: 1 },
    binary: true }, 'the script\'s two and one, the declaration file\'s none at their fewest, the binary\'s none, told it changed')
  assert.deepEqual((await send(delta('lib', '1.1.0', '(empty)'))).body, { name: 'lib', version: '1.1.0', otherVersion: null, additions: 5, deletions: 0,
    best: { additions: 4, deletions: 0 }, binary: true }, 'its whole package\'s, an added declaration file holding types alone none at their fewest')
  const plain = (await send(delta('plain', '2.0.0', '1.0.0'))).body
  assert.deepEqual([plain.best, plain.binary], [{ additions: 1, deletions: 1 }, false], 'as published where nothing changes less, nor binary where none is')

  const tarballs = () => calls.filter(call => call.url.endsWith('.tgz')).length
  const read = tarballs()
  assert.equal((await send(delta('lib', '1.1.0', '1.0.0'))).body.additions, 3)
  assert.equal(tarballs(), read, 'kept: neither tarball read again')

  assert.equal((await send(delta('@corp/lib', '1.1.0', '(empty)'))).status, 404, 'a reader without private access gets nothing')
  assert.equal((await send(delta('@corp/lib', '1.1.0', '(empty)'), 'admin')).body.additions, 5)
  assert.equal((await send(delta('lib', '1.1.0', ''))).status, 400)
  assert.equal((await send(delta('lib', '1.1.0', '1.0.0'), null)).status, 401)
})

// Several versions' lines in one request (GET /api/npm/deltas), as a list's
// rows near the viewport ask for them together.
const deltas = asked => `/api/npm/deltas?${new URLSearchParams({ versions: JSON.stringify(asked) })}`
const byAsked = lines => Object.fromEntries(lines.map(line => [`${line.name}@${line.version} ${line.otherVersion}`, line]))

test('several versions\' lines in one request, each as GET delta answers it, as lines as each is counted; a private one\'s to its readers alone; fifty at most', async t => {
  const send = await fixture(t)
  withToken(t)
  registry(t, [packageOf('lib', '1.0.0', versions[0]), packageOf('lib', '1.1.0', versions[1]), { ...packageOf('@corp/lib', '1.1.0', versions[1]), private: true }])
  const asked = [['lib', '1.1.0', '1.0.0'], ['lib', '1.1.0', '(empty)'], ['@corp/lib', '1.1.0', '(empty)'], ['lib', '9.9.9', '1.0.0']]
  // Each as GET delta answers it, of the version asked against.
  const alone = async ([name, version, otherVersion], who) => {
    const res = await send(delta(name, version, otherVersion), who)
    return res.status === 200 ? { ...res.body, otherVersion } : { name, version, otherVersion, error: res.body.error, status: res.status }
  }
  const answer = await send.lines(deltas(asked))
  assert.equal(answer.status, 200)
  assert.equal(answer.headers['content-type'], 'application/x-ndjson')
  assert.ok(answer.ended)
  assert.deepEqual(byAsked(answer.lines), byAsked(await Promise.all(asked.map(one => alone(one)))), 'each as one asked alone, one of no such version refused')
  assert.deepEqual(byAsked(answer.lines)['@corp/lib@1.1.0 (empty)'], { name: '@corp/lib', version: '1.1.0', otherVersion: '(empty)', error: 'package-not-found', status: 404 },
    'a private one refused a reader without access to it')
  const admin = byAsked((await send.lines(deltas(asked), 'admin')).lines)
  assert.deepEqual(admin['@corp/lib@1.1.0 (empty)'], await alone(asked[2], 'admin'), 'counted for one with it')
  assert.equal(admin['@corp/lib@1.1.0 (empty)'].additions, 5)

  assert.equal((await send.lines(deltas(Array.from({ length: 50 }, (_, at) => ['lib', '1.1.0', at % 2 ? '1.0.0' : '(empty)'])))).lines.length, 50, 'fifty at once')
  assert.equal((await send.lines(deltas(Array.from({ length: 51 }, () => asked[0])))).status, 400, 'no more')
  for (const bad of ['/api/npm/deltas', '/api/npm/deltas?versions=x', deltas([]), deltas([['lib', '1.1.0']]), deltas([['lib', '1.1.0', '']]), deltas([['Not A Name', '1.0.0', '(empty)']])]) {
    assert.deepEqual([(await send.lines(bad)).status, (await send(bad)).body], [400, { error: 'bad-package' }], bad)
  }
  assert.equal((await send.lines(deltas(asked), null)).status, 401)
})

test('several versions\' lines each against a version of another package, as the host may name a review\'s base; a private one\'s to its readers alone', async t => {
  const send = await fixture(t)
  withToken(t)
  registry(t, [packageOf('fork', '1.1.0', versions[1]), packageOf('lib', '1.0.0', versions[0]), packageOf('lib', '1.1.0', versions[1]),
    { ...packageOf('@corp/lib', '1.0.0', versions[0]), private: true }])
  const asked = [['fork', '1.1.0', '1.0.0', null, 'lib'], ['fork', '1.1.0', '1.0.0', null, '@corp/lib'], ['fork', '1.1.0', '1.0.0', null, 'fork']]
  const told = lines => Object.fromEntries(lines.map(line => [`${line.otherName ?? line.name}@${line.otherVersion}`, line]))
  const answer = told((await send.lines(deltas(asked))).lines)
  const same = (await send(delta('lib', '1.1.0', '1.0.0'))).body
  assert.deepEqual(answer['lib@1.0.0'], { ...same, best: { additions: same.additions, deletions: same.deletions }, name: 'fork', otherName: 'lib' },
    'counted as the same package\'s two versions are, of the other package\'s named, but for its types, which Compare proves of one package\'s alone')
  assert.deepEqual(answer['@corp/lib@1.0.0'], { name: 'fork', version: '1.1.0', otherVersion: '1.0.0', otherName: '@corp/lib', error: 'package-not-found', status: 404 },
    'a private one refused a reader without access to it')
  assert.deepEqual([answer['fork@1.0.0'].error, answer['fork@1.0.0'].otherName], ['package-not-found', undefined], 'its own package named so, as none is')
  assert.equal(told((await send.lines(deltas(asked), 'admin')).lines)['@corp/lib@1.0.0'].additions, 3, 'counted for one with it')
  for (const bad of [[['fork', '1.1.0', '(empty)', null, 'lib']], [['fork', '1.1.0', '1.0.0', null, 'Not A Name']], [['fork', '1.1.0', '1.0.0', 'x', 'lib']],
    [['fork', '1.1.0', '1.0.0', null]]]) {
    assert.equal((await send.lines(deltas(bad))).status, 400, JSON.stringify(bad))
  }
})

test('a binary file added, removed or changed is told of, one moved as it was not; one kept before binary files were told of worked out again', async () => {
  const { npmDelta } = await import('../server-managed/npm-delta.ts')
  const side = (integrity, files) => ({ integrity, files: () => Promise.resolve(Object.entries(files).map(([path, bytes]) => ({ path, bytes: Buffer.from(bytes) }))) })
  const icon = [0, 3], logo = [0, 1, 2]
  const base = side('sha512-bin-base', { 'a.js': 'a\n', 'logo.png': logo, 'icon.png': icon })
  const binary = async (integrity, files) => (await npmDelta(base, side(integrity, files))).binary
  assert.equal(await binary('sha512-bin-moved', { 'a.js': 'b\n', 'img/logo.png': logo, 'img/icon.png': icon }), false, 'moved as they were')
  assert.equal(await binary('sha512-bin-swapped', { 'a.js': 'a\n', 'logo.png': icon, 'icon.png': logo }), false, 'each where the other was')
  assert.equal(await binary('sha512-bin-changed', { 'a.js': 'a\n', 'logo.png': [0, 1, 3], 'icon.png': icon }), true)
  assert.equal(await binary('sha512-bin-removed', { 'a.js': 'a\n', 'logo.png': logo }), true)
  assert.equal(await binary('sha512-bin-added', { 'a.js': 'a\n', 'logo.png': logo, 'icon.png': icon, 'font.woff': [0, 4] }), true)
  assert.equal(await binary('sha512-bin-copied', { 'a.js': 'a\n', 'logo.png': logo, 'copy.png': logo }), true, 'one in place of another the same as a third')
  // Many moved, each to where another was, matched by their digests.
  const many = Array.from({ length: 5000 }, (_, at) => [0, at >> 8, at & 255])
  const manyBase = side('sha512-bin-many', Object.fromEntries(many.map((bytes, at) => [`a/${at}.bin`, bytes])))
  const reversed = side('sha512-bin-reversed', Object.fromEntries(many.map((bytes, at) => [`b/${many.length - 1 - at}.bin`, bytes])))
  assert.equal((await npmDelta(manyBase, reversed)).binary, false)
  const written = []
  const kept = { read: () => Promise.resolve({ value: { additions: 1, deletions: 0, typeless: null } }), write: (key, value) => { written.push(value); return Promise.resolve() } }
  const told = await npmDelta(null, side('sha512-bin-old', { 'a.js': 'a\n', 'logo.png': logo }), kept)
  assert.deepEqual([told.binary, written.map(value => value.binary)], [true, [true]], 'one kept before worked out again, and kept so')
})

// A source map of one source, its text and names so.
const mapOf = (text, names = []) => `${JSON.stringify({ version: 3, sources: ['a.js'], sourcesContent: [`${text}\n`], names, mappings: 'AAAA;AACA' })}\n`
// A minified script, its function's parameter and its callback's named so.
const minifiedAs = (param, item) => `var a=[${Array.from({ length: 400 }, (_, i) => i).join(',')}];function f(${param}){return a.map(${item}=>${item}*${param})}export{f};\n`
// A declaration file whose one signature its printer wraps, its types named so.
const signed = (options, client, result, end) => `import { Q } from 'q'\nexport declare function use<TData = unknown, TError = Error, TKey extends string = string>(options: ${options}<TData, TError, TKey>, client?: ${client}): ${result}<TData, TError>\nexport default use${end}\n`

test('each file at its fewest lines added, then removed, as Compare can draw it: as published, its type-only and whitespace changes hidden, pretty-printed, its renamed names hidden', async () => {
  const { npmDelta } = await import('../server-managed/npm-delta.ts')
  const side = (integrity, files) => ({ integrity, files: () => Promise.resolve(Object.entries(files).map(([path, text]) => ({ path, bytes: Buffer.from(text) }))) })
  // Each file's two sides, its lines as published, and at their fewest.
  const files = {
    'call.js': ['call(first, second, third)\nother()\n', 'call(\n  first,\n  second,\n  fourth\n)\nother()\n', [5, 1], [1, 1]],
    'indent.js': ['if (a) {\n  b()\n}\n', 'if (a) {\n    b()\n}\n', [1, 1], [0, 0]],
    'mixed.sh': ['if a; then\n  b\nfi\n', 'if a; then\n\tb\nfi\n', [1, 1], [1, 1], 'blanks of more than one kind changing shown'],
    'indent.py': ['if a:\n  b()\n', 'if a:\n    b()\n', [1, 1], [1, 1], 'indentation that means something shown'],
    'data.json': ['{"a":1,"b":2,"c":3}\n', '{"a":1,\n"b":5,\n"c":6}\n', [3, 1], [2, 2], 'printed as Compare indents JSON, not folded where that saves few lines'],
    'min.js': ['a(1);b(2)\n', 'a(3);b(4)\n', [1, 1], [1, 1], 'not printed where that adds more'],
    'blank.js': ['a()\nb()\n', 'a()\n\nb()\nc()\n', [2, 0], [1, 0], 'printed, a blank line one side alone has not counted'],
    'added.js': ['', 'call(\n  first\n)\n', [3, 0], [3, 0], 'one side alone not printed'],
    'types/a.d.ts': ['export interface A { a: string }\n', 'import { B } from \'./b\'\nexport interface A { a: B }\nexport interface C { c: number }\n', [3, 1], [1, 0],
      'types but for what runs: those lines alone, as Compare hides type-only changes'],
    'types/new.d.ts': ['', 'import { B } from \'./b\'\nexport interface N { b: B }\n', [2, 0], [1, 0], 'added, types but for what runs'],
    'types/use.d.ts': [signed('Options', 'Client', 'Result', ''), signed('Opts', 'Clients', 'Results', ';'), [2, 2], [0, 0],
      'printed onto more lines, but for what runs alike: none, though its diff unfolded is no smaller'],
    'dist/app.min.js': [minifiedAs('b', 'c'), minifiedAs('d', 'e'), [1, 1], [0, 0], 'minified, its renamed names hidden'],
    'dist/app.js.map': [mapOf('a'), mapOf('b'), [1, 1], [1, 1], 'a source map as published, its listing no shorter'],
    'dist/names.js.map': [mapOf('a', ['a']), mapOf('a', ['a', 'b']), [1, 1], [1, 0], 'a source map listed, where that removes fewer'],
    'added.json': ['', '{\n"a": 1,\n"b": 2\n}\n', [4, 0], [4, 0], 'added JSON not folded where that saves few lines'],
  }
  for (const [path, [before, after, published, fewest, why]] of Object.entries(files)) {
    const told = await npmDelta(side(`sha512-fewest-${path}`, before ? { [path]: before } : {}), side(`sha512-fewest-other-${path}`, { [path]: after }))
    assert.deepEqual([told.additions, told.deletions, told.best.additions, told.best.deletions], [...published, ...fewest], `${path}: ${why ?? ''}`)
  }
})

test('JSON counted folded only where Compare offers that: where a file but a package.json folds more than ten lines and a tenth of a side\'s and of its diff\'s, a package.json then too', async () => {
  const { npmDelta } = await import('../server-managed/npm-delta.ts')
  const side = (integrity, files) => ({ integrity, files: () => Promise.resolve(Object.entries(files).map(([path, text]) => ({ path, bytes: Buffer.from(text) }))) })
  // Items two spaces deep, each four lines, two of them changed; folded, one.
  const items = (count, name, from = 0) => `${JSON.stringify({ items: Array.from({ length: count }, (_, id) => ({ id: id + from, name: `${name} ${id}` })) }, null, 2)}\n`
  const pkg = [items(20, 'item'), items(20, 'thing', 100)], small = ['{"a":1,"b":[1,2]}\n', '{"a":2,"b":[1,3]}\n']
  const best = async (name, files) => (await npmDelta(side(`sha512-folds-${name}`, Object.fromEntries(files.map(([path, [before]]) => [path, before]))),
    side(`sha512-folds-other-${name}`, Object.fromEntries(files.map(([path, [, after]]) => [path, after]))))).best
  assert.deepEqual(await best('alone', [['package.json', pkg]]), { additions: 40, deletions: 40 }, 'a package.json alone, as it would fold')
  assert.deepEqual(await best('small', [['package.json', pkg], ['small.json', small]]), { additions: 41, deletions: 41 }, 'beside JSON folding too few lines')
  assert.deepEqual(await best('offered', [['package.json', pkg], ['data/items.json', [items(15, 'item'), items(15, 'thing', 100)]]]), { additions: 35, deletions: 35 },
    'beside JSON folding enough, both folded')
})

test('where Compare proves no types nor prints code, as of a patched version, a file counts no such way, apart from the same two counted alike', async () => {
  const { npmDelta } = await import('../server-managed/npm-delta.ts')
  const side = (integrity, files) => ({ integrity, files: () => Promise.resolve(Object.entries(files).map(([path, text]) => ({ path, bytes: Buffer.from(text) }))) })
  const before = { 'call.js': 'call(first, second, third)\n', 'types.d.ts': 'export interface A { a: string }\n' }
  const after = { 'call.js': 'call(\n  first,\n  second,\n  fourth\n)\n', 'types.d.ts': 'export interface A { a: number }\n' }
  const drawn = await npmDelta(side('sha512-drawn-base', before), side('sha512-drawn-other', after))
  assert.deepEqual(drawn.best, { additions: 1, deletions: 1 }, 'where it does, printed, and the types none')
  const apart = await npmDelta(side('sha512-drawn-base', before), side('sha512-drawn-other', after), null, false)
  assert.deepEqual([apart.additions, apart.deletions, apart.best], [6, 2, { additions: 6, deletions: 2 }], 'the same two apart, not the count alike')
})

test('Compare\'s copies read where kept, those printed kept for it; a count not all printed in time told partial, held, not kept', async t => {
  const { npmDelta } = await import('../server-managed/npm-delta.ts')
  const side = (integrity, files, copies = null) => ({ integrity, copies, files: () => Promise.resolve(Object.entries(files).map(([path, text]) => ({ path, bytes: Buffer.from(text) }))) })
  const after = { 'call.js': 'call(\n  first,\n  second,\n  fourth\n)\nother()\n' }, before = { 'call.js': 'call(first, second, third)\nother()\n' }
  const kept = [], printed = { text: 'call(first, second, fourth);\nother();\n', blank: [] }
  const copies = copy => ({ kept: () => Promise.resolve(copy), keep: (path, bytes, made) => { kept.push([path, Buffer.from(bytes).toString(), made]); return Promise.resolve() } })
  // The base's kept copy the other's as printed, so its count is none where it is read.
  const told = await npmDelta(side('sha512-copies-base', before, copies(printed)), side('sha512-copies-other', after, copies(null)))
  assert.deepEqual([told.best, kept], [{ additions: 0, deletions: 0 }, [['call.js', after['call.js'], printed]]], 'the base\'s read, the other\'s printed and kept')

  const store = { read: () => Promise.resolve(null), write: (key, row) => { written.push(row); return Promise.resolve() } }, written = []
  const now = Date.now()
  t.mock.method(Date, 'now', () => now - 50_000)
  const late = await npmDelta(side('sha512-late-base', before), side('sha512-late-other', after), store)
  t.mock.restoreAll()
  assert.deepEqual([late.best, late.partial, written], [{ additions: 5, deletions: 1 }, true, []], 'none printed in time')
  assert.equal(await npmDelta(side('sha512-late-base', before), side('sha512-late-other', after), store), late, 'held')
})

test('a symlink is no text to count, and told of as a binary file is', async () => {
  const { npmDelta } = await import('../server-managed/npm-delta.ts')
  const side = (integrity, link) => ({ integrity, files: () => Promise.resolve([{ path: 'index.js', bytes: Buffer.from(link), link }]) })
  const told = await npmDelta(side('sha512-link-base', 'a.js'), side('sha512-link-retarget', '../other/a.js'))
  assert.deepEqual([told.additions, told.deletions, told.binary], [0, 0, true])
})

test('a delta\'s files are read only once its turn comes, two at a time, and one asked again meanwhile shares the first\'s', async () => {
  const { npmDelta } = await import('../server-managed/npm-delta.ts')
  const read = []
  const held = []
  const side = (integrity, text, hold = false) => ({ integrity, files: () => {
    read.push(integrity)
    const files = [{ path: 'index.js', bytes: Buffer.from(text) }]
    return hold ? new Promise(resolve => { held.push(() => resolve(files)) }) : Promise.resolve(files)
  } })
  const first = npmDelta(null, side('sha512-one', 'a\n', true))
  const again = npmDelta(null, side('sha512-one', 'a\n', true))
  const second = npmDelta(null, side('sha512-two', 'a\nb\n', true))
  const third = npmDelta(null, side('sha512-three', 'a\nb\nc\n'))
  await new Promise(resolve => { setTimeout(resolve, 20) })
  assert.deepEqual(read, ['sha512-one', 'sha512-two'], 'the third\'s files not read while two are counted, nor the first\'s twice')
  for (const release of held) release()
  assert.deepEqual(await Promise.all([first, again, second, third]).then(answers => answers.map(answer => answer.additions)), [1, 1, 2, 3])
  assert.deepEqual(read, ['sha512-one', 'sha512-two', 'sha512-three'])
})

test('a delta holds its turn till both sides\' files are read, though one fails first', async () => {
  const { npmDelta } = await import('../server-managed/npm-delta.ts')
  const read = []
  const releases = []
  const held = name => () => { read.push(name); return new Promise(resolve => { releases.push(() => resolve([{ path: 'index.js', bytes: Buffer.from('a\n') }])) }) }
  const failing = npmDelta({ integrity: 'sha512-fail-base', files: () => { read.push('fail-base'); return Promise.reject(new Error('gone')) } },
    { integrity: 'sha512-fail-other', files: held('fail-other') })
  const busy = npmDelta(null, { integrity: 'sha512-busy', files: held('busy') })
  const waiting = npmDelta(null, { integrity: 'sha512-waiting', files: held('waiting') })
  await new Promise(resolve => { setTimeout(resolve, 20) })
  assert.deepEqual(read, ['fail-base', 'fail-other', 'busy'], 'the third waits, the first\'s other side still read')
  releases[0]()
  await assert.rejects(failing, /gone/u)
  await new Promise(resolve => { setTimeout(resolve, 20) })
  assert.deepEqual(read, ['fail-base', 'fail-other', 'busy', 'waiting'], 'its turn given up once both are')
  for (const release of releases.slice(1)) release()
  await new Promise(resolve => { setTimeout(resolve, 20) })
  for (const release of releases.slice(2)) release()
  await Promise.all([busy, waiting])
})

test('a delta asked again while where it is kept is still being looked in shares the first\'s look and work, even where its own look would have ended after that work', async () => {
  const { npmDelta } = await import('../server-managed/npm-delta.ts')
  const [looks, read] = [[], []]
  const kept = { read() { return new Promise(resolve => { looks.push(resolve) }) }, write: () => Promise.resolve() }
  const side = { integrity: 'sha512-four', files() { read.push('sha512-four'); return Promise.resolve([{ path: 'index.js', bytes: Buffer.from('a\n') }]) } }
  const [first, again] = [npmDelta(null, side, kept), npmDelta(null, side, kept)]
  looks[0](null)
  assert.equal((await first).additions, 1)
  looks[1]?.(null)
  assert.equal((await again).additions, 1)
  assert.deepEqual([looks.length, read], [1, ['sha512-four']], 'looked for once, its files read once')
})

test('several versions\' lines, each kept by their names and versions too, for a team\'s Dependencies to tell without asking npm; a private one\'s apart', async t => {
  const send = await fixture(t)
  withToken(t)
  registry(t, [packageOf('lib', '1.0.0', versions[0]), packageOf('lib', '1.1.0', versions[1]), { ...packageOf('@corp/lib', '1.1.0', versions[1]), private: true }])
  const { npmVersionDeltaStore, privateVersionDeltaStore } = await import('../server-managed/npm-kept.ts')
  const { keptVersionDeltas, versionDeltaKey } = await import('../server-managed/npm-delta.ts')
  const kept = keys => keptVersionDeltas(keys, npmVersionDeltaStore(send.db))
  const keys = [versionDeltaKey('lib', '1.1.0', 'lib', '1.0.0'), versionDeltaKey('lib', '1.1.0', 'lib', '(empty)'), versionDeltaKey('@corp/lib', '1.1.0', '@corp/lib', '(empty)')]
  assert.equal((await kept(keys)).size, 0)
  const told = byAsked((await send.lines(deltas([['lib', '1.1.0', '1.0.0'], ['lib', '1.1.0', '(empty)'], ['@corp/lib', '1.1.0', '(empty)']]), 'admin')).lines)
  const found = await kept(keys)
  assert.deepEqual(found.get(keys[0]), { additions: told['lib@1.1.0 1.0.0'].additions, deletions: told['lib@1.1.0 1.0.0'].deletions,
    best: told['lib@1.1.0 1.0.0'].best, binary: told['lib@1.1.0 1.0.0'].binary }, 'as told')
  assert.ok(found.has(keys[1]), 'against none too')
  assert.equal(told['@corp/lib@1.1.0 (empty)'].additions, 5, 'a private one counted for its reader')
  assert.ok(!found.has(keys[2]), 'but not kept by its name with public ones')
  assert.equal((await keptVersionDeltas(keys, privateVersionDeltaStore(send.db))).get(keys[2])?.additions, 5,
    'kept by its name apart, for those reading a repository locking it to be told it')
  assert.ok(!(await keptVersionDeltas(keys, privateVersionDeltaStore(send.db))).has(keys[0]), 'none public there')
  const { VERSION_DELTA_KEPT_MS } = await import('../server-managed/npm-kept.ts')
  assert.equal((await keptVersionDeltas(keys, npmVersionDeltaStore(send.db), Date.now() + VERSION_DELTA_KEPT_MS)).size, 0, 'none read past a month, pruned or not')
})

test('the lines counted already of the versions dependencies\' answers list wanting reviews, as their rows count them: by their names, else their integrities, then kept by their names; patched ones and those against another package\'s version told with their patch and base', async t => {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const { npmDeltaStore, npmVersionDeltaStore, npmVersionStore, privateVersionDeltaStore } = await import('../server-managed/npm-kept.ts')
  const { countedDeltas, deltaKey, keptVersionDeltas, versionDeltaKey } = await import('../server-managed/npm-delta.ts')
  const counts = additions => ({ additions, deletions: 1, best: { additions, deletions: 1 }, binary: false })
  const hash = 'a'.repeat(64)
  const wants = (name, more = {}) => ({ name, version: '2.0.0', source: 'registry', reviews: 0, ...more })
  const answer = (added, review = {}) => ({ lockfiles: [{ paths: ['pnpm-lock.yaml'], added, unreviewed: [] }], review: { required: 1, ...review } })
  const byName = npmVersionDeltaStore(db)
  await byName.write(versionDeltaKey('plain', '2.0.0', 'plain', '1.0.0'), counts(1), Date.now())
  await byName.write(versionDeltaKey('patched', '2.0.0', 'patched', '2.0.0', hash), counts(2), Date.now())
  await byName.write(versionDeltaKey('renamed', '2.0.0', 'old-name', '1.0.0'), counts(3), Date.now())
  await privateVersionDeltaStore(db).write(versionDeltaKey('@corp/secret', '2.0.0', '@corp/secret', '1.0.0'), counts(5), Date.now())
  // One by its integrities alone, patched, as npm told of both sides within a day.
  for (const version of ['1.0.0', '2.0.0']) await npmVersionStore(db).write('fresh', version, { name: 'fresh', version, dist: { integrity: `sha512-fresh-${version}`, shasum: 'x' } })
  await npmDeltaStore(db).write(deltaKey('sha512-fresh-1.0.0', `sha512-fresh-2.0.0 patch:${hash}`, false), counts(4), Date.now())
  const told = await countedDeltas(db, [
    answer([wants('plain', { was: ['1.0.0'] }), wants('patched', { was: ['2.0.0'], patch: { hash } }), wants('fresh', { was: ['1.0.0'], patch: { hash } }),
      wants('uncounted', { was: ['1.0.0'] }), wants('passed', { was: ['1.0.0'], reviews: 1 }), wants('@corp/secret', { was: ['1.0.0'] })]),
    answer([wants('renamed', { base: { name: 'old-name', version: '1.0.0' } })], { reviewedBases: true }),
  ])
  assert.deepEqual(told.toSorted((a, b) => a[0].localeCompare(b[0])), [
    ['@corp/secret', '2.0.0', '1.0.0', counts(5)],
    ['fresh', '2.0.0', '1.0.0', hash, 'fresh', counts(4)],
    ['patched', '2.0.0', '2.0.0', hash, 'patched', counts(2)],
    ['plain', '2.0.0', '1.0.0', counts(1)],
    ['renamed', '2.0.0', '1.0.0', null, 'old-name', counts(3)],
  ], 'one as ever, a private one too, as its answer is of a repository locking it; one patched against itself unpatched, one against the version it was, and one against another package\'s version the host names, each with its patch and base; none uncounted, nor of one passed')
  assert.ok((await keptVersionDeltas([versionDeltaKey('fresh', '2.0.0', 'fresh', '1.0.0', hash)], byName)).size === 1, 'that found by its integrities kept by its names too')
})
