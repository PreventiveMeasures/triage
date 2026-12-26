import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { checkBundleAccessSnapshots, checkBundleLocations, checkBundleVisibility } from './_managed-bundle-location.js'
import { openDbFile } from './_managed-db-file.js'
import { openDb } from './_managed-server.js'
import { repo } from './_managed-repository.js'

test('bundle access snapshots preserve role, owner, directory and advisory grants', async t => {
  const db = openDb(t)
  await checkBundleAccessSnapshots(db)
})

test('SQLite bundle directories scope team catalogs, access, advisories, public links, and activity', async t => {
  const db = openDb(t)
  await checkBundleLocations(db)
})

test('SQLite migrates existing bundles to root and persists editable directories across restarts', async t => {
  const file = await openDbFile(t)
  await file.db.selectRepo(repo, 1)
  await file.db.insertBundle({ id: 'bundle', filename: 'source.map', integrity: 'hash', kind: 'sourcemap', byteSize: 2, repoId: 1, uploadedBy: null }, 1)
  let db = await file.reopen(legacy => legacy.exec('DROP INDEX managed_bundle_repo_idx; ALTER TABLE managed_bundle DROP COLUMN repo_directory; ALTER TABLE managed_bundle DROP COLUMN visible'))
  assert.equal((await db.getBundle('bundle')).repoDirectory, '')
  const indexes = new DatabaseSync(file.path)
  try {
    assert.deepEqual(indexes.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('managed_report_repo_idx', 'managed_bundle_repo_idx') ORDER BY name").all().map(row => row.name),
      ['managed_bundle_repo_idx', 'managed_report_repo_idx'], 'the repository indexes are made after the column migration')
  } finally { indexes.close() }
  assert.equal((await db.getBundle('bundle')).visible, true, 'existing bundles retain visibility')
  await db.setBundleVisible('bundle', false)
  await db.setBundleRepo('bundle', 1, 'foo/sub')
  db = await file.reopen()
  assert.equal((await db.getBundleByIntegrity('hash')).repoDirectory, 'foo/sub')
  assert.equal((await db.getBundle('bundle')).visible, false, 'reopening preserves hidden bundles')
  assert.equal((await db.listBundles())[0].repoDirectory, 'foo/sub')
})

test('SQLite bundle visibility controls catalogs, access, public links and feed revisions', async t => {
  const db = openDb(t)
  await checkBundleVisibility(db)
})
