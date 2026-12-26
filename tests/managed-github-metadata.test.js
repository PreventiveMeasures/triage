import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openDbFile } from './_managed-db-file.js'
import { checkGithubCommitStore, checkGithubMetadataStore } from './_managed-github-metadata.js'
import { repo } from './_managed-repository.js'

test('SQLite upgrades existing databases and retains GitHub metadata across restarts without eviction', async t => {
  const file = await openDbFile(t)
  const db = await file.reopen(legacy => legacy.exec('DROP TABLE managed_github_metadata; DROP TABLE managed_github_repository_visibility'))
  const merged = await checkGithubMetadataStore(db)
  const reopened = await file.reopen()
  assert.deepEqual(await reopened.listGithubMetadata([merged.key]), [merged])
  assert.deepEqual(await reopened.listGithubRepositoryVisibility([8]), [{ repoId: 8, github: 'Org/Public', public: true, checkedAt: 1 }])
})

test('SQLite adds closure reasons and attempts to an existing metadata table without discarding its cache', async t => {
  const file = await openDbFile(t)
  const cached = { key: '7:issue:9', title: 'Legacy issue', description: 'Retained body', status: 'closed', stateReason: null, fetchedAt: 1, attemptedAt: null }
  await file.db.setGithubMetadata([cached])
  let db = await file.reopen(legacy => legacy.exec(`ALTER TABLE managed_github_metadata DROP COLUMN state_reason;
    ALTER TABLE managed_github_metadata DROP COLUMN attempted_at; DROP TABLE managed_github_repository_visibility`))
  assert.deepEqual(await db.listGithubMetadata([cached.key]), [cached])
  Object.assign(cached, { stateReason: 'completed', fetchedAt: 2 })
  await db.setGithubMetadata([cached])
  cached.attemptedAt = 100
  await db.recordGithubMetadataAttempts([cached.key], cached.attemptedAt)
  db = await file.reopen()
  assert.deepEqual(await db.listGithubMetadata([cached.key]), [cached])
})

test('SQLite adds the commit and tag caches to existing databases, keeps commits across restarts and drops tags with their repository', async t => {
  const file = await openDbFile(t)
  const db = await file.reopen(legacy => legacy.exec('DROP TABLE managed_github_tag_listing; DROP TABLE managed_github_tag; DROP TABLE managed_github_commit'))
  await db.selectRepo({ ...repo, repoId: 7, fullName: 'Org/Repo', private: true }, Date.now())
  const commit = await checkGithubCommitStore(db)
  const reopened = await file.reopen()
  assert.deepEqual(await reopened.listGithubCommits([commit.key]), [commit])
  assert.deepEqual(await reopened.listGithubCommitTags([commit.key]), [{ key: commit.key, name: 'v1' }])
  const removed = await file.reopen(raw => raw.exec('PRAGMA foreign_keys = ON; DELETE FROM managed_selected_repo WHERE repo_id = 7'))
  assert.deepEqual(await removed.listGithubCommitTags([commit.key]), [], 'tags go with their repository')
  assert.deepEqual(await removed.listGithubCommits([commit.key]), [commit], 'commit details are kept like PR metadata')
})
