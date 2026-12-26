import assert from 'node:assert/strict'
import { test } from 'node:test'

test('a toast\'s action is a button after its message, gone with the next', async () => {
  const element = tag => ({ tag, setAttribute() {}, addEventListener(event, run) { this[`on${event}`] = run }, append(child) { this.children.push(child) },
    classList: { add() {}, remove() {} }, children: [], get textContent() { return this.text }, set textContent(text) { this.text = text; this.children = [] } })
  const originalDocument = globalThis.document, originalFrame = globalThis.requestAnimationFrame
  let node = null, runs = 0
  globalThis.document = { createElement: element, body: { append(toast) { node = toast } } }
  globalThis.requestAnimationFrame = () => {}
  const { showToast, hideToast } = await import('../ui/view/toast.js?action')
  try {
    showToast('The app was updated.', { action: { label: 'Reload', run: () => { runs++ } } })
    assert.equal(node.textContent, 'The app was updated.')
    assert.deepEqual(node.children.map(({ tag, text }) => [tag, text]), [['button', 'Reload']])
    node.children[0].onclick()
    assert.equal(runs, 1)
    showToast('Saved.')
    assert.deepEqual([node.textContent, node.children], ['Saved.', []])
  } finally {
    hideToast()
    globalThis.document = originalDocument
    globalThis.requestAnimationFrame = originalFrame
  }
})

test('a loading toast dismisses safely without hiding a newer notice or reappearing after completion', async () => {
  const frames = []
  const classes = new Set()
  const node = {
    setAttribute() {}, textContent: '',
    get className() { return [...classes].join(' ') },
    set className(value) { classes.clear(); classes.add(value) },
    classList: { add: value => classes.add(value), remove: value => classes.delete(value) },
  }
  const originalDocument = globalThis.document
  const originalFrame = globalThis.requestAnimationFrame
  globalThis.document = { createElement: () => node, body: { append() {} } }
  globalThis.requestAnimationFrame = callback => frames.push(callback)
  const { showToast, hideToast } = await import('../ui/view/toast.js')
  try {
    const first = showToast('Loading bundle…', { duration: 0 })
    first()
    frames.splice(0).forEach(frame => frame())
    assert.equal(classes.has('visible'), false)
    const loading = showToast('Loading another bundle…', { duration: 0 })
    const warning = showToast('App mode warning', { kind: 'warning', duration: 0 })
    frames.splice(0).forEach(frame => frame())
    loading()
    assert.equal(node.textContent, 'App mode warning')
    assert.equal(classes.has('visible'), true)
    warning()
    assert.equal(classes.has('visible'), false)
  } finally {
    hideToast()
    globalThis.document = originalDocument
    globalThis.requestAnimationFrame = originalFrame
  }
})
