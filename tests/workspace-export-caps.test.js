// A workspace export within the importer's caps, or none: a file past one
// can't be opened again. Needs an OPFS, as bundles are stored nowhere else.
import './_polyfills.js'
import './_password-crypto-mock.js'
import assert from 'node:assert/strict'
import { it } from 'node:test'

const files = new Map()
const missing = () => new DOMException('Missing', 'NotFoundError')
const dir = {
  getFileHandle(name, { create = false } = {}) {
    if (!files.has(name)) { if (!create) throw missing(); files.set(name, new Uint8Array()) }
    return {
      getFile: () => ({ size: files.get(name).length, arrayBuffer: () => files.get(name).slice().buffer, text: () => new TextDecoder().decode(files.get(name)) }),
      createWritable: () => {
        let pending
        return { write: (bytes) => { pending = bytes.slice() }, close: () => files.set(name, pending), abort: () => {} }
      },
    }
  },
  removeEntry(name) { if (!files.delete(name)) throw missing() },
  *entries() { for (const name of [...files.keys()]) yield [name, null] },
}
navigator.storage = { getDirectory: () => ({ getDirectoryHandle: () => dir }) }

const { saveBundle, saveFile } = await import('../client/storage.js')
const { buildRawReportsExportGzip, buildWorkspaceExportBundle } = await import('../client/workspace-export.js')
const { parseWorkspaceBundleBytes } = await import('../client/workspace-import.js')

const workspace = (fields) => ({ id: 'ws', name: 'WS', privateKey: 'key', createdAt: 1, reports: [], bundles: [], ...fields })
const reopened = async ({ blob }, password) => parseWorkspaceBundleBytes(new Uint8Array(await blob.arrayBuffer()), password)

it('writes the bytes of as many bundles as the importer takes, and refuses more', async () => {
  const bundles = []
  for (let i = 0; i < 65; i++) bundles.push((await saveBundle(`b${i}.js`, `bundle ${i}`)).integrity)
  for (const password of [undefined, 'pw']) {
    const full = await buildWorkspaceExportBundle(workspace({ bundles: bundles.slice(0, 64) }), { password, includeBundleBytes: true })
    assert.equal((await reopened(full, password)).bundleBlobs.length, 64)
    await assert.rejects(buildWorkspaceExportBundle(workspace({ bundles }), { password, includeBundleBytes: true }), /at most 64 bundles with their bytes, .* has 65/u)
    const pointers = await buildWorkspaceExportBundle(workspace({ bundles }), { password })
    assert.deepEqual((await reopened(pointers, password)).bundles, bundles)
  }
  const elsewhere = workspace({ bundles: [...bundles.slice(0, 64), 'sha512-not-on-this-device'] })
  assert.equal((await reopened(await buildWorkspaceExportBundle(elsewhere, { includeBundleBytes: true }))).bundleBlobs.length, 64, 'one held elsewhere has no bytes to count')
})

it('refuses a bundle too large for the importer', async () => {
  const { integrity } = await saveBundle('huge.js', 'huge')
  files.set(integrity.replaceAll('/', '_'), new Uint8Array(100 * 1024 * 1024 + 1))
  await assert.rejects(buildWorkspaceExportBundle(workspace({ bundles: [integrity] }), { includeBundleBytes: true }), /huge\.js .*100 MiB/u)
})

it('refuses more reports or bundle references than the importer takes', async () => {
  await saveFile('r.json', '{"findings":[]}')
  const reports = Array.from({ length: 1025 }, () => 'r.json')
  await assert.rejects(buildWorkspaceExportBundle(workspace({ reports })), /at most 1024 reports, .* has 1025/u)
  await assert.rejects(buildRawReportsExportGzip(workspace({ reports })), /at most 1024 reports, .* has 1025/u)
  const bundles = Array.from({ length: 1025 }, (_, i) => `sha512-${i}`)
  await assert.rejects(buildWorkspaceExportBundle(workspace({ bundles })), /at most 1024 bundles, .* has 1025/u)
})
