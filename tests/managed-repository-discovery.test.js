import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { listInstalledRepos, listUserRepos } from '../server-managed/github-app.ts'
import { githubJson } from '../server-managed/github-requests.ts'
import { RepositoryDiscovery } from '../server-managed/repository-discovery.ts'

const config = {
  githubAppId: '1',
  githubAppPrivateKey: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }),
}
const repositories = [
  { id: 1, full_name: 'Org/Public', private: false, visibility: 'public' },
  { id: 2, full_name: 'Org/Team', private: true, visibility: 'private' },
  { id: 3, full_name: 'Org/Other', private: true, visibility: 'private' },
]

// The repositories read of GitHub, its answer to a path what `answer` says of
// it, else the App's installation and the two people below: `calls` those asked
// of the latter, and `directory` a reader of them, by a clock of its own.
function fixture(t, answer = () => null) {
  const calls = []
  const state = { permissionStatus: 200, allowed: true, userStatus: 200 }
  const fetch = async (url, options) => {
    const path = new URL(url).pathname
    const answered = await answer(path, options)
    if (answered) return answered
    const token = new Headers(options.headers).get('authorization')
    calls.push({ path, token })
    await setImmediate()
    if (path === '/app/installations') return Response.json([{ id: 7 }])
    if (path === '/app/installations/7/access_tokens') return Response.json({ token: 'installation' })
    if (path === '/installation/repositories') return Response.json({ total_count: 3, repositories })
    if (path === '/user') return Response.json({ id: token === 'Bearer alice' ? 10 : 20, login: token === 'Bearer alice' ? 'alice-renamed' : 'bob' }, { status: state.userStatus })
    if (path === '/user/repos') return Response.json([{ id: 4, full_name: 'Org/Uninstalled', private: false, visibility: 'public' }, repositories[0]])
    if (path.includes('/collaborators/')) {
      assert.equal(token, 'Bearer installation')
      const alice = path.includes('/alice-renamed/')
      const access = state.allowed && path.includes(alice ? '/Team/' : '/Other/')
      return Response.json({ permission: access ? 'read' : 'none', role_name: access ? 'triage' : 'none', user: { id: alice ? 10 : 20 } }, { status: state.permissionStatus })
    }
    throw new Error(`Unexpected GitHub request: ${path}`)
  }
  t.mock.method(globalThis, 'fetch', fetch)
  let now = 1000
  return { calls, state, advance: () => { now += 60_001 }, directory: new RepositoryDiscovery(config, fetch, () => now) }
}
const names = listing => listing.repositories.map(repo => repo.fullName)
const times = (calls, path) => calls.filter(call => call.path === path).length

test('installed discovery checks effective GH access, isolates admins, and Show all skips user requests', async (t) => {
  const { directory, calls } = fixture(t)
  assert.deepEqual(names(await directory.list('installed', 'admin-a', 'alice')), ['Org/Public', 'Org/Team'])
  assert.deepEqual(names(await directory.list('installed', 'admin-b', 'bob')), ['Org/Other', 'Org/Public'])
  const beforeAll = calls.length
  assert.deepEqual(names(await directory.list('installed', 'admin-a', null, true)), ['Org/Other', 'Org/Public', 'Org/Team'])
  assert.equal(calls.length, beforeAll)
  assert.equal(times(calls, '/app/installations'), 1)
  assert.equal(times(calls, '/user/repos'), 0, 'installed scope skips unrelated public discovery')
  assert.ok(!calls.some(call => call.path.includes('/Public/collaborators/')), 'public repos are already readable')
})

test('search/page discovery coalesces and caches, expires, and refresh bypasses both catalogue and permissions', async (t) => {
  const { directory, calls, advance, state } = fixture(t)
  const [first, second] = await Promise.all([directory.list('installed', 'a', 'alice'), directory.list('installed', 'a', 'alice')])
  assert.deepEqual(first, second)
  const count = calls.length
  await directory.list('installed', 'a', 'alice')
  assert.equal(calls.length, count)
  assert.equal(times(calls, '/user'), 1)
  advance()
  await directory.list('installed', 'a', 'alice')
  assert.equal(calls.length, 2 * count)
  state.allowed = false
  assert.deepEqual(names(await directory.list('installed', 'a', 'alice', false, true)), ['Org/Public'])
  assert.equal(calls.length, 3 * count)
  // A credential change on the same managed account cannot reuse old results.
  state.allowed = true
  assert.deepEqual(names(await directory.list('installed', 'a', 'bob')), ['Org/Other', 'Org/Public'])
})

test('missing/stale login, denied permissions and GitHub errors never expose all private repos', async (t) => {
  const { directory, state } = fixture(t)
  const missing = await directory.list('installed', 'a', null)
  assert.deepEqual(names(missing), ['Org/Public'])
  assert.equal(missing.tokenMissing, true)
  state.userStatus = 401
  const stale = await directory.list('installed', 'a', 'alice')
  assert.deepEqual(stale, missing)
  state.userStatus = 200
  state.permissionStatus = 403
  await assert.rejects(directory.list('installed', 'a', 'alice'), /github-status-403/u)
  state.permissionStatus = 200
  assert.deepEqual(names(await directory.list('installed', 'a', 'alice')), ['Org/Public', 'Org/Team'], 'errors are not cached')
  state.permissionStatus = 404
  assert.deepEqual(names(await directory.list('installed', 'a', 'alice', false, true)), ['Org/Public'])
})

test('public discovery preserves the uninstalled-only list and caches both GitHub sources', async (t) => {
  const { directory, calls } = fixture(t)
  assert.deepEqual(names(await directory.list('public', 'a', 'alice')), ['Org/Uninstalled'])
  const count = calls.length
  await directory.list('public', 'a', 'alice')
  assert.equal(calls.length, count)
  assert.ok(!calls.some(call => call.path.includes('/collaborators/')))
})

test('permission lookup uses fresh identity and rejects a permission response for another account', async (t) => {
  const { directory } = fixture(t, path => path.includes('/collaborators/') ? Response.json({ permission: 'admin', user: { id: 999 } }) : null)
  assert.deepEqual(names(await directory.list('installed', 'a', 'alice')), ['Org/Public'])
})

test('all installation pages are listed with bounded parallel installation work', async () => {
  const pages = []
  let active = 0
  let peak = 0
  const repos = await listInstalledRepos(config, async (url, options) => {
    const parsed = new URL(url)
    if (parsed.pathname === '/app/installations') {
      const page = Number(parsed.searchParams.get('page'))
      pages.push(page)
      return Response.json(page === 1 ? Array.from({ length: 100 }, (_, i) => ({ id: i + 1 })) : [{ id: 101 }])
    }
    if (parsed.pathname.endsWith('/access_tokens')) {
      active++
      peak = Math.max(peak, active)
      await setImmediate()
      return Response.json({ token: parsed.pathname.split('/')[3] })
    }
    const id = Number(options.headers.authorization.slice('Bearer '.length))
    await setImmediate()
    active--
    return Response.json({ total_count: 1, repositories: [{ id, full_name: `Org/Repo${id}` }] })
  })
  assert.deepEqual(pages, [1, 2])
  assert.equal(repos.length, 101)
  assert.equal(peak, 4)
})

test('a suspended installation is passed over, its token not asked for; one refused for any other reason still fails the list', async (t) => {
  const { fetch, calls } = fixture(t)
  const other = { id: 8, suspended_at: '2026-01-01T00:00:00Z' }
  const github = (url, options) => {
    const path = new URL(url).pathname
    if (path === '/app/installations') return Promise.resolve(Response.json([{ id: 7, suspended_at: null }, other]))
    if (path === '/app/installations/8/access_tokens') {
      calls.push({ path })
      return Promise.resolve(Response.json({ message: 'This installation has been suspended' }, { status: 403 }))
    }
    return fetch(url, options)
  }
  const listed = async () => names(await new RepositoryDiscovery(config, github).list('installed', 'a', null, true))
  assert.deepEqual(await listed(), ['Org/Other', 'Org/Public', 'Org/Team'])
  assert.ok(!calls.some(({ path }) => path === '/app/installations/8/access_tokens'))
  other.suspended_at = null
  await assert.rejects(listed(), /github-status-403/u)
})

test('internal and unknown visibility require permission checks even with private=false', async (t) => {
  const extra = [
    { id: 11, full_name: 'Org/InternalAllowed', private: false, visibility: 'internal' },
    { id: 12, full_name: 'Org/InternalDenied', private: false, visibility: 'internal' },
    { id: 13, full_name: 'Org/Unknown', private: false },
    { id: 14, full_name: 'Org/Unexpected', private: false, visibility: 'unexpected' },
  ]
  const checked = []
  const userRepos = path => path === '/user/repos' ? Response.json([...extra, { id: 15, full_name: 'Org/UserPublic', private: false, visibility: 'public' }]) : null
  const { directory, state } = fixture(t, (path, options) => {
    if (path === '/installation/repositories') return Response.json({ total_count: 7, repositories: [...repositories, ...extra] })
    if (!extra.some(repo => path.startsWith(`/repos/${repo.full_name}/collaborators/`))) return userRepos(path)
    checked.push(path)
    assert.equal(options.headers.authorization, 'Bearer installation')
    return Response.json({ permission: path.includes('/InternalAllowed/') ? 'read' : 'none', user: { id: 10 } })
  })
  assert.deepEqual(names(await directory.list('installed', 'a', 'alice')), ['Org/InternalAllowed', 'Org/Public', 'Org/Team'])
  assert.equal(checked.length, 4, 'internal, missing and unrecognized visibility all get checked')
  assert.deepEqual(names(await directory.list('installed', 'a', null)), ['Org/Public'])
  state.userStatus = 401
  assert.deepEqual(names(await directory.list('installed', 'a', 'expired-token')), ['Org/Public'])
  const all = await directory.list('installed', 'a', null, true)
  assert.equal(all.repositories.length, 7, 'explicit Show all still includes internal repositories')
  assert.equal(all.repositories.find(repo => repo.id === 11).visibility, 'internal', 'parsing preserves visibility')
  assert.equal(all.repositories.find(repo => repo.id === 13).visibility, null)
  // None of the nonpublic user repos are installed in this fixture response.
  // Public discovery still requires explicit public visibility.
  assert.deepEqual(names(await fixture(t, userRepos).directory.list('public', 'a', 'alice')), ['Org/UserPublic'])
})

for (const failure of [401, 403, 429, 503, 'network', 'malformed']) {
  test(`public discovery survives installation failure (${failure}) and retries after recovery`, async (t) => {
    t.mock.method(console, 'warn', () => {})
    let broken = true
    let installationAttempts = 0
    const { directory, calls } = fixture(t, path => {
      if (path !== '/app/installations') return null
      installationAttempts++
      if (!broken) return null
      if (failure === 'network') throw new Error('unreachable')
      return failure === 'malformed' ? Response.json({ invalid: true }) : Response.json({ message: 'unavailable' }, { status: failure })
    })
    const fallback = await directory.list('public', 'a', 'alice')
    assert.equal(fallback.tokenMissing, false, 'installation failures do not invalidate the user login')
    assert.deepEqual(names(fallback), ['Org/Public', 'Org/Uninstalled'])
    assert.equal(installationAttempts, 1)
    broken = false
    const recovered = await directory.list('public', 'a', 'alice')
    assert.deepEqual(names(recovered), ['Org/Uninstalled'], 'installation deduplication recovers without waiting for cache expiry')
    assert.equal(installationAttempts, 2)
    assert.equal(times(calls, '/user/repos'), 1, 'healthy user repos stay cached')
  })
}

test('public discovery still surfaces user-repository failures independently of installation discovery', async (t) => {
  t.mock.method(console, 'warn', () => {})
  let userStatus = 403
  const { directory } = fixture(t, path => path === '/app/installations' ? Response.json({}, { status: 503 })
    : path === '/user/repos' ? Response.json({}, { status: userStatus }) : null)
  await assert.rejects(directory.list('public', 'a', 'alice'), /github-status-403/u)
  userStatus = 401
  assert.deepEqual(await directory.list('public', 'a', 'alice'), { repositories: [], tokenMissing: true })
})

test('GitHub repository discovery reads beyond twenty upstream pages without truncation', async (t) => {
  const total = 2001
  const pageRepos = page => Array.from({ length: Math.min(100, total - (page - 1) * 100) }, (_, i) => ({
    id: (page - 1) * 100 + i + 1, full_name: `Org/repo-${(page - 1) * 100 + i + 1}`, visibility: 'public',
  }))
  const userPages = []
  t.mock.method(globalThis, 'fetch', url => {
    const page = Number(new URL(url).searchParams.get('page'))
    userPages.push(page)
    return Promise.resolve(Response.json(pageRepos(page)))
  })
  const userRepos = await listUserRepos('user-token')
  assert.equal(userRepos.length, total)
  assert.equal(userPages.at(-1), 21)
  const installationPages = []
  const installedRepos = await listInstalledRepos(config, url => {
    const parsed = new URL(url)
    if (parsed.pathname === '/app/installations') return Promise.resolve(Response.json([{ id: 7 }]))
    if (parsed.pathname.endsWith('/access_tokens')) return Promise.resolve(Response.json({ token: 'installation' }))
    const page = Number(parsed.searchParams.get('page'))
    installationPages.push(page)
    return Promise.resolve(Response.json({ total_count: total, repositories: pageRepos(page) }))
  })
  assert.equal(installedRepos.length, total)
  assert.equal(installationPages.at(-1), 21)
})

test('upstream repository discovery rejects malformed pages and pagination overflow instead of returning a partial list', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ repositories: [] })))
  await assert.rejects(listUserRepos('user-token'), /github-malformed/u)
  const page = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, full_name: `Org/repo-${i}` }))
  fetch.mock.mockImplementation(() => Promise.resolve(Response.json(page)))
  await assert.rejects(listUserRepos('user-token'), /github-malformed/u)
  assert.equal(fetch.mock.callCount(), 102, 'one malformed request, then at most 101 pages including the overflow probe')
})

test('GitHub not reached is told with what failed and after how long, and an answer\'s text never is', async t => {
  const unreachable = detail => error => error.status === 502 && error.message === 'github-unreachable' && detail.test(error.detail)
  const read = fetch => githubJson('https://api.github.com/repos/org/repo', 'token', fetch)
  const closed = Object.assign(new Error('other side closed'), { name: 'SocketError', code: 'UND_ERR_SOCKET' })
  const fetch = t.mock.method(globalThis, 'fetch', () => Promise.reject(new TypeError('fetch failed', { cause: closed })))
  await assert.rejects(listUserRepos('user-token'), unreachable(/^TypeError: fetch failed; SocketError UND_ERR_SOCKET: other side closed, after \d+\.\ds$/u))
  await assert.rejects(read(() => Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))),
    unreachable(/^TimeoutError: The operation was aborted due to timeout, after \d+\.\ds$/u))
  // An answer cut short is GitHub not reached too; one that isn't JSON is malformed.
  await assert.rejects(read(() => Promise.resolve(new Response(new ReadableStream({ start(controller) { controller.error(new TypeError('terminated')) } })))),
    unreachable(/^TypeError: terminated, after \d+\.\ds$/u))
  await assert.rejects(read(() => Promise.resolve(new Response('{'))), error => error.message === 'github-malformed' && error.detail === null)
  fetch.mock.mockImplementation(() => Promise.resolve(Response.json({ message: 'GitHub\'s own text' }, { status: 500 })))
  await assert.rejects(listUserRepos('user-token'), error => error.message === 'github-status-500' && error.detail === null)
})

test('upstream repository discovery preserves unauthorized, missing and rate-limit errors', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({}, { status: 401 })))
  await assert.rejects(listUserRepos('user-token'), error => error.status === 401 && error.message === 'github-unauthorized')
  for (const [status, message] of [[404, 'Not Found'], [429, 'Too Many Requests'], [403, 'API rate limit exceeded']]) {
    fetch.mock.mockImplementation(() => Promise.resolve(Response.json({ message }, { status })))
    await assert.rejects(listUserRepos('user-token'), error => error.status === (status === 404 ? 404 : 429))
  }
})
