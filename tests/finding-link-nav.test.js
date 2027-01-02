import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import './_polyfills.js'

function row(id) {
  const classes = new Set()
  return {
    group: [{ id }],
    classList: { add: name => classes.add(name), remove: name => classes.delete(name), contains: name => classes.has(name) },
    getBoundingClientRect: () => ({ top: 10, bottom: 30 }),
    scrollIntoView() {},
  }
}
const rows = ['a', 'b'].map(row)
const mocks = {
  dom: { report: { querySelector: () => ({ shadowRoot: { querySelectorAll: () => rows } }) } },
  'finding-link': { unhideFinding: group => group[0].id },
  'finding-link-route': { locateLinkedFinding: ({ id }) => ({ group: [{ id }] }), locateReportFinding() {} },
  group: { findGroupById: () => null, groupKey: group => group[0].id, syncGroupTriage() {} },
  ingest: { switchToFile() {}, switchToManagedTeam() {}, switchToWorkspace() {} },
  render: { render() {} },
  sidebar: { renderSidebar() {} },
}
for (const [name, exports] of Object.entries(mocks)) mock.module(`../ui/view/${name}.js`, { exports })
// As in a browser, a query doesn't reach into the table's shadow root.
globalThis.document = { querySelectorAll: () => [] }
globalThis.CSS = { escape: String }
globalThis.requestAnimationFrame = callback => setImmediate(callback)
globalThis.window = globalThis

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
