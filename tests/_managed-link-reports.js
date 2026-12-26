import assert from 'node:assert/strict'
import { sidOf } from './_managed-reviewers.js'
import { signIn } from './_managed-server.js'

export async function checkLinkReports(db, readRows) {
  const session = await signIn(db, 'links-admin', { role: 'admin' }), sid = sidOf(session)
  assert.ok((await db.sessionWithUser(sid, Date.now()))?.session)
  const imported = await db.importLinkReport(sid, 'duplicates.link.json', '[["visible-a", "hidden-bridge"], ["hidden-bridge", "visible-b"]]')
  assert.equal(imported.reused, false)
  assert.equal(imported.report.enabled, true)
  const rows = await readRows()
  assert.equal(rows.length, 1)
  assert.equal(JSON.stringify(rows).includes('hidden-bridge'), false, 'finding IDs are encrypted in SQL')
  assert.equal(rows[0].encrypted_groups.includes('visible-a'), false)
  assert.deepEqual(await db.listReports(), [], 'link reports have no report/team/repository identity')
  const revision = await db.getLinkRevision()
  assert.deepEqual(await db.getEnabledLinkGroups(revision), [['visible-a', 'hidden-bridge'], ['hidden-bridge', 'visible-b']])
  await db.setLinkReportEnabled(sid, imported.report.id, false)
  assert.equal(await db.getLinkRevision(), '')
  await assert.rejects(db.getEnabledLinkGroups(revision), /deduplication-changed/u)
  assert.deepEqual(await db.getEnabledLinkGroups(''), [])
  const detail = await db.getLinkReport(sid, imported.report.id)
  assert.equal(detail.enabled, false)
  assert.deepEqual(detail.groups, [['visible-a', 'hidden-bridge'], ['hidden-bridge', 'visible-b']])
  assert.equal(Object.hasOwn(detail, 'payload'), false)
  const repeated = await db.importLinkReport(sid, 'again.link.json', '[[{"id":"visible-a"},{"id":"hidden-bridge"}], [{"id":"hidden-bridge"},{"id":"visible-b"}]]')
  assert.equal(repeated.reused, true)
  assert.equal(repeated.report.id, imported.report.id)
  assert.equal(repeated.report.enabled, false, 'retrying an import preserves its current setting')
  await db.setLinkReportEnabled(sid, imported.report.id, true)
  assert.equal(await db.getLinkRevision(), revision)
  await db.setUserRole(session.userId, 'manage')
  await assert.rejects(db.getLinkReport(sid, imported.report.id), /forbidden/u)
  await assert.rejects(db.setLinkReportEnabled(sid, imported.report.id, false), /forbidden/u)
  await assert.rejects(db.importLinkReport(sid, 'new.link.json', '[["a", "b"]]'), /forbidden/u)
  return imported.report.id
}
