// The sync badge's re-check of the cloud (ui/view/dialogs/objstore-recovery-dialog.js),
// its download prompt (sync-download-dialog.js) opened from it.
import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import './_polyfills.js'
import { templateText } from './_lit.js'

let checked = [], refused = new Set()
const downloads = []
const fetched = identifier => { downloads.push(identifier); return Promise.resolve(refused.has(identifier) ? { ok: false, reason: 'offline' } : { ok: true }) }
// The dialogs opened, latest last, and what each resolves.
const opened = []
class TestDialog {
  static styles = []
  _finish(result) { this.resolve(result) }
  requestUpdate() {}
  frame(_title, body) { return body }
}
mock.module('../client/index.js', { namedExports: { addBundleToWorkspace: () => Promise.resolve(), state: {} } })
mock.module('../ui/view/client-sync.js', { namedExports: {
  recheckRemoteStorage: () => Promise.resolve({ items: checked }), resolveReportDifference() {},
  downloadFileFromRemote: (_workspace, name) => fetched(name), fetchBundleFromRemote: (_workspace, integrity) => fetched(integrity),
} })
mock.module('../ui/view/ingest.js', { namedExports: { switchToWorkspace() {} } })
mock.module('../ui/view/file-display.js', { namedExports: { isLinksFile: () => false } })
mock.module('../ui/view/dialogs/app-dialog.js', { namedExports: { AppDialog: TestDialog, defineDialog: (tag, type) => {
  customElements.define(tag, type)
  return props => new Promise(resolve => { opened.push(Object.assign(new type(), props, { resolve })) })
} } })
const { openObjstoreRecoveryDialog } = await import('../ui/view/dialogs/objstore-recovery-dialog.js')

test('a report or bundle downloaded from the re-check is no longer offered, one that failed still is', async () => {
  checked = ['a.json', 'b.json'].map(identifier => ({ kind: 'report', identifier, label: identifier, resourceTag: identifier, status: 'good' }))
  checked.push({ kind: 'bundle', identifier: 'sha512-c', label: 'c.br', resourceTag: 'c', status: 'good' })
  refused = new Set(['b.json'])
  const localBundles = [], localFileNames = []
  void openObjstoreRecoveryDialog({ workspaceId: 'ws', cloudCount: 3, localFileNames, localBundles })
  const [recheck] = opened
  await recheck._onRecheck()
  const offered = () => /Download (\d+) not stored locally/u.exec(templateText(recheck.render()))?.[1]
  assert.equal(offered(), '3')

  let downloading = recheck._onDownload()
  await opened.at(-1)._onRun()
  opened.at(-1)._onClose()
  await downloading
  assert.deepEqual(downloads, ['a.json', 'b.json', 'sha512-c'])
  assert.equal(offered(), '1')

  refused.clear()
  downloading = recheck._onDownload()
  await opened.at(-1)._onRun()
  await downloading
  assert.equal(downloads.at(-1), 'b.json')
  assert.equal(downloads.length, 4)
  assert.equal(offered(), undefined)
  await recheck._onRecheck()
  assert.equal(offered(), undefined)
  assert.deepEqual([localFileNames, localBundles], [[], []], 'the workspace\'s own lists are left as they are')
})
