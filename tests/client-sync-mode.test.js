import './_polyfills.js'
import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { removeItem, setItem } from '../client/secure-storage.js'
import { configureClientMode, state, toggleClientMode } from '../client/state.ts'
import { SERVER_MODE_KEY, writeCachedServerInfo } from '../client/sync/server-mode.ts'

const toasts = []
mock.module('../ui/view/toast.js', { exports: { showToast: message => { toasts.push(message) } } })

async function fixture(t, name) {
  const previous = { serverMode: state.serverMode, serverModeConfig: state.serverModeConfig, serverModeSelection: state.serverModeSelection, localMode: state.localMode }
  t.after(() => { Object.assign(state, previous); localStorage.removeItem(SERVER_MODE_KEY) })
  state.serverModeSelection = null
  configureClientMode('e2e+managed')
  writeCachedServerInfo({ mode: 'e2e+managed', managed: null })
  const calls = []
  t.mock.module('../client/sync-host.js', { namedExports: { applyDefaultSyncHost() {} } })
  let enabled = true
  const sessions = new Set()
  t.mock.module('../ui/view/client-sync.js', { namedExports: {
    openWorkspace(id) { calls.push(['open', id]) },
    closeWorkspace(id) { calls.push(['close', id]) },
    openWorkspaceIds: () => [...sessions],
    putFile(id, file) { calls.push(['put', id, file]) },
    deleteFromRemote(id, file) { calls.push(['delete', id, file]) },
    deleteBundleFromRemote(id, integrity) { calls.push(['delete', id, integrity]) },
    triageSync: {
      isEnabled: () => enabled,
      setEnabled(value) { enabled = value },
      openSession(id) { sessions.add(id) },
      closeSession(id) { sessions.delete(id) },
      get openSessions() { return [...sessions].map((workspaceId) => ({ workspaceId })) },
    },
  } })
  const proxy = await import(`../ui/view/client-sync.js?test=${name}`)
  return { proxy, calls }
}

test('switching to managed while sync imports prevents the pending local workspace open', async (t) => {
  const { proxy, calls } = await fixture(t, 'switch-during-import')
  const opening = proxy.openWorkspace('local')
  toggleClientMode()
  await opening
  assert.deepEqual(calls, [], 'a late sync import must not open local data on the managed surface')
})

test('sync of a build since replaced is asked for once, and said once, and a workspace then closes', async (t) => {
  const { nameLazyFiles } = await import('../ui/view/lazy-entry.js')
  const { proxy } = await fixture(t, 'updated')
  let probes = 0
  t.mock.method(globalThis, 'fetch', () => { probes++; return Promise.resolve({ status: 404 }) })
  t.after(() => nameLazyFiles({}))
  nameLazyFiles({ './client-sync.js': './chunk-client-sync-gone.js' })
  for (let i = 0; i < 2; i++) await assert.rejects(proxy.openWorkspace('first'), /The app was updated/u)
  await proxy.closeWorkspace('first')
  assert.equal(probes, 1)
  assert.deepEqual(toasts, ['The app was updated.'])
})

test('workspace teardown waits for an existing sync import and still runs after switching to managed', async (t) => {
  const { proxy, calls } = await fixture(t, 'close-during-import')
  const opening = proxy.openWorkspace('first')
  const closing = proxy.closeWorkspace('first')
  await Promise.all([opening, closing])
  assert.deepEqual(calls, [['open', 'first'], ['close', 'first']], 'navigation during import must not leave an old workspace open')
  await proxy.openWorkspace('second')
  toggleClientMode()
  await proxy.closeWorkspace('second')
  assert.deepEqual(calls.slice(2), [['open', 'second'], ['close', 'second']], 'managed mode blocks new work, not teardown')
  await proxy.openWorkspace('blocked')
  assert.equal(calls.length, 4)
})

test('with sync switched off nothing opens or uploads, and switching it on opens what is on screen by then', async (t) => {
  const { proxy, calls } = await fixture(t, 'switched-off')
  const view = async (id) => { proxy.triageSync.openSession(id); await proxy.openWorkspace(id) }
  await view('first')
  proxy.triageSync.setEnabled(false)
  assert.deepEqual(calls.splice(0), [['open', 'first'], ['close', 'first']])
  proxy.triageSync.closeSession('first')
  await proxy.closeWorkspace('first')
  calls.length = 0
  await view('second')
  assert.equal(await proxy.putFile('second', 'report.json'), undefined)
  assert.deepEqual(calls, [])
  await proxy.triageSync.setEnabled(true)
  assert.deepEqual(calls, [['open', 'second']])
})

test('a delete reaches the remote with sync switched off once it has loaded, and never in another mode', async (t) => {
  const { proxy, calls } = await fixture(t, 'delete-switched-off')
  const remove = async () => {
    await proxy.deleteFromRemote('first', 'report.json')
    await proxy.deleteBundleFromRemote('first', 'sha512-a')
    return calls.splice(0)
  }
  const deletes = [['delete', 'first', 'report.json'], ['delete', 'first', 'sha512-a']]
  await proxy.loadSync()
  proxy.triageSync.setEnabled(false)
  assert.equal(proxy.canDeleteFromRemote(), true)
  assert.deepEqual(await remove(), deletes)
  assert.equal(proxy.triageSync.isEnabled(), false)
  toggleClientMode()
  assert.equal(proxy.canDeleteFromRemote(), false)
  assert.deepEqual(await remove(), [])
})

test('a delete loads sync where it is wanted, not for a user who opted out', async (t) => {
  await setItem('deepview.sync.userEnabled', '0')
  t.after(() => removeItem('deepview.sync.userEnabled'))
  const { proxy, calls } = await fixture(t, 'delete-opted-out')
  assert.equal(proxy.canDeleteFromRemote(), false)
  await proxy.deleteFromRemote('first', 'report.json')
  assert.deepEqual(calls, [])
  await setItem('deepview.sync.userEnabled', '1')
  assert.equal(proxy.canDeleteFromRemote(), true)
  await proxy.deleteFromRemote('first', 'report.json')
  assert.deepEqual(calls, [['delete', 'first', 'report.json']])
})
