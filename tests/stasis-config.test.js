import assert from 'node:assert/strict'
import { test } from 'node:test'
import { configEntries, configEntryKey, namesEntry, namesLockfiles, parseStasisConfig } from '../server-managed/stasis-config.ts'

const config = (entries, directory) => parseStasisConfig(JSON.stringify({ entries }), directory)
const keys = (entries, directory) => config(entries, directory).entries.map(({ key }) => key)

test('stasis.config.json without entries lists none', () => {
  assert.equal(parseStasisConfig('{}'), null)
  assert.equal(parseStasisConfig(JSON.stringify({ scope: 'full', resources: ['png'] })), null)
  assert.deepEqual(keys({}), [])
})

test('entries name paths within the file’s directory, as `stasis bundle` there resolves them', () => {
  assert.equal(configEntryKey('', './src//index.ts'), 'src/index.ts')
  assert.equal(configEntryKey('packages/app', 'src/../bin/cli.js'), 'bin/cli.js')
  assert.equal(configEntryKey('packages/app', '../app/index.ts'), 'index.ts')
  assert.equal(configEntryKey('packages/app', '.'), '.')
  assert.deepEqual(keys({ './src/index.ts': { conditions: 'node' }, 'bin/cli.js': { babel: true }, 'x.js': { unknown: 1 } }, 'app'),
    ['src/index.ts', 'bin/cli.js', 'x.js'], 'their options are Stasis’s to check')
  for (const [directory, entry] of [['', '../x.js'], ['', '/x.js'], ['packages/app', '../other/x.js'], ['packages/app', 'src/../../x.js']]) {
    assert.equal(configEntryKey(directory, entry), null, `${directory}: ${entry}`)
    assert.throws(() => config({ [entry]: {} }, directory), /must be a path relative to the directory of stasis\.config\.json, within it/u)
  }
  assert.throws(() => config({ 'src/index.ts': {}, './src/index.ts': {} }, 'app'),
    /app\/stasis\.config\.json: entries "\.\/src\/index\.ts" names the same entry as "src\/index\.ts"/u)
})

test('a key holding a `*` is a pattern of it; one of glob syntax but no `*` is its path, and one of other syntax beside a `*` names none here', () => {
  assert.deepEqual(config({
    './src//*.ts': {}, 'app/[id]/page.tsx': {}, 'a?.js': {}, 'src/**/*.ts': {}, '**': {}, 'src/*.{js,ts}': {}, 'lib/*.[jt]s': {}, '*.@(js|ts)': {}, 'x/*(a).js': {}, 'lib/*/': {}, 'bin/*': {},
  }, 'app').entries, [
    { entry: './src//*.ts', key: 'src/*.ts', pattern: true },
    { entry: 'app/[id]/page.tsx', key: 'app/[id]/page.tsx', pattern: false },
    { entry: 'a?.js', key: 'a?.js', pattern: false },
    { entry: 'bin/*', key: 'bin/*', pattern: true },
  ])
  assert.deepEqual(config({ 'src/**/*.ts': {}, 'bin/*': {}, 'lib/*/': {} }).unexpanded, ['src/**/*.ts', 'lib/*/'], 'those skipped')
  assert.deepEqual(keys({ '*.ts': {}, './*.js': {}, '.*.js': {} }), ['*.ts', '*.js', '.*.js'])
})

test('a pattern names the paths it matches, a `*` within a name, never a leading `.`, nor in a node_modules', () => {
  const named = (entries, paths, directory) => paths.filter(path => namesEntry(config(entries, directory), path))
  assert.deepEqual(named({ 'src/*.ts': {} }, ['src/a.ts', 'src/a.d.ts', 'src/.a.ts', 'src/.ts', 'src/x/a.ts', 'src/a.tsx', 'a.ts', 'src/*.ts']),
    ['src/a.ts', 'src/a.d.ts', 'src/*.ts'])
  assert.deepEqual(named({ '*/index.js': {} }, ['lib/index.js', 'node_modules/index.js', '.hidden/index.js', 'index.js', 'a/b/index.js']), ['lib/index.js'])
  assert.deepEqual(named({ 'node_modules/*/index.js': {} }, ['node_modules/a/index.js']), [], 'as Stasis globs none in a node_modules')
  assert.deepEqual(named({ '.*.js': {} }, ['.eslintrc.js', 'a.js']), ['.eslintrc.js'])
  assert.deepEqual(named({ 'v1.0*-(x)$.js': {} }, ['v1.0-(x)$.js', 'v1.0a-(x)$.js', 'v1x0-(x)$.js']), ['v1.0-(x)$.js', 'v1.0a-(x)$.js'], 'the rest of a pattern is as written')
  assert.deepEqual(named({ 'a*b*c.ts': {} }, ['abc.ts', 'aXbYc.ts', 'abbc.ts', 'ab.ts']), ['abc.ts', 'aXbYc.ts', 'abbc.ts'])
  assert.deepEqual(named({ 'src/**/*.ts': {}, 'src/*.{js,ts}': {} }, ['src/a.ts', 'src/a.js', 'src/x/a.ts']), [], 'none of a pattern not told here')
  assert.deepEqual(named({ 'app/[id].ts': {} }, ['app/[id].ts', 'app/i.ts']), ['app/[id].ts'])
  assert.deepEqual(named({ '*.ts': {} }, ['index.ts', 'src/index.ts'], 'app'), ['index.ts'], 'as a path from the file’s directory')
})

test('a pattern naming an entry named otherwise is refused, as Stasis refuses it', () => {
  const both = config({ 'src/*.ts': {}, './src/main.ts': {} }, 'app')
  assert.equal(namesEntry(both, 'src/other.ts'), true)
  assert.throws(() => namesEntry(both, 'src/main.ts'), /^Error: app\/stasis\.config\.json: entries "\.\/src\/main\.ts" names the same entry as "src\/\*\.ts": src\/main\.ts$/u)
  assert.throws(() => namesEntry(config({ 'src/*.ts': {}, 'src/m*': {} }), 'src/main.ts'), /entries "src\/m\*" names the same entry as "src\/\*\.ts": src\/main\.ts/u)
  assert.equal(namesEntry(config({ 'src/*.ts': {}, 'src/m*': {} }), 'src/other.ts'), true)
  assert.throws(() => config({ 'src/*.ts': {}, './src/*.ts': {} }), /entries "\.\/src\/\*\.ts" names the same entry as "src\/\*\.ts"/u)
})

test('a pattern holding a `.` or `..` but a leading `./` is refused, as Stasis globs none', () => {
  for (const entry of ['src/./*.ts', 'src/../*.ts', '../app/*.ts', 'src/*/../a.ts', 'src/./[id].ts', 'a/{.,b}/c.ts']) {
    assert.throws(() => config({ [entry]: {} }, 'app'), /entries .*: a glob pattern may hold no \. or \.\. segment but a leading \.\//u, entry)
  }
  assert.throws(() => config({ '/src/*.ts': {} }), /within it/u)
  assert.deepEqual(keys({ 'src/./index.ts': {}, '../app/index.ts': {} }, 'app'), ['src/index.ts', 'index.ts'], 'a path’s are resolved')
})

// A lister of the directories `paths` are in, by each one's names.
const lister = (paths, listed = []) => directory => {
  listed.push(directory)
  const prefix = directory ? `${directory}/` : ''
  const names = new Map()
  for (const each of paths.filter(path => path.startsWith(prefix))) {
    const [name, ...rest] = each.slice(prefix.length).split('/')
    names.set(name, names.get(name) || rest.length > 0)
  }
  return Promise.resolve(names.size > 0 ? [...names].map(([name, isDirectory]) => ({ name, directory: isDirectory })) : null)
}

test('the entries a config names are its keys’ paths in its order, a pattern’s matches in its place, by path', async () => {
  const paths = ['src/z.ts', 'src/a.ts', 'src/a.d.ts', 'src/.hidden.ts', 'src/sub/x.ts', 'lib/index.js', 'pkg/main.js', '.hidden/index.js',
    'node_modules/dep/index.js', 'contracts/Token.sol', 'contracts/lib/A.sol']
  const listed = []
  assert.deepEqual(await configEntries(config({ 'b.js': {}, 'src/*.ts': {}, 'a.js': {}, '*/index.js': {}, 'none/*.js': {}, 'contracts/*': {}, 'src/**/*.ts': {} }), lister(paths, listed)),
    ['b.js', 'src/a.d.ts', 'src/a.ts', 'src/z.ts', 'a.js', 'lib/index.js', 'contracts/Token.sol', 'contracts/lib'])
  assert.deepEqual(listed.toSorted(), ['', '', '', '', 'contracts', 'contracts', 'lib', 'pkg', 'src', 'src'], 'never a node_modules, nor a dot directory, nor one not there')
  assert.deepEqual(await configEntries(config({ 'src/*.ts': {} }), () => Promise.resolve(null)), [], 'a pattern matching none names no file')
  await assert.rejects(configEntries(config({ 'src/a.ts': {}, 'src/*.ts': {} }), lister(paths)),
    /^Error: stasis\.config\.json: entries "src\/\*\.ts" names the same entry as "src\/a\.ts": src\/a\.ts$/u)
  await assert.rejects(configEntries(config({ 'src/*.ts': {}, '*/a.ts': {} }), lister(paths)), /entries "\*\/a\.ts" names the same entry as "src\/\*\.ts": src\/a\.ts/u)
})

test('one whose entries Stasis can’t tell is refused', () => {
  assert.throws(() => parseStasisConfig('{'), /stasis\.config\.json is not valid JSON/u)
  for (const entries of [[], 'index.js', null]) {
    assert.throws(() => parseStasisConfig(JSON.stringify({ entries }), 'app'), /app\/stasis\.config\.json: entries must be an object/u, JSON.stringify(entries))
  }
})

test('a stasis.config.json names the lockfiles to lay out where it has lockfiles, whatever Stasis makes of them', () => {
  assert.equal(namesLockfiles(JSON.stringify({ lockfiles: ['soldeer.lock'] })), true)
  assert.equal(namesLockfiles(JSON.stringify({ lockfiles: 'soldeer.lock', entries: {} })), true, 'Stasis refuses it, saying why')
  for (const text of ['{}', JSON.stringify({ entries: { 'a.sol': {} } }), '[]', 'null', '{not json']) assert.equal(namesLockfiles(text), false, text)
})
