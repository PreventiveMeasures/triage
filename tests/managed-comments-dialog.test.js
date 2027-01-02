import assert from 'node:assert/strict'
import { beforeEach, mock, test } from 'node:test'
import { seeded, templates } from './_lit.js'

const state = { serverMode: 'managed', localMode: false, managedSession: { id: 'alice', role: 'triage' },
  managedReports: [{ id: 'report' }], reports: [], managedComments: new Map() }
const finding = { id: 'finding', _managedReportId: 'report' }
const original = { id: 'comment', findingId: 'finding', authorId: 'alice', authorLogin: 'alice', body: 'Original', version: 1 }
let deleteComment, saveComment, serverComments
const events = new EventTarget()
class TestDialog {
  static styles = []
  isConnected = true
  updateComplete = Promise.resolve()
  thread = { scrollHeight: 1000, clientHeight: 200, scrollTop: 800 }
  renderRoot = { querySelector: selector => selector === '.discussion-log' ? this.thread : null }
  connectedCallback() {}
  disconnectedCallback() {}
  _finish() { this._settled = true; this.isConnected = false; this.disconnectedCallback() }
}
mock.module('../client/index.js', { namedExports: { state, isManagedUiMode: () => !state.localMode } })
mock.module('../ui/view/dialogs/app-dialog.js', { namedExports: { AppDialog: seeded(TestDialog), defineDialog: (tag, type) => customElements.define(tag, type) } })
mock.module('../ui/view/client-managed.js', { namedExports: {
  fetchReportComments: () => Promise.resolve(serverComments),
  deleteReportComment: (...args) => deleteComment(...args),
  saveReportComment: (...args) => saveComment(...args),
} })
mock.module('../ui/view/render-finding.js', { namedExports: { renderCommentText: text => text } })
mock.module('../ui/view/managed-comment.js', { namedExports: { managedCommentAvatar() {}, managedCommentTemplate() {} } })
const { loadManagedReportComments } = await import('../ui/view/managed-comments.js')
await import('../ui/view/dialogs/managed-comments-dialog.js')
const Dialog = customElements.get('managed-comments-dialog')
globalThis.document = events
const settle = async () => { for (let i = 0; i < 5; i++) await Promise.resolve() }

beforeEach(() => {
  state.localMode = false
  state.reports = [{ _managedReportId: 'report', groups: [[finding], [{ id: 'other-finding' }]] }]
  state.managedComments.clear()
  serverComments = [original]
  deleteComment = () => assert.fail('Live updates must not delete comments')
  saveComment = () => assert.fail('Live updates must not save comments')
})
async function open(t) {
  const dialog = new Dialog()
  dialog.finding = finding
  dialog.connectedCallback()
  dialog.beforeOpen()
  await settle()
  t.after(() => { if (dialog.isConnected) dialog._finish() })
  return dialog
}

test('an open discussion receives remote comment additions, edits and deletions without Refresh', async t => {
  const dialog = await open(t)
  const added = { ...original, id: 'second', body: 'Added elsewhere' }
  serverComments = [original, added]
  await loadManagedReportComments('report')
  assert.deepEqual(dialog._comments, serverComments)
  serverComments = [{ ...original, body: 'Edited elsewhere', version: 2 }, added]
  await loadManagedReportComments('report')
  assert.deepEqual(dialog._comments, serverComments)
  serverComments = []
  await loadManagedReportComments('report')
  assert.deepEqual(dialog._comments, [])
})

test('live updates preserve drafts, original edit versions, busy state and errors', async t => {
  const dialog = await open(t)
  dialog._edit(dialog._comments[0])
  dialog._value = 'Unsent draft'
  dialog._busy = true
  dialog._error = 'Existing error'
  serverComments = [{ ...original, body: 'Remote edit', version: 2 }]
  await loadManagedReportComments('report')
  assert.equal(dialog._comments[0].body, 'Remote edit')
  assert.equal(dialog._value, 'Unsent draft')
  assert.equal(dialog._editing.version, 1, 'keep optimistic concurrency protection for the draft')
  assert.equal(dialog._busy, true)
  assert.equal(dialog._error, 'Existing error')
})

test('live discussion scrolling follows the bottom but preserves a reader browsing older comments', async t => {
  const dialog = await open(t)
  dialog.thread.scrollTop = 800
  serverComments = [original, { ...original, id: 'new' }]
  await loadManagedReportComments('report')
  await settle()
  assert.equal(dialog.thread.scrollTop, 1000)
  dialog.thread.scrollTop = 100
  serverComments = []
  await loadManagedReportComments('report')
  await settle()
  assert.equal(dialog.thread.scrollTop, 100)
})

// What the composer binds: the textarea's draft, its and the submit's `disabled`.
function composer(dialog) {
  const form = templates(dialog.render()).find(template => template.strings[0].includes('<form class="composer"'))
  const bound = (element, binding) => {
    const from = form.strings.findIndex(part => part.includes(element))
    return form.values[form.strings.findIndex((part, i) => i >= from && part.endsWith(binding))]
  }
  return { draft: bound('<textarea', '.value='), disabled: bound('<textarea', '?disabled='),
    submitDisabled: bound('<button type="submit"', '?disabled='), type: value => bound('<textarea', '@input=')({ target: { value } }) }
}

test('the textarea stays enabled, so focused, while comments load, and keeps what is typed meanwhile', async t => {
  const dialog = new Dialog()
  dialog.finding = finding
  dialog.connectedCallback()
  t.after(() => dialog._finish())
  for (const [load, draft] of [[() => dialog.beforeOpen(), 'Typed as it opened'], [() => { void dialog._refresh() }, 'Typed over a refresh']]) {
    const read = Promise.withResolvers()
    serverComments = read.promise
    load()
    assert.equal(dialog._busy, true)
    assert.equal(composer(dialog).disabled, false, 'a disabled textarea loses the focus')
    composer(dialog).type(draft)
    assert.equal(composer(dialog).submitDisabled, true)
    await dialog._save()
    read.resolve([original])
    await settle()
    assert.equal(dialog._busy, false)
    const { draft: kept, disabled, submitDisabled } = composer(dialog)
    assert.deepEqual({ kept, disabled, submitDisabled }, { kept: draft, disabled: false, submitDisabled: false })
  }
})

test('the textarea is disabled while a comment is saved or deleted, not for the read after a conflict', async t => {
  const dialog = await open(t)
  dialog._edit(dialog._comments[0])
  composer(dialog).type('Draft')
  for (const act of [() => dialog._save(), () => dialog._delete(original)]) {
    const read = Promise.withResolvers(), write = Promise.withResolvers()
    saveComment = () => write.promise.then(status => ({ status }))
    deleteComment = () => write.promise
    serverComments = read.promise
    const done = act()
    assert.equal(composer(dialog).disabled, true)
    write.resolve(409)
    await settle()
    assert.equal(dialog._busy, true, 'the latest comments are read')
    assert.equal(composer(dialog).disabled, false)
    composer(dialog).type(`${dialog._value}, more`)
    read.resolve([original])
    await done
  }
  assert.equal(composer(dialog).draft, 'Draft, more, more')
})

test('the composer replies as the signed-in user by the name they chose, else by their login', async t => {
  const session = state.managedSession
  t.after(() => { state.managedSession = session })
  const text = value => Array.isArray(value) ? value.map(text).join('') : value?.strings ? value.strings.map((part, i) => part + text(value.values[i])).join('')
    : value == null || typeof value === 'symbol' ? '' : String(value)
  const dialog = await open(t)
  for (const [name, shown] of [['Alice Example', 'Alice Example'], [null, 'alice'], ['  ', 'alice']]) {
    state.managedSession = { ...session, login: 'alice', name }
    assert.match(text(dialog.render()), new RegExp(`Reply as <strong>${shown}</strong>`, 'u'))
  }
})

test('disconnect removes the live subscription and reopening reads the latest comments', async t => {
  const dialog = await open(t)
  dialog._finish()
  const before = dialog._comments
  serverComments = [{ ...original, body: 'After closing' }]
  await loadManagedReportComments('report')
  assert.equal(dialog._comments, before)
  const reopened = await open(t)
  assert.equal(reopened._comments[0].body, 'After closing')
})

test('a dialog from the previous view closes instead of adopting another report view’s updates', async t => {
  const dialog = await open(t)
  const before = dialog._comments
  state.reports = [{ _managedReportId: 'report', groups: [[finding]] }]
  serverComments = [{ ...original, body: 'Next view' }]
  await loadManagedReportComments('report')
  assert.equal(dialog._settled, true)
  assert.equal(dialog._comments, before)
})
