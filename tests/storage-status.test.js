// The storage warning (ui/view/storage-status.js): persistence is asked once a
// session, on the first data saved in a browser that may evict it.
import assert from 'node:assert/strict'
import { beforeEach, mock, test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import './_polyfills.js'

mock.module('../ui/view/sidebar.js', { exports: { ensureClientMode() {} } })
mock.module('../ui/view/lazy-dialogs.js', { exports: { openStoragePersistDialog() {} } })

const missing = () => new DOMException('Missing', 'NotFoundError')
const dirs = new Map()
function directory() {
  const files = new Map()
  return {
    getFileHandle(name, { create = false } = {}) {
      if (!files.has(name)) { if (!create) throw missing(); files.set(name, new Uint8Array()) }
      return {
        kind: 'file',
        getFile: () => ({ size: files.get(name).length, arrayBuffer: () => files.get(name).slice().buffer }),
        createWritable() {
          let pending
          return { write(bytes) { pending = bytes.slice() }, close() { files.set(name, pending) }, abort() {} }
        },
      }
    },
    removeEntry(name) { if (!files.delete(name)) throw missing() },
    *entries() { for (const name of [...files.keys()]) yield [name, { kind: 'file' }] },
  }
}
let asked = 0
navigator.storage = {
  persisted: () => false,
  persist() { asked++; return true },
  estimate: () => ({ usage: 1, quota: 2 }),
  getDirectory: () => ({
    getDirectoryHandle(name, { create = false } = {}) {
      if (!dirs.has(name)) { if (!create) throw missing(); dirs.set(name, directory()) }
      return dirs.get(name)
    },
  }),
}

const storage = await import('../client/storage.js')
beforeEach(() => { dirs.clear(); asked = 0 })

// Its own copy of the module, as each session has: it asks once in its life.
async function opensThenSaves(session, save) {
  const { initStorageStatus } = await import(`../ui/view/storage-status.js?${session}`)
  initStorageStatus({ hidden: true, dataset: {}, addEventListener() {}, querySelector: () => ({}) })
  await wait(50)
  assert.equal(asked, 0, 'nothing to keep yet')
  await save()
  await wait(50)
  assert.equal(asked, 1)
  await storage.saveBundle('b.map', '{"sources":["b"]}')
  await wait(50)
  assert.equal(asked, 1)
}

test('the first report saved asks for persistent storage, once', () =>
  opensThenSaves('report', () => storage.saveFile('a.json', '{"findings":[]}')))

test('the first bundle saved asks for persistent storage, once', () =>
  opensThenSaves('bundle', () => storage.saveBundle('a.map', '{"sources":[]}')))
