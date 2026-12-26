import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { templateText } from './_lit.js'

// Keep the real modal completion logic; only stub its document-level imports.
mock.module('../ui/view/dom.js', { namedExports: { makeStackedModalError: cause => new Error('Modal conflict', { cause }) } })
mock.module('../ui/view/tooltip.js', { namedExports: { installShadowTooltipListener() {} } })
for (const name of ['delete-report', 'leave-workspace', 'local-content-import', 'triage-comparison']) {
  await import(`../ui/view/dialogs/${name}-dialog.js`)
}
const { onEnter } = await import('../ui/view/dialogs/shared.js')
const prompts = await import('../ui/view/dialogs/confirm-prompts-dialog.js')
// The prompts that share one element, by what opens each.
const OPENERS = {
  'delete-bundle': prompts.openDeleteBundleDialog, 'detach-report': prompts.openDetachReportDialog, 'detach-bundle': prompts.openDetachBundleDialog,
  'discard-review': prompts.openDiscardReviewDialog, 'local-triage-import': prompts.openLocalTriageImportDialog,
}

// The element `open(props)` appends to the page.
function opened(open, props) {
  let dialog
  globalThis.document = { createElement: tag => new (customElements.get(tag))(), body: { append(element) { dialog = element } } }
  open(props)
  return dialog
}

test('Enter in a field runs its action, but not where it commits an IME composition', () => {
  let prevented = 0, ran = 0
  const press = event => onEnter(() => { ran++ })({ preventDefault() { prevented++ }, ...event })
  press({ key: 'Enter', isComposing: true })
  press({ key: 'a', isComposing: false })
  assert.deepEqual([ran, prevented], [0, 0])
  press({ key: 'Enter', isComposing: false })
  assert.deepEqual([ran, prevented], [1, 1])
})

function createDialog(name, props = {}) {
  const Dialog = customElements.get(`${name}-dialog`)
  const dialog = Dialog ? Object.assign(new Dialog(), props) : opened(OPENERS[name], props)
  const results = []
  let focused = false
  let closes = 0
  dialog.renderRoot = {
    querySelector(selector) {
      if (selector === 'button[data-role="cancel"]') return { focus() { focused = true } }
      if (selector === 'dialog') return { showModal() {}, close() { closes++; dialog._onClose() } }
      assert.fail(`Unexpected selector: ${selector}`)
    },
  }
  dialog.dispatchEvent = event => { results.push(event.detail); return true }
  return { dialog, results, focused: () => focused, closes: () => closes }
}

test('delete and detach prompts focus Cancel and settle once for every completion path', () => {
  for (const name of ['delete-report', 'delete-bundle', 'detach-report', 'detach-bundle', 'discard-review']) {
    for (const action of ['_onConfirm', '_onCancel', '_onClose']) {
      const view = createDialog(name)
      view.dialog.focusInitial()
      assert.equal(view.focused(), true)
      view.dialog[action]()
      view.dialog._onConfirm()
      view.dialog._onCancel()
      assert.equal(view.closes(), 1, `${name}: native close must not settle again`)
      assert.deepEqual(view.results, [{ confirmed: action === '_onConfirm', ...(name === 'delete-report' ? { triage: 'keep' } : {}) }])
    }
  }
})

test('report deletion preserves the orphaned-triage choice on confirm and cancel', () => {
  for (const orphaned of [0, 2]) {
    for (const triage of ['keep', 'wipe']) {
      for (const confirmed of [false, true]) {
        const { dialog, results } = createDialog('delete-report')
        dialog.triageImpact = { orphanedCount: orphaned }
        dialog._onTriageChange({ target: { value: triage } })
        dialog._finish(confirmed)
        assert.deepEqual(results, [{ confirmed, triage: orphaned > 0 ? triage : 'keep' }])
      }
    }
  }
})

test('a prompt says the remote copy goes where the delete reaches it, and that it stays and comes back where it doesn\'t', () => {
  for (const name of ['delete-report', 'delete-bundle', 'detach-report', 'detach-bundle']) {
    const text = props => templateText(createDialog(name, { name: 'a', inRemote: true, ...props }).dialog.render())
    assert.match(text({}), /will be removed from there too/u, name)
    assert.doesNotMatch(text({}), /stays there/u, name)
    assert.match(text({ remoteKept: true }), /stays there, as sync is off\. The workspace downloads it again once sync is on/u, name)
    assert.doesNotMatch(text({ remoteKept: true }), /removed/u, name)
    if (name.startsWith('delete')) assert.doesNotMatch(text({ inRemote: false, remoteKept: true }), /remote/u, name)
    else assert.match(text({ remoteKept: true }), /bytes stay on this device/u, name)
  }
})

test('the leave prompt claims a copy on the sync server only of what was synced', () => {
  const { dialog } = createDialog('leave-workspace', { name: 'W', reportCount: 1, bundleCount: 0 })
  assert.match(templateText(dialog.render()), /Anything the workspace synced stays on the sync server/u)
})

test('local triage confirmation focuses Cancel, cancels on close, and cannot approve zero matches', () => {
  for (const matched of [0, 2]) {
    for (const action of ['_onConfirm', '_onCancel', '_onClose']) {
      const view = createDialog('local-triage-import', { matched, available: 3 })
      view.dialog.focusInitial()
      assert.equal(view.focused(), true)
      view.dialog[action]()
      view.dialog._onConfirm()
      assert.deepEqual(view.results, [{ confirmed: matched > 0 && action === '_onConfirm' }])
      assert.equal(view.closes(), 1)
    }
  }
})

test('confirmations cannot approve after their session is cancelled, before or after opening', () => {
  for (const name of ['local-triage-import', 'local-content-import', 'triage-comparison', 'discard-review']) {
    for (const beforeOpen of [false, true]) {
      const controller = new AbortController()
      const view = createDialog(name, { matched: 2, signal: controller.signal })
      if (name === 'local-content-import') view.dialog.plan = { items: [{ value: 'bundle', synced: true }] }
      if (beforeOpen) controller.abort()
      view.dialog.firstUpdated()
      if (!beforeOpen) controller.abort()
      view.dialog._onConfirm()
      assert.deepEqual(view.results, [{ confirmed: false, ...(name === 'local-content-import' ? { selected: [] } : {}) }])
      assert.equal(view.closes(), 1)
      view.dialog.disconnectedCallback()
    }
  }
})

test('content import defaults to synced files, permits local selection, and never selects existing files', () => {
  const { dialog } = createDialog('local-content-import')
  const items = [
    { value: 'synced', synced: true }, { value: 'local', synced: false }, { value: 'existing', synced: true, present: true },
    { value: 'unreadable', synced: true, error: 'Missing' },
  ]
  dialog.plan = { kind: 'bundle', items, groups: [{ name: 'Workspace', items: items.map(item => ({ item, synced: item.synced })) }] }
  dialog.beforeOpen()
  assert.deepEqual([...dialog.selected], ['synced'])
  dialog.toggle(items[0], false)
  assert.deepEqual(dialog.confirmationResult(true), { confirmed: false, selected: [] })
  dialog.toggle(items[1], true)
  dialog.toggle(items[2], true)
  dialog.toggle(items[3], true)
  assert.deepEqual(dialog.confirmationResult(true), { confirmed: true, selected: ['local'] })
  assert.deepEqual(dialog.confirmationResult(false), { confirmed: false, selected: [] })
})
