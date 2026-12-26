import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { beforeEach, mock, test } from 'node:test'
import './_polyfills.js'
import { drawnKeys, templateText } from './_lit.js'

const state = {}
const requests = [], signals = []
let answer = null
const dependencyRequests = []
const dependencyOptions = []
let dependencies = () => new Promise(() => {})
mock.module('../client/index.js', { exports: { state } })
mock.module('../ui/view/client-managed.js', { exports: {
  // The lines a version changes, asked by rows not drawn here.
  fetchNpmDeltas: () => new Promise(() => {}),
  fetchRepositoryIssues(repoId, kind, { signal, ...options }) {
    requests.push([repoId, kind, options])
    signals.push(signal)
    return answer(repoId, kind, options)
  },
  fetchRepositoryHistory: () => new Promise(() => {}),
  fetchPullDependencies(repoId, number, options) { dependencyRequests.push([repoId, number]); dependencyOptions.push(options); return dependencies(repoId, number) },
  // Those waiting for a turn, read together: each told its own.
  fetchPullDependenciesOf(repoId, numbers, options) {
    dependencyRequests.push([repoId, numbers])
    dependencyOptions.push(options)
    return Promise.all(numbers.map(number => dependencies(repoId, number))).then(answers => new Map(numbers.map((number, at) => [number, answers[at]])))
  },
} })
mock.module('../ui/view/repository-code.js', { exports: { navigateToRepositoryCode() {}, shownRevision: () => ({}) } })
const opened = []
mock.module('../ui/view/lazy-dialogs.js', { exports: { openRepositoryItemDialog(props) { opened.push(props) } } })
const watching = new Map()
mock.module('../ui/view/lazy-render.js', { exports: {
  watchNearViewport(target, cb) { watching.set(target, cb) },
  unwatchNearViewport(target) { watching.delete(target) },
} })
const { commentCount, filterIssues } = await import('../ui/view/repository-issues.js')
const { issueState } = await import('../ui/view/repository-tiles.js')
const { knowGithubUsers } = await import('../ui/view/github-users.js')
const Issues = customElements.get('repository-issues')

let session = 0
beforeEach(() => {
  requests.length = 0
  // A session of its own each, so nothing kept from another test answers.
  state.managedSession = { id: `s-${++session}`, role: 'admin' }
})

const issue = (number, more = {}) => ({ number, title: `Issue ${number}`, author: 'octo', createdAt: 0, updatedAt: Date.now() - 3 * 3_600_000, closedAt: null, comments: 0,
  labels: [], moreLabels: 0, state: 'open', reason: null, ...more })
const pull = (number, more = {}) => ({ ...issue(number), state: 'open', draft: false, mergedAt: null, review: null, checks: null, additions: 1200, deletions: 3,
  head: 'feature/x', base: 'main', ...more })
const shown = (kind = 'issues', repo = 'org/repo') => Object.assign(new Issues(), { repository: { repoId: 7, repo, commit: 'a'.repeat(40), path: '' }, kind })

test('the issues open read first, as tiles opening on GitHub, each its state, number, author, age, title, labels and comments, with how many are open and closed', async () => {
  answer = () => Promise.resolve({ items: [issue(12, { comments: 4, labels: [{ name: 'bug', color: 'd73a4a' }, { name: 'ui', color: null }, { name: 'docs', color: null },
    { name: 'perf', color: null }], moreLabels: 2 }), issue(9, { title: '', comments: 1234 }), { number: 'x' }], counts: { open: 1234, closed: 40 }, more: false })
  const view = shown()
  assert.match(templateText(view.render()), /Reading the issues…/u)
  await setImmediate()
  const text = templateText(view.render())
  assert.deepEqual(requests, [[7, 'issues', { state: 'open', after: null }]])
  assert.match(text, /aria-pressed=true [^\n]*>Open<span class="n">1,234<\/span>/u)
  assert.match(text, /Closed<span class="n">40<\/span>/u)
  assert.match(text, /href=https:\/\/github\.com\/org\/repo\/issues\/12 target="_blank" rel="noopener noreferrer"/u)
  assert.match(text, /aria-label=Open[^]*Issue 12[^]*#12[^]*octo[^]*3h<\/time>/u)
  assert.match(text, /data-tooltip=bug>bug<\/span><span class="issue-labels-rest" style=[^>]*>[^]*>ui<[^]*>docs<[^]*>perf<\/span>(?:<\/span>){3}<span class="issue-label is-more">\+2</u,
    'every label GitHub sent, those after one in a run that gives way first, then how many it didn\'t send')
  assert.equal(text.split('class="issue-labels"').length - 1, 1, 'a line of labels only where there are any')
  assert.doesNotMatch(text, /issue-marks/u, 'an issue has no review or checks to hold room for')
  assert.match(text, /class="issue-comments" role="img" aria-label=4 comments data-tooltip=4 comments><svg[^]*<\/svg><span>4<\/span>/u)
  assert.match(text, /aria-label=1,234 comments [^]*<span>1\.2K<\/span>/u, 'a count of thousands as compact as its rail')
  assert.match(text, /\(no title\)/u)
  assert.equal(text.split('<li ').length - 1, 2, 'one GitHub names no number for left out')
  assert.deepEqual(drawnKeys(view.render()), [12, 9], 'each tile its item\'s, for the focus to stay on as others come above')
  // Closed reads its own list, the counts read kept while it does.
  view.pick('closed')
  const reading = templateText(view.render())
  assert.deepEqual(requests.at(-1), [7, 'issues', { state: 'closed', after: null }])
  assert.match(reading, /Reading the issues…/u)
  assert.match(reading, /Open<span class="n">1,234<\/span>[^]*aria-pressed=true [^\n]*>Closed<span class="n">40<\/span>/u)
  view.pick('open')
})

test('a tile clicked opens its popup, what the tile knew shown as it reads the rest; held with a key, or another button, it opens on GitHub', () => {
  const view = shown('pulls')
  const click = more => ({ button: 0, prevented: false, preventDefault() { this.prevented = true }, ...more })
  const item = pull(5)
  opened.length = 0
  const plain = click()
  view.openTile(plain, item)
  assert.equal(plain.prevented, true)
  assert.deepEqual(opened, [{ repository: view.repository, target: { number: 5, preview: { ...item, kind: 'pulls' } } }])
  // Its popup by the name the tab was handed, where it was opened by none.
  const unnamed = Object.assign(shown('pulls', null), { repo: 'org/named' })
  unnamed.openTile(click(), item)
  assert.equal(opened.pop().repository.repo, 'org/named')
  for (const held of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
    const event = click(held)
    view.openTile(event, item)
    assert.equal(event.prevented, false, JSON.stringify(held))
  }
  assert.equal(opened.length, 1)
})

test('a tile\'s labels, as many as the narrowest has room for as dots: eight, else seven and how many more', async () => {
  const named = count => Array.from({ length: count }, (_, at) => ({ name: `l${at}`, color: null }))
  answer = () => Promise.resolve({ items: [issue(3, { labels: named(8) }), issue(2, { labels: named(9) }), issue(1, { labels: named(6), moreLabels: 4 })],
    counts: { open: 3, closed: 0 }, more: false })
  const view = shown()
  view.render()
  await setImmediate()
  const tiles = templateText(view.render()).split('<li ').slice(1)
  assert.deepEqual(tiles.map(tile => [(tile.match(/class="issue-label" /gu) ?? []).length, /is-more">\+(\d+)</u.exec(tile)?.[1] ?? null]), [[8, null], [7, '2'], [6, '4']])
})

test('a tile\'s state: open, merged, closed or draft for a pull request; open, completed or not planned for an issue', () => {
  assert.deepEqual([pull(1), pull(1, { draft: true }), pull(1, { state: 'merged' }), pull(1, { state: 'closed' })].map(item => issueState('pulls', item)[0]),
    ['open', 'draft', 'merged', 'closed'])
  assert.deepEqual([issue(1), issue(1, { state: 'closed', reason: 'completed' }), issue(1, { state: 'closed', reason: 'not-planned' }), issue(1, { state: 'closed', reason: 'duplicate' })]
    .map(item => issueState('issues', item)), [['open', 'Open'], ['completed', 'Closed'], ['not-planned', 'Closed as not planned'], ['not-planned', 'Closed as duplicate']])
})

test('a pull request\'s tile names its branches, size, review and checks, and a repository unnamed yet shows its tiles unlinked', async () => {
  answer = () => Promise.resolve({ items: [pull(5, { review: 'changes', checks: 'failure' }), pull(4, { state: 'merged', review: 'approved', checks: 'success' })],
    counts: { open: 1, closed: 1 }, more: false })
  const view = shown('pulls')
  view.render()
  await setImmediate()
  const text = templateText(view.render())
  assert.match(text, /href=https:\/\/github\.com\/org\/repo\/pull\/5/u)
  assert.match(text, /<code>feature\/x<\/code>[^]*<code>main<\/code>[^]*\+1,200[^]*−3/u)
  assert.match(text, /issue-review is-changes role="img" aria-label=Changes requested [^]*issue-checks is-failure role="img" aria-label=Checks failed /u, 'the review, then the checks, under the state')
  assert.doesNotMatch(text, /Approved/u, 'a merged one\'s review is done with')
  assert.match(text, /<span class="issue-marks"><span class=issue-checks is-success /u, 'its checks alone, where the two are held room for')
  assert.match(text, /aria-label=Checks passed /u)
  const unnamed = shown('pulls', null)
  assert.doesNotMatch(templateText(unnamed.render()), /href=/u)
  // Opened by none, its name is the one its repositories list it by, once they arrive.
  unnamed.repo = 'org/named'
  assert.match(templateText(unnamed.render()), /href=https:\/\/github\.com\/org\/named\/pull\/5/u)
})

test('a tile shows its item as read latest: one its popup read since as merged shows so where it was, the counts moved; the closed list read before has it', async () => {
  const { knowItems } = await import('../ui/view/repository-items.js')
  const hours = count => Date.now() - count * 3_600_000
  answer = (repoId, kind, { state: listState }) => Promise.resolve(listState === 'open'
    ? { items: [pull(21, { updatedAt: hours(2) }), pull(20, { updatedAt: hours(3) })], counts: { open: 11, closed: 967 }, more: false, readAt: 1000 }
    : { items: [pull(15, { state: 'merged', updatedAt: hours(30) })], counts: { open: 11, closed: 967 }, more: true, readAt: 1000 })
  const view = shown('pulls')
  view.render()
  await setImmediate()
  // Its popup reads #20 later than its list did: merged.
  knowItems(7, [{ ...pull(20, { state: 'merged', mergedAt: hours(1), updatedAt: hours(1) }), kind: 'pulls' }], 2000)
  let text = templateText(view.render())
  assert.match(text, /aria-label=Open>[^]*#21[^]*aria-label=Merged>[^]*#20/u, 'where it was, merged')
  assert.match(text, /Open<span class="n">10<\/span>[^]*Closed<span class="n">968<\/span>/u)
  // One read before its list was is no news of it.
  knowItems(7, [{ ...pull(21, { state: 'closed' }), kind: 'pulls' }], 500)
  assert.match(templateText(view.render()), /aria-label=Open>[^]*#21[^]*aria-label=Merged>/u)
  // Closed, as its page kept on the server from before says, with #20 among them by when it was updated, counted as the open list counts it.
  view.pick('closed')
  view.render()
  await setImmediate()
  text = templateText(view.render())
  assert.match(text, /#20[^]*#15/u)
  assert.match(text, /Open<span class="n">10<\/span>[^]*Closed<span class="n">968<\/span>/u)
  // One the closed list doesn't reach yet, updated before the oldest it read, waits for its page.
  knowItems(7, [{ ...pull(9, { state: 'closed', updatedAt: hours(40) }), kind: 'pulls' }], 3000)
  assert.doesNotMatch(templateText(view.render()), /#9</u)
  view.pick('open')
})

test('counts move by those moved after they were read: once, though a later page\'s count one, or it is read again', async () => {
  const { knowItems } = await import('../ui/view/repository-items.js')
  const pages = [{ items: [pull(32), pull(31), pull(30)], counts: { open: 11, closed: 967 }, more: true, after: 'next', readAt: 1000 },
    { items: [pull(29)], counts: { open: 10, closed: 968 }, more: true, after: 'last', readAt: 3000 },
    { items: [pull(28)], counts: { open: 12, closed: 966 }, more: false, readAt: 500 }]
  answer = () => Promise.resolve(pages.shift())
  const view = shown('pulls')
  view.render()
  await setImmediate()
  knowItems(7, [{ ...pull(30, { state: 'merged', closedAt: 1500, mergedAt: 1500 }), kind: 'pulls' }], 2000)
  assert.match(templateText(view.render()), /Open<span class="n">10<\/span>[^]*Closed<span class="n">968<\/span>/u)
  // More, read since #30 was merged: its counts count it merged already, and read merged again, still.
  view.list('open').more()
  await setImmediate()
  assert.match(templateText(view.render()), /Open<span class="n">10<\/span>[^]*Closed<span class="n">968<\/span>/u)
  knowItems(7, [{ ...pull(30, { state: 'merged', closedAt: 1500, mergedAt: 1500, title: 'Again' }), kind: 'pulls' }], 5000)
  assert.match(templateText(view.render()), /Open<span class="n">10<\/span>[^]*Closed<span class="n">968<\/span>/u)
  // One merged after that page was read, moved; one whose merge may have been before it, not.
  knowItems(7, [{ ...pull(31, { state: 'merged', closedAt: 3500, mergedAt: 3500 }), kind: 'pulls' }], 4000)
  knowItems(7, [{ ...pull(32, { state: 'closed', closedAt: 2500 }), kind: 'pulls' }], 4000)
  assert.match(templateText(view.render()), /Open<span class="n">9<\/span>[^]*Closed<span class="n">969<\/span>/u)
  // The last page, kept on the server from before the first: its counts older than those held.
  view.list('open').more()
  await setImmediate()
  const text = templateText(view.render())
  assert.match(text, /Open<span class="n">9<\/span>[^]*Closed<span class="n">969<\/span>/u)
  assert.match(text, /#28/u)
})

test('counts adopted with a later page move by one moved after them either way: one closed before them, reopened after, back', async () => {
  const { knowItems } = await import('../ui/view/repository-items.js')
  const pages = [{ items: [pull(52), pull(51), pull(50)], counts: { open: 11, closed: 967 }, more: true, after: 'next', readAt: 1000 },
    { items: [pull(49)], counts: { open: 10, closed: 968 }, more: false, readAt: 3000 }]
  answer = () => Promise.resolve(pages.shift())
  const view = shown('pulls')
  view.render()
  await setImmediate()
  knowItems(7, [{ ...pull(50, { state: 'closed', closedAt: 1500, updatedAt: 1500 }), kind: 'pulls' }], 2000)
  view.list('open').more()
  await setImmediate()
  assert.match(templateText(view.render()), /Open<span class="n">10<\/span>[^]*Closed<span class="n">968<\/span>/u)
  // Reopened after the counts were read.
  knowItems(7, [{ ...pull(50, { closedAt: null, updatedAt: 5500 }), kind: 'pulls' }], 6000)
  const text = templateText(view.render())
  assert.match(text, /Open<span class="n">11<\/span>[^]*Closed<span class="n">967<\/span>/u)
  assert.match(text, /aria-label=Open>[^]*#50/u)
})

test('one arriving in a list that no read knew in another state, only updated since, moves no counts', async () => {
  const { knowItems } = await import('../ui/view/repository-items.js')
  const hours = count => Date.now() - count * 3_600_000
  answer = () => Promise.resolve({ items: [issue(41, { state: 'closed', reason: 'completed', updatedAt: hours(5) })], counts: { open: 11, closed: 967 }, more: true, readAt: 1000 })
  const view = shown()
  view.pick('closed')
  view.render()
  await setImmediate()
  // Commented on since, its popup opened from another: closed as it was, now among the latest updated.
  knowItems(7, [{ ...issue(39, { state: 'closed', reason: 'completed', updatedAt: hours(1) }), kind: 'issues' }], 2000)
  const text = templateText(view.render())
  assert.match(text, /#39[^]*#41/u)
  assert.match(text, /Open<span class="n">11<\/span>[^]*Closed<span class="n">967<\/span>/u)
  view.pick('open')
})

test('an open pull request changing a lockfile, or that may, shows the package versions new to its lockfiles once read, two at a time, those waiting together; one changing none, or not open, asks none', async () => {
  dependencyRequests.length = 0
  const reads = []
  dependencies = (repoId, number) => new Promise(resolve => { reads.push([number, resolve]) })
  const added = names => names.map(name => ({ name, version: '1.0.0', source: 'registry' }))
  answer = () => Promise.resolve({ items: [pull(1, { touchesLockfile: true }), pull(2, { touchesLockfile: false }), pull(3), pull(4, { touchesLockfile: null }),
    pull(5, { touchesLockfile: true }), pull(6, { state: 'merged', touchesLockfile: true }), pull(7, { draft: true, touchesLockfile: true })], counts: { open: 6, closed: 1 }, more: false })
  const view = shown('pulls')
  view.render()
  await setImmediate()
  assert.doesNotMatch(templateText(view.render()), /issue-deps/u, 'nothing while they are read')
  assert.deepEqual(dependencyRequests, [[7, 1], [7, 4]], 'two at a time, in the order asked')
  reads.shift()[1]({ number: 1, cut: false, lockfiles: [
    { paths: ['package-lock.json'], added: [{ name: 'axios', version: '1.14.1', source: 'registry', was: ['1.14.0'] }, ...added(['plain-crypto-js', 'tool']),
      { name: 'zod', version: '4.0.0', source: 'registry' }], more: 0 },
    { paths: ['web/pnpm-lock.yaml'], added: [...added(['tool']), { name: 'zod', version: '4.0.0', source: 'registry', was: ['3.25.0', '3.0.0'] }], more: 2 },
    { paths: ['berry/yarn.lock'], error: 'lockfile-unreadable' },
  ] })
  await setImmediate()
  assert.deepEqual(dependencyRequests, [[7, 1], [7, 4], [7, [5, 7]]], 'those waiting meanwhile together; a draft is open, a merged one\'s tile asks none')
  reads.shift()[1]({ number: 4, cut: false, lockfiles: [] })
  reads.shift()[1]({ number: 5, cut: false, lockfiles: [{ paths: ['package-lock.json'], added: [], more: 0 }] })
  reads.shift()[1]({ number: 7, cut: false, lockfiles: [{ paths: ['yarn.lock'], added: added(Array.from({ length: 22 }, (_, at) => `p${at}`)), more: 0 }] })
  await setImmediate()
  await setImmediate()
  const tiles = templateText(view.render()).split('<li ').slice(1)
  assert.match(tiles[0], /<span class="issue-deps" data-tooltip=New in its lockfiles: plain-crypto-js@1\.0\.0 \(new\), tool@1\.0\.0 \(new\), axios@1\.14\.1 \(was 1\.14\.0\), zod@4\.0\.0 \(was 3\.25\.0, 3\.0\.0\) and more><svg[^]*<\/svg><span class="issue-deps-names">plain-crypto-js, tool, axios, zod<\/span>\s*<span class="issue-deps-count">2 new, 2 updated\+<\/span>/u,
    'each version once, across its directories, new packages first, then updates; one new to a directory but an update in another an update; "+" where more were left unsent')
  assert.deepEqual(tiles.map(tile => tile.includes('issue-deps')), [true, false, false, false, false, false, true], 'none where none is new')
  assert.match(tiles[6], /data-tooltip=New in its lockfiles: p0@1\.0\.0 \(new\), [^>]*, p19@1\.0\.0 \(new\) and 2 more>/u, 'as many named on hover as fit, the rest counted')
  assert.match(tiles[6], /<span class="issue-deps-count">22 new<\/span>/u)
  // Kept for the session: drawn again, none asked again.
  templateText(view.render())
  assert.equal(dependencyRequests.length, 3)
})

test('an open pull request\'s tile, where its repository reviews dependencies, shows whether they pass: how many want reviews, a check, or that its review fails, and why on hover', async () => {
  dependencyOptions.length = 0
  const terms = { required: 2, since: null, canReview: true }
  const dir = (more = {}) => ({ paths: ['package-lock.json'], added: [], more: 0, unreviewed: [], moreUnreviewed: 0, unsupported: [], moreUnsupported: 0, moreLocked: 0, ...more })
  const mine = { name: 'mine', version: '1.0.0', source: 'git', from: 'git+ssh://github.com/org/mine.git', unsupported: 'git' }
  const replies = {
    1: [dir({ added: [{ name: 'ms', version: '2.1.3', source: 'registry', was: ['2.1.2'], reviews: 2 }, { name: 'tool', version: '1.0.0', source: 'registry', reviews: 1 },
      { name: 'left-pad', version: '1.3.0', source: 'registry', baseline: true }, { name: 'vouched', version: '1.0.0', source: 'registry', reviewed: true },
      { name: 'patched', version: '1.0.0', source: 'registry', patch: { hash: 'a'.repeat(64) }, reviews: 0 }], unreviewed: [{ name: 'other', version: '1.0.0', source: 'registry', reviews: 0 }], moreUnreviewed: 3 })],
    2: [dir({ added: [{ name: 'ms', version: '2.1.3', source: 'registry', reviews: 2 }, { name: 'local', version: '1.0.0', source: 'file' }] })],
    3: [dir({ added: [mine], unsupported: [mine, { name: 'mirrored', version: '1.0.0', source: 'mirror', unsupported: 'tarball' }], moreUnsupported: 1 })],
    4: [{ paths: ['berry/yarn.lock'], error: 'lockfile-unreadable' }],
    6: [{ paths: ['stasis.config.json'], error: 'stasis-pending' }],
    7: [dir({ added: [{ name: 'ms', version: '2.1.3', source: 'registry', reviews: 0 }] }), { paths: ['stasis.config.json'], error: 'stasis-pending' }],
    5: [dir({ added: [{ name: 'ms', version: '2.1.3', source: 'registry', reviews: 2 }], unreviewed: [{ name: 'other', version: '1.0.0', source: 'registry', reviews: 0 }], moreUnreviewed: 200 }),
      dir({ paths: ['web/package-lock.json'], added: [{ name: 'ms', version: '2.1.3', source: 'registry', reviews: 0 }],
        unreviewed: [{ name: 'other', version: '1.0.0', source: 'registry', reviews: 0 }], moreUnreviewed: 200 })],
  }
  // Two workspaces locking the same versions, which the server counts once.
  const counts = { 5: { unreviewed: 201 } }
  dependencies = (repoId, number) => Promise.resolve({ number, cut: false, review: { ...terms, ...counts[number] }, lockfiles: replies[number] })
  answer = () => Promise.resolve({ items: [1, 2, 3, 4, 5, 6, 7].map(number => pull(number, { touchesLockfile: true })), counts: { open: 7, closed: 0 }, more: false })
  const view = shown('pulls')
  view.render()
  await setImmediate()
  templateText(view.render())
  await setImmediate()
  templateText(view.render())
  await setImmediate()
  templateText(view.render())
  await setImmediate()
  assert.ok(dependencyOptions.every(options => options.review === true && options.listed === true), 'an open one\'s asked with their review, by the commits its page names')
  const tiles = templateText(view.render()).split('<li ').slice(1)
  assert.match(tiles[0], /data-tooltip=New in its lockfiles: tool@1\.0\.0 \(new, 1\/2 reviews\), left-pad@1\.3\.0 \(new, needs no review\), vouched@1\.0\.0 \(new, reviewed\), patched@1\.0\.0, patched \(new, 0\/2 reviews\), ms@2\.1\.3 \(was 2\.1\.2, 2\/2 reviews\)\. 4 on the base branch unreviewed>/u)
  assert.match(tiles[0], /<span class="issue-deps-review is-wanted">2 \+ 4 to review<\/span>/u, 'its own wanting reviews, a patched one with them, then the others its lockfiles lock')
  assert.match(tiles[1], /<span class="issue-deps-review is-passed" role="img" aria-label="Every version reviewed"><svg/u, 'a file of the project\'s not reviewed')
  assert.match(tiles[2], /<span class="issue-deps-review is-failed">3 can’t be reviewed<\/span>/u)
  assert.match(tiles[2], /Its review fails: mine@1\.0\.0 \(from git\), mirrored@1\.0\.0 \(a tarball not npm’s registry’s\) and 1 more can’t be reviewed>/u)
  assert.match(tiles[3], /data-tooltip=Its review fails: not every lockfile it changes was read>[^]*<span class="issue-deps-review is-failed">lockfiles unread<\/span>/u,
    'shown with no version new, its lockfiles unread')
  assert.match(tiles[4], /is-wanted">1 \+ 201 to review</u, 'a version two directories lock as passing as the less passing of them; the others counted once, as the server tells')
  assert.match(tiles[5], /data-tooltip=Stasis is still working out what its stasis\.config\.json’s entries reach>[^]*<span class="issue-deps-review is-pending" role="status">Stasis building…<\/span>/u,
    'one whose stasis.config.json Stasis still builds: neither failing nor passing yet')
  assert.match(tiles[6], /<span class="issue-deps-review is-pending" role="status">1 to review, Stasis building…<\/span>/u, 'with what already wants reviews')

  // A repository's review set anew: each asked again.
  const asked = dependencyOptions.length
  globalThis.dispatchEvent(new Event('dependency-review-changed'))
  templateText(view.render())
  await setImmediate()
  templateText(view.render())
  assert.ok(dependencyOptions.length > asked, 'asked again, not held')
})

test('a count of comments as narrow as the rail: whole below a thousand, else two digits at most and their unit', () => {
  assert.deepEqual([1, 999, 1000, 1234, 12_345, 1_234_567].map(commentCount), ['1', '999', '1K', '1.2K', '12K', '1.2M'])
})

test('the filter picks among those read by every word, in a number, title, author, label or branch', async () => {
  const items = [pull(12, { title: 'Treemap labels overlap', labels: [{ name: 'ui', color: null }] }), pull(9, { title: 'Search speed', author: 'grace', head: 'perf/search' })]
  assert.deepEqual(filterIssues(items, '').map(item => item.number), [12, 9])
  assert.deepEqual(filterIssues(items, '#12').map(item => item.number), [12])
  assert.deepEqual(filterIssues(items, 'UI treemap').map(item => item.number), [12])
  assert.deepEqual(filterIssues(items, 'grace perf/').map(item => item.number), [9])
  assert.deepEqual(filterIssues(items, 'treemap grace'), [])
  knowGithubUsers({ users: { grace: { id: 'grace-id', login: 'grace-h', name: 'Grace Hopper' } } })
  assert.deepEqual(filterIssues(items, 'hopper').map(item => item.number), [9], 'by the name its author\'s user chose')
  answer = () => Promise.resolve({ items, counts: { open: 2, closed: 0 }, more: false })
  const view = shown('pulls')
  view.render()
  await setImmediate()
  view._filter = 'nothing like it'
  const text = templateText(view.render())
  assert.match(text, /0 of 2 read/u)
  assert.match(text, /None of the open pull requests read match\./u)
})

test('more read on from the cursor a page ended at, each once, as their button nears the end, but not while a filter picks, nor after one failed', async () => {
  let fail = false
  answer = (repoId, kind, { after }) => fail ? Promise.reject(new Error('GitHub’s API rate limit has been reached.'))
    : Promise.resolve(after ? { items: [issue(2), issue(1)], counts: { open: 3, closed: 0 }, more: false } : { items: [issue(3), issue(2)], counts: { open: 3, closed: 0 }, more: true, after: 'c1' })
  const view = shown()
  view.render()
  await setImmediate()
  assert.match(templateText(view.render()), />More</u)
  let clicks = 0
  const button = { isConnected: true, disabled: false, parentElement: { querySelector: () => null }, click() { clicks++ } }
  view.querySelector = () => button
  const updated = near => { watching.delete(button); view.updated(); watching.get(button)(near) }
  view._filter = 'x'
  updated(true)
  assert.equal(clicks, 0, 'not while a filter picks')
  view._filter = ''
  updated(false)
  assert.equal(clicks, 0)
  updated(true)
  assert.equal(clicks, 1)
  // As though clicked: the next page, on from its cursor.
  fail = true
  view.list('open').more()
  await setImmediate()
  assert.deepEqual(requests.at(-1), [7, 'issues', { state: 'open', after: 'c1' }])
  assert.match(templateText(view.render()), /role="alert">GitHub’s API rate limit has been reached\.[^]*>More</u)
  button.parentElement.querySelector = () => ({})
  updated(true)
  assert.equal(clicks, 1, 'not after one failed')
  fail = false
  view.list('open').more()
  await setImmediate()
  const text = templateText(view.render())
  assert.equal(text.split('<li ').length - 1, 3, 'the one read twice listed once')
  assert.doesNotMatch(text, />More</u)
})

test('a list the server kept a while ago is said to be updating and asked for again at once: what it is now shows in its place, those read past it kept', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const at = Date.now()
  const old = at - 2 * 24 * 3_600_000
  let first = { items: [issue(9, { updatedAt: old }), issue(8, { updatedAt: old - 1 }), issue(7, { updatedAt: old - 2 })], counts: { open: 4, closed: 0 }, more: true, after: 'p_1', stale: old, readAt: old }
  answer = (repoId, kind, { after }) => Promise.resolve(after ? { items: [issue(3, { updatedAt: old - 9 })], counts: { open: 4, closed: 0 }, more: true, after: 'p_2', readAt: old } : first)
  const view = shown()
  view.render()
  await setImmediate()
  assert.match(templateText(view.render()), /class="activity-updating" role="status">Updating…</u)
  assert.deepEqual(requests.at(-1), [7, 'issues', { state: 'open', after: null, again: true }], 'the server to wait for what is new')
  view.list('open').more()
  await setImmediate()
  // Issue 8 closed since, 10 opened, 9 renamed.
  first = { items: [issue(10, { updatedAt: at }), issue(9, { title: 'Renamed', updatedAt: at - 1 }), issue(7, { updatedAt: old - 2 })], counts: { open: 4, closed: 1 }, more: true, after: 'p_new', readAt: at }
  // Not before the page read since was held its while.
  t.mock.timers.tick(6 * 60_000)
  view.render()
  await setImmediate()
  const text = templateText(view.render())
  assert.deepEqual(requests.slice(3).map(([, , { after, again }]) => [after, again]), [[null, true], ['p_new', true]], 'the one past it asked for again too')
  assert.deepEqual(view.list('open').entry.items.map(item => item.number), [10, 9, 7, 3])
  assert.match(text, /Renamed/u)
  assert.doesNotMatch(text, /Updating…|Issue 8/u)
  assert.match(text, /Closed<span class="n">1</u)
  view.list('open').more()
  await setImmediate()
  assert.equal(requests.at(-1)[2].after, 'p_2', 'on from the last page read')
})

test('a list kept a while ago, its next page read at once, is still asked for again: once the page lands, or when it was due', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const at = Date.now()
  const old = at - 5 * 60_000
  const page = (numbers, more, updatedAt = old) => ({ items: numbers.map((number, i) => issue(number, { updatedAt: updatedAt - i })), counts: { open: 9, closed: 0 }, more: true, readAt: old, ...more })
  let first = page([5, 4], { after: 'p_1', stale: old })
  let next = Promise.withResolvers()
  answer = (repoId, kind, { after }) => after ? next.promise : Promise.resolve(first)
  const view = shown()
  const numbers = () => view.list('open').entry.items.map(item => item.number)
  // Asked again at once, still as it was.
  const kept = async () => {
    for (let asked = 0; asked < 2; asked++) {
      view.render()
      await setImmediate()
    }
  }
  await kept()
  view.list('open').more()
  first = { ...page([5], { after: 'p_9', readAt: at }), items: [issue(6, { updatedAt: at }), issue(5, { updatedAt: old })] }
  // Due while the page is read, which is waited for.
  t.mock.timers.tick(1100)
  view.render()
  assert.equal(requests.length, 3)
  next.resolve(page([3], { after: 'p_2' }, old - 9))
  await setImmediate()
  view.render()
  assert.deepEqual(requests.at(-1), [7, 'issues', { state: 'open', after: null, again: true }])
  await setImmediate()
  assert.deepEqual(numbers(), [6, 5, 4, 3])
  // Another session's, its page landing before it is due.
  state.managedSession = { id: `s-${++session}`, role: 'admin' }
  requests.length = 0
  first = page([5, 4], { after: 'p_1', stale: old })
  next = Promise.withResolvers()
  await kept()
  view.list('open').more()
  next.resolve(page([3], { after: 'p_2' }, old - 9))
  await setImmediate()
  view.render()
  assert.equal(requests.length, 3, 'not before its second is up')
  t.mock.timers.tick(1100)
  view.render()
  assert.equal(requests.length, 4)
})

test('a list read again while its next page is read, still kept from a while ago or failing, is asked for once its new wait is up, not as the page lands', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const old = Date.now() - 5 * 60_000
  const list = (number, more) => ({ items: [issue(number, { updatedAt: old - 9 + number })], counts: { open: 9, closed: 0 }, more: true, readAt: old, ...more })
  for (const [stale, held, lands, wait] of [[old, 0, 'resolve', 1000], [old, 0, 'reject', 1000], [null, 6 * 60_000, 'reject', 30_000]]) {
    state.managedSession = { id: `s-${++session}`, role: 'admin' }
    requests.length = 0
    const next = Promise.withResolvers(), refresh = Promise.withResolvers()
    answer = (repoId, kind, { after }) => after ? next.promise : requests.length === 1 ? Promise.resolve(list(5, { after: 'p_1', stale })) : refresh.promise
    const view = shown()
    view.render()
    await setImmediate()
    t.mock.timers.tick(held)
    view.render()
    view.list('open').more()
    refresh[lands](lands === 'resolve' ? list(5, { after: 'p_1', stale: old }) : new Error('GitHub’s API rate limit has been reached.'))
    await setImmediate()
    next.resolve(list(4, { after: 'p_2' }))
    await setImmediate()
    view.render()
    t.mock.timers.tick(wait - 100)
    view.render()
    assert.deepEqual(requests.map(([, , { after }]) => after), [null, null, 'p_1'])
    t.mock.timers.tick(200)
    view.render()
    assert.deepEqual(requests.map(([, , { after }]) => after), [null, null, 'p_1', null])
  }
})

test('a list read again while its next page is read keeps those the new ones push off its first page, and the page goes on beneath them', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const at = Date.now()
  const old = at - 5 * 60_000
  const list = (items, more) => ({ items, counts: { open: 9, closed: 0 }, more: true, readAt: at, ...more })
  const held = [7, 6, 5].map((number, i) => issue(number, { updatedAt: old - i }))
  const next = Promise.withResolvers(), refresh = Promise.withResolvers()
  let firsts = 0
  answer = (repoId, kind, { after }) => after ? next.promise : firsts++ === 0 ? Promise.resolve(list(held, { after: 'p_1', stale: old, readAt: old })) : refresh.promise
  const view = shown()
  const numbers = () => view.list('open').entry.items.map(item => item.number)
  view.render()
  await setImmediate()
  t.mock.timers.tick(1100)
  view.render()
  view.list('open').more()
  refresh.resolve(list([issue(9, { updatedAt: at }), issue(8, { updatedAt: at - 1 }), held[0]], { after: 'p_9' }))
  await setImmediate()
  assert.deepEqual(numbers(), [9, 8, 7, 6, 5])
  next.resolve(list([issue(4, { updatedAt: old - 9 })], { after: 'p_2' }))
  await setImmediate()
  assert.deepEqual(numbers(), [9, 8, 7, 6, 5, 4])
  view.list('open').more()
  assert.deepEqual(requests.map(([, , { after }]) => after), [null, null, 'p_1', 'p_2'])
})

test('a list changed by more than a page since starts over from what it is now, a page being read past the old one left out, or its failure: what lies between is read next', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const at = Date.now()
  const old = at - 5 * 60_000
  const list = (items, more) => ({ items, counts: { open: 9, closed: 0 }, more: true, readAt: at, ...more })
  for (const lands of ['resolve', 'reject']) {
    state.managedSession = { id: `s-${++session}`, role: 'admin' }
    requests.length = 0
    const next = Promise.withResolvers()
    answer = (repoId, kind, { after }) => after === 'p_1' ? next.promise : after ? Promise.resolve(list([issue(7, { updatedAt: at - 2 }), issue(5, { updatedAt: old })], { after: 'p_10' }))
      : Promise.resolve(requests.length === 1 ? list([issue(5, { updatedAt: old })], { after: 'p_1', stale: old, readAt: old }) : list([issue(9, { updatedAt: at }), issue(8, { updatedAt: at - 1 })], { after: 'p_9' }))
    const view = shown()
    const numbers = () => view.list('open').entry.items.map(item => item.number)
    view.render()
    await setImmediate()
    t.mock.timers.tick(1100)
    view.render()
    view.list('open').more()
    await setImmediate()
    next[lands](lands === 'resolve' ? list([issue(4, { updatedAt: old - 9 })], { after: 'p_2' }) : new Error('GitHub’s API rate limit has been reached.'))
    await setImmediate()
    assert.deepEqual(numbers(), [9, 8])
    assert.doesNotMatch(templateText(view.render()), /role="alert"/u)
    view.list('open').more()
    await setImmediate()
    assert.deepEqual(numbers(), [9, 8, 7, 5])
    assert.deepEqual(requests.map(([, , { after }]) => after), [null, null, 'p_1', 'p_9'])
  }
})

test('a list still kept from a while ago is asked for again at once, then a second after, twice as long each, six times, then said as of when it was', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const old = Date.now() - 2 * 24 * 3_600_000
  answer = () => Promise.resolve({ items: [issue(1)], counts: { open: 1, closed: 0 }, more: false, stale: old, readAt: old })
  const view = shown()
  const asked = []
  for (let second = 0; second < 120; second++) {
    const before = requests.length
    view.render()
    await setImmediate()
    if (requests.length > before) asked.push(second)
    t.mock.timers.tick(1000)
  }
  assert.deepEqual(asked, [0, 1, 2, 4, 8, 16, 32, 64])
  assert.deepEqual(requests.map(([, , { again = false }]) => again), asked.map(second => second > 0))
  assert.match(templateText(view.render()), /role="status">As of [^<]*\d[^<]*</u)
})

test('a list waited for as its view is left is let go of, and asked for again as it is next drawn; one another view still shows is not', async () => {
  const old = Date.now() - 5 * 60_000
  const waits = []
  answer = (repoId, kind, { again }) => {
    if (!again) return Promise.resolve({ items: [issue(1)], counts: { open: 1, closed: 0 }, more: false, stale: old, readAt: old })
    waits.push(Promise.withResolvers())
    signals.at(-1).addEventListener('abort', () => { waits.at(-1).reject(signals.at(-1).reason) })
    return waits.at(-1).promise
  }
  const beside = Object.assign(shown(), { performUpdate() {} }), view = Object.assign(shown(), { performUpdate() {} })
  view.connectedCallback()
  beside.connectedCallback()
  view.render()
  await setImmediate()
  view.render()
  beside.disconnectedCallback()
  assert.deepEqual([waits.length, signals.at(-1).aborted], [1, false])
  view.disconnectedCallback()
  assert.equal(signals.at(-1).aborted, true)
  await setImmediate()
  view.connectedCallback()
  view.render()
  assert.deepEqual([waits.length, signals.at(-1).aborted], [2, false])
  waits.at(-1).resolve({ items: [issue(2)], counts: { open: 1, closed: 1 }, more: false, readAt: Date.now() })
  await setImmediate()
  const text = templateText(view.render())
  assert.match(text, /Issue 2/u)
  assert.doesNotMatch(text, /role="alert"|Updating/u)
  view.disconnectedCallback()
})

test('a list that fails says why, and reads again on Retry', async () => {
  answer = () => Promise.reject(new Error('Reading issues and pull requests needs your GitHub sign-in.'))
  const view = shown()
  view.render()
  await setImmediate()
  assert.match(templateText(view.render()), /role="alert">Reading issues and pull requests needs your GitHub sign-in\.[^]*Retry/u)
  assert.equal(requests.length, 1)
  view.render()
  assert.equal(requests.length, 1, 'not read again till its retry is due')
})

test('a list held past its while is still shown as it is read again, replaced once that answers, kept where it fails', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  let next = Promise.resolve({ items: [issue(1, { title: 'Before' })], counts: { open: 1, closed: 0 }, more: false })
  answer = () => next
  const view = shown()
  view.render()
  await setImmediate()
  assert.match(templateText(view.render()), /Before/u)
  t.mock.timers.setTime(Date.now() + 6 * 60_000)
  const reading = Promise.withResolvers()
  next = reading.promise
  const text = templateText(view.render())
  assert.match(text, /Before/u, 'shown while it is read again')
  assert.doesNotMatch(text, /Reading the issues…/u, 'never blanked')
  assert.equal(requests.length, 2)
  reading.resolve({ items: [issue(2, { title: 'After' })], counts: { open: 1, closed: 0 }, more: false })
  await setImmediate()
  assert.match(templateText(view.render()), /After/u, 'replaced by what it read')
  t.mock.timers.setTime(Date.now() + 6 * 60_000)
  next = Promise.reject(new Error('GitHub is down.'))
  view.render()
  await setImmediate()
  const kept = templateText(view.render())
  assert.match(kept, /After/u, 'kept where reading it again fails')
  assert.doesNotMatch(kept, /GitHub is down/u)
})
