import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { config, userTokens } from './_managed-repository.js'
import { TIMED_OUT, answerEach, mockGraphql, stampAnswer } from './_managed-repository-graphql.js'
import { deniedMeanwhile, mockWaits, repositoryRoute } from './_managed-repository-routes.js'
import { signIn } from './_managed-server.js'

// The endpoint, on a deployment `serverless` or not, its reader signed in as
// long as the tests move on.
const lasting = { ...config, sessionTtlMs: 60 * 24 * 60 * 60_000 }
const fixture = (t, { serverless = false, ...options } = {}) => repositoryRoute(t, 'issues', { tokens: userTokens, config: { ...lasting, serverless }, ...options })
// Another admin, with a GitHub token of their own: their session.
const another = ({ db }) => signIn(db, 'other', { role: 'admin', tokens: { ...userTokens, accessToken: 'other-token' }, githubUserId: 2, config: lasting })

// A cursor as GitHub gives one, base64url.
const cursor = 'Y3Vyc29yOnYyOpK0MjAyNi0xMC0xNVQwODozNToxN1rOrK_u7Q=='
const page = (nodes, { hasNextPage = false, endCursor = null, open = 3, closed = 40 } = {}) => ({ data: { repository: {
  open: { totalCount: open }, closed: { totalCount: closed }, page: { pageInfo: { hasNextPage, endCursor }, nodes },
} } })
const labels = (...names) => ({ totalCount: names.length + 1, nodes: names.map(name => ({ name, color: 'D73A4A' })) })
// A page of one issue, or pull request, open.
const listing = title => page([{ number: 2, title, state: 'OPEN', stateReason: null, createdAt: null, updatedAt: null, closedAt: null, author: null,
  comments: { totalCount: 0 }, labels: labels() }])

test('concurrent cold issues requests share the GitHub query and populate the persistent cache', async t => {
  const request = await fixture(t)
  const gate = Promise.withResolvers()
  const asked = mockGraphql(t, async () => { await gate.promise; return page([{ number: 12, title: 'Shared read', state: 'OPEN' }]) })
  const reads = Array.from({ length: 6 }, () => request({ repoId: '1', kind: 'issues' }))
  await setImmediate()
  gate.resolve()
  const answers = await Promise.all(reads)
  assert.equal(asked.length, 1, 'one GraphQL query on a cold cache')
  assert.ok(answers.every(answer => answer.status === 200 && answer.body.items[0].title === 'Shared read'))
  await request({ repoId: '1', kind: 'issues' })
  assert.equal(asked.length, 1, 'the result still populates the persistent cache')
})

test('issues read a page of those open, the most recently updated first, each as a tile shows it, with how many are open and closed', async t => {
  const request = await fixture(t)
  const asked = mockGraphql(t, () => page([
    { number: 12, title: 'Treemap labels overlap', state: 'OPEN', stateReason: null, createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-02T00:00:00Z', closedAt: null,
      author: { login: 'octo', databaseId: 2 }, comments: { totalCount: 4 }, labels: labels('bug', 'ui') },
    { number: 9, title: 'Wontfix', state: 'CLOSED', stateReason: 'NOT_PLANNED', createdAt: null, updatedAt: null, closedAt: '2026-10-03T00:00:00Z',
      author: null, comments: { totalCount: 0 }, labels: { totalCount: 0, nodes: [{ name: ' ', color: 'zzz' }] } },
    { number: 'x', title: 'not an issue' }, null,
  ], { hasNextPage: true, endCursor: cursor }))
  const before = Date.now()
  const { status, body: { readAt, ...body } } = await request({ repoId: '1', kind: 'issues' })
  assert.equal(status, 200)
  assert.ok(readAt >= before && readAt <= Date.now(), 'when it was read from GitHub')
  assert.deepEqual(body, {
    kind: 'issues', state: 'open', counts: { open: 3, closed: 40 }, more: true, after: cursor,
    items: [
      { number: 12, title: 'Treemap labels overlap', author: 'octo', authorId: 2, createdAt: Date.parse('2026-10-01T00:00:00Z'), updatedAt: Date.parse('2026-10-02T00:00:00Z'), closedAt: null,
        comments: 4, labels: [{ name: 'bug', color: 'd73a4a' }, { name: 'ui', color: 'd73a4a' }], moreLabels: 1, state: 'open', reason: null },
      { number: 9, title: 'Wontfix', author: null, authorId: null, createdAt: null, updatedAt: null, closedAt: Date.parse('2026-10-03T00:00:00Z'), comments: 0, labels: [], moreLabels: 0,
        state: 'closed', reason: 'not-planned' },
    ],
    users: {},
  })
  assert.equal(asked[0].auth, 'Bearer login-token')
  assert.deepEqual(asked[0].variables, { owner: 'org', name: 'repo', after: null })
  assert.match(asked[0].query, /page: issues\(states: \[OPEN\], first: 50, after: \$after, orderBy: \{ field: UPDATED_AT, direction: DESC \}\)/u)
  assert.match(asked[0].query, /author \{ login \.\.\. on User \{ databaseId \} \.\.\. on Bot \{ databaseId \} \}/u, 'a user\'s account id, or a bot\'s')
  // Answered again as it was kept, said read when it was, which a reader holding a later read of one of its items can tell is older.
  const again = await request({ repoId: '1', kind: 'issues' })
  assert.equal(asked.length, 1)
  assert.equal(again.body.readAt, readAt)
  // Closed, on from a cursor.
  await request({ repoId: '1', kind: 'issues', state: 'closed', after: cursor })
  assert.deepEqual(asked[1].variables, { owner: 'org', name: 'repo', after: cursor })
  assert.match(asked[1].query, /page: issues\(states: \[CLOSED\]/u)
})

test('pull requests name their branches, size, review and checks, a merged one apart from one closed, and those closed include those merged', async t => {
  const request = await fixture(t)
  const pull = (number, more) => ({ number, title: `Pull ${number}`, createdAt: null, updatedAt: null, closedAt: null, mergedAt: null, author: { login: 'dependabot', databaseId: 49699333 },
    comments: { totalCount: 1 }, labels: labels(), isDraft: false, additions: 12, deletions: 3, headRefName: 'feature/x', baseRefName: 'main', ...more })
  const asked = mockGraphql(t, () => page([
    pull(5, { state: 'OPEN', isDraft: true, reviewDecision: 'CHANGES_REQUESTED', commits: { nodes: [{ commit: { statusCheckRollup: { state: 'ERROR' } } }] } }),
    pull(4, { state: 'MERGED', mergedAt: '2026-10-04T00:00:00Z', reviewDecision: 'APPROVED', commits: { nodes: [{ commit: { statusCheckRollup: null } }] } }),
    pull(3, { state: 'CLOSED', reviewDecision: null, commits: { nodes: [] } }),
  ], { hasNextPage: true, endCursor: 'not a cursor!' }))
  const { body } = await request({ repoId: '1', kind: 'pulls', state: 'closed' })
  assert.deepEqual(body.items.map(({ number, state, draft, review, checks, mergedAt, head, base, additions, deletions }) =>
    [number, state, draft, review, checks, mergedAt, head, base, additions, deletions]), [
    [5, 'open', true, 'changes', 'failure', null, 'feature/x', 'main', 12, 3],
    [4, 'merged', false, 'approved', null, Date.parse('2026-10-04T00:00:00Z'), 'feature/x', 'main', 12, 3],
    [3, 'closed', false, null, null, null, 'feature/x', 'main', 12, 3],
  ])
  assert.deepEqual([body.more, body.after], [false, null], 'a cursor that isn\'t one reads nothing on')
  assert.deepEqual(body.users, { dependabot: { agent: 'dependabot' } }, 'Dependabot\'s as the app draws it')
  assert.match(asked[0].query, /closed: pullRequests\(states: \[CLOSED, MERGED\]\) \{ totalCount \}/u)
  assert.match(asked[0].query, /page: pullRequests\(states: \[CLOSED, MERGED\], first: 50/u)
  assert.doesNotMatch(asked[0].query, /latestReviews|reviewThreads/u, 'those closed read without their reviews')
  assert.equal('reviews' in body.items[0], false)
})

test('open pull requests are read with their reviews: each reviewer\'s latest, those requested, their threads and Codex\'s summary; and their commits, never told', async t => {
  const request = await fixture(t)
  const head = 'd'.repeat(40)
  const codex = { login: 'chatgpt-codex-connector', databaseId: 199175422 }
  const asked = mockGraphql(t, () => page([{ number: 8, title: 'Pull 8', state: 'OPEN', author: { login: 'grace', databaseId: 6 }, comments: { totalCount: 1 }, labels: labels(),
    isDraft: false, additions: 1, deletions: 1, headRefName: 'feature/y', baseRefName: 'main', commits: { nodes: [] }, baseRefOid: 'e'.repeat(40), headRefOid: head,
    latestReviews: { nodes: [{ author: { login: 'grace', databaseId: 6 }, state: 'COMMENTED', submittedAt: null, commit: { oid: head } }] },
    reviewRequests: { nodes: [{ requestedReviewer: { __typename: 'User', login: 'ada', databaseId: 5 } }] },
    reviewThreads: { totalCount: 1, nodes: [{ isResolved: false, isOutdated: false, comments: { nodes: [{ author: codex,
      body: '**<sub><sub>![P1 Badge](https://img.shields.io/badge/P1-orange?style=flat)</sub></sub>  Paginate**' }] } }] },
    firstComments: { nodes: [{ author: codex, updatedAt: '2026-10-16T05:00:00Z',
      body: `<!-- codex-review-state:v1 ${JSON.stringify({ code_review: { commit_sha: head, status: 'completed' }, security_review: { commit_sha: head, status: 'completed' } })} -->` }] },
    lastComments: { nodes: [] } }]))
  const { body } = await request({ repoId: '1', kind: 'pulls', state: 'open' })
  assert.deepEqual(body.items[0].reviews, { head, reviewers: [{ login: 'ada', id: 5, state: null, requested: true, commit: null, at: null }], moreReviews: 0, moreRequests: 0,
    threads: { open: 1, resolved: 0, more: false, severity: 'p1' },
    codex: { login: 'chatgpt-codex-connector', id: 199175422, code: { commit: head, status: 'done' }, security: { commit: head, status: 'done' }, requested: false, failed: false } },
    'the author\'s own reply aside')
  assert.deepEqual(body.users['chatgpt-codex-connector'], { agent: 'codex' }, 'Codex, by its summary\'s account')
  assert.deepEqual(body.users.ada, undefined, 'a reviewer the app does not know is no user')
  assert.match(asked[0].query, /page: pullRequests\(states: \[OPEN\][^]*headRefOid[^]*latestReviews[^]*reviewThreads\(last: 50\)/u)
  assert.match(asked[0].query, /baseRefOid headRefOid/u, 'their commits, by which what their lockfiles add is read')
  assert.deepEqual([Object.hasOwn(body, 'commits'), Object.keys(body.items[0]).filter(key => /commit|oid/iu.test(key))], [false, []], 'never told')
})

test('issues are read only with a token, by a reader whose grants reach the whole repository, and of a repository GitHub has', async t => {
  mockGraphql(t, () => ({ data: { repository: null } }))
  assert.deepEqual(await (await fixture(t, { tokens: null }))({ repoId: '1', kind: 'issues' }), { status: 403, body: { error: 'github-token-required' } })
  assert.deepEqual(await (await fixture(t, { role: 'manage' }))({ repoId: '1', kind: 'pulls' }), { status: 404, body: { error: 'no-directory' } })
  assert.deepEqual(await (await fixture(t))({ repoId: '2', kind: 'pulls' }), { status: 404, body: { error: 'no-repository' } })
  assert.deepEqual(await (await fixture(t))({ repoId: '1', kind: 'pulls' }), { status: 404, body: { error: 'github-not-found' } })
})

test('a GitHub App refused a pull request\'s checks lists it without them; refused the list, it says so', async t => {
  const refused = path => ({ type: 'FORBIDDEN', path, message: 'Resource not accessible by integration' })
  let errors = [refused(['repository', 'page', 'nodes', 0, 'commits', 'nodes', 0, 'commit', 'statusCheckRollup'])]
  mockGraphql(t, () => ({ ...page([{ number: 2, title: 'Pull', state: 'OPEN', isDraft: false, labels: labels(), commits: { nodes: [{ commit: { statusCheckRollup: null } }] } }]), errors }))
  const listed = await (await fixture(t))({ repoId: '1', kind: 'pulls' })
  assert.equal(listed.status, 200)
  assert.deepEqual(listed.body.items.map(item => [item.number, item.checks]), [[2, null]])
  errors = [refused(['repository', 'page'])]
  assert.deepEqual(await (await fixture(t))({ repoId: '1', kind: 'pulls' }), { status: 502, body: { error: 'github-status-403' } })
})

test('a list GitHub rejects unread, refuses for a scope its token lacks, or takes too long to read, says which, in GitHub\'s words logged', async t => {
  const warned = t.mock.method(console, 'warn', () => {})
  // As GitHub rejects a query naming a type its API doesn't know: no type of
  // error, no data.
  let answer = { errors: [{ path: ['query', 'repository', 'page', 'nodes', 'reviewRequests', 'nodes', 'requestedReviewer', '... on EnterpriseTeam'],
    extensions: { code: 'undefinedType', typeName: 'EnterpriseTeam' }, locations: [{ line: 12, column: 9 }], message: 'No such type EnterpriseTeam, so it can\'t be a fragment condition' }] }
  mockGraphql(t, () => answer)
  const request = await fixture(t)
  assert.deepEqual(await request({ repoId: '1', kind: 'pulls' }), { status: 502, body: { error: 'github-malformed' } })
  assert.match(warned.mock.calls[0].arguments.join(' '), /No such type EnterpriseTeam/u)
  answer = TIMED_OUT
  assert.deepEqual(await request({ repoId: '1', kind: 'issues' }), { status: 502, body: { error: 'github-timeout' } })
  assert.equal(warned.mock.callCount(), 2)
  // A field a token lacks the scope for, refused as a field a GitHub App
  // lacks the permission for is.
  answer = { errors: [{ type: 'INSUFFICIENT_SCOPES', locations: [{ line: 9, column: 5 }], message: 'Your token has not been granted the required scopes to execute this query. '
    + 'The \'slug\' field requires one of the following scopes: [\'read:org\', \'read:discussion\'], but your token has only been granted the: [\'\'] scopes.' }] }
  assert.deepEqual(await request({ repoId: '1', kind: 'issues', state: 'closed' }), { status: 502, body: { error: 'github-status-403' } })
  assert.match(warned.mock.calls[2].arguments.join(' '), /The 'slug' field requires/u, 'logged in GitHub\'s words')
  // Errors GitHub names, read past or not, aren't.
  answer = { ...page([]), errors: [{ type: 'FORBIDDEN', path: ['repository', 'page', 'nodes', 0, 'commits', 'nodes', 0, 'commit', 'statusCheckRollup'] }] }
  assert.equal((await request({ repoId: '1', kind: 'pulls', state: 'closed' })).status, 200)
  assert.equal(warned.mock.callCount(), 3)
})

test('a page of pull requests GitHub is too slow for asks for fewer, as do its next reads and the pages after it, all again once a day has passed; issues as many as ever', async t => {
  t.mock.method(console, 'warn', () => {})
  const nodes = Array.from({ length: 90 }, (_, at) => ({ number: 90 - at, title: `Pull ${90 - at}`, state: 'OPEN', isDraft: false, labels: labels(), commits: { nodes: [] } }))
  // How many GitHub answers in its time, of the pages after the first and of it.
  let further = 20, most = 20
  const asked = []
  mockGraphql(t, ({ query, variables: { after } }) => {
    if (query.includes('pushedAt')) return { data: { repository: null } }
    const first = Number(/page: \w+\(states: \[OPEN\], first: (\d+)/u.exec(query)[1]), from = Number(after ?? 0)
    asked.push(first)
    return first > (after === null ? most : further) ? TIMED_OUT : page(nodes.slice(from, from + first), { hasNextPage: from + first < nodes.length, endCursor: String(from + first) })
  })
  const request = await fixture(t)
  const pulls = { repoId: '1', kind: 'pulls' }
  const { status, body } = await request(pulls)
  assert.deepEqual([status, body.items.length, body.items.at(-1).number, body.more, body.after, 'slow' in body], [200, 20, 71, true, '20', false])
  assert.deepEqual(asked.splice(0), [50, 20])
  const next = { ...pulls, after: body.after }
  assert.deepEqual((await request(next)).body.items.map(item => item.number), nodes.slice(20, 40).map(item => item.number))
  assert.deepEqual(asked.splice(0), [20])
  let now = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now })
  const later = async (ms, query = pulls) => {
    t.mock.timers.setTime(now += ms)
    await request(query)
    await request.settled()
    return asked.splice(0)
  }
  const [minutes, hours] = [3 * 60_000, 5 * 60 * 60_000]
  assert.deepEqual([await later(minutes), await later(minutes)], [[20], [20]], 'read again behind each')
  further = 5
  assert.deepEqual([await later(minutes, next), await later(minutes, next), await later(minutes)], [[20, 5], [5], [20]], 'the page after it by what it was answered itself')
  most = 5
  assert.deepEqual([await later(minutes), await later(minutes)], [[20, 5], [5]])
  // However often it is read meanwhile, a day after GitHub was too slow for them; then a day after it was again.
  assert.deepEqual([await later(hours), await later(hours), await later(hours), await later(hours), await later(hours)], [[5], [5], [5], [5], [50, 20, 5]])
  most = 50
  assert.deepEqual([await later(hours), await later(hours), await later(hours), await later(hours), await later(hours), await later(minutes)], [[5], [5], [5], [5], [50], [50]])
  most = further = 1
  assert.deepEqual(await request({ ...pulls, state: 'open', after: '90' }), { status: 502, body: { error: 'github-timeout' } })
  assert.deepEqual(asked.splice(0), [50, 20, 5])
  assert.equal((await request({ repoId: '1', kind: 'issues' })).status, 502)
  assert.deepEqual(asked, [50])
})

test('a list that names no kind or state, or a cursor that isn\'t one, is a bad request', async t => {
  const request = await fixture(t)
  mockGraphql(t, () => page([]))
  for (const query of [{ repoId: '1' }, { repoId: '1', kind: 'commits' }, { repoId: '0', kind: 'issues' }, { repoId: '1', kind: 'issues', state: 'all' },
    { repoId: '1', kind: 'issues', after: '' }, { repoId: '1', kind: 'issues', after: 'a b' }, { repoId: '1', kind: 'issues', after: 'a'.repeat(257) }]) {
    assert.equal((await request(query)).status, 400, JSON.stringify(query))
  }
  assert.equal((await request({ repoId: '1', kind: 'issues' }, { method: 'POST' })).status, 405)
})

test('a page read is kept for every reader: answered as kept a while, then at once as it is read again behind it, serverless too', async t => {
  let title = 'Kept'
  // GitHub's answers, held till released where `held` is.
  let held = null
  const asked = mockGraphql(t, () => {
    const listed = listing(title)
    return held ? held.promise.then(() => listed) : listed
  })
  const request = await fixture(t)
  const titled = async query => (await request(query)).body.items[0].title
  assert.equal(await titled({ repoId: '1', kind: 'issues' }), 'Kept')
  title = 'Changed'
  assert.equal(await titled({ repoId: '1', kind: 'issues' }), 'Kept', 'a minute on, as kept')
  assert.equal(asked.length, 1)
  assert.equal(await titled({ repoId: '1', kind: 'issues', state: 'closed' }), 'Changed', 'another list, its own')
  // Past two minutes: the kept answer at once, read again behind it, once.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 3 * 60_000 })
  held = Promise.withResolvers()
  assert.deepEqual([await titled({ repoId: '1', kind: 'issues' }), await titled({ repoId: '1', kind: 'issues' })], ['Kept', 'Kept'])
  assert.equal(asked.length, 3, 'read again once while it is read')
  held.resolve()
  held = null
  await request.settled()
  assert.equal(await titled({ repoId: '1', kind: 'issues' }), 'Changed', 'the next to ask has what was read behind it')
  // Days on, as kept at once too, so told, with when it was read, for the client to ask again shortly.
  title = 'Days on'
  const readAt = Date.now()
  t.mock.timers.setTime(readAt + 3 * 24 * 60 * 60_000)
  const { body } = await request({ repoId: '1', kind: 'issues' })
  assert.deepEqual([body.items[0].title, body.stale, body.readAt], ['Changed', readAt, readAt])
  await request.settled()
  const { body: latest } = await request({ repoId: '1', kind: 'issues' })
  assert.deepEqual([latest.items[0].title, 'stale' in latest], ['Days on', false])
  // Kept a month, no longer: read before it is answered.
  title = 'A month on'
  t.mock.timers.setTime(Date.now() + 31 * 24 * 60 * 60_000)
  assert.equal(await titled({ repoId: '1', kind: 'issues' }), 'A month on')
  // Serverless, the read behind it kept alive by the function's waitUntil.
  const retained = []
  const first = await fixture(t, { serverless: true, waitUntil: work => { retained.push(work) } })
  title = 'Before'
  await first({ repoId: '1', kind: 'pulls' })
  const asking = asked.length
  await Promise.all(retained)
  assert.equal(asked.length, asking, 'nothing read behind a fresh answer: its write\'s prune alone retained')
  const answered = retained.length
  title = 'After'
  t.mock.timers.setTime(Date.now() + 3 * 60_000)
  assert.equal((await first({ repoId: '1', kind: 'pulls' })).body.items[0].title, 'Before', 'answered as kept at once')
  assert.equal(retained.length, answered + 1, 'the read behind it retained')
  await Promise.all(retained)
  assert.equal((await first({ repoId: '1', kind: 'pulls' })).body.items[0].title, 'After', 'the next to ask has what was read behind it')
})

test('a later page of issues or pull requests, and an item\'s popup, asked for once each, are read again before they are told where kept over two minutes, and told as kept where GitHub fails', async t => {
  let failing = null, meanwhile = null, title = 'Kept'
  const asked = mockGraphql(t, async ({ query }) => {
    if (query.includes('pushedAt')) return stampAnswer({ issues: { totalCount: 9, nodes: [{ updatedAt: title }] } })
    await meanwhile?.()
    if (failing) return failing
    return query.includes('item: ') ? { data: { repository: { item: { __typename: 'Issue', number: 2, title, issueState: 'OPEN' } } } } : listing(title)
  })
  const reads = () => asked.filter(({ query }) => !query.includes('pushedAt')).length
  const request = await fixture(t)
  let now = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now })
  const later = minutes => t.mock.timers.setTime(now += minutes * 60_000)
  const asks = [[{ repoId: '1', kind: 'issues', after: cursor }], [{ repoId: '1', kind: 'pulls', after: cursor }], [{ repoId: '1', number: '2' }, { path: 'item' }]]
  const told = () => Promise.all(asks.map(async ([query, options]) => {
    const { status, body } = await request(query, options)
    return [status, body.items ? body.items[0].title : body.title ?? body.error, body.readAt, 'stale' in body]
  }))
  const each = answer => asks.map(() => answer)
  assert.deepEqual(await told(), each([200, 'Kept', now, false]))
  const first = now
  later(1)
  title = 'Changed'
  assert.deepEqual(await told(), each([200, 'Kept', first, false]), 'a minute on, as kept')
  assert.equal(reads(), 3)
  later(20 * 60)
  assert.deepEqual(await told(), each([200, 'Changed', now, false]))
  assert.equal(reads(), 6)
  const second = now
  later(3)
  failing = TIMED_OUT
  t.mock.method(console, 'warn', () => {})
  title = 'Not told'
  assert.deepEqual(await told(), each([200, 'Changed', second, false]), 'GitHub too slow: as kept, said when it was read')
  // Told only one who may still read it once GitHub has failed.
  const other = await another(request)
  meanwhile = () => request.db.setUserRole(other.userId, 'none')
  for (const [query, options] of asks) {
    await request.db.setUserRole(other.userId, 'admin')
    assert.deepEqual(await request(query, { ...options, as: other }), { status: 403, body: { error: 'forbidden' } })
  }
  meanwhile = null
  failing = { data: null, errors: [{ type: 'FORBIDDEN' }] }
  assert.deepEqual(await told(), each([502, 'github-status-403', undefined, false]), 'refused')
  failing = null
  title = 'Allowed'
  assert.deepEqual(await told(), each([200, 'Allowed', now, false]), 'none of it kept past the refusal')
})

test('a page of issues kept is read again behind its readers only where its repository\'s stamp moved since it was read whole, or an hour on; one of pull requests, their checks with them, each time', async t => {
  let issueAt = '2026-10-19T00:00:00Z'
  const asked = mockGraphql(t, ({ query }) => query.includes('pushedAt') ? stampAnswer({ issues: { totalCount: 9, nodes: [{ updatedAt: issueAt }] } }) : listing('Kept'))
  const request = await fixture(t)
  const count = () => [asked.filter(({ query }) => query.includes('pushedAt')).length, asked.filter(({ query }) => !query.includes('pushedAt')).length]
  let now = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now })
  const later = async (minutes, kind = 'issues') => {
    t.mock.timers.setTime(now += minutes * 60_000)
    const answer = await request({ repoId: '1', kind })
    await request.settled()
    return answer
  }
  await later(0)
  assert.deepEqual(count(), [0, 1], 'read the first time, none\'s stamp asked')
  await later(3)
  assert.deepEqual(count(), [1, 2], 'no longer fresh: read whole once more, its stamp asked before it')
  await later(3)
  assert.deepEqual(count(), [2, 2], 'its stamp where it was: kept as read now')
  const touched = now
  assert.equal((await later(1)).body.readAt, touched, 'fresh again, as read when its stamp was asked')
  assert.deepEqual(count(), [2, 2])
  issueAt = '2026-10-19T01:00:00Z'
  await later(2)
  assert.deepEqual(count(), [3, 3], 'an issue updated since: read whole again')
  await later(3)
  assert.deepEqual(count(), [4, 3])
  await later(58)
  assert.deepEqual(count(), [5, 4], 'an hour on from when it was read whole, read whole again, its stamp where it was')
  // A page of pull requests, their checks moving none of the stamp, read again each time, none asked.
  await later(0, 'pulls')
  await later(3, 'pulls')
  assert.deepEqual(count(), [5, 6])
})

test('a page read whole by another instance as this one refreshes it is neither taken for the older one held nor written over by it', async t => {
  let issueAt = '2026-10-19T00:00:00Z', title = 'Kept'
  // GitHub's answer to the next stamp asked, told late where `slow` is.
  let slow = null
  const asked = mockGraphql(t, ({ query }) => {
    if (!query.includes('pushedAt')) return listing(title)
    const [told, late] = [stampAnswer({ issues: { totalCount: 9, nodes: [{ updatedAt: issueAt }] } }), slow]
    slow = null
    return late ? late.promise.then(() => told) : told
  })
  const request = await fixture(t)
  const other = await another(request)
  let now = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now })
  const later = minutes => { t.mock.timers.setTime(now += minutes * 60_000) }
  const query = { repoId: '1', kind: 'issues' }
  const titled = async options => { const { body } = await request(query, options); return body.items[0].title }
  const { createManagedRequestHandler: create } = await import('../server-managed/http.ts?another-instance')
  // Run as this instance comes to read the stamp kept with the page.
  let meanwhile = null
  const here = request.instance(create, { ...request.db, async getUpstreamCacheEntry(key) {
    const row = await request.db.getUpstreamCacheEntry(key), run = row?.includes('"read":') ? meanwhile : null
    if (!run) return row
    meanwhile = null
    await run()
    return request.db.getUpstreamCacheEntry(key)
  } })
  const refreshed = async () => { await titled({ as: other }); await request.settled() }
  await refreshed()
  later(3)
  await refreshed()
  // The other's between this one's reads of what is kept and of its stamp.
  later(3)
  title = 'Changed'
  issueAt = '2026-10-19T01:00:00Z'
  meanwhile = refreshed
  assert.equal(await titled({ by: here }), 'Kept')
  await request.settled()
  assert.equal(meanwhile, null)
  assert.equal(await titled(), 'Changed')
  later(3)
  await refreshed()
  assert.equal(await titled(), 'Changed')
  // The other's as GitHub is slow to tell this one the stamp there was.
  later(3)
  const before = asked.length, late = slow = Promise.withResolvers()
  assert.equal(await titled({ by: here }), 'Changed')
  while (asked.length === before) await setImmediate()
  title = 'Changed again'
  issueAt = '2026-10-19T02:00:00Z'
  later(0.1)
  const reading = request.settled()
  await refreshed()
  later(0.1)
  late.resolve()
  await reading
  assert.equal(await titled(), 'Changed again')
})

test('branches another instance asked afresh for before a push, told it after this one read those pushed, are read again', async t => {
  const [kept, pushed] = ['a', 'b'].map(char => char.repeat(40))
  let tip = kept
  // GitHub's answer to the next read of the branches, told late where `slow` is.
  let slow = null
  const asked = mockGraphql(t, ({ query, variables }) => {
    const none = { totalCount: 0, nodes: [] }, target = { oid: tip, committedDate: '2026-10-19T00:00:00Z' }
    if (query.includes('pushedAt')) return stampAnswer({ pushedAt: tip })
    if (query.includes('history(first')) {
      return { data: { repository: answerEach(variables, 'b', oid => ({ history: { nodes: [{ oid, message: 'Work', additions: 1, deletions: 0, parents: { nodes: [] } }] } })) } }
    }
    const told = { data: { repository: { defaultBranchRef: { name: 'main', target }, branches: { nodes: [{ name: 'main', target }] }, tags: none, pullRequests: none } } }
    const late = query.includes('branches: refs') ? slow : null
    if (!late) return told
    slow = null
    return late.promise.then(() => told)
  })
  const request = await fixture(t)
  const other = await another(request)
  let now = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now })
  const later = minutes => { t.mock.timers.setTime(now += minutes * 60_000) }
  const told = async (options, query = {}) => { const { body } = await request({ repoId: '1', all: 'true', ...query }, { path: 'history', ...options }); return body.branches[0].sha }
  const refreshed = async () => { await told(); await request.settled() }
  const { createManagedRequestHandler: create } = await import('../server-managed/http.ts?another-instance')
  await refreshed()
  later(3)
  await refreshed()
  later(3)
  const before = asked.length, late = slow = Promise.withResolvers()
  const reading = told({ by: request.instance(create), as: other }, { fresh: 'true' })
  while (!asked.slice(before).some(({ query }) => query.includes('branches: refs'))) await setImmediate()
  // The request itself, tracked too, waited for apart.
  const settled = request.settled()
  later(0.01)
  tip = pushed
  await refreshed()
  assert.equal(await told(), pushed)
  later(0.1)
  late.resolve()
  assert.equal(await reading, kept)
  await settled
  later(3)
  await refreshed()
  assert.equal(await told(), pushed)
})

test('a page none kept asked for by several readers at once is read once, with the first one\'s token, each answered by that read; once it is, the next asks again', async t => {
  const held = Promise.withResolvers()
  const asked = mockGraphql(t, () => held.promise.then(() => listing('Shared')))
  const request = await fixture(t)
  const other = await another(request)
  const answers = Promise.all([request({ repoId: '1', kind: 'issues' }), request({ repoId: '1', kind: 'issues' }, { as: other }), request({ repoId: '1', kind: 'pulls' })])
  while (asked.length < 2) await setImmediate()
  for (let turn = 0; turn < 50; turn++) await setImmediate()
  assert.equal(asked.length, 2, 'the issues read once, the pull requests their own')
  assert.ok(asked.every(({ auth }) => auth === 'Bearer login-token'))
  held.resolve()
  const [first, second] = await answers
  assert.deepEqual([first.body.items[0].title, second.body.items[0].title, first.body.readAt], ['Shared', 'Shared', second.body.readAt])
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 25 * 60 * 60_000 })
  await request({ repoId: '1', kind: 'issues' })
  await request.settled()
  assert.equal(asked.length, 4, 'a day on, its stamp and the page asked again behind it')
})

// The issues, kept three minutes ago as titled 'Kept', now 'Changed', GitHub's
// answer waiting on what `gate` holds, `stamped` for the repository's stamp and
// `held` for all else: `list` as first asked for, `again` as asked for again,
// `reads` how often GitHub was asked for them, by whose token.
async function keptIssues(t, limited = () => null) {
  let title = 'Kept'
  const gate = { held: null, stamped: null }
  const asked = mockGraphql(t, async ({ query }) => {
    if (query.includes('pushedAt')) {
      await gate.stamped?.promise
      return stampAnswer({ issues: { totalCount: 9, nodes: [{ updatedAt: title }] } })
    }
    await gate.held?.promise
    return limited() ?? listing(title)
  })
  const request = await fixture(t)
  const other = await another(request)
  const list = { repoId: '1', kind: 'issues' }
  const readAt = Date.now()
  mockWaits(t, readAt)
  await request(list)
  title = 'Changed'
  t.mock.timers.setTime(readAt + 3 * 60_000)
  return { request, other, list, again: { ...list, again: '1' }, readAt, gate, asked, reads: () => asked.filter(({ query }) => !query.includes('pushedAt')).map(({ auth }) => auth) }
}
const turns = async () => { for (let turn = 0; turn < 50; turn++) await setImmediate() }
const titleOf = ({ body }) => [body.items?.[0].title ?? body.error, body.stale]

test('a list asked for again is answered once it is read, every one waiting by the one read; after five seconds, as kept', async t => {
  const { request, other, list, again, readAt, gate, reads } = await keptIssues(t)
  gate.held = Promise.withResolvers()
  let answered = 0
  const waiting = [request(again), request(again, { as: other })].map(async answer => { const told = await answer; answered++; return told })
  await turns()
  assert.deepEqual(titleOf(await request(list)), ['Kept', readAt], 'asked for first, at once')
  await turns()
  assert.deepEqual([answered, reads().length], [0, 2])
  gate.held.resolve()
  assert.deepEqual((await Promise.all(waiting)).map(titleOf), [['Changed', undefined], ['Changed', undefined]])
  assert.equal(reads().length, 2)
  await request.settled()
  const changedAt = Date.now()
  t.mock.timers.setTime(changedAt + 61 * 60_000)
  gate.held = Promise.withResolvers()
  const late = request(again)
  await turns()
  t.mock.timers.tick(5000)
  assert.deepEqual(titleOf(await late), ['Changed', changedAt])
  gate.held.resolve()
  await request.settled()
  assert.deepEqual(titleOf(await request(again)), ['Changed', undefined])
  assert.equal(reads().length, 3)
})

for (const kind of ['issues', 'pulls']) {
  test(`${kind} their reader comes back to are told at once, read again behind where kept over ten seconds, for one asking again to wait for; a later page then read first`, async t => {
    let held = null, title = 'Kept'
    const asked = mockGraphql(t, async ({ query }) => {
      if (query.includes('pushedAt')) return stampAnswer({ issues: { totalCount: 9, nodes: [{ updatedAt: title }] } })
      await held?.promise
      return listing(title)
    })
    const request = await fixture(t)
    const list = { repoId: '1', kind }
    const later = { ...list, after: cursor }
    const readAt = Date.now()
    mockWaits(t, readAt)
    for (const query of [list, later]) assert.deepEqual(titleOf(await request(query)), ['Kept', undefined])
    await request.settled()
    title = 'Changed'
    const before = asked.length
    t.mock.timers.setTime(readAt + 9000)
    for (const query of [list, later]) assert.deepEqual(titleOf(await request({ ...query, renew: '1' })), ['Kept', undefined])
    assert.equal(asked.length, before, 'read lately')
    t.mock.timers.setTime(readAt + 15_000)
    held = Promise.withResolvers()
    assert.deepEqual([titleOf(await request(list)), asked.length], [['Kept', undefined], before], 'as ever for one who opens them')
    assert.deepEqual(titleOf(await request({ ...list, renew: '1' })), ['Kept', readAt])
    let answered = false
    const waiting = request({ ...list, again: '1' }).then(answer => { answered = true; return answer })
    await turns()
    assert.equal(answered, false)
    held.resolve()
    assert.deepEqual(titleOf(await waiting), ['Changed', undefined])
    assert.deepEqual(titleOf(await request({ ...later, renew: '1' })), ['Changed', undefined])
    await request.settled()
    assert.equal(asked.filter(({ query }) => !query.includes('pushedAt')).length, 4)
  })
}

test('one waiting for a list who may no longer read it is told so, however that ends: five seconds gone by, found unchanged, or read', async t => {
  const { request, other, again, gate } = await keptIssues(t)
  for (const [held, minutes, ends] of [['held', 0, () => t.mock.timers.tick(5000)], ['stamped', 3, () => gate.stamped.resolve()], ['held', 61, () => gate.held.resolve()]]) {
    t.mock.timers.setTime(Date.now() + minutes * 60_000)
    gate[held] = Promise.withResolvers()
    assert.deepEqual(await deniedMeanwhile(request, other, [again], ends), [{ status: 403, body: { error: 'forbidden' } }], `${held}, ${minutes} minutes on`)
    gate[held].resolve()
    await request.settled()
  }
})

test('what GitHub refuses as a list is waited for is told, then kept no longer', async t => {
  let refused = null
  const { request, list, again } = await keptIssues(t, () => refused)
  t.mock.method(console, 'warn', () => {})
  refused = { data: null, errors: [{ type: 'FORBIDDEN' }] }
  assert.deepEqual(titleOf(await request(again)), ['github-status-403', undefined])
  await request.settled()
  assert.deepEqual(titleOf(await request(list)), ['github-status-403', undefined])
})

test('a list GitHub fails as it is waited for is told as kept, to be asked for again', async t => {
  let failing = null
  const { request, again, readAt } = await keptIssues(t, () => failing)
  t.mock.method(console, 'warn', () => {})
  failing = TIMED_OUT
  assert.deepEqual(titleOf(await request(again)), ['Kept', readAt])
  failing = null
  assert.deepEqual(titleOf(await request(again)), ['Changed', undefined])
})

test('while GitHub has a reader\'s token wait, what is kept is told at once and nothing read of it again; another\'s reads on, and so does theirs once it may', async t => {
  let limit = null
  const { request, other, list, again, readAt, asked } = await keptIssues(t, () => limit)
  t.mock.method(console, 'warn', () => {})
  limit = Response.json({ message: 'You have exceeded a secondary rate limit' }, { status: 403, headers: { 'retry-after': '120' } })
  assert.deepEqual(titleOf(await request(again)), ['Kept', readAt])
  limit = null
  const before = asked.length
  for (const query of [again, list, again]) assert.deepEqual(titleOf(await request(query)), ['Kept', readAt])
  assert.equal(asked.length, before, 'its stamp not asked either')
  // A list none keeps is read all the same.
  assert.equal(titleOf(await request({ ...again, state: 'closed' }))[0], 'Changed')
  t.mock.timers.setTime(Date.now() + 119_000)
  assert.deepEqual(titleOf(await request(again)), ['Kept', readAt])
  t.mock.timers.setTime(Date.now() + 2000)
  assert.deepEqual(titleOf(await request(again)), ['Changed', undefined])
  // Another's meanwhile.
  t.mock.timers.setTime(Date.now() + 61 * 60_000)
  limit = Response.json({ message: 'You have exceeded a secondary rate limit' }, { status: 403, headers: { 'retry-after': '120' } })
  assert.notEqual((await request(again)).body.stale, undefined)
  limit = null
  assert.deepEqual(titleOf(await request(again, { as: other })), ['Changed', undefined])
  assert.equal(asked.at(-1).auth, 'Bearer other-token')
})

test('what is asked for again, waiting for GitHub, holds no database connection; first asked for, one', async t => {
  const { request } = await keptIssues(t)
  let leases = 0
  request.db.withRequest = work => { leases++; return work() }
  for (const [path, query] of [['issues', { kind: 'issues' }], ['issues', { kind: 'pulls' }], ['agents', { part: 'branches' }], ['pulse', {}], ['pulse/items', { from: '2026-10-01' }], ['history', { all: 'true' }]]) {
    leases = 0
    await request({ repoId: '1', ...query }, { path })
    assert.equal(leases, 1, path)
    await request({ repoId: '1', ...query, again: '1' }, { path })
    await request({ again: '1', repoId: '1', ...query }, { path })
    assert.equal(leases, 1, path)
    await request({ repoId: '1', ...query, again: '10' }, { path })
    assert.equal(leases, 2, path)
  }
})

test('an item is one issue or pull request as its popup shows it: as its tile, with its description\'s Markdown and what it closes or what closes it', async t => {
  const common = { createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-02T00:00:00Z', closedAt: '2026-10-02T00:00:00Z', comments: { totalCount: 2 }, labels: labels('bug') }
  const items = {
    7: { __typename: 'PullRequest', ...common, number: 7, title: 'Fix the chips', pullState: 'MERGED', isDraft: false, mergedAt: '2026-10-02T00:00:00Z', reviewDecision: 'APPROVED',
      additions: 30, deletions: 4, headRefName: 'claude/fix-chips', baseRefName: 'main', body: '\n \n    npm test\n\nFixes #3.\n\nhttps://claude.ai/code/session_X  \n', changedFiles: 2,
      commits: { totalCount: 4, nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] }, mergedBy: { login: 'ada', databaseId: 5 }, author: { login: 'grace', databaseId: 6 },
      closingIssuesReferences: { nodes: [{ number: 3, title: 'Chips unreadable', issueState: 'CLOSED', stateReason: 'COMPLETED' }, null] },
      headRefOid: 'c'.repeat(40), latestReviews: { nodes: [{ author: { login: 'ada', databaseId: 5 }, state: 'APPROVED', submittedAt: '2026-10-02T00:00:00Z', commit: { oid: 'c'.repeat(40) } }] },
      reviewThreads: { totalCount: 1, nodes: [{ isResolved: false, isOutdated: false, path: 'ui/chips.js', line: 3,
        comments: { nodes: [{ author: { login: 'ada', databaseId: 5 }, body: 'Darker?', url: 'https://github.com/org/repo/pull/7#discussion_r1' }] } }] } },
    3: { __typename: 'Issue', ...common, number: 3, title: 'Chips unreadable', issueState: 'CLOSED', stateReason: 'COMPLETED', body: 'x'.repeat(30_000), author: null,
      closedByPullRequestsReferences: { totalCount: 12, nodes: [{ number: 7, title: 'Fix the chips', pullState: 'MERGED', isDraft: false }, { number: 'x' }] } },
  }
  const asked = mockGraphql(t, ({ variables }) => ({ data: { repository: { item: items[variables.number] ?? null } } }))
  const request = await fixture(t)
  const item = number => request({ repoId: '1', number }, { path: 'item' })
  const before = Date.now()
  const { status, body: { readAt, ...body } } = await item('7')
  assert.equal(status, 200)
  assert.ok(readAt >= before && readAt <= Date.now(), 'when it was read from GitHub')
  assert.deepEqual(body, { kind: 'pulls', number: 7, title: 'Fix the chips', author: 'grace', authorId: 6, createdAt: Date.parse(common.createdAt), updatedAt: Date.parse(common.updatedAt),
    closedAt: Date.parse(common.closedAt), comments: 2, labels: [{ name: 'bug', color: 'd73a4a' }], moreLabels: 1, state: 'merged', draft: false,
    mergedAt: Date.parse('2026-10-02T00:00:00Z'), review: 'approved', checks: 'success', additions: 30, deletions: 4, head: 'claude/fix-chips', base: 'main',
    body: '    npm test\n\nFixes #3.\n\nhttps://claude.ai/code/session_X', bodyShortened: false, moreLinked: 0, closes: [{ number: 3, title: 'Chips unreadable', state: 'closed', reason: 'completed' }],
    commits: 4, files: 2, mergedBy: 'ada', mergedById: 5, reviews: { head: 'c'.repeat(40), codex: null,
      reviewers: [{ login: 'ada', id: 5, state: 'approved', requested: false, commit: 'c'.repeat(40), at: Date.parse('2026-10-02T00:00:00Z') }], moreReviews: 0, moreRequests: 0,
      threads: { open: 1, resolved: 0, more: false, severity: null,
        list: [{ severity: null, title: 'Darker?', path: 'ui/chips.js', line: 3, outdated: false, author: 'ada', authorId: 5, url: 'https://github.com/org/repo/pull/7#discussion_r1' }] } },
    users: {} })
  const issue = await item('3')
  // A description too long shortened, and the linked past those named counted, each said so.
  assert.deepEqual([issue.body.kind, issue.body.state, issue.body.reason, issue.body.body.length, issue.body.bodyShortened, issue.body.closedBy, issue.body.moreLinked],
    ['issues', 'closed', 'completed', 20_000, true, [{ number: 7, title: 'Fix the chips', state: 'merged', draft: false }], 11])
  assert.deepEqual(asked[0].variables, { owner: 'org', name: 'repo', number: 7 })
  // Each type's state named apart, as GitHub's GraphQL requires of an issue's and a pull request's.
  assert.match(asked[0].query, /issueState: state[^]*pullState: state/u)
  assert.match(asked[0].query, /reviewThreads\(last: 100\) \{ totalCount nodes \{ isResolved isOutdated path line originalLine/u, 'its threads, each where it is')
  assert.deepEqual(await item('9'), { status: 404, body: { error: 'github-not-found' } })
  for (const number of ['0', '-1', '1.5', 'x', '', '2147483648']) assert.equal((await item(number)).status, 400, number)
})

test('a kept page GitHub refuses to read again is no longer kept: the next to ask is refused as GitHub refused it', async t => {
  let refused = false
  const asked = mockGraphql(t, () => refused ? { data: null, errors: [{ type: 'FORBIDDEN', path: ['repository', 'page'], message: 'Resource not accessible by integration' }] }
    : listing('Kept'))
  const request = await fixture(t)
  assert.equal((await request({ repoId: '1', kind: 'issues' })).status, 200)
  // The App's Issues permission withdrawn: kept, it is answered once more as it is read again, refused.
  refused = true
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 3 * 60_000 })
  assert.equal((await request({ repoId: '1', kind: 'issues' })).body.items[0].title, 'Kept')
  await request.settled()
  assert.equal(asked.filter(({ query }) => !query.includes('pushedAt')).length, 2, 'read again behind it, its repository\'s stamp asked first')
  assert.deepEqual(await request({ repoId: '1', kind: 'issues' }), { status: 502, body: { error: 'github-status-403' } })
  // Read again once GitHub allows it, it is kept again.
  refused = false
  t.mock.timers.setTime(Date.now() + 60_000)
  assert.equal((await request({ repoId: '1', kind: 'issues' })).status, 200)
})
