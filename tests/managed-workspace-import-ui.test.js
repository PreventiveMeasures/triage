import './_polyfills.js'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import '../ui/client-managed.js'
import { ManagedAppState } from '../ui/managed/state.js'
import { adminNavigation } from '../ui/managed/navigation.js'
import { managedRoutePath, parseManagedRoute } from '../common/managed/routes.js'

assert.equal(customElements.get('managed-admin-import'), undefined, 'loading normal managed pages does not register the import page')
await import('../ui/client-managed-import.js')
const Import = customElements.get('managed-admin-import')
function page() {
  const p = new Import()
  p.appState = new ManagedAppState()
  p.session = { id: 'admin', role: 'admin', csrfToken: 'csrf' }
  p.appState.setSession(p.session)
  p._catalog = { repos: [{ repoId: 1, fullName: 'org/repo' }], teams: [{ name: 'Local workspace' }] }
  p.confirmTriageImport = () => ({ confirmed: true })
  return p
}
const exported = triage => ({ version: 1, workspace: { id: 'local', name: 'Local workspace', privateKey: '' }, reports: [{ name: 'report.json', content: '{"findings":[{"id":"f","file":"a.js"}]}' }], triage })
const controller = () => new AbortController()
const switchAccount = p => p.appState.setSession({ id: 'other-admin', role: 'admin' })

// Holds the dialog `p` opens as `name`: `shown` is what it was opened with, and `close`
// closes it with an answer.
function dialog(p, name) {
  const closed = Promise.withResolvers(), shown = Promise.withResolvers()
  p[name] = asked => { shown.resolve(asked); return closed.promise }
  return { shown: shown.promise, close: closed.resolve }
}

// A server with a report of `findingIds`; `imports` answers what is asked of their triage.
function serveFindings(t, findingIds, imports = () => assert.fail('no annotations may be sent')) {
  return t.mock.method(globalThis, 'fetch', (path, options) => {
    if (path !== '/api/admin/reports/finding-ids') return imports(path, options)
    assert.equal(options.body, undefined)
    return Response.json({ reports: [{ id: 'report', findingIds }] })
  })
}
// What the server holds of each finding: `entry`, without comments.
const snapshots = (ids, entry = null) => Response.json({ snapshots: Object.fromEntries(ids.map(id => [id, { entry, comments: [], version: '0'.repeat(64) }])) })

test('admin-only Import navigation sits immediately before Links and has a restorable route', () => {
  const admin = adminNavigation('manage-import', 'admin', true).values[0].map(template => template.values.at(-1))
  const manager = adminNavigation('manage', 'manage', true).values[0].map(template => template.values.at(-1))
  assert.equal(admin[admin.indexOf('Import') + 1], 'Links')
  assert.equal(manager.includes('Import'), false)
  assert.equal(managedRoutePath({ view: 'manage-import' }), '/manage/import')
  assert.deepEqual(parseManagedRoute(new URL('https://example.test/manage/import')), { view: 'manage-import' })
})

test('preview proposes a unique workspace name and requires an explicit triage choice', async () => {
  const p = page()
  await p._prepare(exported({ f: { color: 'red' } }), controller().signal)
  assert.equal(p._plan.name, 'Local workspace (2)')
  assert.equal(p._triage, '')
  await p._import()
  assert.equal(p._plan.team, null)
  await p._prepare(exported({}), controller().signal)
  assert.equal(p._triage, 'skip')
})

test('local passkey unlock survives vault notifications and blur before the guarded read', async () => {
  const p = page()
  let unlocked = false
  p._local = true
  p.localDeps = {
    isEncryptionEnabled: () => true, isUnlocked: () => unlocked,
    unlockEncryption: ({ signal }) => {
      p._localChanged(); p._blur(); unlocked = true
      assert.equal(signal.aborted, false)
      return true
    },
    hydrateKey: () => JSON.stringify({ workspaces: [{ id: 'local', name: 'Local workspace' }] }),
    onVaultStateChange: () => () => {}, onFileMutated: () => () => {}, onBundleMutated: () => () => {},
  }
  await p._chooseLocal()
  assert.equal(p._error, '')
  assert.deepEqual(p._workspaces, [{ id: 'local', name: 'Local workspace' }])
  p._plan = {}
  p._localChanged()
  assert.equal(p._plan, null)
})

test('changing accounts while a conflict dialog is pending discards its import plan', () => {
  const p = page()
  p._plan = {}
  p._operation = controller()
  p.updated(new Map([['session', { id: 'other-admin', role: 'admin' }]]))
  assert.equal(p._operation.signal.aborted, true)
  assert.equal(p._plan, null)
})

test('non-admin callers cannot start import actions even after the page code has loaded', async () => {
  const p = page()
  p.session = { id: 'manager', role: 'manage' }
  await p._action(() => assert.fail('must not execute'))
  assert.equal(p._busy, false)
})

function triageDeps(readTriageBlob) {
  return {
    isEncryptionEnabled: () => false, isUnlocked: () => true,
    onVaultStateChange: () => () => {}, readTriageBlob,
  }
}

test('Import triage previews an empty local store without reading files or contacting the server', async t => {
  const p = page()
  p._catalog = null
  p.localDeps = triageDeps(() => ({ ignored: { ignoredReports: ['report.json'] } }))
  p.confirmTriageImport = ({ matched, available }) => {
    assert.deepEqual({ matched, available }, { matched: 0, available: 0 })
    return { confirmed: false }
  }
  t.mock.method(globalThis, 'fetch', () => assert.fail('empty import must not contact the server'))
  await p._importLocalTriage()
  assert.equal(p._error, '')
  assert.equal(p._message, '')
})

for (const confirmed of [false, true]) {
  test(`triage confirmation counts unique matches across all pages and sends no annotations before approval (${confirmed ? 'approved' : 'refused'})`, async t => {
    const p = page()
    p.localDeps = triageDeps(() => ({ f: { color: 'red' }, shared: { comment: 'Local comment' }, unknown: { comment: 'Keep local' },
      ignored: { ignoredReports: ['report.json'] }, empty: {} }))
    const { shown, close } = dialog(p, 'confirmTriageImport')
    const paths = [], written = []
    let approved = false
    t.mock.method(globalThis, 'fetch', (path, options) => {
      paths.push(path)
      if (path.startsWith('/api/admin/reports/finding-ids')) {
        assert.equal(options.body, undefined)
        return Response.json({ reports: [{ id: paths.length === 1 ? 'first' : 'second', findingIds: ['f', 'shared', 'other'] }],
          nextCursor: paths.length === 1 ? 'next' : null })
      }
      assert.ok(approved, 'even conflict snapshots must wait for approval')
      assert.equal(path, '/api/admin/reports/first/import-triage', 'shared IDs are imported once')
      const body = JSON.parse(options.body)
      assert.doesNotMatch(options.body, /unknown|Keep local|ignored/u)
      if (body.findingIds) {
        assert.deepEqual(body.findingIds, ['f', 'shared'])
        return snapshots(body.findingIds)
      }
      written.push(...Object.keys(body.entries))
      return Response.json({ ok: true })
    })
    const importing = p._importLocalTriage()
    const { matched, available, signal } = await shown
    assert.deepEqual({ matched, available }, { matched: 2, available: 3 })
    assert.equal(signal.aborted, false)
    assert.deepEqual(paths, ['/api/admin/reports/finding-ids', '/api/admin/reports/finding-ids?after=next'])
    assert.equal(p._busy, true)
    approved = confirmed
    close({ confirmed })
    await importing
    assert.equal(p._error, '')
    assert.equal(p._busy, false)
    assert.equal(p._message, confirmed ? 'Imported triage for 2 findings.' : '')
    assert.deepEqual(written, confirmed ? ['f', 'shared'] : [])
  })
}

test('nonmatching local triage shows zero eligible entries without sending local IDs', async t => {
  const p = page()
  p.localDeps = triageDeps(() => ({ unknown: { comment: 'Keep local' } }))
  let previews = 0
  p.confirmTriageImport = ({ matched, available }) => {
    previews++
    assert.deepEqual({ matched, available }, { matched: 0, available: 1 })
    return { confirmed: false }
  }
  serveFindings(t, ['other'])
  await p._importLocalTriage()
  assert.equal(previews, 1)
  assert.equal(p._error, '')
  assert.equal(p._message, '')
})

for (const [changed, change] of [['local', p => p._localChanged()], ['session', switchAccount]]) {
  test(`${changed} changes while confirmation is pending prevent imports even after approval`, async t => {
    const p = page()
    p.localDeps = triageDeps(() => ({ f: { color: 'red' } }))
    const { shown, close } = dialog(p, 'confirmTriageImport')
    const fetch = serveFindings(t, ['f'])
    const importing = p._importLocalTriage()
    const { signal } = await shown
    change(p)
    assert.equal(signal.aborted, true)
    close({ confirmed: true })
    await importing
    assert.equal(p._message, '')
    assert.equal(p._busy, false)
    assert.equal(fetch.mock.callCount(), 1)
  })
}

test('Import triage unlocks local data, imports without reading files, and preserves a pending workspace plan', async t => {
  const p = page()
  const plan = p._plan = { name: 'Prepared workspace' }
  let notifications = 0, unlocked = false, writes = 0
  p.localDeps = { ...triageDeps(() => ({ f: { flagged: false, comment: 'Local comment' } })),
    isEncryptionEnabled: () => true, isUnlocked: () => unlocked,
    unlockEncryption: () => { p._localChanged(); p._blur(); unlocked = true; return true },
  }
  p.dispatchEvent = event => { assert.equal(event.type, 'managed-import-complete'); notifications++ }
  serveFindings(t, ['f'], (path, options) => {
    assert.equal(path, '/api/admin/reports/report/import-triage')
    assert.equal(options.headers['x-csrf-token'], 'csrf')
    const body = JSON.parse(options.body)
    if (body.findingIds) return snapshots(['f'])
    writes++
    assert.deepEqual(body.entries, { f: { flagged: false, comment: 'Local comment' } })
    return Response.json({ ok: true })
  })
  await p._importLocalTriage()
  assert.equal(p._error, '')
  assert.equal(p._message, 'Imported triage for 1 finding.')
  assert.equal(p._plan, plan)
  assert.equal(writes, 1)
  assert.equal(notifications, 1)
})

test('cancelled unlock and invalid matching local triage never send imports', async t => {
  const fetch = serveFindings(t, ['valid', 'invalid'])
  const p = page()
  p.localDeps = { ...triageDeps(() => assert.fail('must not read locked data')),
    isEncryptionEnabled: () => true, isUnlocked: () => false, unlockEncryption: () => false,
  }
  await p._importLocalTriage()
  assert.equal(p._error, '')
  assert.equal(fetch.mock.callCount(), 0)
  p.localDeps = triageDeps(() => ({ valid: { color: 'red' }, invalid: { comment: 'x'.repeat(10001) } }))
  await p._importLocalTriage()
  assert.match(p._error, /exceeds the managed server limits/u)
  assert.equal(fetch.mock.callCount(), 1)
})

for (const [changed, change] of [['vault changes during reads'], ['local changes during conflicts', p => p._localChanged()], ['session changes during conflicts', switchAccount]]) {
  test(`${changed} cancel triage writes`, async t => {
    const p = page()
    let notifyVault
    p.localDeps = triageDeps(() => {
      if (!change) notifyVault()
      return { f: { color: 'red' } }
    })
    p.localDeps.onVaultStateChange = callback => { notifyVault = callback; return () => { notifyVault = null } }
    const fetch = serveFindings(t, ['f'], (path, options) => {
      assert.ok(JSON.parse(options.body).findingIds, 'no write after cancellation')
      return snapshots(['f'], { color: 'blue' })
    })
    p.resolveConflicts = () => { change(p); return { 'f:color': 'imported' } }
    await p._importLocalTriage()
    assert.equal(p._message, '')
    assert.equal(p._busy, false)
    assert.equal(notifyVault, null, 'vault listener is released after the read')
    assert.equal(fetch.mock.callCount(), change ? 2 : 0)
  })
}

function contentSource(p, kind) {
  const content = kind === 'report' ? '{"repo":{"github":"org/repo","directory":"src"},"findings":[]}' : 'bundle bytes'
  const value = kind === 'report' ? 'report.json' : `sha512-${createHash('sha512').update(content).digest('base64')}`
  const file = new File([content], kind === 'report' ? value : 'source.bundle')
  const listeners = new Set()
  p.localImportSource = {
    locked: false, subscribe: callback => { listeners.add(callback); return () => listeners.delete(callback) },
    list: () => [{ value, label: file.name }], importItem: (_kind, _value, use) => use(file),
  }
  p.localDeps = {
    hydrateKey: key => {
      assert.equal(key, 'deepview.workspaces')
      return JSON.stringify([{ id: 'local', name: 'Local workspace', [`${kind}s`]: [value], privateKey: 'never-send' }])
    },
    reportSyncHash: () => 'raw-bytes-hash',
    localContentSyncStatus: () => ({ synced: true, cached: true }),
  }
  return { content, value, listeners }
}

for (const kind of ['bundle', 'report']) {
  test(`bare imports wait for selection, use normal upload defaults, and preserve a workspace import plan (${kind})`, async t => {
    const p = page(), workspacePlan = { name: 'Pending workspace' }
    p._plan = workspacePlan
    const { content, value, listeners } = contentSource(p, kind)
    const { shown, close } = dialog(p, 'confirmContentImport')
    let uploads = 0
    p.dispatchEvent = event => { assert.equal(event.type, 'managed-import-complete') }
    t.mock.method(globalThis, 'fetch', async (path, options) => {
      // A server without upload sealing.
      if (path === '/api/admin/uploads/key') return new Response('', { status: 404 })
      assert.equal(path, `/api/admin/${kind}s`)
      if (!options.body) return Response.json({ [`${kind}s`]: [] })
      uploads++
      assert.ok(options.body instanceof File)
      assert.equal(await options.body.text(), content)
      assert.deepEqual(options.headers, { 'x-csrf-token': 'csrf', [`x-${kind}-filename`]: encodeURIComponent(options.body.name) })
      return Response.json({ id: 'stored', repoId: kind === 'report' ? 1 : null })
    })
    const importing = p._importLocalContent(kind)
    const { plan, signal } = await shown
    assert.equal(uploads, 0)
    assert.equal(signal.aborted, false)
    assert.equal(plan.groups[0].name, 'Local workspace')
    close({ confirmed: true, selected: [value] })
    await importing
    assert.equal(p._error, '')
    assert.equal(p._message, `Imported 1 ${kind}.`)
    assert.equal(uploads, 1)
    assert.equal(p._plan, workspacePlan)
    assert.equal(listeners.size, 0)
  })
}

for (const [what, change] of Object.entries({
  'cancelled content selections': null,
  'local changes': p => p._localChanged(),
  'session changes': switchAccount,
  'content changes': (_p, listeners) => { for (const notify of listeners) notify() },
})) {
  test(`${what} cannot start uploads`, async t => {
    const p = page(), { value, listeners } = contentSource(p, 'bundle')
    const { shown, close } = dialog(p, 'confirmContentImport')
    t.mock.method(globalThis, 'fetch', (path, options) => {
      assert.equal(path, '/api/admin/bundles')
      assert.equal(options.body, undefined, 'no files may be sent')
      return Response.json({ bundles: [] })
    })
    const importing = p._importLocalContent('bundle')
    const { signal } = await shown
    change?.(p, listeners)
    assert.equal(signal.aborted, change !== null)
    close({ confirmed: change !== null, selected: [value] })
    await importing
    assert.equal(p._message, '')
    assert.equal(p._busy, false)
    assert.equal(listeners.size, 0)
  })
}

test('Compare triage reads shared findings without writes or changes to a pending import', async t => {
  const p = page(), pendingPlan = { name: 'Pending' }
  const { listeners } = contentSource(p, 'report')
  const file = new File(['{"findings":[{"id":"shared","title":"Shared finding"}]}'], 'local.json')
  p.localImportSource.importItem = (_kind, _value, read) => read(file)
  p.localDeps = triageDeps(() => ({}))
  p._plan = pendingPlan
  p.appState.invalidate = () => assert.fail('comparison must not invalidate managed data')
  p.dispatchEvent = () => assert.fail('comparison must not report an import')
  let shown = false
  p.showTriageComparison = ({ comparison, signal }) => {
    shown = true
    assert.equal(signal.aborted, false)
    assert.equal(comparison.matched, 1)
    assert.equal(comparison.findings[0].differences[0].kind, 'managed-only')
  }
  serveFindings(t, ['shared', 'other'], (path, options) => {
    assert.equal(path, '/api/admin/reports/report/import-triage')
    assert.deepEqual(JSON.parse(options.body), { findingIds: ['shared'] })
    return Response.json({ snapshots: { shared: { entry: { flagged: true }, comments: [] } } })
  })
  await p._compareLocalTriage()
  assert.equal(shown, true)
  assert.equal(p._error, '')
  assert.equal(p._message, '')
  assert.equal(p._busy, false)
  assert.equal(p._plan, pendingPlan)
  assert.equal(listeners.size, 0)
})

for (const duringDialog of [false, true]) {
  test(`Compare triage ${duringDialog ? 'closes when the managed session changes' : 'aborts on local data changes'}`, async t => {
    const p = page(), { listeners } = contentSource(p, 'report')
    p.localDeps = triageDeps(() => ({}))
    p.localImportSource.list = () => []
    if (!duringDialog) p.localDeps.readTriageBlob = () => { p._localChanged(); return {} }
    p.showTriageComparison = ({ signal }) => {
      assert.equal(duringDialog, true, 'cancelled reads must not open a comparison')
      switchAccount(p)
      assert.equal(signal.aborted, true)
    }
    t.mock.method(globalThis, 'fetch', () => assert.fail('no findings to request'))
    await p._compareLocalTriage()
    assert.equal(p._busy, false)
    assert.equal(p._again, '')
    assert.equal(listeners.size, 0)
  })
}
