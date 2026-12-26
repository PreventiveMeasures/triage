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

// Every circle filled, curve stroked and label written in the last frame.
function recordingContext() {
  const saved = []
  let arc = null, curve = false
  const ctx = {
    circles: [], curves: [], labels: [], globalAlpha: 1,
    save() { saved.push(this.globalAlpha) }, restore() { this.globalAlpha = saved.pop() },
    beginPath() { arc = null; curve = false }, arc(x, y, r) { arc = { x, y, r } },
    quadraticCurveTo() { curve = true }, stroke() { if (curve) ctx.curves.push(this.strokeStyle) },
    fill() { if (arc) ctx.circles.push({ ...arc, alpha: this.globalAlpha }) },
    fillRect() { ctx.circles = []; ctx.curves = []; ctx.labels = [] },
    fillText(text, x, y) { ctx.labels.push({ text, x, y, alpha: this.globalAlpha }) },
    measureText: text => ({ width: text.length * 6 }),
    createLinearGradient: () => ({ addColorStop() {} }), createRadialGradient: () => ({ addColorStop() {} }),
  }
  for (const name of ['setTransform', 'translate', 'scale', 'rect', 'clip', 'moveTo', 'lineTo', 'bezierCurveTo',
    'closePath', 'strokeText', 'strokeRect', 'setLineDash', 'drawImage']) ctx[name] = () => {}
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
  // The pointer at a point of the stage, or over what covers the page beside it.
  const pointer = (type, x, y, over = stage) => Object.assign(new Event(type),
    { clientX: STAGE.left + x, clientY: STAGE.top + y, button: 0, composedPath: () => [over, globalThis.window] })
  return {
    ctx, elements, tooltip, stage, frame,
    attach(graph) {
      attachGraph2Interaction({ querySelector: () => ({ shadowRoot: root }) }, graph, () => {})
      frame()
    },
    move(x, y, over) { globalThis.window.dispatchEvent(pointer('mousemove', x, y, over)); frame() },
    click(selector) { elements[selector].dispatchEvent(new Event('click')); frame() },
    toggleFullscreen() {
      const { classList: body } = globalThis.document.body
      const oldValue = body.contains('report-fullscreen') ? 'report-fullscreen' : ''
      body.toggle('report-fullscreen')
      bodyChanged([{ oldValue }])
    },
    // A node in the last frame, by the label centered under it.
    nodeAlpha(label) {
      const { x, y } = ctx.labels.find(l => l.text === label)
      return ctx.circles.find(c => Math.hypot(c.x - x, c.y + c.r + 4 - y) < 1e-6).alpha
    },
    labelAlpha: label => ctx.labels.find(l => l.text === label).alpha,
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

const FILES = ['index.js', 'b.js', 'c.js', 'd.js']
const PACKAGE = Object.fromEntries(Object.entries(TREE).filter(([file]) => file.startsWith('node_modules/')))

test('a focused package dims the files its filters miss, though never the selected one, and the imports between them', t => {
  const canvas = stubStage(t, { focusedPkg: 'dep' })
  canvas.attach(graphOf(PACKAGE))
  // Its two imports, index.js's of b.js and c.js's of d.js, by their opacity.
  const curves = () => canvas.ctx.curves.map(style => Math.round(parseInt(style.slice(-2), 16) / 2.55) / 100)
  assert.deepEqual(FILES.map(canvas.nodeAlpha), [1, 1, 1, 1])
  assert.deepEqual(curves(), [0.66, 0.66])

  graph2.pathFilter = 'index'
  graph2.graphState.requestDraw(); canvas.frame()
  assert.deepEqual(FILES.map(canvas.nodeAlpha), [1, 0.1, 0.1, 0.1])
  assert.deepEqual(FILES.map(canvas.labelAlpha), [1, 0.2, 0.2, 0.2], 'a name stays legible')
  assert.deepEqual(curves(), [0.66, 0.05], 'one matching end keeps an import legible')

  graph2.selected = dep('c')
  graph2.graphState.requestDraw(); canvas.frame()
  assert.equal(canvas.nodeAlpha('c.js'), 1)
  assert.equal(canvas.labelAlpha('c.js'), 1)
})

test('a focused package keeps what the selected file imports lit, as what the pointed one does', t => {
  const canvas = stubStage(t, { focusedPkg: 'dep', selected: dep('index') })
  canvas.attach(graphOf(PACKAGE))
  assert.deepEqual(FILES.map(canvas.nodeAlpha), [1, 1, 0.15, 0.15])
  assert.deepEqual(FILES.map(canvas.labelAlpha), [1, 1, 0.2, 0.2])
  const { x, y } = canvas.ctx.labels.find(l => l.text === 'd.js')
  canvas.move(x, y - 8)
  assert.deepEqual(FILES.map(canvas.nodeAlpha), [1, 1, 1, 1], 'the pointed file\'s neighbors join them')
})

test('only the pointer over the stage hovers: the side panel covers nodes past its edge', t => {
  const canvas = stubStage(t, { focusedPkg: 'dep' })
  canvas.attach(graphOf(PACKAGE))
  // Zoomed in until a node lies past the stage's right edge, under the panel.
  for (let i = 0; i < 3; i++) canvas.click('#g2-zoom-in')
  const under = canvas.ctx.labels.find(({ x, y }) => x > STAGE.width + 20 && y < STAGE.height)
  canvas.move(under.x, under.y - 8, new EventTarget())
  assert.equal(canvas.tooltip.classList.contains('show'), false)
  assert.deepEqual(FILES.map(canvas.labelAlpha), [1, 1, 1, 1])
})

test('a tooltip shown before a render re-attached the canvas hides once the pointer leaves its node', t => {
  const canvas = stubStage(t, { focusedPkg: 'dep' })
  canvas.attach(graphOf(PACKAGE))
  const { x, y } = canvas.ctx.labels.find(l => l.text === 'd.js')
  const shown = () => canvas.tooltip.classList.contains('show')
  canvas.move(x, y - 8)
  assert.equal(shown(), true)
  canvas.attach(graphOf(PACKAGE))
  assert.equal(shown(), true, 'the pointer still rests on the node')
  canvas.move(2, 2)
  assert.equal(shown(), false)
})

test('a fullscreen toggle\'s late resize spares the canvas of a later attachment', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const canvas = stubStage(t)
  canvas.attach(graphOf(PACKAGE))
  let sized = 0
  Object.defineProperty(canvas.elements['#g2-canvas'], 'width', { get: () => STAGE.width, set() { sized++ } })
  canvas.toggleFullscreen()
  t.mock.timers.tick(80)
  assert.equal(sized, 1, 'laid out again for the new viewport')
  canvas.toggleFullscreen()
  canvas.attach(graphOf(PACKAGE))
  sized = 0
  t.mock.timers.tick(80)
  assert.equal(sized, 0, 'sizing the canvas would clear what it shows')
})

test('a render right after a fullscreen toggle fits the graph to the resized stage', t => {
  const canvas = stubStage(t, { focusedPkg: 'dep' })
  canvas.attach(graphOf(PACKAGE))
  canvas.stage.getBoundingClientRect = () => ({ ...STAGE, width: 1600, height: 900 })
  canvas.toggleFullscreen()
  canvas.attach(graphOf(PACKAGE))
  const { labels } = canvas.ctx
  canvas.click('#g2-zoom-fit')
  assert.deepEqual(labels, canvas.ctx.labels)
})

test('the zoom buttons listen for the attached canvas alone, however often renders re-attached it', t => {
  const canvas = stubStage(t), signals = []
  canvas.attach(graphOf(PACKAGE))
  for (const id of ['in', 'out', 'fit']) {
    canvas.elements[`#g2-zoom-${id}`].addEventListener = (type, listener, options) => { signals.push(options?.signal) }
  }
  for (let i = 0; i < 3; i++) canvas.attach(graphOf(PACKAGE))
  assert.deepEqual(signals.map(signal => signal?.aborted), [true, true, true, true, true, true, false, false, false])
})
