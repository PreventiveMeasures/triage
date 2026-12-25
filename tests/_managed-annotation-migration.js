// Annotations a server before scopes wrote by finding ID alone, and where the
// migration to scopes puts each (server-managed/annotation-scope.ts
// SCOPE_ANNOTATIONS_SQL): shared by the SQLite and Postgres upgrade tests.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setup } from './_managed-mutation-safety.js'
import { at, onReport } from './_managed-annotation-keys.js'

// Run on the stored database between the two opens: a comment older than
// comment trails, and the migration left to run again.
export const BEFORE_SCOPES_SQL = `INSERT INTO managed_finding_comment (id, finding_id, body, created_at, updated_at) VALUES ('legacy:old', 'in-two-places', 'Old note', 1, 1);
  DELETE FROM managed_schema_version WHERE version = 44;`

export async function seedUnscopedAnnotations(db) {
  const admin = await setup(db)
  const report = async (repoId, repoDirectory = '') => {
    const id = randomUUID()
    await db.insertReport({ id, filename: `${id}.json`, contentType: 'application/json', byteSize: 2, sha256: id, uploadedBy: admin.userId, repoId, repoDirectory, visible: true, confirmedOffered: false }, Date.now())
    return id
  }
  const nested = await report(1, 'pkg:a/100%'), one = await report(1), two = await report(2), unfiled = await report(null)
  // Each event names the report it was written through, as those servers recorded it.
  const write = (id, reportId, color = 'red') => db.setTriageEntries([[id, { color }]], admin.userId, 'admin', Date.now(), reportId)
  await write('in-one', one)
  await write('in-two-places', one, 'red')
  await write('in-two-places', two, 'green')
  await write('nested', nested)
  await write('unfiled', unfiled)
  // Written through reports deleted since. The activity log keeps where one sat
  // when it was deleted, as the server records it (http.ts handleDeleteReport).
  const remove = async (id, place) => {
    const { repoId, repoDirectory, filename } = await db.getReport(id)
    await db.deleteReport(id)
    if (place) await db.recordActivity({ kind: 'delete', actor: 'admin', actorId: admin.userId, action: 'deleted a report', repoId, repoDirectory, reportId: id, report: filename }, Date.now())
  }
  const gone = await report(2, 'old'), goneUnfiled = await report(null), lost = await report(2)
  await write('deleted-in-place', gone)
  await write('deleted-unfiled', goneUnfiled)
  await write('deleted-unrecorded', lost)
  const late = await db.createComment({ findingId: 'deleted-in-place', body: 'On a deleted report', authorId: admin.userId, authorLogin: 'admin', reportId: gone }, 3)
  await remove(gone, true)
  await remove(goneUnfiled, true)
  await remove(lost, false)
  await db.setTriage('no-report', { color: 'red' }, admin.userId, 'admin', Date.now())
  // Planted through repository 2 before the upgrade, to read as repository 1's
  // entry, or as a kept-aside one, after it.
  await write(at(1, 'in-one'), two, 'green')
  await write('legacy:no-report', two, 'green')
  const noted = await db.createComment({ findingId: 'in-one', body: 'On repository 1', authorId: admin.userId, authorLogin: 'admin', reportId: one }, 1)
  const orphan = await db.createComment({ findingId: 'no-report', body: 'No report', authorId: admin.userId, authorLogin: 'admin' }, 2)
  return { unfiled, noted: noted.id, orphan: orphan.id, late: late.id }
}

export async function checkScopedAnnotations(db, { unfiled, noted, orphan, late }) {
  assert.equal(at(1, 'nested', 'pkg:a/100%'), 'r1.pkg%3Aa/100%25:nested', 'a directory puts no colon of its own in a key')
  // The entry as it stood goes to each place that wrote it: where the report
  // sits, or sat when it was deleted. One no report vouches for is kept aside,
  // and a planted one stays where it was planted.
  const expected = { [at(1, 'in-one')]: 'red', [at(1, 'in-two-places')]: 'green', [at(2, 'in-two-places')]: 'green', [at(1, 'nested', 'pkg:a/100%')]: 'red',
    [onReport(unfiled, 'unfiled')]: 'red', 'legacy:no-report': 'red', [at(2, at(1, 'in-one'))]: 'green', [at(2, 'legacy:no-report')]: 'green',
    [at(2, 'deleted-in-place', 'old')]: 'red', 'legacy:deleted-unfiled': 'red', 'legacy:deleted-unrecorded': 'red' }
  const everywhere = ['in-one', 'in-two-places', 'nested', 'unfiled', 'no-report', at(1, 'in-one'), 'legacy:no-report', 'deleted-in-place', 'deleted-unfiled', 'deleted-unrecorded']
    .flatMap(id => [id, at(1, id), at(2, id), at(1, id, 'pkg:a/100%'), at(2, id, 'old'), onReport(unfiled, id), `legacy:${id}`])
  assert.deepEqual(Object.fromEntries((await db.listTriage(everywhere)).map(row => [row.findingId, row.color])), expected)
  // Each trail follows its own report.
  for (const [key, color] of Object.entries({ ...expected, [at(1, 'in-two-places')]: 'red' })) {
    assert.deepEqual((await db.listTriageHistory(key, 10)).map(event => event.color), [color], key)
  }
  for (const id of ['in-one', 'in-two-places', 'no-report']) assert.deepEqual(await db.listTriageHistory(id, 10), [], `no trail by ${id} alone`)
  // A comment keeps to where it was first written; one older than comment
  // trails, to where its finding was first triaged.
  assert.equal((await db.getComment(noted)).findingId, at(1, 'in-one'))
  assert.equal((await db.getComment(orphan)).findingId, 'legacy:no-report')
  assert.equal((await db.getComment('legacy:old')).findingId, at(1, 'in-two-places'))
  assert.equal((await db.getComment(late)).findingId, at(2, 'deleted-in-place', 'old'))
  assert.deepEqual((await db.listCommentedFindingIds(everywhere)).toSorted(), [at(1, 'in-one'), at(1, 'in-two-places'), 'legacy:no-report', at(2, 'deleted-in-place', 'old')].toSorted())
}
