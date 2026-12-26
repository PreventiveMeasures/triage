import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { constants, createGzip } from 'node:zlib'
import { beforeEach, test } from 'node:test'
import { fetchBundleAdvisories, fetchBundleContents, fetchBundleMetadata, fetchBundleOrigin, fetchManagedBundleCatalog, fetchNpmPackage, fetchNpmRisk,
  fetchRepositoryAgents, fetchRepositoryHistory, fetchRepositoryIssues, fetchRepositoryPulse, fetchRepositoryPulseItems, fetchTeamDependencies, prefetchActivity, prefetchNpmPackage }
  from '../ui/managed/bundle-data.js'
import { managedAppState } from '../ui/managed/state.js'
import { beginViewNavigation, currentViewSignal } from '../ui/view/view-navigation.js'
import { answerFetch } from './_fetch.js'

beforeEach(() => {
  managedAppState.reset()
  managedAppState.setSession({ id: 'alice', role: 'manage' })
  beginViewNavigation()
})

// What the reader is told of what goes wrong.
function noticesOf(t) {
  const notices = []
  t.mock.method(managedAppState, 'notify', message => notices.push(message))
  return notices
}

// A read whose answer's body comes only as `body` settles: what it was
// asked with, once the body is waited on.
function bodyPending(t) {
  const body = Promise.withResolvers(), reading = Promise.withResolvers()
  t.mock.method(globalThis, 'fetch', (url, options) => Promise.resolve({ ok: true, json: () => { reading.resolve({ ...options, url }); return body.promise } }))
  return { body, reading: reading.promise }
}

// Keep a real gzipped response open after headers and some decompressed data
// arrive. Cancellation must stop response.text(), not just discard its result.
async function streamingContents(t) {
  const closed = Promise.withResolvers(), reading = Promise.withResolvers()
  const server = createServer((req, res) => {
    assert.equal(req.url, '/api/bundles/bundle%2Fid/contents')
    res.writeHead(200, { 'Content-Encoding': 'gzip', 'Content-Type': 'application/json' })
    const gzip = createGzip()
    gzip.pipe(res)
    gzip.write('{"sourcesContent":["')
    gzip.flush(constants.Z_SYNC_FLUSH)
    res.on('close', () => { gzip.destroy(); closed.resolve() })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    const stopping = new Promise(resolve => { server.close(resolve) })
    server.closeAllConnections()
    await stopping
  })
  const nativeFetch = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.cache, 'no-store')
    assert.ok(options.signal instanceof AbortSignal)
    const response = await nativeFetch(new URL(url, `http://127.0.0.1:${server.address().port}`), options)
    const text = response.text.bind(response)
    response.text = () => { reading.resolve(options.signal); return text() }
    return response
  })
  return { reading: reading.promise, closed: closed.promise, notices: noticesOf(t) }
}

for (const [name, cancel] of [
  ['leaving the view', () => beginViewNavigation()],
  ['signing out', () => managedAppState.setSession(null)],
  ['changing users', () => managedAppState.setSession({ id: 'bob', role: 'manage' })],
  ['losing the role', () => managedAppState.setSession({ id: 'alice', role: 'none' })],
  ['resetting managed mode', () => managedAppState.reset()],
]) {
  test(`${name} aborts a streaming contents body without an error toast`, { timeout: 5000 }, async t => {
    const stream = await streamingContents(t)
    const loading = fetchBundleContents('bundle/id', { signal: currentViewSignal() })
    const rejected = assert.rejects(loading, { name: 'AbortError' })
    const signal = await stream.reading
    cancel()
    assert.equal(signal.aborted, true)
    await rejected
    await stream.closed
    assert.deepEqual(stream.notices, [])
  })
}

test('a stale view never starts downloading; the next view can request contents', async t => {
  const oldSignal = currentViewSignal()
  beginViewNavigation()
  const network = answerFetch(t, () => new Response('{"fresh":true}'))
  await assert.rejects(fetchBundleContents('bundle/id', { signal: oldSignal }), { name: 'AbortError' })
  assert.equal(network.mock.callCount(), 0)
  assert.equal(await fetchBundleContents('bundle/id', { signal: currentViewSignal() }), '{"fresh":true}')
  assert.equal(network.mock.callCount(), 1)
})

test('rotating a token preserves an active contents request; actual failures still toast', async t => {
  const stream = await streamingContents(t)
  const loading = fetchBundleContents('bundle/id', { signal: currentViewSignal() })
  const rejected = assert.rejects(loading, { name: 'AbortError' })
  const signal = await stream.reading
  managedAppState.setSession({ id: 'alice', role: 'manage', csrfToken: 'new' })
  assert.equal(signal.aborted, false)
  beginViewNavigation()
  await rejected
  answerFetch(t, () => new Response('', { status: 503 }))
  await assert.rejects(fetchBundleContents('bundle/id'), /503/u)
  assert.deepEqual(stream.notices, ["Couldn't load bundle contents: Bundle contents request failed (503)"])
})

test('origin reference failures stay local while ordinary metadata failures still notify', async t => {
  const notices = noticesOf(t)
  answerFetch(t, () => new Response('', { status: 503 }))
  await assert.rejects(fetchBundleOrigin('bundle/id'), /503/u)
  assert.deepEqual(notices, [])
  await assert.rejects(fetchBundleMetadata('bundle/id'), /503/u)
  assert.deepEqual(notices, ["Couldn't refresh bundle metadata: Bundle metadata request failed (503)"])
})

test('origin suggestions use shared paths from metadata without fetching contents or changing metadata', async t => {
  const original = { github: 'org/c' }
  const metadata = { bundle: { repo: original }, files: [['.', null, null, null], ['a/src/x.js', 1, 'hash', 1], ['a/icon.png', null, null, null]], unsized: ['a/icon.png'] }
  t.mock.method(globalThis, 'fetch', url => {
    if (url.endsWith('/metadata')) return Promise.resolve({ ok: true, json: () => Promise.resolve(metadata) })
    assert.equal(url, '/api/admin/repositories/resolve?repo=org%2Fc&directory=&filePrefix=a')
    return Promise.resolve(Response.json({ location: { github: 'org/mono', repoId: 1, directory: 'projects', mapped: true } }))
  })
  assert.deepEqual(await fetchBundleOrigin('bundle/id'), { github: 'org/mono', repoId: 1, directory: 'projects' })
  assert.deepEqual(original, { github: 'org/c' })
  assert.equal(metadata.files[1][0], 'a/src/x.js')
})

test('session changes abort origin reads and discard late response bodies', async t => {
  const { body, reading } = bodyPending(t), notices = noticesOf(t)
  const loading = fetchBundleOrigin('bundle/id')
  const rejected = assert.rejects(loading, { name: 'AbortError' })
  const { signal } = await reading
  managedAppState.reset()
  assert.equal(signal.aborted, true)
  body.resolve({ bundle: { repo: { github: 'previous/session' } } })
  await rejected
  assert.deepEqual(notices, [])
})

test('a team\'s Dependencies tell why a repository couldn\'t be read, and why not all its open pull requests were, in words; its other lines as they come', async t => {
  const lines = [{ repoId: 1, error: 'github-unreachable', status: 502 }, { repoId: 2, branch: {}, pulls: { items: [{ number: 5 }], more: true, error: 'github-status-502' } },
    { repoId: 3, branch: {}, pulls: { items: [], more: true, error: 'time-up' } }, { repoId: 4, branch: {}, pulls: { items: [], more: false } }, { done: true }]
  const answers = told => answerFetch(t, () => new Response(told.map(line => `${JSON.stringify(line)}\n`).join(''), { headers: { 'content-type': 'application/x-ndjson' } }))
  answers(lines)
  const told = []
  await fetchTeamDependencies('team', line => told.push(line))
  assert.deepEqual(told, [{ repoId: 1, error: 'Could not connect to GitHub. Try again shortly.', status: 502, code: 'github-unreachable' },
    { repoId: 2, branch: {}, pulls: { items: [{ number: 5 }], more: true, error: 'Not all its open pull requests were read. GitHub failed to answer. Try again shortly.' } },
    { repoId: 3, branch: {}, pulls: { items: [], more: true, error: 'Not all its open pull requests were read. Reading them took too long.' } }, lines[3], lines[4]])
  // Each pull request's answer with the app's users its line names.
  const users = { kay: { id: 'u-kay', login: 'kay', name: 'Kay' } }
  answers([{ repoId: 2, dependencies: [{ number: 5, lockfiles: [] }], users }])
  told.length = 0
  await fetchTeamDependencies('team', line => told.push(line))
  assert.deepEqual(told[0].dependencies.get(5), { number: 5, lockfiles: [], users })
})

test('bundle catalogue errors distinguish denied access from temporary failures', async t => {
  for (const status of [401, 403, 503]) {
    answerFetch(t, () => new Response('', { status }))
    await assert.rejects(fetchManagedBundleCatalog(), { status })
  }
})

// A 502 is npm unreachable only where the server says so: an answer it
// couldn't read, or too large to, is told as that.
test('npm reads name a registry answer that could not be read apart from an unreachable registry', async t => {
  for (const [status, error, message] of [
    [502, 'upstream-invalid', "The npm registry's answer for this package couldn't be read."],
    [502, 'upstream-too-large', "The npm registry's answer for this package is too large to read here."],
    [502, 'upstream-unavailable', "The npm registry couldn't be reached."],
    [422, 'bad-tarball', "This package's tarball couldn't be read."],
    [422, 'tarball-conflict', "This package's tarball isn't shown, as it doesn't install as one set of files: it holds two different files at one path, or at paths that are one on macOS or Windows, or a file within another, which installers each install their own way."],
  ]) {
    answerFetch(t, () => Response.json({ error }, { status }))
    for (const read of [() => fetchNpmRisk('temp', '0.4.0'), () => fetchNpmPackage('temp', '0.4.0')]) {
      await assert.rejects(read(), { status, code: error, message })
    }
  }
})

test('navigation and session changes abort catalogue reads and discard late bodies', async t => {
  for (const cancel of [() => beginViewNavigation(), () => managedAppState.reset()]) {
    const { body, reading } = bodyPending(t)
    const loading = fetchManagedBundleCatalog({ signal: currentViewSignal() })
    const rejected = assert.rejects(loading, { name: 'AbortError' })
    const { url, cache, signal } = await reading
    assert.deepEqual([url, cache], ['/api/admin/bundles', 'no-store'])
    cancel()
    assert.equal(signal.aborted, true)
    body.resolve({ bundles: [{ id: 'old' }] })
    await rejected
  }
})

test('advisories send only an encoded bundle ID and team, using managed session cancellation', async t => {
  answerFetch(t, (url, options) => {
    assert.equal(url, '/api/bundles/bundle%2Fid/advisories?team=team%2Fid')
    assert.equal(options.body, undefined)
    assert.equal(options.credentials, 'same-origin')
    assert.equal(options.signal, managedAppState.sessionController.signal)
    return { packages: { dep: ['1.0.0'] }, advisories: {} }
  })
  assert.deepEqual(await fetchBundleAdvisories('bundle/id', 'team/id'), { packages: { dep: ['1.0.0'] }, advisories: {} })
})

test('advisory reason and team are encoded independently without sending inventory', async t => {
  const calls = []
  answerFetch(t, (url, options) => {
    calls.push(url)
    assert.equal(options.body, undefined)
    return { packages: {}, advisories: {} }
  })
  await fetchBundleAdvisories('bundle/id', 'team/id', 'custom & build')
  await fetchBundleAdvisories('bundle/id', undefined, 'run')
  await fetchBundleAdvisories('bundle/id', 'team/id', 'custom & build', true)
  await fetchBundleAdvisories('bundle/id', 'team/id', 'custom & build', true, true)
  await fetchBundleAdvisories('bundle/id', undefined, 'reason:run')
  await fetchBundleAdvisories('bundle/id', undefined, 'entry:src/a & b.js')
  assert.deepEqual(calls, [
    '/api/bundles/bundle%2Fid/advisories?team=team%2Fid&reason=custom%20%26%20build',
    '/api/bundles/bundle%2Fid/advisories?reason=run',
    '/api/bundles/bundle%2Fid/advisories?team=team%2Fid&reason=custom%20%26%20build&repoAdvisories=true',
    '/api/bundles/bundle%2Fid/advisories?team=team%2Fid&reason=custom%20%26%20build&repoAdvisories=true&details=true',
    '/api/bundles/bundle%2Fid/advisories?reason=run',
    '/api/bundles/bundle%2Fid/advisories?entry=src%2Fa%20%26%20b.js',
  ])
})

test('an Activity view\'s first read asked for ahead is taken by the first to read it, none read again; one failing read anew, another session\'s not taken', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const asked = []
  let fail = false, refuse = false
  answerFetch(t, url => {
    asked.push(url)
    if (fail) return Promise.reject(new TypeError('offline'))
    if (refuse) return Response.json({ error: 'repository-busy' }, { status: 503 })
    return { read: asked.length }
  })
  prefetchActivity(7, 'pulse', { weeks: 52 })
  prefetchActivity(7, 'pulse', { weeks: 52 })
  prefetchActivity(7, 'pulls', { state: 'closed' })
  prefetchActivity(7, 'agents')
  assert.deepEqual(asked, ['/api/admin/repositories/pulse?repoId=7&weeks=52', '/api/admin/repositories/issues?repoId=7&kind=pulls&state=closed',
    ...['pulls', 'commits', 'branches', 'issues'].map(part => `/api/admin/repositories/agents?repoId=7&part=${part}`)], 'each asked once')
  assert.deepEqual(await fetchRepositoryPulse(7, 52), { read: 1 })
  assert.deepEqual(await fetchRepositoryIssues(7, 'pulls', { state: 'closed' }), { read: 2 })
  assert.equal(asked.length, 6, 'taken, none read again')
  assert.deepEqual(await fetchRepositoryPulse(7, 52), { read: 7 }, 'taken once: the next read asks')
  // One failing: read anew.
  fail = true
  prefetchActivity(7, 'pulse', { weeks: 4 })
  fail = false
  assert.deepEqual(await fetchRepositoryPulse(7, 4), { read: 9 })
  // One refused, as a server busy for a moment refuses it: read anew.
  refuse = true
  prefetchActivity(7, 'pulse', { weeks: 13 })
  refuse = false
  assert.deepEqual(await fetchRepositoryPulse(7, 13), { read: 11 })
  // Another session's: not taken.
  managedAppState.setSession({ id: 'bob', role: 'manage' })
  assert.deepEqual(await fetchRepositoryAgents(7, 'commits'), { read: 12 })
  assert.deepEqual(await fetchRepositoryAgents(7, 'pulls', { after: '9.1' }), { read: 13 })
  assert.equal(asked.at(-1), '/api/admin/repositories/agents?repoId=7&part=pulls&pulls=9.1')
  // Asked for again, the server to wait for what is new.
  const before = asked.length
  await fetchRepositoryIssues(7, 'issues', { again: true })
  await fetchRepositoryAgents(7, 'branches', { again: true })
  await fetchRepositoryPulse(7, 4, { again: true })
  await fetchRepositoryPulseItems(7, 4, { from: '2026-09-20' }, { again: true })
  await fetchRepositoryHistory(7, '', '', { all: true, again: true })
  assert.deepEqual(asked.slice(before), ['issues?repoId=7&kind=issues&state=open&again=1', 'agents?repoId=7&part=branches&again=1', 'pulse?repoId=7&weeks=4&again=1',
    'pulse/items?repoId=7&weeks=4&from=2026-09-20&again=1', 'history?repoId=7&ref=&path=&page=1&all=true&again=1'].map(url => `/api/admin/repositories/${url}`))
  // Its reader come back to it.
  await fetchRepositoryIssues(7, 'issues', { after: 'p_1', renew: true })
  await fetchRepositoryPulse(7, 4, { renew: true })
  assert.deepEqual(asked.slice(-2), ['issues?repoId=7&kind=issues&state=open&after=p_1&renew=1', 'pulse?repoId=7&weeks=4&renew=1'].map(url => `/api/admin/repositories/${url}`))
})

test('a package version read ahead is taken by the read of it, a patched one\'s not', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const asked = []
  answerFetch(t, url => { asked.push(url); return { read: asked.length } })
  prefetchNpmPackage('@scope/lib', '1.0.0')
  assert.deepEqual(await fetchNpmPackage('@scope/lib', '1.0.0'), { read: 1 })
  assert.equal(asked.length, 1, 'taken, none read again')
  prefetchNpmPackage('lib', '2.0.0')
  await fetchNpmPackage('lib', '2.0.0', { patch: { hash: 'a'.repeat(64) } })
  assert.equal(asked.length, 3, 'the patched one read of its own')
})

test('a read asked for ahead that none takes in time is called off', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const signals = []
  t.mock.method(globalThis, 'fetch', (url, options) => { signals.push(options.signal); return new Promise(() => {}) })
  prefetchActivity(8, 'issues')
  t.mock.timers.tick(14_999)
  assert.equal(signals[0].aborted, false)
  t.mock.timers.tick(1)
  assert.equal(signals[0].aborted, true, 'called off')
  prefetchActivity(8, 'issues')
  assert.equal(signals.length, 2, 'asked anew')
})
