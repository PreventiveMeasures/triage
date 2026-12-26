import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { checkDependencyReviews, checkPatchedReviews, checkReviewedTarballs, checkTeamReviewList, reviewContext } from './_managed-dependency-reviews.js'
import { openDbFile } from './_managed-db-file.js'
import { reviewTeam, sidOf } from './_managed-reviewers.js'
import { openDb, signIn } from './_managed-server.js'

test('dependency review lifecycle, ownership, team access and frozen snapshots (SQLite)', t => checkDependencyReviews(openDb(t)))
test('a team\'s reviews in one statement, each as it is read alone, and their reader asked again in one (SQLite)', t => checkTeamReviewList(openDb(t)))
test('a review keeps the shasums of the tarballs it reads, as its writer tells them (SQLite)', t => checkReviewedTarballs(openDb(t)))
test('a patched version\'s reviews are of its patch, apart from those of it unpatched, each keeping where its patch was read (SQLite)', t => checkPatchedReviews(openDb(t)))

const START = { action: 'start', reviewId: null, revision: null }
// One who reviews in `team`: their id, and their session's.
async function author(db) {
  const session = await signIn(db, 'author', { role: 'admin' })
  await reviewTeam(db, session, 'team', session)
  return { userId: session.userId, sid: sidOf(session) }
}

test('reviews written before patches were reviewed are of no patch, and a database that had them takes drafts of a patch beside them', async t => {
  const file = await openDbFile(t)
  const { userId, sid } = await author(file.db)
  const before = await file.db.changeDependencyReview(reviewContext, sid, START, 100)
  // As a database was before: no patch columns, its drafts one a comparison of the version alone.
  const db = await file.reopen(raw => raw.exec(`DROP INDEX managed_dependency_review_drafts_idx; ALTER TABLE managed_dependency_review DROP COLUMN base_patch_hash;
    ALTER TABLE managed_dependency_review DROP COLUMN patch_hash; ALTER TABLE managed_dependency_review DROP COLUMN patch_source;
    CREATE UNIQUE INDEX managed_dependency_review_unpublished_idx ON managed_dependency_review(user_id, ecosystem, package, version, integrity, base_package, base_version, base_integrity)
    WHERE published_at IS NULL`))
  const [kept] = await db.listOwnDependencyReviewsById(userId, [before.id])
  assert.deepEqual([kept.patchHash, kept.patchSource], [null, null])
  const patched = await db.changeDependencyReview({ ...reviewContext, patchHash: 'a'.repeat(64) }, sid, START, 200,
    { shasum: null, baseShasum: null, patch: { repoId: 1, commit: 'c'.repeat(40), path: 'patches/pkg.patch' } })
  assert.notEqual(patched.id, before.id, 'a draft of the patch beside the version\'s own')
  await assert.rejects(db.changeDependencyReview(reviewContext, sid, START, 300), /review-conflict/u, 'one of each still')
})

test('reviews written before their tarballs\' shasums were kept read none, and those written since keep theirs', async t => {
  const file = await openDbFile(t)
  const { userId, sid } = await author(file.db)
  const before = await file.db.changeDependencyReview(reviewContext, sid, START, 100)
  const db = await file.reopen(raw => raw.exec('ALTER TABLE managed_dependency_review DROP COLUMN shasum; ALTER TABLE managed_dependency_review DROP COLUMN base_shasum'))
  const [kept] = await db.listOwnDependencyReviewsById(userId, [before.id])
  assert.deepEqual([kept.shasum, kept.baseShasum], [null, null])
  const saved = await db.changeDependencyReview(reviewContext, sid, { action: 'save', reviewId: before.id, revision: before.revision, entryId: null,
    entry: { file: 'index.js', status: 'accept', comment: '' } }, 200, { shasum: 'a'.repeat(40), baseShasum: 'b'.repeat(40) })
  assert.deepEqual([saved.shasum, saved.baseShasum], ['a'.repeat(40), 'b'.repeat(40)])
})

test('legacy notes become one editable note when continuing, without rewriting frozen rows', async t => {
  const file = await openDbFile(t)
  const { userId, sid } = await author(file.db)
  let review = await file.db.changeDependencyReview(reviewContext, sid, { action: 'save', reviewId: null, revision: null, entryId: null,
    entry: { file: 'index.js', status: 'reject', comment: 'First concern.' } }, 100)
  review = await file.db.changeDependencyReview(reviewContext, sid, { action: 'publish', reviewId: review.id, revision: review.revision,
    teamIds: ['team'], files: ['index.js'], nonTextFiles: [], final: { status: 'reject', comment: '' } }, 300)
  const db = await file.reopen(raw => {
    const note = (id, path, status, comment) => raw.prepare('INSERT INTO managed_dependency_file_review (id, review_id, file, status, comment, time) VALUES (?, ?, ?, ?, ?, 200)')
      .run(id, review.id, path, status, comment)
    assert.throws(() => note('whole-note', null, null, 'Only the final comment is supported.'), /NOT NULL/u)
    note('legacy-note', 'index.js', 'accept-with-nits', 'Second concern.')
    for (const path of ['index.js', 'unchecked.js']) note(`unchecked-${path}`, path, null, 'Hidden unchecked note.')
  })
  const raw = new DatabaseSync(file.path)
  t.after(() => raw.close())
  const notes = id => raw.prepare('SELECT count(*) AS n FROM managed_dependency_file_review WHERE review_id = ?').get(id).n
  const frozen = (await db.listDependencyReviews(reviewContext, userId))[0]
  assert.equal(frozen.entries.length, 1)
  assert.equal(frozen.entries[0].comment, 'First concern.\n\nSecond concern.')
  assert.equal(frozen.entries[0].status, 'reject')
  let continued = await db.changeDependencyReview(reviewContext, sid, { action: 'continue', reviewId: review.id, revision: review.revision }, 400)
  assert.equal(continued.entries.length, 1)
  continued = await db.changeDependencyReview(reviewContext, sid, { action: 'save', reviewId: continued.id, revision: continued.revision,
    entryId: null, entry: { file: 'index.js', status: 'accept', comment: 'Both resolved.' } }, 500)
  assert.equal(continued.entries.length, 1)
  assert.equal(continued.verdictLimit, 'accept')
  assert.equal(continued.entries[0].comment, 'Both resolved.')
  assert.equal(notes(review.id), 4)
  assert.deepEqual((await db.listDependencyReviews(reviewContext, userId)).find(row => row.id === review.id).entries, frozen.entries)
  continued = await db.changeDependencyReview(reviewContext, sid, { action: 'save', reviewId: continued.id, revision: continued.revision,
    entryId: continued.entries[0].id, entry: { file: 'index.js', status: null, comment: 'Do not retain this note.' } }, 600)
  assert.deepEqual(continued.entries, [])
  assert.equal(notes(continued.id), 0)
  await db.discardDependencyReview(sid, continued.id, continued.revision)
  assert.equal(notes(continued.id), 0)
  assert.equal(notes(review.id), 4)
  raw.prepare('UPDATE managed_dependency_review SET files = ? WHERE id = ?').run(JSON.stringify(['index.js']), review.id)
  const legacy = (await db.listOwnDependencyReviews(userId, null)).reviews.find(row => row.id === review.id)
  assert.equal(legacy.coverage, 'partial', 'a historical snapshot without file type evidence cannot certify a full review')
  assert.equal(legacy.nonTextFiles, null)
  assert.deepEqual(legacy.entries, frozen.entries, 'classification does not rewrite frozen verdicts or notes')
})

test('SQLite upgrades existing teams without enabling review or losing memberships', async t => {
  const file = await openDbFile(t)
  await file.db.createTeam('team', 'Existing team', 100)
  const upgraded = await file.reopen(raw => raw.exec(`DROP TABLE managed_dependency_review_team; DROP TABLE managed_dependency_file_review;
    DROP TABLE managed_dependency_review; ALTER TABLE managed_team DROP COLUMN dependency_review;`))
  assert.equal((await upgraded.getTeam('team')).name, 'Existing team')
  assert.deepEqual(await upgraded.listDependencyReviewEnabledTeams(), [])
})

test('My reviews paginates tied timestamps without skipping or repeating sets', async t => {
  const db = openDb(t)
  const { userId, sid } = await author(db)
  for (let version = 0; version < 51; version++) {
    await db.changeDependencyReview({ ecosystem: 'npm', package: 'lib', version: `1.0.${version}`, integrity: `sha512-${version}`,
      basePackage: null, baseVersion: null, baseIntegrity: null }, sid, START, 100)
  }
  const first = await db.listOwnDependencyReviews(userId, null)
  assert.equal(first.reviews.length, 50)
  assert.ok(first.next)
  const second = await db.listOwnDependencyReviews(userId, first.next)
  assert.equal(second.reviews.length, 1)
  assert.equal(second.next, null)
  assert.equal(new Set([...first.reviews, ...second.reviews].map(review => review.id)).size, 51)
})
