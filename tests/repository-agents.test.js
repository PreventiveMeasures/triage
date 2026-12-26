import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { beforeEach, mock, test } from 'node:test'
import './_polyfills.js'
import { drawnKeys, templateText } from './_lit.js'

const state = {}
const askSignals = [], requests = []
let answer = null
mock.module('../client/index.js', { exports: { state } })
mock.module('../ui/view/client-managed.js', { exports: {
  fetchRepositoryAgents(repoId, part, { signal, ...options }) {
    requests.push([repoId, part, options])
    askSignals.push(signal)
    return answer(repoId, part, options)
  },
  fetchRepositoryHistory: () => new Promise(() => {}),
} })
mock.module('../ui/view/repository-code.js', { exports: { navigateToRepositoryCode() {}, shownRevision: () => ({}) } })
const opened = []
mock.module('../ui/view/lazy-dialogs.js', { exports: { openRepositoryItemDialog(props) { opened.push(props) } } })
const watching = new Map()
mock.module('../ui/view/lazy-render.js', { exports: {
  watchNearViewport(target, cb) { watching.set(target, cb) },
  unwatchNearViewport(target) { watching.delete(target) },
} })
const { agentStats, filterSessions, pullsReadShare } = await import('../ui/view/repository-agents.js')
const { agentIcon, sessionLink } = await import('../ui/view/repository-tiles.js')
const { forgetGithubUsers, knowGithubUsers } = await import('../ui/view/github-users.js')
const Agents = customElements.get('repository-agents')

let session = 0
beforeEach(() => {
  requests.length = 0
  // A session of its own each, so nothing kept from another test answers, and
  // a view come to anew, whatever that one's clock said.
  state.managedSession = { id: `s-${++session}`, role: 'admin' }
  const left = Object.assign(new Agents(), { performUpdate() {} })
  left.connectedCallback()
  left.disconnectedCallback()
})

const none = { sessions: [], tasks: [], claude: false, codex: false, agents: [] }
const claude = id => ({ sessions: [id], tasks: [], claude: true, codex: false, agents: [] })
const pull = (number, head, signals, more = {}) => ({ number, title: `Pull ${number}`, state: 'merged', draft: false, author: 'ada', createdAt: number, updatedAt: Date.now() - 3 * 3_600_000 + number,
  head, additions: 1000, deletions: 5, commits: 2, closes: [], signals, ...more })
// Each part of what `page` holds, answered apart: all the pull requests of the
// last year, `after` where more than that go on from.
const parts = page => (repoId, part) => Promise.resolve({ agents: page.agents ?? [], ...{
  pulls: { pulls: page.pulls ?? [], reading: false, read: page.pulls?.length ?? 0, highest: Math.max(0, ...(page.pulls ?? []).map(item => item.number)), after: page.after?.pulls ?? null },
  commits: { commits: page.commits ?? [], reading: null, after: page.after?.commits ?? null },
  branches: { branches: page.branches ?? [] }, issues: { issues: page.issues ?? [] },
}[part] })
// `view` as drawn once what it asked for came, as the end of its list nears where `near`.
const drawn = async (view, near = false) => {
  view.render()
  await setImmediate()
  const text = templateText(view.render())
  if (near) view.nearEnd()
  return text
}
const asked = part => requests.filter(([, name]) => name === part).map(([, , { after = null }]) => after)
const shown = repo => Object.assign(new Agents(), { repository: { repoId: 7, repo, commit: 'a'.repeat(40), path: '' } })
const firstPage = () => ({
  pulls: [pull(9, 'claude/one', claude('session_A'), { state: 'open', closes: [3] }), pull(8, 'claude/one', claude('session_A')), pull(5, 'codex/two', none),
    pull(4, 'deps/bump', none)],
  commits: [{ oid: 'c'.repeat(40), title: 'Pushed to main', at: Date.now(), author: 'ada', additions: 1, deletions: 1, signals: claude('session_A') }],
  issues: [{ number: 3, title: 'Asked', state: 'closed', author: 'grace', createdAt: 1, updatedAt: 1 }],
  // One left without a pull request, and one older than every pull request
  // read, which may be among those yet to read.
  branches: [{ name: 'codex/left', at: Date.now() - 60_000, author: 'ada', signals: none }, { name: 'codex/old', at: 1, author: 'ada', signals: none }],
  after: { pulls: `${Date.now() - 4 * 3_600_000}.4`, commits: null },
})

test('the tab reads each part at once and shows a session a tile: its agent, title opening where it ran, author, age, tasks, size, pull requests, commits and issues, and branch', async () => {
  answer = parts(firstPage())
  const view = shown('org/repo')
  assert.match(templateText(view.render()), /Reading what the agents did…/u)
  await setImmediate()
  const text = templateText(view.render())
  assert.deepEqual(requests, [[7, 'pulls', {}], [7, 'commits', {}], [7, 'branches', {}], [7, 'issues', {}]], 'and none again as it is drawn')
  assert.match(text, /aria-pressed=true [^\n]*>All<span class="n">3\+<\/span>/u)
  assert.match(text, />Claude<span class="n">1\+</u)
  assert.match(text, />Codex<span class="n">2\+</u)
  // How much of the pull requests were read, by the highest number of them: 4 of 9.
  assert.match(text, /role="progressbar" aria-valuemin="0" aria-valuemax="100"\s*aria-valuenow=44 aria-label=4 pull requests read data-tooltip=4 pull requests read>[^]*>44%<\/span>/u)
  // Each agent's pull requests, branches and commits to main without one, by icon, more to come
  // where its pages are left: pull requests', and the branches waiting on them, not commits'.
  assert.match(text, /role="group" aria-label=Claude>[^]*aria-label=2\+ pull requests[^]*aria-label=1\+ branches[^]*aria-label=1 commit to the default branch without a pull request/u)
  assert.match(text, /role="group" aria-label=Codex>[^]*aria-label=1\+ pull requests[^]*aria-label=2\+ branches[^]*<\/span>\s*<\/span><\/span>/u)
  assert.doesNotMatch(text, /aria-label=0 commits/u, 'none pushed without a pull request, none counted')
  // The session: its two pull requests and its commit to main, the issue it names.
  assert.match(text, /aria-label=Claude[^]*href=https:\/\/claude\.ai\/code\/session_A[^>]*>Pull 8<[^]*ada[^]*now<\/time>[^]*\+2,001[^]*−11/u)
  assert.match(text, /href=https:\/\/github\.com\/org\/repo\/pull\/9[^]*?>#9<[^]*pull\/8[^]*?>#8<[^]*commit\/c{40}[^]*?><code>ccccccc<\/code>[^]*issues\/3[^]*?><span class="sr-only">Issue <\/span>#3</u)
  assert.match(text, /<code>claude\/one<\/code>/u)
  // Each chip with how many follow it, seen past the last that fits.
  assert.match(text, /data-rest=3>#9<[^]*data-rest=2>#8<[^]*data-rest=1><code>[^]*issues\/3[^]*?data-rest=>/u)
  // A Codex branch's pull request, one left without any; work no agent did is none.
  assert.match(text, /href=https:\/\/github\.com\/org\/repo\/pull\/5[^>]*>Pull 5</u)
  // A tile's tasks counted only where its chips don't count them all: its pull requests' and commits' do.
  assert.doesNotMatch(text, /\d+ tasks?\b/u)
  assert.match(text, /href=https:\/\/github\.com\/org\/repo\/tree\/codex\/left[^>]*>codex\/left<[^]*no pull request/u)
  assert.doesNotMatch(text, /Pull 4/u)
  assert.doesNotMatch(text, /codex\/old/u, 'older than those read, it waits for the rest')
  assert.doesNotMatch(text, />More</u)
  // Opened by none, its name is the one its repositories list it by, once they arrive.
  const unnamed = shown(null)
  assert.doesNotMatch(templateText(unnamed.render()), /href=https:\/\/github\.com/u)
  unnamed.repo = 'org/named'
  assert.match(templateText(unnamed.render()), /href=https:\/\/github\.com\/org\/named\/pull\/9/u)
})

test('a tile says how many tasks only where its chips don\'t count them all: not for pull requests\' or commits\' alone, or both', async () => {
  const pushed = (char, id) => ({ oid: char.repeat(40), title: `Pushed ${char}`, at: Date.now(), author: 'ada', additions: 1, deletions: 1, signals: claude(id) })
  // And a Codex task's commit, more pull requests to read.
  answer = parts({ pulls: [pull(9, 'claude/one', claude('session_P')), pull(8, 'claude/one', claude('session_P'))],
    commits: [pushed('d', 'session_C'), pushed('e', 'session_C'), { ...pushed('f', null), signals: { sessions: [], tasks: ['task_e_123456'], claude: false, codex: false, agents: [] } }],
    after: { pulls: '1.1', commits: null } })
  const view = shown('org/repo')
  view.render()
  await setImmediate()
  const text = templateText(view.render())
  assert.match(text, />Pull 8</u)
  assert.match(text, />Pushed [de]</u)
  assert.doesNotMatch(text, /\d+ tasks?\b/u)
  // The bar's counts none of none, more to read or not: Codex's commit alone.
  assert.match(text, /role="group" aria-label=Codex>[^]*?aria-label=1 commit to the default branch without a pull request[^]*?<\/span>\s*<\/span>/u)
  assert.doesNotMatch(text, /aria-label=0\+? /u)
})

test('a tile names its author where a user is one, none where only an agent\'s own account is; a single task\'s age and lines are beside its chip', async () => {
  knowGithubUsers({ users: { claude: { agent: 'claude' } } })
  const pushed = (char, id, author) => ({ oid: char.repeat(40), title: `Pushed ${char}`, at: Date.now(), author, additions: 3, deletions: 2, signals: claude(id) })
  answer = parts({ pulls: [pull(9, 'claude/one', claude('session_P')), pull(7, 'claude/two', claude('session_M'), { author: 'claude' })],
    commits: [pushed('d', 'session_C', 'claude'), pushed('e', 'session_M', 'claude'), pushed('f', 'session_U', 'claude'), pushed('a', 'session_U', 'ada')] })
  const view = shown('org/repo')
  view.render()
  await setImmediate()
  const tiles = Object.fromEntries(templateText(view.render()).split('<li ').slice(1).map(tile => [tile.match(/claude\.ai\/code\/(session_\w)/u)[1], tile]))
  forgetGithubUsers()
  const metas = tile => tile.match(/class="issue-meta"/gu)?.length ?? 0
  // Claude's commit alone, by its own account: no line above its chip, its age and lines beside it.
  assert.doesNotMatch(tiles.session_C, /issue-author/u)
  assert.equal(metas(tiles.session_C), 1)
  assert.match(tiles.session_C, /class="agent-task-row"><span class="agent-chips">[^]*<code>ddddddd<\/code><\/a><\/span><span class="issue-meta"><time [^>]*>now<\/time><span class="issue-diff"><span class="is-added">\+3<\/span>\s*<span class="is-deleted">−2</u)
  // A user's pull request alone: its author above, its age and lines beside its chip.
  assert.match(tiles.session_P, /class="issue-meta"><span class="issue-author">ada<\/span><\/span>\s*<span class="agent-task-row">[^]*>#9<\/a><\/span><span class="issue-meta"><time [^>]*>[^<]+<\/time><span class="issue-diff">[^]*\+1,000/u)
  // Tasks of Claude's own alone: their age and lines above their chips, no author.
  assert.doesNotMatch(tiles.session_M, /issue-author/u)
  assert.equal(metas(tiles.session_M), 1)
  assert.match(tiles.session_M, /class="issue-meta"><time [^>]*>now<\/time><span class="issue-diff">[^]*<\/span><\/span>\s*<span class="agent-task-row"><span class="agent-chips">[^]*>#7<[^]*<code>eeeeeee<\/code><\/a><\/span><\/span>/u)
  // A user among its authors is named, Claude's account before them or not.
  assert.match(tiles.session_U, /class="issue-meta"><span class="issue-author">ada<\/span><time /u)
  assert.equal(metas(tiles.session_U), 1)
})

test('the last year of pull requests reads on of itself, page after page with no click, each once, the sessions made again of all read', async () => {
  const at = Date.now() - 5 * 3_600_000
  answer = (repoId, part, { after } = {}) => {
    if (part !== 'pulls') return parts(firstPage())(repoId, part)
    if (!after) return Promise.resolve({ pulls: firstPage().pulls, reading: true, read: 100, highest: 400, after: `${at}.4` })
    return Promise.resolve(after === `${at}.4` ? { pulls: [], reading: true, read: 200, highest: 400, after: `${at - 1}.3` }
      : { pulls: [pull(8, 'claude/one', claude('session_A')), pull(2, 'claude/one', none)], reading: false, read: 300, highest: 400, after: null })
  }
  const view = shown('org/repo')
  let text = await drawn(view)
  assert.match(text, /Pull 8/u, 'those read show at once')
  assert.match(text, /aria-valuenow=25 aria-label=100 pull requests read/u)
  assert.match(text, /read-gauge is-reading/u)
  assert.match(text, /role="status">Reading what the agents did…</u)
  assert.doesNotMatch(text, /<button[^>]*>(?:More|Read older)</u)
  text = await drawn(view)
  assert.match(text, /aria-valuenow=50 /u, 'on after a page that added no session')
  text = await drawn(view)
  assert.deepEqual(asked('pulls'), [null, `${at}.4`, `${at - 1}.3`])
  assert.match(text, /aria-valuenow=100 aria-label=300 pull requests read[^]*class="read-gauge-check"/u, 'all read, a check')
  assert.doesNotMatch(text, />100<\/span>/u)
  assert.match(text, />Pull 2</u, 'an older one on its branch, its first task now')
  assert.match(text, /codex\/old[^]*no pull request/u, 'all read, a branch without one shows')
  assert.doesNotMatch(text, /Reading what the agents did…/u)
  await drawn(view)
  assert.equal(asked('pulls').length, 3, 'none left to read')
})

test('what comes first shows first, no part waiting on another; one failing says so beside what the others told, and Retry asks for it alone', async () => {
  let pulls = null
  let fail = true
  answer = (repoId, part) => part === 'pulls' ? new Promise(resolve => { pulls = resolve })
    : part === 'branches' && fail ? Promise.reject(new Error('GitHub refused the branches.')) : parts(firstPage())(repoId, part)
  const view = shown('org/repo')
  let text = await drawn(view)
  assert.match(text, /Pushed to main/u, 'a commit, its pull requests not read yet')
  assert.match(text, />Claude<span class="n">1\+</u)
  assert.doesNotMatch(text, /Pull 8|codex\/left/u)
  assert.match(text, /role="alert">GitHub refused the branches\.<[^]*>Retry</u)
  pulls(await parts(firstPage())(7, 'pulls'))
  text = await drawn(view)
  assert.match(text, /Pull 8/u)
  assert.doesNotMatch(text, /codex\/left/u)
  fail = false
  requests.length = 0
  view.retry(view.read())
  text = await drawn(view)
  assert.deepEqual(requests, [[7, 'branches', {}]])
  assert.match(text, /codex\/left/u)
  assert.doesNotMatch(text, /role="alert"/u)
})

test('a part waited for that fails is asked for again as one still as it was, nothing said; let go of as the tab is left, as it is next drawn', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 })
  const page = firstPage()
  answer = async (repoId, part, { again }) => {
    if (again) throw new Error('Bad gateway')
    return { ...await parts(page)(repoId, part), ...part === 'branches' ? { stale: Date.now() - 5 * 60_000 } : {} }
  }
  const view = Object.assign(shown('org/repo'), { performUpdate() {} })
  view.connectedCallback()
  await drawn(view)
  await setImmediate()
  assert.doesNotMatch(await drawn(view), /Bad gateway/u)
  const before = asked('branches').length
  t.mock.timers.tick(1100)
  await drawn(view)
  assert.deepEqual([before, asked('branches').length], [2, 3])
  // Left as it waits.
  const waited = Promise.withResolvers()
  answer = () => waited.promise
  t.mock.timers.tick(2100)
  view.render()
  const signal = askSignals.at(-1)
  assert.deepEqual([asked('branches').length, signal.aborted], [4, false])
  view.disconnectedCallback()
  assert.equal(signal.aborted, true)
  waited.reject(signal.reason)
  await setImmediate()
  view.connectedCallback()
  view.render()
  assert.equal(asked('branches').length, 5)
  view.disconnectedCallback()
})

test('an answer the server reads again behind it is asked for again at once, then a second later and twice as long each, till one read now replaces it, those read past it kept', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 })
  const old = Date.now() - 3 * 24 * 3_600_000
  let stale = old
  let page = { pulls: [pull(5, 'codex/two', none)], branches: [{ name: 'codex/gone', at: Date.now(), author: 'ada', signals: none }], after: { pulls: `${old}.5`, commits: null } }
  answer = async (repoId, part, { after } = {}) => after ? { pulls: [pull(1, 'codex/first', none, { updatedAt: old - 1 })], reading: false, past: 1, after: null }
    : { ...await parts(page)(repoId, part), ...stale === null || part === 'issues' || part === 'commits' ? {} : { stale } }
  const view = shown('org/repo')
  let text = await drawn(view)
  assert.match(text, /class=history-summary read-gauge is-reading [^>]*aria-label=1 pull request read\. Updating…/u, 'the ring says so, the bar not moved for it')
  assert.match(text, /Pull 5/u)
  assert.deepEqual(requests.slice(4), [[7, 'pulls', { again: true }], [7, 'branches', { again: true }]], 'the server to wait for what is new')
  await drawn(view)
  view.nearEnd()
  await drawn(view)
  assert.deepEqual(asked('pulls'), [null, null, `${old}.5`])
  assert.match(await drawn(view), /Pull 1</u)
  t.mock.timers.tick(1100)
  await drawn(view)
  assert.deepEqual([asked('pulls').length, asked('branches').length, asked('issues').length], [4, 3, 1], 'only those not as they are now')
  t.mock.timers.tick(1100)
  await drawn(view)
  assert.equal(asked('pulls').length, 4, 'twice as long after')
  stale = null
  page = { ...page, pulls: [pull(6, 'codex/new', none), pull(5, 'codex/two', none, { title: 'Renamed' })], branches: [] }
  t.mock.timers.tick(1100)
  text = await drawn(view)
  assert.equal(asked('pulls').length, 5)
  assert.match(text, /Pull 6[^]*Renamed[^]*Pull 1</u)
  assert.doesNotMatch(text, /Updating…|Pull 5|codex\/gone/u)
  assert.match(text, /aria-valuenow=100 /u, 'those past the year not read again')
  assert.doesNotMatch(text, /is-reading/u)
  t.mock.timers.tick(60_000)
  await drawn(view)
  assert.equal(asked('pulls').length, 5)
  // One never read again: as of when it was, in words.
  stale = old
  state.managedSession = { id: `s-${++session}`, role: 'admin' }
  const left = shown('org/repo')
  for (let second = 0; second < 70; second++) {
    await drawn(left)
    t.mock.timers.tick(1000)
  }
  assert.match(await drawn(left), /class="activity-updating" role="status">As of [^<]*\d/u)
})

test('commits the server is still reading the year of show as they come, asked for again while each answer tells more, the last in place of all before it', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 })
  const pushed = char => ({ oid: char.repeat(40), title: `Pushed ${char}`, at: Date.now(), author: 'ada', additions: 1, deletions: 1, signals: claude(`session_${char}`) })
  const answers = [{ commits: [pushed('a'), pushed('b')], reading: 500 }, { commits: [pushed('a')], reading: 900 }, { commits: [pushed('a'), pushed('c')], reading: null }]
  answer = (repoId, part) => part === 'commits' ? Promise.resolve({ after: null, ...answers[Math.min(asked('commits').length, 3) - 1] }) : parts({})(repoId, part)
  const view = shown('org/repo')
  assert.match(await drawn(view), /Pushed b[^]*Pushed a[^]*Reading what the agents did…/u)
  t.mock.timers.tick(1100)
  assert.match(await drawn(view), /Pushed b/u, 'none lost to an answer of fewer')
  t.mock.timers.tick(1100)
  const text = await drawn(view)
  assert.match(text, /Pushed c/u)
  assert.doesNotMatch(text, /Pushed b|Reading what the agents did…/u)
  t.mock.timers.tick(60_000)
  await drawn(view)
  assert.equal(asked('commits').length, 3)
})

test('the agent picked, and the filter, pick among the sessions read; a session links where it ran, else on GitHub', async () => {
  answer = parts(firstPage())
  const view = shown('org/repo')
  view.render()
  await setImmediate()
  const sessions = view.read().sessions
  assert.deepEqual(filterSessions(sessions, 'codex', '').map(item => item.title), ['codex/left', 'Pull 5'])
  assert.deepEqual(filterSessions(sessions, 'all', 'ccccccc').map(item => item.title), ['Pull 8'])
  assert.deepEqual(filterSessions(sessions, 'all', 'asked #9').map(item => item.title), ['Pull 8'])
  assert.deepEqual(filterSessions(sessions, 'claude', 'left'), [])
  view.pick('codex')
  assert.doesNotMatch(templateText(view.render()), /Pull 8/u)
  view._filter = 'nothing'
  assert.match(templateText(view.render()), /None of the Codex sessions read match\./u)
  view.pick('all')
  assert.deepEqual([agentStats(sessions, 'claude'), agentStats(sessions, 'codex')], [{ pulls: 2, branches: 1, commits: 1 }, { pulls: 1, branches: 2, commits: 0 }])
  const base = { sessions: [], tasks: [], pulls: [], commits: [], branches: [] }
  assert.equal(sessionLink({ ...base, tasks: ['task_e_123456'] }, 'org/repo'), 'https://chatgpt.com/codex/tasks/task_e_123456')
  assert.equal(sessionLink({ ...base, commits: [{ oid: 'c'.repeat(40) }] }, 'org/repo'), `https://github.com/org/repo/commit/${'c'.repeat(40)}`)
  assert.equal(sessionLink({ ...base, branches: ['codex/a b'] }, null), null, 'a repository unnamed yet links none on GitHub')
})

test('past the last year more is read as the list\'s end nears, not while a filter picks, till ten pages in a row add no session; then a click reads on', async () => {
  // Pages of pull requests no agent made: none adds a session.
  answer = (repoId, part, { after } = {}) => after ? Promise.resolve({ pulls: [pull(1000 - Number(after.split('.')[1]), 'deps/bump', none)], reading: false, past: 1, after: `1.${Number(after.split('.')[1]) + 1}` })
    : parts({ ...firstPage(), after: { pulls: '1.1', commits: null } })(repoId, part)
  const view = shown('org/repo')
  await drawn(view)
  const end = { isConnected: true }
  view.querySelector = selector => selector === '.agents-end' ? end : null
  view._filter = 'x'
  assert.doesNotMatch(templateText(view.render()), /agents-end/u)
  view.updated()
  watching.get(end)(true)
  assert.equal(asked('pulls').length, 1, 'not while a filter picks')
  view._filter = ''
  for (let page = 0; page < 15; page++) {
    view.updated()
    watching.get(end)(true)
    await drawn(view)
  }
  assert.equal(asked('pulls').length, 11)
  const text = templateText(view.render())
  assert.match(text, /@click=\(\) => readOlder\([^)]*, true\)[^>]*>Read older</u)
  assert.doesNotMatch(text, /agents-end/u)
  const failing = answer
  answer = () => Promise.reject(new Error('GitHub is slow.'))
  view.read().parts.pulls.quiet = 0
  view.nearEnd()
  assert.match(await drawn(view, true), /role="alert">GitHub is slow\.<[^]*>Retry</u, 'one failing says why, none asked again of itself')
  assert.equal(asked('pulls').length, 12)
  answer = failing
  view.retry(view.read())
  await drawn(view, true)
  await drawn(view)
  assert.equal(asked('pulls').at(-1), '1.11', 'read on from where it was')
})

test('a long list shows sixty tiles, sixty more each time their end nears, from the first again for another agent; a list that fails says why', async () => {
  answer = parts({ pulls: Array.from({ length: 150 }, (_, index) => pull(index + 1, `codex/b-${index}`, none)) })
  const view = shown('org/repo')
  const tiles = text => text.match(/<li /gu).length
  assert.equal(tiles(await drawn(view)), 60)
  assert.match(templateText(view.render()), />All<span class="n">150</u)
  view.nearEnd()
  assert.equal(tiles(templateText(view.render())), 120)
  assert.deepEqual(drawnKeys(view.render()).slice(0, 2), ['pull-150', 'pull-149'], 'each tile its session\'s, for the focus to stay on as others come above')
  view.nearEnd()
  assert.equal(tiles(templateText(view.render())), 150)
  assert.doesNotMatch(templateText(view.render()), /agents-end/u)
  view.pick('codex')
  assert.equal(tiles(templateText(view.render())), 60)
  view.pick('all')
  answer = () => Promise.reject(new Error('Reading what the agents did needs your GitHub sign-in.'))
  state.managedSession = { id: `s-${++session}`, role: 'admin' }
  const text = await drawn(shown('org/repo'))
  assert.match(text, /role="alert">Reading what the agents did needs your GitHub sign-in\.<[^]*Retry/u)
  assert.equal(text.match(/role="alert"/gu).length, 1)
})

test('a session clicked, its card or title, opens its popup; a pull request or issue of it, that one\'s; a commit, on GitHub; held with a key, a link', async () => {
  answer = parts(firstPage())
  const view = shown('org/repo')
  view.render()
  await setImmediate()
  const claudeSession = view.read().sessions.find(item => item.id === 'session_A')
  const click = (more = {}) => ({ button: 0, target: { closest: () => null }, prevented: false, stopped: false,
    preventDefault() { this.prevented = true }, stopPropagation() { this.stopped = true }, ...more })
  opened.length = 0
  const card = click()
  view.openSession(card, claudeSession)
  assert.equal(card.prevented, true)
  assert.deepEqual(opened, [{ repository: view.repository, target: { session: claudeSession } }])
  // Its popup by the name the tab was handed, where it was opened by none.
  const unnamed = Object.assign(shown(null), { repo: 'org/named' })
  unnamed.openSession(click(), claudeSession)
  unnamed.openItem(click(), 9, null)
  assert.deepEqual(opened.splice(-2).map(props => props.repository.repo), ['org/named', 'org/named'])
  const commit = click({ target: { closest: selector => selector === '.agent-chip.is-commit' ? {} : null } })
  view.openSession(commit, claudeSession)
  assert.equal(commit.prevented, false, 'a commit opens on GitHub')
  const held = click({ metaKey: true })
  view.openSession(held, claudeSession)
  assert.equal(held.prevented, false)
  const chip = click()
  view.openItem(chip, 9, { kind: 'pulls', ...claudeSession.pulls[0] })
  assert.deepEqual([chip.prevented, chip.stopped], [true, true], 'its own popup, not its session\'s')
  assert.deepEqual(opened.at(-1).target, { number: 9, preview: { kind: 'pulls', ...claudeSession.pulls[0] } })
  assert.equal(opened.length, 2)
  // Each chip of a pull request or issue opens its own; a commit's none.
  const text = templateText(view.render())
  assert.match(text, /pull\/9 [^]*?@click=event => this\.openItem\(event, preview\.number, preview\)[^]*?>#9</u)
  assert.match(text, /commit\/c{40} [^]*?@click=\s+data-rest=1><code>/u)
})

test('an agent the server knows by its app: picked after Claude and Codex, counted before them, its avatar its mark, first on its tiles, Claude\'s beside it where its marks are', async () => {
  const neo = { ...none, agents: ['neo'] }
  answer = parts({ pulls: [pull(12, 'neo/links', { ...neo, claude: true }), pull(11, 'neo/bump', neo), pull(10, 'claude/one', claude('session_A'))],
    agents: [{ id: 'neo', name: ' Neo ', avatar: 'app-3115942' }, { id: 'claude', name: 'Not Claude', avatar: 'app-1' }, { id: 'odd one', name: 'Odd', avatar: 'app-2' },
      { id: 'nameless', avatar: 'app-3' }, { id: 'odd-avatar', name: 'Odd', avatar: '../x' }, { id: 'copilot', name: 'Copilot' }] })
  const view = shown('org/repo')
  view.render()
  await setImmediate()
  assert.deepEqual(view.read().agents, [{ id: 'neo', name: 'Neo', avatar: 'app-3115942' }, { id: 'copilot', name: 'Copilot', avatar: null }],
    'only well formed, never Claude or Codex; one the app draws its mark for, without an avatar')
  assert.match(templateText(agentIcon('copilot')), /^<span class="agent-logo" aria-hidden="true"><svg [^>]*viewBox="0 0 24 24"/u, 'Copilot\'s mark, drawn, not fetched')
  const text = templateText(view.render())
  assert.match(text, />Claude<span class="n">2<[^]*>Codex<span class="n">0<[^]*class=agent-pick is-neo [^]*src=\/api\/avatar\/app-3115942 [^]*>Neo<span class="n">2</u)
  assert.doesNotMatch(text, /agent-pick is-copilot/u, 'an agent the server knows with no session read is not picked among')
  assert.match(text, /class="agent-totals"><span class="agent-stats" role="group" aria-label=Neo>[^]*aria-label=Claude>/u)
  assert.doesNotMatch(text, /role="group" aria-label=Codex>/u, 'an agent with no session read is not counted')
  assert.match(text, /class="issue-rail"><span class=agent-mark is-neo role="img" aria-label=Neo><img class="agent-avatar" src=\/api\/avatar\/app-3115942 [^]*<span class=agent-mark is-claude role="img" aria-label=Claude>[^]*>Pull 12</u)
  assert.equal(view.read().sessions.filter(item => item.agents[0] === 'neo').length, 2, 'a pull request a session')
})

test('how much of the pull requests were read: all once none are left, else of the numbers up to the highest, each taken for one, short of all', () => {
  const part = (read, highest, more = {}) => ({ status: 'ready', reading: false, after: '1.1', read, past: 0, highest, ...more })
  assert.equal(pullsReadShare(part(4, 9)), 44)
  assert.equal(pullsReadShare(part(4, 9, { past: 2 })), 66, 'those past the last year with them')
  assert.equal(pullsReadShare(part(100, 100)), 99, 'more left, short of all')
  assert.equal(pullsReadShare(part(0, 0)), 0)
  assert.equal(pullsReadShare(part(1, 2, { after: null })), 100)
  assert.equal(pullsReadShare(part(1, 2, { after: null, reading: true })), 50)
})
