import './_polyfills.js'
import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createManagedLocalImportSource } from '../client/managed/local-import.js'
import * as storage from '../client/storage.js'
import * as vault from '../client/passkey-vault.js'
import { installFiles } from './_opfs-files.js'

// Independent module registries, as in a sibling tab, sharing only persisted
// bytes and origin-wide Web Locks. No focus/blur/storage event is dispatched.
const sibling = await import('../client/storage.js?background-tab')
let heldRead, heldWrite
const waitFor = (held, name) => { if (held?.name === name) { held.started.resolve(); return held.resume.promise } }
const files = installFiles({ reading: name => waitFor(heldRead, name), writing: name => waitFor(heldWrite, name) })
const key = value => value.replaceAll('/', '_')
const hold = name => ({ name, started: Promise.withResolvers(), resume: Promise.withResolvers() })
beforeEach(() => { files.clear(); localStorage.clear(); vault.__test__.reset(); heldRead = heldWrite = null })

const operations = {
  saveFile: value => sibling.saveFile(value, 'replacement bytes'),
  saveFileBytes: value => sibling.saveFileBytes(value, new TextEncoder().encode('replacement bytes')),
  deleteFile: sibling.deleteFile,
  saveBundle: () => sibling.saveBundle('renamed.stasis', 'original bytes'),
  deleteBundle: sibling.deleteBundle,
}
Object.entries(operations).forEach(([operation, mutate]) => {
  test(`a sibling ${operation} cannot change an import snapshot before handoff`, async () => {
    const kind = operation.endsWith('Bundle') ? 'bundle' : 'report'
    const value = kind === 'report' ? 'selected.json' : (await storage.saveBundle('selected.stasis', 'original bytes')).integrity
    if (kind === 'report') await storage.saveFile(value, 'original bytes')
    const original = files.get(key(value)).slice()
    heldRead = hold(key(value))
    const network = Promise.withResolvers()
    let uploaded
    const importing = createManagedLocalImportSource().importItem(kind, value, file => {
      assert.deepEqual(files.get(key(value)), original, 'disk still matches the snapshot at upload handoff')
      uploaded = file
      return network.promise
    })
    await heldRead.started.promise
    let changed = false
    const writing = mutate(value).then(() => { changed = true; return changed })
    try {
      // An unrelated item completes while the selected item's writer waits.
      await sibling.saveFile('unrelated.json', 'unrelated bytes')
      assert.equal(changed, false)
      assert.equal(uploaded, undefined)
      heldRead.resume.resolve()
      await writing
      assert.equal(await uploaded.text(), 'original bytes')
      if (operation.startsWith('delete')) assert.equal(files.has(key(value)), false)
      // Awaiting the writer before resolving the server response proves the
      // import lock was released at handoff, not after the network operation.
    } finally { heldRead.resume.resolve(); network.resolve(); await importing; await writing }
  })
})

test('an import waits for an already-running sibling replacement and reads its new bytes', async () => {
  const value = 'selected.json'
  await storage.saveFile(value, 'original bytes')
  heldWrite = hold(value)
  const writing = sibling.saveFileBytes(value, new TextEncoder().encode('replacement bytes'))
  await heldWrite.started.promise
  let uploaded
  const importing = createManagedLocalImportSource().importItem('report', value, file => { uploaded = file })
  try {
    await setImmediate()
    assert.equal(uploaded, undefined)
  } finally { heldWrite.resume.resolve(); await writing; await importing }
  assert.equal(await uploaded.text(), 'replacement bytes')
})

test('read, upload and abort failures release the selected item lock', async () => {
  for (const failure of ['corrupt', 'upload', 'abort']) {
    const value = `failure-${failure}.json`
    await storage.saveFile(value, 'original bytes')
    const source = createManagedLocalImportSource()
    const abort = new AbortController()
    if (failure === 'corrupt') files.set(value, new Uint8Array())
    if (failure === 'abort') abort.abort()
    await assert.rejects(source.importItem('report', value, () => Promise.reject(new Error('upload failed')), { signal: abort.signal }))
    await sibling.saveFile(value, 'replacement bytes')
    assert.equal(await storage.readFileFresh(value), 'replacement bytes')
  }
})
