import './_polyfills.js'
import './_password-crypto-mock.js'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { MAX_FINDING_ID, MAX_TRIAGE_BODY_BYTES } from '../common/managed/triage.ts'

// Load the client graph after the PBKDF2 mock has been registered.
const { decodeWorkspaceFile, prepareWorkspaceImport, runWorkspaceImport, workspaceImportApi } = await import('../client/managed/workspace-import.js')
const { localWorkspaceReader } = await import('../client/managed/workspace-import-local.js')
const { encryptBundle } = await import('../client/workspace-bundle-crypto.js')

const repos = [{ repoId: 7, fullName: 'org/repo' }]
const session = { id: 'admin', role: 'admin', csrfToken: 'csrf' }
const report = { name: 'report.json', content: JSON.stringify({ repo: { github: 'org/repo', directory: 'src' }, findings: [{ id: 'f', file: 'a.js' }] }) }
const exported = () => ({ version: 1, workspace: { id: 'local', name: 'Workspace', privateKey: 'NEVER UPLOAD' }, reports: [report], bundles: [], triage: { f: { color: 'red', comment: 'Imported', flagged: false, ignoredReports: ['report.json'] }, other: { color: 'blue' } } })
const snapshot = (entry = null, comments = [], version = '1') => ({ entry, comments, version })

// Snapshots of the findings asked for, each with `entry`; what is written is taken.
const triaged = entry => body => body.findingIds ? { snapshots: Object.fromEntries(body.findingIds.map(id => [id, snapshot(entry)])) } : { ok: true }

// A server recording every call: `run` imports a plan into it, `sent` is what each
// path ending so was sent, and `answers` holds answers (or functions of the body) by
// path, in place of the usual ones (an undefined one leaves the usual).
function serverMock(answers = {}) {
  const calls = []
  const usual = (path, body, headers) => {
    if (path === '/api/admin/repositories/browsable') return { repos: [...repos, { repoId: 9, fullName: 'org/other' }] }
    if (path.endsWith('/import-triage')) return mock.onTriage(body)
    if (path === '/api/admin/teams') return { id: 'team', name: body.name }
    if (path === '/api/admin/reports') return { id: `report-${calls.length}`, repoId: Number(headers['x-repo-id']), repoDirectory: decodeURIComponent(headers['x-repo-directory']) }
    if (path === '/api/admin/bundles') return body ? { id: 'bundle' } : { bundles: [{ id: 'bundle', repoId: 7 }] }
    return { ok: true }
  }
  const api = { send(path, body, headers) {
    calls.push({ path, body, headers })
    const answer = answers[path]
    return (typeof answer === 'function' ? answer(body) : answer) ?? usual(path, body, headers)
  } }
  const mock = { calls, answers, onTriage: triaged(null), sent: path => calls.filter(call => call.path.endsWith(path)).map(call => call.body),
    run: (plan, options) => runWorkspaceImport(plan, { api, session, ...options }) }
  return mock
}

test('workspace file decoding accepts JSON, gzip and encrypted exports with password retry/cancellation', async () => {
  const data = exported()
  const json = JSON.stringify(data)
  const gzip = gzipSync(json)
  for (const bytes of [json, gzip]) assert.deepEqual(await decodeWorkspaceFile(new File([bytes], 'workspace'), () => assert.fail('no password')), data)
  const encrypted = await encryptBundle(gzip, 'password')
  assert.deepEqual(await decodeWorkspaceFile(new File([encrypted], 'workspace.enc'), async ({ tryPassword }) => {
    await assert.rejects(tryPassword('wrong'), /password/u)
    return tryPassword('password')
  }), data)
  assert.equal(await decodeWorkspaceFile(new File([encrypted], 'workspace.enc'), () => null), null)
  await assert.rejects(decodeWorkspaceFile(new File(['{}'], 'bad.json')), /workspace export/u)
})

test('preparation keeps report paths and link reports, limits triage to findings, and validates bundle hashes', async () => {
  const data = exported()
  data.reports.push({ name: 'links.json', content: JSON.stringify([[{ id: 'f' }, { id: 'g' }]]) })
  const bytes = new TextEncoder().encode('source bundle')
  const integrity = `sha512-${new Uint8Array(await crypto.subtle.digest('SHA-512', bytes)).toBase64()}`
  data.bundles = [integrity]
  data.bundleBlobs = [{ name: 'source.map', integrity, data: bytes.toBase64() }]
  const plan = await prepareWorkspaceImport(data, repos)
  assert.equal(plan.name, 'Workspace')
  assert.equal(plan.reports[0].directory, 'src')
  assert.equal(plan.reports[0].repoId, 7)
  assert.deepEqual(plan.reports[1].ids, [])
  assert.deepEqual({ ...plan.triage }, { f: { color: 'red', triage: 'ignored', comment: 'Imported', flagged: false } })
  assert.deepEqual(plan.bundles[0].bytes, bytes)
  data.bundleBlobs[0].data = new Uint8Array([0]).toBase64()
  await assert.rejects(prepareWorkspaceImport(data, repos), /integrity mismatch/u)
})

test('imports reports and bundles into a named team; skip triage never reads or writes annotations', async () => {
  const plan = await prepareWorkspaceImport(exported(), repos)
  plan.bundles = [{ name: 'bundle.map', bytes: new Uint8Array([1]) }]
  const mock = serverMock()
  assert.equal((await mock.run(plan, { defaultRepo: 7, includeTriage: false })).id, 'team')
  assert.deepEqual(mock.sent('/api/admin/teams'), [{ name: 'Workspace' }])
  assert.deepEqual(mock.sent('/set-member'), [{ teamId: 'team', userId: 'admin', security: true, dependencies: true }])
  assert.deepEqual(mock.sent('/import-triage'), [])
  const upload = mock.calls.find(call => call.path === '/api/admin/reports')
  assert.equal(await upload.body.text(), report.content)
  assert.equal(upload.headers['x-repo-directory'], 'src')
  assert.equal(JSON.stringify(mock.calls).includes('NEVER UPLOAD'), false)
})

test('conflicts preserve omitted fields, reprompt after a concurrent edit, and import shared IDs only once', async () => {
  const data = exported()
  data.reports.push({ ...report, name: 'rescan.json' })
  const plan = await prepareWorkspaceImport(data, repos)
  const mock = serverMock()
  let prompts = 0, reads = 0, writes = 0
  mock.onTriage = body => {
    if (body.findingIds) return { snapshots: { f: snapshot({ color: ++reads === 1 ? 'blue' : 'green', fix: 'keep', flagged: true }, [{ body: 'Stored comment' }], String(reads)) } }
    writes++
    assert.deepEqual(body.entries.f, { color: 'red', triage: 'ignored', fix: 'keep', flagged: false })
    assert.equal(body.expected.f, String(reads))
    return { conflict: writes === 1 }
  }
  const resolveConflicts = conflicts => {
    prompts++
    assert.equal(conflicts.find(c => c.property === 'color').local, prompts === 1 ? 'blue' : 'green')
    assert.equal(conflicts.find(c => c.property === 'flagged').local, 'flagged')
    return Object.fromEntries(conflicts.map(c => [`${c.id}:${c.property}`, c.property === 'comment' ? 'local' : 'imported']))
  }
  await mock.run(plan, { includeTriage: true, resolveConflicts })
  assert.equal(prompts, 2)
  assert.equal(reads, 2)
  assert.equal(mock.sent('/set-visible').length, 2)
})

test('retry resumes a partially completed import without duplicating its team, uploads, or triage', async () => {
  const plan = await prepareWorkspaceImport(exported(), repos)
  const publish = '/api/admin/reports/set-visible'
  const mock = serverMock({ [publish]: () => { throw new Error('temporarily unavailable') } })
  await assert.rejects(mock.run(plan, { includeTriage: true }), /temporarily/u)
  delete mock.answers[publish]
  await mock.run(plan, { includeTriage: true })
  assert.equal(mock.sent('/api/admin/teams').length, 1)
  assert.equal(mock.sent('/api/admin/reports').length, 1)
  assert.equal(mock.sent('/import-triage').length, 2)
})

test('reused reports grant their stored repository path and import triage using the existing ID', async () => {
  const plan = await prepareWorkspaceImport(exported(), repos)
  const mock = serverMock({ '/api/admin/reports': { id: 'existing', deduped: true, repoId: 9, repoDirectory: 'stored/path' } })
  await mock.run(plan, { includeTriage: true })
  assert.deepEqual(mock.sent('/teams/set-repo'), [{ teamId: 'team', repoId: 9, path: 'stored/path' }])
  assert.ok(mock.calls.some(c => c.path === '/api/admin/reports/existing/import-triage'))
  assert.deepEqual(mock.sent('/reports/set-repo'), [], 'attached reports are never moved')
  assert.deepEqual(mock.sent('/set-visible'), [{ reportId: 'existing', visible: true }])
})

test('reused unattached reports are assigned before granting the imported team access', async () => {
  const plan = await prepareWorkspaceImport(exported(), repos)
  const mock = serverMock({ '/api/admin/reports': { id: 'unattached', deduped: true, repoId: null, repoDirectory: '' } })
  await mock.run(plan, { includeTriage: false })
  assert.deepEqual(mock.sent('/set-repo'), [
    { reportId: 'unattached', repoId: 7, directory: 'src' },
    { teamId: 'team', repoId: 7, path: 'src' },
  ])
})

test('reused reports in inactive repositories move to the selected active location', async () => {
  const plan = await prepareWorkspaceImport({ ...exported(), reports: [{ name: 'report.json', content: '{"repo":{"directory":"new/path"},"findings":[{"id":"f"}]}' }] }, repos)
  const mock = serverMock({ '/api/admin/reports': { id: 'existing', deduped: true, repoId: 10, repoDirectory: 'old/path' } })
  await mock.run(plan, { defaultRepo: 7, includeTriage: false })
  assert.deepEqual(mock.sent('/set-repo'), [
    { reportId: 'existing', repoId: 7, directory: 'new/path' },
    { teamId: 'team', repoId: 7, path: 'new/path' },
  ])
  assert.deepEqual(mock.sent('/set-visible'), [{ reportId: 'existing', visible: true }])
})

test('repositories deactivated after preview are revalidated before creating the team', async () => {
  const plan = await prepareWorkspaceImport(exported(), repos)
  const mock = serverMock({ '/api/admin/repositories/browsable': { repos: [{ repoId: 9, fullName: 'org/other' }] } })
  await assert.rejects(mock.run(plan, { defaultRepo: 9, includeTriage: false }), /Connect org\/repo/u)
  assert.equal(plan.team, null)
  assert.deepEqual(mock.calls.map(call => call.path), ['/api/admin/repositories/browsable', '/api/admin/repositories/aliases'], 'no writes occur before validating destinations')

  const external = await prepareWorkspaceImport({ ...exported(), reports: [{ name: 'external.json', repo: { github: 'org/repo' }, content: '{"findings":[]}' }] }, repos)
  await mock.run(external, { defaultRepo: 9, includeTriage: false })
  assert.equal(mock.calls.find(c => c.path === '/api/admin/reports').headers['x-repo-id'], '9')
})

test('a conflicting report upload remains retryable and does not grant access or publish', async () => {
  const plan = await prepareWorkspaceImport(exported(), repos)
  const mock = serverMock({ '/api/admin/reports': { conflict: true } })
  await assert.rejects(mock.run(plan, { includeTriage: false }), /Could not reuse/u)
  assert.equal(plan.reports[0].uploaded, null)
  assert.deepEqual([...mock.sent('/set-repo'), ...mock.sent('/set-visible')], [])
  delete mock.answers['/api/admin/reports']
  await mock.run(plan, { includeTriage: false })
  assert.ok(plan.reports[0].uploaded.id)
})

test('workspace import previews aliases and refreshes them before assigning the imported team', async () => {
  const content = JSON.stringify({ repo: { github: 'org/old', directory: 'a/src' }, findings: [{ id: 'f', file: 'a.js' }] })
  const data = { ...exported(), reports: [{ name: 'old.json', content }] }
  const aliases = [{ oldRepo: 'org/old', oldPath: 'a', repoId: 7, newPath: 'projects/a' }]
  const plan = await prepareWorkspaceImport(data, repos, aliases)
  assert.equal(plan.reports[0].repoId, 7)
  assert.equal(plan.reports[0].directory, 'projects/a/src')
  assert.equal(plan.reports[0].github, 'org/repo')
  assert.equal(plan.reports[0].content, content)
  const mock = serverMock({ '/api/admin/repositories/aliases': { aliases } })
  aliases[0].newPath = 'moved/a'
  await mock.run(plan, { includeTriage: false })
  assert.deepEqual(mock.sent('/teams/set-repo'), [{ teamId: 'team', repoId: 7, path: 'moved/a/src' }])
  assert.equal(await mock.sent('/api/admin/reports')[0].text(), content)
})

test('typed and finding repositories follow aliases, refreshed before upload', async () => {
  const markdown = ['# Finding', '', '## Details', 'Body.', '', '## Location', '[a/src/x.js](https://example.test/a/src/x.js#L1)',
    '', '---', '**Severity:** high', '**Repository:** org/old'].join('\n')
  const data = { ...exported(), repoUrls: { 'typed.json': 'https://github.com/org/old' }, reports: [
    { name: 'claude.md', content: markdown },
    { name: 'typed.json', content: JSON.stringify({ findings: [{ id: 't', file: 'b.js' }] }) },
    { name: 'missing.json', content: JSON.stringify({ findings: [{ id: 'm', file: 'c.js', repo: { github: 'org/missing' } }] }) },
    { name: 'dependency.json', content: JSON.stringify({ findings: [{ id: 'own', file: 'a/src/y.js', repo: { github: 'org/old' } },
      { id: 'dep', file: 'node_modules/lodash/x.js', repo: { github: 'lodash/lodash' } }] }) },
    { name: 'grouped.json', content: JSON.stringify({ groups: [[{ id: 'g', file: 'a/src/z.js', repo: { github: 'org/old' } }]] }) },
  ] }
  const aliases = [{ oldRepo: 'org/old', oldPath: '', repoId: 7, newPath: 'projects/old' }, { oldRepo: 'org/old', oldPath: 'a', repoId: 7, newPath: 'projects/a' }]
  const plan = await prepareWorkspaceImport(data, repos, aliases)
  assert.deepEqual(plan.reports.map(item => [item.repoId, item.directory, item.github]), [
    [7, 'projects', 'org/repo'], [7, 'projects/old', 'org/repo'], [null, '', 'org/missing'], [7, 'projects', 'org/repo'], [7, 'projects', 'org/repo'],
  ], 'shared own finding paths select the directory alias, in either entry shape; typed repositories use the repository alias')
  const mock = serverMock({ '/api/admin/repositories/aliases': { aliases } })
  aliases[0].newPath = 'moved/old'
  await mock.run(plan, { defaultRepo: 9, includeTriage: false })
  assert.deepEqual(mock.calls.filter(call => call.path === '/api/admin/reports')
    .map(call => [call.headers['x-repo-id'], decodeURIComponent(call.headers['x-repo-directory'])]), [['7', 'projects'], ['7', 'moved/old'], ['9', ''], ['7', 'projects'], ['7', 'projects']])
})

test('a failed report does not stop the workspace import, and a retry resumes only the failed reports', async () => {
  const reports = ['a', 'b', 'c'].map(name => ({ name: `${name}.json`, content: JSON.stringify({ repo: { github: 'org/repo', directory: 'src' }, findings: [{ id: name, file: 'a.js' }] }) }))
  const plan = await prepareWorkspaceImport({ ...exported(), reports }, repos)
  const detail = 'Import request failed (HTTP 403: csrf-mismatch).'
  const mock = serverMock({ '/api/admin/reports': body => {
    if (body.name === 'b.json') throw Object.assign(new Error(`${detail} You can retry the remaining steps.`), { detail })
  } })
  await assert.rejects(mock.run(plan, { includeTriage: false }), { message: `Could not import 1 of 3 files: b.json: ${detail} You can retry the remaining steps.` })
  const uploads = () => mock.sent('/api/admin/reports').map(body => body.name)
  const published = () => mock.sent('/set-visible').map(body => body.reportId)
  assert.deepEqual(uploads(), ['a.json', 'b.json', 'c.json'], 'reports after the failure are still imported')
  assert.deepEqual(published(), [plan.reports[0].uploaded.id, plan.reports[2].uploaded.id])
  assert.equal(plan.reports[1].uploaded, null)
  delete mock.answers['/api/admin/reports']
  assert.equal(await mock.run(plan, { includeTriage: false }), plan.team)
  assert.deepEqual(uploads(), ['a.json', 'b.json', 'c.json', 'b.json'], 'a retry uploads only the failed report')
  assert.deepEqual(published(), [plan.reports[0].uploaded.id, plan.reports[2].uploaded.id, plan.reports[1].uploaded.id])
  assert.equal(mock.sent('/api/admin/teams').length, 1, 'the retry reuses the created team')
})

test('cancelling triage conflict resolution ends the workspace import', async () => {
  const data = exported()
  data.reports.push({ name: 'second.json', content: JSON.stringify({ repo: { github: 'org/repo', directory: 'src' }, findings: [{ id: 'g', file: 'b.js' }] }) })
  const plan = await prepareWorkspaceImport(data, repos)
  const mock = serverMock()
  mock.onTriage = triaged({ color: 'blue' })
  await assert.rejects(mock.run(plan, { includeTriage: true, resolveConflicts: () => null }), /cancelled/u)
  assert.deepEqual(mock.sent('/api/admin/reports').map(body => body.name), ['report.json'])
  assert.deepEqual(mock.sent('/set-visible'), [])
})

for (const [sent, response, detail] of [
  ['one', Response.json({ error: 'csrf-mismatch' }, { status: 403 }), 'Import request failed (HTTP 403: csrf-mismatch).'],
  ['none', new Response('<html>Forbidden</html>', { status: 403 }), 'Import request failed (HTTP 403).'],
]) {
  test(`request failures name the server error code when the server sends one (${sent} sent)`, async () => {
    const api = workspaceImportApi(() => Promise.resolve(response), session, new AbortController().signal)
    await assert.rejects(api.send('/api/admin/reports', new File(['{}'], 'r.json')), { message: `${detail} You can retry the remaining steps.`, detail })
  })
}

test('session cancellation while resolving prevents triage writes and publication', async () => {
  const plan = await prepareWorkspaceImport(exported(), repos)
  const mock = serverMock()
  mock.onTriage = body => { assert.ok(body.findingIds); return { snapshots: { f: snapshot({ color: 'blue' }) } } }
  const controller = new AbortController()
  await assert.rejects(mock.run(plan, { includeTriage: true, signal: controller.signal,
    resolveConflicts() { controller.abort(); return { 'f:color': 'imported' } },
  }), { name: 'AbortError' })
  assert.deepEqual(mock.sent('/set-visible'), [])
})

test('large triage imports batch reads and keep UTF-8 write bodies within the server limit', async () => {
  const plan = await prepareWorkspaceImport(exported(), repos)
  plan.reports[0].ids = Array.from({ length: 201 }, (_, i) => `id-${i}`)
  plan.triage = Object.fromEntries(plan.reports[0].ids.map(id => [id, { comment: '\u0001'.repeat(10000), fix: 'é'.repeat(10000) }]))
  const mock = serverMock()
  await mock.run(plan, { includeTriage: true })
  const bodies = mock.sent('/import-triage')
  assert.deepEqual(bodies.filter(body => body.findingIds).map(body => body.findingIds.length), [200, 1])
  for (const body of bodies) assert.ok(new TextEncoder().encode(JSON.stringify(body)).length <= MAX_TRIAGE_BODY_BYTES)
  assert.equal(plan.importedIds.size, 201)
})

test('authenticated transport handles JSON/File bodies, CSRF, cancellation and conflict status', async () => {
  const calls = []
  const controller = new AbortController()
  const api = workspaceImportApi((path, options) => { calls.push({ path, options }); return Response.json({}, { status: 409 }) }, session, controller.signal)
  assert.deepEqual(await api.send('/write', { test: 1 }), { conflict: true })
  assert.equal(calls[0].options.headers['x-csrf-token'], 'csrf')
  assert.equal(calls[0].options.body, '{"test":1}')
  const file = new File(['test'], 'report.json')
  await api.send('/upload', file)
  assert.equal(calls[1].options.body, file)
  controller.abort()
  await assert.rejects(api.send('/write', {}), { name: 'AbortError' })
  assert.equal(calls.length, 2)
})

function localFixture() {
  let unlocked = false
  const listeners = new Set()
  const listen = cb => { listeners.add(cb); return () => listeners.delete(cb) }
  const workspaces = { version: 1, workspaces: [{ id: 'local', name: 'Local workspace', reports: ['report.json'], bundles: ['missing'], privateKey: 'secret' }] }
  const deps = {
    isEncryptionEnabled: () => true, isUnlocked: () => unlocked,
    unlockEncryption: () => { unlocked = true; for (const listener of listeners) listener(); return true },
    onVaultStateChange: listen, onFileMutated: listen, onBundleMutated: listen,
    hydrateKey: key => JSON.stringify(key === 'deepview.workspaces' ? workspaces : { 'report.json': 'org/repo' }),
    withStoredItem: (_kind, _key, fn) => fn(), readFile: () => report.content, listBundles: () => [],
    readTriageBlob: () => ({ f: { color: 'red' } }),
  }
  return { deps, reader: localWorkspaceReader(deps), listeners, workspaces }
}

test('local reader requires unlock, reads stored files/triage, and never transfers workspace keys', async () => {
  const { reader } = localFixture()
  await assert.rejects(reader.list(), /locked/u)
  await reader.unlock()
  assert.deepEqual(await reader.list(), [{ id: 'local', name: 'Local workspace' }])
  const data = await reader.read('local')
  assert.equal(data.workspace.privateKey, '')
  assert.equal(data.reports[0].content, report.content)
  assert.deepEqual(data.triage, { f: { color: 'red' } })
  assert.deepEqual(data.bundles, ['missing'])
})

for (const [changed, change] of Object.entries({
  files: f => { for (const listener of f.listeners) listener() },
  membership: f => { f.workspaces.workspaces[0].name = 'Changed' },
})) {
  test(`local reader rejects ${changed} changed during snapshot capture and releases listeners`, async () => {
    const f = localFixture()
    await f.reader.unlock()
    f.deps.readFile = () => { change(f); return report.content }
    await assert.rejects(f.reader.read('local'), /changed/u)
    assert.equal(f.listeners.size, 0)
  })
}

test('oversized local triage can be skipped; importing it fails before creating managed records', async () => {
  const data = exported()
  data.triage.f.comment = 'x'.repeat(10001)
  const plan = await prepareWorkspaceImport(data, repos)
  const mock = serverMock()
  await assert.rejects(mock.run(plan, { includeTriage: true }), /Skip triage/u)
  assert.equal(mock.calls.length, 0)
  await mock.run(plan, { includeTriage: false })
  assert.equal(plan.team.id, 'team')
})

// The plan of a report and a triage of the one finding, `id`.
const planFor = id => prepareWorkspaceImport({ ...exported(), triage: { [id]: { color: 'red' } },
  reports: [{ ...report, content: JSON.stringify({ repo: { github: 'org/repo' }, findings: [{ id, file: 'a.js' }] }) }] }, repos)

test('oversized triage finding IDs fail before mutations and can be skipped on retry', async () => {
  const id = 'f'.repeat(MAX_FINDING_ID + 1)
  const plan = await planFor(id)
  assert.deepEqual(plan.triage[id], { color: 'red' })
  const mock = serverMock()
  await assert.rejects(mock.run(plan, { includeTriage: true }), /finding IDs.*Skip triage/u)
  assert.equal(mock.calls.length, 0)
  assert.equal(plan.team, null)
  assert.equal(plan.reports[0].uploaded, null)
  await mock.run(plan, { includeTriage: false })
  assert.equal(plan.team.id, 'team')
  assert.deepEqual(mock.sent('/import-triage'), [])
})

test('triage finding IDs at the server character limit import successfully', async () => {
  const id = 'é'.repeat(MAX_FINDING_ID)
  const plan = await planFor(id)
  const mock = serverMock()
  await mock.run(plan, { includeTriage: true })
  const [read, write] = mock.sent('/import-triage')
  assert.deepEqual(read.findingIds, [id])
  assert.deepEqual(write.entries, { [id]: { color: 'red' } })
  assert.equal(plan.importedIds.has(id), true)
})

test('a missing bundle catalog row stops publication and a retry reuses its completed upload', async () => {
  const plan = await prepareWorkspaceImport(exported(), repos)
  plan.bundles = [{ name: 'bundle.map', bytes: new Uint8Array([1]) }]
  let bundles = []
  const mock = serverMock({ '/api/admin/bundles': body => body ? undefined : { bundles } })
  const options = { defaultRepo: 7, includeTriage: false }
  await assert.rejects(mock.run(plan, options), /verify.*source bundles/u)
  assert.deepEqual(mock.sent('/set-visible'), [])
  bundles = [{ id: 'bundle', repoId: 9 }]
  await mock.run(plan, options)
  assert.equal(mock.sent('/api/admin/bundles').filter(Boolean).length, 1)
  assert.deepEqual(mock.sent('/api/admin/teams/set-repo'), [{ teamId: 'team', repoId: 9, path: '' }, { teamId: 'team', repoId: 7, path: 'src' }])
})

for (const assigned of [true, false]) {
  test(`bundle-reference-only workspaces import stored ${assigned ? 'assigned' : 'unassigned'} bundles without uploading bytes`, async () => {
    const plan = await prepareWorkspaceImport({ ...exported(), reports: [], bundles: ['sha512-existing', 'sha512-missing'] }, repos)
    const mock = serverMock({ '/api/admin/bundles': { bundles: [
      { id: 'bundle', integrity: 'sha512-existing', repoId: assigned ? 9 : null, repoDirectory: assigned ? 'foo' : '' },
      { id: 'unrelated', integrity: 'sha512-unrelated', repoId: 10 },
    ] } })
    await mock.run(plan, { defaultRepo: assigned ? null : 7, includeTriage: false })
    assert.equal(plan.team.name, 'Workspace')
    assert.deepEqual(mock.calls[0], { path: '/api/admin/bundles', body: undefined, headers: undefined })
    assert.equal(mock.sent('/api/admin/bundles').length, 1, 'resolve once and never upload')
    assert.equal(mock.calls.some(call => call.path.startsWith('/api/admin/reports')), false)
    assert.deepEqual(mock.sent('/set-repo'), assigned
      ? [{ teamId: 'team', repoId: 9, path: 'foo' }]
      : [{ bundleId: 'bundle', repoId: 7 }, { teamId: 'team', repoId: 7, path: '' }])
  })
}

for (const [kind, bundles, error] of [
  ['empty', [], /no report or bundle/u],
  ['unavailable', ['sha512-unavailable'], /None.*available.*bundle bytes/u],
]) {
  test(`${kind} bundle-reference-only workspaces fail before creating a team`, async () => {
    const plan = await prepareWorkspaceImport({ ...exported(), reports: [], bundles }, repos)
    const mock = serverMock()
    await assert.rejects(mock.run(plan, { defaultRepo: 7, includeTriage: false }), error)
    assert.equal(plan.team, null)
    assert.equal(mock.calls.some(call => call.body !== undefined), false, 'validation performs no mutations')
  })
}

for (const repoId of [null, 10]) {
  test(`a reference with ${repoId == null ? 'no' : 'an inactive'} repository requires an active fallback before creating a team`, async () => {
    const plan = await prepareWorkspaceImport({ ...exported(), reports: [], bundles: ['sha512-existing'] }, repos)
    const mock = serverMock({ '/api/admin/repositories/browsable': { repos }, '/api/admin/bundles': { bundles: [{ id: 'bundle', integrity: 'sha512-existing', repoId }] } })
    await assert.rejects(mock.run(plan, { includeTriage: false }), /Choose an active repository/u)
    assert.equal(plan.team, null)
    assert.ok(mock.calls.every(call => call.body === undefined))
  })
}
