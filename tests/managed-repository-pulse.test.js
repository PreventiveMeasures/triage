import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { namedAccounts } from '../common/managed/github-logins.ts'
import { COAUTHORS_READ } from '../server-managed/commit-coauthors.ts'
import { historyPageStore, issueListStore, pullListStore, pulseWalkStore, repositoryReadStore, repositoryViewStore } from '../server-managed/npm-kept.ts'
import { pullsReadTo } from '../server-managed/repository-agents.ts'
import { historyFrom } from '../server-managed/repository-history.ts'
import { keptWalk } from '../server-managed/pulse-walk.ts'
import { PULSE_YEAR_VERSION, StatsPending, YEAR_COMMITS, commitStats, periodStats, pulseSince, repositoryActivity, repositoryLines, repositoryStats, withLines, yearCommits }
  from '../server-managed/repository-pulse.ts'
import { agentCommits, agentMerges, directCommits, sameMerges } from '../server-managed/agent-merges.ts'
import { ISSUES_LIST_READ_VERSION, readPulls } from '../server-managed/repository-pulls.ts'
import { releaseChanges, releaseCommits } from '../server-managed/release-commits.ts'
import { keptPages, keptRows } from './_managed-kept.js'
import { config, mockGithub, userTokens } from './_managed-repository.js'
import { PULLS_KEPT, PULLS_LISTED, STARTS, answerEach, askedOf, holdGraphql, keptPull, mockGraphql, pullPages, stampAnswer } from './_managed-repository-graphql.js'
import { deniedMeanwhile, mockWaits, repositoryRoute } from './_managed-repository-routes.js'
import { signIn } from './_managed-server.js'

const HOUR = 3_600_000
const DAY = 24 * HOUR
const WEEK = 7 * DAY
const MERGES_KEPT = `1\0pulse-merges\0${PULSE_YEAR_VERSION}`

// A year's weeks as GitHub's statistics count them, in seconds: the oldest,
// the latest, and one before the year.
const [w0, w1, older] = [1_757_808_000, 1_757_808_000 + WEEK / 1000, 1_757_808_000 - 60 * WEEK / 1000]
const stats = {
  commit_activity: [{ week: w1, days: [0, 1, 2, 0, 0, 0, 0], total: 3 }, { week: w0, days: [1, 0, 0, 0, 0, 0, 0, 9], total: 1 }, { week: 'x' }],
  code_frequency: [[w0, 10, -4], [w1, 5, -1], [older, 100, -100]],
  contributors: [
    { author: { login: 'ada', id: 7 }, weeks: [{ w: older, a: 9, d: 9, c: 9 }, { w: w1, a: 3, d: 1, c: 2 }, { w: w0, a: 0, d: 0, c: 0 }] },
    { author: { login: 'grace' }, weeks: [{ w: w0, a: 1, d: 0, c: 5 }] },
    { author: null, weeks: [{ w: w0, a: 1, d: 0, c: 50 }] },
    { author: { login: 'not a login!' }, weeks: [{ w: w0, a: 1, d: 0, c: 50 }] },
    { author: { login: 'linus' }, weeks: [{ w: older, a: 1, d: 0, c: 50 }] },
  ],
  punch_card: [[0, 9, 4], [6, 23, 2], [7, 0, 9], [1, 24, 1], [2, 3, -1]],
}

// The default branch, `length` commits `step` apart (an hour) from `now`,
// each the parent of the one before, its lines and its author's time two
// hours east of UTC; its head the first.
const shaOf = at => at.toString(16).padStart(40, '0')
const chain = (length, now, step = HOUR) => Array.from({ length }, (_, at) => ({ oid: shaOf(at), message: `Commit ${at}`,
  committedDate: new Date(now - at * step).toISOString(), additions: at % 5, deletions: 1,
  author: { name: 'Ada', date: new Date(now - at * step + 2 * HOUR).toISOString().replace('Z', '+02:00'), user: { login: 'ada', databaseId: 7 } },
  parents: { nodes: at + 1 < length ? [{ oid: shaOf(at + 1) }] : [] } }))

// GitHub, as the pulse reads it: each statistic answered by `answer`, the
// default branch's head and history from `commits` (as many as a hundred
// from each commit asked, or of each window of time asked, unless not
// `windows`, failed), each commit's files by `files` (its paths, by its id),
// and other GraphQL (the period's searches) by `graphql`; `asked` the
// statistics and files asked and the GraphQL bodies.
function github(t, { answer = kind => Response.json(stats[kind]), commits = [], graphql = () => ({ data: {} }), files = {}, windows: readable = true } = {}) {
  const asked = []
  const answerGraphql = body => {
    const { query, variables } = body
    if (query.includes('defaultBranchRef { target { oid } }')) return { data: { repository: { defaultBranchRef: commits.length > 0 ? { target: { oid: commits[0].oid } } : null } } }
    // A window's commits, those made since its start (none, any time)
    // and until its end, a hundred after its cursor (a position here).
    if (query.includes('since: $s0')) {
      if (!readable) return { errors: [{ message: 'Something went wrong while executing your query.' }] }
      return { data: { repository: { object: answerEach(variables, 'w', (until, at) => {
        const [since, from] = [Date.parse(variables[`s${at}`] ?? '1970-01-01T00:00:00Z'), Number(variables[`a${at}`] ?? 0)]
        const within = commits.filter(commit => Date.parse(commit.committedDate) >= since && Date.parse(commit.committedDate) <= Date.parse(until))
        return { pageInfo: { hasNextPage: from + 100 < within.length, endCursor: String(from + 100) }, nodes: within.slice(from, from + 100) }
      }, 'u') } } }
    }
    if (query.includes('history(first:')) {
      return { data: { repository: answerEach(variables, 'b', top => {
        const from = commits.findIndex(commit => commit.oid === top)
        return from < 0 ? null : { history: { nodes: commits.slice(from, from + 100) } }
      }) } }
    }
    return graphql(body)
  }
  mockGithub(t, ({ pathname }, _, body) => {
    if (body) {
      asked.push(body)
      return answerGraphql(body)
    }
    const [, read, name] = /^\/repos\/org\/repo\/(commits|stats)\/(\w+)$/u.exec(pathname) ?? []
    // A commit's files, as Replay reads them.
    if (read === 'commits' && files[name]) {
      asked.push(`files ${name}`)
      return { files: files[name].map(filename => ({ filename, status: 'modified' })) }
    }
    if (read !== 'stats') return null
    asked.push(name)
    return answer(name)
  })
  return asked
}

// Of what was asked: the queries naming `part`, the commits whose files were
// read, and GitHub's statistics.
const queries = (asked, part = '') => asked.filter(item => typeof item === 'object' && item.query.includes(part))
const filesRead = asked => asked.filter(item => typeof item === 'string' && item.startsWith('files '))
const statistics = asked => asked.filter(item => typeof item === 'string' && !item.startsWith('files '))
const graphQueries = asked => queries(asked, 'history(first:').filter(item => !item.query.includes('since: $s0')).length
// The windows of time read (history-windows.ts readWindows), each a page.
const windowPages = asked => queries(asked, 'since: $s0').flatMap(item => askedOf(item.variables, 'u')).length
// The pages of pull requests read, but for the queries of where each starts.
const pullPagesRead = asked => queries(asked, PULLS_LISTED).filter(({ query }) => !query.includes(STARTS))
const mergedQueries = asked => pullPagesRead(asked).length

// The default branch's year since `since`, read of GitHub from `head`, on
// from the pages kept and what an earlier walk found (`known`).
const walkYear = (since, { head = shaOf(0), pages = keptPages(), need = since, known } = {}) =>
  yearCommits('org/repo', 'token', head, since, pages, globalThis.fetch, need, undefined, known)
// The `at`th of a chain as kept, its parent the next.
const walkedCommit = (at, committedAt, more = {}) => ({ sha: shaOf(at), parents: [shaOf(at + 1)], subject: '', authorName: null, authorLogin: null, committedAt,
  additions: 0, deletions: 0, authoredAt: null, authorZone: null, ...more })
const bySha = commits => new Map(commits.map(commit => [commit.sha, commit]))

// The year most tests count, its first Sunday; a commit of its second day as
// kept, Ada's; and a pull request merged then into the commit `merge`.
const FIRST = Date.UTC(2025, 9, 19)
const made = (sha, more = {}) => ({ sha, parents: ['p'], subject: '', authorName: 'Ada', authorLogin: 'ada', authorId: 7, committedAt: FIRST + DAY, named: [], ...more })
const mergedPull = (merge, { parents = 1, own = [], labels = [], ...more } = {}) => ({ updatedAt: new Date(FIRST + DAY).toISOString(), mergedAt: new Date(FIRST + DAY).toISOString(),
  headRefName: 'fix/x', labels: { nodes: labels.map(name => ({ name })) }, mergeCommit: { oid: shaOf(merge), parents: { totalCount: parents } },
  commits: { nodes: own.map(commit => ({ commit })) }, ...more })

// `pulls` as they are when listed (pullPages), one with no number given its
// merge commit's.
const mergedPulls = (pulls, other = () => ({ data: {} })) => body =>
  pullPages(pulls.map(pull => ({ number: Number.parseInt(pull.mergeCommit?.oid, 16), ...pull })), other)(body)
// The tags GitHub lists, each `[the commit tagged, when it was made]`; else
// `other` answers.
const tagged = (tags, other = () => ({ data: {} })) => body => body.query.includes('refs/tags/') ? { data: { repository: { refs: { pageInfo: { hasNextPage: false, endCursor: null },
  nodes: tags.map(([oid, committedDate]) => ({ target: { __typename: 'Commit', oid, committedDate } })) } } } } : other()
// A search's answer: as many merged, none listed.
const mergedCount = count => () => ({ data: { merged: { issueCount: count, nodes: [] } } })

// The pull requests read on from those `kept` (repository-pulls.ts
// readPulls), as far back as `need`, and what those merged since `since`
// brought (agentMerges); those updated since read just before, where `topped`.
const readMerges = async (since, kept = null, need = since, topped = false) => {
  const list = await readPulls('org/repo', 'token', since, kept?.list ?? null, globalThis.fetch, need, topped)
  return { ...agentMerges(list, since), list }
}

// Requests of the pulse, its reader signed in as long as the tests move on.
const fixture = (t, { serverless = false, ...options } = {}) =>
  repositoryRoute(t, 'pulse', { tokens: userTokens, config: { ...config, sessionTtlMs: 60 * DAY, serverless }, ...options })
// What the weeks of the year answered count, all told: its commits, their
// `additions`, or by the day those with agents (`agentDays`) or releases.
const yearTotal = (body, what = 'commits') => body.stats.weeks.flatMap(week => week[what]).reduce((sum, count) => sum + count, 0)
// What `store` keeps by `key` read three minutes ago, no longer fresh: removed
// first, the store keeping none older over it.
async function age(store, key) {
  const { value } = await store.read(key)
  await store.remove(key)
  await store.write(key, value, Date.now() - 3 * 60_000)
}

test('a commit read with GraphQL tells the lines it adds and removes, and when its author made it in their own time zone', async t => {
  const now = Date.UTC(2026, 9, 15, 12)
  const commits = chain(3, now)
  commits[1].author.date = '2026-10-15T06:00:00-05:30'
  commits[2].author.date = '2026-10-15T06:00:00Z'
  github(t, { commits })
  const { commits: read } = await historyFrom('org/repo', 'token', [commits[0].oid], keptPages())
  assert.deepEqual(read.map(commit => [commit.additions, commit.deletions, commit.authoredAt, commit.authorZone]), [
    [0, 1, now, 120], [1, 1, Date.UTC(2026, 9, 15, 11, 30), -330], [2, 1, Date.UTC(2026, 9, 15, 6), 0]])
})

test('the year is read from the head on through the pages kept, two pages of GitHub past them, then the rest at once by when its commits were made, kept as pages; past YEAR_COMMITS, too many', async t => {
  const now = Date.UTC(2026, 9, 15, 12)
  const asked = github(t, { commits: chain(1200, now, DAY) })
  const pages = keptPages()
  // 301 commits since, a day apart: two pages, then the rest as far as
  // thirty days before them in windows of time, and a page before those.
  const short = await walkYear(now - 300 * DAY, { pages })
  assert.deepEqual([short.complete, short.commits.length, graphQueries(asked), windowPages(asked)], [true, 301, 2, 3])
  assert.equal((await walkYear(now - 300 * DAY, { pages })).complete, true)
  assert.deepEqual([graphQueries(asked), windowPages(asked)], [2, 3], 'all of it kept, the windows\' as pages from each commit')
  // 901 since: those kept, two pages past them, the rest at once.
  const long = await walkYear(now - 900 * DAY, { pages })
  assert.deepEqual([long.complete, long.commits.length, graphQueries(asked), windowPages(asked)], [true, 901, 4, 9])
  // A year past YEAR_COMMITS, its pages kept: too many to count.
  const many = keptPages()
  const all = Array.from({ length: YEAR_COMMITS + 200 }, (_, at) => walkedCommit(at, now - at * 60_000))
  for (let from = 0; from < all.length; from += 100) many.kept.set(all[from].sha, all.slice(from, from + 100))
  t.mock.restoreAll()
  const none = github(t, { commits: [] })
  const counted = await walkYear(0, { pages: many })
  assert.deepEqual([counted.complete, counted.tooMany, counted.read > YEAR_COMMITS, graphQueries(none)], [false, true, true, 0])
})

test('windows of time GitHub fails to read, the year read a page at a time: a few queries an answer, the rest by the next', async t => {
  const now = Date.UTC(2026, 9, 15, 12)
  const asked = github(t, { commits: chain(1200, now, DAY), windows: false })
  const pages = keptPages()
  const first = await walkYear(now - 900 * DAY, { pages })
  assert.deepEqual([first.complete, first.read, first.tooMany, graphQueries(asked), windowPages(asked) > 0], [false, 500, false, 5, true], 'two pages, the windows tried, three more')
  const rest = await walkYear(now - 900 * DAY, { pages })
  assert.deepEqual([rest.complete, rest.commits.length], [true, 901])
})

test('what a walk found gone on from, its pages kept or not: one cut short read on where it stopped; one from a head moved on, only what is new; one from a rewritten branch, none it no longer reaches', async t => {
  const now = Date.UTC(2026, 9, 15, 12)
  const commits = chain(700, now, DAY)
  const asked = github(t, { commits, windows: false })
  const first = await walkYear(now - 600 * DAY)
  assert.deepEqual([first.complete, first.read, first.walked.length, graphQueries(asked)], [false, 500, 500, 5])
  const rest = await walkYear(now - 600 * DAY, { known: bySha(first.walked) })
  assert.deepEqual([rest.complete, rest.commits.length, graphQueries(asked)], [true, 601, 7], 'two pages on from the five')
  // Three commits on top, a page read from them, the rest as walked.
  const known = bySha(rest.walked)
  const newer = Array.from({ length: 3 }, (_, at) => ({ ...commits[0], oid: `f${shaOf(at).slice(1)}`, committedDate: new Date(now + (3 - at) * HOUR).toISOString(),
    parents: { nodes: [{ oid: at < 2 ? `f${shaOf(at + 1).slice(1)}` : shaOf(0) }] } }))
  commits.unshift(...newer)
  const moved = await walkYear(now - 600 * DAY, { head: newer[0].oid, known })
  assert.deepEqual([moved.complete, moved.commits.length, graphQueries(asked)], [true, 604, 8])
  // Its pages kept, none of them looked for one after another.
  const pages = keptPages()
  for (let at = 0; at < 600; at += 100) pages.kept.set(shaOf(at), rest.walked.slice(at, at + 100))
  const reads = t.mock.method(pages, 'read').mock
  const paged = await walkYear(now - 600 * DAY, { head: newer[0].oid, known, pages })
  assert.deepEqual([paged.complete, paged.commits.length, reads.callCount()], [true, 604, 1])
  // Rewritten: a commit beneath its new head none of those walked.
  commits.splice(0, 4, { ...newer[0], parents: { nodes: [{ oid: shaOf(1) }] } })
  const rewritten = await walkYear(now - 600 * DAY, { head: newer[0].oid, known })
  assert.deepEqual([rewritten.complete, rewritten.commits.length, rewritten.commits.some(commit => commit.sha === shaOf(0))], [true, 601, false])
})

test('a walk is kept as the history pages holding its commits, shared with every tab, those no page holds alone as they are; a page let go, its commits not kept', async () => {
  const now = Date.UTC(2026, 9, 15, 12)
  const commit = at => walkedCommit(at, now - at * HOUR, { named: [] })
  const kept = keptPages()
  const store = keptRows()
  const walk = keptWalk(store, 'walk', kept)
  // Two pages read through it, and a commit read as no page.
  await walk.pages.write(shaOf(0), [0, 1, 2].map(at => commit(at)))
  await walk.pages.write(shaOf(3), [3, 4].map(at => commit(at)))
  const walked = [0, 1, 2, 3, 4, 5].map(at => commit(at))
  await walk.write(new Map(), walked, now - 30 * DAY)
  assert.deepEqual(store.kept.get('walk').value, { tops: [shaOf(0), shaOf(3)], extra: [walked[5]] }, 'its pages by their tops, the one none holds as it is')
  const read = await keptWalk(store, 'walk', kept).read()
  assert.deepEqual([...read.keys()].toSorted(), walked.map(each => each.sha).toSorted())
  // A page let go: its commits not kept apart.
  kept.kept.delete(shaOf(3))
  assert.deepEqual([...(await keptWalk(store, 'walk', kept).read()).keys()].toSorted(), [0, 1, 2, 5].map(shaOf).toSorted())
})

test('a walk of a year past YEAR_COMMITS kept, a shorter period takes of it only as far back as it needs: whole, not too many', async t => {
  const now = Date.UTC(2026, 9, 15, 12)
  const asked = github(t, { commits: [] })
  // 36 minutes apart, forty a day, all within the year.
  const known = bySha(Array.from({ length: YEAR_COMMITS + 100 }, (_, at) => walkedCommit(at, now - at * 36 * 60_000)))
  const since = now - 300 * DAY
  const year = await walkYear(since, { known })
  assert.deepEqual([year.complete, year.tooMany], [false, true], 'the year too many')
  const weeks = await walkYear(since, { need: now - 14 * DAY, known })
  assert.deepEqual([weeks.complete, weeks.tooMany, weeks.commits.length, graphQueries(asked)], [true, undefined, 562, 0],
    'two weeks of forty a day, and the one beneath where it stops, none asked of GitHub')
})

test('a commit dated before the year whose parent is dated in it, its clock behind, is read on from all the same', async t => {
  const now = Date.UTC(2026, 9, 15, 12)
  const commits = chain(300, now, DAY)
  // The last of the first page dated before the year, its parent, the first
  // of the next, in it.
  commits[100].committedDate = new Date(now - DAY).toISOString()
  github(t, { commits })
  const read = await walkYear(now - 95 * DAY)
  assert.equal(read.complete, true)
  assert.ok(read.commits.some(commit => commit.sha === shaOf(100)))
  assert.equal(read.commits.length, 97)
  // Those it was read on past, the four between them among them: the branch
  // followed through them, the commit beneath pushed directly.
  assert.deepEqual([96, 97, 98, 99].map(at => read.passed.some(commit => commit.sha === shaOf(at))), [true, true, true, true])
  assert.ok(read.passed.every(commit => commit.committedAt < now - 95 * DAY && commit.committedAt >= now - 125 * DAY))
  const none = { merges: [], rebases: [], through: 0, next: null, pulls: [], pullRebases: [] }
  assert.equal(directCommits(none, read.commits, shaOf(0)).has(shaOf(100)), false)
  assert.equal(directCommits(none, [...read.commits, ...read.passed], shaOf(0)).has(shaOf(100)), true)
})

test('a year counted from its commits: a week a row from its first Sunday, merges left out; its lines; contributors by login, else name; hours in each author\'s own time zone', () => {
  const commit = (sha, more) => made(sha, { committedAt: FIRST + DAY + 10 * HOUR, additions: 3, deletions: 1, authoredAt: FIRST + DAY + 10 * HOUR, authorZone: 120, ...more })
  const read = commitStats([
    commit('a'),
    commit('merge', { parents: ['p', 'q'] }),
    commit('before', { committedAt: FIRST - DAY }),
    commit('unnamed', { authorLogin: null, authorId: null, authorName: 'Alan Kay', committedAt: FIRST + WEEK + 2 * DAY + 23 * HOUR, additions: 10, deletions: 0, authorZone: null }),
    commit('e', { committedAt: FIRST + WEEK, additions: 1, deletions: 1 }),
    commit('undated', { committedAt: null }),
  ], FIRST)
  assert.equal(read.weeks.length, 52)
  const none = [0, 0]
  const noAgents = [0, 0, 0, 0, 0, 0, 0]
  assert.deepEqual(read.weeks[0], { week: FIRST, days: [0, 1, 0, 0, 0, 0, 0], commits: 1, additions: 3, deletions: 1, dayLines: [none, [3, 1], none, none, none, none, none],
    agentDays: noAgents, releaseDays: noAgents, directDays: noAgents })
  assert.deepEqual(read.weeks[1], { week: FIRST + WEEK, days: [1, 0, 1, 0, 0, 0, 0], commits: 2, additions: 11, deletions: 1,
    dayLines: [[1, 1], none, [10, 0], none, none, none, none], agentDays: noAgents, releaseDays: noAgents, directDays: noAgents })
  assert.deepEqual(read.contributors, [
    { login: 'ada', id: 7, name: 'Ada', weeks: [], days: [[FIRST + DAY, 1, 3, 1, 0, 0, 0], [FIRST + WEEK, 1, 1, 1, 0, 0, 0]] },
    { login: null, id: null, name: 'Alan Kay', weeks: [], days: [[FIRST + WEEK + 2 * DAY, 1, 10, 0, 0, 0, 0]] },
  ])
  assert.deepEqual(read.directCommits, [], 'none told pushed directly')
  assert.equal(read.punch[1][12], 2, 'Ada\'s Monday 10:00 UTC and Sunday 10:00 UTC… two hours east')
  assert.equal(read.punch[2][23], 1, 'one whose author told no time zone, in UTC')
  assert.equal(read.lines, true)
})

test('a year counts each day the commits an agent made or co-authored: one of GitHub\'s agents their author, by account, else by name, or any co-author an agent', () => {
  const grace = { name: 'Grace', email: null, login: 'grace', id: 9 }
  const read = commitStats([
    made('alone'),
    made('with a person', { named: [grace] }),
    made('with Claude', { named: [grace], markedBy: ['claude'] }),
    made('by Claude', { authorLogin: 'claude', authorId: 81847, authorName: 'Claude', committedAt: FIRST + 2 * DAY }),
    made('another account of its login', { authorLogin: 'claude', authorId: 5, authorName: 'Claude', committedAt: FIRST + 2 * DAY }),
    made('by Cursor', { authorLogin: null, authorId: null, authorName: 'Cursor Agent', committedAt: FIRST + WEEK }),
    made('kept before co-authors were read', { named: undefined, committedAt: FIRST + WEEK }),
    made('merge', { parents: ['p', 'q'], markedBy: ['claude'] }),
  ], FIRST)
  assert.deepEqual(read.weeks.slice(0, 2).map(week => [week.days, week.agentDays]), [
    [[0, 3, 2, 0, 0, 0, 0], [0, 1, 1, 0, 0, 0, 0]], [[2, 0, 0, 0, 0, 0, 0], [1, 0, 0, 0, 0, 0, 0]]])
  assert.deepEqual(read.contributors.find(person => person.login === 'ada').days.map(([at, commits, , , agents]) => [at, commits, agents]),
    [[FIRST + DAY, 3, 1], [FIRST + WEEK, 1, 0]], 'each contributor\'s days, those with agents too')
})

test('the agents\' pull requests merged in the year: by their branches, the most recently updated read first, a few queries an answer, on from what was read', async t => {
  const since = FIRST
  // Twelve hours apart, the 600th updated as the year starts, each merged an hour before.
  const pull = (at, updated = since + (600 - at) * 12 * HOUR) => ({ updatedAt: new Date(updated).toISOString(), mergedAt: new Date(updated - HOUR).toISOString(),
    headRefName: [`codex/${at}`, `feature/${at}`, `claude/${at}`, `dependabot/npm/${at}`][at % 4], mergeCommit: { oid: shaOf(at + 1) } })
  const pulls = Array.from({ length: 650 }, (_, at) => pull(at))
  const asked = github(t, { graphql: mergedPulls(pulls) })
  const read = await readMerges(since)
  assert.equal(mergedQueries(asked), 5)
  assert.deepEqual([read.through, read.next], [null, { after: '500', from: since + 600 * 12 * HOUR, stop: since, read: 500, to: since + 101 * 12 * HOUR }],
    'five pages, the rest left, how far back they are read')
  const whole = await readMerges(since, read, since, true)
  assert.equal(mergedQueries(asked), 7, 'on till one updated before the year')
  assert.deepEqual([whole.through, whole.next], [since + 600 * 12 * HOUR, null])
  const agents = Array.from({ length: 600 }, (_, at) => at).filter(at => at % 4 !== 1)
  assert.deepEqual(whole.merges.map(([sha]) => sha).toSorted(), agents.map(at => shaOf(at + 1)).toSorted(), 'those of agents\' branches merged in the year')
  // One merged since, read alone, from the newest on to the newest read before.
  pulls.unshift({ ...pull(1000, since + 700 * 12 * HOUR), headRefName: 'codex/new' })
  const again = await readMerges(since, whole)
  assert.deepEqual([mergedQueries(asked), asked.at(-1).variables.first], [8, 10], 'those updated since the newest read, ten a page first')
  assert.deepEqual([again.through, again.merges.length, again.merges.some(([sha]) => sha === shaOf(1001))], [since + 700 * 12 * HOUR, agents.length + 1, true])
  // A year begun since, those merged before it left out.
  const later = await readMerges(since + 300 * 12 * HOUR, again)
  assert.ok(later.merges.every(([, at]) => at >= since + 300 * 12 * HOUR))
  // Those merged since a time asked read whole, no page past it: finished
  // so far back, those updated since read by the next as ever.
  const recent = await readMerges(since, null, since + 550 * 12 * HOUR)
  assert.equal(mergedQueries(asked), 10, 'a page')
  assert.deepEqual([recent.next, recent.through, recent.reach], [null, since + 700 * 12 * HOUR, since + 502 * 12 * HOUR],
    'as far back as the page\'s oldest, the one merged since atop it')
  pulls.unshift({ ...pull(1001, since + 710 * 12 * HOUR), headRefName: 'claude/newer' })
  const newer = await readMerges(since, recent, since + 550 * 12 * HOUR)
  assert.equal(mergedQueries(asked), 11)
  assert.deepEqual([newer.through, newer.reach, newer.merges.some(([sha]) => sha === shaOf(1002))], [since + 710 * 12 * HOUR, since + 502 * 12 * HOUR, true])
  // Further back than they reached: read again from the newest on, as far as asked.
  const further = await readMerges(since, newer, since + 450 * 12 * HOUR)
  assert.equal(mergedQueries(asked), 13)
  assert.deepEqual([further.next, further.through, further.reach], [null, since + 710 * 12 * HOUR, since + 403 * 12 * HOUR])
  // Those merged since read a few queries an answer, how far back those
  // before reached kept through them, then the year whole.
  pulls.unshift(...Array.from({ length: 550 }, (_, at) => ({ ...pull(2000 + at, since + (1300 - at) * 12 * HOUR), headRefName: `claude/many-${at}` })))
  const many = await readMerges(since, further, since + 450 * 12 * HOUR)
  assert.deepEqual([many.next?.read, many.reach], [410, since + 403 * 12 * HOUR], 'ten first, as few are mostly updated since, then a hundred a page')
  const caught = await readMerges(since, many, since + 450 * 12 * HOUR)
  assert.deepEqual([caught.next, caught.through, caught.reach], [null, since + 1300 * 12 * HOUR, since + 403 * 12 * HOUR])
  let year = caught
  do year = await readMerges(since, year); while (year.next)
  assert.equal('reach' in year, false, 'every one since the year\'s start read, from the newest on again')
})

test('a read of the pull requests short of the year goes on, once further back is needed, from where it stopped, the newest alone read again', async t => {
  const now = Math.floor(Date.now() / 1000) * 1000
  const since = pulseSince(52, now)
  const pull = (number, at) => ({ number, title: `Pull ${number}`, state: 'MERGED', isDraft: false, createdAt: new Date(at).toISOString(), updatedAt: new Date(at).toISOString(), mergedAt: new Date(at).toISOString(),
    author: null, mergeCommit: null, headRefName: `fix/${number}` })
  // One an hour, the newest first.
  const pulls = Array.from({ length: 900 }, (_, at) => pull(900 - at, now - at * HOUR))
  const asked = github(t, { graphql: mergedPulls(pulls) })
  const pagesAsked = () => pullPagesRead(asked.splice(0)).map(item => Number(item.variables.after ?? 0))
  const recent = await readPulls('org/repo', 'token', since, null, globalThis.fetch, now - 250 * HOUR)
  assert.deepEqual(pagesAsked(), [0, 100, 200])
  assert.deepEqual([recent.rows.length, pullsReadTo(recent) > since], [300, true])
  // Two more since: what was read has moved down by them, its cursor with them.
  pulls.unshift(pull(902, now + 2000), pull(901, now + 1000))
  const further = await readPulls('org/repo', 'token', since, recent, globalThis.fetch, now - 450 * HOUR)
  assert.deepEqual(pagesAsked().filter(from => from > 0 && from < 300), [], 'none between read again')
  assert.deepEqual(further.rows.map(row => row.number).slice(0, 3), [902, 901, 900])
  assert.equal(new Set(further.rows.map(row => row.number)).size, further.rows.length)
  assert.ok(further.rows.length >= 452 && pullsReadTo(further) <= now - 450 * HOUR)
})

test('every pull request the repository has, read once its last is, and as the newest are read again; no longer once one is forgotten, updated before a year begun since', async t => {
  const since = FIRST
  const pull = (merge, day) => mergedPull(merge, { updatedAt: new Date(since + day * DAY).toISOString(), mergedAt: new Date(since + day * DAY).toISOString() })
  const pulls = [pull(1, 3), pull(2, 1)]
  github(t, { graphql: mergedPulls(pulls) })
  const read = await readPulls('org/repo', 'token', since, null)
  assert.deepEqual([read.all, read.rows.length], [true, 2])
  pulls.unshift(pull(3, 4))
  const again = await readPulls('org/repo', 'token', since, read)
  assert.deepEqual([again.all, again.rows.length, again.through], [true, 3, since + 4 * DAY])
  const later = await readPulls('org/repo', 'token', since + 2 * DAY, again)
  assert.deepEqual(['all' in later, later.rows.length], [false, 2])
})

test('a pull request labelled for an agent is an agent\'s, whatever its branch; one labelled for none, not', async t => {
  const pull = (merge, headRefName, labels) => mergedPull(merge, { headRefName, labels })
  const asked = github(t, { graphql: mergedPulls([pull(1, 'fix/review', ['bug', 'codex']), pull(2, 'ui/tabs', ['Agent: Claude']), pull(3, 'perf/reads', ['cursor']),
    pull(4, 'fix/by-hand', ['bug', 'agent:', 'codex-ish']), pull(5, 'feat/none', [])]) })
  const read = await readMerges(FIRST)
  assert.deepEqual(read.merges.map(([sha]) => sha).toSorted(), [1, 2, 3].map(shaOf).toSorted())
  assert.match(asked[0].query, /labels\(first: 100\) \{ nodes \{ name \} \}/u, 'as many of each one\'s labels as GitHub gives a page')
  assert.deepEqual(read.pulls.map(([sha]) => sha).toSorted(), [1, 2, 3, 4, 5].map(shaOf).toSorted(), 'every pull request\'s merge kept, an agent\'s or not')
})

test('a pull request an account agents work as opened is an agent\'s, whatever its branch and labels', async t => {
  const asked = github(t, { graphql: mergedPulls([mergedPull(1, { author: { login: 'ChristopherTuring', databaseId: 188797125 } }), mergedPull(2, { author: { login: 'christopherturing' } }),
    mergedPull(3, { author: { login: 'ChristopherTuring', databaseId: 7 } }), mergedPull(4, { author: { login: 'ada', databaseId: 8 } }), mergedPull(5, { author: null })]) })
  const read = await readMerges(FIRST)
  assert.deepEqual(read.merges.map(([sha]) => sha).toSorted(), [1, 2].map(shaOf).toSorted(), 'by its id, else its login; another account by the login, not')
  assert.match(asked[0].query, /author \{ __typename login \.\.\. on User \{ databaseId \}/u)
})

test('a pull request a bot opened is an agent\'s, whichever GitHub App\'s, whatever its branch and labels', async t => {
  github(t, { graphql: mergedPulls([mergedPull(1, { author: { __typename: 'Bot', login: 'renovate' } }), mergedPull(2, { author: { __typename: 'User', login: 'renovate', databaseId: 8 } })]) })
  const read = await readMerges(FIRST)
  assert.deepEqual(read.merges.map(([sha]) => sha), [shaOf(1)], 'by its type, a user of the same login not')
})

test('every pull request merged kept with its number, for the Commits tab to tell those squashed by', async t => {
  github(t, { graphql: mergedPulls([mergedPull(1, { number: 7 })]) })
  assert.deepEqual((await readMerges(FIRST)).pulls, [[shaOf(1), FIRST + DAY, 7]])
})

test('a pull request whose agent\'s label is taken off is read again, none of what it brought an agent\'s', async t => {
  const later = new Date(FIRST + 2 * DAY).toISOString()
  const pull = (merge, labels, own = [], more = {}) => mergedPull(merge, { labels, own: own.map(oid => ({ oid: shaOf(oid), messageHeadline: `Commit ${oid}`, changedFilesIfAvailable: 1 })), ...more })
  const pulls = [pull(1, ['codex'], [2, 3], { parents: 2 }), pull(4, ['codex'], [5, 6]), pull(7, ['codex'])]
  github(t, { graphql: mergedPulls(pulls) })
  const first = await readMerges(FIRST)
  assert.deepEqual([first.merges.map(([sha]) => sha).toSorted(), first.rebases.map(([sha]) => sha)], [[1, 2, 3, 4, 7].map(shaOf).toSorted(), [shaOf(4)]])
  pulls.splice(0, pulls.length, pull(1, ['bug'], [2, 3], { parents: 2, updatedAt: later }), pull(4, [], [5, 6], { updatedAt: later }), pull(7, ['codex']))
  const second = await readMerges(FIRST, first)
  assert.deepEqual([second.merges.map(([sha]) => sha), second.rebases], [[shaOf(7)], []])
})

test('a commit releases the repository where it changes no code: a package.json, and beside it only lockfiles and changelogs in Markdown', () => {
  const changes = (...files) => ({ files: files.map(file => Array.isArray(file) ? file : [file, 'M']), more: false })
  assert.ok(releaseChanges(changes('package.json')))
  assert.ok(releaseChanges(changes('package.json', 'package-lock.json', 'CHANGELOG.md')))
  assert.ok(releaseChanges(changes('packages/a/package.json', 'packages/a/CHANGELOG.md', 'pnpm-lock.yaml', 'yarn.lock', ['.changeset/brave-cats.md', 'D'])),
    'a monorepo\'s, its changesets consumed')
  assert.ok(releaseChanges(changes('package.json', 'History.md', 'docs/changelog-2026.markdown', ['docs/CHANGELOG.md', 'R', 'CHANGELOG.md'])))
  assert.ok(!releaseChanges(changes('CHANGELOG.md', 'package-lock.json')), 'no package.json')
  assert.ok(!releaseChanges(changes('package.json', 'src/index.js')), 'code')
  assert.ok(!releaseChanges(changes('package.json', 'README.md')), 'a Markdown file no changelog')
  assert.ok(!releaseChanges(changes('package.json', ['CHANGELOG.md', 'R', 'src/index.js'])), 'one renamed from code')
  assert.ok(!releaseChanges({ ...changes('package.json'), more: true }), 'its files not all listed')
  assert.ok(!releaseChanges(changes()))
})

test('the commits that release a repository: those its tags name since the year began, through annotated tags, whose changes are a release\'s, each read once', async t => {
  const commit = (at, day) => ({ __typename: 'Commit', oid: shaOf(at), committedDate: new Date(FIRST + day * DAY).toISOString() })
  const annotated = target => ({ __typename: 'Tag', oid: shaOf(900), target: { __typename: 'Tag', oid: shaOf(901), target } })
  // The latest commits' first: the 4th's before the year began, those past it unread.
  const refs = [{ target: commit(1, 5) }, { target: annotated(commit(2, 4)) }, { target: commit(3, 3) }, { target: { __typename: 'Tree', oid: shaOf(902) } }, null,
    { target: commit(4, -1) }, { target: commit(5, -2) }]
  const asked = github(t, { graphql: body => body.query.includes('refs/tags/')
    ? { data: { repository: { refs: { pageInfo: { hasNextPage: true, endCursor: 'next' }, nodes: refs } } } } : { data: {} },
  files: { [shaOf(1)]: ['package.json', 'CHANGELOG.md'], [shaOf(2)]: ['package.json', 'package-lock.json'], [shaOf(3)]: ['package.json', 'src/index.js'], [shaOf(4)]: ['package.json'] } })
  const kept = keptPages()
  assert.deepEqual(await releaseCommits('org/repo', 'token', FIRST, kept), [shaOf(1), shaOf(2)].toSorted())
  assert.equal(queries(asked).length, 1, 'no page past the year read')
  assert.deepEqual(filesRead(asked).toSorted(), [1, 2, 3].map(at => `files ${shaOf(at)}`).toSorted())
  assert.deepEqual(await releaseCommits('org/repo', 'token', FIRST, kept), [shaOf(1), shaOf(2)].toSorted())
  assert.equal(filesRead(asked).length, 3, 'their files kept')
})

test('the commits pushed to the branch directly: on its first parents from the head, none a merge, none a pull request brought, squashed, merged or rebased', () => {
  const commit = (sha, parents, subject = sha) => made(sha, { parents, subject })
  // The head pushed; a squash; a merge, its side's commit merged; two commits
  // rebased; one pushed; the first.
  const commits = [commit('head', ['squash']), commit('squash', ['merge']), commit('merge', ['two', 'side']), commit('side', ['old']), commit('two', ['one'], 'Two'),
    commit('one', ['pushed'], 'One'), commit('pushed', ['first']), commit('first', [])]
  const read = { merges: [], rebases: [], through: 0, next: null, pulls: [['squash', 1], ['merge', 1], ['two', 1]], pullRebases: [['two', 1, ['One', 'Two']]] }
  assert.deepEqual([...directCommits(read, commits, 'head')].toSorted(), ['first', 'head', 'pushed'])
  assert.deepEqual([...directCommits({ ...read, pulls: undefined, pullRebases: undefined }, commits, 'head')].toSorted(), ['first', 'head', 'one', 'pushed', 'squash', 'two'],
    'none read, every one on its first parents but the merge')
})

test('a pull request rebased of more commits than its latest read: how many more kept, as many commits below its copies its own, not pushed directly', async t => {
  const own = ['Two', 'Three'].map((subject, at) => ({ commit: { oid: shaOf(at + 10), messageHeadline: subject, changedFilesIfAvailable: 1 } }))
  github(t, { graphql: mergedPulls([mergedPull(3, { commits: { totalCount: 4, nodes: own } })]) })
  const read = await readMerges(FIRST)
  assert.deepEqual(read.pullRebases, [[shaOf(3), FIRST + DAY, ['Two', 'Three'], 2]])
  const commit = (sha, parents, subject, more) => made(sha, { parents, subject, ...more })
  // Its four commits copied onto the branch, as it was merged, over one
  // pushed directly a while before.
  const commits = [commit(shaOf(3), [shaOf(2)], 'Three'), commit(shaOf(2), [shaOf(1)], 'Two'), commit(shaOf(1), [shaOf(0)], 'One'), commit(shaOf(0), ['pushed'], 'Zero'),
    commit('pushed', ['first'], 'Pushed', { committedAt: FIRST + HOUR }), commit('first', [], 'First', { committedAt: FIRST })]
  assert.deepEqual([...directCommits(read, commits, shaOf(3))].toSorted(), ['first', 'pushed'])
  // One of the two unread empty, left out by the rebase: none past its copies taken for it.
  const dropped = [...commits.slice(0, 3), commit(shaOf(1), ['pushed'], 'One'), ...commits.slice(4)]
  assert.deepEqual([...directCommits(read, dropped, shaOf(3))].toSorted(), ['first', 'pushed'], 'the one pushed before it not its own')
})

test('a year counts the commits pushed to the branch directly each day, each contributor\'s too, the latest listed; a period, its own alone', () => {
  const commit = (sha, at, more) => made(sha, { subject: `Commit ${sha}`, committedAt: FIRST + at, ...more })
  const read = commitStats([commit('a', DAY), commit('b', DAY + HOUR, { authorLogin: null, authorId: null, authorName: 'Alan Kay' }), commit('c', 50 * WEEK + DAY)], FIRST,
    new Set(), new Set(), new Set(['b', 'c']))
  assert.deepEqual([read.weeks[0].directDays[1], read.weeks[50].directDays[1]], [1, 1])
  assert.deepEqual(read.contributors.map(person => person.days.map(row => row[6])), [[0, 1], [1]])
  assert.deepEqual(read.directCommits, [{ sha: 'c', at: FIRST + 50 * WEEK + DAY, subject: 'Commit c', login: 'ada', id: 7, name: 'Ada', kind: 'without' },
    { sha: 'b', at: FIRST + DAY + HOUR, subject: 'Commit b', login: null, id: null, name: 'Alan Kay', kind: 'without' }], 'the latest first')
  assert.deepEqual(periodStats(read, 4).directCommits.map(item => item.sha), ['c'])
  assert.deepEqual(periodStats(read, 52).directCommits.map(item => item.sha), ['c', 'b'])
})

test('a commit pushed directly is listed as the contributor its author\'s commits are counted as: a login\'s read before ids were, its one account\'s', () => {
  const read = commitStats([made('old', { authorId: undefined }), made('new')], FIRST, new Set(), new Set(), new Set(['old', 'new']))
  assert.deepEqual(read.contributors.map(person => [person.login, person.id]), [['ada', 7]])
  assert.deepEqual(read.directCommits.map(item => [item.sha, item.login, item.id]).toSorted(), [['new', 'ada', 7], ['old', 'ada', 7]])
})

test('a year counts a commit an account agents work as pushed directly with agents; theirs a pull request\'s or a merge\'s side, as anyone\'s', () => {
  const commit = (sha, authorLogin, authorId) => made(sha, { authorName: 'Christopher Turing', authorLogin, authorId })
  const read = commitStats([commit('pushed', 'ChristopherTuring', 188797125), commit('by login', 'ChristopherTuring', null), commit('side', 'ChristopherTuring', 188797125),
    commit('by hand', 'ada', 7)], FIRST, new Set(), new Set(), new Set(['pushed', 'by login', 'by hand']))
  assert.deepEqual([read.weeks[0].days[1], read.weeks[0].agentDays[1], read.weeks[0].directDays[1]], [4, 2, 3])
  assert.deepEqual(read.contributors.map(person => [person.login, person.days[0][4]]), [['ChristopherTuring', 2], ['ada', 0]])
  assert.deepEqual(read.directCommits.map(item => [item.sha, item.kind]).toSorted(), [['by hand', 'without'], ['by login', 'agent'], ['pushed', 'agent']])
})

test('a year counts a commit Neo\'s account made with agents, by its id whatever its login; its GitHub App\'s id no account of its', () => {
  const commit = (sha, authorLogin, authorId) => made(sha, { authorName: authorLogin, authorLogin, authorId })
  const read = commitStats([commit('neo', 'any-login[bot]', 274065190), commit('someone', 'someone', 3115942)], FIRST)
  assert.deepEqual([read.weeks[0].days[1], read.weeks[0].agentDays[1]], [2, 1])
})

test('a year counts any bot\'s commits with agents, whichever GitHub App\'s: its author\'s, by login, else name, or a co-author\'s', () => {
  const read = commitStats([made('renovate', { authorName: 'renovate[bot]', authorLogin: 'renovate[bot]', authorId: 29139614 }),
    made('named', { authorName: 'pre-commit-ci[bot]', authorLogin: null, authorId: null }),
    made('with a bot', { named: [{ name: 'Release Bot', email: null, login: 'release-please[bot]', id: 55107282 }] }), made('alone'),
    made('a name', { authorName: 'Robot', authorLogin: null, authorId: null })], FIRST)
  assert.deepEqual([read.weeks[0].days[1], read.weeks[0].agentDays[1]], [5, 3])
})

test('a year counts a workflow\'s commits with agents by the names workflows are commonly given, GitHub naming no account for them; a person\'s account of that login, theirs', () => {
  const commit = (sha, authorName, authorLogin = null, authorId = null) => made(sha, { authorName, authorLogin, authorId })
  const read = commitStats([commit('lowercase', 'github-actions'), commit('titled', 'GitHub Action'), commit('a person', 'github-actions', 'github-actions', 7)], FIRST)
  assert.deepEqual([read.weeks[0].days[1], read.weeks[0].agentDays[1]], [3, 2])
})

test('a year counts the commits that release the repository apart, none of them with agents whoever made them', () => {
  const claude = { markedBy: ['claude'] }
  const commits = [made('release', claude), made('with Claude', claude), made('alone')], releases = new Set(['release'])
  const read = commitStats(commits, FIRST, releases, releases)
  assert.deepEqual([read.weeks[0].days[1], read.weeks[0].agentDays[1], read.weeks[0].releaseDays[1]], [3, 1, 1])
  assert.deepEqual(read.contributors[0].days, [[FIRST + DAY, 3, 0, 0, 1, 1, 0]])
  // Each pushed directly listed as what it is, a release before one with agents.
  const pushed = commitStats(commits, FIRST, releases, releases, new Set(['release', 'with Claude', 'alone']))
  assert.deepEqual(pushed.directCommits.map(item => [item.sha, item.kind]).toSorted(), [['alone', 'without'], ['release', 'release'], ['with Claude', 'agent']])
})

test('a commit tagged a release after its year was counted, the head where it was: read again once what was read is no longer fresh, the year counted again, the release apart', async t => {
  const request = await fixture(t)
  const commits = chain(50, Date.now())
  const tags = []
  github(t, { commits, graphql: body => tagged(tags)(body),
    files: { [commits[3].oid]: ['package.json', 'CHANGELOG.md'], [commits[4].oid]: ['package.json', 'src/index.js'] } })
  const releases = async () => yearTotal((await request({ repoId: '1' })).body, 'releaseDays')
  assert.equal(await releases(), 0)
  tags.push(...[3, 4].map(at => [commits[at].oid, commits[at].committedDate]))
  assert.equal(await releases(), 0, 'what was read fresh, not read again')
  await age(repositoryViewStore(request.db), MERGES_KEPT)
  await releases()
  await request.settled()
  assert.equal(await releases(), 1, 'the tagged commit changing no code a release; the other, changing code, not')
})

test('an agent\'s pull request merged with a merge commit brings its own commits, the merge itself counting none; one squashed, its merge commit alone', async t => {
  const pull = (headRefName, merge, parents, own) => mergedPull(merge, { headRefName, parents, own: own.map(oid => ({ oid: shaOf(oid) })) })
  github(t, { graphql: mergedPulls([pull('codex/merged', 1, 2, [2, 3]), pull('codex/squashed', 4, 1, [5]), pull('feature/merged', 6, 2, [7])]) })
  const read = await readMerges(FIRST)
  assert.deepEqual(read.merges.map(([sha]) => sha).toSorted(), [1, 2, 3, 4].map(shaOf).toSorted())
  const counted = commitStats([made(shaOf(1), { parents: ['p', 'q'] }), ...[2, 3, 7].map(at => made(shaOf(at)))], FIRST, new Set(read.merges.map(([sha]) => sha)))
  assert.deepEqual([counted.weeks[0].days[1], counted.weeks[0].agentDays[1]], [3, 2], 'the merge itself left out')
})

test('an agent\'s pull request rebased brings its commits\' copies, told by their subjects from its last back, its commits the rebase left out (empty ones, and one GitHub counted no files of) passed over; one squashed, its own commit alone', async t => {
  const pull = (merge, headlines) => mergedPull(merge, { headRefName: 'codex/work', own: headlines.map((messageHeadline, at) => ({ oid: shaOf(merge * 100 + at), messageHeadline,
    changedFilesIfAvailable: { 'Retrigger CI': 0, 'Retrigger CI again': null }[messageHeadline] ?? 1 })) })
  github(t, { graphql: mergedPulls([pull(10, ['First', 'Retrigger CI', 'Retrigger CI again', 'Second', `${'Third, its subject long '.repeat(3)}…`]),
    pull(30, ['One', 'Two'])]) })
  const read = await readMerges(FIRST)
  assert.deepEqual(read.rebases.map(([sha, , subjects]) => [sha, subjects.length]).toSorted(([a], [b]) => a.localeCompare(b)), [[shaOf(10), 4], [shaOf(30), 2]],
    'one GitHub counted no files of left out')
  // The default branch, newest first: the rebase's copies, then one of
  // another's of the same subject; the squash merge, titled as its pull
  // request, over a commit of its last commit's subject.
  const line = [[10, 'Third, its subject long Third, its subject long Third, its subject long and longer'], [11, 'Second'], [12, 'First'], [13, 'First'],
    [30, 'Work (#5)'], [31, 'One']]
  const commits = line.map(([at, subject], index) => ({ sha: shaOf(at), parents: [shaOf(line[index + 1]?.[0] ?? 99)], subject }))
  assert.deepEqual([...agentCommits(read, commits)].toSorted(), [10, 11, 12, 30].map(shaOf).toSorted())
})

test('a year counts the commits merged from an agent\'s pull request with agents, their messages marking none; the pull requests merged read a few queries an answer', async t => {
  const request = await fixture(t)
  const commits = chain(50, Date.now())
  const now = new Date().toISOString()
  // Codex's, as it commits as whoever ran it; then many more, merged before the year.
  const pulls = [{ updatedAt: now, mergedAt: now, headRefName: 'codex/fix', mergeCommit: { oid: commits[3].oid } },
    ...Array.from({ length: 600 }, (_, at) => ({ updatedAt: now, mergedAt: '2020-01-01T00:00:00Z', headRefName: 'codex/old', mergeCommit: { oid: shaOf(at + 10_000) } }))]
  github(t, { commits, graphql: mergedPulls(pulls) })
  const counted = body => [yearTotal(body), yearTotal(body, 'agentDays')]
  // Read on behind the answer, part after part, till all are read.
  const whole = await request({ repoId: '1' })
  assert.deepEqual([whole.body.pulls, ...counted(whole.body)], [null, 50, 1])
  // On serverless, a part an answer.
  t.mock.restoreAll()
  const parts = await fixture(t, { serverless: true })
  github(t, { commits, graphql: mergedPulls(pulls) })
  const first = await parts({ repoId: '1' })
  assert.deepEqual([first.body.stats, first.body.reading, first.body.pulls], [null, null, 500])
  const second = await parts({ repoId: '1' })
  assert.deepEqual([second.body.pulls, ...counted(second.body)], [null, 50, 1])
})

test('the pull requests kept as the Agents tab read them are the Pulse\'s: fresh, none read again, those merged telling whose its year\'s commits are', async t => {
  const request = await fixture(t)
  const commits = chain(50, Date.now())
  const asked = github(t, { commits, graphql: mergedPulls([]) })
  const now = Date.now()
  await pullListStore(request.db).write(PULLS_KEPT, { rows: [keptPull(7, now, { merged: { sha: commits[3].oid, at: now, agent: true } }),
    keptPull(6, now, { merged: { sha: commits[4].oid, at: now, agent: false } })], since: pulseSince(52, now), through: now, next: null }, Date.now())
  const { body } = await request({ repoId: '1' })
  assert.equal(yearTotal(body, 'agentDays'), 1)
  assert.equal(mergedQueries(asked), 0)
})

test('a period\'s pull requests and issues told of those the tabs keep, read for the year, and the head of the branches Commits read, none searched for; a year\'s searched for', async t => {
  const request = await fixture(t)
  const commits = chain(50, Date.now())
  const asked = github(t, { commits, graphql: mergedCount(99) })
  const now = Date.now()
  const yesterday = now - DAY
  const day = new Date(yesterday).toISOString().slice(0, 10)
  const since = pulseSince(52, now)
  // Read as far back as ten weeks ago, as a quarter needed.
  await pullListStore(request.db).write(PULLS_KEPT, { rows: [keptPull(7, yesterday, { author: 'ada', authorId: 7, createdAt: yesterday, merged: { sha: commits[3].oid, at: yesterday, agent: false } })],
    since, through: yesterday, reach: now - 10 * WEEK, next: null }, Date.now())
  await issueListStore(request.db).write(`1\0${ISSUES_LIST_READ_VERSION}`, { rows: [{ number: 8, title: 'Issue 8', state: 'closed', author: 'grace', authorId: 9,
    createdAt: yesterday - DAY, updatedAt: yesterday, closedAt: yesterday, reason: 'completed' }], since, through: yesterday, next: null }, Date.now())
  // The branches as Commits read them a moment ago, the default branch's head among them.
  await repositoryViewStore(request.db).write('1\0heads', { heads: [{ name: 'main', sha: commits[0].oid, at: now }], defaultBranch: 'main', tags: [], cut: false },
    Date.now())
  const month = await request({ repoId: '1' })
  assert.deepEqual([month.body.merged.count, month.body.merged.items.map(item => item.number), month.body.closed.count, month.body.closed.items[0].reason],
    [1, [7], 1, 'completed'])
  const narrowed = await request({ repoId: '1', weeks: '4', from: day, to: day, authors: 'ADA' }, { path: 'pulse/items' })
  assert.deepEqual([narrowed.body.merged.count, narrowed.body.closed.count], [1, 0], 'its contributor\'s alone')
  const searched = () => queries(asked, 'search(').length
  assert.equal(searched(), 0, 'none searched for')
  assert.equal(queries(asked, 'defaultBranchRef { target { oid } }').length, 0, 'the head not read again')
  // Narrowed to a day further back than those kept were read: searched for.
  const back = await request({ repoId: '1', weeks: '4', from: new Date(now - 20 * WEEK).toISOString().slice(0, 10) }, { path: 'pulse/items' })
  assert.deepEqual([back.body.merged.count, searched()], [99, 1])
  const year = await request({ repoId: '1', weeks: '52' })
  assert.deepEqual([year.body.merged.count, searched()], [99, 2], 'the year before past those kept: searched for')
})

test('a pull request labelled for an agent, or no longer, after its year was counted: the merged pull requests read again once those read are no longer fresh, the year counted again where what they bring changed', async t => {
  const request = await fixture(t)
  const commits = chain(50, Date.now())
  const at = Date.now()
  const pull = (updated, labels) => mergedPull(3, { updatedAt: new Date(at + updated).toISOString(), mergedAt: new Date(at).toISOString(), labels })
  const pulls = [pull(0, [])]
  const asked = github(t, { commits, graphql: mergedPulls(pulls) })
  const agents = async () => yearTotal((await request({ repoId: '1' })).body, 'agentDays')
  const store = repositoryViewStore(request.db)
  // What the merged pull requests tell, and the pull requests, no longer fresh.
  const ageMerges = async () => {
    await age(store, MERGES_KEPT)
    await age(pullListStore(request.db), PULLS_KEPT)
  }
  assert.equal(await agents(), 0)
  pulls[0] = pull(1000, ['codex'])
  const before = mergedQueries(asked)
  assert.equal(await agents(), 0, 'those read fresh, not read again')
  assert.equal(mergedQueries(asked), before)
  await ageMerges()
  assert.equal(await agents(), 0, 'the year as kept answered while they are read again behind it')
  await request.settled()
  assert.equal(mergedQueries(asked), before + 1)
  assert.equal(await agents(), 1, 'labelled, its commit with agents, the head where it was')
  pulls[0] = pull(2000, [])
  await ageMerges()
  await agents()
  await request.settled()
  assert.equal(await agents(), 0, 'its label taken off, none')
  const recounted = (await store.read('1\0pulse-year-last')).at
  await ageMerges()
  await agents()
  await request.settled()
  assert.equal(await agents(), 0)
  assert.equal((await store.read('1\0pulse-year-last')).at, recounted, 'read again, nothing changed, not counted again')
})

test('a pull request merged a moment after the Agents tab read those kept, or while more updated since than an answer reads are read, is told once what is stale is read again, not an hour later, its commit with its agent', async t => {
  let now = Date.parse('2026-10-16T12:00:00Z')
  t.mock.timers.enable({ apis: ['Date'], now })
  const later = seconds => t.mock.timers.setTime(now += seconds * 1000)
  const request = await fixture(t)
  const pull = (merge, labels) => mergedPull(merge, { state: 'MERGED', updatedAt: new Date(now).toISOString(), mergedAt: new Date(now).toISOString(), labels })
  const pulls = [pull(4, [])]
  github(t, { commits: chain(50, now), graphql: mergedPulls(pulls, ({ query }) => query.includes('pushedAt')
    ? stampAnswer({ pullRequests: { totalCount: pulls.length, nodes: [{ updatedAt: pulls[0].updatedAt }] } }) : { data: { repository: { issues: { nodes: [] } } } }) })
  const ask = async () => {
    const { body } = await request({ repoId: '1' })
    await request.settled()
    return [body.merged.count, yearTotal(body, 'agentDays')]
  }
  await ask()
  later(3 * 60)
  await ask()
  assert.deepEqual(await ask(), [1, 0])
  later(3 * 60)
  await request({ repoId: '1', part: 'pulls' }, { path: 'agents' })
  await request.settled()
  later(10)
  pulls.unshift(pull(3, ['codex']))
  await ask()
  later(3 * 60)
  await ask()
  assert.deepEqual(await ask(), [2, 1])
  later(20 * 60)
  pulls.unshift(...Array.from({ length: 1000 }, (_, at) => ({ ...pull(100 + at, []), updatedAt: new Date(now - at * 1000).toISOString(), mergedAt: null })))
  await ask()
  later(40)
  pulls.unshift(pull(2, ['codex']))
  await ask()
  later(3 * 60)
  await ask()
  assert.equal((await ask())[1], 2)
})

test('the merged pull requests read again, GitHub failing a page of them: the year told as last counted, then counted again by all of them, one merged meanwhile among them', async t => {
  t.mock.method(console, 'warn', () => {})
  let now = Date.parse('2026-10-16T12:00:00Z')
  t.mock.timers.enable({ apis: ['Date'], now })
  const later = seconds => t.mock.timers.setTime(now += seconds * 1000)
  const request = await fixture(t)
  const pull = (merge, headRefName = 'fix/x') => mergedPull(merge, { updatedAt: new Date(now).toISOString(), mergedAt: new Date(now).toISOString(), headRefName })
  const pulls = [pull(3)]
  let failing = false
  github(t, { commits: chain(50, now), graphql: body => failing && body.variables.after ? { errors: [{ type: 'RATE_LIMITED' }] } : mergedPulls(pulls)(body) })
  const agents = async () => {
    const { body } = await request({ repoId: '1' })
    await request.settled()
    return [yearTotal(body, 'agentDays'), 'stale' in body]
  }
  assert.deepEqual(await agents(), [0, false])
  later(3 * 60)
  // Twenty updated since, an agent's the last of them.
  pulls.unshift(...Array.from({ length: 20 }, (_, index) => pull(100 + index)), pull(4, 'codex/fix'))
  failing = true
  assert.deepEqual(await agents(), [0, true])
  failing = false
  later(3 * 60)
  pulls.unshift(pull(5, 'codex/more'))
  assert.deepEqual(await agents(), [0, true], 'the year as kept, those updated since read behind it')
  assert.deepEqual(await agents(), [2, false])
})

test('a year of pull requests read for a shorter period, since when it has begun, is told as it is now once read again', async t => {
  const now = Date.parse('2026-10-16T12:00:00Z')
  const first = pulseSince(52, now)
  t.mock.timers.enable({ apis: ['Date'], now })
  const request = await fixture(t)
  github(t, { commits: chain(50, now), graphql: mergedPulls([]) })
  await pullListStore(request.db).write(PULLS_KEPT, { rows: [], since: first - WEEK, through: now - HOUR, reach: first - 3 * DAY, below: 'c', next: null }, now - HOUR)
  const stale = async () => {
    const { body } = await request({ repoId: '1', weeks: '52' })
    await request.settled()
    return 'stale' in body
  }
  assert.equal(await stale(), false)
  t.mock.timers.setTime(now + 3 * 60_000)
  assert.deepEqual([await stale(), await stale()], [true, false])
})

test('two reads of the pull requests merged bring the same commits, the agents\' and every one\'s, whatever order each read them in', () => {
  const read = (merges, rebases = [], pulls = merges, pullRebases = rebases) => ({ merges, rebases, through: 1, next: null, pulls, pullRebases })
  assert.ok(sameMerges(read([['a', 1], ['b', 2]], [['c', 3, ['x', 'y']]]), read([['b', 2], ['a', 1]], [['c', 3, ['x', 'y']]])))
  assert.ok(!sameMerges(read([['a', 1]]), read([['a', 1], ['b', 2]])))
  assert.ok(!sameMerges(read([], [['c', 3, ['x', 'y']]]), read([], [['c', 3, ['x']]])))
  // Another's pull request merged, or rebased, the agents' alike: its commits
  // no longer pushed directly.
  assert.ok(!sameMerges(read([['a', 1]]), read([['a', 1]], [], [['a', 1], ['d', 4]])))
  assert.ok(!sameMerges(read([['a', 1]]), read([['a', 1]], [], [['a', 1]], [['e', 5, ['z', 'w']]])))
  assert.ok(sameMerges(read([['a', 1]], [], [['a', 1], ['d', 4]]), read([['a', 1]], [], [['d', 4], ['a', 1]])))
  assert.ok(!sameMerges({ merges: [], rebases: [], through: 1, next: null }, read([], [], [['d', 4]])), 'kept before every one\'s were read')
})

test('when a period\'s commits are made, where counted from them: its last weeks\' alone; else, as GitHub\'s statistics count it, the year\'s or more', () => {
  const at = (sha, committedAt) => made(sha, { committedAt, additions: 1, deletions: 0, authoredAt: committedAt, authorZone: 0 })
  // Mondays at 10:00: one in the year's first week, one four weeks from its
  // end, one in its last week.
  const read = commitStats([at('a', FIRST + DAY + 10 * HOUR), at('b', FIRST + 48 * WEEK + DAY + 10 * HOUR), at('c', FIRST + 51 * WEEK + DAY + 10 * HOUR)], FIRST)
  const monday = weeks => periodStats(read, weeks).punch[1][10]
  assert.deepEqual([monday(1), monday(4), monday(13), monday(52)], [1, 2, 2, 3])
  assert.deepEqual(Object.keys(periodStats(read, 4)).toSorted(), ['contributors', 'directCommits', 'lines', 'periodPunch', 'punch', 'weeks'], 'the other periods\' not sent')
  assert.equal(periodStats(read, 4).periodPunch, true)
  const counted = { weeks: [], contributors: [], punch: read.punch, lines: null }
  assert.deepEqual(periodStats(counted, 4), { ...counted, periodPunch: false })
})

test('a period\'s contributors are sent by their days alone, a year kept with their weeks too; by their weeks where GitHub\'s statistics count no days', () => {
  const [weeks, days] = [[[0, 2, 1, 1]], [[DAY, 2, 1, 1, 0, 0, 0]]]
  const kept = { weeks: [], contributors: [{ login: 'ada', id: 7, name: null, weeks, days }, { login: 'grace', id: null, name: null, weeks }], punch: [], lines: true }
  assert.deepEqual(periodStats(kept, 4).contributors, [{ login: 'ada', id: 7, name: null, weeks: [], days }, kept.contributors[1]])
})

test('a year\'s contributors are its authors\' accounts, whatever they were renamed from: a login GitHub named two by, each apart; one\'s commits read before ids were, its one account\'s', () => {
  const commit = (sha, authorLogin, authorId) => made(sha, { authorName: null, authorLogin, authorId, additions: 1, deletions: 0, authoredAt: null, authorZone: null })
  // Ada committed as ada-old before renaming, a commit of each read before
  // ids were; Linus as LINUS before a rename of its case alone; octo as
  // OCTO, one commit read before ids were.
  const read = commitStats([commit('a', 'octo', 2), commit('b', 'octo', 9), commit('c', 'octo', 9), commit('d', 'octo', undefined), commit('i', 'OCTO', undefined),
    commit('e', 'ada', null), commit('f', 'ada', 7), commit('g', 'ada-old', 7), commit('h', 'Ada-Old', null), commit('j', 'linus', 5), commit('k', 'LINUS', null)], FIRST)
  assert.deepEqual(read.contributors.map(person => [person.login, person.id, person.days[0][1]]),
    [['ada', 7, 4], ['octo', 9, 2], ['octo', null, 2], ['linus', 5, 2], ['octo', 2, 1]],
    'one contributor by the login it committed as first listed; whose the commit with no id of a login named by two is, no telling')
  assert.deepEqual([...namedAccounts(read)], [['ada', 7], ['octo', 'ambiguous'], ['linus', 5]], 'such a login no one\'s')
})

for (const status of [200, 202, 204, 422]) {
  test(`Pulse stats and lines share contributors, including GitHub status ${status}`, async () => {
    const asked = []
    let responseStatus = status
    const fetch = async url => {
      const kind = new URL(url).pathname.split('/').at(-1)
      asked.push(kind)
      await setImmediate()
      return responseStatus === 204 ? new Response(null, { status: 204 })
        : Response.json(responseStatus === 200 ? stats[kind] : {}, { status: responseStatus })
    }
    const results = await Promise.allSettled([repositoryStats('org/repo', 'token', fetch), repositoryLines('org/repo', 'token', w0 * 1000, fetch)])
    assert.deepEqual(asked.toSorted(), ['code_frequency', 'commit_activity', 'contributors', 'punch_card'])
    if (status === 202) assert.ok(results.every(result => result.status === 'rejected' && result.reason instanceof StatsPending))
    else assert.ok(results.every(result => result.status === 'fulfilled'))
    responseStatus = 200
    assert.equal((await repositoryStats('org/repo', 'token', fetch)).weeks.length, 2, 'completed or pending responses are read again')
    assert.equal(asked.filter(kind => kind === 'contributors').length, 2)
  })
}

test('a year past YEAR_COMMITS is GitHub\'s statistics, each asked once, together: any still computed, pending; lines apart, none past 10,000 commits', async t => {
  github(t)
  const read = await repositoryStats('org/repo', 'token')
  assert.deepEqual(read.weeks, [
    { week: w0 * 1000, days: [1, 0, 0, 0, 0, 0, 0], commits: 1, additions: null, deletions: null },
    { week: w1 * 1000, days: [0, 1, 2, 0, 0, 0, 0], commits: 3, additions: null, deletions: null },
  ])
  assert.deepEqual(read.contributors, [{ login: 'grace', id: null, name: null, weeks: [[w0 * 1000, 5, 0, 0]] },
    { login: 'ada', id: 7, name: null, weeks: [[w1 * 1000, 2, 0, 0]] }])
  assert.deepEqual([read.punch[0][9], read.punch[6][23], read.punch[2][3], read.lines], [4, 2, 0, null])
  const lines = await repositoryLines('org/repo', 'token', w0 * 1000)
  assert.deepEqual(lines, { weeks: [[w0 * 1000, 10, 4], [w1 * 1000, 5, 1]], contributors: [{ login: 'ada', weeks: [[w1 * 1000, 3, 1]] }, { login: 'grace', weeks: [[w0 * 1000, 1, 0]] }],
    lines: true })
  const merged = withLines(read, lines)
  assert.deepEqual([merged.weeks.map(week => [week.additions, week.deletions]), merged.contributors[1].weeks, merged.lines], [[[10, 4], [5, 1]], [[w1 * 1000, 2, 3, 1]], true])
  assert.deepEqual([withLines(read, null).lines, withLines(read, { weeks: [], contributors: [], lines: false }).lines], [null, false])
  t.mock.restoreAll()
  const asked = github(t, { answer: kind => kind === 'contributors' ? Response.json({}, { status: 202 }) : Response.json(stats[kind]) })
  await assert.rejects(repositoryStats('org/repo', 'token'), StatsPending)
  assert.deepEqual(asked.toSorted(), ['commit_activity', 'contributors', 'punch_card'], 'each asked once')
  t.mock.restoreAll()
  github(t, { answer: kind => kind === 'code_frequency' ? Response.json({ message: 'too many commits' }, { status: 422 }) : Response.json(stats[kind]) })
  assert.deepEqual(await repositoryLines('org/repo', 'token', 0), { weeks: [], contributors: [], lines: false })
  t.mock.restoreAll()
  github(t, { answer: () => new Response(null, { status: 204 }) })
  assert.deepEqual(await repositoryStats('org/repo', 'token'), { weeks: [], contributors: [], punch: Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => 0)), lines: null })
  t.mock.restoreAll()
  github(t, { answer: () => Response.json({ message: 'odd' }) })
  await assert.rejects(repositoryStats('org/repo', 'token'), { message: 'github-malformed' })
})

test('a period starts on the Sunday (UTC) that many weeks back, this week the last of them', () => {
  const thursday = Date.UTC(2026, 9, 15, 12)
  assert.equal(pulseSince(1, thursday), Date.UTC(2026, 9, 11))
  assert.equal(pulseSince(4, thursday), Date.UTC(2026, 8, 20))
  assert.equal(pulseSince(1, Date.UTC(2026, 9, 11)), Date.UTC(2026, 9, 11), 'a Sunday starts its own week')
})

test('the pull requests and issues of a period are searched by the day, and over the same days a period earlier; the latest listed first', async t => {
  const node = (number, more) => ({ number, title: ` Pull ${number} `, createdAt: '2026-10-01T00:00:00Z', author: { login: 'ada', databaseId: 7 }, ...more })
  const asked = github(t, { graphql: () => ({ data: {
    merged: { issueCount: 12, nodes: [node(4, { pullState: 'MERGED', isDraft: false, mergedAt: '2026-10-02T00:00:00Z' }),
      node(5, { pullState: 'MERGED', isDraft: false, mergedAt: '2026-10-09T00:00:00Z' }), null, node(-1, { pullState: 'MERGED' })] },
    mergedBefore: { issueCount: 8 },
    opened: { issueCount: 1, nodes: [node(6, { pullState: 'OPEN', isDraft: true, author: null })] },
    closed: { issueCount: 2, nodes: [node(3, { issueState: 'CLOSED', stateReason: 'NOT_PLANNED', closedAt: '2026-10-03T00:00:00Z' })] },
    created: { issueCount: 'x' },
  } }) })
  const read = await repositoryActivity('org/repo', 'token', 4, Date.UTC(2026, 9, 15, 12))
  assert.match(asked[0].query, /merged: search\(type: ISSUE, query: \$merged, first: 50\) \{\s*issueCount nodes/u, 'merged searched wide, GitHub sorting by no merge')
  assert.match(asked[0].query, /opened: search\(type: ISSUE, query: \$opened, first: 10\)/u)
  assert.match(asked[0].query, /closed: search\(type: ISSUE, query: \$closed, first: 50\)/u)
  assert.match(asked[0].query, /mergedBefore: search\(type: ISSUE, query: \$mergedBefore, first: 1\) \{\s*issueCount\s*\}/u, 'counted alone')
  assert.deepEqual(asked[0].variables, {
    merged: 'repo:org/repo is:pr is:merged merged:>=2026-09-20 sort:updated-desc', mergedBefore: 'repo:org/repo is:pr is:merged merged:2026-08-23..2026-09-17 sort:updated-desc',
    opened: 'repo:org/repo is:pr created:>=2026-09-20 sort:created-desc', openedBefore: 'repo:org/repo is:pr created:2026-08-23..2026-09-17 sort:created-desc',
    closed: 'repo:org/repo is:issue is:closed closed:>=2026-09-20 sort:updated-desc', closedBefore: 'repo:org/repo is:issue is:closed closed:2026-08-23..2026-09-17 sort:updated-desc',
    created: 'repo:org/repo is:issue created:>=2026-09-20 sort:created-desc', createdBefore: 'repo:org/repo is:issue created:2026-08-23..2026-09-17 sort:created-desc',
  })
  assert.deepEqual([read.since, read.previousSince], [Date.UTC(2026, 8, 20), Date.UTC(2026, 7, 23)])
  assert.deepEqual([read.merged.count, read.merged.previous, read.created.count, read.created.previous], [12, 8, 0, 0])
  assert.deepEqual(read.merged.items.map(item => item.number), [5, 4], 'the latest merged first, those not one left out')
  assert.deepEqual(read.merged.items[0], { number: 5, title: 'Pull 5', author: 'ada', authorId: 7, at: Date.UTC(2026, 9, 9), createdAt: Date.UTC(2026, 9, 1), kind: 'pulls', state: 'merged', draft: false })
  assert.deepEqual(read.opened.items[0], { number: 6, title: 'Pull 6', author: null, authorId: null, at: Date.UTC(2026, 9, 1), createdAt: Date.UTC(2026, 9, 1), kind: 'pulls', state: 'open', draft: true })
  assert.deepEqual(read.closed.items[0], { number: 3, title: 'Pull 3', author: 'ada', authorId: 7, at: Date.UTC(2026, 9, 3), createdAt: Date.UTC(2026, 9, 1), kind: 'issues', state: 'closed',
    reason: 'not-planned' })
})

test('the pulse counts the year from the default branch\'s commits as Commits keeps them, two pages read, the rest at once by when they were made, kept by its head; the period\'s pull requests and issues apart', async t => {
  const request = await fixture(t)
  const asked = github(t, { commits: chain(700, Date.now()), graphql: mergedCount(3) })
  const first = await request({ repoId: '1', weeks: '13' })
  assert.equal(first.status, 200)
  assert.deepEqual([first.body.weeks, first.body.merged.count, first.body.reading, first.body.pending], [13, 3, null, false])
  assert.equal(statistics(asked).length, 0, 'none of GitHub\'s statistics asked')
  assert.equal(first.body.stats.weeks.length, 52)
  assert.equal(yearTotal(first.body), 700)
  assert.equal(yearTotal(first.body, 'additions'), 1400, 'its lines, as each commit tells them')
  assert.deepEqual(first.body.stats.contributors.map(person => [person.login, person.id, person.name]), [['ada', 7, 'Ada']])
  assert.equal(first.body.stats.lines, true)
  assert.deepEqual([graphQueries(asked), windowPages(asked) > 0], [2, true], 'two pages read, the rest in windows of time')
  const reads = asked.length
  assert.equal((await request({ repoId: '1', weeks: '13' })).body.reading, null)
  assert.equal(asked.length, reads, 'kept by its head')
  const month = await request({ repoId: '1' })
  assert.equal(month.body.stats.weeks.length, 52, 'the year kept by its head, for every period')
  assert.deepEqual(asked.slice(reads).filter(({ query }) => !query.includes(STARTS)).map(item => /search\(|\bissues\(/u.exec(item.query)?.[0]), ['issues('],
    'the month\'s pull requests told of those kept, read for the year, its issues read as they are kept, none searched for')
  // When each period's commits are made, its own, the others' not sent.
  const punched = body => body.stats.punch.flat().reduce((sum, count) => sum + count, 0)
  const last = (body, weeks) => body.stats.weeks.slice(-weeks).reduce((sum, week) => sum + week.commits, 0)
  assert.deepEqual([punched(month.body), punched(first.body)], [last(month.body, 4), last(first.body, 13)])
  assert.deepEqual([month.body.stats.periodPunch, 'punches' in month.body.stats], [true, false])
})

test('a head moved on, its year read anew, what was walked before gone on from as the pages every tab keeps hold it, where its own fall otherwise; read on behind the answer, on serverless a part an answer', async t => {
  for (const serverless of [true, false]) {
    t.mock.restoreAll()
    const request = await fixture(t, { serverless })
    const all = chain(1300, Date.now())
    const commits = all.slice(650)
    // Read a page at a time, as many as five a part.
    const asked = github(t, { commits, windows: false })
    // The year asked, not a month: its commits, as far as 54 days back, past
    // what a month reads on a Sunday (its weeks and as many before, 49 days and
    // that Sunday's hours), all counted whatever day it is.
    await request({ repoId: '1', weeks: '52' })
    assert.equal(yearTotal((await request({ repoId: '1', weeks: '52' })).body), 650)
    // 650 on: its pages from the new head fall fifty commits from those kept.
    commits.unshift(...all.slice(0, 650))
    await repositoryViewStore(request.db).write('1\0pulse-head', { sha: all[0].oid }, Date.now())
    const before = graphQueries(asked)
    const moved = await request({ repoId: '1', weeks: '52' })
    if (serverless) {
      assert.deepEqual([moved.body.reading, yearTotal(moved.body)], [500, 650], 'five pages read, the year as it was')
      const counted = await request({ repoId: '1', weeks: '52' })
      assert.deepEqual([counted.body.reading, yearTotal(counted.body)], [null, 1300], 'on from the five')
    } else assert.deepEqual([moved.body.reading, yearTotal(moved.body)], [null, 1300], 'read on behind the answer')
    assert.equal(graphQueries(asked) - before, 7, 'what is new alone, seven pages, none of what was walked before read again')
    // Kept as the pages holding it, none of its commits again.
    const walk = (await pulseWalkStore(request.db).read(`1\0${COAUTHORS_READ}\0${PULSE_YEAR_VERSION}`)).value
    assert.deepEqual([walk.tops.length >= 13, walk.extra], [true, []], 'thirteen pages or more, every commit in one')
  }
})

test('a month counted once its weeks and as many before are read, the rest of the year read only as a longer period asks, so said, or that GitHub fails it', async t => {
  t.mock.method(console, 'warn', () => {})
  const request = await fixture(t)
  const commits = chain(400, Date.now(), DAY)
  const asked = github(t, { commits })
  const month = await request({ repoId: '1' })
  assert.deepEqual([month.body.reading, yearTotal(month.body), month.body.stats.from, graphQueries(asked)], [null, 100, pulseSince(8, Date.now()), 1],
    'a page read, its last commit\'s parent the only one not, whole as far back as its releases are read, eight weeks')
  const answer = globalThis.fetch
  const failing = t.mock.method(globalThis, 'fetch', (input, options = {}) =>
    String(options.body ?? '').includes('history(first:') ? new Response('', { status: 502 }) : answer(input, options))
  for (const weeks of ['13', '52']) assert.equal((await request({ repoId: '1', weeks, again: '1' })).status, 502, `${weeks} weeks`)
  assert.equal((await request({ repoId: '1', again: '1' })).status, 200)
  await request.settled()
  failing.mock.restore()
  const year = await request({ repoId: '1', weeks: '52' })
  assert.deepEqual([year.body.reading, 'from' in year.body.stats, graphQueries(asked), windowPages(asked)], [null, false, 3, 3],
    'two pages read on from the page kept, the rest at once')
  assert.equal(yearTotal((await request({ repoId: '1' })).body), yearTotal(year.body), 'the year whole kept for every period')
})

test('the year last counted is read once an answer, and the one kept by its head only where that is another\'s or reaches back less far', async t => {
  const request = await fixture(t)
  const all = chain(703, Date.now(), 11 * HOUR)
  const commits = all.slice(3)
  github(t, { commits })
  const read = t.mock.method(request.db, 'getUpstreamCacheEntry')
  const years = async (weeks, head) => {
    await repositoryViewStore(request.db).write('1\0pulse-head', { sha: head }, Date.now())
    await request.settled()
    read.mock.resetCalls()
    const { body } = await request({ repoId: '1', weeks })
    const rows = await Promise.all(read.mock.calls.map(call => call.result))
    return [body.reading, yearTotal(body), rows.filter(row => row?.includes('"dayLines"')).length]
  }
  await request({ repoId: '1', weeks: '52' })
  assert.deepEqual(await years('52', all[3].oid), [null, 700, 1])
  assert.deepEqual(await years('1', all[3].oid), [null, 700, 1])
  commits.unshift(...all.slice(0, 3))
  await request({ repoId: '1', weeks: '1' })
  await years('52', all[0].oid)
  assert.deepEqual(await years('52', all[0].oid), [null, 703, 1])
  // Back to the head before, as a push forced makes it.
  assert.deepEqual(await years('52', all[3].oid), [null, 700, 2])
  const last = (await repositoryViewStore(request.db).read('1\0pulse-year-last')).value
  await repositoryViewStore(request.db).write('1\0pulse-year-last', { ...last, stats: { ...last.stats, from: Date.now() - 2 * WEEK } }, Date.now())
  assert.deepEqual(await years('52', all[0].oid), [null, 703, 2])
})

test('a year counted before a push stays one, a week asked of the new head first: no commits of it read again, the push\'s alone', async t => {
  const request = await fixture(t)
  const all = chain(703, Date.now(), 11 * HOUR)
  const commits = all.slice(3)
  const asked = github(t, { commits })
  await request({ repoId: '1', weeks: '52' })
  await request.settled()
  assert.equal(yearTotal((await request({ repoId: '1', weeks: '52' })).body), 700)
  commits.unshift(...all.slice(0, 3))
  await repositoryViewStore(request.db).write('1\0pulse-head', { sha: all[0].oid }, Date.now())
  asked.length = 0
  await request({ repoId: '1', weeks: '1' })
  await request.settled()
  const week = await request({ repoId: '1', weeks: '1' })
  assert.deepEqual([week.body.reading, yearTotal(week.body), 'from' in week.body.stats], [null, 703, false], 'the year, not the weeks it needs alone')
  assert.deepEqual([graphQueries(asked), windowPages(asked)], [1, 0])
  asked.length = 0
  const year = await request({ repoId: '1', weeks: '52' })
  assert.deepEqual([year.body.reading, yearTotal(year.body), graphQueries(asked), windowPages(asked)], [null, 703, 0, 0])
})

test('a pulse opened days after is told at once as it was kept, as of when that was read, GitHub not waited for, and is as it is now once read again behind it', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const request = await fixture(t)
  const read = Date.now()
  const all = chain(120, read + 6 * DAY, 12 * HOUR)
  const commits = all.filter(commit => Date.parse(commit.committedDate) <= read)
  github(t, { commits, graphql: mergedCount(3) })
  await request({ repoId: '1', weeks: '52' })
  await request.settled()
  const before = await request({ repoId: '1', weeks: '52' })
  assert.deepEqual([yearTotal(before.body), before.body.stale], [commits.length, undefined])
  t.mock.timers.setTime(read + 6 * DAY)
  commits.splice(0, Number.POSITIVE_INFINITY, ...all)
  // GitHub's answers held till the pulse is told.
  const release = holdGraphql(t)
  const late = await request({ repoId: '1', weeks: '52' })
  assert.deepEqual([late.status, yearTotal(late.body), late.body.reading, late.body.pending, late.body.merged.count], [200, all.length - 12, null, false, 3])
  assert.equal(late.body.stale, read)
  release()
  let now = null
  for (let asks = 0; asks < 4 && (now === null || now.stale !== undefined || now.reading !== null); asks++) {
    await request.settled()
    now = (await request({ repoId: '1', weeks: '52' })).body
  }
  assert.deepEqual([yearTotal(now), now.stale, now.reading], [120, undefined, null])
})

test('a pulse answers its period\'s pull requests and issues without waiting on its year past a moment, how many of its commits are read so far told; asked again meanwhile, that read answering, none begun anew', async t => {
  const request = await fixture(t)
  const asked = github(t, { commits: chain(50, Date.now()), graphql: mergedCount(3) })
  // The year's commits held till released, each query asked counted.
  const held = Promise.withResolvers()
  const answer = globalThis.fetch
  let histories = 0
  t.mock.method(globalThis, 'fetch', (input, options = {}) => {
    if (!String(options.body ?? '').includes('history(first:')) return answer(input, options)
    histories++
    return held.promise.then(() => answer(input, options))
  })
  const early = await request({ repoId: '1', weeks: '1' })
  assert.deepEqual([early.status, early.body.merged.count, early.body.stats, early.body.reading, early.body.behind], [200, 3, null, 0, true],
    'the period told, the year reading behind it')
  assert.equal(histories, 1)
  const again = await request({ repoId: '1', weeks: '1' })
  assert.deepEqual([again.body.stats, again.body.reading], [null, 0])
  assert.equal(histories, 1, 'the read under way answering, none begun anew')
  held.resolve()
  await request.settled()
  const counted = await request({ repoId: '1', weeks: '1' })
  assert.deepEqual([counted.body.reading, counted.body.behind], [null, undefined])
  assert.ok(yearTotal(counted.body) > 0, 'the year read behind it, counted')
  assert.equal(histories, 1)
  assert.equal(graphQueries(asked), 1)
})

test('a pulse asked for again waits for its year and period to be read as they are now, the read behind the answer before it that told them as kept followed by one more; five seconds on, told how far it is', async t => {
  mockWaits(t, Date.now())
  const request = await fixture(t)
  const read = Date.now()
  const all = chain(120, read + DAY, 12 * HOUR), commits = all.slice(2)
  let merged = 3
  const asked = github(t, { commits, graphql: body => mergedCount(merged)(body) })
  const ask = async more => {
    const { body } = await request({ repoId: '1', weeks: '52', ...more })
    return [body.stats && yearTotal(body), body.merged.count, body.reading, body.stale !== undefined]
  }
  await ask()
  await request.settled()
  t.mock.timers.setTime(read + DAY)
  commits.unshift(...all.slice(0, 2))
  merged = 4
  asked.length = 0
  // The first tells the year as kept, its head read behind it.
  assert.deepEqual(await Promise.all([ask(), ask({ again: '1' }), ask({ again: '1' })]), [[118, 3, null, true], [120, 4, null, false], [120, 4, null, false]])
  await request.settled()
  // But for the stamp and tags, which the read behind the first answer may ask for too.
  const bodies = asked.map(body => JSON.stringify(body)).filter(body => !/pushedAt|refs.tags/u.test(body))
  assert.deepEqual(bodies.filter((body, at) => bodies.indexOf(body) !== at), [], 'the head, lists and commits asked of GitHub once')
  // A head moved on, its commits long to read.
  t.mock.timers.setTime(read + 2 * DAY)
  commits.unshift({ ...commits[0], oid: shaOf(500), committedDate: new Date(read + 2 * DAY).toISOString(), parents: { nodes: [{ oid: commits[0].oid }] } })
  const asking = Promise.withResolvers(), held = Promise.withResolvers()
  const answer = globalThis.fetch
  t.mock.method(globalThis, 'fetch', (input, options = {}) => {
    if (!String(options.body ?? '').includes('history(first:')) return answer(input, options)
    asking.resolve()
    return held.promise.then(() => answer(input, options))
  })
  const waiting = ask({ again: '1' })
  await asking.promise
  for (let turn = 0; turn < 50; turn++) await setImmediate()
  t.mock.timers.tick(5000)
  assert.deepEqual(await waiting, [120, 4, null, true])
  held.resolve()
  await request.settled()
  assert.deepEqual(await ask({ again: '1' }), [121, 4, null, false])
})

test('one waiting for a pulse who may no longer read it is told so, five seconds gone by or once it is read, where all but whose its commits are was read lately', async t => {
  mockWaits(t, Date.now())
  const request = await fixture(t)
  const other = await signIn(request.db, 'other', { role: 'admin', tokens: userTokens, githubUserId: 2 })
  github(t, { commits: chain(50, Date.now()), graphql: mergedPulls([mergedPull(3)]) })
  await request({ repoId: '1' })
  await request.settled()
  for (const ends of [() => t.mock.timers.tick(5000), release => { release() }]) {
    await age(repositoryViewStore(request.db), MERGES_KEPT)
    await age(pullListStore(request.db), PULLS_KEPT)
    const release = holdGraphql(t)
    assert.deepEqual(await deniedMeanwhile(request, other, [{ repoId: '1', again: '1' }], () => ends(release)), [{ status: 403, body: { error: 'forbidden' } }])
    release()
    await request.settled()
  }
})

test('a pulse counted from the branches the Commits tab read is told as counted from those again, not from a head read before them', async t => {
  mockWaits(t, Date.now())
  const request = await fixture(t)
  const read = Date.now()
  const all = chain(120, read, 12 * HOUR), commits = all.slice(2)
  const main = () => ({ name: 'main', target: { oid: commits[0].oid, committedDate: commits[0].committedDate } })
  github(t, { commits, graphql: ({ query }) => query.includes('branches: refs') ? { data: { repository: { defaultBranchRef: main(), tags: { nodes: [] },
    branches: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [main()] } } } } : { data: {} } })
  const ask = async more => {
    const { body } = await request({ repoId: '1', weeks: '52', ...more })
    return [body.stats && yearTotal(body), body.stale !== undefined]
  }
  assert.deepEqual(await ask(), [118, false])
  await request.settled()
  t.mock.timers.setTime(read + 3 * 60_000)
  commits.unshift(...all.slice(0, 2))
  await request({ repoId: '1', all: 'true', fresh: 'true' }, { path: 'history' })
  await request.settled()
  assert.deepEqual(await ask({ again: '1' }), [120, false])
  await request.settled()
  t.mock.timers.setTime(read + 6 * 60_000)
  assert.deepEqual(await ask(), [120, true])
})

test('where GitHub fails, a pulse whose head Commits alone read is told as last counted, as stale, whether or not that moved; where it refuses, or to who may no longer read it, not', async t => {
  t.mock.method(console, 'warn', () => {})
  mockWaits(t, Date.now())
  const request = await fixture(t)
  const later = minutes => { t.mock.timers.setTime(Date.now() + minutes * 60_000) }
  const all = chain(120, Date.now(), 12 * HOUR), commits = all.slice(2)
  const main = () => ({ name: 'main', target: { oid: commits[0].oid, committedDate: commits[0].committedDate } })
  github(t, { commits, graphql: ({ query }) => query.includes('branches: refs') ? { data: { repository: { defaultBranchRef: main(), tags: { nodes: [] },
    branches: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [main()] } } } } : { data: {} } })
  let failing = 'query', failure = null
  const answer = globalThis.fetch
  t.mock.method(globalThis, 'fetch', (input, options = {}) => failure && String(options.body ?? '').includes(failing) ? failure() : answer(input, options))
  const ask = async more => {
    const { status, body } = await request({ repoId: '1', weeks: '52', ...more })
    await request.settled()
    return [status, body.stats && yearTotal(body), body.stale !== undefined]
  }
  const opened = async () => [await ask(), await ask({ again: '1' })]
  const commitsRead = () => request({ repoId: '1', all: 'true', fresh: 'true' }, { path: 'history' })
  await commitsRead()
  await request.settled()
  assert.deepEqual(await ask({ again: '1' }), [200, 118, false])
  for (failure of [() => new Response('', { status: 502 }), () => new Response('{}', { status: 429, headers: { 'retry-after': '60' } })]) {
    later(12)
    assert.deepEqual(await opened(), [[200, 118, true], [200, 118, true]])
  }
  later(12)
  // Two pushed, whose head Commits reads, not what they are.
  commits.unshift(...all.slice(0, 2));
  [failing, failure] = ['history(first:', () => new Response('', { status: 502 })]
  await commitsRead()
  await request.settled()
  assert.deepEqual(await opened(), [[200, 118, true], [200, 118, true]])
  // Who may no longer read it as that failure lands is told so.
  const held = Promise.withResolvers(), other = await signIn(request.db, 'other', { role: 'admin', tokens: userTokens, githubUserId: 2 })
  failure = () => held.promise
  assert.deepEqual(await deniedMeanwhile(request, other, [{ repoId: '1', weeks: '52' }], () => held.resolve(new Response('', { status: 502 }))),
    [{ status: 403, body: { error: 'forbidden' } }])
  await request.settled()
  // The year's read alone refused.
  failure = () => Response.json({}, { status: 403 })
  assert.equal((await ask({ again: '1' }))[0], 502)
})

test('a pulse its reader comes back to, asked for again, is told with a commit pushed since, its branches read half a minute before', async t => {
  mockWaits(t, Date.now())
  const request = await fixture(t)
  const read = Date.now()
  const all = chain(120, read, 12 * HOUR), commits = all.slice(2)
  let merged = 3
  github(t, { commits, graphql: body => mergedCount(merged)(body) })
  const ask = async more => {
    const { body } = await request({ repoId: '1', weeks: '52', ...more })
    return [body.stats && yearTotal(body), body.merged.count, body.stale !== undefined]
  }
  await ask()
  await request.settled()
  t.mock.timers.setTime(read + 40_000)
  commits.unshift(...all.slice(0, 2))
  merged = 4
  assert.deepEqual(await ask(), [118, 3, false])
  await request.settled()
  assert.deepEqual(await ask({ again: '1' }), [120, 4, false])
})

test('a week\'s pulse reads the releases of what it counts, not the year\'s', async t => {
  const request = await fixture(t)
  const now = Date.now()
  const asked = github(t, { commits: chain(50, now), files: { [shaOf(1)]: ['package.json', 'CHANGELOG.md'], [shaOf(900)]: ['package.json'] },
    graphql: tagged([[shaOf(1), new Date(now - HOUR).toISOString()], [shaOf(900), new Date(now - 100 * DAY).toISOString()]], mergedCount(0)) })
  assert.equal((await request({ repoId: '1', weeks: '1' })).status, 200)
  await request.settled()
  assert.deepEqual(filesRead(asked), [`files ${shaOf(1)}`], 'a release a hundred days ago not read')
})

test('a week whose page reads back past what it counts claims its year whole no further than its releases are read: a month after it reads its own', async t => {
  const request = await fixture(t)
  const commits = chain(150, Date.now(), DAY)
  github(t, { commits, files: { [commits[30].oid]: ['package.json', 'CHANGELOG.md'] }, graphql: tagged([[commits[30].oid, commits[30].committedDate]], mergedCount(0)) })
  await request({ repoId: '1', weeks: '1' })
  await request.settled()
  const week = await request({ repoId: '1', weeks: '1' })
  assert.deepEqual([week.body.reading, week.body.stats.from], [null, pulseSince(2, Date.now())], 'a hundred days read, its releases two weeks\'')
  assert.equal(yearTotal((await request({ repoId: '1' })).body, 'releaseDays'), 1, 'the month\'s release, a month back, read')
})

test('a head moved on past YEAR_COMMITS, GitHub still computing its statistics, the year last counted answered meanwhile; a period short of the year counting its own commits', async t => {
  const request = await fixture(t)
  const asked = github(t, { commits: chain(700, Date.now()), answer: () => Response.json({}, { status: 202 }) })
  await request({ repoId: '1', weeks: '52' })
  assert.equal(yearTotal((await request({ repoId: '1', weeks: '52' })).body), 700)
  const head = 'f'.repeat(40), within = pulseSince(52, Date.now())
  const store = repositoryReadStore(request.db)
  await repositoryViewStore(request.db).write('1\0pulse-head', { sha: head }, Date.now())
  await store.write(`1\0pulse-year\0${PULSE_YEAR_VERSION}\0${head}\0${within}`, { tooMany: true }, Date.now())
  const moved = await request({ repoId: '1', weeks: '52' })
  assert.deepEqual([moved.body.pending, moved.body.reading, yearTotal(moved.body)], [true, null, 700])
  // A week, its year too many to read, read of its own commits: GitHub's statistics not asked.
  const read = statistics(asked).length
  const week = await request({ repoId: '1', weeks: '1' })
  assert.deepEqual([week.body.pending, week.body.reading], [false, null])
  assert.deepEqual((await store.read(`1\0pulse-year\0${PULSE_YEAR_VERSION}\0${head}\0${within}\0too-many`)).value,
    { within }, 'the year\'s too many, kept with it before, kept apart before the week took its place')
  assert.equal(statistics(asked).length, read, 'none of GitHub\'s statistics asked')
  // Its year too many kept apart, a week counted beside it leaves it so.
  const next = 'e'.repeat(40)
  const marked = `1\0pulse-year\0${PULSE_YEAR_VERSION}\0${next}\0${within}\0too-many`
  await repositoryViewStore(request.db).write('1\0pulse-head', { sha: next }, Date.now())
  await store.write(marked, { within }, Date.now())
  assert.equal((await request({ repoId: '1', weeks: '1' })).body.pending, false)
  assert.deepEqual((await store.read(marked)).value, { within }, 'the year\'s too many kept')
})

test('pages kept without lines, as GitHub\'s REST API lists them, are read again for the pulse', async t => {
  const request = await fixture(t)
  const commits = chain(50, Date.now())
  const asked = github(t, { commits })
  const page = commits.map(node => ({ sha: node.oid, parents: node.parents.nodes.map(parent => parent.oid), subject: node.message, authorName: 'Ada', authorLogin: 'ada',
    named: [], committedAt: Date.parse(node.committedDate), additions: null, deletions: null, authoredAt: null, authorZone: null }))
  await historyPageStore(request.db).write(`1\0${COAUTHORS_READ}\0${commits[0].oid}`, page, Date.now())
  const answer = await request({ repoId: '1', weeks: '4' })
  assert.equal(graphQueries(asked), 1, 'read again with its lines')
  assert.equal(yearTotal(answer.body, 'additions'), 100)
})

test('a repository with no commits counts none', async t => {
  const request = await fixture(t)
  github(t, { commits: [] })
  const answer = await request({ repoId: '1', weeks: '4' })
  assert.deepEqual([answer.body.stats.weeks.length, answer.body.stats.weeks.every(week => week.commits === 0), answer.body.reading], [52, true, null])
})

test('the pulse is read only with a token by a reader whose grants reach the whole repository, of a week, a month, a quarter or a year', async t => {
  github(t)
  assert.deepEqual(await (await fixture(t, { tokens: null }))({ repoId: '1' }), { status: 403, body: { error: 'github-token-required' } })
  assert.deepEqual(await (await fixture(t, { role: 'manage' }))({ repoId: '1' }), { status: 404, body: { error: 'no-directory' } })
  const request = await fixture(t)
  for (const query of [{ repoId: '0' }, { repoId: '1', weeks: '2' }, { repoId: '1', weeks: '' }, { repoId: '1', weeks: 'x' }]) {
    assert.equal((await request(query)).status, 400, JSON.stringify(query))
  }
  assert.equal((await request({ repoId: '1' }, { method: 'POST' })).status, 405)
})

test('GitHub refusing the default branch refuses the pulse as it refused it', async t => {
  mockGraphql(t, () => ({ errors: [{ type: 'NOT_FOUND' }] }))
  const request = await fixture(t)
  assert.equal((await request({ repoId: '1', weeks: '1' })).status, 404)
})

test('a period\'s pull requests and issues narrowed to some of its days and authors: each searched over those days, by any of those accounts, an app\'s as GitHub names it', async t => {
  const asked = github(t, { graphql: () => ({ data: {} }) })
  const now = Date.UTC(2026, 9, 15, 12)
  await repositoryActivity('org/repo', 'token', 4, now, globalThis.fetch, { from: Date.UTC(2026, 8, 28), to: Date.UTC(2026, 8, 28), authors: ['ada', 'dependabot[bot]'] })
  assert.equal(asked[0].variables.merged, 'repo:org/repo is:pr is:merged merged:2026-09-28..2026-09-28 author:ada author:app/dependabot sort:updated-desc')
  assert.equal(asked[0].variables.created, 'repo:org/repo is:issue created:2026-09-28..2026-09-28 author:ada author:app/dependabot sort:created-desc')
  await repositoryActivity('org/repo', 'token', 4, now, globalThis.fetch, { from: Date.UTC(2026, 8, 20), to: null, authors: ['ada'] })
  assert.equal(asked[1].variables.opened, 'repo:org/repo is:pr created:>=2026-09-20 author:ada sort:created-desc', 'on from its first day')
  await repositoryActivity('org/repo', 'token', 4, now, globalThis.fetch, { from: Date.UTC(2026, 8, 27), to: Date.UTC(2026, 9, 3), authors: [] })
  assert.equal(asked[2].variables.closed, 'repo:org/repo is:issue is:closed closed:2026-09-27..2026-10-03 sort:updated-desc', 'by anyone')
})

test('the pulse\'s pull requests and issues narrowed to a day or a week and a contributor\'s accounts, each login once whatever its case, kept for each', async t => {
  const request = await fixture(t)
  const pull = { number: 5, title: 'Pull 5', pullState: 'MERGED', isDraft: false, createdAt: '2026-09-28T00:00:00Z', mergedAt: '2026-09-28T10:00:00Z', author: { login: 'ada' } }
  const asked = github(t, { graphql: () => ({ data: { merged: { issueCount: 1, nodes: [pull] } } }) })
  const searches = () => queries(asked)
  const items = (query, options) => request({ repoId: '1', weeks: '4', ...query }, { path: 'pulse/items', ...options })
  const answer = await items({ from: '2026-09-28', to: '2026-09-28', authors: 'Ada,ada' })
  assert.equal(answer.status, 200)
  assert.deepEqual([answer.body.weeks, answer.body.merged.count, answer.body.merged.items.map(item => item.number)], [4, 1, [5]])
  assert.equal(searches().at(-1).variables.merged, 'repo:org/repo is:pr is:merged merged:2026-09-28..2026-09-28 author:ada sort:updated-desc')
  const read = searches().length
  await items({ from: '2026-09-28', to: '2026-09-28', authors: 'ada' })
  assert.equal(searches().length, read, 'kept')
  await items({ from: '2026-09-20' })
  assert.equal(searches().at(-1).variables.merged, 'repo:org/repo is:pr is:merged merged:>=2026-09-20 sort:updated-desc', 'another narrowing read apart')
  // Kept a while ago: told so, for the reader to ask again shortly for what is read behind it.
  const readAt = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now: readAt })
  await items({ from: '2026-09-21' })
  t.mock.timers.setTime(readAt + 3 * 60_000)
  const { body: { stale, merged } } = await items({ from: '2026-09-21' })
  assert.deepEqual([stale, merged.count], [readAt, 1])
  await request.settled()
  assert.equal('stale' in (await items({ from: '2026-09-21' })).body, false)
  for (const query of [{}, { from: '2026-9-28' }, { from: '2026-09-28', to: '2026-09-27' }, { from: '2026-09-28', to: '' }, { from: '2026-09-28', authors: 'a b' },
    { from: '2026-09-28', authors: Array.from({ length: 11 }, (_, at) => `user${at}`).join(',') }, { from: '2026-09-28', weeks: '2' }]) {
    assert.equal((await items(query)).status, 400, JSON.stringify(query))
  }
  assert.equal((await items({ from: '2026-09-28' }, { method: 'POST' })).status, 405)
})

test('the latest merged are listed of those most recently updated, one merged long ago but updated since giving way to those merged later', async t => {
  const merged = day => ({ number: day, title: `Pull ${day}`, pullState: 'MERGED', isDraft: false, createdAt: '2026-09-20T00:00:00Z', author: { login: 'ada' },
    mergedAt: `2026-10-${String(day).padStart(2, '0')}T00:00:00Z` })
  // As GitHub answers them, by when each was last updated: the first merged
  // on the 1st, a comment on it since.
  github(t, { graphql: () => ({ data: { merged: { issueCount: 12, nodes: [merged(1), ...Array.from({ length: 11 }, (_, at) => merged(12 - at))] } } }) })
  const read = await repositoryActivity('org/repo', 'token', 4, Date.UTC(2026, 9, 15, 12))
  assert.deepEqual(read.merged.items.map(item => item.number), [12, 11, 10, 9, 8, 7, 6, 5, 4, 3])
})
