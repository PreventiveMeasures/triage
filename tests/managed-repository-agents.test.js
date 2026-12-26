import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { AGENT_BRANCH_PREFIXES, AGENT_MARKS_READ, APP_AGENTS } from '../server-managed/app-agents.ts'
import { COAUTHORS_READ } from '../server-managed/commit-coauthors.ts'
import { branchTipStore, historyPageStore, issueListStore, pullListStore, repositoryReadStore, repositoryViewStore } from '../server-managed/npm-kept.ts'
import { sessionPulls } from '../server-managed/agent-parts.ts'
import { AGENTS_READ_VERSION } from '../server-managed/repository-agents.ts'
import { graphCommit, historyMarks } from '../server-managed/repository-history.ts'
import { pulseSince } from '../server-managed/repository-pulse.ts'
import { ISSUES_LIST_READ_VERSION } from '../server-managed/repository-pulls.ts'
import { config, userTokens } from './_managed-repository.js'
import { PULLS_KEPT, PULLS_LISTED, TIMED_OUT, answerEach, askedOf, holdGraphql, keptPull, mockGraphql, pullPages, signals, stampAnswer } from './_managed-repository-graphql.js'
import { deniedMeanwhile, mockWaits, repositoryRoute } from './_managed-repository-routes.js'
import { signIn } from './_managed-server.js'

test('the app agents are those of GITHUB_AGENTS with branches of their own, each told by its prefix and its fingerprint', () => {
  assert.deepEqual(APP_AGENTS, [
    { id: 'neo', name: 'Neo', avatar: 'app-3115942', prefix: 'neo/', fingerprint: '🤖 Generated with [Neo](' },
    { id: 'copilot', name: 'Copilot', prefix: 'copilot/' },
    { id: 'dependabot', name: 'Dependabot', avatar: 'app-29110', prefix: 'dependabot/' },
  ])
  assert.deepEqual(AGENT_BRANCH_PREFIXES, ['claude/', 'codex/', 'neo/', 'copilot/', 'dependabot/'])
})

const DAY = 86_400_000

const lasting = { ...config, sessionTtlMs: 60 * DAY }
const fixture = (t, options) => repositoryRoute(t, 'agents', { tokens: userTokens, config: lasting, ...options })

// What names each query, and those of `asked` it does.
const HISTORY = 'nodes { ...historyCommit }', PULLED = '... on Commit { associatedPullRequests', TIPS = '... on Commit { message author'
const AUTHORED = 'author: { emails: $emails }', HEADS = 'refs(refPrefix: "refs/heads/"', SEARCH = 'search(type: ISSUE'
const queries = (asked, name) => asked.filter(({ query }) => query.includes(name))
const tipsAsked = asked => queries(asked, TIPS).flatMap(({ variables }) => askedOf(variables)).toSorted()
// What the first answer is kept by.
const ANSWER_KEPT = `1\0agents\0${AGENTS_READ_VERSION}\0\0`

const cursor = 'Y3Vyc29yOnYyOpK0MjAyNi0xMC0xNVQwODozNToxN1rOrK_u7Q=='
const session = 'https://claude.ai/code/session_01MamW9SFrduHwBFipxyjRnn'
const [a, b, c] = ['a', 'b', 'c'].map(char => char.repeat(40))
const pullNode = (number, more) => ({ number, title: `Pull ${number}`, state: 'MERGED', isDraft: false, createdAt: '2026-10-14T00:00:00Z', updatedAt: '2026-10-15T00:00:00Z',
  author: { login: 'ChristopherTuring' }, body: '', headRefName: 'feature/x', additions: 7, deletions: 2, commits: { totalCount: 3, nodes: [] },
  last: { nodes: [{ commit: { message: 'Work' } }] }, mergeCommit: null, closingIssuesReferences: { nodes: [] }, ...more })
// Each a minute before the one listed before it, the first updated as the
// others are by default.
const minutesApart = nodes => nodes.map((node, at) => node?.updatedAt ? { ...node, updatedAt: new Date(Date.parse(node.updatedAt) - at * 60_000).toISOString() } : node)
const commitNode = (oid, message, more = {}) => ({ oid, messageHeadline: message.split('\n')[0], message, committedDate: '2026-10-15T01:00:00Z', additions: 3, deletions: 1,
  author: { email: 'christopher@rray.org', user: { login: 'ChristopherTuring' } }, associatedPullRequests: { totalCount: 0 }, ...more })
// The repository's pull requests as listed (repository-pulls.ts readPulls),
// the first page of many; and the first page's head and issues.
const firstPage = () => ({ data: { repository: {
  pullRequests: { pageInfo: { hasNextPage: true, endCursor: cursor }, nodes: minutesApart([
    pullNode(904, { body: `Tabs.\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n\n${session}`, headRefName: 'claude/magical-mayer-83oicz', state: 'OPEN',
      closingIssuesReferences: { nodes: [{ number: 12 }] } }),
    // Its merge commit alone names its session.
    pullNode(901, { mergeCommit: { message: `History (#901)\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>\nClaude-Session: ${session}` } }),
    // Neo's, with Claude Code's line too.
    pullNode(830, { headRefName: 'neo/fix-links', body: 'Links.\n\n🤖 Generated with [Neo](https://neo.example)\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)' }),
    // Codex's task linked in its body; its settings link names none.
    pullNode(845, { headRefName: 'codex/review-defaults', isCrossRepository: true, headRepositoryOwner: { login: 'ada' },
      body: 'Defaults.\n\n[Settings](https://chatgpt.com/codex/cloud/settings/general)\n\n------\nhttps://chatgpt.com/codex/tasks/task_e_68ecb1f0a2c88191' }),
    // Copilot's, opened as its account; and one describing Neo's fingerprint, quoting it.
    pullNode(50, { author: { login: 'Copilot', databaseId: 198982749 }, headRefName: 'copilot/move-db', body: 'Moves the database.' }),
    // Dependabot's, opened as its app.
    pullNode(187, { author: { login: 'dependabot', databaseId: 49699333 }, headRefName: 'dependabot/npm_and_yarn/ws-8.21.0', body: 'Bumps ws.' }),
    // One by an account named as it, but another.
    pullNode(188, { author: { login: 'dependabot', databaseId: 1 }, headRefName: 'deps/ws', body: 'Bumps ws.' }),
    pullNode(921, { headRefName: 'claude/apps', body: `Apps.\n\n- Its fingerprint, \`🤖 Generated with [Neo](\`.\n\n${session}` }),
    // Codex's, run as whoever ran it, unmarked but for the label they gave it.
    pullNode(560, { headRefName: 'fix/review', labels: { nodes: [{ name: 'bug' }, { name: 'Codex' }, null] } }),
    null, { number: 'x' },
  ]) },
  defaultBranchRef: { target: { oid: a } },
  issues: { nodes: [{ number: 12, title: 'Chips', state: 'OPEN', createdAt: null, updatedAt: '2026-10-15T00:00:00Z', author: { login: 'ada', databaseId: 7 } },
    { number: 13, title: 'History', state: 'CLOSED', createdAt: null, updatedAt: '2026-10-14T00:00:00Z', author: null, closedAt: '2026-10-14T00:00:00Z',
      stateReason: 'COMPLETED' }, null] },
} } })
// The default branch's commits, the newest first, from its head.
const branchCommits = [
    commitNode(a, `Fix it\n\nClaude-Session: ${session}`),
    // A commit Claude authored, naming no session; one a pull request merged; one by hand.
    commitNode(b, 'Fix a flaky test', { author: { email: 'noreply@anthropic.com', user: null } }),
    commitNode(c, `History (#901)\n\nClaude-Session: ${session}`, { associatedPullRequests: { totalCount: 1 } }),
    commitNode('d'.repeat(40), 'By hand'),
    // One whoever ran Codex pushed, by Codex's co-author trailer.
    commitNode('3'.repeat(40), 'Tidy the docs\n\nCo-authored-by: Codex <codex@openai.com>'),
    // One Neo pushed, by its line; one Copilot authored, its pull request
    // another repository's (as one moved has), told by its no-reply address
    // alone, as GitHub names no user for a bot.
    commitNode('e'.repeat(40), 'Bump esbuild\n\n🤖 Generated with [Neo](https://neo.example)'),
    // One Neo's account authored by GitHub's older no-reply address, naming no id, its account looked up by its login.
    commitNode('4'.repeat(40), 'Pin pnpm', { author: { email: 'any-login@users.noreply.github.com', user: null } }),
    commitNode('f'.repeat(40), 'Move the database (#50)', { author: { email: '198982749+Copilot@users.noreply.github.com', user: null } }),
    // Ones by addresses naming no agent: another's, Copilot's login with another's id, and its id with another's login.
    commitNode('0'.repeat(40), 'Not Copilot', { author: { email: 'copilot@example.com', user: null } }),
    commitNode('1'.repeat(40), 'Not Copilot', { author: { email: '1+Copilot@users.noreply.github.com', user: null } }),
    commitNode('2'.repeat(40), 'Not Copilot', { author: { email: '198982749+ada@users.noreply.github.com', user: null } }),
]
// Its history as the Commits tab reads it, a page from its head, each
// commit's parent the next, the last's one unlisted.
const unlisted = '8'.repeat(40)
const historyPage = ({ o0 }) => ({ data: { repository: { b0: { history: { pageInfo: { hasNextPage: true }, nodes: o0 === a ? branchCommits.map((node, at) => ({
  oid: node.oid, message: node.message, committedDate: node.committedDate, additions: node.additions, deletions: node.deletions,
  author: { name: 'Someone', email: node.author.email, date: node.committedDate, user: node.author.user }, authors: { nodes: [{ name: 'Someone', ...node.author }] },
  parents: { nodes: [{ oid: branchCommits[at + 1]?.oid ?? unlisted }] } })) : [] } } } } })
// Whether a pull request brought each commit asked of: the third's alone.
const pulledPage = variables => ({ data: { repository: answerEach(variables, 'c', sha => ({ associatedPullRequests: { totalCount: sha === c ? 1 : 0 } })) } })
// The repository's branches as the Commits tab reads them, by name, a page
// at a time, each its tip and when that was committed; and their tips, each
// its message and author.
const tipSha = n => String(n).padStart(40, 'b')
const heads = [['claude/aaa-old', 1, '2026-01-01T00:00:00Z'], ['claude/magical-mayer-83oicz', 2, '2026-10-15T02:00:00Z'], ['claude/zzz-newest', 3, '2026-10-15T04:00:00Z'],
  ['codex/try-lazy-trees', 4, '2026-10-15T03:00:00Z'], ['dependabot/npm_and_yarn/ws-8.21.0', 7, '2026-10-15T06:00:00Z'], ['feature/x', 5, '2026-10-15T07:00:00Z'],
  ['main', a, '2026-10-15T01:00:00Z'], ['neo/try-pnpm', 6, '2026-10-15T05:00:00Z']].map(([name, tip, at]) => ({ name, target: { oid: tip === a ? a : tipSha(tip), committedDate: at } }))
const headsPage = ({ after }) => ({ data: { repository: { defaultBranchRef: { name: 'main', target: { oid: a, committedDate: '2026-10-15T01:00:00Z' } },
  branches: after === null ? { pageInfo: { hasNextPage: true, endCursor: 'h_2' }, nodes: heads.slice(0, 4) } : { pageInfo: { hasNextPage: false, endCursor: null },
    nodes: heads.slice(4) }, tags: { nodes: [] } } } })
const tips = { [tipSha(2)]: { message: `Tabs\n\nClaude-Session: ${session}` },
  [tipSha(7)]: { message: 'Bump ws', author: { email: '49699333+dependabot[bot]@users.noreply.github.com', user: null } } }
const tipsPage = variables => ({ data: { repository: answerEach(variables, 'c', sha => ({ message: 'Work', author: { user: { login: 'ChristopherTuring' } }, ...tips[sha] })) } })
// The commits the app agents' accounts authored from the head, however far
// back: one deeper than the first page, and one it holds too.
const authoredPage = () => ({ data: { repository: { object: { history: { nodes: [
  commitNode('f'.repeat(40), 'Move the database (#50)', { author: { email: '198982749+Copilot@users.noreply.github.com', user: null } }),
  commitNode('9'.repeat(40), 'Fix the build (#7)', { committedDate: '2026-05-14T00:00:00Z',
    author: { email: '198982749+Copilot@users.noreply.github.com', user: null } }),
] } } } } })
// The marks of what names that session.
const sessionSignals = signals({ sessions: ['session_01MamW9SFrduHwBFipxyjRnn'], claude: true })
const graphql = ({ query, variables }) => query.includes('user(login:') ? { data: { u0: { login: 'any-login', databaseId: 274065190 } } }
  : query.includes(HEADS) ? headsPage(variables) : query.includes(TIPS) ? tipsPage(variables) : query.includes(AUTHORED) ? authoredPage()
  : query.includes(HISTORY) ? historyPage(variables) : query.includes(PULLED) ? pulledPage(variables) : firstPage()

test('the first page reads pull requests, the default branch\'s commits no pull request merged, issues and agents\' branches, and answers their agents\' marks, never their texts', async t => {
  const request = await fixture(t)
  const asked = mockGraphql(t, graphql)
  const { status, body } = await request({ repoId: '1' })
  assert.equal(status, 200)
  assert.deepEqual(body.pulls.map(pull => [pull.number, pull.state, pull.head, pull.fork, pull.closes, pull.signals]), [
    [904, 'open', 'claude/magical-mayer-83oicz', null, [12], sessionSignals],
    [901, 'merged', 'feature/x', null, [], sessionSignals],
    [830, 'merged', 'neo/fix-links', null, [], signals({ claude: true, agents: ['neo'] })],
    [845, 'merged', 'codex/review-defaults', 'ada', [], signals({ tasks: ['task_e_68ecb1f0a2c88191'] })],
    [50, 'merged', 'copilot/move-db', null, [], signals({ agents: ['copilot'] })],
    [187, 'merged', 'dependabot/npm_and_yarn/ws-8.21.0', null, [], signals({ agents: ['dependabot'] })],
    [188, 'merged', 'deps/ws', null, [], signals()],
    [921, 'merged', 'claude/apps', null, [], { ...sessionSignals, claude: false }],
    [560, 'merged', 'fix/review', null, [], signals({ codex: true })],
  ], 'a fingerprint quoted is none')
  assert.deepEqual(body.pulls[0], { ...body.pulls[0], title: 'Pull 904', draft: false, author: 'ChristopherTuring', additions: 7, deletions: 2, commits: 3,
    createdAt: Date.parse('2026-10-14T00:00:00Z'), updatedAt: Date.parse('2026-10-15T00:00:00Z') })
  assert.deepEqual(body.commits.map(commit => [commit.oid, commit.title, commit.signals]), [[a, 'Fix it', sessionSignals],
    [b, 'Fix a flaky test', signals({ claude: true })],
    ['3'.repeat(40), 'Tidy the docs', signals({ codex: true })],
    ['e'.repeat(40), 'Bump esbuild', signals({ agents: ['neo'] })],
    ['4'.repeat(40), 'Pin pnpm', signals({ agents: ['neo'] })],
    ['f'.repeat(40), 'Move the database (#50)', signals({ agents: ['copilot'] })],
    ['9'.repeat(40), 'Fix the build (#7)', signals({ agents: ['copilot'] })]],
  'those no agent marked, or a pull request merged, are not; those the app agents authored however far back, each once')
  assert.deepEqual(askedOf(queries(asked, PULLED)[0].variables).toSorted(), [a, b, c, '3'.repeat(40), 'e'.repeat(40), '4'.repeat(40), 'f'.repeat(40)].toSorted(), 'whether a pull request brought one looked up of those marked alone')
  assert.deepEqual(queries(asked, AUTHORED)[0].variables.emails, ['198982749+Copilot@users.noreply.github.com',
    '198982749+copilot-swe-agent@users.noreply.github.com', '175728472+Copilot@users.noreply.github.com', '175728472+copilot-pull-request-reviewer@users.noreply.github.com',
    '175728472+copilot-pull-request-reviewer[bot]@users.noreply.github.com', '49699333+dependabot@users.noreply.github.com', '49699333+dependabot[bot]@users.noreply.github.com'])
  const moved = body.commits.find(commit => commit.oid === 'f'.repeat(40))
  assert.deepEqual([moved.author, moved.authorId], ['Copilot', 198982749], 'each by its author\'s login and account id')
  assert.deepEqual(body.issues, [{ number: 12, title: 'Chips', state: 'open', author: 'ada', authorId: 7, createdAt: null, updatedAt: Date.parse('2026-10-15T00:00:00Z') },
    { number: 13, title: 'History', state: 'closed', author: null, authorId: null, createdAt: null, updatedAt: Date.parse('2026-10-14T00:00:00Z') }],
  'the latest issues as kept for the Pulse too, never when or why one closed')
  assert.deepEqual(body.users, { Copilot: { agent: 'copilot' }, 'dependabot[bot]': { agent: 'dependabot' }, 'any-login': { agent: 'neo' } },
    'its agents\' accounts as the app draws them; `dependabot`, named by Dependabot\'s account and another, no one\'s')
  // Every page of each agent's branches read, the newest first, named in full.
  assert.deepEqual(body.branches.map(branch => [branch.name, branch.signals.sessions, branch.signals.agents]), [['claude/zzz-newest', [], []],
    ['claude/magical-mayer-83oicz', ['session_01MamW9SFrduHwBFipxyjRnn'], []], ['claude/aaa-old', [], []], ['codex/try-lazy-trees', [], []], ['neo/try-pnpm', [], ['neo']],
    ['dependabot/npm_and_yarn/ws-8.21.0', [], ['dependabot']]])
  // A bot's, named by its no-reply address, GitHub naming no user for it.
  assert.equal(body.branches.at(-1).author, 'dependabot[bot]')
  // The agents it knows by their apps or accounts, each by id, name and avatar, never how it tells them.
  assert.deepEqual(body.agents, [{ id: 'neo', name: 'Neo', avatar: 'app-3115942' }, { id: 'copilot', name: 'Copilot' },
    { id: 'dependabot', name: 'Dependabot', avatar: 'app-29110' }])
  assert.deepEqual([body.more, body.after], [true, { pulls: `${Date.parse('2026-10-15T00:00:00Z') - 8 * 60_000}.560`, commits: unlisted }],
    'read on from the last listed, and where the history listed stops')
  assert.doesNotMatch(JSON.stringify(body), /Generated with|Defaults|"merged":/u, 'no text read is answered, nor what one merged brought')
  const listed = queries(asked, 'pullRequests(')[0]
  const page = queries(asked, 'issues(')[0]
  // An agent links its session in its own texts: no comment is read, nor an issue's body.
  assert.doesNotMatch(listed.query, /comments/u)
  assert.doesNotMatch(page.query, /comments|issues\([^)]*\) [^]*body|pullRequests/u)
  assert.deepEqual([listed.variables, page.variables], [{ owner: 'org', name: 'repo', after: null, first: 100 }, { owner: 'org', name: 'repo', after: null, first: 100 }],
    'the pull requests and issues as kept for the Pulse too, their first pages')
  assert.match(listed.query, /labels\(first: 100\) \{ nodes \{ name \} \}/u, 'a pull request\'s labels read, as many as GitHub gives a page')
  assert.deepEqual(queries(asked, HEADS).map(query => query.variables.after), [null, 'h_2'],
    'the branches as the Commits tab reads and keeps them, every page')
  assert.deepEqual(tipsAsked(asked), [1, 2, 3, 4, 6, 7].map(tipSha).toSorted(), 'the agents\' branches\' tips alone looked up')
  assert.equal(queries(asked, AUTHORED)[0].variables.head, a, 'the commits the app agents\' accounts authored from the head')
  assert.ok(asked.every(query => query.auth === 'Bearer login-token'))
  // Asked again, kept: nothing read of GitHub's GraphQL again, branches neither.
  const reads = asked.length
  assert.deepEqual((await request({ repoId: '1' })).body, body)
  assert.equal(asked.length, reads)
  // Kept no longer: the history read of its pages kept, whether a pull
  // request brought each of what was looked up, neither read again.
  await repositoryReadStore(request.db).remove(ANSWER_KEPT)
  assert.deepEqual((await request({ repoId: '1' })).body.commits, body.commits)
  assert.equal(queries(asked, HISTORY).length + queries(asked, PULLED).length, 2)
  assert.deepEqual([queries(asked, TIPS).length, queries(asked, AUTHORED).length], [1, 1], 'the tips looked up, and those authored from the head, kept')
})

// A commit as the history keeps it, its message's marks read; and a page of
// them kept, from `top`.
const keptCommit = (sha, parent, more) => ({ sha, parents: [parent], subject: `Commit ${sha[0]}`, authorName: 'Ada', authorLogin: 'ada', authorId: 7, named: [],
  committedAt: Date.parse('2026-10-15T00:00:00Z'), additions: 1, deletions: 0, authoredAt: null, authorZone: null, marked: AGENT_MARKS_READ, ...more })
const keepPage = (request, top, commits) => historyPageStore(request.db).write(`1\0${COAUTHORS_READ}\0${top}`, commits, Date.now())

test('the history the Commits tab and Pulse keep is the Agents tab\'s: a page kept with its commits\' marks not read again; one kept before they were, read again', async t => {
  const request = await fixture(t)
  const asked = mockGraphql(t, graphql)
  await keepPage(request, a, [keptCommit(a, b, { marks: sessionSignals }), keptCommit(b, unlisted)])
  const { body } = await request({ repoId: '1' })
  assert.equal(queries(asked, HISTORY).length, 0, 'the page kept read')
  assert.deepEqual(body.commits.filter(item => item.oid === a).map(item => [item.title, item.author, item.signals]), [['Commit a', 'ada', sessionSignals]])
  assert.equal(body.after.commits, unlisted)
  // Kept before its commits' marks were: read again, and kept so.
  await keepPage(request, b, [keptCommit(b, unlisted, { marked: undefined })])
  await request({ repoId: '1', commits: b })
  assert.deepEqual(queries(asked, HISTORY).map(query => query.variables.o0), [b])
})

test('a frontier however wide read on in turns, as many of it an answer as all branches are at first, none of it dropped', async t => {
  const request = await fixture(t)
  const asked = mockGraphql(t, graphql)
  const sha = (prefix, at) => `${prefix}${String(at).padStart(39, '0')}`
  const tops = Array.from({ length: 30 }, (_, at) => sha('a', at))
  // Each kept a commit whose parent is unlisted, the first the newest.
  for (const [at, top] of tops.entries()) await keepPage(request, top, [keptCommit(top, sha('b', at), { committedAt: Date.parse('2026-10-15T00:00:00Z') - at * 60_000 })])
  const parents = Array.from({ length: 25 }, (_, at) => sha('b', at))
  const { body } = await request({ repoId: '1', commits: tops.join(',') })
  assert.equal(queries(asked, HISTORY).length, 0, 'the pages kept read')
  // Those named past the first 25 left unread, read next, ahead of the
  // parents of those read.
  assert.deepEqual(body.after.commits.split(','), [...tops.slice(25), ...parents])
  const next = await request({ repoId: '1', commits: body.after.commits })
  assert.deepEqual(asked.flatMap(query => askedOf(query.variables)).toSorted(), parents.slice(0, 20), 'the first 25 named read, of GitHub where none is kept')
  assert.deepEqual(next.body.after.commits.split(','), [...parents.slice(20), ...Array.from({ length: 5 }, (_, at) => sha('b', 25 + at))])
})

// The pull requests kept, as the Pulse keeps them too.
const keepPulls = (request, value, at = Date.now()) => pullListStore(request.db).write(PULLS_KEPT, value, at)

test('the pull requests as the Pulse keeps them too, read no further: those past them as GitHub\'s search finds those updated before, a page a query', async t => {
  const request = await fixture(t)
  const now = Math.floor(Date.now() / 1000) * 1000
  const at = minutes => now - minutes * 60_000
  const searched = []
  let found = []
  const asked = mockGraphql(t, body => {
    if (!body.query.includes(SEARCH)) return graphql(body)
    searched.push(body.variables.query)
    return { data: { search: { nodes: found } } }
  })
  // Read as far back as two minutes ago, as a period of the Pulse needed.
  await keepPulls(request, { rows: [keptPull(3, at(1)), keptPull(2, at(2), { merged: { sha: c, at: at(2), agent: false } })], since: pulseSince(52, now), through: at(1), reach: at(2),
    next: null })
  const first = await request({ repoId: '1' })
  assert.deepEqual([first.body.pulls.map(pull => pull.number), first.body.after.pulls], [[3, 2], `${at(2)}.2`])
  assert.equal(queries(asked, 'pullRequests(').length, 0, 'none read of GitHub')
  // Below the last kept: searched for, those updated by then, the one it names left out.
  found = [pullNode(2, { updatedAt: new Date(at(2)).toISOString() }), pullNode(1, { updatedAt: new Date(at(3)).toISOString() })]
  const next = await request({ repoId: '1', pulls: first.body.after.pulls })
  assert.deepEqual(searched, [`repo:org/repo is:pr sort:updated-desc updated:<=${new Date(at(2)).toISOString().slice(0, 19)}+00:00`])
  assert.deepEqual([next.body.pulls.map(pull => pull.number), next.body.more], [[1], false], 'fewer than a page found, none left')
  // A page found whole: read on from its last.
  found = Array.from({ length: 50 }, (_, index) => pullNode(100 - index, { updatedAt: new Date(at(10 + index)).toISOString() }))
  const full = await request({ repoId: '1', pulls: `${at(3)}.1` })
  assert.deepEqual([full.body.pulls.length, full.body.after.pulls], [50, `${at(59)}.51`])
})

// GitHub's search for pull requests updated by a time, of `results`, the
// latest first: fifty a page, its cursor of the characters GitHub's take;
// `searches` the time and cursor of each.
const searching = (results, searches = []) => ({ query, variables }) => {
  if (!query.includes(SEARCH)) return graphql({ query, variables })
  const by = variables.query.split('updated:<=')[1]
  searches.push([by, variables.after])
  const from = variables.after ? Number(/^Y3_(\d+)-$/u.exec(variables.after)[1]) : 0
  const listed = results.filter(node => Date.parse(node.updatedAt) <= Date.parse(by)).slice(from, from + 50)
  return { data: { search: { pageInfo: { endCursor: `Y3_${from + listed.length}-` }, nodes: listed } } }
}
// The numbers of the pull requests a reader is shown, a page an answer, on
// from half an hour before `now`, none kept past that.
async function readOn(request, now) {
  const reach = now - 30 * 60_000
  await keepPulls(request, { rows: [], since: pulseSince(52, now), through: now, reach, next: null })
  const shown = []
  let after = `${reach}.1`
  for (let page = 0; page < 4 && after; page++) {
    const { body } = await request({ repoId: '1', pulls: after })
    shown.push(...body.pulls.map(pull => pull.number))
    after = body.after?.pulls ?? null
  }
  return shown
}

test('past the pull requests kept, a page of them all updated together read on through the same search, past them, each once', async t => {
  const request = await fixture(t)
  const now = Math.floor(Date.now() / 1000) * 1000
  const [tied, older] = [now - 60 * 60_000, now - 2 * 60 * 60_000]
  // Sixty updated together, then one before them.
  const results = [...Array.from({ length: 60 }, (_, at) => pullNode(300 - at, { updatedAt: new Date(tied).toISOString() })),
    pullNode(10, { updatedAt: new Date(older).toISOString() })]
  const searches = []
  mockGraphql(t, searching(results, searches))
  assert.deepEqual(await readOn(request, now), results.map(node => node.number), 'each once, the tied all of them')
  const time = at => new Date(at).toISOString().slice(0, 19) + '+00:00'
  assert.deepEqual(searches, [[time(now - 30 * 60_000), null], [time(now - 30 * 60_000), 'Y3_50-']], 'the same search read on, past them, by its cursor as GitHub gave it')
})

test('past the pull requests kept, those updated together across a page\'s end, in whatever order GitHub gives them, none left out', async t => {
  const request = await fixture(t)
  const now = Math.floor(Date.now() / 1000) * 1000
  const tied = now - 2 * 60 * 60_000
  // Forty a minute apart, then twenty updated together, the lower numbers
  // first, then one before them.
  const results = [...Array.from({ length: 40 }, (_, at) => pullNode(500 - at, { updatedAt: new Date(now - (40 + at) * 60_000).toISOString() })),
    ...Array.from({ length: 20 }, (_, at) => pullNode(at + 1, { updatedAt: new Date(tied).toISOString() })), pullNode(100, { updatedAt: new Date(tied - 60_000).toISOString() })]
  mockGraphql(t, searching(results))
  const shown = new Set(await readOn(request, now))
  assert.deepEqual([...shown].toSorted((x, y) => x - y), results.map(node => node.number).toSorted((x, y) => x - y))
})

test('the latest issues as kept for the Pulse too, where they hold as many, or all the repository has; else, none kept updated before the year, read as ever', async t => {
  const request = await fixture(t)
  const asked = mockGraphql(t, graphql)
  const now = Date.now()
  const store = issueListStore(request.db)
  const key = `1\0${ISSUES_LIST_READ_VERSION}`
  // A quiet repository's: none updated in the year, older ones beyond.
  await store.write(key, { rows: [], since: pulseSince(52, now), through: null, next: null }, Date.now())
  const quiet = await request({ repoId: '1' })
  assert.deepEqual(quiet.body.issues.map(issue => issue.number), [12, 13])
  assert.equal(queries(asked, 'issues(first: 100, orderBy').length, 1, 'the latest read, however long ago they were updated')
  // Every one it has kept: none read.
  await repositoryReadStore(request.db).remove(ANSWER_KEPT)
  await store.write(key, { rows: [], since: pulseSince(52, now), through: null, all: true, next: null }, Date.now())
  assert.deepEqual((await request({ repoId: '1' })).body.issues, [])
  assert.equal(queries(asked, 'issues(first: 100, orderBy').length, 1)
})

test('the latest issues, GitHub failing a page of those updated since they were kept: told as they were, as stale, then as they are', async t => {
  t.mock.method(console, 'warn', () => {})
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-16T00:00:00Z') })
  const request = await fixture(t)
  const listed = (number, at) => ({ number, title: `Issue ${number}`, state: 'OPEN', createdAt: null, updatedAt: new Date(Date.now() - at * 1000).toISOString(), author: null })
  let failing = false, issues = Array.from({ length: 60 }, (_, at) => listed(60 - at, at))
  mockGraphql(t, ({ query, variables: { after = null, first = 100 } }) => {
    if (query.includes('pushedAt')) return stampAnswer({ issues: { totalCount: 60, nodes: issues.slice(0, 1) } })
    const from = Number(after ?? 0)
    return failing && from > 0 ? TIMED_OUT
      : { data: { repository: { issues: { pageInfo: { hasNextPage: from + first < 60, endCursor: String(from + first) }, nodes: issues.slice(from, from + first) } } } }
  })
  const told = async () => { const { body } = await request({ repoId: '1', part: 'issues' }); await request.settled(); return [body.issues.map(({ number }) => number), 'stale' in body] }
  const numbers = () => issues.map(({ number }) => number), were = numbers()
  assert.deepEqual(await told(), [were, false])
  // Thirty updated since, the oldest of them.
  t.mock.timers.setTime(Date.now() + 3 * 60_000)
  issues = [...issues.slice(-30).map(({ number }, at) => listed(number, at)), ...issues.slice(0, -30)]
  failing = true
  await told()
  assert.deepEqual(await told(), [were, true])
  failing = false
  await told()
  assert.deepEqual(await told(), [numbers(), false])
})

test('the branches the Commits tab kept, and the default branch\'s head, read again first where no longer fresh: an agent\'s branch pushed since among them', async t => {
  const request = await fixture(t)
  const pages = []
  const asked = mockGraphql(t, async body => {
    if (body.query.includes('branches: refs')) {
      const { after } = body.variables
      pages.push(`${after} asked`)
      await setImmediate()
      pages.push(`${after} told`)
    }
    return graphql(body)
  })
  const store = repositoryViewStore(request.db)
  // Kept three minutes ago, before the agents' branches were pushed.
  await store.write('1\0heads', { heads: [{ name: 'main', sha: a, at: Date.parse('2026-10-15T01:00:00Z') }], defaultBranch: 'main', tags: [], cut: false,
    cursors: ['h_2'] }, Date.now() - 3 * 60_000)
  await store.write('1\0pulse-head', { sha: b }, Date.now() - 3 * 60_000)
  const { body } = await request({ repoId: '1' })
  assert.ok(body.branches.some(branch => branch.name === 'claude/zzz-newest'), 'the branch pushed since')
  assert.equal(queries(asked, HEADS).filter(({ query }) => !query.includes('pushedAt')).length, 2,
    'every page read again, not behind, its repository\'s stamp asked first')
  assert.deepEqual(pages, ['null asked', 'h_2 asked', 'null told', 'h_2 told'], 'at once, from where the pages kept ended')
  assert.ok(body.commits.some(commit => commit.oid === a), 'the history from the head as it is now')
})

test('the branches the Commits tab kept stopping short of some, too many to read: each agent\'s prefix listed for its own', async t => {
  const request = await fixture(t)
  const prefixes = []
  const asked = mockGraphql(t, body => {
    if (!body.query.includes('refs(refPrefix: $prefix')) return graphql(body)
    prefixes.push(body.variables.prefix)
    // Named past the prefix asked, as GitHub names them.
    const prefix = body.variables.prefix.slice('refs/heads/'.length)
    return { data: { repository: { refs: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: heads.filter(head => head.name.startsWith(prefix))
      .map(head => ({ prefix: body.variables.prefix, name: head.name.slice(prefix.length), target: head.target })) } } } }
  })
  // Fresh, its names read as far as `claude/aaa-old`.
  await repositoryViewStore(request.db).write('1\0heads', { heads: [{ name: 'claude/aaa-old', sha: tipSha(1), at: Date.parse('2026-01-01T00:00:00Z') },
    { name: 'main', sha: a, at: Date.parse('2026-10-15T01:00:00Z') }], defaultBranch: 'main', tags: [], cut: true }, Date.now())
  const { body } = await request({ repoId: '1' })
  assert.deepEqual(body.branches.map(branch => branch.name), ['claude/zzz-newest', 'claude/magical-mayer-83oicz', 'claude/aaa-old', 'codex/try-lazy-trees',
    'neo/try-pnpm', 'dependabot/npm_and_yarn/ws-8.21.0'])
  assert.deepEqual(prefixes.toSorted(), AGENT_BRANCH_PREFIXES.map(prefix => `refs/heads/${prefix}`).toSorted())
  assert.equal(queries(asked, HEADS).length, 0, 'the branches kept not read again')
})

test('the agents\' branches\' tips kept as their marks were read: one kept by older rules looked up again', async t => {
  const request = await fixture(t)
  const asked = mockGraphql(t, graphql)
  const kept = branchTipStore(request.db)
  await kept.write(`1\0${AGENT_MARKS_READ}\0${tipSha(1)}`, { marks: sessionSignals, author: null }, Date.now())
  await kept.write(`1\0${AGENT_MARKS_READ - 1}\0${tipSha(3)}`, { marks: sessionSignals, author: null }, Date.now())
  const { body } = await request({ repoId: '1' })
  assert.deepEqual(tipsAsked(asked), [2, 3, 4, 6, 7].map(tipSha).toSorted(), 'the one kept by these rules not again')
  assert.deepEqual(body.branches.find(branch => branch.name === 'claude/aaa-old').signals.sessions, sessionSignals.sessions)
  assert.deepEqual(body.branches.find(branch => branch.name === 'claude/zzz-newest').signals.sessions, [])
})

test('what each query tells of branches\' tips, and of the commits a pull request brought, is kept in one write', async t => {
  const request = await fixture(t)
  mockGraphql(t, graphql)
  const writes = []
  for (const name of ['setUpstreamCacheEntry', 'setUpstreamCacheEntries']) {
    const write = request.db[name]
    t.mock.method(request.db, name, (...args) => { writes.push(...Array.isArray(args[0]) ? [[args[0][0][0], args[0].length]] : [[args[0], 1]]); return write.apply(request.db, args) })
  }
  await request({ repoId: '1' })
  const of = type => writes.flatMap(([key, rows]) => key.startsWith(`repository/${type}/`) ? [rows] : [])
  assert.deepEqual([of('branch-tips'), of('commit-pulls').length, of('commit-pulls')[0] > 1], [[6], 1, true])
})

test('a read of the pull requests the Pulse left not finished, those kept no longer fresh: the Agents tab reads it on as the Pulse would, never cut short', async t => {
  const request = await fixture(t)
  const now = Math.floor(Date.now() / 60_000) * 60_000
  // A thousand, a minute apart, the newest now, a hundred a page.
  const pulls = Array.from({ length: 1000 }, (_, at) => pullNode(1000 - at, { updatedAt: new Date(now - at * 60_000).toISOString() }))
  mockGraphql(t, pullPages(pulls, graphql))
  // Its first page read a minute ago, by the Pulse, for the year.
  const since = pulseSince(52, now)
  await keepPulls(request, { rows: Array.from({ length: 100 }, (_, at) => keptPull(1000 - at, now - at * 60_000)), since, through: null,
    next: { after: '100', from: now, stop: since, read: 100, to: now - 99 * 60_000 } }, Date.now() - 60_000)
  await request({ repoId: '1' })
  const { value } = await pullListStore(request.db).read(PULLS_KEPT)
  assert.deepEqual([value.next?.after, value.next?.read, 'reach' in value], ['600', 600, false], 'five pages on, the year still read whole')
})

test('the pull requests kept stay as they were once GitHub fails a page of those updated since, are kept no longer once it refuses one, though it answered one before it', async t => {
  t.mock.method(console, 'warn', () => {})
  const request = await fixture(t)
  const now = Math.floor(Date.now() / 60_000) * 60_000
  const pulls = Array.from({ length: 150 }, (_, at) => pullNode(150 - at, { updatedAt: new Date(now - at * 60_000).toISOString() }))
  const listing = pullPages(pulls, graphql)
  let failure = TIMED_OUT
  mockGraphql(t, body => body.query.includes(PULLS_LISTED) && body.variables.after ? failure : listing(body))
  const store = pullListStore(request.db)
  await keepPulls(request, { rows: [], since: pulseSince(52, now), through: now - 100 * 60_000, next: null }, now - 3 * 60_000)
  const kept = await store.read(PULLS_KEPT)
  assert.equal((await request({ repoId: '1', part: 'pulls' })).status, 200)
  await request.settled()
  assert.deepEqual(await store.read(PULLS_KEPT), kept)
  failure = { errors: [{ type: 'FORBIDDEN' }] }
  assert.equal((await request({ repoId: '1', part: 'pulls' })).status, 200)
  await request.settled()
  assert.equal(await store.read(PULLS_KEPT), null)
})

test('those updated since the pull requests were read, GitHub limiting a page of them: all kept are told, as stale, till they are read, one opened meanwhile too', async t => {
  t.mock.method(console, 'warn', () => {})
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-16T00:00:00Z') })
  const request = await fixture(t)
  const later = ms => { t.mock.timers.setTime(Date.now() + ms) }
  const listed = (at, number, apart) => pullNode(number, { updatedAt: new Date(Date.now() - at * apart).toISOString(), headRefName: 'codex/work' })
  const pulls = Array.from({ length: 125 }, (_, at) => listed(at, 125 - at, 3_600_000))
  const listing = pullPages(pulls, graphql)
  let limited = false
  const asked = mockGraphql(t, body => limited && body.variables.after === '10' ? { errors: [{ type: 'RATE_LIMITED' }] } : listing(body))
  const pages = () => queries(asked.splice(0), 'mergedAt').map(({ variables: { first, after } }) => [first, Number(after ?? 0)])
  const ask = async again => {
    const { body } = await request({ repoId: '1', part: 'pulls', ...again ? { again: '1' } : {} })
    await request.settled()
    return [body.pulls.length, body.reading, 'stale' in body, pages()]
  }
  for (let body = null; !body || body.reading;) ({ body } = await request({ repoId: '1', part: 'pulls', ...body ? { pulls: body.after } : {} }))
  asked.length = 0
  later(2 * DAY)
  pulls.unshift(...pulls.splice(-25).map(({ number }, at) => listed(at, number, 60_000)))
  limited = true
  assert.deepEqual(await ask(), [125, false, true, [[10, 0], [100, 10]]])
  assert.deepEqual(await ask(true), [125, false, true, []], 'GitHub asked nothing till it allows it')
  limited = false
  later(DAY)
  pulls.unshift(listed(0, 126, 0))
  assert.deepEqual(await ask(true), [126, false, false, [[10, 0], [100, 10]]])
})

test('a commit\'s message\'s marks kept with the history as it is read; Claude\'s address, an agent\'s account told of it as it is answered; none where none is', () => {
  const ada = { name: 'Ada', email: 'ada@example.com', user: { login: 'ada', databaseId: 7 } }
  const node = (message, author = ada) => ({ oid: a, message, committedDate: '2026-10-15T00:00:00Z', additions: 1, deletions: 0, author, authors: { nodes: [author] },
    parents: { nodes: [] } })
  const linked = graphCommit(node(`Fix it\n\nClaude-Session: ${session}`))
  assert.deepEqual([linked.marks.sessions, historyMarks(linked).sessions], [['session_01MamW9SFrduHwBFipxyjRnn'], ['session_01MamW9SFrduHwBFipxyjRnn']])
  // Its author's, Claude's or an agent's, not kept: told by the agents the app knows as it is answered.
  const [claude, copilot] = [graphCommit(node('Tidy', { name: 'Claude', email: 'noreply@anthropic.com', user: null })),
    graphCommit(node('Move', { name: 'Copilot', email: '198982749+Copilot@users.noreply.github.com', user: null }))]
  assert.deepEqual([claude.marks, copilot.marks, claude.authorEmail], [undefined, undefined, 'noreply@anthropic.com'])
  assert.deepEqual([historyMarks(claude).claude, historyMarks(copilot).agents], [true, ['copilot']])
  const plain = graphCommit(node('By hand'))
  assert.deepEqual(['marks' in plain, plain.marked, historyMarks(plain)], [false, AGENT_MARKS_READ, null])
})

test('an answer an older server kept, as it read and told agents then, is not sent: read again', async t => {
  const request = await fixture(t)
  const asked = mockGraphql(t, graphql)
  // Kept a minute ago by a server before the reads were versioned.
  await repositoryReadStore(request.db).write('1\0agents\0\0', { pulls: [], commits: [], issues: [], branches: [], agents: [], more: false,
    after: { pulls: null, commits: null } }, Date.now() - 60_000)
  const { status, body } = await request({ repoId: '1' })
  assert.equal(status, 200)
  assert.ok(asked.length > 0, 'read of GitHub')
  assert.ok(body.commits.some(commit => commit.oid === 'f'.repeat(40)))
})

test('a later page reads on from the cursors it names alone, without issues and branches again', async t => {
  const request = await fixture(t)
  const asked = mockGraphql(t, () => ({ data: { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [pullNode(800, {}), pullNode(700, {})] } } } }))
  // Below the one it names, of those kept: all the repository has, none left.
  const { body } = await request({ repoId: '1', pulls: `${Date.parse('2026-10-15T00:00:00Z')}.750` })
  assert.equal(asked.length, 1, 'no branches read again')
  assert.deepEqual(asked[0].variables, { owner: 'org', name: 'repo', after: null, first: 100 })
  assert.deepEqual([body.pulls.map(pull => pull.number), body.commits, body.issues, body.branches, body.more], [[700], [], undefined, undefined, false])
  // One an older server gave, GitHub's: from the newest, as kept.
  assert.deepEqual((await request({ repoId: '1', pulls: cursor })).body.pulls.map(pull => pull.number), [800, 700])
  assert.equal(asked.length, 1, 'those kept fresh, not read again')
  // The default branch's commits read on from where those listed stopped,
  // its history alone read, from each commit named.
  assert.equal((await request({ repoId: '1', commits: [b, c].join(',') })).status, 200)
  assert.deepEqual([asked.length, asked.at(-1).variables], [2, { owner: 'org', name: 'repo', o0: b, o1: c }])
  // One an older server gave, GitHub's, on from its commit.
  assert.equal((await request({ repoId: '1', commits: `${'d'.repeat(40)} 99` })).status, 200)
  assert.deepEqual(asked.at(-1).variables, { owner: 'org', name: 'repo', o0: 'd'.repeat(40) })
})

test('each part is asked for apart, reading what it tells alone, all together what one answer holds of the year; kept, a part asked again reads nothing', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-16T00:00:00Z') })
  const nodes = firstPage().data.repository.pullRequests.nodes.slice(0, 9)
  const request = await fixture(t)
  const asked = mockGraphql(t, pullPages(nodes, graphql))
  const whole = (await request({ repoId: '1' })).body
  const apart = await fixture(t)
  asked.length = 0
  const pulls = await apart({ repoId: '1', part: 'pulls' })
  assert.equal(pulls.status, 200)
  assert.deepEqual([asked.length, queries(asked, PULLS_LISTED).length], [1, 1], 'the pull requests alone')
  // The one no agent took part in, on a branch of its own, is not told, but counted among those read.
  assert.deepEqual(pulls.body.pulls, whole.pulls.filter(({ number }) => number !== 188))
  assert.deepEqual([pulls.body.reading, pulls.body.read, pulls.body.highest, pulls.body.after, pulls.body.more], [false, 9, 921, null, false])
  assert.doesNotMatch(JSON.stringify(pulls.body), /"merged":|Generated with/u)
  asked.length = 0
  const branches = await apart({ repoId: '1', part: 'branches' })
  assert.deepEqual([branches.body.branches, queries(asked, 'issues(').length, queries(asked, 'history(').length], [whole.branches, 0, 0])
  const issues = await apart({ repoId: '1', part: 'issues' })
  assert.deepEqual(issues.body.issues, whole.issues)
  asked.length = 0
  const commits = await apart({ repoId: '1', part: 'commits' })
  assert.deepEqual([queries(asked, 'issues(').length, queries(asked, 'refs(refPrefix').length, queries(asked, PULLS_LISTED).length], [0, 0, 0])
  assert.deepEqual(commits.body.commits, whole.commits)
  assert.equal(commits.body.reading, null)
  assert.equal(typeof commits.body.after, 'string', 'those before the year go on from where it stops')
  for (const { body } of [pulls, branches, issues, commits]) assert.deepEqual(body.agents, whole.agents)
  asked.length = 0
  for (const [part, { body }] of Object.entries({ pulls, branches, issues, commits })) assert.deepEqual((await apart({ repoId: '1', part })).body, body)
  assert.equal(asked.length, 0)
})

test('a year of pull requests is told as it is read, a page first, then a few an answer, agents\' alone; past it, every one GitHub\'s search finds, how many said', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-16T00:00:00Z') })
  const request = await fixture(t)
  const at = number => new Date(Date.now() - (1500 - number) * 3_600_000 * 7).toISOString()
  // 1500, seven hours apart, one in fifty an agent's: 1251 in the year.
  const pulls = Array.from({ length: 1500 }, (_, index) => pullNode(1500 - index, { updatedAt: at(1500 - index), headRefName: index % 50 === 0 ? `codex/b-${1500 - index}` : `fix/${1500 - index}` }))
  const asked = mockGraphql(t, pullPages(pulls, body => body.query.includes(SEARCH) ? { data: { search: { nodes: pulls.slice(1300, 1310) } } } : graphql(body)))
  const told = []
  let body = null
  const answers = []
  do {
    const before = asked.length
    body = (await request({ repoId: '1', part: 'pulls', ...body ? { pulls: body.after } : {} })).body
    answers.push([queries(asked.slice(before), 'mergedAt').length, body.read])
    told.push(...body.pulls.map(pull => pull.number))
    assert.equal(body.highest, 1500)
  } while (body.reading && answers.length < 20)
  assert.deepEqual(answers.slice(0, -1), [[1, 100], [5, 600], [5, 1100]])
  assert.equal(asked[1].variables.after, '100', 'nothing but a page asked for the first')
  assert.equal(body.reading, false)
  assert.ok(body.read >= 1240 && body.read < 1500, `${body.read} read of the year`)
  assert.deepEqual(told, Array.from({ length: 25 + 1 }, (_, index) => 1500 - index * 50).filter(number => number >= 1500 - body.read + 1))
  // The year kept, an answer holds all of it.
  const listed = queries(asked, PULLS_LISTED).length
  const again = (await request({ repoId: '1', part: 'pulls' })).body
  assert.deepEqual([again.pulls.map(pull => pull.number), again.reading, again.read, again.after], [told, false, body.read, body.after])
  assert.equal(queries(asked, PULLS_LISTED).length, listed)
  const past = (await request({ repoId: '1', part: 'pulls', pulls: again.after })).body
  assert.deepEqual([past.pulls.length, past.past, past.reading, past.after], [10, 10, false, null], 'told whole, for who it is on the same branch as is not known')
})

test('two readers asking for more of the year at once are both answered by one read of it', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-16T00:00:00Z') })
  const request = await fixture(t)
  const pulls = Array.from({ length: 1000 }, (_, at) => pullNode(1000 - at, { updatedAt: new Date(Date.now() - at * 3_600_000).toISOString(), headRefName: 'codex/work' }))
  const asked = mockGraphql(t, pullPages(pulls, graphql))
  const more = { repoId: '1', part: 'pulls', pulls: (await request({ repoId: '1', part: 'pulls' })).body.after }
  asked.length = 0
  const answers = await Promise.all([request(more), request(more)])
  assert.deepEqual(answers.map(({ body }) => [body.pulls.length, body.read, body.reading]), [[500, 600, true], [500, 600, true]])
  assert.equal(queries(asked, 'mergedAt').length, 5)
})

test('what was kept days ago is told at once, as of when it was read, and read again behind it, the next answer as it is now', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-16T00:00:00Z') })
  const request = await fixture(t)
  const nodes = [pullNode(4, { headRefName: 'codex/four' }), pullNode(3, { headRefName: 'codex/three', updatedAt: '2026-10-14T00:00:00Z' })]
  const asked = mockGraphql(t, body => pullPages(nodes, graphql)(body))
  const parts = ['pulls', 'commits', 'branches', 'issues']
  for (const part of parts) await request({ repoId: '1', part })
  await request.settled()
  const read = Date.now()
  t.mock.timers.setTime(read + 9 * DAY)
  nodes.unshift(pullNode(5, { headRefName: 'claude/pr-6-review', updatedAt: '2026-10-24T00:00:00Z' }), pullNode(6, { updatedAt: '2026-10-23T00:00:00Z' }))
  // GitHub held till each is answered.
  const release = holdGraphql(t)
  asked.length = 0
  for (const part of parts) assert.equal((await request({ repoId: '1', part })).body.stale, read, part)
  assert.deepEqual((await request({ repoId: '1', part: 'pulls' })).body.pulls.map(pull => pull.number), [4, 3])
  release()
  await request.settled()
  const { body } = await request({ repoId: '1', part: 'pulls' })
  assert.deepEqual([body.pulls.map(pull => pull.number), 'stale' in body], [[5, 6, 4, 3], false], 'the pull request an agent\'s branch is named for with it')
  for (const part of parts) assert.equal('stale' in (await request({ repoId: '1', part })).body, false, part)
})

test('a part asked for again is told once read again: a pull request updated since, a branch pushed; not where GitHub has its reader wait, nor what it refuses', async t => {
  let now = Date.parse('2026-10-16T00:00:00Z')
  t.mock.timers.enable({ apis: ['Date'], now })
  const request = await fixture(t)
  let failing = null
  const nodes = [pullNode(4, { headRefName: 'codex/four' })], pushed = []
  const asked = mockGraphql(t, body => {
    if (failing) return failing()
    if (!body.query.includes('branches: refs')) return pullPages(nodes, graphql)(body)
    return { data: { repository: { defaultBranchRef: { name: 'main', target: { oid: a, committedDate: null } }, tags: { nodes: [] },
      branches: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: pushed.map((name, at) => ({ name, target: { oid: tipSha(at + 1), committedDate: '2026-10-15T00:00:00Z' } })) } } } }
  })
  const told = async (part, again = true) => {
    const { status, body } = await request({ repoId: '1', part, ...again ? { again: '1' } : {} })
    return [status === 200 ? body[part].map(item => item.number ?? item.name) : body.error, 'stale' in body]
  }
  const each = again => Promise.all(['pulls', 'branches'].map(part => told(part, again)))
  await each(false)
  await request.settled()
  t.mock.timers.setTime(now += 3 * 60_000)
  nodes.unshift(pullNode(5, { headRefName: 'claude/five', updatedAt: '2026-10-15T12:00:00Z' }))
  pushed.push('codex/six')
  assert.deepEqual(await each(), [[[5, 4], false], [['codex/six'], false]])
  await request.settled()
  t.mock.timers.setTime(now += 3 * 60_000)
  t.mock.method(console, 'warn', () => {})
  failing = () => Response.json({ message: 'You have exceeded a secondary rate limit' }, { status: 403, headers: { 'retry-after': '60' } })
  assert.deepEqual(await told('pulls'), [[5, 4], true])
  await request.settled()
  asked.length = 0
  assert.deepEqual(await each(), [[[5, 4], true], [['codex/six'], true]])
  assert.equal(asked.length, 0)
  t.mock.timers.setTime(now += 61_000)
  failing = () => ({ errors: [{ type: 'FORBIDDEN' }] })
  assert.deepEqual(await told('pulls'), ['github-status-403', false])
  assert.equal(await pullListStore(request.db).read(PULLS_KEPT), null)
})

test('one waiting for a part who may no longer read it is told so, five seconds gone by or once it is read', async t => {
  mockWaits(t, Date.parse('2026-10-16T00:00:00Z'))
  const request = await fixture(t)
  const other = await signIn(request.db, 'other', { role: 'admin', tokens: userTokens, githubUserId: 2, config: lasting })
  mockGraphql(t, graphql)
  const parts = ['pulls', 'commits', 'branches', 'issues'].map(part => ({ repoId: '1', part, again: '1' }))
  await Promise.all(parts.map(query => request(query)))
  await request.settled()
  for (const ends of [() => t.mock.timers.tick(5000), release => { release() }]) {
    t.mock.timers.setTime(Date.now() + 61 * 60_000)
    const release = holdGraphql(t)
    assert.deepEqual(await deniedMeanwhile(request, other, parts, () => ends(release)), parts.map(() => ({ status: 403, body: { error: 'forbidden' } })))
    release()
    await request.settled()
  }
})

test('the parts a reader comes back to are told as kept, then, asked for again, as they are: what they are made of read again too, however lately another tab read it', async t => {
  let now = Date.parse('2026-10-16T00:00:00Z')
  t.mock.timers.enable({ apis: ['Date'], now })
  const request = await fixture(t)
  const nodes = [pullNode(4, { headRefName: 'codex/four' })], pushed = []
  const commits = [b, a].map(oid => ({ oid, message: `By ${oid[0]}\n\nClaude-Session: ${session}`, committedDate: '2026-10-15T00:00:00Z', additions: 1, deletions: 0,
    author: { name: 'Ada', email: 'ada@example.com', date: '2026-10-15T00:00:00Z', user: null }, authors: { nodes: [] }, parents: { nodes: oid === b ? [{ oid: a }] : [] } }))
  let main = a
  mockGraphql(t, body => {
    if (body.query.includes('branches: refs')) {
      return { data: { repository: { defaultBranchRef: { name: 'main', target: { oid: main, committedDate: null } }, tags: { nodes: [] }, branches: { pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [['main', main], ...pushed.map((name, at) => [name, tipSha(at + 1)])].map(([name, oid]) => ({ name, target: { oid, committedDate: '2026-10-15T00:00:00Z' } })) } } } }
    }
    if (body.query.includes(AUTHORED)) return { data: { repository: { object: { history: { nodes: [] } } } } }
    if (body.query.includes(HISTORY)) {
      return { data: { repository: answerEach(body.variables, 'b', top => ({ history: { pageInfo: { hasNextPage: false }, nodes: commits.slice(commits.findIndex(({ oid }) => oid === top)) } })) } }
    }
    return body.query.includes('defaultBranchRef { target { oid } }') ? { data: { repository: { defaultBranchRef: { target: { oid: main } } } } } : pullPages(nodes, graphql)(body)
  })
  const each = more => Promise.all(['pulls', 'branches', 'commits'].map(async part => {
    const { body } = await request({ repoId: '1', part, ...more })
    return [body[part].map(item => item.number ?? item.name ?? item.title), 'stale' in body]
  }))
  await each()
  await request.settled()
  // The Commits tab reads the branches again, and the parts with it.
  t.mock.timers.setTime(now += 3 * 60_000)
  await request({ repoId: '1', all: 'true', fresh: 'true' }, { path: 'history' })
  await each({ again: '1' })
  await request.settled()
  t.mock.timers.setTime(now += 40_000)
  nodes.unshift(pullNode(5, { headRefName: 'claude/five', updatedAt: '2026-10-16T00:03:10Z' }))
  pushed.push('codex/six')
  main = b
  assert.deepEqual(await each(), [[[4], false], [[], false], [['By a'], false]])
  assert.deepEqual(await each({ renew: '1' }), [[[4], true], [[], true], [['By a'], true]])
  assert.deepEqual(await each({ again: '1' }), [[[5, 4], false], [['codex/six'], false], [['By b', 'By a'], false]])
})

test('the default branch\'s head and agents\' branches kept are read again where a pull request was updated, not where an issue was', async t => {
  let now = Date.parse('2026-10-16T00:00:00Z')
  t.mock.timers.enable({ apis: ['Date'], now })
  const request = await fixture(t)
  const moved = { pulls: 1, issues: 1 }
  const latest = at => ({ totalCount: 5, nodes: [{ updatedAt: `2026-10-15T00:00:0${at}Z` }] })
  const asked = mockGraphql(t, body => body.query.includes('pushedAt') ? stampAnswer({ pullRequests: latest(moved.pulls), issues: latest(moved.issues) }) : graphql(body))
  const later = async part => {
    t.mock.timers.setTime(now += 3 * 60_000)
    asked.length = 0
    await request({ repoId: '1', part })
    await request.settled()
    return ['defaultBranchRef { target { oid } }', 'branches: refs', 'pushedAt'].map(name => queries(asked, name).length)
  }
  for (const [part, read] of [['commits', [1, 0]], ['branches', [0, 2]]]) {
    await later(part)
    assert.deepEqual(await later(part), [...read, 1], `${part}: no stamp kept with a first read`)
    moved.issues++
    assert.deepEqual(await later(part), [0, 0, 1], part)
    moved.pulls++
    assert.deepEqual(await later(part), [...read, 1], part)
  }
})

test('a part read again of what was kept before the repository changed isn\'t kept as of the change: it is read again once it is stale, not an hour later', async t => {
  let now = Date.parse('2026-10-16T00:00:00Z')
  t.mock.timers.enable({ apis: ['Date'], now })
  const later = seconds => t.mock.timers.setTime(now += seconds * 1000)
  const request = await fixture(t)
  let changes = 0
  const change = () => { changes++; later(10) }
  const main = () => ({ name: 'main', target: { oid: String(changes).padStart(40, 'a'), committedDate: '2026-10-15T00:00:00Z' } })
  mockGraphql(t, ({ query, variables }) => {
    if (query.includes('pushedAt')) return stampAnswer({ pushedAt: changes, issues: { totalCount: changes, nodes: [{ updatedAt: changes }] } })
    if (query.includes('defaultBranchRef { target { oid } }')) return { data: { repository: { defaultBranchRef: main() } } }
    if (query.includes(HEADS)) {
      return { data: { repository: { defaultBranchRef: main(), tags: { nodes: [] }, branches: { nodes: [main(), ...Array.from({ length: changes }, (_, at) => ({ ...main(), name: `claude/${at + 1}` }))] } } } }
    }
    if (query.includes('issues(')) {
      const nodes = Array.from({ length: changes }, (_, at) => ({ number: at + 1, title: 'Issue', state: 'OPEN', createdAt: null, updatedAt: new Date(now - (changes - at) * 1000).toISOString(), author: null }))
      return { data: { repository: { issues: { nodes: nodes.toReversed() } } } }
    }
    if (query.includes(AUTHORED)) return { data: { repository: { object: { history: { nodes: [] } } } } }
    if (query.includes(HISTORY)) return { data: { repository: answerEach(variables, 'b', oid => ({ history: { nodes: [commitNode(oid, `By ${oid.slice(-1)}\n\nClaude-Session: ${session}`, { parents: { nodes: [] } })] } })) } }
    return query.includes('pullRequests(states') ? { data: { repository: { pullRequests: { nodes: [] } } } } : graphql({ query, variables })
  })
  const ask = async (query, path) => { const { body } = await request({ repoId: '1', ...query }, { path }); await request.settled(); return body }
  const parts = { branches: ({ branches }) => branches.length, commits: ({ commits }) => Number(commits[0].title.at(-1)), issues: ({ issues }) => issues.length }
  for (const [part, changed] of Object.entries(parts)) {
    await ask({ part })
    later(3 * 60)
    // What it is made of, read as another tab opens, a moment before the change.
    await ask(...part === 'issues' ? [{}] : [{ all: 'true', fresh: 'true' }, 'history'])
    change()
    await ask({ part })
    later(3 * 60)
    await ask({ part })
    assert.equal(changed(await ask({ part })), changes, part)
  }
})

test('a part is not kept as unchanged by a stamp told before where GitHub fails the next', async t => {
  let now = Date.parse('2026-10-16T00:00:00Z')
  t.mock.timers.enable({ apis: ['Date'], now })
  const request = await fixture(t)
  let failing = false
  const asked = mockGraphql(t, body => body.query.includes('pushedAt') ? failing ? TIMED_OUT : stampAnswer() : graphql(body))
  const later = async () => {
    t.mock.timers.setTime(now += 3 * 60_000)
    asked.length = 0
    await request({ repoId: '1', part: 'branches' })
    await request.settled()
    return queries(asked, 'branches: refs').length > 0
  }
  await later()
  assert.deepEqual([await later(), await later()], [true, false])
  failing = true
  assert.equal(await later(), true)
})

test('the commits agents\' own accounts authored are asked for beside the walk of the default branch\'s, and may both fail', async t => {
  const request = await fixture(t)
  const events = []
  let failing = true
  mockGraphql(t, async body => {
    const kind = body.query.includes(AUTHORED) ? 'authored' : body.query.includes(HISTORY) ? 'walk' : null
    if (kind !== null) {
      events.push(`${kind} asked`)
      for (let turns = 0; turns < 5; turns++) await setImmediate()
      events.push(`${kind} told`)
    }
    return failing && !body.query.includes('defaultBranchRef { target { oid } }') ? { errors: [{ message: 'Something went wrong while executing your query.' }] } : graphql(body)
  })
  assert.equal((await request({ repoId: '1', part: 'commits' })).status, 502)
  failing = false
  events.length = 0
  const { body } = await request({ repoId: '1', part: 'commits' })
  assert.ok(events.indexOf('authored asked') < events.indexOf('walk told'), events.join(', '))
  assert.ok(body.commits.some(commit => commit.oid === 'f'.repeat(40)), 'one it alone tells')
})

test('the default branch\'s year of commits is told as far as it is read, how many so far, and read on behind each answer', async t => {
  const request = await fixture(t)
  const now = Date.now()
  const sha = at => at.toString(16).padStart(40, '0')
  const all = Array.from({ length: 1300 }, (_, at) => ({ oid: sha(at + 1), message: at % 100 === 0 ? `Work ${at}\n\nClaude-Session: ${session}` : `By hand ${at}`, committedDate: new Date(now - at * 3_600_000).toISOString(),
    additions: 1, deletions: 0, author: { name: 'Ada', email: 'ada@example.com', date: new Date(now - at * 3_600_000).toISOString(), user: { login: 'ada', databaseId: 7 } },
    authors: { nodes: [{ name: 'Ada', email: 'ada@example.com', user: { login: 'ada', databaseId: 7 } }] }, parents: { nodes: at === 1299 ? [] : [{ oid: sha(at + 2) }] } }))
  mockGraphql(t, body => {
    // Its windows of time GitHub fails to read: a page at a time.
    if (body.query.includes('since: $s0')) return { errors: [{ message: 'Something went wrong while executing your query.' }] }
    if (body.query.includes(AUTHORED)) return { data: { repository: { object: { history: { nodes: [] } } } } }
    if (body.query.includes(HISTORY)) {
      return { data: { repository: answerEach(body.variables, 'b', top => ({ history: { pageInfo: { hasNextPage: true }, nodes: all.slice(all.findIndex(({ oid }) => oid === top)).slice(0, 100) } })) } }
    }
    return body.query.includes('defaultBranchRef { target { oid } }') ? { data: { repository: { defaultBranchRef: { target: { oid: all[0].oid } } } } } : graphql(body)
  })
  const first = (await request({ repoId: '1', part: 'commits' })).body
  assert.ok(first.reading > 0 && first.reading < 1300, `${first.reading} read`)
  assert.deepEqual([first.commits.length, first.after], [Math.ceil(first.reading / 100), null])
  const seen = [first.reading]
  let body = first
  for (let asks = 0; asks < 12 && body.reading !== null; asks++) {
    body = (await request({ repoId: '1', part: 'commits' })).body
    await request.settled()
    if (body.reading !== null) seen.push(body.reading)
  }
  assert.equal(body.reading, null)
  assert.deepEqual(seen, seen.toSorted((one, other) => one - other))
  assert.equal(body.commits.length, 13, 'the year whole')
})

test('the pull requests a session may hold: an agent\'s, by its marks or branch, those from its branch, and the one its branch is named for', () => {
  const row = (number, head, { fork = null, marks } = {}) => ({ number, head, fork, signals: signals(marks) })
  const rows = [row(9, 'claude/one'), row(8, 'fix/a', { marks: { agents: ['neo'] } }), row(7, 'fix/a'), row(6, 'fix/a', { fork: 'ada' }), row(5, 'claude/pr-4-review'), row(4, 'fix/b'),
    row(3, 'fix/c'), row(2, null), row(1, null, { marks: { claude: true } })]
  assert.deepEqual([...sessionPulls(rows)].map(({ number }) => number), [9, 8, 7, 5, 4, 1])
})

test('agents\' work is read only with a token by a reader whose grants reach the whole repository; a cursor that isn\'t one is a bad request', async t => {
  mockGraphql(t, graphql)
  assert.deepEqual(await (await fixture(t, { tokens: null }))({ repoId: '1' }), { status: 403, body: { error: 'github-token-required' } })
  assert.deepEqual(await (await fixture(t, { role: 'manage' }))({ repoId: '1' }), { status: 404, body: { error: 'no-directory' } })
  const request = await fixture(t)
  for (const query of [{ repoId: '0' }, { repoId: '1', pulls: 'a b' }, { repoId: '1', commits: '' }, { repoId: '1', commits: 'a b' },
    { repoId: '1', part: 'all' }, { repoId: '1', part: 'branches', pulls: '9.1' }, { repoId: '1', part: 'commits', pulls: '9.1' }, { repoId: '1', part: 'pulls', commits: a },
    { repoId: '1', pulls: `${'c'.repeat(40)} 99` }, { repoId: '1', commits: Array.from({ length: 101 }, () => a).join(',') }]) assert.equal((await request(query)).status, 400, JSON.stringify(query))
  assert.equal((await request({ repoId: '1' }, { method: 'POST' })).status, 405)
})
