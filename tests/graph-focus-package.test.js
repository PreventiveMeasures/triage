// Focusing a package's own graph, by the button on the stage: its handler is
// in events.js, whose listeners a stub page takes.
import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import 'lit' // before `document`, which its Node build would ask for more of
import './_polyfills.js'

const report = Object.assign(new EventTarget(), { closest: () => null })
globalThis.document = Object.assign(new EventTarget(), { body: new EventTarget(), querySelector: selector => selector === '#report' ? report : new EventTarget() })
globalThis.window = globalThis
globalThis.location = new URL('https://triage.test/')
globalThis.history = {}
let renders = 0
mock.module('../ui/view/render.js', { exports: { ...await import('../ui/view/render.js'), render() { renders++ } } })
const { graph2 } = await import('../ui/view/graph/state.js')
await import('../ui/view/events.js')

// A click on a graph control, retargeted to #report from its shadow root.
function click(selector, dataset = {}) {
  const event = new Event('click')
  const control = { dataset, matches: asked => asked === selector }
  event.composedPath = () => [control, report]
  report.dispatchEvent(event)
}

test('focusing a package drops the solo of another one, which would dim all its files, and keeps its own', () => {
  for (const [solo, kept] of [['small', null], ['big', 'big'], [null, null]]) {
    Object.assign(graph2, { solo, focusedPkg: null, selected: 'node_modules/big/index.js' })
    renders = 0
    click('[data-g2-focus-pkg]', { g2FocusPkg: 'big' })
    assert.equal(renders, 1)
    assert.equal(graph2.focusedPkg, 'big')
    assert.equal(graph2.solo, kept)
    assert.equal(graph2.selected, 'node_modules/big/index.js')
  }
})
