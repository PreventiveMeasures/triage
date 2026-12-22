// links-preview.js openFindingPreview on another page: a team's has the team's issues and Fix links read.
import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import './_polyfills.js'

const reads = []
mock.module('../ui/view/managed-triage.js', { namedExports: {
  readPreviewAnnotations: (teamId, reportId, ids, isCurrent) => { reads.push({ teamId, reportId, ids, isCurrent }) },
} })
const { state } = await import('../client/state.ts')
const { closeLinksPreview, openFindingPreview } = await import('../ui/view/links-preview.js')

const report = { id: 'r1', filename: 'deps.json', repo: { github: 'org/one', directory: '' },
  data: { type: 'dependencies', findings: [[{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }], [{ id: 'c', title: 'C' }]] } }
const settle = () => new Promise(resolve => { setImmediate(resolve) })

test('a team\'s page has its issues and Fix links read for the finding\'s row, while it is shown; another page\'s none', async () => {
  state.currentManagedTeam = 't1'
  assert.equal(openFindingPreview({ team: 't1', isConnected: true }, { report, id: 'b' }), true)
  await settle()
  assert.deepEqual(reads.map(({ teamId, reportId, ids }) => ({ teamId, reportId, ids })), [{ teamId: 't1', reportId: 'r1', ids: ['a', 'b'] }])
  assert.equal(reads[0].isCurrent(), true)
  closeLinksPreview()
  assert.equal(reads[0].isCurrent(), false, 'not once closed')
  assert.equal(openFindingPreview({ team: 't2', isConnected: true }, { report, id: 'c' }), true, 'another team\'s')
  assert.equal(openFindingPreview({ repo: 7, isConnected: true }, { report, id: 'c' }), true, 'a repository\'s')
  state.currentManagedTeam = null
  assert.equal(openFindingPreview({ isConnected: true }, { report, id: 'c' }), true, 'Manage\'s')
  await settle()
  assert.equal(reads.length, 1)
})
