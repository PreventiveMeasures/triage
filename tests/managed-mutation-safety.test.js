import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash, randomUUID } from 'node:crypto'
import { endSession } from '../server-managed/session.ts'
import { openDbFile } from './_managed-db-file.js'
import { config, harness, memoryStore, removal, seedBundle, seedReport, setup } from './_managed-mutation-safety.js'
import { cookieOf, openDb } from './_managed-server.js'

async function fixture(t, db = openDb(t)) {
  const session = await setup(db)
  const bundles = memoryStore(), reports = memoryStore(), uploads = memoryStore()
  const reportId = await seedReport(db, reports, session.userId)
  const bundleId = await seedBundle(db, bundles, session.userId)
  return { db, session, reports, bundles, uploads, reportId, bundleId, send: harness(db, reports, bundles, uploads) }
}

for (const revocation of ['none', 'view', 'logout', 'expired']) {
  test(`management writes reject ${revocation} while reading their request body`, async t => {
    for (const route of ['publish', 'hide-bundle', 'move-report', 'move-bundle', 'remove-repository', 'deactivate', 'stage']) {
      await t.test(route, async st => {
        const f = await fixture(st)
        const routes = {
          publish: ['/api/admin/reports/set-visible', { reportId: f.reportId, visible: true }],
          'hide-bundle': ['/api/admin/bundles/set-visible', { bundleId: f.bundleId, visible: false }],
          'move-report': ['/api/admin/reports/set-repo', { reportId: f.reportId, repoId: 2 }],
          'move-bundle': ['/api/admin/bundles/set-repo', { bundleId: f.bundleId, repoId: 2 }],
          'remove-repository': ['/api/admin/repositories/remove', removal],
          deactivate: ['/api/admin/repositories/select', { repoId: 1, selected: false }],
          stage: [`/api/admin/uploads/reports/${randomUUID()}/0`, Buffer.from('part')],
        }
        const [path, body] = routes[route]
        const response = await f.send(path, { session: f.session, body, beforeBody: async () => {
          if (revocation === 'logout') await endSession(config, f.db, cookieOf(f.session))
          else if (revocation === 'expired') { const now = Date.now(); st.mock.method(Date, 'now', () => now + config.sessionTtlMs) }
          else await f.db.setUserRole(f.session.userId, revocation)
        } })
        assert.equal(response.status, revocation === 'logout' || revocation === 'expired' ? 401 : 403, String(response.body))
        assert.equal((await f.db.getReport(f.reportId)).visible, false)
        assert.equal((await f.db.getReport(f.reportId)).repoId, 1)
        assert.equal((await f.db.getBundle(f.bundleId)).repoId, 1)
        assert.equal((await f.db.getBundle(f.bundleId)).visible, true)
        assert.equal((await f.db.listSelectedRepos()).length, 2)
        assert.equal(f.reports.blobs.size, 1)
        assert.equal(f.bundles.blobs.size, 1)
        assert.equal(f.uploads.blobs.size, 0)
      })
    }
  })
}

for (const target of ['report', 'bundle']) {
  test(`${target} upload rechecks session after slow byte storage`, async t => {
    const f = await fixture(t), store = target === 'report' ? f.reports : f.bundles
    const put = store.put
    t.mock.method(store, 'put', async (id, bytes) => { await put(id, bytes); await endSession(config, f.db, cookieOf(f.session)) })
    const result = await f.send(`/api/admin/${target}s`, { session: f.session,
      body: Buffer.from(target === 'report' ? '{"findings":[]}' : 'new bundle'), headers: { 'x-repo-id': '1' } })
    assert.equal(result.status, 401)
    assert.equal(store.blobs.size, 1, 'rolled back uploads clean up their new bytes')
    assert.equal((await f.db.listReports()).length, 1)
    assert.equal((await f.db.listBundles()).length, 1)
  })
  test(`${target} delete checks current grants inside its write transaction`, async t => {
    const f = await fixture(t)
    await f.db.setUserRole(f.session.userId, 'manage')
    await f.db.createTeam('team', 'Team', Date.now())
    await f.db.setTeamRepo('team', 1, null)
    await f.db.setTeamMember('team', f.session.userId, { dependencies: true, security: true })
    const method = target === 'report' ? 'mutateReport' : 'mutateBundle', mutate = f.db[method]
    t.mock.method(f.db, method, async (...args) => { await f.db.removeTeamMember('team', f.session.userId); return mutate(...args) })
    const id = target === 'report' ? f.reportId : f.bundleId
    const result = await f.send(`/api/admin/${target}s/${id}`, { session: f.session, method: 'DELETE' })
    assert.equal(result.status, 403)
    assert.ok(await f.reports.get(f.reportId))
    assert.ok(await f.bundles.get(f.bundleId))
    assert.ok(await f.db.getReport(f.reportId))
    assert.ok(await f.db.getBundle(f.bundleId))
  })
}

for (const change of ['stored', 'stored where its uploader cannot read it', 'deleted']) {
  test(`a source bundle ${change} while a report naming it is being stored is ${change === 'stored' ? 'linked to it' : 'not linked to it'}`, async t => {
    const f = await fixture(t), put = f.reports.put
    const source = Buffer.from('{"version":3,"sources":["a.js"],"sourcesContent":["code"],"mappings":""}')
    const integrity = `sha512-${createHash('sha512').update(source).digest('base64')}`
    const uploadSource = async () => JSON.parse((await f.send('/api/admin/bundles', { session: f.session, body: source, headers: { 'x-repo-id': '1' } })).body).id
    let session = f.session, stored = change === 'deleted' ? await uploadSource() : null
    if (change.includes('cannot')) {
      session = await createSession(config, f.db, { githubUserId: 2, login: 'manager', name: null, avatarUrl: null }, Date.now())
      await f.db.setUserRole(session.userId, 'manage')
    }
    t.mock.method(f.reports, 'put', async (id, bytes) => {
      await put(id, bytes)
      if (change === 'deleted') await f.send(`/api/admin/bundles/${stored}`, { session: f.session, method: 'DELETE' })
      else stored = await uploadSource()
    })
    const result = await f.send('/api/admin/reports', { session, body: Buffer.from(JSON.stringify({ findings: [], bundleHashes: [integrity] })) })
    assert.equal(result.status, 201)
    assert.equal(await f.db.getBundle(stored) === null, change === 'deleted')
    const linked = change === 'stored' ? stored : null, report = JSON.parse(result.body)
    assert.equal(report.bundleId, linked)
    const { bundleId, bundleIntegrity } = (await f.db.listReports()).find(row => row.id === report.id)
    assert.deepEqual([bundleId, bundleIntegrity], [linked, integrity])
  })
}

test('repository removal only cleans blobs belonging to metadata deleted in its transaction', async t => {
  const f = await fixture(t), remove = f.db.removeRepository
  t.mock.method(f.db, 'removeRepository', async (...args) => {
    await f.db.setReportRepo(f.reportId, 2)
    await f.db.setBundleRepo(f.bundleId, 2)
    return remove(...args)
  })
  const response = await f.send('/api/admin/repositories/remove', { session: f.session, body: removal })
  assert.equal(response.status, 200)
  assert.equal(JSON.parse(response.body).deletedReports, 0)
  assert.equal(JSON.parse(response.body).deletedBundles, 0)
  assert.equal((await f.db.getReport(f.reportId)).repoId, 2)
  assert.equal((await f.db.getBundle(f.bundleId)).repoId, 2)
  assert.ok(await f.reports.get(f.reportId))
  assert.ok(await f.bundles.get(f.bundleId))
})

for (const change of ['insert', 'move']) {
  test(`repository annotation deletion rejects a concurrent report ${change} and is safe to retry`, async t => {
    const f = await fixture(t), remove = f.db.removeRepository
    await f.db.setTriage('shared-finding', { fix: 'PR-1' }, f.session.userId, 'admin', Date.now())
    await f.db.createComment({ findingId: 'shared-finding', body: 'Discussion', authorId: null, authorLogin: null }, Date.now())
    let survivingId
    t.mock.method(f.db, 'removeRepository', async (...args) => {
      if (change === 'insert') survivingId = await seedReport(f.db, f.reports, f.session.userId, 2)
      else { survivingId = f.reportId; await f.db.setReportRepo(f.reportId, 2) }
      return remove(...args)
    })
    const request = { session: f.session, body: { ...removal, deleteTriage: true } }
    const response = await f.send('/api/admin/repositories/remove', request)
    assert.equal(response.status, 409)
    assert.equal(JSON.parse(response.body).error, 'repository-changed')
    assert.ok(await f.db.getReport(f.reportId))
    assert.equal((await f.db.listAllRepos()).length, 2)
    t.mock.restoreAll()
    assert.equal((await f.send('/api/admin/repositories/remove', request)).status, 200)
    assert.ok(await f.db.getReport(survivingId))
    assert.ok(await f.reports.get(survivingId))
    assert.equal((await f.db.listTriage(['shared-finding'])).length, 1)
    assert.equal((await f.db.listTriageHistory('shared-finding', 100)).length, 1)
    assert.equal((await f.db.listComments(['shared-finding'])).length, 1)
  })
}

test('repository removal rolls back every metadata deletion on a mid-transaction database error', async t => {
  const file = await openDbFile(t)
  const db = await file.reopen(raw => raw.exec("CREATE TRIGGER fail_bundle_delete BEFORE DELETE ON managed_bundle BEGIN SELECT RAISE(ABORT, 'injected database failure'); END"))
  const { session, reports, bundles, reportId, bundleId, send } = await fixture(t, db)
  await db.setTriage('shared-finding', { fix: 'PR-1' }, session.userId, 'admin', Date.now())
  t.mock.method(console, 'warn', () => {})
  const response = await send('/api/admin/repositories/remove', { session, body: { ...removal, deleteTriage: true } })
  assert.equal(response.status, 500)
  assert.ok(await db.getReport(reportId))
  assert.ok(await db.getBundle(bundleId))
  assert.equal((await db.listAllRepos()).length, 2)
  assert.equal((await db.listTriage(['shared-finding'])).length, 1)
  assert.ok(await reports.get(reportId))
  assert.ok(await bundles.get(bundleId))
  assert.equal((await db.listActivity({ page: 1, limit: 100, kind: 'delete', query: '' })).total, 0)
})
