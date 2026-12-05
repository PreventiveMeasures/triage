import assert from 'node:assert/strict'
import { mock, test } from 'node:test'

const reads = []
mock.module('../ui/view/client-managed.js', { namedExports: { fetchTeamProgress: signal => new Promise(resolve => { reads.push({ signal, resolve }) }) } })
mock.module('../client/managed/public-share.js', { namedExports: { getPublicShare: () => null } })
const { landingTeamProgress } = await import('../ui/view/managed-team-progress.js')
const { teamProgressFrom } = await import('../client/managed/team-progress.js')

const counts = { inprogress: 1, fixed: 2, issues: { open: 3, closed: 4 }, pulls: { open: 5, merged: 6 } }
const settle = () => new Promise(resolve => { setImmediate(resolve) })

test('the landing reads its teams\' progress where it shows, again as their catalog changes or it shows again, and forgets it with the account', async () => {
  const session = { id: 's', role: 'view' }, teams = [{ id: 't' }]
  let changed = 0
  const progress = (options = {}) => landingTeamProgress({ managed: true, session, teams, shown: true, ...options }, () => changed++)
  assert.equal(progress({ shown: false }), null)
  assert.equal(reads.length, 0, 'none read while it is hidden')
  assert.equal(progress(), null)
  assert.equal(reads.length, 1)
  progress()
  assert.equal(reads.length, 1, 'a repaint reads none again')
  const read = { teams: new Map([['t', counts]]), total: counts }
  reads[0].resolve(read)
  await settle()
  assert.equal(changed, 1)
  assert.equal(progress(), read)
  progress({ shown: false })
  assert.equal(progress(), read, 'shown again, the last read till the next lands')
  assert.equal(reads.length, 2)
  reads[1].resolve(null)
  await settle()
  assert.equal(changed, 1)
  assert.equal(progress(), read, 'a failed read keeps the last')
  progress({ teams: [...teams] })
  assert.equal(reads.length, 3, 'a new catalog is read again')
  progress({ teams: [{ id: 'other' }] })
  assert.ok(reads[2].signal.aborted, 'a later read replaces one in flight')
  reads[2].resolve(read)
  await settle()
  assert.equal(changed, 1, 'a replaced read lands nothing')
  assert.equal(progress({ session: { id: 'other', role: 'view' } }), null, 'another account keeps none of the last\'s')
  assert.ok(reads[3].signal.aborted)
  for (const options of [{ managed: false }, { session: null }, { session: { id: 'p', role: 'view', publicShare: true } }, { session: { id: 'n', role: 'none' } }, { teams: [] }]) {
    const before = reads.length
    assert.equal(progress(options), null)
    assert.equal(reads.length, before, JSON.stringify(options))
  }
})

test('progress is read only whole: every count a safe integer, none negative', () => {
  assert.deepEqual(teamProgressFrom({ ...counts, extra: 1 }), counts)
  for (const broken of [null, {}, { ...counts, fixed: -1 }, { ...counts, inprogress: 1.5 }, { ...counts, issues: { open: 1 } }, { ...counts, pulls: { open: '1', merged: 0 } }]) {
    assert.equal(teamProgressFrom(broken), null, JSON.stringify(broken))
  }
})
