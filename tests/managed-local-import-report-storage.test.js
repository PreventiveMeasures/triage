import './_polyfills.js'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { gzipBytes } from '../common/gzip.js'
import { createManagedLocalImportSource, managedWorkspaceImportDeps } from '../client/managed/local-import.js'
import { computeContentHash } from '../client/sync/objstore-crypto.ts'
import { ManagedLocalImport } from '../ui/managed/local-import.js'
import * as storage from '../client/storage.js'
import * as vault from '../client/passkey-vault.js'
import { importContentKey } from '../client/passkey-crypto.ts'
import { installFiles } from './_opfs-files.js'

const files = installFiles()

for (const [backend, encoding] of [['opfs', 'gzip'], ['localStorage', 'gzip'], ['opfs', 'encrypted'], ['opfs', 'plain']]) {
  test(`reselecting a report after refocus imports current disk bytes despite a warm text cache (${backend}, ${encoding})`, async t => {
    vault.__test__.reset()
    t.after(() => vault.__test__.reset())
    if (encoding === 'encrypted') {
      vault.__test__.setSessionKeyForTesting(await importContentKey(new Uint8Array(32).fill(42)))
      localStorage.setItem('deepview.passkey.v1', JSON.stringify({ enabled: true, credentialId: 'test-cred', prfSalt: 'test', userId: 'test-user' }))
    }
    const name = `${backend}-${encoding}.json`
    const before = '{"findings":[{"id":"before"}]}'
    const after = '{"findings":[{"id":"after"}]}'
    await storage.saveFile(name, before)
    const uploads = []
    const host = { localImportSource: createManagedLocalImportSource(), addController() {}, requestUpdate() {} }
    const ui = new ManagedLocalImport(host, 'report', file => { uploads.push(file) })
    ui.hostConnected()
    t.after(() => ui.hostDisconnected())
    ui.toggle()
    await ui.refresh()
    ui.value = name
    await ui.importSelected()
    assert.equal(await uploads[0].text(), before)
    // A sibling document writes without notifying this realm's registries.
    let bytes = new TextEncoder().encode(after)
    if (encoding !== 'plain') bytes = await gzipBytes(bytes)
    const expectedSyncHash = await computeContentHash(bytes)
    if (encoding === 'encrypted') bytes = await vault.sealForOpfs(bytes, name)
    if (backend === 'opfs') files.set(name, bytes)
    else { files.delete(name); localStorage.setItem('deepview.report:' + name, bytes.toBase64()) }
    assert.equal(await storage.readFile(name), before, 'the ordinary reader still has its cached text')
    globalThis.dispatchEvent(new Event('focus'))
    await ui.refresh()
    ui.value = name
    await ui.importSelected()
    assert.equal(ui.error, '')
    assert.equal(await uploads[1].text(), after)
    assert.equal(await managedWorkspaceImportDeps().reportSyncHash(name), expectedSyncHash,
      'cloud status hashes the current stored representation, without the passkey envelope')
  })
}
