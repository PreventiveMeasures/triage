// The legacy hosts' redirect (ui/view/origin-check.js): silent only where this
// origin holds nothing, as what is left there is out of reach after it. Asked
// first thing at boot, before secure storage is read or the vault unlocked.
import assert from 'node:assert/strict'
import { beforeEach, mock, test } from 'node:test'
import './_polyfills.js'

let asked = 0, left = []
mock.module('../ui/view/lazy-dialogs.js', { namedExports: { openOriginMigrationDialog: () => { asked++; return Promise.resolve({ confirmed: false }) } } })
mock.module('../ui/view/toast.js', { namedExports: { showToast() {} } })
globalThis.location = { hostname: 'deepaudit.dev', pathname: '/', replace: url => left.push(url) }
const { runLegacyOriginCheck } = await import('../ui/view/origin-check.js')

beforeEach(() => { localStorage.clear(); asked = 0; left = [] })

const workspace = { id: 'w', name: 'Mine', privateKey: 'key', reports: [], bundles: [] }

test('an origin whose only data is a workspace asks before leaving', async () => {
  for (const [stored, value] of [['listed', JSON.stringify({ version: 1, workspaces: [workspace] })], ['listed by an older build', JSON.stringify([workspace])], ['sealed', 'c2VhbGVk']]) {
    localStorage.setItem('deepview.workspaces', value)
    asked = 0
    assert.equal(await runLegacyOriginCheck(), false, stored)
    assert.deepEqual([asked, left], [1, []], stored)
  }
})

test('one that holds nothing, or a list of no workspaces, leaves at once', async () => {
  for (const value of [null, JSON.stringify({ version: 1, workspaces: [] }), '[]']) {
    if (value !== null) localStorage.setItem('deepview.workspaces', value)
    left = []
    assert.equal(await runLegacyOriginCheck(), true, String(value))
    assert.deepEqual([asked, left], [0, ['https://triage.space/']], String(value))
  }
})
