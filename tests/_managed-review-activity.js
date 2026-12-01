import assert from 'node:assert/strict'
import { createSession } from '../server-managed/session.ts'
import { hashToken } from '../server-managed/crypto.ts'

const config = { sessionCookieName: 'sid', sessionTtlMs: 3600000 }
const query = { page: 1, limit: 100, kind: 'all', query: '', contexts: null }
const update = { ecosystem: 'npm', package: '@scope/pkg', version: '2.0.0', integrity: 'sha512-target', patchHash: null,
  basePackage: '@scope/pkg', baseVersion: '1.0.0', baseIntegrity: 'sha512-base', basePatchHash: null }
const whole = { ...update, package: 'left-pad', version: '1.3.0', integrity: 'sha512-whole', basePackage: null, baseVersion: null, baseIntegrity: null }
const swap = { ...update, basePackage: 'other', baseVersion: '0.9.0', baseIntegrity: 'sha512-other', patchHash: 'abc' }

// Published package reviews show in history, read of the reviews themselves:
// once each, as first published, with their verdict and never their comments;
// to an admin, and to a manager who reads them in a team they are published
// to, or who wrote them. They count as their author's Last activity.
export async function checkReviewActivity(db) {
  const users = {}
  for (const [i, [login, role]] of [['admin', 'admin'], ['alice', 'triage'], ['manager', 'manage'], ['other', 'manage']].entries()) {
    const session = await createSession(config, db, { githubUserId: i + 900, login, name: null, avatarUrl: null }, Date.now())
    await db.setUserRole(session.userId, role)
    users[login] = { id: session.userId, sid: hashToken(session.setCookie.split(';')[0].slice(4)) }
  }
  for (const team of ['one', 'two']) {
    await db.createTeam(team, team, 1)
    await db.setTeamDependencyReview(users.admin.sid, team, true)
    await db.setTeamMember(team, users.alice.id, { dependencies: true, security: false })
  }
  await db.setTeamMember('one', users.manager.id, { dependencies: false, security: false })
  await db.setTeamMember('two', users.other.id, { dependencies: false, security: false })
  const lastActivity = async who => (await db.listUsers()).find(user => user.id === users[who].id).lastActivityAt
  const reviews = async (options = {}) => (await db.listActivity({ ...query, ...options })).history.filter(entry => entry.kind === 'review')
  const manager = who => ({ contexts: [], userId: users[who].id })

  // Each a review of `context` by `who`, its files saved at `at`, published
  // to `teams` at `at + 1`.
  const review = async (who, context, status, teams, at) => {
    const change = (action, now) => db.changeDependencyReview(context, users[who].sid, action, now)
    const before = await reviews()
    let draft = await change({ action: 'save', reviewId: null, revision: null, entryId: null, entry: { file: 'index.js', status, comment: 'A private note.' } }, at)
    draft = await change({ action: 'save', reviewId: draft.id, revision: draft.revision, entryId: null, entry: { file: 'package.json', status, comment: '' } }, at)
    assert.deepEqual(await reviews(), before, 'a draft is no history')
    return change({ action: 'publish', reviewId: draft.id, revision: draft.revision, teamIds: teams, files: ['index.js', 'package.json'], nonTextFiles: [],
      final: { status, comment: 'A private final comment.' } }, at + 1)
  }
  assert.equal(await lastActivity('alice'), null)
  let first = await review('alice', update, 'accept-with-nits', ['one'], 1000)
  assert.equal(await lastActivity('alice'), 1001, 'publishing is its author\'s activity, saving a draft not')
  const entry = { id: `review:${first.id}`, kind: 'review', actor: 'alice', actorId: users.alice.id, actorName: null,
    action: 'published a review (Accept with nits)', repo: null, reportId: null, report: '@scope/pkg@2.0.0 compared with 1.0.0', finding: null, at: 1001 }
  assert.deepEqual(await reviews(), [entry])
  assert.doesNotMatch(JSON.stringify(await db.listActivity(query)), /private/u, 'no review comment is in history')
  assert.deepEqual((await db.listActivity({ ...query, kind: 'review' })).history, [entry])
  assert.equal((await db.listActivity({ ...query, kind: 'triage' })).total, 0)
  for (const search of ['@SCOPE/PKG@2.0.0', 'nits', 'alice']) assert.equal((await db.listActivity({ ...query, query: search })).total, 1, search)
  assert.deepEqual((await db.listActivity(query)).filters.users.map(user => user.login), ['alice'])

  assert.deepEqual(await reviews(manager('manager')), [entry], 'a manager reads those published to their team')
  assert.deepEqual(await reviews(manager('other')), [], 'not those published to another')
  assert.deepEqual((await db.listActivity({ ...query, ...manager('other') })).filters.users, [])
  first = await db.changeDependencyReview(update, users.alice.sid, { action: 'publish', reviewId: first.id, revision: first.revision, teamIds: ['two'], files: [], nonTextFiles: [], final: null }, 5000)
  assert.deepEqual(await reviews(manager('other')), [entry], 'published to one more team, it shows to its managers, as first published')
  assert.deepEqual(await reviews(), [entry], 'and adds no entry')
  await db.changeDependencyReview(update, users.alice.sid, { action: 'revoke', reviewId: first.id, revision: first.revision }, 6000)
  assert.deepEqual(await reviews(), [entry], 'revoked, it was published all the same')
  assert.equal(await lastActivity('alice'), 1001)

  const own = await review('manager', whole, 'reject', ['one'], 7000)
  const other = await review('alice', swap, 'accept', ['two'], 8000)
  assert.deepEqual((await reviews()).map(row => [row.id, row.action, row.report]), [
    [`review:${other.id}`, 'published a review (Accept)', '@scope/pkg@2.0.0 (patched) compared with other@0.9.0'],
    [`review:${own.id}`, 'published a review (Reject)', 'left-pad@1.3.0'],
    [`review:${first.id}`, 'published a review (Accept with nits)', '@scope/pkg@2.0.0 compared with 1.0.0'],
  ])
  assert.equal(await lastActivity('manager'), 7001)
  assert.equal(await lastActivity('alice'), 8001)
  await db.setTeamHidden('one', true, Date.now())
  assert.deepEqual((await reviews(manager('manager'))).map(row => row.id), [`review:${own.id}`], 'a hidden team\'s are none\'s, but a manager\'s own')
  assert.equal((await db.listActivity({ ...query, kind: 'review' })).total, 3, 'an admin reads every one')
}
