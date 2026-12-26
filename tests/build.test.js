import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { cp, readFile, readdir, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { test } from 'node:test'
import { tempDir } from './_temp-dir.js'

const root = fileURLToPath(new URL('../', import.meta.url))

// What `node build.js build` writes, run on a copy of ui/ in a directory of the test's own.
async function built(t) {
  const dir = await tempDir(t)
  await cp(join(root, 'ui'), join(dir, 'ui'), { recursive: true })
  for (const name of ['client', 'common', 'risk', 'node_modules', 'package.json']) await symlink(join(root, name), join(dir, name))
  await promisify(execFile)(process.execPath, [join(root, 'build.js'), 'build'], { cwd: dir })
  const files = await readdir(join(dir, 'out'))
  return { files, read: name => readFile(join(dir, 'out', name), 'utf8') }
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

test('each lazy entry is under a name of what it holds, which view.js asks for it by, its plain name kept for pages that ask by that', async t => {
  const { files, read } = await built(t)
  const view = await read('view.js')
  const named = Object.fromEntries([...view.matchAll(/["'`](\.\/[\w-]+\.js)["'`]:["'`](\.\/chunk-[\w-]+-[\da-f]{10}\.js)["'`]/gu)].map(([, path, file]) => [path, file]))
  assert.deepEqual(Object.keys(named).toSorted(), await lazyEntries())
  for (const [path, file] of Object.entries(named)) {
    assert.ok(files.includes(file.slice(2)), file)
    assert.equal((await read(path)).trim(), `export * from '${file}'`)
    for (const [, chunk] of (await read(file)).matchAll(/\bfrom\s*["'`]\.\/([^"'`]+)["'`]/gu)) assert.match(chunk, /^chunk-[A-Z\d]+\.js$/u, `${file} imports by content alone`)
  }
})
