import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { setImmediate } from 'node:timers/promises'
import { beforeEach, mock, test } from 'node:test'
import './_polyfills.js'
import { keyedValue, repeatKeys, templateText, templates } from './_lit.js'
import { answerFetch } from './_fetch.js'
import { managedRoutePath, parseManagedRoute } from '../common/managed/routes.js'
import { fetchRepositoryHistory, prefetchActivity } from '../ui/managed/bundle-data.js'
import { firstParentLine, historyLayout, historyOrder } from '../ui/view/history-graph.js'

const state = {}
const navigations = [], requests = [], signals = []
let answer = null
mock.module('../client/index.js', { exports: { state } })
mock.module('../ui/view/client-managed.js', { exports: {
  fetchRepositoryHistory(repoId, ref, path, { signal, ...options }) {
    requests.push([repoId, ref, path, options])
    signals.push(signal)
    return answer(repoId, ref, path, options)
  },
} })
const watching = new Map()
mock.module('../ui/view/lazy-render.js', { exports: {
  watchNearViewport(target, cb) { watching.set(target, cb) },
  unwatchNearViewport(target) { watching.delete(target) },
} })
mock.module('../ui/view/repository-compare.js', { exports: { repositoryCompareSource: () => null } })
mock.module('../ui/view/repository-code.js', { exports: {
  navigateToRepositoryCode(route) { navigations.push(route) },
  shownRevision: ({ revision, commit }) => revision?.name ? revision : { kind: 'commit', name: commit },
} })
const { compactTime, historyRefs, plantedCommits, revisionHistory, unmergedCommits, unwatchHistories, watchHistories } = await import('../ui/view/repository-history.js')
const History = customElements.get('repository-history')

const [a, b, c, d, e, x] = ['a', 'b', 'c', 'd', 'e', 'f'].map(char => char.repeat(40))
const commit = (sha, parents, at, subject = `commit ${sha[0]}`) => ({ sha, parents, subject, authorName: 'Ada', authorLogin: null, committedAt: at })

let session = 0
beforeEach(() => {
  requests.length = 0
  navigations.length = 0
  // A session of its own each, so nothing kept from another test answers.
  state.managedSession = { id: `s-${++session}`, role: 'admin' }
})

test('Commits have a route of their own beside the code viewer\'s others, which History\'s links still open', () => {
  const route = { view: 'repository-code', repoId: 7, commit: a, path: 'src', bundleTab: 'commits' }
  assert.equal(managedRoutePath(route), `/repo/7/${a}/commits?path=src`)
  assert.deepEqual(parseManagedRoute(new URL(managedRoutePath(route), 'https://triage.test')), route)
  assert.deepEqual(parseManagedRoute(new URL(`https://triage.test/repo/7/${a}/history?path=src`)), route)
  assert.equal(managedRoutePath({ ...route, bundleTab: 'history' }), null, 'no route names History')
  assert.equal(parseManagedRoute(new URL(`https://triage.test/repo/7/${a}/commits/2`)), null, 'only Code names a file')
})

test('commits list newest first, but never a parent before a child of it, whatever its clock says', () => {
  const ordered = historyOrder([commit(d, [], 40), commit(b, [d], 20), commit(c, [d], 30), commit(a, [b, c], 50), commit(e, [a], 10)])
  assert.deepEqual(ordered.map(item => item.sha[0]), ['e', 'a', 'c', 'b', 'd'], 'e, dated before its parent a, comes first all the same')
  assert.deepEqual([...firstParentLine(ordered, e)], [e, a, b, d])
})

test('a merge draws its other parent on a lane of its own, which joins the first lane where the lines meet, and a parent not listed as a short line on', () => {
  const ordered = historyOrder([commit(a, [b, c], 50), commit(c, [d], 40), commit(b, [d], 30), commit(d, [e], 20), commit(e, [x], 10)])
  const layout = historyLayout(ordered, { trunk: firstParentLine(ordered, a) })
  assert.deepEqual(layout.rows.map(({ commit: item, col, color }) => [item.sha[0], col, color]), [['a', 0, 0], ['c', 1, 1], ['b', 0, 0], ['d', 0, 0], ['e', 0, 0]])
  assert.deepEqual(layout.segments, [
    { row: 0, from: 0, to: 0, color: 0 }, { row: 0, from: 0, to: 1, color: 1 },
    { row: 1, from: 0, to: 0, color: 0 }, { row: 1, from: 1, to: 1, color: 1 },
    { row: 2, from: 0, to: 0, color: 0 }, { row: 2, from: 1, to: 0, color: 1 },
    { row: 3, from: 0, to: 0, color: 0 },
  ])
  assert.deepEqual(layout.stubs, [{ row: 4, col: 0, straight: true, color: 0 }])
  assert.equal(layout.width, 2)
})

test('the default branch keeps the first lane and color, a branch with newer commits beside it', () => {
  const ordered = historyOrder([commit(d, [], 10), commit(c, [d], 20), commit(b, [d], 30), commit(a, [c], 40)])
  assert.deepEqual(ordered.map(item => item.sha[0]), ['a', 'b', 'c', 'd'])
  const layout = historyLayout(ordered, { trunk: firstParentLine(ordered, b) })
  assert.deepEqual(layout.rows.map(({ commit: item, col, color }) => [item.sha[0], col, color]), [['a', 1, 1], ['b', 0, 0], ['c', 1, 1], ['d', 0, 0]])
  assert.deepEqual(layout.segments.filter(segment => segment.row === 2), [{ row: 2, from: 0, to: 0, color: 0 }, { row: 2, from: 1, to: 0, color: 1 }])
  // Without one, the newest takes it.
  assert.deepEqual(historyLayout(ordered).rows.map(row => row.col), [0, 1, 0, 0])
})

test('lines side by side take colors unlike each other\'s, and a directory\'s commits draw as one line', () => {
  const ordered = historyOrder([commit(a, [d], 40), commit(b, [d], 30), commit(c, [d], 20), commit(d, [], 10)])
  assert.deepEqual(historyLayout(ordered, { colors: 2 }).rows.map(row => [row.col, row.color]), [[0, 0], [1, 1], [2, 0], [0, 0]])
  const linear = historyLayout([commit(a, [x], 30), commit(c, [x], 20), commit(e, [x], 10)], { linear: true })
  assert.deepEqual(linear.rows.map(row => row.col), [0, 0, 0])
  assert.deepEqual(linear.segments, [{ row: 0, from: 0, to: 0, color: 0 }, { row: 1, from: 0, to: 0, color: 0 }])
  assert.deepEqual(linear.stubs, [{ row: 2, col: 0, straight: true, color: 0 }], 'its history goes on past the last')
})

test('a line\'s time is how long ago, within a week, else its day; branches name a commit before tags, the default branch first', () => {
  const now = Date.UTC(2026, 9, 15, 12)
  assert.deepEqual([30e3, 5 * 60e3, 3 * 3600e3, 2 * 86400e3, 10 * 86400e3, -2 * 86400e3].map(ago => compactTime(now - ago, now)), ['now', '5m', '3h', '2d', 'Oct 5', 'Oct 17'])
  assert.equal(compactTime(Date.UTC(2024, 9, 14, 12), now), 'Oct 14, 2024')
  assert.equal(compactTime(null, now), '')
  const named = historyRefs({ branches: [{ name: 'feature', sha: a }, { name: 'main', sha: a }], tags: [{ name: 'v1', sha: a }, { name: 'v0', sha: b }] }, 'main')
  assert.deepEqual(named.get(a), [{ kind: 'branch', name: 'main', main: true }, { kind: 'branch', name: 'feature', main: false }, { kind: 'tag', name: 'v1' }])
  assert.deepEqual(named.get(b), [{ kind: 'tag', name: 'v0' }])
})

test('a squash merge is drawn as the merge it was, its pull request\'s own commits on a lane of their own, those a reused branch shares once', () => {
  const [squash, squash2, p1, p2, p3, base] = ['1', '2', '3', '4', '5', '6'].map(char => char.repeat(40))
  // main: #4 squashed, then #2; #4's branch was #2's, reused, its commits on from #2's.
  const commits = [commit(squash2, [squash], 50, 'Again (#4)'), commit(squash, [base], 40, 'Feature (#2)'), commit(base, [], 10, 'Base')]
  const pulls = [{ merge: squash, number: 2, head: p2, commits: [commit(p1, [base], 20), commit(p2, [p1], 30)] },
    { merge: squash2, number: 4, head: p3, commits: [commit(p1, [base], 20), commit(p2, [p1], 30), commit(p3, [p2], 45)] }]
  const planted = plantedCommits(commits, pulls)
  assert.deepEqual(planted.map(item => [item.sha[0], item.parents.map(parent => parent[0]), item.pull ?? null]),
    [['2', ['1', '5'], null], ['1', ['6', '4'], null], ['6', [], null], ['3', ['6'], 2], ['4', ['3'], 2], ['5', ['4'], 4]])
  const layout = historyLayout(historyOrder(planted), { trunk: firstParentLine(planted, squash2) })
  assert.deepEqual(layout.rows.map(row => [row.commit.sha[0], row.col]), [['2', 0], ['5', 1], ['1', 0], ['4', 1], ['3', 1], ['6', 0]], 'the pull requests\' lane beside the default branch\'s')
  assert.equal(layout.width, 2)
  assert.equal(plantedCommits(commits, []), commits, 'none squashed, as listed')
})

test('the branches not merged are those the default branch doesn\'t reach, a squash merge reaching its pull request\'s, each down to where it began', () => {
  const [main, squash, base, feature, head, after] = ['1', '2', '3', '4', '5', '6'].map(char => char.repeat(40))
  // main squashed #2, whose branch went on after; feature never merged.
  const commits = [commit(main, [squash], 60), commit(after, [head], 55), commit(feature, [base], 50), commit(squash, [base], 40), commit(head, [base], 30),
    commit(base, [], 10)]
  const pulls = [{ merge: squash, number: 2, head, commits: [commit(head, [base], 30)] }]
  assert.deepEqual(unmergedCommits(commits, pulls, main).map(item => item.sha[0]), ['6', '4'])
  assert.deepEqual(unmergedCommits(commits, [], main).map(item => item.sha[0]), ['6', '4', '5'], 'a squash not known of, its branch not merged')
  assert.deepEqual(unmergedCommits(commits, pulls, undefined).length, 6, 'no default branch read, none merged')
  // The default branch read only so far: a branch older than the oldest of
  // its line read may be merged further down, not told yet; one newer is told.
  const [tip, older, stale, fresh] = ['7', '8', '9', 'a'].map(char => char.repeat(40))
  const partial = [commit(tip, [older], 100), commit(fresh, [x], 95), commit(older, [x], 90), commit(stale, [x], 50)]
  assert.deepEqual(unmergedCommits(partial, [], tip).map(item => item.sha[0]), ['a'])
})

test('Unmerged shows the branches every branch\'s holds not merged, read as every branch\'s, unread again; none, says so', async () => {
  const [main, feature] = ['1', '2'].map(char => char.repeat(40))
  answer = () => Promise.resolve({ all: true, commits: [commit(main, [b], 30, 'Main work'), commit(feature, [b], 20, 'Feature work'), commit(b, [], 10, 'First')],
    branches: [{ name: 'main', sha: main }, { name: 'feature', sha: feature }], tags: [], defaultBranch: 'main', more: false })
  const view = shownAt(main)
  view.render()
  await setImmediate()
  assert.match(templateText(view.render()), /aria-pressed=true [^\n]*>All branches<\/button>\s*<button [^\n]*>Unmerged<\/button>\s*<\/div>/u, 'every branch\'s or those not merged alone')
  view.pick('unmerged')
  const text = templateText(view.render())
  assert.match(text, /aria-pressed=true [^\n]*>Unmerged</u)
  assert.match(text, /1 commit on 1 branch</u)
  assert.match(text, /<span>feature<\/span>[^]*Feature work/u)
  assert.doesNotMatch(text, /Main work|isn’t among these commits/u)
  assert.equal(requests.length, 1, 'every branch\'s, read once')
  assert.deepEqual(listKeys(view), ['unmerged', [feature]], 'a list of its own')
  answer = () => Promise.resolve({ all: true, commits: [commit(main, [b], 30, 'Main work'), commit(b, [], 10, 'First')], branches: [{ name: 'main', sha: main }], tags: [],
    defaultBranch: 'main', more: false })
  state.managedSession = { id: `s-${++session}`, role: 'admin' }
  const merged = shownAt(main)
  merged.render()
  await setImmediate()
  assert.match(templateText(merged.render()), /Every branch read is merged\./u)
  merged.pick('all')
})

test('a pull request\'s head is named by its number, beside the branch still at it; an open one\'s too, each number once', () => {
  const named = historyRefs({ branches: [{ name: 'claude/feature', sha: a }], tags: [], pulls: [{ merge: c, number: 2, head: a, commits: [] }],
    openPulls: [{ number: 4, sha: b }, { number: 2, sha: b }] }, 'main')
  assert.deepEqual([named.get(a), named.get(b)], [[{ kind: 'branch', name: 'claude/feature', main: false }, { kind: 'pull', name: '#2', number: 2 }], [{ kind: 'pull', name: '#4', number: 4 }]])
})

test('the tab draws the pull requests squashed into the history it reads, their heads named by number', async () => {
  const [squash, p1] = ['1', '2'].map(char => char.repeat(40))
  answer = () => Promise.resolve({ all: true, commits: [commit(squash, [b], 30, 'Feature (#2)'), commit(b, [], 10, 'First')], branches: [{ name: 'main', sha: squash }],
    tags: [], defaultBranch: 'main', more: false, pulls: [{ merge: squash, number: 2, head: p1, commits: [commit(p1, [b], 20, 'Started the feature')] }, { merge: 'bad' }] })
  const view = shownAt(squash)
  view.render()
  await setImmediate()
  const text = templateText(view.render())
  assert.match(text, /2 commits on 1 branch</u, 'those of the branches read counted')
  // Its chip opens it on GitHub, in a new tab, as a line's id does its
  // commit, and so does the subject naming it.
  assert.match(text, new RegExp(`>Feature \\(<a href=https://github.com/org/repo/issues/2 target="_blank" rel="noopener noreferrer"\\s+tabindex="-1">#2</a>\\)</span>`
    + `\\s*<button type="button" class="history-commit" id=history-commit-${squash}`, 'u'))
  assert.match(text, new RegExp('>2222222</a>\\s*<span class="history-refs"[^]*<a class=[^>]* href=https://github.com/org/repo/pull/2 target="_blank" '
    + 'rel="noopener noreferrer" tabindex="-1"\\s+aria-label=Pull request #2 on GitHub>[^]*<span>#2</span></a>[^]*>Started the feature</span>', 'u'))
})

test('the pull requests squashed into a page that GitHub was still looking up are asked for at once, alone, then a little later, of the same page, and drawn once found', async () => {
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const [squash, other, p1, p2] = ['1', '3', '2', '4'].map(char => char.repeat(40))
    const pulls = { 1: { merge: squash, number: 2, head: p1, commits: [commit(p1, [b], 20, 'Started the feature')] },
      2: { merge: other, number: 3, head: p2, commits: [commit(p2, [d], 3, 'Other work')] } }
    const pending = new Set([1, 2])
    answer = (repoId, ref, path, { page }) => Promise.resolve({ all: true, page, more: page === 1, branches: [{ name: 'main', sha: squash }], tags: [], defaultBranch: 'main',
      commits: page === 1 ? [commit(squash, [b], 30, 'Feature (#2)'), commit(b, [other], 10, 'First')] : [commit(other, [d], 5, 'Other (#3)'), commit(d, [], 1, 'Root')],
      ...pending.has(page) ? { pullsPending: true } : { pulls: [pulls[page]] } })
    const view = shownAt(squash)
    view.pick('all')
    view.render()
    await setImmediate()
    assert.doesNotMatch(templateText(view.render()), /Started the feature/u)
    pending.delete(1)
    mock.timers.tick(3000)
    await setImmediate()
    const alone = { again: true, only: 'pulls' }
    assert.deepEqual(requests.map(request => request[3]), [{ page: 1, all: true, now: true }, { page: 1, all: true, ...alone }, { page: 1, all: true, ...alone }])
    assert.match(templateText(view.render()), /Started the feature/u, 'drawn once found')
    // An older page's, on from where it read on from.
    view.history('all').more()
    await setImmediate()
    pending.delete(2)
    mock.timers.tick(3000)
    await setImmediate()
    assert.deepEqual(requests.slice(3).map(request => request[3]), [{ now: true }, alone, alone].map(how => ({ page: 2, all: true, ...how, from: [other] })))
    const text = templateText(view.render())
    assert.match(text, /Started the feature/u)
    assert.match(text, /Other work/u)
    mock.timers.tick(30_000)
    await setImmediate()
    assert.equal(requests.length, 6, 'none asked for again once found')
  } finally { mock.timers.reset() }
})

test('the squashed pull requests of what Replay plays are asked for no more once it is left', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  answer = () => Promise.resolve({ ...allAnswer, commit: a, pullsPending: true })
  const replay = { requestUpdate() {} }
  watchHistories(replay)
  revisionHistory({ repoId: 7, commit: a, path: '' })
  const asked = async () => {
    t.mock.timers.tick(3000)
    await setImmediate()
    return requests.length
  }
  await setImmediate()
  assert.equal(await asked(), 3)
  unwatchHistories(replay)
  assert.deepEqual([signals.at(-1).aborted, await asked()], [true, 3])
})

const allAnswer = { all: true, commits: [commit(a, [b], 20, 'Merge work'), commit(b, [], 10, 'First')], branches: [{ name: 'main', sha: a }], tags: [{ name: 'v1', sha: b }],
  defaultBranch: 'main', more: false }
function shownAt(sha, path = '') {
  return Object.assign(new History(), { repository: { repoId: 7, repo: 'org/repo', commit: sha, path, revision: { kind: 'branch', name: null } },
    refs: { status: 'ready', value: { defaultBranch: 'main' } } })
}

test('the tab reads every branch at the root, marks the commit shown, and shows a commit clicked in its place by the branch naming it', async () => {
  answer = () => Promise.resolve(allAnswer)
  const view = shownAt(a)
  assert.match(templateText(view.render()), /Reading the history/u)
  await setImmediate()
  const text = templateText(view.render())
  assert.deepEqual(requests, [[7, '', '', { page: 1, all: true, now: true }]])
  assert.match(text, /aria-pressed=true [^\n]*>All branches</u)
  assert.match(text, /2 commits on 1 branch</u)
  // Its short id opens it on GitHub, in a new tab, out of the lines' keys'
  // way; the rest of it, its code, its button named by its subject.
  assert.match(text, new RegExp(`<a class="history-sha" href=https://github.com/org/repo/commit/${a} target="_blank" rel="noopener noreferrer" tabindex="-1"\\s+`
    + `aria-label=Commit aaaaaaa on GitHub>aaaaaaa</a>[^]*<span>main</span></span>[^]*<span class="history-subject" id=history-subject-${a}>Merge work</span>\\s*`
    + `<button type="button" class="history-commit" id=history-commit-${a} tabindex=0\\s+aria-labelledby=history-subject-${a} history-commit-${a} aria-current=true`, 'u'))
  // The default branch's chip, marked so, and in the shown revision's, as is
  // the tag's in none.
  const chips = templates(view.render()).filter(template => template.strings.join('') === '<span class=></span>')
  assert.deepEqual(chips.map(chip => chip.values[0].values[0]), [
    { 'history-ref': true, 'is-branch': true, 'is-default': true, 'is-shown': false },
    { 'history-ref': true, 'is-tag': true, 'is-default': false, 'is-shown': false },
  ])
  assert.doesNotMatch(text, /among these commits/u)
  view.open(allAnswer.commits[0], historyRefs(allAnswer, 'main').get(a))
  view.open(allAnswer.commits[1], [])
  assert.deepEqual(navigations, [
    { repoId: 7, repo: 'org/repo', path: '', commit: a, bundleTab: 'commits', revision: { kind: 'branch', name: 'main' } },
    { repoId: 7, repo: 'org/repo', path: '', commit: b, bundleTab: 'commits' },
  ], 'shown in its place, on Commits')
  // A commit those listed miss, as the server kept them, reads every
  // branch again, afresh, those listed shown meanwhile; still missing it, it
  // says so, read no more.
  const older = shownAt(x)
  let text2 = templateText(older.render())
  assert.doesNotMatch(text2, /isn’t among these commits/u, 'not while every branch is read again')
  assert.match(text2, /Merge work/u)
  assert.deepEqual(requests.at(-1), [7, '', '', { page: 1, all: true, fresh: true, now: true }])
  await setImmediate()
  text2 = templateText(older.render())
  assert.match(text2, /fffffff<\/code> isn’t among these commits\.<\/p>/u)
  older.render()
  assert.equal(requests.length, 2, 'once')
  // Opened by none, its name is the one its repositories list it by, once
  // they arrive: its ids are only text until then.
  const unnamed = Object.assign(shownAt(a), { repository: { ...shownAt(a).repository, repo: null } })
  assert.match(templateText(unnamed.render()), /<code class="history-sha">aaaaaaa<\/code>/u)
  unnamed.repo = 'org/named'
  assert.match(templateText(unnamed.render()), new RegExp(`<a class="history-sha" href=https://github.com/org/named/commit/${a} `, 'u'))
  assert.equal(requests.length, 2, 'what was read is kept')
})

test('what the tab first asks is what was asked for ahead, as its bundle loaded: asked once', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const urls = []
  answerFetch(t, url => { urls.push(url); return allAnswer })
  prefetchActivity(7, 'commits')
  answer = fetchRepositoryHistory
  const view = shownAt(a)
  view.render()
  await setImmediate()
  assert.match(templateText(view.render()), /2 commits on 1 branch</u)
  assert.deepEqual(urls, ['/api/admin/repositories/history?repoId=7&ref=&path=&page=1&all=true&now=1'])
})

test('every branch\'s history as the server kept it, missing the commit a branch has reached since, is read again afresh and shows it', async () => {
  const head = '9'.repeat(40)
  // The server's kept heads, from before main moved on to `head`.
  answer = (repoId, ref, path, options) => Promise.resolve(options.fresh
    ? { ...allAnswer, commits: [commit(head, [a], 40, 'Since'), ...allAnswer.commits], branches: [{ name: 'main', sha: head }] }
    : allAnswer)
  const view = shownAt(head)
  view.render()
  await setImmediate()
  assert.doesNotMatch(templateText(view.render()), /isn’t among these commits/u, 'those kept shown while read again')
  await setImmediate()
  assert.deepEqual(requests.map(request => request[3]), [{ page: 1, all: true, now: true }, { page: 1, all: true, fresh: true, now: true }])
  let text = templateText(view.render())
  assert.match(text, /id=history-subject-9{40}>Since<\/span>\s*<button [^>]*?aria-current=true/u, 'the commit shown, marked')
  assert.doesNotMatch(text, /isn’t among these commits/u)
  // A commit of a pull request squashed into those listed, planted among
  // them, is no commit they miss.
  const own = '8'.repeat(40)
  state.managedSession = { id: 'planted', role: 'admin' }
  answer = () => Promise.resolve({ ...allAnswer, pulls: [{ number: 5, merge: a, head: own, commits: [commit(own, [b], 15, 'Squashed work')] }] })
  const planted = shownAt(own)
  planted.render()
  await setImmediate()
  planted.render()
  await setImmediate()
  assert.equal(requests.filter(request => request[3].fresh).length, 1, 'not read again for it')
  assert.match(templateText(planted.render()), /Squashed work/u)
  // Read again where the server read them just before, answered as kept:
  // asked once more when it may read them again.
  state.managedSession = { id: 'soon', role: 'admin' }
  const later = '7'.repeat(40)
  let freshReads = 0
  answer = (repoId, ref, path, options) => {
    if (!options.fresh) return Promise.resolve(allAnswer)
    freshReads++
    return Promise.resolve(freshReads === 1 ? { ...allAnswer, retryIn: 5 }
      : { ...allAnswer, commits: [commit(later, [a], 50, 'Later'), ...allAnswer.commits], branches: [{ name: 'main', sha: later }] })
  }
  const soon = shownAt(later)
  soon.render()
  await setImmediate()
  soon.render()
  await setImmediate()
  assert.equal(freshReads, 1)
  assert.doesNotMatch(templateText(soon.render()), /isn’t among these commits/u, 'not while it waits to ask again')
  await new Promise(resolve => { setTimeout(resolve, 10) })
  soon.render()
  await setImmediate()
  assert.equal(freshReads, 2)
  assert.match(templateText(soon.render()), /id=history-subject-7{40}>Later</u)
  // Read again for the commit shown, not for good: another commit a branch
  // reaches since, those held missing it, reads them again, afresh, once.
  const newest = '6'.repeat(40)
  answer = (repoId, ref, path, options) => {
    if (!options.fresh) return Promise.resolve(allAnswer)
    freshReads++
    return Promise.resolve({ ...allAnswer, commits: [commit(newest, [later], 60, 'Newest'), commit(later, [a], 50, 'Later'), ...allAnswer.commits],
      branches: [{ name: 'main', sha: newest }] })
  }
  const next = shownAt(newest)
  assert.doesNotMatch(templateText(next.render()), /isn’t among these commits/u, 'not while every branch is read again')
  await setImmediate()
  assert.equal(freshReads, 3)
  assert.match(templateText(next.render()), /id=history-subject-6{40}>Newest<\/span>\s*<button [^>]*?aria-current=true/u)
  shownAt(later).render()
  next.render()
  await setImmediate()
  assert.equal(freshReads, 3, 'listed, not read again')
  // A read again that fails keeps those listed, and says what they miss.
  answer = (repoId, ref, path, options) => options.fresh ? Promise.reject(new Error('GitHub is down.')) : Promise.resolve(allAnswer)
  state.managedSession = { id: 'another', role: 'admin' }
  const again = shownAt(head)
  again.render()
  await setImmediate()
  again.render()
  await setImmediate()
  text = templateText(again.render())
  assert.match(text, /Merge work/u)
  assert.match(text, /9999999<\/code> isn’t among these commits/u)
})

test('every branch\'s history read on, then missing the commit shown, keeps the pages read past its first as it is read afresh for it, and as that is asked once more', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const [older, since] = ['9', '7'].map(char => char.repeat(40))
  const main = { ...allAnswer, commits: [commit(a, [b], 20), commit(b, [older], 10)], more: true }
  let head = main
  answer = (repoId, ref, path, { page, fresh }) => Promise.resolve(page === 2 ? { ...main, commits: [commit(older, [], 5)], more: false }
    : fresh ? head : main)
  const view = shownAt(a)
  const listed = () => view.history('all').entry.commits.map(({ sha }) => sha)
  view.pick('all')
  view.render()
  await setImmediate()
  view.history('all').more()
  await setImmediate()
  const held = [a, b, older]
  assert.deepEqual(listed(), held)
  head = { ...main, retryIn: 5000 }
  view.repository = { ...view.repository, commit: since }
  view.render()
  await setImmediate()
  assert.deepEqual(listed(), held)
  view.render()
  assert.equal(requests.length, 3)
  head = { ...main, commits: [commit(since, [a], 50), ...main.commits], branches: [{ name: 'main', sha: since }] }
  t.mock.timers.tick(5000)
  view.render()
  await setImmediate()
  assert.deepEqual(listed(), [since, ...held])
  assert.deepEqual(requests.map(([, , , { page, fresh = false }]) => [page, fresh]), [[1, false], [2, false], [1, true], [1, true]])
})

test('every branch\'s history told as of hours ago, GitHub not read again, is no longer once read afresh for a commit pushed since', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const since = '7'.repeat(40), stale = Date.now() - 3 * 3_600_000
  answer = (repoId, ref, path, { fresh }) => Promise.resolve(fresh ? { ...allAnswer, commits: [commit(since, [a], 50), ...allAnswer.commits] } : { ...allAnswer, stale })
  const view = shownAt(a)
  view.pick('all')
  for (let second = 0; second < 80; second++) {
    view.render()
    await setImmediate()
    t.mock.timers.tick(1000)
  }
  assert.match(templateText(view.render()), /As of/u)
  view.repository = { ...view.repository, commit: since }
  view.render()
  await setImmediate()
  assert.equal(requests.at(-1)[3].fresh, true)
  assert.doesNotMatch(templateText(view.render()), /As of|Updating/u)
})

test('every branch\'s history kept a while ago, missing the commit shown, is not read afresh, nor said to miss it, while what is new is waited for', async () => {
  const kept = { all: true, commits: [commit(b, [c], 40)], branches: [{ name: 'main', sha: b }], tags: [], defaultBranch: 'main', unread: [], more: true, stale: Date.now() - 5 * 60_000 }
  const waited = Promise.withResolvers()
  answer = (repoId, ref, path, { again }) => again ? waited.promise : Promise.resolve(kept)
  const view = shownAt(a)
  view.pick('all')
  view.render()
  await setImmediate()
  assert.doesNotMatch(templateText(view.render()), /isn’t among these commits/u)
  waited.resolve({ ...kept, commits: [commit(a, [b], 50), commit(b, [c], 40)], branches: [{ name: 'main', sha: a }], stale: undefined })
  await setImmediate()
  assert.match(templateText(view.render()), /commit a/u)
  assert.deepEqual(requests.map(([, , , options]) => options), [{ page: 1, all: true, now: true }, { page: 1, all: true, again: true, now: true }])
})

test('a commit shown that every branch\'s history misses is not read afresh for, nor said to be missed, while its squashed pull requests are looked up', async () => {
  const found = Promise.withResolvers(), own = '8'.repeat(40)
  answer = (repoId, ref, path, { only, fresh }) => only ? found.promise : Promise.resolve({ ...allAnswer, ...fresh ? {} : { pullsPending: true } })
  const view = shownAt(own)
  view.pick('all')
  view.render()
  await setImmediate()
  assert.doesNotMatch(templateText(view.render()), /isn’t among these commits/u)
  assert.equal(requests.some(([, , , { fresh }]) => fresh), false)
  found.resolve({ pulls: [{ number: 5, merge: a, head: c, commits: [commit(c, [b], 15, 'Squashed work')] }] })
  await setImmediate()
  view.render()
  await setImmediate()
  assert.deepEqual(requests.at(-1)[3], { page: 1, all: true, fresh: true, now: true }, 'once told, and of another commit')
  assert.match(templateText(view.render()), /8888888<\/code> isn’t among these commits/u)
})

// The default branch's page alone, as told while every branch's is read; then every branch's.
const partial = more => ({ ...allAnswer, partial: true, stale: Date.now(), ...more })
const [side, sideWork] = ['2', '3'].map(char => char.repeat(40))
const everyBranch = more => ({ ...allAnswer, commits: [commit(side, [b], 30, 'Side work'), ...allAnswer.commits], branches: [...allAnswer.branches, { name: 'side', sha: side }],
  more: true, unread: [{ name: 'old', sha: d, at: 1 }], ...more })

test('the default branch\'s commits show alone, said to, while every branch\'s is read, asked for at once and drawn in their place', async () => {
  const whole = Promise.withResolvers()
  answer = (repoId, ref, path, { again }) => again ? whole.promise : Promise.resolve(partial({ pullsPending: true }))
  const view = shownAt(sideWork)
  view.pick('all')
  view.render()
  await setImmediate()
  let text = templateText(view.render())
  assert.match(text, /role="status">Reading the other branches…<[^]*>2\+ commits<\/span>[^]*Merge work/u)
  assert.doesNotMatch(text, /isn’t among|Older commits|on 1 branch/u)
  await setImmediate()
  assert.deepEqual(requests.map(request => request[3]), [{ page: 1, all: true, now: true }, { page: 1, all: true, again: true, now: true }], 'no squashed pull requests, or anything afresh')
  whole.resolve(everyBranch())
  await setImmediate()
  text = templateText(view.render())
  assert.match(text, />3\+ commits on 2 branches<[^]*Side work[^]*Merge work[^]*Older commits/u)
  assert.doesNotMatch(text, /Reading the other branches/u)
  view.history('all').more()
  assert.deepEqual(requests.at(-1)[3], { page: 2, all: true, now: true, from: [d] })
})

test('every branch\'s failing to be read, the default branch\'s commits stay, said to be alone, and it is asked for again a second later', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  let error = new DOMException('Left', 'AbortError')
  answer = (repoId, ref, path, { again }) => again ? Promise.reject(error) : Promise.resolve(partial())
  const view = shownAt(a)
  view.pick('all')
  view.render()
  await setImmediate()
  view.render()
  await setImmediate()
  error = new Error('GitHub took too long to answer.')
  assert.match(templateText(view.render()), /Reading the other branches…/u, 'one let go of is no failure')
  await setImmediate()
  assert.match(templateText(view.render()), /The other branches could not be read\. GitHub took too long to answer\.<[^]*>2\+ commits<[^]*Merge work/u)
  view.pick('unmerged')
  assert.match(templateText(view.render()), /role="alert">GitHub took too long to answer\.[^]*>Retry</u)
  view.pick('all')
  assert.equal(requests.length, 3)
  answer = () => Promise.resolve(everyBranch())
  t.mock.timers.tick(1100)
  view.render()
  await setImmediate()
  assert.equal(requests.length, 4)
  assert.match(templateText(view.render()), />3\+ commits on 2 branches<[^]*Side work/u)
  // Told alone again, as by a server that keeps the branches no more, every branch's stay.
  answer = (repoId, ref, path, { again }) => again ? new Promise(() => {}) : Promise.resolve(partial())
  t.mock.timers.tick(6 * 60_000)
  view.render()
  await setImmediate()
  assert.match(templateText(view.render()), />3\+ commits on 2 branches<[^]*Side work/u)
  assert.equal(requests.at(-1)[3].again, true)
})

test('a commit shown that the default branch\'s commits alone miss is not read afresh for, nor said to be missed, however long every branch\'s can\'t be read', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  answer = (repoId, ref, path, { again }) => again ? Promise.reject(new Error('GitHub is down.')) : Promise.resolve(partial())
  const view = shownAt(sideWork)
  view.pick('all')
  for (let time = 0; time < 12; time++) {
    assert.doesNotMatch(templateText(view.render()), /isn’t among these commits/u)
    await setImmediate()
    t.mock.timers.tick(40_000)
  }
  assert.ok(requests.length > 6)
  assert.equal(requests.some(([, , , { fresh }]) => fresh), false)
})

test('Unmerged waits for every branch and a first look for their squashed pull requests, then says others are still looked up, or were not found, and counts none till they are', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const pulls = [{ merge: a, number: 2, head: side, commits: [commit(side, [b], 30, 'Side work')] }], whole = Promise.withResolvers()
  const looks = []
  const look = () => { looks.push(Promise.withResolvers()); return looks.at(-1).promise }
  answer = (repoId, ref, path, { again, only }) => only ? look() : again ? whole.promise : Promise.resolve(partial())
  const view = shownAt(a)
  view.pick('all')
  view.render()
  await setImmediate()
  view.pick('unmerged')
  const reads = async () => { view.render(); await setImmediate(); return templateText(view.render()) }
  // Whether it lists the side's work, and what its bar notes and counts.
  const listing = async () => {
    const text = await reads()
    return [/Side work/u.test(text), ...['activity-updating" role="status', 'history-summary'].map(kind => text.split(`class="${kind}">`)[1]?.split('<')[0] ?? null)]
  }
  assert.match(await reads(), /Reading the history…/u)
  whole.resolve(everyBranch({ pullsPending: true, more: false, unread: [] }))
  await setImmediate()
  assert.match(await reads(), /Reading the history…/u)
  looks[0].resolve({ pullsPending: true })
  await setImmediate()
  assert.deepEqual(await listing(), [true, 'Looking up merged pull requests…', null])
  assert.equal(looks.length, 1)
  t.mock.timers.tick(3000)
  assert.deepEqual(await listing(), [true, 'Looking up merged pull requests…', null])
  looks[1].reject(new Error('GitHub is down.'))
  assert.deepEqual(await listing(), [true, 'Some may be merged.', null])
  // Read again, not as they are now, what shows stays, till none it lists is merged.
  requests.length = 0
  for (const [pending, told] of [[false, [true, null, '1 commit on 1 branch']], [true, [true, 'Looking up merged pull requests…', null]]]) {
    answer = (repoId, ref, path, { only }) => only ? look() : Promise.resolve(everyBranch({ pullsPending: pending, more: false, unread: [] }))
    t.mock.timers.tick(6 * 60_000)
    assert.deepEqual(await listing(), told)
  }
  assert.deepEqual(requests.map(request => request[3]), [{ page: 1, all: true }, { page: 1, all: true }, { page: 1, all: true, again: true, only: 'pulls' }])
  looks[2].resolve({ pulls })
  await setImmediate()
  assert.match(await reads(), /Every branch read is merged\./u)
  view.pick('all')
})

test('this revision\'s history reads a page at a time, from the commit shown; every branch, where it needs a sign-in, falls back to it', async () => {
  answer = (repoId, ref, path, { page, all }) => all
    ? Promise.reject(Object.assign(new Error('Reading every branch needs your GitHub sign-in.'), { code: 'github-token-required' }))
    : Promise.resolve({ commit: a, path, page, commits: page === 1 ? [commit(a, [b], 20)] : [commit(b, [], 10)], more: page === 1, ...page === 1 ? { branches: [], tags: [] } : {} })
  const view = shownAt(a)
  view.render()
  await setImmediate()
  let text = templateText(view.render())
  await setImmediate()
  text = templateText(view.render())
  assert.deepEqual(requests.map(request => [request[1], request[3]]), [['', { page: 1, all: true, now: true }], [a, { page: 1, all: false, now: true }]])
  assert.doesNotMatch(text, /history-modes/u, 'nothing to pick: the revision\'s alone')
  assert.match(text, /Every branch needs your GitHub sign-in/u)
  assert.match(text, /1\+ commit</u)
  // Held long, it reads its next page all the same, not its first again, on
  // from where those listed stop.
  const held = view.history('revision')
  held.entry.until = 0
  held.more()
  view.render()
  await setImmediate()
  text = templateText(view.render())
  assert.deepEqual(requests.slice(2), [[7, a, '', { page: 2, all: false, now: true, from: [b] }]])
  assert.match(text, /2 commits</u)
  assert.doesNotMatch(text, /Older commits/u, 'the last page read')
})

test('every branch\'s older commits read on from where those listed stop and from the branches not read, the newest first, naming those reached', async () => {
  // b's parent c isn't listed; old, a branch not read, is older than b.
  answer = (repoId, ref, path, { page, from }) => Promise.resolve(page === 1
    ? { all: true, commits: [commit(a, [b], 50), commit(b, [c], 40)], branches: [{ name: 'main', sha: a }], tags: [], defaultBranch: 'main',
      unread: [{ name: 'old', sha: e, at: 10 }, { name: 'bad', sha: 'e', at: 60 }], more: true }
    : { all: true, page, commits: from.includes(c) ? [commit(c, [d], 30), commit(d, [x], 20), commit(e, [d], 10)] : [], more: true })
  const view = shownAt(a)
  view.pick('all')
  view.render()
  await setImmediate()
  let text = templateText(view.render())
  assert.match(text, /2\+ commits on 1 branch</u)
  view.history('all').more()
  await setImmediate()
  text = templateText(view.render())
  assert.deepEqual(requests.slice(1), [[7, '', '', { page: 2, all: true, now: true, from: [c, e] }]])
  assert.match(text, /5\+ commits on 2 branches</u, 'old, its tip read, among them')
  assert.match(text, /<span>old<\/span>/u)
  // On from d's parent, x, which reads nothing: nothing is left to read.
  view.history('all').more()
  await setImmediate()
  text = templateText(view.render())
  assert.deepEqual(requests.at(-1), [7, '', '', { page: 3, all: true, now: true, from: [x] }])
  assert.match(text, /5 commits on 2 branches</u)
  assert.doesNotMatch(text, /Older commits/u)
  assert.doesNotMatch(text, /first 5,000 branches/u)
})

test('every page of older commits goes on along the default branch, however many branches not read are newer, those read the newest first', async () => {
  const sides = Array.from({ length: 60 }, (_, index) => ({ name: `side-${index}`, sha: String(index).padStart(40, '0'), at: 100 - index }))
  const line = [a, b, c, d]
  answer = (repoId, ref, path, { page, from = [a] }) => Promise.resolve({ all: true, page, more: true,
    commits: from.map(sha => commit(sha, line.includes(sha) ? [line[line.indexOf(sha) + 1]] : [], line.includes(sha) ? 5 : 50)),
    ...page === 1 ? { branches: [{ name: 'main', sha: a }], tags: [], defaultBranch: 'main', unread: sides } : {} })
  const view = shownAt(a)
  view.pick('all')
  view.render()
  await setImmediate()
  for (let page = 2; page < 4; page++) {
    view.history('all').more()
    await setImmediate()
  }
  const read = sides.map(({ sha }) => sha)
  assert.deepEqual(requests.slice(1).map(([, , , { from }]) => from), [[b, ...read.slice(0, 24)], [c, ...read.slice(24, 48)]])
})

test('every branch\'s history kept a while ago is asked for again at once, then a second later, its branches as they are now, those older read past it kept', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const old = Date.now() - 2 * 24 * 3_600_000
  let first = { all: true, commits: [commit(b, [c], 40)], branches: [{ name: 'main', sha: b }], tags: [], defaultBranch: 'main', unread: [], more: true, stale: old }
  answer = (repoId, ref, path, { page }) => Promise.resolve(page === 1 ? first : { all: true, page, commits: [commit(c, [d], 30), commit(d, [x], 20)], more: true })
  const view = shownAt(b)
  view.pick('all')
  view.render()
  await setImmediate()
  assert.match(templateText(view.render()), /class="activity-updating" role="status">Updating…</u)
  assert.deepEqual(requests.at(-1)[3], { page: 1, all: true, again: true, now: true }, 'the server to wait for what is new')
  await setImmediate()
  first = { ...first, commits: [commit(a, [b], 50), commit(b, [c], 40)], branches: [{ name: 'main', sha: a }], stale: undefined }
  t.mock.timers.tick(1100)
  view.render()
  await setImmediate()
  let text = templateText(view.render())
  assert.equal(requests.length, 3)
  assert.match(text, /commit a/u)
  assert.doesNotMatch(text, /Updating…/u)
  // Read past, then read again once held its while: a push, the older kept.
  view.history('all').more()
  await setImmediate()
  view.render()
  first = { ...first, commits: [commit(e, [a], 60), commit(a, [b], 50)], branches: [{ name: 'main', sha: e }] }
  t.mock.timers.tick(6 * 60_000)
  view.render()
  await setImmediate()
  text = templateText(view.render())
  assert.match(text, /5\+ commits on 1 branch</u)
  assert.match(text, /commit e[^]*commit a[^]*commit b[^]*commit c[^]*commit d/u)
  view.history('all').more()
  await setImmediate()
  assert.deepEqual(requests.at(-1)[3].from, [x], 'on from the oldest')
})

test('every branch\'s history read again while its older commits are read keeps the commits pushed off its first page, and where both go on from', async t => {
  const at = Date.now()
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: at })
  const page = (commits, tip, more) => ({ all: true, commits, branches: [{ name: 'main', sha: tip }], tags: [], defaultBranch: 'main', unread: [], more: true, ...more })
  const first = page([commit(b, [c], 40), commit(c, [d], 30)], b, { stale: at - 5 * 60_000 })
  let firsts = 0, older = Promise.withResolvers(), refresh = Promise.withResolvers()
  answer = (repoId, ref, path, { page: number }) => number > 1 ? older.promise : firsts++ % 2 === 0 ? Promise.resolve(first) : refresh.promise
  // Its first page read again while the next is: a merge of x pushed, b and c off its end.
  const read = async view => {
    view.pick('all')
    view.render()
    await setImmediate()
    t.mock.timers.tick(1100)
    view.render()
    view.history('all').more()
    refresh.resolve(page([commit(a, [b, x], 50)], a))
    await setImmediate()
  }
  const listed = view => view.history('all').entry.commits.map(item => item.sha[0])
  const view = shownAt(b)
  await read(view)
  assert.deepEqual(listed(view), ['a', 'b', 'c'])
  older.resolve({ all: true, page: 2, commits: [commit(d, [e], 20)], more: true })
  await setImmediate()
  assert.deepEqual(listed(view), ['a', 'b', 'c', 'd'])
  older = Promise.withResolvers()
  view.history('all').more()
  assert.deepEqual(requests.slice(2).map(request => request[3].from), [[d], [e, x]])
  // The page failing, a click asks for it again.
  state.managedSession = { id: `s-${++session}`, role: 'admin' }
  requests.length = 0
  refresh = Promise.withResolvers()
  older = Promise.withResolvers()
  await read(view)
  older.reject(new Error('GitHub’s API rate limit has been reached.'))
  await setImmediate()
  assert.match(templateText(view.render()), /3\+ commits [^]*role="alert">GitHub’s API rate limit has been reached\.[^]*>Older commits</u)
  view.history('all').more()
  assert.deepEqual(requests.slice(2).map(request => request[3].from), [[d], [d]])
})

test('every branch\'s history, where branches past those GitHub listed are left out, says so, however far it reads', async () => {
  answer = () => Promise.resolve({ ...allAnswer, cut: true, more: true })
  const view = shownAt(a)
  view.pick('all')
  view.render()
  await setImmediate()
  const text = templateText(view.render())
  assert.match(text, /2\+ commits on 1 branch</u, 'nothing left to read, but some never read')
  assert.match(text, /Only the first 5,000 branches by name are read\./u)
  assert.doesNotMatch(text, /Older commits/u)
})

test('older commits read as their button nears the end of the scroll, again after each page while it stays near, but not after one failed', () => {
  const view = new History()
  let alert = null, clicks = 0
  const button = { isConnected: true, disabled: false, parentElement: { querySelector: () => alert }, click() { clicks++ } }
  let shown = button
  view.querySelector = selector => selector === '.history-more > button' ? shown : null
  // Each update watches it again, and reads where it is then.
  const updated = near => { watching.delete(button); view.updated(); watching.get(button)(near) }
  updated(false)
  assert.equal(clicks, 0, 'not near yet')
  updated(true)
  assert.equal(clicks, 1)
  // Reading, it waits; read, and still near, it reads the next; moved
  // away by the lines read, it doesn't.
  button.disabled = true
  updated(true)
  assert.equal(clicks, 1)
  button.disabled = false
  updated(true)
  assert.equal(clicks, 2)
  updated(false)
  assert.equal(clicks, 2)
  // A page that failed waits for a click.
  alert = {}
  updated(true)
  assert.equal(clicks, 2)
  // Unmerged's, whose pages may add no line, waits for a click.
  alert = null
  view._mode = 'unmerged'
  updated(true)
  assert.equal(clicks, 2)
  // Nothing left to read, its button gone, it watches nothing.
  shown = null
  view.updated()
  assert.equal(watching.has(button), false)
})

// Commits of `from` to before `to`, the newest first, each the parent of the one before.
const lineSha = n => (n + 1000).toString(16).padStart(40, '0')
const lineOf = (from, to) => Array.from({ length: to - from }, (_, i) => commit(lineSha(from + i), [lineSha(from + i + 1)], 10_000 - from - i))
const linesOf = (from, to, more) => ({ all: true, commits: lineOf(from, to), branches: [{ name: 'main', sha: lineSha(from) }], tags: [], defaultBranch: 'main', unread: [], more: true, ...more })
// What `view` draws: its lines and their commits' nodes, the lines from one down
// to the next, the graph's height and that kept for those not drawn, the lines
// Tab stops at, and whether it offers older commits.
function drawnBy(view) {
  const text = templateText(view.render())
  const lines = text.split('<li ').slice(1)
  return { lines: lines.length, nodes: text.split('<circle class=lane-').length - 1, links: text.match(/M\d+ \d+V\d+/gu).length, graph: Number(/<svg class="history-graph" width=\d+ height=(\d+)/u.exec(text)[1]),
    rest: Number(/class="history-end" style=height: (\d+)px/u.exec(text)?.[1] ?? 0), stops: lines.flatMap((line, at) => line.includes('tabindex=0') ? [at] : []), older: text.includes('Older commits') }
}

// What the list `view` draws is drawn anew for, and what its lines are told apart by.
function listKeys(view) {
  const list = templates(view.render()).flatMap(template => template.values).find(keyedValue)
  return [list?.values[0], repeatKeys(keyedValue(list))]
}

test('lines are drawn two hundred at a time as their end nears, the graph\'s with them and the rest\'s room kept, older commits offered under the last', async () => {
  answer = () => Promise.resolve(linesOf(0, 450))
  const view = shownAt(lineSha(300))
  view.pick('all')
  view.render()
  await setImmediate()
  assert.deepEqual(drawnBy(view), { lines: 200, nodes: 200, links: 200, graph: 4800, rest: 6000, stops: [0], older: false }, 'the commit shown not drawn yet, Tab stops at the first')
  const text = templateText(view.render())
  assert.match(text, />450\+ commits on 1 branch</u)
  assert.doesNotMatch(text, /among these commits/u)
  const scroll = { scrollTop: 0, clientHeight: 600 }
  const end = { isConnected: true, closest: () => scroll }, more = { isConnected: true, disabled: false, parentElement: { querySelector: () => null }, click() {} }
  view.querySelector = selector => ({ '.history-end': drawnBy(view).rest > 0 ? end : null, '.history-more > button': drawnBy(view).older ? more : null })[selector]
  const updated = near => { view.updated(); watching.get(end)?.(near) }
  updated(false)
  assert.equal(drawnBy(view).lines, 200)
  updated(true)
  assert.deepEqual(drawnBy(view), { lines: 400, nodes: 400, links: 400, graph: 9600, rest: 1200, stops: [300], older: false })
  updated(true)
  assert.deepEqual(drawnBy(view), { lines: 450, nodes: 450, links: 449, graph: 10_800, rest: 0, stops: [300], older: true })
  view.updated()
  assert.deepEqual([watching.has(end), watching.has(more)], [false, true])
  // Another commit shown leaves those drawn; the other pick starts over.
  view.repository = { ...view.repository, commit: lineSha(440) }
  assert.deepEqual([drawnBy(view).lines, drawnBy(view).stops], [450, [440]])
  view.pick('all')
  assert.equal(drawnBy(view).lines, 200)
  // A scroll that jumped is drawn a screen past at once.
  scroll.scrollTop = 9000
  updated(true)
  assert.equal(drawnBy(view).lines, 425)
})

test('the lines drawn stay drawn as commits come above them, for the scroll to keep its place by', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  let first = linesOf(0, 450, { stale: Date.now() - 5 * 60_000 })
  answer = () => Promise.resolve(first)
  const view = shownAt(lineSha(0))
  view.pick('all')
  view.render()
  await setImmediate()
  assert.equal(drawnBy(view).lines, 200)
  assert.deepEqual(listKeys(view), ['all', lineOf(0, 200).map(item => item.sha)])
  await setImmediate()
  first = linesOf(-30, 450)
  t.mock.timers.tick(1100)
  view.render()
  await setImmediate()
  assert.deepEqual(drawnBy(view), { lines: 230, nodes: 230, links: 230, graph: 5520, rest: 6000, stops: [30], older: false })
  assert.deepEqual(listKeys(view), ['all', lineOf(-30, 200).map(item => item.sha)], 'each line its commit\'s still')
})

test('every line held is drawn for paper, before the printer takes the page', async t => {
  globalThis.window = new EventTarget()
  t.after(() => { delete globalThis.window })
  answer = () => Promise.resolve(linesOf(0, 450))
  let updates = 0
  const view = Object.assign(shownAt(lineSha(0)), { performUpdate() { updates++ } })
  view.pick('all')
  view.connectedCallback()
  view.render()
  await setImmediate()
  assert.equal(drawnBy(view).lines, 200)
  // How many updates telling of the printer makes, before it returns.
  const print = () => {
    const before = updates
    globalThis.window.dispatchEvent(new Event('beforeprint'))
    return updates - before
  }
  assert.equal(print(), 1)
  assert.equal(drawnBy(view).lines, 450)
  view.disconnectedCallback()
  view.pick('all')
  assert.equal(print(), 0, 'none once it is gone')
  assert.equal(drawnBy(view).lines, 200)
})

// Nothing under Node lays a page out: the graph, and the room of the lines not
// drawn, go by a line's height, and the browser picks what the scroll keeps its place by.
test('a line is as tall as its styles say, contained, never narrower than its parts, and the scroll keeps its place by none but lines', async () => {
  const css = await readFile(new URL('../ui/styles/report.css', import.meta.url), 'utf8')
  assert.match(css, /\.history-row \{[^{}]*\bheight: 24px;/u)
  assert.match(css, /\.history-row \{[^{}]*\bcontain: strict;/u)
  assert.doesNotMatch(css, /\.history-row[^{}]*\{[^{}]*content-visibility/u)
  assert.match(css, /:is\(\.history-graph, \.history-end\) \{ overflow-anchor: none; \}/u)
  assert.match(css, /\.history-row \{[^{}]*&::before \{[^{}]*--history-graph[^{}]*overflow-anchor: none;/u)
  // A line, or what holds it, sized or padded as the graph widens would lose the place.
  for (const [, rule] of css.matchAll(/\.history-(?:scroll|lines|list|row) \{([^{}]*)/gu)) assert.doesNotMatch(rule, /(?:padding|margin|width|height|inset|left)[^;]*--history-graph/u)
  // Its parts at their least, but the graph, its id's seven characters .6em each: past the width of the lines, its time is cut off.
  const rems = (part, property) => [...new RegExp(`\\.history-${part} \\{[^{}]*?\\b${property}: ([^;]*);`, 'u').exec(css)[1].matchAll(/([\d.]+)rem/gu)]
    .reduce((sum, [, value]) => sum + Number(value), 0)
  const least = rems('row \\{[^{}]*&::before', 'width') + rems('sha', 'font-size') * .6 * 7 + rems('refs', 'margin-left') + rems('subject', 'margin-left') + rems('subject', 'min-width')
    + rems('commit', 'padding') + rems('commit', 'gap') + rems('author', 'width') + rems('time', 'width')
  assert.ok(least <= rems('lines', 'grid-template-columns'), `${least}rem`)
})

test('a directory\'s history lists the commits touching it, in a line, and says why where it can\'t', async () => {
  answer = (repoId, ref, path) => path === 'src'
    ? Promise.resolve({ commit: a, path, page: 1, commits: [commit(a, [b], 20), commit(c, [d], 10)], more: false, branches: [], tags: [] })
    : Promise.reject(Object.assign(new Error('This directory’s history is not available to you.'), { code: 'no-directory' }))
  const view = shownAt(a, 'src')
  view.render()
  await setImmediate()
  const text = templateText(view.render())
  assert.deepEqual(requests, [[7, a, 'src', { page: 1, all: false }]])
  assert.match(text, /Commits touching <code>src<\/code>/u)
  assert.doesNotMatch(text, /All branches/u)
  assert.deepEqual(view.layout('path', view.history('path').entry, null).segments, [{ row: 0, from: 0, to: 0, color: 0 }])
  const denied = shownAt(a, 'lib')
  denied.render()
  await setImmediate()
  assert.match(templateText(denied.render()), /role="alert">This directory’s history is not available to you\.[^]*Retry/u)
})

test('keys move up and down between lines\' buttons, and along a line through its links on GitHub to its button, the one reached the list\'s stop for Tab', () => {
  let focused = null
  const key = name => ({ name, tabIndex: -1, focus() { focused = name } })
  const lines = [['sha 1', 'pull 1', 'open 1'], ['sha 2', 'open 2'], ['sha 3', 'subject 3', 'open 3'], ['sha 4', 'open 4']].map(names => {
    const items = names.map(key)
    const line = { items, querySelectorAll: () => items, querySelector: () => items.at(-1) }
    for (const item of items) item.closest = () => line
    return line
  })
  // The last line held but not drawn, till End asks for it.
  const undrawn = lines.pop()
  const view = Object.assign(new History(), { querySelectorAll: selector => selector === '.history-row' ? lines : lines.flatMap(line => line.items),
    _drawn: { layout: { rows: [1, 2, 3, 4] } }, _lines: 3, performUpdate() { if (this._lines === 4) lines.push(undrawn) } })
  const press = (from, name) => {
    let prevented = false
    view.keydown({ key: name, target: lines.flatMap(line => line.items).find(item => item.name === from), preventDefault() { prevented = true } })
    return prevented ? focused : null
  }
  assert.equal(press('open 1', 'ArrowDown'), 'open 2')
  assert.equal(press('open 2', 'ArrowLeft'), 'sha 2')
  assert.equal(press('sha 2', 'ArrowLeft'), null, 'none before a line\'s first')
  assert.equal(press('sha 2', 'ArrowDown'), 'open 3', 'a line\'s button, from any of its keys')
  assert.equal(press('open 3', 'ArrowLeft'), 'subject 3')
  assert.equal(press('subject 3', 'ArrowRight'), 'open 3')
  assert.equal(press('open 3', 'ArrowRight'), null, 'none after its button')
  assert.equal(press('open 3', 'Home'), 'open 1')
  assert.equal(press('open 3', 'ArrowDown'), null, 'none past the last line drawn')
  assert.equal(press('pull 1', 'End'), 'open 4', 'the last held, drawn for it')
  assert.equal(press('open 4', 'ArrowDown'), null, 'none past the last line')
  const stops = () => lines.flatMap(line => line.items).filter(item => item.tabIndex === 0).map(item => item.name)
  assert.deepEqual(stops(), ['open 4'])
  // The commit shown, drawn after, brings its own stop: the one reached stays the only one.
  view.querySelector = () => null
  view._stop.isConnected = true
  lines[1].items[1].tabIndex = 0
  view.updated()
  assert.deepEqual(stops(), ['open 4'])
})

test('the list keeps one stop for Tab: a line clicked, whichever keys reached before; that line gone, the commit shown\'s, else the first', async () => {
  answer = () => Promise.resolve(linesOf(0, 4))
  const view = shownAt(lineSha(1))
  view.pick('all')
  view.render()
  await setImmediate()
  // The lines' buttons, as first drawn.
  const buttons = [0, 1, 2, 3].map(n => ({ n, tabIndex: n === 1 ? 0 : -1, isConnected: true }))
  const stops = () => buttons.filter(button => button.tabIndex === 0).map(button => button.n)
  const gone = n => { buttons.splice(buttons.findIndex(button => button.n === n), 1)[0].isConnected = false }
  view.querySelectorAll = () => buttons
  view.querySelector = selector => ({ '.history-row.is-shown .history-commit': buttons.find(button => button.n === 1), '.history-commit': buttons[0] })[selector] ?? null
  view.stopAt(buttons[2])
  const line = templates(view.render()).find(template => template.values.includes(`history-commit-${lineSha(3)}`))
  line.values[line.strings.findIndex(part => part.endsWith('@click='))]({ currentTarget: buttons[3] })
  assert.equal(navigations.at(-1).commit, lineSha(3))
  assert.deepEqual(stops(), [3])
  for (const [n, stop] of [[3, [1]], [1, [0]], [0, [2]], [2, []]]) {
    gone(n)
    view.updated()
    assert.deepEqual(stops(), stop)
  }
})
