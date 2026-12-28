import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, readFile, readdir, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { after, test } from 'node:test'
import { tempDir } from './_temp-dir.js'

const root = fileURLToPath(new URL('../', import.meta.url))

// What `node build.js build` writes, run on a copy of ui/ in a directory of the tests' own.
async function build() {
  const dir = await tempDir({ after })
  await cp(join(root, 'ui'), join(dir, 'ui'), { recursive: true })
  for (const name of ['client', 'common', 'risk', 'node_modules', 'package.json']) await symlink(join(root, name), join(dir, name))
  await promisify(execFile)(process.execPath, [join(root, 'build.js'), 'build'], { cwd: dir })
  const files = await readdir(join(dir, 'out'))
  return { files, read: name => readFile(join(dir, 'out', name), 'utf8') }
}

const { files, read } = await build()
const view = await read('view.js')
// Each lazy entry's file, by its path, as view.js is told them.
const named = Object.fromEntries([...view.matchAll(/["'`](\.\/[\w-]+\.js)["'`]:["'`](\.\/chunk-[\w-]+-[\da-f]{10}\.js)["'`]/gu)].map(([, path, file]) => [path, file]))

// The files `name` imports as it loads, and those they do.
async function loaded(name, found = new Set()) {
  for (const [, file] of (await read(name)).matchAll(/(?:\bfrom|\bimport)\s*["'`]\.\/([^"'`]+)["'`]/gu)) {
    if (!found.has(file)) await loaded(file, found.add(file))
  }
  return found
}

// The entries ui/ loads lazily, but the brotli fallback, which stands alone.
async function lazyEntries() {
  const paths = new Set()
  for (const file of await readdir(join(root, 'ui'), { recursive: true })) {
    if (!file.endsWith('.js')) continue
    for (const [, path] of (await readFile(join(root, 'ui', file), 'utf8')).matchAll(/\blazy(?:Entry|Template)\('(\.\/[\w-]+\.js)'/gu)) paths.add(path)
  }
  return [...paths].toSorted()
}

test('each lazy entry is under a name of what it holds, which view.js asks for it by, its plain name kept for pages that ask by that', async () => {
  assert.deepEqual(Object.keys(named).toSorted(), await lazyEntries())
  for (const [path, file] of Object.entries(named)) {
    assert.ok(files.includes(file.slice(2)), file)
    // The names of the chunks it imports are in what is hashed.
    assert.equal(file.match(/-(\w+)\.js$/u)[1], createHash('sha256').update(await read(file)).digest('hex').slice(0, 10), file)
    assert.equal((await read(path)).trim(), `export * from '${file}'`)
    for (const chunk of await loaded(file)) assert.match(chunk, /^chunk-[A-Z\d]+\.js$/u, `${file} imports by content alone`)
  }
})

test('the modules listed for an Activity page to load up front are all it needs besides those view.js loads', async () => {
  const held = await loaded('view.js'), needed = new Set()
  for (const file of [named['./client-managed.js'], named['./activity.js']]) {
    needed.add(file.slice(2))
    for (const chunk of await loaded(file)) if (!held.has(chunk)) needed.add(chunk)
  }
  assert.deepEqual(JSON.parse(await read('activity-preload.json')).toSorted(), [...needed].toSorted())
})
