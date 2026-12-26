// A followed link's ring (ui/view/finding-link-nav.js): one finding wears it
// at a time, the table's rows too, which are in a shadow root.
import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import './_polyfills.js'

const mocks = {
  './dom.js': { report: { querySelector: name => (name === 'finding-table' ? table : null) } },
  './finding-link.js': { unhideFinding: group => group[0].id },
  './finding-link-route.js': { locateLinkedFinding: ({ id }) => ({ group: [{ id }] }), locateReportFinding() {} },
  './group.js': { findGroupById: () => null, groupKey: group => group[0].id, syncGroupTriage() {} },
  './ingest.js': { switchToFile() {}, switchToManagedTeam() {}, switchToWorkspace() {} },
  './lazy-render.js': { scrollRootOf: () => null },
  './render.js': { render() {} },
  './sidebar.js': { renderSidebar() {} },
}
for (const [path, namedExports] of Object.entries(mocks)) mock.module(new URL(path, new URL('../ui/view/', import.meta.url)).href, { namedExports })

function row(id) {
  const classes = new Set()
  return {
    group: [{ id }],
    isConnected: true,
    classList: { add: name => classes.add(name), remove: name => classes.delete(name), contains: name => classes.has(name) },
    getBoundingClientRect: () => ({ top: 10, bottom: 30, height: 20 }),
    scrollIntoView() {},
  }
}
const rows = ['a', 'b'].map(row)
const table = { shadowRoot: { querySelectorAll: () => rows } }
Object.assign(globalThis, {
  CSS: { escape: String },
  // As the browser's: a query doesn't reach into the table's shadow root.
  document: { querySelectorAll: () => [] },
  requestAnimationFrame: callback => setImmediate(callback),
})
globalThis.window ??= globalThis
window.innerHeight = 600

const { state } = await import('../client/state.ts')
const { revealFinding } = await import('../ui/view/finding-link-nav.js')
const ringed = () => rows.filter(({ classList }) => classList.contains('link-target')).map(({ group }) => group[0].id)

test('the ring moves from one table row to the next, and goes on its own', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  state.viewMode = 'table'
  assert.deepEqual(await revealFinding({ id: 'a' }), { ok: true })
  assert.deepEqual(ringed(), ['a'])
  await revealFinding({ id: 'b' })
  assert.deepEqual(ringed(), ['b'])
  t.mock.timers.tick(1600)
  assert.deepEqual(ringed(), [])
})
