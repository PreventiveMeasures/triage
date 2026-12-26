// The canvas attachment (`ui/view/graph/canvas.js`) over a stub stage: what a
// frame paints, and what the pointer and the zoom buttons do to it.
import assert from 'node:assert/strict'
import * as lit from 'lit'
import { mock, test } from 'node:test'

mock.module('lit', { exports: { ...lit, render: (value, slot) => { slot.value = value } } })
const { attachGraph2Interaction } = await import('../ui/view/graph/canvas.js')
const { buildGraph } = await import('../ui/view/graph/data.js')
const { cleanupGraph2, graph2 } = await import('../ui/view/graph/state.js')
const { bundlePkgOf } = await import('../common/bundle-pkg-of.js')

const STAGE = { left: 100, top: 50, width: 800, height: 600 }

function graphOf(tree) {
  const graph = buildGraph(tree, Object.keys(tree), new Map(), null, null, null, null, { pkgOf: bundlePkgOf })
  graph.supportsLayers = true
  return graph
}

// Every circle filled and label written in the last frame, with its opacity.
function recordingContext() {
  const saved = []
  let arc = null
  const ctx = {
    circles: [], labels: [], globalAlpha: 1, frames: 0,
    save() { saved.push(this.globalAlpha) }, restore() { this.globalAlpha = saved.pop() },
    beginPath() { arc = null }, arc(x, y, r) { arc = { x, y, r } },
    fill() { if (arc) ctx.circles.push({ ...arc, alpha: this.globalAlpha, style: this.fillStyle }) },
    fillRect() { ctx.circles = []; ctx.labels = []; ctx.frames++ },
    fillText(text, x, y) { ctx.labels.push({ text, x, y, alpha: this.globalAlpha }) },
    measureText: text => ({ width: text.length * 6 }),
    createLinearGradient: () => ({ addColorStop() {} }), createRadialGradient: () => ({ addColorStop() {} }),
  }
  for (const name of ['setTransform', 'translate', 'scale', 'rect', 'clip', 'moveTo', 'lineTo', 'quadraticCurveTo', 'bezierCurveTo',
    'closePath', 'stroke', 'strokeText', 'strokeRect', 'setLineDash', 'drawImage']) ctx[name] = () => {}
  return ctx
}

// A stub of `<graph-layout>`'s shadow root: its elements outlive attachments,
// as one Lit template draws every layout.
function stubStage(t, state = {}) {
  const saved = ['window', 'document', 'getComputedStyle', 'ResizeObserver', 'MutationObserver', 'requestAnimationFrame', 'cancelAnimationFrame']
    .map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
  const before = { ...graph2 }
  let bodyChanged = null, frames = []
  const element = () => Object.assign(new EventTarget(), { style: {} })
  const classList = () => {
    const names = new Set()
    return { add: name => names.add(name), remove: name => names.delete(name), contains: name => names.has(name), toggle: name => names.delete(name) || names.add(name) }
  }
  const ctx = recordingContext()
  const elements = {
    '#g2-canvas': Object.assign(element(), { getContext: () => ctx }),
    '#g2-tooltip': Object.assign(element(), { classList: classList(), offsetWidth: 90, offsetHeight: 40 }),
    '.graph2-stage': Object.assign(element(), { getBoundingClientRect: () => STAGE }),
    '#g2-zoom-in': Object.assign(element(), { disabled: false }),
    '#g2-zoom-out': Object.assign(element(), { disabled: false }),
    '#g2-zoom-pct': element(), '#g2-zoom-fit': element(),
  }
  globalThis.window = Object.assign(new EventTarget(), { devicePixelRatio: 1 })
  globalThis.document = { body: { classList: classList() } }
  globalThis.getComputedStyle = () => ({ lineHeight: '16px' })
  globalThis.ResizeObserver = class { observe() {} disconnect() {} }
  globalThis.MutationObserver = class {
    constructor(callback) { this.callback = callback }
    observe() { bodyChanged = this.callback }
    disconnect() {}
  }
  globalThis.requestAnimationFrame = callback => frames.push(callback)
  globalThis.cancelAnimationFrame = id => { delete frames[id - 1] }
  Object.assign(graph2, { bundleLayout: 'graph', packagesView: false, focusedPkg: null, selected: null, solo: null, pathFilter: '',
    selectedSeverities: new Set(), selectedColors: new Set(), layoutCache: null, keptViewport: null, graphState: null, ...state })
  t.after(() => {
    cleanupGraph2()
    Object.assign(graph2, before)
    for (const [key, descriptor] of saved) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key] }
  })
  const root = { querySelector: selector => elements[selector] ?? null }
  const frame = () => { const pending = frames; frames = []; for (const callback of pending) callback?.() }
  const stage = elements['.graph2-stage'], tooltip = elements['#g2-tooltip']
  // The pointer at a point of the stage, or of the page outside it.
  const point = (type, x, y, over = stage) => {
    const e = Object.assign(new Event(type), { clientX: STAGE.left + x, clientY: STAGE.top + y, button: 0, target: over, composedPath: () => [over, globalThis.window] })
    Object.defineProperty(e, 'target', { value: Object.assign(over, { closest: () => null }) })
    return e
  }
  return {
    ctx, elements, tooltip, stage, frame,
    attach(graph) {
      attachGraph2Interaction({ querySelector: () => ({ shadowRoot: root }) }, graph, () => {})
      frame()
    },
    move(x, y, over) { globalThis.window.dispatchEvent(point('mousemove', x, y, over)); frame() },
    leave() { stage.dispatchEvent(new Event('mouseleave')); frame() },
    click(selector) { elements[selector].dispatchEvent(new Event('click')); frame() },
    toggleFullscreen() {
      const { classList: body } = globalThis.document.body
      const oldValue = body.contains('report-fullscreen') ? 'report-fullscreen' : ''
      body.toggle('report-fullscreen')
      bodyChanged([{ oldValue }])
    },
    // A node's fill in the last frame, by the label under it.
    nodeAt(label) {
      const { x } = ctx.labels.find(l => l.text === label)
      return ctx.circles.find(c => Math.abs(c.x - x) < 1e-6 && typeof c.style === 'string')
    },
    labelAlpha: label => ctx.labels.find(l => l.text === label)?.alpha,
  }
}

const dep = file => `node_modules/dep/${file}.js`
const TREE = {
  'src/main.js': { imports: [dep('index')] },
  [dep('index')]: { imports: [dep('b')] },
  [dep('b')]: { imports: [] },
  [dep('c')]: { imports: [dep('d')] },
  [dep('d')]: { imports: [] },
}

test('zoom buttons Dependencies disabled at its limits work again in another layout', t => {
  const canvas = stubStage(t, { bundleLayout: 'dependencies' })
  const { '#g2-zoom-in': zoomIn, '#g2-zoom-out': zoomOut } = canvas.elements
  canvas.attach(graphOf(TREE))
  assert.equal(zoomOut.disabled, true, 'Dependencies opens at its fit, the furthest out')
  graph2.bundleLayout = 'graph'
  canvas.attach(graphOf(TREE))
  assert.equal(zoomOut.disabled, false)
  graph2.bundleLayout = 'dependencies'
  canvas.attach(graphOf(TREE))
  for (let i = 0; i < 20; i++) canvas.click('#g2-zoom-in')
  assert.equal(zoomIn.disabled, true)
  graph2.bundleLayout = 'layers'
  canvas.attach(graphOf(TREE))
  assert.equal(zoomIn.disabled, false)
  assert.equal(zoomOut.disabled, false)
})
