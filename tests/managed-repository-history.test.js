import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { COAUTHORS_READ, coauthorsOf } from '../server-managed/commit-coauthors.ts'
import { GithubApiError } from '../server-managed/github-errors.ts'
import { historyPageStore, historySquashStore, repositoryViewStore } from '../server-managed/npm-kept.ts'
import { HISTORY_GLUED, historyFrom, inBatches, repositoryAllHeads, repositoryHistory } from '../server-managed/repository-history.ts'
import { PULSE_YEAR_VERSION } from '../server-managed/repository-pulse.ts'
import { squashedPulls } from '../server-managed/repository-squashes.ts'
import { keptPages } from './_managed-kept.js'
import { config, mockGithub, userTokens } from './_managed-repository.js'
import { TIMED_OUT, answerEach, askedOf, stampAnswer } from './_managed-repository-graphql.js'
import { appUser, deniedMeanwhile, mockWaits, repositoryRoute } from './_managed-repository-routes.js'
import { signIn } from './_managed-server.js'

const [a, b, c, d] = ['a', 'b', 'c', 'd'].map(char => char.repeat(40))

// A REST list-commits item, as GitHub answers one.
const restCommit = (sha, parents, message, login = 'octo') => ({
  sha, parents: parents.map(parent => ({ sha: parent })), author: login ? { login, id: 2 } : null,
  commit: { message, author: { name: `${login ?? 'someone'} name`, date: '2026-10-01T00:00:00Z' }, committer: { date: '2026-10-02T10:00:00Z' } },
})

// What GitHub's GraphQL API answers the history: a commit; a page of one;
// and a page of its branches and tags, `tip` its default branch's, `main`,
// where it ended told of the last page too; and of `branches`, by name, the
// `size` after the cursor `after`.
const node = (oid, parents, message, more = {}) => ({ oid, message, committedDate: '2026-10-01T00:00:00Z', author: null, parents: { nodes: parents.map(parent => ({ oid: parent })) }, ...more })
const page = (nodes, hasNextPage = false) => ({ history: { pageInfo: { hasNextPage }, nodes } })
const branch = (name, oid, committedDate = null) => ({ name, target: { oid, committedDate } })
const refsPage = (tip, { main = 'main', at = '2026-10-01T00:00:00Z', branches = [], next = null, tags = [] } = {}) => ({ defaultBranchRef: branch(main, tip, at),
  branches: { pageInfo: { hasNextPage: next !== null, endCursor: next ?? branches.at(-1)?.name ?? null }, nodes: branches }, tags: { nodes: tags } })
const refsAfter = (after, size, tip, { branches, ...more }) => {
  const listed = branches.filter(({ name }) => after === null || name > after), shown = listed.slice(0, size)
  return refsPage(tip, { branches: shown, next: listed.length > size ? shown.at(-1).name : null, ...more })
}
// Its answer to each query, by the variables asked: `refs`, the default branch's
// commit alone (`head`), the pull requests that brought commits (`brought`),
// one's own commits (`pull`), those `open`, else a page from each commit (`history`).
const BROUGHT = 'associatedPullRequests', HEAD = 'defaultBranchRef { target { oid } }', OPEN = 'pullRequests(states: OPEN'
const graphqlOf = ({ refs, head, brought, pull, open = () => ({ pullRequests: { nodes: [] } }), history }) => ({ query, variables }) => {
  const answer = query.includes('refs/heads/') ? refs : query.includes(HEAD) ? head : query.includes(BROUGHT) ? brought : query.includes('pullRequest(number') ? pull : query.includes(OPEN) ? open : history
  return { data: { repository: answer?.(variables) ?? {} } }
}

// A pull request of `commits`, its head the last.
const pullOf = commits => ({ headRefOid: commits.at(-1).oid, commits: { totalCount: commits.length, nodes: commits.map(commit => ({ commit })) } })

const queries = (asked, part) => asked.filter(entry => entry.path === '/graphql' && entry.body.query.includes(part))
// The GraphQL queries reading the history itself, not the pull requests
// squashed into it nor those open.
const historyQueries = asked => queries(asked, '').filter(entry => !/pullRequest|PullRequests/u.test(entry.body.query))
const pullQueries = asked => queries(asked, '').filter(entry => /pullRequest|PullRequests/u.test(entry.body.query))

// GitHub, as the reader and the history read it: `asked` the requests made.
function github(t, { graphql = () => null, full = false } = {}) {
  const asked = []
  const rest = {
    '/commits/heads%2Fmain': { sha: a },
    '/commits': full ? Array.from({ length: 100 }, (_, index) => restCommit(index.toString(16).padStart(40, '0'), [], `Work ${index}`))
      : [restCommit(a, [b, c], 'Merge feature\n\nLonger body'), restCommit(b, [d], 'Main work', null), restCommit('short', [], 'not a commit')],
    '/branches': [{ name: 'main', commit: { sha: a } }, { name: 'feature', commit: { sha: c } }, { name: 'odd', commit: {} }],
    '/tags': [{ name: 'v1', commit: { sha: d } }],
  }
  mockGithub(t, ({ pathname: path, searchParams }, options, body) => {
    asked.push({ path, query: Object.fromEntries(searchParams), method: options.method ?? 'GET', auth: options.headers?.authorization ?? null, body })
    return path === '/graphql' ? graphql(body) : rest[path.slice('/repos/org/repo'.length)]
  })
  return asked
}

// What every branch opens with, where kept in one row.
const keptWhole = request => repositoryViewStore(request.db).read(`1\0glued\0${COAUTHORS_READ}`)

// Its reader signed in as long as the tests move on.
const fixture = (t, options) => repositoryRoute(t, 'history', { config: { ...config, sessionTtlMs: 86_400_000 }, ...options })

test('open pull heads start alongside history and their failure does not discard the history', async t => {
  const request = await fixture(t, { tokens: userTokens })
  const gate = Promise.withResolvers()
  const asked = []
  mockGithub(t, async ({ pathname }, _, body) => {
    if (pathname !== '/graphql') return null
    asked.push(body.query)
    if (body.query.includes(OPEN)) return Response.json({}, { status: 503 })
    await gate.promise
    return { data: { repository: { ...refsPage(a), defaultBranchRef: null } } }
  })
  const reading = request({ repoId: '1', all: 'true' })
  await setImmediate()
  const startedTogether = asked.some(query => query.includes(OPEN)) && asked.some(query => query.includes('refs/heads/'))
  gate.resolve()
  const answer = await reading
  assert.equal(startedTogether, true, 'open pulls do not wait for commit history to finish')
  assert.equal(answer.status, 200)
  assert.deepEqual(answer.body.commits, [])
})

test('a failed history waits for its independent pull read before releasing the request', async t => {
  const request = await fixture(t, { tokens: userTokens })
  const gate = Promise.withResolvers()
  let finished = false, pullStarted = false
  mockGithub(t, async ({ pathname }, _, body) => {
    if (pathname !== '/graphql') return null
    if (!body.query.includes(OPEN)) return Response.json({}, { status: 503 })
    pullStarted = true
    await gate.promise
    return { data: { repository: { pullRequests: { nodes: [] } } } }
  })
  const reading = request({ repoId: '1', all: 'true' }).finally(() => { finished = true })
  await setImmediate()
  const retained = pullStarted && !finished
  gate.resolve()
  assert.equal((await reading).status, 502)
  assert.equal(retained, true, 'the database lease outlives the parallel cache write')
})

test('a revision\'s history reads a page of its commits, each with its parents, subject, author and time, and the branches and tags naming commits', async t => {
  const request = await fixture(t)
  const asked = github(t)
  const { status, body } = await request({ repoId: '1', ref: 'heads/main' })
  assert.equal(status, 200)
  // Its commits' parents not listed, c and d, are where it reads on.
  assert.deepEqual(body, {
    commit: a, path: '', page: 1, more: true,
    commits: [
      { sha: a, parents: [b, c], subject: 'Merge feature', authorName: 'octo name', authorLogin: 'octo', authorId: 2, coauthors: [], committedAt: Date.parse('2026-10-02T10:00:00Z') },
      { sha: b, parents: [d], subject: 'Main work', authorName: 'someone name', authorLogin: null, authorId: null, coauthors: [], committedAt: Date.parse('2026-10-02T10:00:00Z') },
    ],
    branches: [{ name: 'main', sha: a }, { name: 'feature', sha: c }], tags: [{ name: 'v1', sha: d }],
    users: {},
  })
  assert.deepEqual(asked.find(entry => entry.path === '/repos/org/repo/commits').query, { sha: a, per_page: '100', page: '1' })
  // A later page has no branches and tags to read again.
  const later = await request({ repoId: '1', ref: a, page: '2' })
  assert.equal(later.body.page, 2)
  assert.equal(later.body.branches, undefined)
  assert.deepEqual(asked.findLast(entry => entry.path === '/repos/org/repo/commits').query, { sha: a, per_page: '100', page: '2' })
  // On from the commits the client names, a page from each.
  const on = await request({ repoId: '1', ref: a, page: '2', from: `${c},${d}` })
  assert.deepEqual([on.body.page, on.body.more], [2, true])
  assert.deepEqual(asked.filter(entry => entry.path === '/repos/org/repo/commits').slice(-2).map(entry => entry.query.sha).toSorted(), [c, d])
})

test('a commit by a user of the app names them as the app does, by their account\'s id', async t => {
  const request = await fixture(t)
  github(t)
  const { body } = await request({ repoId: '1', ref: 'heads/main' })
  assert.deepEqual(body.users, {}, 'octo is no user of the app')
  // One signed in as octo since renamed: another account's now.
  await appUser(request.db, 3, 'octo', 'Former Octo')
  assert.deepEqual((await request({ repoId: '1', ref: 'heads/main' })).body.users, {}, 'not by the login GitHub names another account by')
  const octo = await appUser(request.db, 2, 'Octo-Cat', 'Octo Cat')
  assert.deepEqual((await request({ repoId: '1', ref: 'heads/main' })).body.users, { octo: { id: octo.userId, login: 'Octo-Cat', name: 'Octo Cat' } },
    'by the account, whatever login they last signed in with')
})

test('with a token, a revision\'s commits are named by every branch All branches reads and the latest tags, not GitHub\'s first page of each by name', async t => {
  const graphql = graphqlOf({
    refs: ({ after }) => refsPage(a, after === null ? { branches: [branch('main', a)], next: 'p1', tags: [{ name: 'v2', target: { __typename: 'Commit', oid: b } }] }
      : { branches: [branch('zz-past-the-first-hundred', c)] }),
    history: () => ({ b0: page([node(a, [], 'Work', { author: { name: 'Ada', user: null } })]) }),
  })
  const request = await fixture(t, { tokens: userTokens })
  const asked = github(t, { graphql })
  const { body } = await request({ repoId: '1', ref: 'heads/main' })
  assert.deepEqual([body.branches, body.tags], [[{ name: 'main', sha: a }, { name: 'zz-past-the-first-hundred', sha: c }], [{ name: 'v2', sha: b }]])
  assert.equal(asked.some(entry => entry.path === '/repos/org/repo/branches' || entry.path === '/repos/org/repo/tags'), false)
})

test('an author by GitHub\'s older no-reply address, naming no id, is the account of its login, as GitHub links it, looked up once a read', async t => {
  const actor = (name, login) => ({ name, email: `${login}@users.noreply.github.com`, user: null })
  const repository = graphqlOf({ refs: () => refsPage(a), history: () => ({ b0: page([
    node(a, [b], 'Work\n\nCo-authored-by: Grace <grace@users.noreply.github.com>', { author: actor('Neo', 'Any-Login'), authors: { nodes: [actor('Neo', 'Any-Login'), actor('Grace', 'grace')] } }),
    node(b, [], 'Older', { author: actor('Gone', 'gone') }),
  ]) }) })
  const graphql = body => body.query.includes('user(login:')
    ? { data: { u0: body.variables.l0 === 'any-login' ? { login: 'any-login', databaseId: 274065190 } : null, u1: { login: 'Grace', databaseId: 12 }, u2: null },
      errors: [{ type: 'NOT_FOUND', path: ['u2'], message: 'Could not resolve to a User with the login of \'gone\'.' }] }
    : repository(body)
  const request = await fixture(t, { tokens: userTokens })
  const asked = github(t, { graphql })
  const { body } = await request({ repoId: '1', ref: 'heads/main' })
  assert.deepEqual(body.commits.map(commit => [commit.authorLogin, commit.authorId, commit.coauthors]), [
    ['any-login', 274065190, [{ name: 'Grace', login: 'Grace', id: 12 }]],
    [null, null, []],
  ], 'one GitHub no longer knows, no one\'s')
  assert.deepEqual(body.users, { 'any-login': { agent: 'neo' } }, 'Neo\'s account, by its id')
  assert.deepEqual(queries(asked, 'user(login:').map(entry => entry.body.variables),
    [{ l0: 'any-login', l1: 'grace', l2: 'gone' }], 'each login once, whatever its case')
})

test('a directory\'s history, as GitHub\'s REST API lists it, names a co-author by the older no-reply address the account of its login, with a token alone', async () => {
  const items = [{ sha: a, parents: [], author: { login: 'any-login[bot]', id: 268952163 },
    commit: { message: 'Work\n\nCo-authored-by: any-login <any-login@users.noreply.github.com>', author: { name: 'any-login[bot]', email: '268952163+any-login[bot]@users.noreply.github.com' } } }]
  const asked = []
  const fetchImpl = url => {
    asked.push(String(url))
    return Promise.resolve(String(url).endsWith('/graphql') ? Response.json({ data: { u0: { login: 'any-login', databaseId: 274065190 } } }) : Response.json(items))
  }
  const [linked, anonymous] = [await repositoryHistory('org/repo', 'token', a, 'src', 1, fetchImpl), await repositoryHistory('org/repo', null, a, 'src', 1, fetchImpl)]
  assert.deepEqual([linked.commits[0].authorLogin, linked.commits[0].authorId, coauthorsOf(linked.commits[0])], ['any-login[bot]', 268952163, []], 'Neo, its author, once')
  assert.deepEqual(coauthorsOf(anonymous.commits[0]), [{ name: 'any-login', login: null, id: null }], 'without a token, unlooked-up')
  assert.equal(asked.filter(url => url.endsWith('/graphql')).length, 1)
})

test('a full page offers the next, but for the deepest page read', async t => {
  const request = await fixture(t)
  github(t, { full: true })
  assert.equal((await request({ repoId: '1', ref: a, page: '99' })).body.more, true)
  assert.equal((await request({ repoId: '1', ref: a, page: '100' })).body.more, false, 'page 101 is no page to read')
})

test('a directory\'s history lists the commits touching it, read only where the reader\'s grants reach all of it', async t => {
  const manager = await fixture(t, { role: 'manage' })
  const asked = github(t)
  assert.equal((await manager({ repoId: '1', ref: a, path: 'src/allowed' })).status, 200)
  assert.deepEqual(asked.find(entry => entry.path === '/repos/org/repo/commits').query, { sha: a, per_page: '100', page: '1', path: 'src/allowed' })
  for (const path of ['', 'src', 'src/other']) assert.deepEqual((await manager({ repoId: '1', ref: a, path })).body, { error: 'no-directory' }, path)
})

test('all branches reads the 25 most recently committed to, the default branch first, each commit once, a tag by the commit it tags, and with a token alone', async t => {
  // GitHub lists heads by name: 28 stale ones, the newest last; main, the
  // default branch, sorts past all those read.
  const stale = Array.from({ length: 28 }, (_, index) => branch(`aa-old-${index}`, d, '2020-01-01T00:00:00Z'))
  const tag = (oid, target = null) => ({ __typename: target ? 'Tag' : 'Commit', oid, target })
  const main = '2026-10-02T10:00:00Z', root = node(d, [], 'Root', { committedDate: '2020-01-01T00:00:00Z' })
  const refs = {
    null: refsPage(a, { at: main, branches: stale, next: 'p2', tags: [
      { name: 'v1', target: tag('e'.repeat(40), tag(d)) },
      // An annotated tag of an annotated tag; one of a tree, no commit.
      { name: 'v2', target: tag('1'.repeat(40), tag('2'.repeat(40), tag(c))) },
      { name: 'tree', target: tag('3'.repeat(40), { __typename: 'Tree', oid: '4'.repeat(40) }) },
      { name: 'light', target: tag(c) },
    ] }),
    p2: refsPage(a, { at: main, branches: [branch('feature', c, '2026-10-01T12:00:00Z')] }),
  }
  const histories = {
    b0: page([
      node(a, [b, c], 'Merge feature', { committedDate: main, author: { name: 'Octo', user: { login: 'octo', databaseId: 2 } } }),
      // A GitHub App's bot's, named no user, by its noreply address.
      node(b, [d], 'Main work', { committedDate: '2026-10-01T10:00:00Z', author: { name: 'dependabot[bot]', email: '49699333+dependabot[bot]@users.noreply.github.com', user: null } }),
    ]),
    b1: page([
      // Neo's, by its account's id, whatever its login, its fingerprint too.
      node(c, [d], 'Feature\n\n🤖 Generated with [Neo](https://neo.example)', { committedDate: '2026-10-01T12:00:00Z',
        author: { name: 'any-login[bot]', email: '274065190+any-login[bot]@users.noreply.github.com', user: null } }),
      root,
    ], true),
    b2: page([root]),
  }
  // Each commit's lines, as GitHub's GraphQL API tells them.
  for (const { history } of Object.values(histories)) for (const commit of history.nodes) Object.assign(commit, { additions: 1, deletions: 0 })
  const graphql = graphqlOf({ refs: ({ after }) => refs[after], history: () => histories })
  const request = await fixture(t, { tokens: userTokens })
  const asked = github(t, { graphql })
  const { status, body } = await request({ repoId: '1', all: 'true' })
  assert.equal(status, 200)
  assert.deepEqual(body.commits.map(commit => commit.sha), [a, b, c, d])
  assert.deepEqual(body.commits.map(commit => [commit.authorLogin, commit.authorId]), [['octo', 2], ['dependabot[bot]', 49699333], ['any-login[bot]', 274065190], [null, null]])
  assert.deepEqual(body.users, { 'dependabot[bot]': { agent: 'dependabot' }, 'any-login[bot]': { agent: 'neo' } }, 'an agent as the app draws it')
  assert.deepEqual(body.commits[2].coauthors, [], 'Neo its author, its fingerprint no one beside it')
  assert.deepEqual(body.branches.map(({ name }) => name), [...stale.map(ref => ref.name), 'feature', 'main'], 'every branch naming a commit listed')
  assert.deepEqual(body.tags, [{ name: 'v1', sha: d }, { name: 'v2', sha: c }, { name: 'light', sha: c }])
  assert.equal(body.defaultBranch, 'main')
  assert.equal(body.more, true, 'branches and older commits left out')
  assert.ok(queries(asked, '').every(query => query.method === 'POST' && query.auth === 'Bearer login-token'))
  const read = historyQueries(asked)
  assert.deepEqual(read.map(query => query.body.variables), [
    { owner: 'org', name: 'repo', after: null, tags: 100, first: true },
    { owner: 'org', name: 'repo', after: 'p2', tags: 100, first: false },
    // main, then the newest, feature, then 23 of the stale, all at one tip.
    { owner: 'org', name: 'repo', o0: a, o1: c, o2: d },
  ])
  assert.match(read[2].body.query, /b2: object\(oid: \$o2\) \{ \.\.\. on Commit \{ history\(first: 100\)/u)
  assert.match(read[2].body.query, /author \{ name email date user \{ login databaseId \} \}/u)
  // A tag's target, and those of as many as four annotated tags after it.
  assert.equal(read[0].body.query.match(/target \{ __typename oid/gu).length, 5)
  // Asked again: its branches kept a while, each tip's page kept for good, nothing of the history read of GitHub.
  assert.deepEqual((await request({ repoId: '1', all: 'true' })).body, body)
  assert.equal(historyQueries(asked).length, 3)
  // Asked afresh, as the client asks where they miss the commit it shows:
  // its branches read now, unless they were just read; its tips' pages kept.
  const { retryIn, ...soon } = (await request({ repoId: '1', all: 'true', fresh: 'true' })).body
  assert.deepEqual(soon, body)
  assert.equal(historyQueries(asked).length, 3, 'read too lately to read again')
  assert.ok(retryIn > 0 && retryIn <= 10_000, 'when they may be read again said')
  const later = Date.now() + 30_000
  t.mock.method(Date, 'now', () => later)
  // Asked so by two at once, read once, both answered by it.
  const both = await Promise.all([request({ repoId: '1', all: 'true', fresh: 'true' }), request({ repoId: '1', all: 'true', fresh: 'true' })])
  assert.deepEqual(both.map(answer => answer.body), [body, body])
  assert.deepEqual(historyQueries(asked).slice(3).map(query => query.body.variables.after), [null, 'p2'], 'its branches read again, once, alone')

  const anonymous = await fixture(t)
  assert.deepEqual(await anonymous({ repoId: '1', all: 'true' }), { status: 403, body: { error: 'github-token-required' } })
})

test('the pull requests squashed into the history come with it, each with its own commits and its head as merged; a rebase, a commit no pull request merged, none', async t => {
  const [squash, rebased2, rebased1, tidy, direct, p1, p2, r1, r2, t1, open] = ['5', '6', '4', '3', '7', '8', '9', 'e', '2', '1', 'f'].map(char => char.repeat(40))
  // main: a squash of #2; #3's two commits rebased onto it; #5's one commit
  // squashed, titled as that commit, as GitHub does by default; a commit
  // pushed to it, and the root. #2's branch reused since by #4, open.
  const by = (oid, parents, message) => node(oid, parents, message, { author: { name: 'Octo', date: '2026-10-01T00:00:00Z', user: { login: 'octo' } } })
  const history = [by(squash, [rebased2], 'Feature (#2)'), by(rebased2, [rebased1], 'Fix, part 2'), by(rebased1, [tidy], 'Fix, part 1'),
    by(tidy, [direct], 'Tidy up'), by(direct, [d], 'Direct'), by(d, [], 'Root')]
  const pullCommits = { 2: [by(p1, [d], 'Start'), by(p2, [p1], 'Finish')], 3: [by(r1, [d], 'Fix, part 1'), by(r2, [r1], 'Fix, part 2')], 5: [by(t1, [d], 'Tidy up')] }
  // The rebase's first commit was brought in by #3 too, its merge commit not.
  const merges = { [squash]: [2, squash], [rebased2]: [3, rebased2], [rebased1]: [3, rebased2], [tidy]: [5, tidy] }
  const histories = { [squash]: history, [open]: [by(open, [p2], 'Again'), ...pullCommits[2].toReversed(), history.at(-1)] }
  const graphql = graphqlOf({
    refs: () => refsPage(squash, { branches: [branch('main', squash, '2026-10-01T00:00:00Z'), branch('feature', open, '2026-10-02T00:00:00Z')] }),
    brought: variables => answerEach(variables, 'c', oid => ({ associatedPullRequests: { nodes: merges[oid] ? [{ number: merges[oid][0], mergeCommit: { oid: merges[oid][1] } }] : [] } })),
    pull: variables => answerEach(variables, 'p', number => pullOf(pullCommits[number]), 'n'),
    open: () => ({ pullRequests: { nodes: [{ number: 4, headRefOid: open }, { number: 'x', headRefOid: open }] } }),
    history: variables => answerEach(variables, 'b', oid => page(histories[oid] ?? [])),
  })
  const request = await fixture(t, { tokens: userTokens })
  const asked = github(t, { graphql })
  const { status, body } = await request({ repoId: '1', all: 'true' })
  assert.equal(status, 200)
  const shown = commit => ({ sha: commit.oid, parents: commit.parents.nodes.map(parent => parent.oid), subject: commit.message, authorName: 'Octo', authorLogin: 'octo', authorId: null,
    coauthors: [], committedAt: Date.parse(commit.committedDate) })
  assert.deepEqual(body.pulls, [{ merge: squash, number: 2, head: p2, commits: pullCommits[2].map(shown), more: false },
    { merge: tidy, number: 5, head: t1, commits: pullCommits[5].map(shown), more: false }], 'a rebase, its commits copied onto main, none; one commit squashed, its title its commit\'s, as it was')
  assert.deepEqual(body.openPulls, [{ number: 4, sha: open }])
  const looked = pullQueries(asked).length
  // Asked again: each commit's pull request kept, none looked up again.
  assert.deepEqual((await request({ repoId: '1', all: 'true' })).body, body)
  assert.equal(pullQueries(asked).length, looked)
  // A directory's history is drawn in a line: none looked up.
  await request({ repoId: '1', ref: 'heads/main', path: 'src/allowed' })
  assert.equal(pullQueries(asked).length, looked)
})

test('a rebase whose commits go on past those listed is told, and kept, once they are listed', async t => {
  const [rebased2, rebased1, r1, r2, root] = ['6', '4', 'e', '2', '1'].map(char => char.repeat(40))
  // #3's two commits rebased onto main, the first of them past the page read at first.
  let history = [node(rebased2, [rebased1], 'Fix, part 2')]
  const graphql = graphqlOf({
    refs: () => refsPage(rebased2),
    brought: variables => answerEach(variables, 'c', () => ({ associatedPullRequests: { nodes: [{ number: 3, mergeCommit: { oid: rebased2 } }] } })),
    pull: () => ({ p0: pullOf([node(r1, [root], 'Fix, part 1'), node(r2, [r1], 'Fix, part 2')]) }),
    history: () => ({ b0: page(history) }),
  })
  const request = await fixture(t, { tokens: userTokens })
  const asked = github(t, { graphql })
  const lookups = () => pullQueries(asked).length
  assert.equal((await request({ repoId: '1', all: 'true' })).body.pulls, undefined)
  const looked = lookups()
  const { body } = await request({ repoId: '1', all: 'true' })
  assert.deepEqual([body.pulls, body.pullsPending, lookups()], [undefined, undefined, looked], 'while it can\'t be told, GitHub not asked again')
  const key = `1\0${COAUTHORS_READ}\0${rebased2}`, store = historySquashStore(request.db)
  assert.equal('commits' in (await store.read(key)).value, false, 'kept as none squashed, an older server\'s check of it')
  await request.settled()
  assert.equal(await keptWhole(request), null, 'nor the list kept with it untold')
  // Its first commit listed now, as gluing on kept pages lists it: a rebase, none, as what is kept tells.
  history = [node(rebased2, [rebased1], 'Fix, part 2'), node(rebased1, [root], 'Fix, part 1'), node(root, [], 'Root')]
  const again = await request({ repoId: '1', ref: 'heads/main' })
  assert.deepEqual([again.body.commits.length, again.body.pulls], [3, undefined])
  assert.equal(lookups(), looked + 1, 'the one listed since alone looked up')
  assert.equal((await store.read(key)).value, null, 'kept once told')
})

test('a pull request squashed as its last commit is titled, those below it not listed yet, is told once one is, by what was kept of it', async () => {
  const [merge, below, start, finish, root] = ['5', '7', '8', '9', '1'].map(char => char.repeat(40))
  const commit = (sha, parents, subject) => ({ sha, parents, subject, authorName: null, authorLogin: null, committedAt: null })
  const graphql = graphqlOf({
    brought: () => ({ c0: { associatedPullRequests: { nodes: [{ number: 2, mergeCommit: { oid: merge } }] } }, c1: { associatedPullRequests: { nodes: [] } } }),
    pull: () => ({ p0: pullOf([node(start, [root], 'Start'), node(finish, [start], 'Finish')]) }),
  })
  const squashes = keptPages()
  let asked = 0
  const fetchImpl = (url, options) => {
    asked++
    return Promise.resolve(Response.json(graphql(JSON.parse(options.body))))
  }
  const listing = (...commits) => squashedPulls('org/undecided', 'token', commits, squashes, Number.POSITIVE_INFINITY, fetchImpl)
  const top = commit(merge, [below], 'Finish')
  assert.deepEqual(await listing(top).then(({ pulls, pending }) => [pulls, pending]), [[], false])
  assert.deepEqual(await listing(top).then(({ pulls, pending, behind }) => [pulls, pending, behind, asked]), [[], false, null, 2])
  const { pulls } = await listing(top, commit(below, [root], 'Work'))
  assert.deepEqual([pulls.map(pull => [pull.merge, pull.number, pull.head, pull.commits.length]), asked], [[[merge, 2, finish, 2]], 3], 'the one below alone looked up')
  assert.deepEqual((await listing(top)).pulls.map(pull => pull.number), [2], 'kept as told, however few are listed')
})

for (const [name, pullsKept, lookups] of [
  // As the Pulse read them since: #2 squashed into main.
  ['the history tells the pull requests squashed into it by those the Pulse last read merged, those committed while it read every one looked up no further',
    (squash, at) => [[squash, at, 2]], 0],
  // Kept as no server writes it: its merges none to read.
  ['what the Pulse read merged, where it can\'t be told, tells none: the pull requests squashed looked up as ever', () => [null], 1],
]) {
  test(name, async t => {
    const [squash, direct, p1] = ['5', '7', '8'].map(char => char.repeat(40))
    // A day ago, within the year the Pulse reads.
    const at = Date.now() - 86_400_000, more = { committedDate: new Date(at).toISOString() }
    const graphql = graphqlOf({
      refs: () => refsPage(squash, { at: more.committedDate }),
      brought: () => ({ c0: { associatedPullRequests: { nodes: [{ number: 2, mergeCommit: { oid: squash } }] } }, c1: { associatedPullRequests: { nodes: [] } } }),
      pull: () => ({ p0: pullOf([node(p1, [d], 'Start', more)]) }),
      history: () => ({ b0: page([node(squash, [direct], 'Feature (#2)', more), node(direct, [d], 'Direct', more), node(d, [], 'Root', more)]) }),
    })
    const request = await fixture(t, { tokens: userTokens })
    const asked = github(t, { graphql })
    await repositoryViewStore(request.db).write(`1\0pulse-merges\0${PULSE_YEAR_VERSION}`, { merges: [], rebases: [], through: Date.now(), next: null,
      pulls: pullsKept(squash, at), pullRebases: [] }, Date.now())
    const { body } = await request({ repoId: '1', all: 'true' })
    assert.deepEqual(body.pulls.map(pull => [pull.merge, pull.number, pull.head]), [[squash, 2, p1]])
    assert.equal(queries(asked, BROUGHT).length, lookups, 'how often its commits were looked up')
  })
}

test('a history is sent all the same where the pull requests squashed into it can\'t be read', async t => {
  const history = graphqlOf({ refs: () => refsPage(a), history: () => ({ b0: page([node(a, [b], 'Only')]) }) })
  const graphql = body => body.query.includes(BROUGHT) || body.query.includes('pullRequests(') ? { errors: [{ type: 'FORBIDDEN' }] } : history(body)
  const request = await fixture(t, { tokens: userTokens })
  github(t, { graphql })
  const { status, body } = await request({ repoId: '1', all: 'true' })
  assert.equal(status, 200)
  assert.deepEqual([body.commits.map(commit => commit.sha), body.pulls, body.openPulls], [[a], undefined, undefined])
})

test('histories are read five tips a query, one GitHub stops past its time read again in halves, those read kept where one alone fails', async t => {
  t.mock.method(console, 'warn', () => {})
  const tips = Array.from({ length: 12 }, (_, index) => (index + 1).toString(16).padStart(40, '0'))
  const [main, slow] = [tips[0], tips[7]]
  let stopping = true
  const answers = graphqlOf({
    refs: () => refsPage(main, { at: '2026-10-02T00:00:00Z', branches: tips.map((oid, index) => branch(index ? `b${index}` : 'main', oid)) }),
    history: variables => answerEach(variables, 'b', oid => page([node(oid, [], 'Work', { additions: 1, deletions: 0 })])),
  })
  const graphql = body => stopping && !/pullRequest|PullRequests/u.test(body.query) && askedOf(body.variables).includes(slow) ? TIMED_OUT : answers(body)
  const request = await fixture(t, { tokens: userTokens })
  const asked = github(t, { graphql })
  const reads = () => historyQueries(asked).filter(entry => 'o0' in entry.body.variables)
  assert.deepEqual((await request({ repoId: '1', all: 'true' })).body, { error: 'github-timeout' })
  assert.deepEqual(reads().map(entry => askedOf(entry.body.variables).length), [5, 5, 2, 3, 2, 2, 1, 1, 1, 1, 1], 'the slow one\'s five, then three, then it alone, then it shorter, four times')
  assert.deepEqual(reads().slice(-5).map(entry => /history\(first: (\d+)\)/u.exec(entry.body.query)[1]),
    ['100', '50', '20', '5', '1'], 'a hundred commits, then fifty, twenty, five and one')
  const before = reads().length
  stopping = false
  const { status, body } = await request({ repoId: '1', all: 'true' })
  assert.equal(status, 200)
  assert.equal(body.commits.length, tips.length)
  assert.deepEqual(reads().slice(before).map(entry => entry.body.variables), [{ owner: 'org', name: 'repo', o0: slow }], 'only the one not read before')
})

test('a page GitHub stops past its time though asked alone is read shorter, and kept so, the history read on beneath it', async t => {
  t.mock.method(console, 'warn', () => {})
  // A chain of thirty, each a parent of the one before, GitHub stopping a
  // read of more than twenty of them from the head.
  const shas = Array.from({ length: 30 }, (_, index) => (index + 1).toString(16).padStart(40, '0'))
  const commits = shas.map((sha, at) => node(sha, shas.slice(at + 1, at + 2), `Work ${at}`, { committedDate: new Date(Date.UTC(2026, 9, 1) - at * 60_000).toISOString(), additions: 1, deletions: 0 }))
  const fetchImpl = (_, options) => {
    const { query, variables } = JSON.parse(options.body)
    const depth = Number(/history\(first: (\d+)\)/u.exec(query)?.[1])
    if (askedOf(variables).includes(shas[0]) && depth > 20) return Promise.resolve(Response.json(TIMED_OUT))
    return Promise.resolve(Response.json({ data: { repository: answerEach(variables, 'b', oid => page(commits.slice(shas.indexOf(oid)).slice(0, depth))) } }))
  }
  const pages = keptPages()
  const read = await historyFrom('org/repo', 'token', [shas[0]], pages, fetchImpl)
  assert.deepEqual([read.commits.length, read.more, pages.kept.get(shas[0]).length], [20, true, 20], 'twenty read, kept so, the rest beneath')
  const beneath = await historyFrom('org/repo', 'token', [read.commits.at(-1).parents[0]], keptPages(), fetchImpl)
  assert.deepEqual(beneath.commits.map(commit => commit.sha), shas.slice(20), 'read on from its last as any are')
})

test('batches halved where GitHub stops them wait their turn with the rest, as many run at once as given, and as many halved as that twice over', async () => {
  let most = 0, running = 0
  const sizes = []
  const read = inBatches(Array.from({ length: 40 }, (_, at) => at), 10, 2, async batch => {
    sizes.push(batch.length)
    most = Math.max(most, ++running)
    await setImmediate()
    running--
    throw new GithubApiError(502, 'github-timeout')
  })
  await assert.rejects(read, /github-timeout/u)
  assert.equal(most, 2, 'never more at once than given')
  assert.deepEqual(sizes.slice(0, 5), [10, 10, 10, 10, 5], 'each halved, its halves after those waiting')
  assert.ok(sizes.length <= 6, `GitHub slow throughout: no more halved past four, ${sizes.length} run`)
})

test('the pull requests squashed into a history GitHub takes long to look up are looked up behind its answer, said pending, and come with the next', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const [squash, root, start] = ['5', '1', '8'].map(char => char.repeat(40))
  const lines = { additions: 1, deletions: 0 }
  const answers = graphqlOf({
    refs: () => refsPage(squash),
    brought: () => ({ c0: { associatedPullRequests: { nodes: [{ number: 2, mergeCommit: { oid: squash } }] } } }),
    pull: () => ({ p0: pullOf([node(start, [root], 'Start', lines)]) }),
    history: () => ({ b0: page([node(squash, [root], 'Feature (#2)', lines), node(root, [], 'Root', lines)]) }),
  })
  // The pull requests looked up answered once released.
  const gate = Promise.withResolvers(), looking = Promise.withResolvers()
  github(t, { graphql: async body => {
    if (body.query.includes(BROUGHT)) {
      looking.resolve()
      await gate.promise
    }
    return answers(body)
  } })
  const request = await fixture(t, { tokens: userTokens })
  const reading = request({ repoId: '1', all: 'true' })
  await looking.promise
  t.mock.timers.tick(1500)
  const { status, body } = await reading
  assert.equal(status, 200)
  assert.deepEqual([body.commits.map(commit => commit.sha), body.pulls, body.pullsPending], [[squash, root], undefined, true])
  gate.resolve()
  const later = (await request({ repoId: '1', all: 'true' })).body
  assert.deepEqual(later.pulls.map(pull => [pull.merge, pull.number, pull.head]), [[squash, 2, start]])
  assert.equal(later.pullsPending, undefined)
})

test('squashed pull requests asked for while another lookup of the repository runs, which ends without looking them up, are looked up then', async () => {
  const [first, second, root] = ['5', '6', '1'].map(char => char.repeat(40))
  const squashes = keptPages()
  const asked = [], gate = Promise.withResolvers()
  const fetchImpl = async (url, options) => {
    const { variables } = JSON.parse(options.body)
    asked.push(askedOf(variables))
    if (asked.at(-1).includes(first)) await gate.promise
    return Response.json({ data: { repository: answerEach(variables, 'c', () => ({ associatedPullRequests: { nodes: [] } })) } })
  }
  const commit = sha => ({ sha, parents: [root], subject: 'Work', authorName: null, authorLogin: null, committedAt: null })
  const running = squashedPulls('org/older', 'token', [commit(first)], squashes, Number.POSITIVE_INFINITY, fetchImpl)
  await setImmediate()
  const older = squashedPulls('org/older', 'token', [commit(second)], squashes, Number.POSITIVE_INFINITY, fetchImpl)
  await setImmediate()
  assert.deepEqual(asked, [[first]], 'waiting on the lookup running')
  gate.resolve()
  const { pulls, pending } = await older
  assert.deepEqual([pulls, pending], [[], false])
  assert.deepEqual(asked, [[first], [second]], 'its own looked up once that one ended')
  assert.equal(squashes.kept.get(second), null)
  await running
})

test('the pull requests merged as the Pulse last read them tell which commits were squashed: none looked up of those committed while it read every one', async () => {
  const [squash, direct, unnumbered, older, p1, root] = ['5', '7', '9', '3', '8', '1'].map(char => char.repeat(40))
  const [at, DAY] = [Date.UTC(2026, 9, 10), 86_400_000]
  const squashes = keptPages(), { writeMany } = squashes
  const asked = [], writes = []
  squashes.writeMany = told => { writes.push(told.map(([sha]) => sha)); return writeMany(told) }
  const fetchImpl = (url, options) => {
    const { query, variables } = JSON.parse(options.body)
    const pull = query.includes('pullRequest(number')
    asked.push(askedOf(variables, pull ? 'n' : 'o'))
    return Promise.resolve(Response.json({ data: { repository: pull ? { p0: pullOf([node(p1, [root], 'Start')]) } : answerEach(variables, 'c', () => ({ associatedPullRequests: { nodes: [] } })) } }))
  }
  const commit = (sha, committedAt = at) => ({ sha, parents: [root], subject: 'Work', authorName: null, authorLogin: null, committedAt })
  // #2 squashed, its number told; one merged by a pull request whose number
  // wasn't; one pushed; and one committed before the read reaches.
  const known = { numbers: new Map([[squash, 2], [unnumbered, null]]), from: at - 7 * DAY, to: at + 7 * DAY }
  const { pulls } = await squashedPulls('org/hinted', 'token', [commit(squash), commit(direct), commit(unnumbered), commit(older, at - 30 * DAY)], squashes,
    Number.POSITIVE_INFINITY, fetchImpl, known)
  assert.deepEqual(asked, [[unnumbered, older], [2]], 'looked up, of those committed while it read every one, the one it named no number of alone')
  assert.deepEqual(pulls.map(pull => [pull.merge, pull.number, pull.head]), [[squash, 2, p1]])
  assert.deepEqual([squashes.kept.get(direct), squashes.kept.get(older)], [null, null], 'the one pushed none\'s, kept, not looked up')
  assert.deepEqual(writes, [[direct], [unnumbered, older], [squash]], 'those it told of kept together, then each query\'s')
})

test('all branches names the branches it didn\'t read, newest first, and reads on from the commits a later page names, each commit once', async t => {
  // main and 24 others read; of those not, stale's tip isn't listed, older's is.
  const recent = Array.from({ length: 24 }, (_, index) => branch(`recent-${index}`, a, '2026-10-01T00:00:00Z'))
  const branches = [branch('older', b, '2019-01-01T00:00:00Z'), ...recent, branch('stale', c, '2020-01-01T00:00:00Z')]
  const commit = (oid, parents) => node(oid, parents, `Commit ${oid[0]}`)
  const graphql = graphqlOf({
    refs: () => refsPage(a, { at: '2026-10-02T10:00:00Z', branches }),
    history: ({ o0 }) => o0 === a ? { b0: page([commit(a, [b]), commit(b, [c])]) } : { b0: page([commit(c, [d]), commit(d, [])], true), b1: page([commit(d, [])]) },
  })
  const request = await fixture(t, { tokens: userTokens })
  const asked = github(t, { graphql })
  const first = await request({ repoId: '1', all: 'true' })
  assert.deepEqual(first.body.unread, [{ name: 'stale', sha: c, at: Date.parse('2020-01-01T00:00:00Z') }])
  assert.equal(first.body.cut, false)
  assert.ok(first.body.branches.some(({ name }) => name === 'older'), 'a branch not read, its tip listed, names it')
  const later = await request({ repoId: '1', all: 'true', page: '2', from: `${c},${d},${c}` })
  assert.equal(later.status, 200)
  assert.deepEqual(later.body, { all: true, page: 2, commits: [commit(c, [d]), commit(d, [])].map(item => ({ sha: item.oid, parents: item.parents.nodes.map(parent => parent.oid),
    subject: item.message, authorName: null, authorLogin: null, authorId: null, coauthors: [], committedAt: Date.parse(item.committedDate) })), more: true, users: {} })
  const query = historyQueries(asked).at(-1)
  assert.deepEqual(query.body.variables, { owner: 'org', name: 'repo', o0: c, o1: d })
  assert.match(query.body.query, /b1: object\(oid: \$o1\) \{ \.\.\. on Commit \{ history\(first: 100\)/u)
  assert.equal((await request({ repoId: '1', all: 'true', page: '100', from: c })).body.more, false, 'page 101 is no page to read')
})

test('branches read again are read at once from where their pages last ended, five at a time, and told as pages read one after another tell them', async () => {
  const names = Array.from({ length: 16 }, (_, index) => `b-${String(index).padStart(2, '0')}`)
  let asked = 0, asking = 0, most = 0, refused = false
  const fetchImpl = async (url, options) => {
    const { variables: { after, first } } = JSON.parse(options.body)
    asked++
    most = Math.max(most, ++asking)
    // The first page answers before those asked beside it.
    for (let turns = after === null ? 1 : 5; turns > 0; turns--) await setImmediate()
    asking--
    if (refused) return Response.json({ message: 'Bad credentials' }, { status: 401 })
    return Response.json({ data: { repository: refsAfter(after, 2, a, { main: names[0], branches: names.map(name => branch(name, a)),
      tags: first ? [{ name: 'v1', target: { __typename: 'Commit', oid: b } }] : [] }) } })
  }
  const settled = async () => { for (let turns = 0; turns < 50; turns++) await setImmediate() }
  const reading = async was => {
    asked = most = 0
    const read = await repositoryAllHeads('org/repo', 'token', was, fetchImpl)
    return { read, asked, most }
  }
  const first = await reading(null)
  assert.deepEqual([first.read.heads.map(head => head.name), first.asked, first.most], [names, 8, 1])
  const { cursors: _cursors, ...older } = first.read
  assert.deepEqual(await reading(older), first, 'one kept before its cursors were')
  assert.deepEqual(await reading(first.read), { ...first, most: 5 })
  // None begun once a page ended elsewhere, but those begun by then.
  names.unshift('a-new')
  const moved = await reading(first.read), serial = await reading(null)
  assert.deepEqual([moved.read, moved.read.heads.length], [serial.read, 17])
  assert.ok(moved.asked <= serial.asked + 5, `${moved.asked} asked`)
  names.push('c-new', 'd-new')
  assert.deepEqual((await reading(moved.read)).read, (await reading(null)).read, 'more pages than there were')
  names.length = 3
  const fewer = await reading(moved.read)
  assert.deepEqual([fewer.read, fewer.read.heads.length], [(await reading(null)).read, 3])
  // Nor any once one is refused, but the one begun as it was answered.
  await settled()
  refused = true
  assert.equal(moved.read.cursors.length, 8)
  await assert.rejects(reading(moved.read), { status: 401 })
  await settled()
  assert.ok(asked <= 6, `${asked} asked`)
})

test('all branches says where branches past the fifty pages it lists are left out', async t => {
  const graphql = graphqlOf({ refs: ({ after }) => refsPage(a, { branches: [branch(`b-${after}`, a)], next: `p${after ?? 0}+` }), history: () => ({ b0: page([]) }) })
  const request = await fixture(t, { tokens: userTokens })
  const asked = github(t, { graphql })
  const { body } = await request({ repoId: '1', all: 'true' })
  const pages = () => queries(asked, 'branches: refs').length
  assert.equal(body.cut, true)
  assert.equal(pages(), 50)
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 3 * 60_000 })
  await request({ repoId: '1', all: 'true' })
  await request.settled()
  assert.equal(pages(), 100, 'nor a page past them read again')
})

// GitHub with branches on commits of their own, `refs` each name's tip, listed `size` a page, and what
// its stamp tells of `moved`; `read` counts the queries asked of each kind since last told.
function branchesGithub(t, { refs = { main: a }, size = 100 } = {}) {
  const state = { refs, moved: { pushedAt: '2026-10-19T00:00:00Z', main: 'main', issues: 1, pulls: 1 } }
  const updated = at => ({ totalCount: 5, nodes: [{ updatedAt: `2026-10-19T00:00:0${at}Z` }] })
  const answers = graphqlOf({
    refs: ({ after }) => refsAfter(after, size, state.refs[state.moved.main], { main: state.moved.main,
      branches: Object.keys(state.refs).toSorted().map(name => branch(name, state.refs[name], '2026-10-01T00:00:00Z')) }),
    head: () => ({ defaultBranchRef: state.refs[state.moved.main] ? { target: { oid: state.refs[state.moved.main] } } : null }),
    brought: variables => answerEach(variables, 'c', () => ({ associatedPullRequests: { nodes: [] } })),
    history: variables => answerEach(variables, 'b', oid => page([node(oid, [], `Work ${oid[0]}`, { additions: 1, deletions: 0 })])),
  })
  const asked = github(t, { graphql: body => {
    if (!body.query.includes('pushedAt')) return answers(body)
    const { pushedAt, main, issues, pulls } = state.moved
    return stampAnswer({ pushedAt, defaultBranchRef: { name: main }, heads: { totalCount: Object.keys(state.refs).length }, pullRequests: updated(pulls), issues: updated(issues) })
  } })
  const kinds = { stamp: 'pushedAt', heads: 'branches: refs', head: HEAD, openPulls: OPEN, history: 'history(first' }
  const read = () => {
    const since = asked.splice(0)
    return Object.fromEntries(Object.entries(kinds).map(([kind, part]) => [kind, queries(since, part).length]).filter(([, times]) => times > 0))
  }
  return { state, read }
}

test('the branches and open pull requests\' heads kept are read again where the repository was pushed to, its branches or their count moved or a pull request was updated, not where an issue was', async t => {
  let now = Date.parse('2026-10-19T00:00:00Z')
  t.mock.timers.enable({ apis: ['Date'], now })
  const request = await fixture(t, { tokens: userTokens })
  const { state, read } = branchesGithub(t)
  const later = async minutes => {
    t.mock.timers.setTime(now += minutes * 60_000)
    await request({ repoId: '1', all: 'true' })
    await request.settled()
    return read()
  }
  const again = { stamp: 1, heads: 1, openPulls: 1 }
  assert.deepEqual(await later(0), { heads: 1, openPulls: 1, history: 1 })
  assert.deepEqual(await later(3), again, 'none\'s stamp kept with a first read')
  state.moved.issues++
  assert.deepEqual(await later(3), { stamp: 1 })
  assert.deepEqual(await later(3), { stamp: 1 }, 'nor once kept again')
  state.moved.pushedAt = '2026-10-19T01:00:00Z'
  assert.deepEqual(await later(3), again)
  state.moved.pulls++
  assert.deepEqual(await later(3), again)
  state.refs.next = a
  assert.deepEqual(await later(3), again)
  state.moved.main = 'next'
  assert.deepEqual(await later(3), again)
  state.moved.issues++
  assert.deepEqual(await later(57), { stamp: 1 })
  assert.deepEqual(await later(3), again, 'an hour on from when they were read whole')
})

test('branches moved are told by the next answer with their history, both read behind the one before it; where their pages ended is told no one', async t => {
  let now = Date.parse('2026-10-19T00:00:00Z')
  t.mock.timers.enable({ apis: ['Date'], now })
  const request = await fixture(t, { tokens: userTokens })
  const { state, read } = branchesGithub(t, { refs: { main: a, one: b, two: b }, size: 2 })
  const ask = async () => {
    const { body } = await request({ repoId: '1', all: 'true' })
    await request.settled()
    return body
  }
  const first = await ask()
  assert.equal(typeof (await repositoryViewStore(request.db).read('1\0heads')).value.cursors[0], 'string')
  assert.equal('cursors' in first, false)
  assert.deepEqual(read(), { heads: 2, openPulls: 1, history: 1 })
  t.mock.timers.setTime(now += 3 * 60_000)
  state.refs.two = c
  assert.deepEqual((await ask()).branches, first.branches)
  assert.deepEqual(read(), { stamp: 1, heads: 2, openPulls: 1, history: 1 })
  const { branches, commits } = await ask()
  assert.deepEqual([branches.find(({ name }) => name === 'two').sha, commits.map(({ sha }) => sha)], [c, [a, b, c]])
  assert.deepEqual(read(), {})
  // Another tab's reads of them alone read no history.
  t.mock.timers.setTime(now += 3 * 60_000)
  state.refs.one = d
  state.moved.pushedAt = '2026-10-19T01:00:00Z'
  await request({ repoId: '1', ref: 'heads/main' })
  await request.settled()
  assert.deepEqual(read(), { stamp: 1, heads: 2, openPulls: 1 })
  // Nor does one that finds none moved, a pull request alone updated.
  await ask()
  const pages = ['getUpstreamCacheEntries', 'getFirstUpstreamCacheEntries'].map(name => t.mock.method(request.db, name))
  const reads = () => pages.flatMap(({ mock }) => { const { calls } = mock; mock.resetCalls(); return calls }).filter(call => call.arguments[0][0]?.startsWith('repository/history/')).length
  await ask()
  reads()
  t.mock.timers.setTime(now += 3 * 60_000)
  state.moved.pulls++
  read()
  await ask()
  assert.deepEqual([read(), reads()], [{ stamp: 1, heads: 2, openPulls: 1 }, 0])
})

test('branches moved are told one asking again with their history, both read once, behind the answer before it or by its own', async t => {
  let now = Date.parse('2026-10-19T00:00:00Z')
  t.mock.timers.enable({ apis: ['Date'], now })
  const request = await fixture(t, { tokens: userTokens })
  const { state, read } = branchesGithub(t)
  const ask = async more => {
    const { body } = await request({ repoId: '1', all: 'true', ...more })
    return [body.branches[0].sha, body.commits[0].sha, 'stale' in body]
  }
  await ask()
  await request.settled()
  const again = { stamp: 1, heads: 1, openPulls: 1, history: 1 }
  read()
  // A history longer to read than what is kept of its branches is to write.
  const answer = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async (input, options = {}) => {
    if (options.body?.includes('history(first')) for (let turn = 0; turn < 1000; turn++) await setImmediate()
    return answer(input, options)
  })
  t.mock.timers.setTime(now += 3 * 60_000)
  state.refs.main = b
  state.moved.pushedAt = '2026-10-19T01:00:00Z'
  assert.deepEqual([await ask(), await ask({ again: '1' })], [[a, a, true], [b, b, false]])
  await request.settled()
  assert.deepEqual(read(), again)
  t.mock.timers.setTime(now += 3 * 60_000)
  state.refs.main = c
  state.moved.pushedAt = '2026-10-19T02:00:00Z'
  assert.deepEqual(await ask({ again: '1' }), [c, c, false])
  await request.settled()
  assert.deepEqual(read(), again)
  // One who comes back to it is told those moved half a minute since likewise.
  t.mock.timers.setTime(now += 40_000)
  state.refs.main = b
  state.moved.pushedAt = '2026-10-19T03:00:00Z'
  assert.deepEqual([await ask(), await ask({ renew: '1' }), await ask({ again: '1' })], [[c, c, false], [c, c, true], [b, b, false]])
})

// GitHub's answers to the queries `held` picks, by their bodies, held till what this returns is called.
function holdQueries(t, held) {
  const { promise, resolve } = Promise.withResolvers(), answer = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async (input, options = {}) => {
    if (options.body && held(JSON.parse(options.body))) await promise
    return answer(input, options)
  })
  return resolve
}
const turns = async () => { for (let turn = 0; turn < 50; turn++) await setImmediate() }

test('all branches asked for as they are now, none kept, are told as the default branch\'s own page alone, the rest read behind it, once, and told one asking again', async t => {
  const request = await fixture(t, { tokens: userTokens })
  const { read } = branchesGithub(t, { refs: { main: a, one: b, two: c } })
  // Kept over a month ago, so no longer.
  await repositoryViewStore(request.db).write('1\0heads', { heads: [], defaultBranch: 'main', tags: [], cut: false }, Date.now() - 31 * 24 * 60 * 60_000)
  const ask = async more => {
    const { status, body } = await request({ repoId: '1', all: 'true', now: '1', ...more })
    return { status, commits: body.commits.map(({ sha }) => sha), branches: body.branches.map(({ name }) => name).toSorted(), more: body.more, partial: body.partial, stale: typeof body.stale }
  }
  const release = holdQueries(t, ({ variables }) => askedOf(variables).length > 1)
  assert.deepEqual(await ask(), { status: 200, commits: [a], branches: ['main'], more: false, partial: true, stale: 'number' })
  await turns()
  assert.deepEqual(read(), { heads: 1, head: 1, openPulls: 1, history: 1 })
  const again = ask({ again: '1' })
  await turns()
  release()
  const whole = { status: 200, commits: [a, b, c], branches: ['main', 'one', 'two'], more: false, partial: undefined, stale: 'undefined' }
  assert.deepEqual(await again, whole)
  await request.settled()
  assert.deepEqual(await ask(), whole)
  assert.deepEqual(read(), { history: 1 })
})

test('the default branch\'s own page failing, every branch\'s is told as it is read; refused, that is', async t => {
  t.mock.method(console, 'warn', () => {})
  for (const [failure, ...told] of [[500, 200, 2, undefined], [401, 502, undefined, 'github-unauthorized']]) {
    const request = await fixture(t, { tokens: userTokens })
    branchesGithub(t, { refs: { main: a, one: b } })
    const answer = globalThis.fetch, release = Promise.withResolvers()
    t.mock.method(globalThis, 'fetch', async (input, options = {}) => {
      if (options.body?.includes(HEAD)) return Response.json({}, { status: failure })
      if (options.body?.includes('refs/heads/')) await release.promise
      return answer(input, options)
    })
    const reading = request({ repoId: '1', all: 'true', now: '1' })
    await turns()
    release.resolve()
    const { status, body } = await reading
    assert.deepEqual([status, body.commits?.length, body.error, body.partial], [...told, undefined])
    await request.settled()
  }
})

test('the default branch\'s own page told alone is one page, however many of its are kept', async t => {
  const request = await fixture(t, { tokens: userTokens })
  const chain = Array.from({ length: 300 }, (_, index) => (index + 1).toString(16).padStart(40, '0'))
  const work = oid => node(oid, chain.slice(chain.indexOf(oid) + 1).slice(0, 1), 'Work', { additions: 1, deletions: 0 })
  github(t, { graphql: graphqlOf({ refs: () => refsPage(chain[0]), head: () => ({ defaultBranchRef: { target: { oid: chain[0] } } }), brought: () => ({}),
    history: variables => answerEach(variables, 'b', oid => page(chain.slice(chain.indexOf(oid)).slice(0, 100).map(work))) }) })
  await request({ repoId: '1', all: 'true', page: '2', from: chain.filter((_, index) => index % 100 === 0).join() })
  const ask = async more => (await request({ repoId: '1', all: 'true', now: '1', ...more })).body.commits.length
  assert.deepEqual([await ask(), await ask({ again: '1' })], [100, 300])
  await request.settled()
})

test('all branches asked for as they are now, none kept, are read whole for one asking afresh or again, and of an empty repository', async t => {
  const asked = async (refs, more) => {
    const request = await fixture(t, { tokens: userTokens })
    branchesGithub(t, { refs })
    const { body } = await request({ repoId: '1', all: 'true', now: '1', ...more })
    await request.settled()
    return [body.commits.length, 'partial' in body]
  }
  const refs = { main: a, one: b, two: c }
  assert.deepEqual([await asked(refs, { fresh: 'true' }), await asked(refs, { again: '1' }), await asked({})], [[3, false], [3, false], [0, false]])
})

// `length` commits in a line, main's, the newest first (`chain`), each brought by the pull request `brought`
// tells; `ask` tells what every branch opens with, `older` a page from each hundredth past `from`, all behind them done.
async function chainOf(t, length, brought = () => []) {
  const request = await fixture(t, { tokens: userTokens })
  const chain = Array.from({ length }, (_, index) => (index + 1).toString(16).padStart(40, '0'))
  // A trailer of its author's own, by another name at the same address.
  const more = { additions: 1, deletions: 0, author: { name: 'Ada', email: 'ada@x.org', user: null } }
  const work = oid => node(oid, [chain[chain.indexOf(oid) + 1] ?? d], 'Work\n\nCo-authored-by: Ada L <ada@x.org>\nCo-authored-by: Grace <grace@x.org>', more)
  github(t, { graphql: graphqlOf({ refs: () => refsPage(chain[0]), head: () => ({ defaultBranchRef: { target: { oid: chain[0] } } }),
    brought: variables => answerEach(variables, 'c', oid => ({ associatedPullRequests: { nodes: brought(oid) } })),
    pull: variables => answerEach(variables, 'p', () => pullOf([node(a, [d], 'Start', more)]), 'n'),
    history: variables => answerEach(variables, 'b', oid => page(chain.slice(chain.indexOf(oid)).slice(0, 100).map(work))) }) })
  const ask = async how => {
    const { body } = await request({ repoId: '1', all: 'true', ...how })
    await request.settled()
    return body
  }
  return { request, chain, ask, older: from => ask({ page: '2', from: chain.filter((_, index) => index >= from && index % 100 === 0).join() }) }
}

test('what every branch opens with is kept in one row once the pull requests squashed into it are told, and told from it as from its pages', async t => {
  const { request, chain, ask } = await chainOf(t, 100, oid => oid.endsWith('2') ? [{ number: 2, mergeCommit: { oid } }] : [])
  assert.equal((await ask({ now: '1' })).partial, true)
  assert.equal(await keptWhole(request), null, 'the default branch\'s own page alone')
  await ask({ again: '1', only: 'pulls' })
  const rows = ['getUpstreamCacheEntries', 'getFirstUpstreamCacheEntries'].map(name => t.mock.method(request.db, name))
  const reads = () => rows.flatMap(({ mock }) => { const { calls } = mock; mock.resetCalls(); return calls }).filter(call => /^repository\/(?:history|squashes)\//u.test(call.arguments[0][0])).length
  const whole = await ask()
  assert.equal(reads(), 1, 'whether a page was kept since')
  await repositoryViewStore(request.db).remove(`1\0glued\0${COAUTHORS_READ}`)
  assert.deepEqual(await ask(), whole)
  assert.ok(reads() > 1)
  assert.deepEqual([whole.commits.length, whole.pulls.map(pull => pull.merge), whole.commits[0].coauthors], [100, chain.filter(sha => sha.endsWith('2')), [{ name: 'Grace', login: null, id: null }]])
})

test('what every branch opens with is not kept while a pull request squashed into it may be untold, its lookup failed or five hundred looked up before it', async t => {
  let failing = true
  const { request, ask, older } = await chainOf(t, 600, () => { if (failing) throw new Error('GitHub is down.'); return [] })
  await older(0)
  assert.equal((await ask()).commits.length, 600)
  assert.equal(await keptWhole(request), null)
  failing = false
  await ask()
  assert.equal(await keptWhole(request), null)
  await ask()
  assert.equal((await keptWhole(request)).value.commits.length, 600)
})

test('what every branch opens with, kept, goes on by a page kept since, and is not kept without one kept as it was read', async t => {
  const { request, chain, ask, older } = await chainOf(t, 300)
  const release = holdQueries(t, ({ query }) => query.includes(BROUGHT))
  const reading = request({ repoId: '1', all: 'true', again: '1' })
  await turns()
  await request({ repoId: '1', all: 'true', now: '1', page: '2', from: chain[100] })
  release()
  assert.equal((await reading).body.commits.length, 100)
  await request.settled()
  assert.equal(await keptWhole(request), null)
  assert.equal((await ask()).commits.length, 200)
  assert.equal((await keptWhole(request)).value.commits.length, 200)
  await older(200)
  assert.equal((await ask()).commits.length, 300)
})

test('the default branch\'s page told, a failure to read the others is told one asking again, and they are read again for the next', async t => {
  t.mock.method(console, 'warn', () => {})
  const request = await fixture(t, { tokens: userTokens })
  branchesGithub(t, { refs: { main: a, one: b } })
  const answer = globalThis.fetch
  let failing = true
  t.mock.method(globalThis, 'fetch', (input, options = {}) => failing && options.body?.includes('refs/heads/') ? Response.json({}, { status: 500 }) : answer(input, options))
  const ask = async more => {
    const { status, body } = await request({ repoId: '1', all: 'true', now: '1', ...more })
    await request.settled()
    return [status, body.commits?.length, body.partial]
  }
  assert.deepEqual([await ask(), await ask({ again: '1' }), await ask()], [[200, 1, true], [502, undefined, undefined], [200, 1, true]])
  failing = false
  assert.deepEqual(await ask({ again: '1' }), [200, 2, undefined])
})

test('a history asked for as it is now is told without waiting for its squashed pull requests, a later page too; those asked for alone are waited for', async t => {
  const now = Date.parse('2026-10-19T00:00:00Z')
  mockWaits(t, now)
  const [squash, older, start, root] = ['5', '6', '8', '1'].map(char => char.repeat(40))
  const lines = { additions: 1, deletions: 0 }
  const answers = graphqlOf({
    refs: () => refsPage(squash),
    brought: variables => answerEach(variables, 'c', oid => ({ associatedPullRequests: { nodes: [{ number: oid === squash ? 2 : 3, mergeCommit: { oid } }] } })),
    pull: variables => answerEach(variables, 'p', () => pullOf([node(start, [root], 'Start', lines)]), 'n'),
    open: () => ({ pullRequests: { nodes: [{ number: 9, headRefOid: start }] } }),
    history: variables => answerEach(variables, 'b', oid => page([node(oid, [root], 'Feature', lines)])),
  })
  const asked = github(t, { graphql: answers })
  const request = await fixture(t, { tokens: userTokens })
  const alone = { again: '1', only: 'pulls' }
  // A revision's told alone too, no branches, tags or open ones read for them.
  assert.deepEqual(Object.keys((await request({ repoId: '1', ref: 'heads/main', ...alone })).body).toSorted(), ['pulls', 'users'])
  assert.equal(queries(asked, 'refs/heads/').length, 0)
  for (const [query, merge] of [[{ all: 'true' }, squash], [{ all: 'true', page: '2', from: older }, older]]) {
    const release = holdQueries(t, asking => asking.query.includes(BROUGHT))
    const ask = async more => {
      const { body } = await request({ repoId: '1', ...query, ...more })
      return { commits: body.commits?.map(commit => commit.sha), pulls: body.pulls?.map(pull => pull.merge), pending: body.pullsPending }
    }
    assert.deepEqual(await ask({ now: '1' }), { commits: [merge], pulls: undefined, pending: true })
    const late = ask(alone)
    await turns()
    t.mock.timers.tick(5000)
    assert.deepEqual(await late, { commits: undefined, pulls: undefined, pending: true }, 'five seconds at most')
    const waiting = ask(alone)
    await turns()
    release()
    assert.deepEqual(await waiting, { commits: undefined, pulls: [merge], pending: undefined })
    await request.settled()
  }
  // Nor do they wait for the branches, kept a while ago.
  t.mock.timers.setTime(now + 3 * 60_000)
  const release = holdQueries(t, ({ query }) => query.includes('refs/heads/'))
  const { body } = await request({ repoId: '1', all: 'true', ...alone })
  assert.deepEqual([Object.keys(body).toSorted(), body.pulls.length], [['pulls', 'users'], 1])
  release()
  await request.settled()
})

test('squashed pull requests asked for alone are said pending till all are looked up, five hundred commits at a time, though each lookup ends as it is waited for', async t => {
  const { chain, ask, older } = await chainOf(t, 1100, oid => oid.endsWith('0') ? [{ number: 2, mergeCommit: { oid } }] : [])
  const alone = () => ask({ again: '1', only: 'pulls' })
  for (const [asking, looked, pending] of [[() => older(0), 500, true], [alone, 1000, true], [alone, 1100, undefined]]) {
    const { pulls, pullsPending } = await asking()
    assert.deepEqual([pulls.map(pull => pull.merge), pullsPending], [chain.slice(0, looked).filter(sha => sha.endsWith('0')), pending])
  }
})

test('one who may read no more by when the default branch\'s page, or the squashed pull requests asked for alone, are read is told nothing of them', async t => {
  const request = await fixture(t, { tokens: userTokens })
  const other = await signIn(request.db, 'other', { role: 'admin', tokens: { ...userTokens, accessToken: 'other-token' }, githubUserId: 2 })
  github(t, { graphql: graphqlOf({ refs: () => refsPage(a), head: () => ({ defaultBranchRef: { target: { oid: a } } }), brought: () => ({}),
    history: variables => answerEach(variables, 'b', oid => page([node(oid, [d], 'Work', { additions: 1, deletions: 0 })])) }) })
  for (const [query, held] of [[{ now: '1' }, HEAD], [{ again: '1', only: 'pulls' }, BROUGHT]]) {
    const denied = await deniedMeanwhile(request, other, [{ repoId: '1', all: 'true', ...query }], holdQueries(t, body => body.query.includes(held)))
    assert.deepEqual(denied, [{ status: 403, body: { error: 'forbidden' } }])
    await request.settled()
  }
})

test('a history that names no page, all branches of a directory, or reads on from what is no commit, is a bad request', async t => {
  const request = await fixture(t)
  github(t)
  const starts = count => Array.from({ length: count }, (_, index) => index.toString(16).padStart(40, '0')).join(',')
  for (const query of [{ repoId: '1', page: '0' }, { repoId: '1', page: '1.5' }, { repoId: '1', page: '101' }, { repoId: '1', all: 'true', path: 'src' },
    { repoId: '1', all: 'true', page: '2' }, { repoId: '1', all: 'true', from: a }, { repoId: '1', page: '1', from: a }, { repoId: '1', page: '2', path: 'src/allowed', from: a },
    { repoId: '1', all: 'true', page: '2', from: '' }, { repoId: '1', all: 'true', page: '2', from: `${a},main` }, { repoId: '1', all: 'true', page: '2', from: starts(26) }]) {
    assert.equal((await request(query)).status, 400, JSON.stringify(query))
  }
  assert.equal((await request({ repoId: '1' }, { method: 'POST' })).status, 405)
})

// A linear history of 300 commits, `chain(0)` the newest, as GitHub's REST
// list gives a page of it from any of them.
const chain = at => at.toString(16).padStart(40, '0')
const place = sha => Number.parseInt(sha, 16)
function linear(t) {
  const read = []
  mockGithub(t, ({ pathname, searchParams }) => {
    if (pathname === '/repos/org/repo/branches' || pathname === '/repos/org/repo/tags') return []
    if (pathname !== '/repos/org/repo/commits') return null
    const top = place(searchParams.get('sha'))
    read.push(top)
    return Array.from({ length: Math.min(100, 300 - top) }, (_, index) => top + index).map(at => restCommit(chain(at), at < 299 ? [chain(at + 1)] : [], `Work ${at}`))
  })
  return read
}

test('a whole repository\'s history is kept a page from a commit at a time, by that commit, and where a commit read starts a page kept, that page glues on, and those after it', async t => {
  const request = await fixture(t)
  const read = linear(t)
  const listed = body => body.commits.map(commit => place(commit.sha))
  const range = (from, to) => Array.from({ length: to - from }, (_, index) => from + index)
  // A revision 100 commits down, then on from where its first page stops.
  assert.deepEqual(listed((await request({ repoId: '1', ref: chain(100) })).body), range(100, 200))
  assert.deepEqual(listed((await request({ repoId: '1', ref: chain(100), page: '2', from: chain(200) })).body), range(200, 300))
  assert.deepEqual(read, [100, 200])
  // The branch moved on 100 commits: their page read, the pages kept below it glued on, all 300 at once.
  const moved = (await request({ repoId: '1', ref: chain(0) })).body
  assert.deepEqual([listed(moved), moved.more], [range(0, 300), false])
  assert.deepEqual(read, [100, 200, 0], 'one page read of GitHub')
  // Kept, the revision 100 down reads nothing of GitHub, its own page and the one after it glued.
  assert.deepEqual(listed((await request({ repoId: '1', ref: chain(100) })).body), range(100, 300))
  assert.deepEqual(read, [100, 200, 0])
  // A commit GitHub lists nothing from keeps no page: asked again, it is read again.
  await request({ repoId: '1', ref: chain(400) })
  await request({ repoId: '1', ref: chain(400) })
  assert.deepEqual(read.slice(-2), [400, 400])
  read.length = 3
  // One 50 down: its page read, listing commit 100 halfway, whose page kept glues on, and the one after it.
  assert.deepEqual(listed((await request({ repoId: '1', ref: chain(50) })).body), [...range(50, 150), ...range(150, 300)])
  assert.deepEqual(read, [100, 200, 0, 50])
})

// A linear history of 3000 commits, as kept: the page from `top` of it, and
// those from each of `tops`; and GitHub, asked nothing.
const linePage = top => Array.from({ length: Math.min(100, 3000 - place(top)) }, (_, index) => place(top) + index)
  .map(at => ({ sha: chain(at), parents: at < 2999 ? [chain(at + 1)] : [], subject: '', authorName: null, authorLogin: null, committedAt: null }))
const linePages = tops => new Map(tops.map(top => [top, linePage(top)]))
const unread = () => assert.fail('nothing read of GitHub')

test('gluing stops at as many commits as it goes to, looking up fifty tops at a time, however many pages are kept', async () => {
  // A page kept from every commit.
  const lookups = []
  const pages = { read: tops => { lookups.push(tops.length); return Promise.resolve(linePages(tops)) }, write: () => Promise.resolve() }
  const { commits, more } = await historyFrom('org/repo', 'token', [chain(0)], pages, unread)
  assert.equal(commits.length, HISTORY_GLUED)
  assert.equal(more, true)
  assert.ok(lookups.slice(1).every(count => count <= 50), JSON.stringify(lookups))
})

test('gluing reads the pages at parents not listed first, those at commits listed only where none of those is kept, each in one read', async () => {
  // A page kept from every commit but the 149th, 249th, …: the parent the
  // first page from the 49th leaves unlisted has none, a commit listed's
  // going on past it instead.
  const kept = top => place(top) === 49 || place(top) % 100 !== 49
  const firsts = [], reads = [], started = []
  const pages = {
    // Where it starts alone, all of them at once.
    read: tops => { started.push(tops); return Promise.resolve(linePages(tops.filter(kept))) },
    readFirst: (first, then) => {
      const hit = first.some(kept)
      const answered = (hit ? first : then).filter(kept)
      reads.push(answered.length)
      firsts.push(hit)
      return Promise.resolve({ first: hit, pages: linePages(answered) })
    },
    write: () => Promise.resolve(),
  }
  const { commits } = await historyFrom('org/repo', 'token', [chain(49)], pages, unread)
  assert.deepEqual(started, [[chain(49)]])
  assert.equal(commits.length, HISTORY_GLUED)
  assert.deepEqual(commits.map(listed => place(listed.sha)), Array.from({ length: HISTORY_GLUED }, (_, at) => at + 49), 'each once, in the history\'s order')
  assert.ok(reads.length <= 21, JSON.stringify(reads))
  assert.equal(firsts[0], false, 'its parent has no page: those at commits listed read')
  assert.ok(firsts.slice(1).every(Boolean), 'then the parents\' alone')
  // Fifty pages at commits listed once, a page at a parent a read after: not
  // a page at every commit listed, as many as are kept.
  assert.ok(reads.reduce((sum, count) => sum + count, 0) < 100, `pages read: ${JSON.stringify(reads)}`)
})

test('a commit\'s co-authors: its trailers\' (GitHub\'s GraphQL API\'s by the accounts it knows them by), then the agents its message marks, each once, the author none', async () => {
  // GitHub's REST API: its trailers' names and no-reply addresses; Claude once, by its trailer and its line.
  const rest = () => Promise.resolve(Response.json([restCommit(a, [], 'Work\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n\n'
    + 'Co-authored-by: Grace <12+grace@users.noreply.github.com>\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>\nco-authored-by: octo name <octo@example.com>')]))
  const [listed] = (await historyFrom('org/repo', null, [a], keptPages(), rest)).commits
  assert.equal(listed.subject, 'Work')
  assert.deepEqual(coauthorsOf(listed), [{ name: 'Grace', login: 'grace', id: 12 }, { name: 'Claude Opus 5.5', login: null, id: null, agent: 'claude' }])
  // Its GraphQL API: its authors past the first, as GitHub knows them, and its whole message.
  const asked = []
  const octo = { name: 'Octo', email: 'octo@example.com', user: { login: 'octo', databaseId: 2 } }
  const commit = node(a, [], 'Work\n\nhttps://chatgpt.com/codex/tasks/task_e_abcdef12\nCo-authored-by: Cursor Agent <cursoragent@cursor.com>', { author: octo,
    authors: { nodes: [octo, { name: 'Claude', email: 'noreply@anthropic.com', user: { login: 'claude', databaseId: 81847 } }, { name: 'Cursor Agent', email: 'cursoragent@cursor.com', user: null }] } })
  const graph = (input, options) => {
    asked.push(JSON.parse(options.body).query)
    return Promise.resolve(Response.json({ data: { repository: { b0: page([commit]) } } }))
  }
  const [read] = (await historyFrom('org/repo', 'token', [a], keptPages(), graph)).commits
  assert.match(asked[0], /\bmessage\b[^]*authors\(first: 4\) \{ nodes \{ name email user \{ login databaseId \} \} \}/u)
  assert.deepEqual(coauthorsOf(read), [{ name: 'Claude', login: 'claude', id: 81847, agent: 'claude' }, { name: 'Cursor Agent', login: null, id: null, agent: 'cursor' },
    { name: 'Codex', login: null, id: null, agent: 'codex' }], 'Codex by its task\'s link')
})

test('a page kept is told by the agents the app knows as it is answered, its co-authors kept as named: an agent known since needs it read again none', async t => {
  const request = await fixture(t, { tokens: userTokens })
  const asked = github(t, { graphql: graphqlOf({ refs: () => refsPage(a) }) })
  await historyPageStore(request.db).write(`1\0${COAUTHORS_READ}\0${a}`, [{ sha: a, parents: [], subject: 'Work', authorName: 'GitHub Action', authorEmail: 'action@github.com',
    authorLogin: null, authorId: null, named: [{ name: 'github-actions', email: 'github-actions@github.com', login: null, id: null },
      { name: 'Any', email: 'any-login@users.noreply.github.com', login: 'any-login', id: 274065190 }, { name: 'Grace', email: 'grace@example.com', login: null, id: null }],
    markedBy: ['claude', 'gone'], committedAt: 1, additions: 1, deletions: 0, authoredAt: null, authorZone: null }], Date.now())
  const { body } = await request({ repoId: '1', ref: 'heads/main' })
  assert.deepEqual(body.commits[0].coauthors, [{ name: 'Any', login: 'any-login', id: 274065190, agent: 'neo' }, { name: 'Grace', login: null, id: null },
    { name: 'Claude', login: null, id: null, agent: 'claude' }], 'GitHub Actions its author too, once; an agent no longer known, none; three at most')
  assert.equal('authorEmail' in body.commits[0] || 'named' in body.commits[0], false, 'its addresses kept, not sent')
  assert.equal(historyQueries(asked).filter(entry => !entry.body.query.includes('refs/heads/')).length, 0, 'not read again')
})

test('pages kept before their commits\' co-authors were read are read again, then kept', async t => {
  const request = await fixture(t)
  const read = linear(t)
  await request({ repoId: '1', ref: chain(100) })
  assert.deepEqual(read, [100])
  const store = historyPageStore(request.db)
  const key = `1\0${COAUTHORS_READ}\0${chain(100)}`
  const kept = (await store.readMany([key])).get(key).value
  assert.ok(kept.every(commit => Array.isArray(commit.named)))
  await store.write(key, kept.map(({ named: _named, ...commit }) => commit), Date.now())
  await request({ repoId: '1', ref: chain(100) })
  await request({ repoId: '1', ref: chain(100) })
  assert.deepEqual(read, [100, 100], 'read again once')
})

test('pages kept as co-authors were read by rules since changed (Codex not yet known by its address) are read again', async t => {
  const read = linear(t)
  const first = await fixture(t)
  await first({ repoId: '1', ref: chain(100) })
  const key = `1\0${COAUTHORS_READ}\0${chain(100)}`
  const kept = (await historyPageStore(first.db).readMany([key])).get(key).value
  const request = await fixture(t)
  for (const older of [`1\0${chain(100)}`, `1\0${COAUTHORS_READ - 1}\0${chain(100)}`]) await historyPageStore(request.db).write(older, kept, Date.now())
  await request({ repoId: '1', ref: chain(100) })
  assert.deepEqual(read, [100, 100], 'those kept by older rules not sent')
})

test('with a token, pages kept as GitHub\'s REST API listed them, which tell no co-author\'s account, are read again with GraphQL', async t => {
  const graphql = graphqlOf({ refs: () => refsPage(a), history: () => ({ b0: page([node(a, [], 'Work\n\nCo-authored-by: Mona <mona@example.com>', { additions: 1, deletions: 0,
    author: { name: 'Ada', user: null }, authors: { nodes: [{ name: 'Ada', user: null }, { name: 'Mona', email: 'mona@example.com', user: { login: 'mona', databaseId: 3 } }] } })]) }) })
  const request = await fixture(t, { tokens: userTokens })
  const asked = github(t, { graphql })
  await historyPageStore(request.db).write(`1\0${COAUTHORS_READ}\0${a}`, [{ sha: a, parents: [], subject: 'Work', authorName: 'Ada', authorLogin: null, authorId: null,
    named: [{ name: 'Mona', email: 'mona@example.com', login: null, id: null }], committedAt: 1, additions: null, deletions: null, authoredAt: null, authorZone: null }],
    Date.now())
  const { body } = await request({ repoId: '1', ref: 'heads/main' })
  assert.deepEqual(body.commits[0].coauthors, [{ name: 'Mona', login: 'mona', id: 3 }], 'by the account GitHub knows her address by')
  await request({ repoId: '1', ref: 'heads/main' })
  assert.equal(historyQueries(asked).filter(entry => !entry.body.query.includes('refs/heads/')).length, 1, 'read again once, then kept')
})

test('pages kept at parents but none readable leave those at commits listed read in the same round, gluing as far all the same', async () => {
  // A page kept from every commit, those at the parents a page leaves
  // unlisted unreadable (as REST-listed pages are to a reader with GraphQL):
  // kept, so the parents' are answered, but none told.
  let rounds = 0
  const pages = {
    read: tops => Promise.resolve(linePages(tops)),
    readFirst: (first, then) => {
      rounds++
      return Promise.resolve(first.length > 0 ? { first: true, pages: new Map() } : { first: false, pages: linePages(then) })
    },
    write: () => Promise.resolve(),
  }
  const { commits } = await historyFrom('org/repo', 'token', [chain(0)], pages, unread)
  assert.equal(commits.length, HISTORY_GLUED, 'no round spent on the unreadable alone')
  assert.ok(rounds <= 20, String(rounds))
})

test('a line whose parent has no page readable goes on by a page at a commit listed, though another line\'s parents keep giving pages', async () => {
  // Two lines, a of 3000 commits and b of 300, merged at the top (`top`). A
  // page is kept from every commit of each, but b's third's is unreadable (as
  // a REST page is to a reader with GraphQL): b goes on past it only by the
  // page at its second, listed, while a's parents keep answering, as far as
  // gluing goes.
  const id = (line, at) => (line * 1_000_000 + at).toString(16).padStart(40, '0')
  const top = 'e'.repeat(40)
  const end = line => line === 1 ? 3000 : 300
  const commitAt = (line, at) => ({ sha: id(line, at), parents: at < end(line) ? [id(line, at + 1)] : [], subject: '', authorName: null, authorLogin: null, committedAt: null })
  const at = sha => ({ line: Math.floor(Number.parseInt(sha, 16) / 1_000_000), at: Number.parseInt(sha, 16) % 1_000_000 })
  const pageAt = sha => sha === top ? [{ ...commitAt(0, 0), sha: top, parents: [id(1, 1), id(2, 1)] }, commitAt(1, 1), commitAt(2, 1), commitAt(2, 2)]
    : Array.from({ length: Math.min(100, end(at(sha).line) + 1 - at(sha).at) }, (_, index) => commitAt(at(sha).line, at(sha).at + index))
  const readable = sha => sha !== id(2, 3)
  const answer = tops => new Map(tops.filter(readable).map(sha => [sha, pageAt(sha)]))
  const pages = {
    read: tops => Promise.resolve(answer(tops)),
    readFirst: (first, then) => Promise.resolve(first.length > 0 ? { first: true, pages: answer(first) } : { first: false, pages: answer(then) }),
    write: () => Promise.resolve(),
  }
  const { commits } = await historyFrom('org/repo', 'token', [top], pages, unread)
  const listed = new Set(commits.map(commit => commit.sha))
  assert.equal(listed.size, HISTORY_GLUED)
  assert.ok(Array.from({ length: 300 }, (_, index) => id(2, index + 1)).every(sha => listed.has(sha)), 'b whole, beside a as far as gluing goes')
})
