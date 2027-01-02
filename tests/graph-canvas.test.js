import assert from 'node:assert/strict'
import * as lit from 'lit'
import { mock, test } from 'node:test'

mock.module('lit', { exports: { ...lit, render: (value, slot) => { slot.value = value } } })
const { attachGraph2Interaction } = await import('../ui/view/graph/canvas.js')
const { buildGraph } = await import('../ui/view/graph/data.js')
const { cleanupGraph2, graph2 } = await import('../ui/view/graph/state.js')

const initial = { ...graph2 }
const STAGE = { left: 100, top: 50, width: 800, height: 600 }
const dep = file => `node_modules/dep/${file}.js`
const TREE = {
  'src/main.js': { imports: [dep('index')] },
  [dep('index')]: { imports: [dep('b')] },
  [dep('b')]: { imports: [] },
  [dep('c')]: { imports: [dep('d')] },
  [dep('d')]: { imports: [] },
}
const FILES = ['index.js', 'b.js', 'c.js', 'd.js']
const PACKAGE = Object.fromEntries(Object.entries(TREE).filter(([file]) => file.startsWith('node_modules/')))

const graphOf = tree => Object.assign(buildGraph(tree, Object.keys(tree), new Map()), { supportsLayers: true })

// Every circle filled, curve stroked and label written in the last frame.
function recordingContext() {
  let arc = null, curve = false
  const ctx = {
    beginPath() { arc = null; curve = false }, arc(x, y, r) { arc = { x, y, r } },
    quadraticCurveTo() { curve = true }, stroke() { if (curve) ctx.curves.push(this.strokeStyle) },
    fill() { if (arc) ctx.circles.push({ ...arc, alpha: this.globalAlpha }) },
    fillRect() { ctx.circles = []; ctx.curves = []; ctx.labels = [] },
    fillText(text, x, y) { ctx.labels.push({ text, x, y, alpha: this.globalAlpha }) },
    measureText: text => ({ width: text.length * 6 }),
    createLinearGradient: () => ({ addColorStop() {} }), createRadialGradient: () => ({ addColorStop() {} }),
  }
  for (const name of ['save', 'restore', 'setTransform', 'translate', 'scale', 'rect', 'clip', 'moveTo', 'lineTo', 'bezierCurveTo',
    'closePath', 'strokeText', 'strokeRect', 'setLineDash']) ctx[name] = () => {}
  return ctx
}

function classList() {
  const names = new Set()
  return { add: name => names.add(name), remove: name => names.delete(name), contains: name => names.has(name), toggle: name => names.delete(name) || names.add(name) }
}

// The elements outlive attachments, as one Lit template draws every layout.
function stubStage(t, state = {}) {
  let bodyChanged = null
  const frames = []
  const frame = () => { for (const callback of frames.splice(0)) callback?.() }
  const ctx = recordingContext()
  const element = more => Object.assign(new EventTarget(), { style: {} }, more)
  const stage = element({ getBoundingClientRect: () => STAGE })
  const tooltip = element({ classList: classList() })
  const elements = {
    '#g2-canvas': element({ getContext: () => ctx }), '#g2-tooltip': tooltip, '.graph2-stage': stage,
    '#g2-zoom-in': element(), '#g2-zoom-out': element(), '#g2-zoom-pct': element(), '#g2-zoom-fit': element(),
  }
  globalThis.window = new EventTarget()
  globalThis.document = { body: { classList: classList() } }
  globalThis.ResizeObserver = class { observe() {} disconnect() {} }
  globalThis.MutationObserver = class {
    constructor(callback) { bodyChanged = callback }
    observe() {}
    disconnect() {}
  }
  globalThis.requestAnimationFrame = callback => frames.push(callback)
  globalThis.cancelAnimationFrame = id => { delete frames[id - 1] }
  Object.assign(graph2, initial, state)
  t.after(() => cleanupGraph2())
  const root = { querySelector: selector => elements[selector] }
  const labeled = text => ctx.labels.find(label => label.text === text)
  return {
    ctx, elements, tooltip, stage,
    attach(graph = graphOf(PACKAGE)) {
      attachGraph2Interaction({ querySelector: () => ({ shadowRoot: root }) }, graph, () => {})
      frame()
    },
    redraw() { graph2.graphState.requestDraw(); frame() },
    move(x, y, over = stage) {
      window.dispatchEvent(Object.assign(new Event('mousemove'), { clientX: STAGE.left + x, clientY: STAGE.top + y, composedPath: () => [over] }))
      frame()
    },
    // Onto the node above its label.
    hover(label) { const { x, y } = labeled(label); this.move(x, y - 8) },
    click(selector) { elements[selector].dispatchEvent(new Event('click')); frame() },
    toggleFullscreen() {
      const { classList: body } = document.body
      const oldValue = body.contains('report-fullscreen') ? 'report-fullscreen' : ''
      body.toggle('report-fullscreen')
      bodyChanged([{ oldValue }])
    },
    nodeAlpha(label) {
      const { x, y } = labeled(label)
      return ctx.circles.find(c => Math.hypot(c.x - x, c.y + c.r + 4 - y) < 1e-6).alpha
    },
    labelAlpha: label => labeled(label).alpha,
  }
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

test('a focused package dims the files its filters miss, though never the selected one, and the imports between them', t => {
  const canvas = stubStage(t, { focusedPkg: 'dep' })
  canvas.attach()
  // The opacity of its two imports, index.js's of b.js and c.js's of d.js.
  const curves = () => canvas.ctx.curves.map(style => Math.round(parseInt(style.slice(-2), 16) / 2.55) / 100)
  assert.deepEqual(FILES.map(canvas.nodeAlpha), [1, 1, 1, 1])
  assert.deepEqual(curves(), [0.66, 0.66])

  graph2.pathFilter = 'index'
  canvas.redraw()
  assert.deepEqual(FILES.map(canvas.nodeAlpha), [1, 0.1, 0.1, 0.1])
  assert.deepEqual(FILES.map(canvas.labelAlpha), [1, 0.2, 0.2, 0.2], 'a name stays legible')
  assert.deepEqual(curves(), [0.66, 0.05], 'one matching end keeps an import legible')

  graph2.selected = dep('c')
  canvas.redraw()
  assert.equal(canvas.nodeAlpha('c.js'), 1)
  assert.equal(canvas.labelAlpha('c.js'), 1)
})

test('a focused package keeps what the selected file imports lit, as what the pointed one does', t => {
  const canvas = stubStage(t, { focusedPkg: 'dep', selected: dep('index') })
  canvas.attach()
  assert.deepEqual(FILES.map(canvas.nodeAlpha), [1, 1, 0.15, 0.15])
  assert.deepEqual(FILES.map(canvas.labelAlpha), [1, 1, 0.2, 0.2])
  canvas.hover('d.js')
  assert.deepEqual(FILES.map(canvas.nodeAlpha), [1, 1, 1, 1], 'the pointed file\'s neighbors join them')
})

test('only the pointer over the stage hovers: the side panel covers nodes past its edge', t => {
  const canvas = stubStage(t, { focusedPkg: 'dep' })
  canvas.attach()
  // Zoomed in until a node lies past the stage's right edge, under the panel.
  for (let i = 0; i < 3; i++) canvas.click('#g2-zoom-in')
  const under = canvas.ctx.labels.find(({ x, y }) => x > STAGE.width + 20 && y < STAGE.height)
  canvas.move(under.x, under.y - 8, new EventTarget())
  assert.equal(canvas.tooltip.classList.contains('show'), false)
  assert.deepEqual(FILES.map(canvas.labelAlpha), [1, 1, 1, 1])
})

test('a tooltip shown before a render re-attached the canvas hides once the pointer leaves its node', t => {
  const canvas = stubStage(t, { focusedPkg: 'dep' })
  canvas.attach()
  const shown = () => canvas.tooltip.classList.contains('show')
  canvas.hover('d.js')
  assert.equal(shown(), true)
  canvas.attach()
  assert.equal(shown(), true, 'the pointer still rests on the node')
  canvas.move(2, 2)
  assert.equal(shown(), false)
})

test('a fullscreen toggle\'s late resize spares the canvas of a later attachment', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const canvas = stubStage(t)
  canvas.attach()
  let sized = 0
  Object.defineProperty(canvas.elements['#g2-canvas'], 'width', { get: () => STAGE.width, set() { sized++ } })
  canvas.toggleFullscreen()
  t.mock.timers.tick(80)
  assert.equal(sized, 1, 'laid out again for the new viewport')
  canvas.toggleFullscreen()
  canvas.attach()
  sized = 0
  t.mock.timers.tick(80)
  assert.equal(sized, 0, 'sizing the canvas would clear what it shows')
})

test('a render right after a fullscreen toggle fits the graph to the resized stage', t => {
  const canvas = stubStage(t, { focusedPkg: 'dep' })
  canvas.attach()
  canvas.stage.getBoundingClientRect = () => ({ ...STAGE, width: 1600, height: 900 })
  canvas.toggleFullscreen()
  canvas.attach()
  const { labels } = canvas.ctx
  canvas.click('#g2-zoom-fit')
  assert.deepEqual(labels, canvas.ctx.labels)
})

test('the zoom buttons listen for the attached canvas alone, however often renders re-attached it', t => {
  const canvas = stubStage(t), signals = []
  canvas.attach()
  for (const id of ['in', 'out', 'fit']) {
    canvas.elements[`#g2-zoom-${id}`].addEventListener = (type, listener, options) => { signals.push(options?.signal) }
  }
  for (let i = 0; i < 3; i++) canvas.attach()
  assert.deepEqual(signals.map(signal => signal?.aborted), [true, true, true, true, true, true, false, false, false])
})
