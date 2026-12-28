import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import './_polyfills.js'

let asked, left
mock.module('../ui/view/lazy-dialogs.js', { namedExports: { openOriginMigrationDialog: () => { asked++; return Promise.resolve({ confirmed: false }) } } })
globalThis.location = { hostname: 'deepaudit.dev', pathname: '/', replace: url => left.push(url) }
const { runLegacyOriginCheck } = await import('../ui/view/origin-check.js')

async function check(workspaces) {
  localStorage.clear()
  if (workspaces !== null) localStorage.setItem('deepview.workspaces', workspaces)
  asked = 0
  left = []
  return [await runLegacyOriginCheck(), asked, left]
}

test('an origin whose only data is a workspace asks before leaving', async () => {
  const workspaces = [{ id: 'w', name: 'Mine' }]
  for (const [stored, value] of [['listed', JSON.stringify({ version: 1, workspaces })], ['listed by an older build', JSON.stringify(workspaces)], ['sealed', 'c2VhbGVk']]) {
    assert.deepEqual(await check(value), [false, 1, []], stored)
  }
})

test('one that holds nothing, or a list of no workspaces, leaves at once', async () => {
  for (const value of [null, JSON.stringify({ version: 1, workspaces: [] }), '[]']) {
    assert.deepEqual(await check(value), [true, 0, ['https://triage.space/']], String(value))
  }
})
