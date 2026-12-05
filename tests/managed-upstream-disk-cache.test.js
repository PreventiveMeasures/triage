import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { parseBundleBuild } from '../server-managed/bundle-build.ts'
import { openSqliteManagedDb } from '../server-managed/db.ts'
import { auditCache } from '../server-managed/upstream-cache.ts'

// Where upstream keeps what audits and bundle builds fetch: on disk in the
// server's cache directory (its default location, off Vercel), or with none
// (Vercel), nowhere; but audits' listings and public names, in the database.
const audits = [], builds = [], cacheDirs = []
mock.module('@exodus/stasis/vfs-bundle', { namedExports: {
  buildGitHubBundle: options => { builds.push(options); return Promise.reject(new Error('built no further')) },
  bundleFileBytes: () => { throw new Error('built no further') },
  setCacheDir: dir => { cacheDirs.push(dir) },
} })
mock.module('@preventive/upstream/advisories.js', { namedExports: {
  advisories: (_packages, options) => { audits.push(options); return Promise.resolve([]) },
} })
const { buildStasisBundle } = await import('../server-managed/bundle-build-worker.js')
const { fetchBundleAdvisories } = await import('../server-managed/bundle-advisories.ts')

test('bundle builds cache on disk in the cache directory, and nowhere without one', async () => {
  const input = parseBundleBuild({ repoId: 1, commit: 'a'.repeat(40), entries: ['index.js'], conditions: { preset: 'node', conditions: ['node'], platforms: [] } })
  const client = { listRepoDir: () => Promise.resolve([]) }
  for (const cacheDir of ['/var/cache/upstream', null]) {
    await assert.rejects(buildStasisBundle({ input, github: 'org/repo', token: null, maxBytes: 1, scopes: [null], cacheDir }, client), /built no further/u)
  }
  assert.deepEqual(cacheDirs, ['/var/cache/upstream', false])
  assert.equal(Object.hasOwn(builds[0], 'cache'), false, 'the cache set keeps the tarballs and version documents')
  assert.equal(builds[1].cache, false)
})

test('audits keep listings in the database store, and with a cache directory the rest on disk', async t => {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const signal = new AbortController().signal
  const packages = [{ ecosystem: 'npm', name: 'dep', versions: ['1.0.0'] }]
  for (const cache of [auditCache('/var/cache/upstream', db, signal), auditCache(null, db, signal)]) {
    assert.equal((await fetchBundleAdvisories(packages, signal, { repoAdvisories: true, cache })).status, 200)
  }
  assert.equal(typeof audits[0].cache?.read, 'function', 'a store of its own, upstream\'s cache set not taken')
  assert.equal(typeof audits[1].cache?.read, 'function')
})
