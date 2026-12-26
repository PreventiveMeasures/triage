// The sidebar's handlers and rows (ui/view/sidebar.js), mounted over stub elements.
import assert from 'node:assert/strict'
import { afterEach, mock, test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import './_polyfills.js'
import * as lit from 'lit'
import { templateText } from './_lit.js'
import { BUNDLE_TABS } from '../common/bundle-tabs.js'

const none = names => Object.fromEntries(names.split(' ').map(name => [name, () => {}]))
const never = () => new Promise(() => {})
// An element, whatever is asked of it.
function host() {
  const found = new Map(), listeners = new Map()
  return {
    dataset: {}, style: {}, classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    addEventListener: (type, listener) => { listeners.set(type, [...listeners.get(type) ?? [], listener]) },
    fire: (type, event) => Promise.all((listeners.get(type) ?? []).map(listener => listener(event))),
    querySelector: selector => found.get(selector) ?? found.set(selector, host()).get(selector),
    querySelectorAll: () => [], setAttribute() {}, removeAttribute() {}, toggleAttribute() {},
  }
}
const page = Object.assign(host(), { body: host(), documentElement: host(), querySelector: () => null })
globalThis.document = page
globalThis.window = globalThis
globalThis.location = new URL('https://triage.test/')
globalThis.requestAnimationFrame = callback => setTimeout(callback, 0)
globalThis.fetch = () => Promise.resolve(new Response(null, { status: 503 }))

// What Lit last drew into each element.
const drawn = new Map()
mock.module('lit', { exports: { ...lit, render: (template, into) => { drawn.set(into, template) } } })
const navigated = []
mock.module('../ui/view/managed-history.js', { exports: { managedHistory: { active: true, navigate: route => { navigated.push(route) } }, createManagedHistory() {} } })
mock.module('../ui/view/client-managed.js', { exports: { ...await import('../ui/view/client-managed.js'), probeSession: never } })
mock.module('../ui/view/managed-feed.js', { exports: none('managedTeamFeedLive setManagedTeamFeedRefresh startManagedTeamFeed stopManagedTeamFeed') })
mock.module('../ui/view/dom.js', { exports: { report: host(), dropZone: null, sidebar: null, ...none('downloadBlob makeStackedModalError replaceReport reportSlot showReport') } })
mock.module('../ui/view/render.js', { exports: none('configureReportRevalidation refreshGraph2Sidebar refreshGraph2TopPkgs render renderEmptyWorkspace renderTriageLoading') })
// Each local delete with the workspaces whose remote copy goes too, each remote
// delete of a drag out, and each prompt, which is confirmed.
const deleted = [], prompts = []
const localDelete = what => ({ deleteFromRemoteWorkspaceIds }) => { deleted.push([what, ...deleteFromRemoteWorkspaceIds]) }
const confirmed = prompt => { prompts.push(prompt); return Promise.resolve({ confirmed: true }) }
mock.module('../ui/view/ingest.js', { exports: { BUNDLE_TABS, deleteCurrent: localDelete('report'), deleteCurrentBundle: localDelete('bundle'),
  ...none('beginViewNavigation bundleKind currentViewGeneration goHome leaveWorkspace closeView persistLastBundle switchToFile switchToManagedDeduplication switchToManagedTeam switchToWorkspace switchToWorkspaceContent') } })
// The sync's latches, and the dialog each opens, which stays till it is answered.
const latches = {
  persistenceDegraded: { on: 'onPersistenceDegraded', answers: [] },
  proxyAuthRequired: { on: 'onProxyAuthRequired', answers: [] },
}
const triageSync = { status: 'off', openSessions: [], ...none('onServerInfo onStatusChange setForcedOff setProtocolLocked'), isEnabled: () => false }
for (const [name, latch] of Object.entries(latches)) {
  latch.open = () => new Promise(resolve => { latch.answers.push(resolve) })
  triageSync[name] = false
  triageSync[latch.on] = listener => { latch.turn = to => { triageSync[name] = to; listener(to) } }
}
let remoteInReach = true
const remoteDelete = what => (workspaceId, id) => { deleted.push([what, workspaceId, id]) }
mock.module('../ui/view/client-sync.js', { exports: { ...await import('../ui/view/client-sync.js'), triageSync,
  canDeleteFromRemote: () => remoteInReach, deleteFromRemote: remoteDelete('report'), deleteBundleFromRemote: remoteDelete('bundle') } })
mock.module('../ui/view/lazy-dialogs.js', { exports: { ...await import('../ui/view/lazy-dialogs.js'), openPersistenceDegradedDialog: latches.persistenceDegraded.open,
  openDeleteReportDialog: confirmed, openDeleteBundleDialog: confirmed, openDetachReportDialog: confirmed, openDetachBundleDialog: confirmed } })
mock.module('../ui/view/dialogs/proxy-auth-dialog.js', { exports: { openProxyAuthDialog: latches.proxyAuthRequired.open } })
const { createWorkspace, setBundleWorkspace, setReportWorkspace, state, writeCachedServerInfo } = await import('../client/index.js')
const { presenceCacheKey } = await import('../client/sync/presence-cache.js')
writeCachedServerInfo({ mode: 'managed', managed: null })
const { renderSidebar } = await import('../ui/view/sidebar.js')

const root = host()
customElements.get('app-sidebar').prototype.firstUpdated.call({ ...host(), renderRoot: root })
await renderSidebar()

const team = { id: 'team-id', slug: 'team', name: 'Team', reports: [{ id: 'report-id', slug: 'report', filename: 'report.json' }], bundles: [{ id: 'bundle-id', slug: 'app', filename: 'app.br' }] }
const shown = { ...state, managedTeams: [team], currentManagedTeam: 'team-id' }
Object.assign(state, shown)
afterEach(() => {
  Object.assign(state, shown)
  navigated.length = 0
})

test('a team\'s bundle opens on the tab shown where a bundle has it, else on its Overview', () => {
  const row = { dataset: { managedBundle: 'bundle-id', managedTeam: 'team-id' } }
  const opened = view => {
    Object.assign(state, view)
    navigated.length = 0
    root.fire('click', { target: { closest: selector => selector === '[data-managed-bundle]' ? row : null } })
    page.fire('managed-bundle-open', { detail: { id: 'bundle-id', slug: 'app' } })
    return navigated.map(route => [route.bundleSlug, route.bundleTab])
  }
  assert.deepEqual(opened({ currentView: 'bundles', bundleDetailsTab: 'code' }), [['app', 'code'], ['app', 'code']])
  // A repository's page and an npm version's are bundle views too, with tabs of their own.
  for (const tab of ['commits', 'pulls', 'pulse', 'replay', 'agents', 'risk', 'review']) {
    assert.deepEqual(opened({ currentView: 'bundles', bundleDetailsTab: tab }), [['app', 'overview'], ['app', 'overview']], tab)
  }
  assert.deepEqual(opened({ currentView: 'findings', bundleDetailsTab: 'code' }), [['app', 'overview'], ['app', 'overview']])
})

test('a report opened from its team stays the current row, and its team the rail\'s, on every view of it', async () => {
  const text = selector => templateText(drawn.get(root.querySelector(selector)))
  for (const [currentView, current] of [['findings', true], ['files', true], ['links', true], ['bundles', false]]) {
    Object.assign(state, { currentView, currentManagedReport: 'report-id', currentWorkspace: null })
    await renderSidebar()
    const [row] = /<li class=[^>]*team-report-item[^>]*>/u.exec(text('#file-list'))
    assert.equal(row.includes('current'), current, currentView)
    assert.equal(text('#sidebar-rail').includes('aria-current=true'), current, `${currentView}: the rail`)
  }
})

test('a delete or a drag out takes the remote copy along where its prompt says so, and only there', async () => {
  const { id } = await createWorkspace('Remote')
  await setReportWorkspace('r.json', id)
  await setBundleWorkspace('sha512-b', id)
  localStorage.setItem(presenceCacheKey(id), JSON.stringify({ names: { t1: 'r.json' }, bundles: { t2: 'sha512-b' } }))
  const button = { target: { closest: selector => selector === 'sidebar-delete-current' ? {} : null } }
  const dragged = (type, item) => {
    const data = { [`application/x-deepview-${type}`]: item, 'application/x-deepview-source-ws': id }
    return { ...none('preventDefault stopPropagation'), target: { closest: () => null }, dataTransfer: { types: Object.keys(data), getData: name => data[name] } }
  }
  // What is deleted with the remote in reach, and out of it.
  const actions = [
    ['click', button, { currentView: 'findings', currentFile: 'r.json' }, [['report', id]], [['report']]],
    ['click', button, { currentView: 'bundles', selectedBundle: 'sha512-b' }, [['bundle', id]], [['bundle']]],
    ['drop', dragged('report', 'r.json'), {}, [['report', id, 'r.json']], []],
    ['drop', dragged('bundle', 'sha512-b'), {}, [['bundle', id, 'sha512-b']], []],
  ]
  for (const [event, payload, view, reached, kept] of actions) {
    for (remoteInReach of [true, false]) {
      deleted.length = 0
      prompts.length = 0
      await setReportWorkspace('r.json', id)
      await setBundleWorkspace('sha512-b', id)
      Object.assign(state, shown, { currentWorkspace: null }, view)
      await root.fire(event, payload)
      assert.deepEqual(prompts.map(prompt => prompt.remoteKept), [!remoteInReach])
      assert.deepEqual(deleted, remoteInReach ? reached : kept)
    }
  }
})

for (const [name, { turn, answers }] of Object.entries(latches)) {
  test(`the ${name} dialog opens once an episode, one that ended before it was closed never held against the next`, async () => {
    const close = async () => {
      answers.at(-1)({ shown: true })
      await setImmediate()
    }
    turn(true)
    assert.equal(answers.length, 1)
    await close()
    turn(true)
    assert.equal(answers.length, 1, 'once an episode')
    turn(false)

    turn(true)
    assert.equal(answers.length, 2)
    turn(false)
    await close()
    turn(true)
    assert.equal(answers.length, 3, 'the episode before ended with its dialog open')

    turn(false)
    turn(true)
    assert.equal(answers.length, 3, 'the dialog still open tells of this one too')
    await close()
    turn(true)
    assert.equal(answers.length, 3)
    turn(false)
    turn(true)
    assert.equal(answers.length, 4)
    await close()
    turn(false)
  })
}
