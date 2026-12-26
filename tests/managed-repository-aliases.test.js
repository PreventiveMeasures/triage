import assert from 'node:assert/strict'
import { test } from 'node:test'
import { brotliCompressSync } from 'node:zlib'
import { bundleIntegrity } from '../server-managed/bundle.ts'
import { checkRepositoryAliases, checkRepositoryRenames } from './_managed-repository-aliases.js'
import { harness, memoryStore, setup } from './_managed-mutation-safety.js'
import { repo } from './_managed-repository.js'
import { openDb, signIn } from './_managed-server.js'

const path = '/api/admin/repositories/aliases'
const brotli = doc => brotliCompressSync(Buffer.from(JSON.stringify(doc)))
// An admin of two repositories, `org/old` an alias of a directory of the
// second: their requests, each answer's body parsed, and those of uploads,
// changes to an alias, and where a report of what `query` says would go.
async function fixture(t) {
  const db = openDb(t)
  const bundles = memoryStore(), reports = memoryStore(), session = await setup(db)
  const handle = harness(db, reports, bundles)
  const send = async (url, options) => {
    const { status, body } = await handle(url, { session, ...options })
    return { status, body: body ? JSON.parse(body) : null }
  }
  const saved = await send(path, { body: { oldRepo: 'org/old', oldPath: '', repoId: 2, newPath: 'projects/a' } })
  assert.equal(saved.status, 201)
  return { db, session, reports, bundles, send, alias: saved.body,
    uploadBundle: (body, headers) => send('/api/admin/bundles', { body, headers: { 'x-bundle-filename': 'old.stasis.code.br', ...headers } }),
    uploadReport: (body, options) => send('/api/admin/reports', { body, ...options }),
    change: alias => send(`${path}/${alias.id}`, { method: 'PATCH', body: alias }),
    suggested: async (query, options) => (await send(`/api/admin/repositories/resolve?${new URLSearchParams(query)}`, { method: 'GET', ...options })).body.location }
}
// Where an answer's upload went.
const placed = ({ body }) => [body.repoId, body.repoDirectory]

test('SQLite aliases validate, select the longest directory boundary and enforce admin writes', t => checkRepositoryAliases(openDb(t)))

test('SQLite renames a repository GitHub renamed, its old name an alias of it where that names nothing else', t => checkRepositoryRenames(openDb(t)))

test('aliases assign new reports and bundles without modifying bytes, paths, findings or identities', async t => {
  const { db, send, reports, bundles, alias, uploadBundle, uploadReport, change } = await fixture(t)
  const report = { repo: { github: 'ORG/OLD' }, findings: [{ id: 'original', repo: { github: 'org/old' }, file: 'src/a.js', evidence: [{ file: 'src/b.js' }] }] }
  const bytes = brotli({ version: 0, repo: { github: 'org/old' }, sources: { 'src/a.js': 'original' } })
  report.bundleHashes = [bundleIntegrity(bytes)]
  const storedBundle = await uploadBundle(bytes), storedReport = await uploadReport(report)
  for (const stored of [storedReport, storedBundle]) assert.deepEqual([stored.status, placed(stored)], [201, [2, 'projects/a']])
  assert.equal(storedReport.body.repoEmbedded, true)
  assert.equal((await db.getReport(storedReport.body.id)).bundleId, storedBundle.body.id)
  assert.equal(storedBundle.body.integrity, report.bundleHashes[0])
  assert.deepEqual(await reports.get(storedReport.body.id), Buffer.from(JSON.stringify(report)))
  assert.deepEqual(await bundles.get(storedBundle.body.id), bytes)
  assert.equal((await change({ ...alias, repoId: 1, newPath: 'new/place' })).status, 200)
  for (const again of [await uploadReport(report), await uploadBundle(bytes)]) assert.deepEqual([again.status, placed(again)], [200, [2, 'projects/a']])
  report.findings[0].id = 'new-import'
  assert.equal((await uploadReport(report)).body.repoDirectory, 'new/place')
  await send(`${path}/${alias.id}`, { method: 'DELETE' })
  assert.equal((await uploadBundle(bytes)).status, 200, 'removed aliases do not affect existing bundles')
  assert.equal((await uploadReport(report)).status, 200, 'removed aliases do not affect existing reports')
})

test('directory aliases keep suffixes and explicit or missing locations bypass auto-detection', async t => {
  const { alias, uploadBundle, uploadReport, change } = await fixture(t)
  await change({ ...alias, oldPath: 'a' })
  for (const directory of ['a', 'a/src']) {
    const doc = { repo: { github: 'org/old', directory } }
    for (const stored of [await uploadReport({ ...doc, findings: [] }), await uploadBundle(brotli(doc))]) {
      assert.deepEqual([stored.status, stored.body.repoDirectory], [201, directory.replace(/^a/u, 'projects/a')])
    }
  }
  assert.equal((await uploadReport({ repo: { github: 'org/old', directory: 'another' }, findings: [] })).status, 400)
  assert.deepEqual(placed(await uploadBundle(brotli({ repo: { github: 'org/old', directory: 'a/explicit' } }), { 'x-repo-id': '1', 'x-repo-directory': 'chosen' })), [1, 'chosen'])
  assert.deepEqual(placed(await uploadReport({ findings: [] }, { headers: { 'x-repo-id': '1', 'x-repo-directory': 'selected' } })), [1, 'selected'])
})

test('bundle paths infer a whole-bundle directory for new imports and live suggestions only', async t => {
  const { db, send, bundles, uploadBundle, change, suggested } = await fixture(t)
  await db.selectRepo({ ...repo, repoId: 3, fullName: 'org/mono' }, Date.now())
  const bundle = text => brotli({ version: 0, config: { scope: 'full' }, repo: { github: 'org/c' }, formats: {}, imports: {}, sources: { 'a/src/x.js': text, 'a/icon.png': 'icon' } })
  const newer = bundle('new x'), older = bundle('x')
  const stored = (await uploadBundle(older)).body
  assert.equal(stored.repoId, null)
  const { status, body: alias } = await send(path, { body: { oldRepo: 'org/c', oldPath: 'a', repoId: 3, newPath: 'projects/a' } })
  assert.equal(status, 201)
  const under = filePrefix => ({ repo: 'org/c', directory: '', filePrefix })
  assert.deepEqual(await suggested(under('a')), { repoId: 3, github: 'org/mono', directory: 'projects', mapped: true })
  assert.equal(await suggested(under('ab')), null)
  assert.equal((await send(`/api/admin/repositories/resolve?${new URLSearchParams(under('../a'))}`, { method: 'GET' })).status, 400)
  assert.equal((await db.getBundle(stored.id)).repoId, null, 'new aliases only affect the suggestion for old bundles')
  assert.equal((await uploadBundle(older)).body.repoId, null, 'identical reuploads retain their assignment')
  const mapped = await uploadBundle(newer)
  assert.deepEqual([mapped.status, placed(mapped)], [201, [3, 'projects']])
  assert.equal(mapped.body.integrity, bundleIntegrity(newer))
  assert.deepEqual(await bundles.get(mapped.body.id), newer)
  await change({ ...alias, newPath: 'moved/b' })
  assert.equal(await suggested(under('a')), null, 'incompatible suffixes do not suggest path rewrites')
  assert.equal((await db.getBundle(mapped.body.id)).repoDirectory, 'projects')
})

test('invalid embedded bundle directories remain optional until a repository can be assigned', async t => {
  const { db, bundles, alias, uploadBundle, change } = await fixture(t)
  const upload = (github, directory, headers) => uploadBundle(brotli({ repo: { github, directory } }), headers)
  for (const github of [undefined, 'not-a-repo', 'org/missing']) {
    const stored = await upload(github, '../src')
    assert.deepEqual([stored.status, placed(stored)], [201, [null, '']])
    assert.deepEqual(await bundles.get(stored.body.id), brotli({ repo: { github, directory: '../src' } }))
    assert.equal((await upload(github, '../src')).status, 200)
  }
  for (const [github, repoId] of [['org/repo1', 1], [alias.oldRepo, 2]]) {
    assert.equal((await upload(github, '../src')).status, 400, 'connected or repository-wide alias destinations still validate inferred directories')
    const stored = await upload(github, '../src', { 'x-repo-directory': 'chosen' })
    assert.deepEqual([stored.status, placed(stored)], [201, [repoId, 'chosen']], 'explicit directories replace invalid embedded defaults')
  }
  await db.deactivateRepo(1)
  assert.equal((await upload('org/repo1', 'bad\\path')).body.repoId, null)
  assert.equal((await upload('org/another', '../src', { 'x-repo-directory': '../chosen' })).status, 400, 'explicit directory headers are validated even when no repository resolves')
  await change({ ...alias, oldPath: 'a' })
  const unmatched = await upload(alias.oldRepo, '../other')
  assert.equal(unmatched.status, 201)
  assert.equal(unmatched.body.repoId, null, 'invalid paths cannot match directory aliases')
})

test('alias endpoints require admin and CSRF; imports enforce mapped destination permissions', async t => {
  const { db, session, send, alias, uploadReport, suggested } = await fixture(t)
  assert.equal((await send(path, { method: 'GET' })).status, 200)
  assert.equal((await send(path, { body: alias, headers: { 'x-csrf-token': 'wrong' } })).status, 403)
  assert.equal((await send(`${path}/${alias.id}`, { method: 'PATCH', body: alias, beforeBody: () => db.setUserRole(session.userId, 'manage') })).status, 403)
  assert.equal((await send(path, { method: 'GET' })).status, 403)
  const manager = await signIn(db, 'manager', { githubUserId: 3, role: 'manage' })
  await db.createTeam('team', 'Team', Date.now())
  await db.setTeamMember('team', manager.userId, { dependencies: true, security: true })
  await db.setTeamRepo('team', 2, 'projects/other')
  const report = { repo: { github: 'org/old' }, findings: [{ id: 'restricted' }] }
  assert.equal(await suggested({ repo: 'org/old' }, { session: manager }), null, 'suggestions do not disclose inaccessible alias destinations')
  assert.equal((await uploadReport(report, { session: manager })).status, 403)
  await db.setTeamRepo('team', 2, 'projects/a')
  assert.equal((await suggested({ repo: 'org/old' }, { session: manager })).repoId, 2)
  assert.equal((await uploadReport(report, { session: manager })).status, 201)
})

for (const [action, act, location] of [
  ['connect', ({ db }) => db.selectRepo({ ...repo, repoId: 3, fullName: 'org/missing' }, Date.now()), { repoId: 3, github: 'org/missing', directory: 'a', mapped: false }],
  ['alias', async ({ send }) => assert.equal((await send(path, { body: { oldRepo: 'org/missing', oldPath: 'a', repoId: 2, newPath: 'projects/a' } })).status, 201),
    { repoId: 2, github: 'org/repo2', directory: 'projects/a', mapped: true }],
]) {
  test(`an unmatched bundle stays unattached after ${action} and an identical reupload`, async t => {
    const admin = await fixture(t)
    const upload = () => admin.uploadBundle(brotli({ repo: { github: 'org/missing', directory: 'a' } }))
    const suggested = () => admin.suggested({ repo: 'org/missing', directory: 'a' })
    const saved = await upload()
    assert.deepEqual([saved.status, placed(saved)], [201, [null, '']])
    assert.equal(await suggested(), null)
    await act(admin)
    const repoId = async () => (await admin.db.getBundle(saved.body.id)).repoId
    assert.equal(await repoId(), null)
    assert.deepEqual(await suggested(), location)
    const repeated = await upload()
    assert.deepEqual([repeated.status, repeated.body.id, placed(repeated)], [200, saved.body.id, [null, '']])
    assert.equal((await admin.send('/api/admin/bundles/set-repo', { body: { bundleId: saved.body.id, repoId: location.repoId, directory: location.directory } })).status, 200)
    assert.equal(await repoId(), location.repoId)
  })
}
