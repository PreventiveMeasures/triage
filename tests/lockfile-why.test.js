// What depends on a package a lockfile locks, as the bundles' dependency
// chains dialog shows it (ui/view/lockfile-why.js), of a lockfile read as the
// lockfile viewer reads one (ui/view/lockfile-read.js).
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import './_polyfills.js'

const { readLockfile } = await import('../ui/view/lockfile-read.js')
const { lockfileWhy } = await import('../ui/view/lockfile-why.js')

const sri = text => `sha512-${createHash('sha512').update(text).digest('base64')}`
const locked = (name, version, dependencies) => ({ version, resolved: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`, integrity: sri(`${name}@${version}`),
  license: 'MIT', ...dependencies ? { dependencies } : {} })

// express 4.18.0 at the root, its own debug 2.6.9 and ms 2.0.0 nested under
// it; debug 4.3.4 and ms 2.1.3 hoisted.
const NPM = `${JSON.stringify({ name: 'app', version: '1.0.0', lockfileVersion: 3, requires: true, packages: {
  '': { name: 'app', version: '1.0.0', dependencies: { express: '^4.0.0', debug: '^4.0.0' } },
  'node_modules/debug': locked('debug', '4.3.4', { ms: '^2.1.1' }),
  'node_modules/express': locked('express', '4.18.0', { debug: '2.6.9' }),
  'node_modules/express/node_modules/debug': locked('debug', '2.6.9', { ms: '2.0.0' }),
  'node_modules/express/node_modules/ms': locked('ms', '2.0.0'),
  'node_modules/ms': locked('ms', '2.1.3'),
} }, null, 2)}\n`

// Each of a graph's links, `from -> to`, sorted.
const linksOf = graph => [...graph.imports].flatMap(([from, to]) => [...to].map(each => `${from} -> ${each}`)).toSorted()

test('a version\'s chains from the project, each copy installed apart, the rest left out', async () => {
  const read = await readLockfile('npm', NPM)
  const old = lockfileWhy(read, { name: 'ms', versions: ['2.0.0'] })
  assert.deepEqual(old.targets, ['node_modules/express/node_modules/ms'])
  assert.deepEqual(linksOf(old), ['link:. -> node_modules/express', 'node_modules/express -> node_modules/express/node_modules/debug',
    'node_modules/express/node_modules/debug -> node_modules/express/node_modules/ms'])
  assert.deepEqual(old.nodes.get('link:.'), { id: 'link:.', name: 'Project', ecosystem: '', version: '1.0.0', own: true, root: true, target: false, location: '.' }, 'the project, its root')
  assert.deepEqual(old.nodes.get('node_modules/express/node_modules/ms'), { id: 'node_modules/express/node_modules/ms', name: 'ms', ecosystem: 'npm', version: '2.0.0',
    own: false, root: false, target: true })
  const every = lockfileWhy(read, { name: 'ms' })
  assert.deepEqual(every.targets.toSorted(), ['node_modules/express/node_modules/ms', 'node_modules/ms'], 'every version, where none is asked')
  assert.equal(every.nodes.size, 6)
  assert.deepEqual(lockfileWhy(read, { name: 'ms', versions: ['9.9.9'] }), { nodes: new Map(), imports: new Map(), importedBy: new Map(), targets: [] }, 'none of a version it locks not')
})

test('a workspace is a root of its own, linked from the project or not, and a cycle keeps each route once', () => {
  const read = {
    importers: { '.': { dependencies: ['link:packages/web'] }, 'packages/web': { version: '1.0.0', dependencies: ['a@1.0.0'] }, 'packages/cli': { dependencies: ['b@1.0.0'] } },
    packages: { 'a@1.0.0': { name: 'a', version: '1.0.0', dependencies: ['b@1.0.0'] }, 'b@1.0.0': { name: 'b', version: '1.0.0', dependencies: ['a@1.0.0', 'gone@1.0.0'] } },
  }
  const graph = lockfileWhy(read, { name: 'b', versions: ['1.0.0'] })
  assert.deepEqual(linksOf(graph), ['a@1.0.0 -> b@1.0.0', 'b@1.0.0 -> a@1.0.0', 'link:. -> link:packages/web', 'link:packages/cli -> b@1.0.0',
    'link:packages/web -> a@1.0.0'])
  assert.deepEqual(['link:packages/web', 'link:packages/cli'].map(id => [graph.nodes.get(id).name, graph.nodes.get(id).root]), [['packages/web', true], ['packages/cli', true]])
})
