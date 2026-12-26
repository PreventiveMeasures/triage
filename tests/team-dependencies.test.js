// A team's Dependencies tab (ui/view/team-dependencies.js): of each of its
// repositories whose review is in effect for its reader, the open pull
// requests whose versions want reviews, in the order picked, each version
// listed under one of those reviewing it alike, dimmed under the rest naming
// it, red under those holding reviews but lacking one made in another's
// comments, dimmed under one holding none where another holds some, with its review
// and its details as its tooltip; those adding only versions others list
// apart, a line each; every version apart, each once; and what each default
// branch locks that wants reviews; each sub-tab at its address; a pull
// request named without its owner where every repository reviewed has the
// same one.
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { mock, test } from 'node:test'
import './_polyfills.js'
import { templateText, templates } from './_lit.js'

const state = { managedSession: { id: 's', role: 'triage' }, managedTeams: [{ id: 'team-1', slug: 'deps' }], teamDependenciesTab: 'pulls', teamDependenciesSort: 'fewest' }
// The team reads asked, by the repositories each names (none: all), and
// whether each asked for what the server kept (`kept`); and the pull
// requests or deltas asked alone.
const asked = { teams: [], kept: [], dependencies: [], deltas: [], reviews: [] }
// What each ask whether reviews changed is answered, in turn.
const reviewChanges = []
// Each team read's signal, as asked.
const reads = []
// A pull request's answer once it is asked alone, by its repository and number: unanswered where none is.
const answers = new Map()
const terms = { required: 2, since: null, canReview: true }
const dir = (more = {}) => ({ paths: ['package-lock.json'], added: [], more: 0, unreviewed: [], moreUnreviewed: 0, unsupported: [], moreUnsupported: 0, moreLocked: 0, ...more })
const wants = (name, more = {}) => ({ name, version: '1.0.0', source: 'registry', reviews: 0, ...more })
const gitdep = { name: 'gitdep', version: '1.0.0', source: 'git', from: 'git+ssh://github.com/org/gitdep.git', unsupported: 'git' }
// The first reviewed in its own pull request's comments alone.
const big = Array.from({ length: 13 }, (_, at) => wants(`big-${at}`, at === 0 ? { reviews: 1, commented: 1 } : {}))
// pat as pnpm patches it, by the same patch everywhere, its lockfile naming its file.
const patch = { hash: 'a'.repeat(64), path: 'patches/pat@1.0.0.patch' }
const branches = {
  7: { cut: false, head: 'f'.repeat(40), review: { ...terms, unreviewed: 2 }, lockfiles: [dir({ unreviewed: [wants('old'), wants('pat', { patch })] })] },
  8: { cut: false, review: { ...terms, unreviewed: 0 }, lockfiles: [dir(), { paths: ['web/bun.lock'], error: 'lockfile-unsupported' }] },
  13: { cut: false, review: { ...terms, unreviewed: 0 }, lockfiles: [dir()] },
  9: { cut: false, review: null, lockfiles: [dir()] },
}
const pull = (number, more = {}) => ({ number, title: `Pull ${number}`, author: 'octo', state: 'open', touchesLockfile: true, ...more })
// When one was opened and last updated, by days into the year.
const dated = (opened, updated) => ({ createdAt: Date.UTC(2026, 0, opened), updatedAt: Date.UTC(2026, 0, updated) })
// Repository 8's more than are read; not all of 13's read.
const UNREAD = 'Not all its open pull requests were read. GitHub failed to answer. Try again shortly.'
const pulls = { 7: { items: [pull(1, dated(10, 60)), pull(3), pull(4, { touchesLockfile: false }), pull(9, dated(15, 32)), pull(10), pull(11)], more: false },
  8: { items: [pull(2, dated(20, 21)), pull(6, dated(5, 64)), pull(7, { touchesLockfile: false })], more: true },
  13: { items: [pull(20)], more: true, error: UNREAD } }
const dependencies = {
  // Its shared one reviewed in its comments, which count for it alone.
  '7#1': { cut: false, review: terms, lockfiles: [dir({ added: [wants('shared', { reviews: 1, commented: 1, reviewers: [{ login: 'kay', status: 'accept', passes: true, comment: true }] }),
    ...big, gitdep, wants('fine', { reviews: 2 })], unsupported: [gitdep] })] },
  '7#3': { cut: false, review: terms, lockfiles: [dir({ added: [wants('fine', { reviews: 2 }), wants('known', { baseline: true })] })] },
  // Its own passed, but held by those its lockfiles locked before it.
  // Its patch of pat reviewed in its comments.
  '7#9': { cut: false, head: 'e'.repeat(40), review: { ...terms, unreviewed: 4 }, lockfiles: [dir({ added: [wants('fine', { reviews: 2 })], unreviewed: [wants('old', { reviews: 1, commented: 1 }),
    wants('pat', { patch, reviews: 1, commented: 1, reviewers: [{ login: 'lee', status: 'accept', passes: true, comment: true }] })], moreUnreviewed: 2 })] },
  // The reader's reviews of its versions formatted by the server's host, to copy.
  // Every version reviewed, one with the reader's reviews to copy, one without.
  '7#10': { cut: false, review: terms, formatted: 'Reviewed done', lockfiles: [dir({ added: [wants('done', { reviews: 2 })] })] },
  '7#11': { cut: false, review: terms, lockfiles: [dir({ added: [wants('done', { reviews: 2 })] })] },
  // Its shared one asked changes of by a reviewer whose reviews count
  // everywhere; two reviewers malformed, not told.
  '8#2': { cut: false, review: terms, formatted: 'Reviewed rej', lockfiles: [dir({ added: [wants('shared', { reviewers: [{ login: 'cy', status: 'request-changes' },
    { login: 7, status: 'accept' }, { login: 'zed', status: 'maybe' }] }), wants('rej', { reviews: 2, rejected: true }), wants('vouched', { reviewed: true })] })] },
  // Its versions past those told wanting reviews, those told passed.
  '8#6': { cut: false, review: { ...terms, toReview: 3 }, lockfiles: [dir({ added: [wants('fine', { reviews: 2 })], more: 250 })] },
  '13#20': { cut: false, review: terms, lockfiles: [dir({ added: [wants('late')] })] },
}
// A team's lines, as the server tells them (fetchTeamDependencies), of those
// `repoIds` names, else all: the lines `old` changes, counted already, with
// 7's default branch; its pull requests' dependencies two a line, but of
// those into another branch than its default, and drafts. Those `timeUp` names left for
// the read's time, once, their default branch told.
const TEAM = [7, 8, 9, 10, 11, 12, 13]
let timeUp = new Set()
// What the server kept of a repository, by its id, told first where asked;
// and what the lines after them wait for, where anything is.
const keptLines = new Map()
let freshAfter = null
function teamLines(repoIds) {
  const lines = [], unread = []
  for (const repoId of repoIds ?? TEAM) {
    // Repository 11 read only in part, 9 reviewing none.
    if (repoId === 11 || branches[repoId]?.review === null) lines.push({ repoId, branch: null })
    else if (branches[repoId]) {
      lines.push({ repoId, branch: branches[repoId], pulls: pulls[repoId], ...repoId === 7 ? { deltas: [['old', '1.0.0', '(empty)', { additions: 3, deletions: 0 }]] } : {} })
      if (timeUp.has(repoId)) { unread.push(repoId); continue }
      const { defaultBranch } = pulls[repoId]
      const numbers = pulls[repoId].items.filter(item => item.touchesLockfile !== false && (!defaultBranch || !item.base || item.base === defaultBranch) && !item.draft)
        .map(item => item.number)
      for (let at = 0; at < numbers.length; at += 2) {
        lines.push({ repoId, dependencies: new Map(numbers.slice(at, at + 2).map(number => [number, { number, ...dependencies[`${repoId}#${number}`] }])) })
      }
    } else lines.push({ repoId, error: 'It isn’t there.', code: 'github-not-found' })
  }
  timeUp = new Set()
  return [...lines, unread.length > 0 ? { done: false, unread } : { done: true }]
}
mock.module('../client/index.js', { exports: { state } })
mock.module('../ui/view/client-managed.js', { exports: {
  fetchNpmDeltas(versions) { asked.deltas.push(versions); return new Promise(() => {}) },
  async fetchTeamDependencies(teamId, onLine, { repoIds, kept, signal }) {
    asked.teams.push([teamId, repoIds])
    asked.kept.push(kept === true)
    reads.push(signal)
    for (const line of kept ? (repoIds ?? TEAM).flatMap(repoId => keptLines.has(repoId) ? [keptLines.get(repoId)] : []) : []) {
      await setImmediate()
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
      onLine(line)
    }
    if (kept) await freshAfter
    for (const line of teamLines(repoIds)) {
      await setImmediate()
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
      onLine(line)
    }
  },
  fetchPullDependencies(repoId, number, options) {
    asked.dependencies.push([repoId, number, options])
    return answers.has(`${repoId}#${number}`) ? Promise.resolve(answers.get(`${repoId}#${number}`)) : new Promise(() => {})
  },
  fetchPullDependenciesOf(repoId, numbers, options) { asked.dependencies.push([repoId, numbers, options]); return new Promise(() => {}) },
  fetchTeamReviewChanges(teamId, since, versions, csrfToken) {
    asked.reviews.push([teamId, since, versions.map(({ name, version }) => `${name}@${version}`).toSorted(), csrfToken])
    const next = reviewChanges.shift()
    return next === undefined ? new Promise(() => {}) : next instanceof Error ? Promise.reject(next) : Promise.resolve(next)
  },
} })
const opened = []
mock.module('../ui/view/lazy-dialogs.js', { exports: { openRepositoryItemDialog(props) { opened.push(props) } } })
mock.module('../ui/view/compare-load.js', { exports: { withCompare: template => template() } })
const routes = []
mock.module('../ui/view/managed-history.js', { exports: { managedHistory: {
  pushRoute(route) { routes.push(['push', route]) }, replaceRoute(route) { routes.push(['replace', route]) },
} } })
await import('../ui/view/team-dependencies.js')
const Dependencies = customElements.get('team-dependencies')
const { heldPullDependencies, pullDependencies } = await import('../ui/view/pull-dependencies.js')
const { npmDelta } = await import('../ui/view/npm-delta.js')

const repo = (repoId, name) => ({ repoId, name, paths: [], reports: 0, bundles: 0, available: true })
const settle = async () => { for (let round = 0; round < 12; round++) await setImmediate() }
// As its page would, rendered again as what it reads arrives.
const read = async view => { for (let round = 0; round < 4; round++) { view.render(); await settle() } return templateText(view.render()) }
const shown = repositories => Object.assign(new Dependencies(), { repositories, team: 'team-1' })
// Its sub-tabs, as a dialog's header tabs, each with its count, and the one picked.
const tabs = text => [...text.split('class="dlg-tabs"')[1].split('</div>')[0].matchAll(/aria-selected=(true|false)[^]*?\n\s*>([^<]+)(?:<span class="team-deps-tab-n">([^<]+)<\/span>)?<\/button>/gu)]
  .map(m => [m[2], m[3] ?? null, m[1] === 'true'])
const cardsOf = text => text.slice(text.indexOf('team-deps-pulls'), text.indexOf('</ol>')).split(/<li class="?team-deps-pull(?=[ >"])/u).slice(1)
// Those set apart, adding only versions others list.
const apartOf = text => text.includes('team-deps-pulls is-covered') ? text.slice(text.indexOf('team-deps-pulls is-covered')).split('</ol>')[0].split(/<li class="team-deps-pull is-covered">/u).slice(1) : []
const nameOf = card => card.match(/class="team-deps-pull-name">([^<]+)</u)[1]
// Each card's width: a column's, unless it carries a span.
const widths = text => [...text.matchAll(/<li class="?team-deps-pull( is-[a-z\d-]+)?"?>/gu)].map(m => m[1]?.trim() ?? 'column')

test('the pull requests wanting reviews, fewest first, each version with its review, one unreviewed there dimmed under one reviewing it; every version apart, once; the default branches\'; and the team\'s reviews, a sub-tab each', async () => {
  const view = shown([repo(7, 'org/a'), repo(8, 'org/b'), repo(9, 'other/c'), repo(7, 'org/a')])
  assert.match(templateText(view.render()), /<div class="team-deps-bar">\s*<p class="team-deps-quiet" role="status">Reading pull requests…<\/p>\s*<\/div>/u,
    'said in the line above the lists, none yet to order')
  const text = await read(view)
  assert.deepEqual(tabs(text), [['Pull requests', '4', true], ['Versions', '16', false], ['Default branch', '2', false], ['Reviews', null, false]])
  assert.match(text, /role="tabpanel" id=team-deps-panel-pulls aria-labelledby=team-deps-tab-pulls>/u, 'the one open under them')
  assert.deepEqual(asked.teams, [['team-1', null]], 'its repositories, all of them, in one request')
  assert.deepEqual(asked.dependencies, [], 'no pull request asked alone')
  assert.equal(pullDependencies(7, 1, true).status, 'ready', 'their dependencies held as a tile or a popup asks for them')
  assert.deepEqual(asked.dependencies, [], 'none asked again')
  assert.equal(npmDelta('old', '1.0.0', '(empty)').additions, 3, 'the lines a version changes, counted already, held as its row asks for them')
  assert.match(text, /role="alert">Only b’s 3 open pull requests\s+updated latest are checked; its others aren’t\./u)
  assert.doesNotMatch(text, /Reading pull requests/u)
  const cards = cardsOf(text)
  assert.equal(cards.length, 4, 'one adding none wanting reviews not shown')
  assert.deepEqual(widths(text), ['column', 'column', 'column', 'column'], 'every card a column wide, however many versions it lists: two, none, twelve, none')
  assert.doesNotMatch(text, />a#1[01]</u, 'nor one every version of which is reviewed, the reader\'s reviews of it to copy or not: its popup copies them')
  assert.match(cards[3], />a#9<[^]*class="team-deps-count is-wanted">4 other versions unreviewed<[^]*aria-expanded=false [^]*<\/svg>Its own versions pass; 4 on the base branch<\/button>/u,
    'one held only by the versions its lockfiles locked before it, last')
  assert.doesNotMatch(cards[3], /<li>/u, 'those not listed under it till asked for')
  assert.match(cards[0], /href=https:\/\/github\.com\/org\/b\/pull\/2 [^]*>b#2<[^]*>Pull 2<[^]*class="team-deps-count">2 deps</u, 'that adding fewest first, how many told, as more than one')
  assert.match(cards[0], /<ul class="team-deps-versions is-same"><li><a class="team-deps-row" href=\/npm\/shared@1\.0\.0\/review [^]*<\/npm-delta>\s*<span class="team-deps-under">a#1<\/span>\s*<\/a><\/li><\/ul>/u,
    'one no review passes yet with no count of them; dimmed after its own, as another pull request holds a review of it, naming that one, not besides')
  assert.match(cards[0], /href=\/npm\/rej@1\.0\.0\/review [^]*<span class="team-deps-review is-failed">rejected</u, 'one rejected, however many pass it, its badge with no tooltip of its own')
  assert.doesNotMatch(cards.join(''), /is-behind|team-deps-lacks|compare-tip-label">Lacks/u,
    'one no review of which counts there never red, though another pull request reviews it in its comments: it is but unreviewed')
  assert.doesNotMatch(cards.join(''), /team-deps-elsewhere/u, 'none told reviewed elsewhere besides')
  assert.equal(cards.join('').split('is-same').length - 1, 1, 'nor any other under another')
  assert.match(text, /<div class="team-deps-bar">\s*<span class="bundles-overview-sort"/u, 'nothing said of red rows in the line above the lists, as there are none')
  assert.match(cards[0], new RegExp(String.raw`<a class="team-deps-row" href=/npm/shared@1\.0\.0/review [^>]* data-tooltip=shared@1\.0\.0 \.tooltipContent=<div class="compare-tip">\s*` +
    String.raw`<div class="team-deps-tip-name"><svg class="bundle-code-tree-npm"[^]*?</svg><span>shared@1\.0\.0</span></div>\s*<div class="compare-tip-rows">` +
    String.raw`<span class="compare-tip-label">Review</span><span>0 reviews of 2 required</span><span class="compare-tip-label">Listed</span><span>under a#1</span></div>\s*` +
    String.raw`<npm-delta-tip \.of=\[object Object\]></npm-delta-tip>\s*<div class="compare-tip-head">Pull requests</div>\s*<div class="compare-tip-rows"><span class=team-deps-tip-pull>\[object Object\]a#1</span>\s*<span>adds it, 1/2</span>` +
    String.raw`<span class=team-deps-tip-pull team-deps-tip-here>\[object Object\]b#2</span>\s*<span>adds it, 0/2</span></div>\s*` +
    String.raw`<div class="compare-tip-head">Reviewed by</div>\s*<div class="compare-tip-rows"><span>cy</span>\s*<span>requests changes</span>` +
    String.raw`<span>kay</span>\s*<span>accepts, in a#1’s comments</span></div>\s*</div>>`, 'u'),
  'its details its tooltip, formatted: its name and version whole, those present before, its review, the one listing it; the lines it changes; the pull requests adding it, ' +
  'each with its review there, the one it is listed under marked; and who reviews it, where')
  assert.match(cards[0], /<\/a><dependency-review-copy \.text=Reviewed rej \.label=Copy your dependency reviews><\/dependency-review-copy>(?:<a class="team-deps-together"[^]*?<\/a>)?<\/div>/u,
    'the reader\'s reviews of its versions to copy, as the server\'s host formats them, but its link to review them together after it')
  assert.doesNotMatch(cards.slice(1).join(''), /dependency-review-copy/u, 'none where it formats none')
  assert.match(cards[0], /<a class="team-deps-together" href=\/team\/deps\/dependencies\/review\/8\/2 @click=[^]*?><span class="team-deps-count">2 deps<\/span><\/a><\/div>/u,
    'how many versions it wants reviewed, a link to review them together (pull-dependency-review.js)')
  assert.doesNotMatch(cards[0].split('</a>')[0], /team-deps-count/u, 'not told in its head too')
  assert.doesNotMatch(cards[0], /vouched/u, 'one the reviewed dependencies pass not told')
  assert.match(cards[0], /rej[^]*<npm-delta \.name=rej [^]*shared[^]*<npm-delta \.name=shared \.version=1\.0\.0 \.base=\(empty\) \.baseName=shared \.patch= \.tipless=true><\/npm-delta>/u,
    'the lines each wanting reviews changes, a new one\'s whole; the one reviewed there already first, the one another lists after its own')
  assert.match(cards[1], />b#6<[^]*class="team-deps-count">3 deps<[^]*and 3 more versions past those listed</u, 'one whose versions wanting reviews aren\'t listed kept')
  assert.doesNotMatch(cards[1], /<li>/u)
  assert.match(cards[2], />a#1<[^]*class="team-deps-count is-failed">review fails</u)
  assert.equal(cards[2].split('<li>').length - 1, 15, 'all of its own, as many as a list shows whole')
  assert.doesNotMatch(cards[2], /fine@/u, 'nor one passed')
  assert.match(cards[2], /<a class="team-deps-row" href=\/npm\/shared@1\.0\.0\/review [^]*<span class="team-deps-review is-wanted">1\/2<\/span>\s*<span class="team-deps-also">\+1<\/span>/u,
    'the one holding every review made of it lists it, as it was, whoever is shown first: how many reviews it has, whose in its tooltip')
  assert.equal(cards[2].split('aria-expanded').length - 1, 0, 'none of them behind more')
  assert.match(cards[2], /data-tooltip=shared@1\.0\.0 \.tooltipContent=[^]*<span class="compare-tip-label">Review<\/span><span>1 review of 2 required; 1 reviewer in its comments<\/span><\/div>[^]*<span class=team-deps-tip-pull team-deps-tip-here>\[object Object\]a#1<\/span>[^]*<span>kay<\/span>\s*<span>accepts, in a#1’s comments<\/span>/u,
    'its tooltip telling neither a review it lacks nor another listing it')

  // A list apart opened, and closed again.
  view.toggle('org/a#9:others')
  assert.deepEqual(widths(templateText(view.render())), ['column', 'column', 'column', 'column'], 'one whose list is opened a column wide still')
  const expanded = cardsOf(templateText(view.render()))
  assert.match(expanded[3], /aria-expanded=true [^]*href=\/npm\/old@1\.0\.0\/review [^]*and 2 more, not listed</u, 'those its lockfiles locked before, as many as it tells')
  assert.doesNotMatch(expanded.join(''), /team-deps-review[^>]*data-tooltip|>0\/2<\/span>\s*<span class="team-deps-(?:also|lacks)/u, 'no badge with a tooltip of its own, its row\'s telling it; none of no reviews')
  assert.match(expanded[3], /data-tooltip=pat@1\.0\.0 \(patched\) \.tooltipContent=[^]*<span>lee<\/span>\s*<span>accepts, in a#9’s comments<\/span>/u, 'a patched one\'s reviewers in its own comments')
  assert.match(expanded[3], new RegExp(`href=/npm/pat@1\\.0\\.0/review\\?patch=${patch.hash}&repo=7&commit=${'e'.repeat(40)}&path=patches/pat%401\\.0\\.0\\.patch `, 'u'),
    'a patched one reviewed as patched, its patch read of its repository at the commit its lockfiles were read at')
  assert.doesNotMatch(expanded[2] + expanded[3], /team-deps-elsewhere/u, 'nor told reviewed elsewhere')
  view.toggle('org/a#9:others')
  assert.doesNotMatch(cardsOf(templateText(view.render()))[3], /<li>/u)
  assert.doesNotMatch(text, /<h2>a<\/h2>|dependency-review-list/u, 'the other sub-tabs\' apart')

  view.pick('versions')
  const versions = templateText(view.render())
  assert.deepEqual(tabs(versions).map(([label, , on]) => on && label).filter(Boolean), ['Versions'])
  assert.doesNotMatch(versions, /versions to review/u, 'counted by its tab alone')
  assert.equal(versions.split('>shared<').length - 1, 1, 'each once')
  assert.match(versions, /shared[^]*1\/2<\/span>\s*<span class="team-deps-elsewhere">a#1<\/span>\s*<span class="team-deps-also">b#2<\/span>\s*<\/a>/u,
    'as the one listing it tells it; one reviewing it in its comments its blue pill names, the other after, not red: it holds none')
  assert.match(versions, /data-tooltip=shared@1\.0\.0 \.tooltipContent=[^]*<span class=team-deps-tip-pull>\[object Object\]a#1<\/span>\s*<span>adds it, 1\/2<\/span><span class=team-deps-tip-pull>\[object Object\]b#2<\/span>\s*<span>adds it, 0\/2<\/span>[^]*<span>kay<\/span>[^]*<span>cy<\/span>/u,
    'its tooltip naming them all, none marked')
  assert.match(versions, />big-0<[^]*>1\/2<\/span>\s*<span class="team-deps-elsewhere">a#1</u, 'the first adding it too, all its pull requests\' alike')
  assert.doesNotMatch(versions.split('<li>').find(row => row.includes('>big-0<')), /team-deps-also/u, 'nor its adders\' pill, where it names all of them')
  assert.match(versions, /<span class="team-deps-row" data-tooltip=gitdep@1\.0\.0 \.tooltipContent=[^]*<span class="compare-tip-label">From<\/span><span>git\+ssh:\/\/github\.com\/org\/gitdep\.git<\/span><span class="compare-tip-label">Review<\/span><span>From git, which isn’t reviewed<\/span>[^]*<span>adds it, can’t review<\/span>[^]*gitdep[^]*<span class="team-deps-review is-failed">can’t review</u)
  assert.doesNotMatch(versions, /team-deps-pull"/u)

  view.pick('branch')
  const branch = templateText(view.render())
  assert.match(branch, /<h2>a<\/h2>\s*<p class="team-deps-quiet">2 versions unreviewed<\/p>[^]*href=\/npm\/old@1\.0\.0\/review [^]*<span class=team-deps-tip-pull>\[object Object\]a#9<\/span>\s*<span>on the base branch, 1\/2<\/span>[^]*class="team-deps-elsewhere">a#9</u,
    'one a pull request reviews in its comments, which count there alone')
  const patched = branch.split('<li>').find(row => row.includes('>pat<'))
  assert.match(patched, new RegExp(`href=/npm/pat@1\\.0\\.0/review\\?patch=${patch.hash}&repo=7&commit=${'f'.repeat(40)}&path=patches/pat%401\\.0\\.0\\.patch `, 'u'),
    'a patched one reviewed as patched, its patch read at the default branch\'s head')
  assert.match(patched, new RegExp(`<span class="team-deps-patched">patched</span>\\s*<npm-delta \\.name=pat \\.version=1\\.0\\.0 \\.base=\\(empty\\) \\.baseName=pat \\.patch=\\[object Object\\] \\.tipless=true></npm-delta>\\s*<span class="team-deps-elsewhere">a#9</span>`, 'u'),
    'its lines counted as its patch changes it; its reviews of it as patched, those a pull request\'s comments make of the same patch told so')
  assert.match(patched, /<div class="team-deps-tip-name">[^]*?<span>pat@1\.0\.0<\/span><span class="team-deps-tip-patched">patched<\/span><\/div>/u, 'tagged patched')
  assert.match(patched, /<span class="compare-tip-label">Patch<\/span><span><code class="team-deps-tip-hash">a{64}<\/code><\/span><span class="compare-tip-label">Patch file<\/span><span>patches\/pat@1\.0\.0\.patch<\/span>/u,
    'its patch\'s hash and file in its tooltip')
  assert.match(patched, /<span class=team-deps-tip-pull>\[object Object\]a#9<\/span>\s*<span>on the base branch, 1\/2<\/span>[^]*<span>lee<\/span>\s*<span>accepts, in a#9’s comments<\/span>/u,
    'and who reviews the same patch in that pull request\'s comments')
  assert.match(branch, /<h2>b<\/h2>\s*<p class="team-deps-quiet">0 versions unreviewed, 1 lockfile unread<\/p>\s*<p class="team-deps-quiet" role="alert">Unread, so what it locks isn’t checked:\s*<code>web\/bun\.lock<\/code>/u,
    'one wanting none, but whose lockfile is unread')
  assert.doesNotMatch(branch, /<h2>(?:other\/)?c</u, 'one not reviewed, not shown')

  view.pick('reviews')
  const reviews = templateText(view.render())
  assert.match(reviews, /<dependency-review-list \.session=\[object Object\] \.team=team-1><\/dependency-review-list>/u, 'those published to the team')
  assert.doesNotMatch(reviews, /Reading pull requests|team-deps-pull"|team-deps-bar/u)
  assert.equal(state.teamDependenciesTab, 'reviews', 'the sub-tab last picked, which the team\'s Dependencies tab opens again')
  assert.deepEqual(routes.splice(0), ['versions', 'branch', 'reviews'].map(dependencyTab => ['push', { view: 'workspace-dependencies', teamSlug: 'deps', dependencyTab }]),
    'each picked at its address, an entry of its own')
  view.pick('pulls')
  routes.length = 0

  view.open({ preventDefault() {} }, { repo: repo(8, 'org/b'), item: pull(2) })
  assert.deepEqual(opened, [{ repository: { repoId: 8, repo: 'org/b' }, target: { number: 2, preview: { ...pull(2), kind: 'pulls' } } }])
})

test('the pull requests in the order picked, the newest opened first where none is, or the latest updated; versions in theirs whatever is picked', async () => {
  const view = shown([repo(7, 'org/a'), repo(8, 'org/b')])
  const order = text => cardsOf(text).map(nameOf)
  const picked = text => [...text.matchAll(/aria-pressed=true @click=[^]*?>([^<>]+)<\/button>/gu)].map(m => m[1])
  try {
    let text = await read(view)
    assert.deepEqual(order(text), ['b#2', 'b#6', 'a#1', 'a#9'], 'those adding fewest first, as picked')
    assert.match(text, /<div class="team-deps-bar">\s*<span class="bundles-overview-sort" role="group" aria-label="Pull request order"><button type="button" aria-pressed=false @click=[^]*?>Newest<\/button><button type="button" aria-pressed=false @click=[^]*?>Updated<\/button><button type="button" aria-pressed=true @click=[^]*?>Fewest to review<\/button><\/span>\s*<\/div>/u,
      'picked as other orders are, by their buttons, at the end of the line above them, which says nothing')
    const versions = () => { view.pick('versions'); const listed = templateText(view.render()); view.pick('pulls'); return listed }
    const before = versions()
    for (const [sort, expected] of [[undefined, ['b#2', 'a#9', 'a#1', 'b#6']], ['updated', ['b#6', 'a#1', 'a#9', 'b#2']], ['other', ['b#2', 'a#9', 'a#1', 'b#6']]]) {
      state.teamDependenciesSort = sort
      text = templateText(view.render())
      assert.deepEqual(order(text), expected, sort ?? 'none picked')
      assert.deepEqual(picked(text), [sort === 'updated' ? 'Updated' : 'Newest'])
      assert.equal(versions(), before, 'Versions as it was')
    }
    const button = label => templates(view.render()).find(template => template.strings.join('').includes('aria-pressed=') && template.values.includes(label))
    button('Newest').values.find(value => typeof value === 'function')()
    assert.equal(state.teamDependenciesSort, 'newest', 'its button picks it')
    text = templateText(view.render())
    // How a version stands under each is whatever order they are in.
    assert.match(cardsOf(text)[0], />b#2<[^]*class="team-deps-under">a#1</u, 'one holding no review of it dimmed under the one holding one, shown before that one')
    assert.doesNotMatch(cardsOf(text)[2], /is-behind|team-deps-under/u, 'the one holding it listing it')
    state.teamDependenciesSort = 'updated'
    text = templateText(view.render())
    assert.match(cardsOf(text)[3], />b#2<[^]*class="team-deps-under">a#1</u, 'and shown after it')
    assert.doesNotMatch(cardsOf(text).slice(0, 3).join(''), /is-behind|team-deps-under/u)
    routes.length = 0
  } finally { state.teamDependenciesSort = 'fewest' }
})

test('a team none of whose repositories reviews its dependencies for its reader says so, one they read only some of among them; one read failing says it', async t => {
  state.managedSession = { id: 'other', role: 'triage' }
  const none = shown([repo(9, 'org/c'), repo(11, 'org/part')])
  const noneText = await read(none)
  assert.match(noneText, /None of this team’s repositories reviews its dependencies for you\./u)
  assert.deepEqual(tabs(noneText).map(([label]) => label), ['Pull requests', 'Versions', 'Reviews'], 'no default branch to show, nor its sub-tab')
  const failing = shown([repo(10, 'org/gone')])
  const failed = await read(failing)
  assert.match(failed, /role="alert">gone: It isn’t there\.</u, 'named without its owner, the only one')
  assert.match(failed, /<div class="team-deps-bar">\s*<p class="team-deps-quiet" data-tooltip=[^]*? role="alert">gone: It isn’t there\.<\/p>\s*<\/div>/u,
    'in the line above the lists, whole in its tooltip')
  // Not all of one's open pull requests read: those read shown, why the rest weren't said there too, in place of their being more than are read.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const partly = shown([repo(13, 'org/m')])
  const partial = await read(partly)
  assert.match(partial, /role="alert">m: Not all its open pull requests were read\. GitHub failed to answer\. Try again shortly\.</u)
  assert.match(partial, />m#20<[^]*>late</u, 'those read, with their versions')
  assert.doesNotMatch(partial, /updated latest are checked/u)
  const before = asked.teams.length
  t.mock.timers.tick(31_000)
  await read(partly)
  assert.equal(asked.teams.length, before + 1, 'asked for again as one failing is, sooner than one read whole')
  assert.doesNotMatch(failed, /workspace-content-empty/u, 'nothing told of what it couldn’t read')
})

test('pull requests and repositories named with their owners where those reviewed have more than one; a sub-tab its address names kept while read, the first in its place where it isn’t shown', async () => {
  state.teamDependenciesTab = 'versions'
  const owners = await read(shown([repo(7, 'org/a'), repo(8, 'kin/b'), repo(10, 'kin/gone')]))
  assert.match(owners, /shared[^]*class="team-deps-elsewhere">org\/a#1<\/span>\s*<span class="team-deps-also">kin\/b#2<\/span>/u)
  assert.match(owners, /role="alert">kin\/gone: It isn’t there\.</u)
  state.teamDependenciesTab = 'branch'
  const branch = await read(shown([repo(7, 'org/a'), repo(8, 'kin/b')]))
  assert.match(branch, /<h2>org\/a<\/h2>[^]*<h2>kin\/b<\/h2>/u)

  routes.length = 0
  const view = shown([repo(12, 'org/new')])
  const reading = templateText(view.render())
  assert.deepEqual(tabs(reading).find(([, , on]) => on), ['Default branch', null, true], 'the default branch\'s while its repositories are read')
  view.updated()
  assert.deepEqual(routes, [])
  const text = await read(view)
  assert.deepEqual(tabs(text).map(([label, , on]) => [label, on]), [['Pull requests', true], ['Versions', false], ['Reviews', false]])
  view.updated()
  assert.deepEqual(routes, [['replace', { view: 'workspace-dependencies', teamSlug: 'deps', dependencyTab: 'pulls' }]], 'its address the first\'s, replacing its own')
  assert.equal(state.teamDependenciesTab, 'pulls')
})

test('a read the server\'s time cut short asks again for the repositories it left alone, those told held', async () => {
  state.managedSession = { id: 'resume', role: 'triage' }
  state.teamDependenciesTab = 'pulls'
  asked.teams.length = 0
  timeUp = new Set([8])
  const view = shown([repo(7, 'org/a'), repo(8, 'org/b')])
  const text = await read(view)
  assert.deepEqual(asked.teams, [['team-1', null], ['team-1', [8]]], 'the one left asked for again, alone')
  assert.deepEqual(cardsOf(text).map(card => />([ab]#\d+)</u.exec(card)?.[1]), ['b#2', 'b#6', 'a#1', 'a#9'], 'all told as one read tells them')
  assert.deepEqual(asked.dependencies, [], 'none asked alone')
})

test('a team not held shown first as the server kept it of its last read, however old, said so, while it is read again; its pull requests asked of alone no more meanwhile, nor anything kept asked for again', async () => {
  state.managedSession = { id: 'kept', role: 'triage' }
  state.teamDependenciesTab = 'pulls'
  for (const list of [asked.teams, asked.kept, asked.dependencies]) list.length = 0
  const at = Date.now() - 3 * 60 * 60_000
  // Repository 7 as read then: its pull request 1 alone, awaiting a build of Stasis's.
  const awaiting = { number: 1, ...dependencies['7#1'], lockfiles: [...dependencies['7#1'].lockfiles, { paths: ['stasis.config.json'], error: 'stasis-pending' }] }
  keptLines.set(7, { repoId: 7, kept: at, branch: branches[7], pulls: { items: [pull(1)], more: false }, dependencies: new Map([[1, awaiting]]) })
  const { promise, resolve } = Promise.withResolvers()
  freshAfter = promise
  timeUp = new Set([8])
  const view = shown([repo(7, 'org/a'), repo(8, 'org/b')])
  const text = await read(view)
  assert.deepEqual(asked.kept, [true], 'what the server kept asked for, none held')
  assert.match(text, /<div class="team-deps-bar">\s*<p class="team-deps-quiet" role="status" data-tooltip=[^>]+>Shown as read 3 hours ago;\s+reading pull requests again…<\/p>/u,
    'said so, in place of its reading')
  assert.doesNotMatch(text, /Reading pull requests…|team-deps-building/u)
  assert.deepEqual(cardsOf(text).map(nameOf), ['a#1'], 'its pull requests as kept')
  assert.equal(heldPullDependencies(7, 1, true).kept, at, 'their dependencies held as kept, already old, for a popup to read afresh')
  assert.deepEqual(asked.dependencies, [], 'none asked alone, awaiting a build or not, as the read tells it anew')
  resolve()
  freshAfter = null
  const fresh = await read(view)
  assert.doesNotMatch(fresh, /Shown as read/u)
  assert.deepEqual(cardsOf(fresh).map(nameOf), ['b#2', 'b#6', 'a#1', 'a#9'], 'all as read anew')
  assert.equal(heldPullDependencies(7, 1, true).kept, undefined)
  assert.deepEqual(asked.kept, [true, false], 'the one its time left asked for again, nothing kept')
  assert.deepEqual(asked.dependencies, [])
  globalThis.dispatchEvent(new Event('dependency-review-changed'))
  assert.match(templateText(view.render()), /role="status">Reading pull requests…/u)
  assert.deepEqual(asked.kept, [true, false, false], 'nothing kept asked for once a review is set anew')
  await read(view)
  keptLines.clear()
})

test('a team\'s grown old shown as it was while it is read again; all read anew once a review is set anew', async t => {
  state.managedSession = { id: 'stale', role: 'triage' }
  asked.teams.length = 0
  const view = shown([repo(7, 'org/a')])
  await read(view)
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 2 * 60_000 + 1 })
  const refreshing = templateText(view.render())
  assert.deepEqual(asked.teams, [['team-1', null], ['team-1', null]], 'asked again once old')
  assert.match(refreshing, />a#1</u, 'its pull requests shown meanwhile')
  assert.doesNotMatch(refreshing, /Reading pull requests/u)
  await read(view)
  t.mock.timers.reset()
  globalThis.dispatchEvent(new Event('dependency-review-changed'))
  assert.match(templateText(view.render()), /role="status">Reading pull requests…/u, 'a review set anew, read anew')
  assert.equal(asked.teams.length, 3)
  await read(view)
  assert.deepEqual(asked.dependencies, [])
})

test('a team\'s read stopped once no tab shows it, its tab left or showing another team; read again once shown', async () => {
  state.managedSession = { id: 'left', role: 'triage' }
  state.teamDependenciesTab = 'pulls'
  asked.teams.length = 0
  const view = shown([repo(7, 'org/a'), repo(8, 'org/b')])
  const connected = value => Object.defineProperty(view, 'isConnected', { value, configurable: true })
  connected(true)
  view.render()
  await setImmediate()
  connected(false)
  view.disconnectedCallback()
  await settle()
  assert.ok(reads.at(-1).aborted, 'its tab left, stopped')
  connected(true)
  assert.match(await read(view), />a#1</u, 'shown again, read again')
  assert.deepEqual(asked.teams, [['team-1', null], ['team-1', null]])
  assert.ok(!reads.at(-1).aborted)

  // Another team's shown: the first stopped, the repositories it held read for the other.
  state.managedSession = { id: 'switched', role: 'triage' }
  asked.teams.length = 0
  view.render()
  await setImmediate()
  view.team = 'team-2'
  const text = await read(view)
  assert.ok(reads.at(-2).aborted, 'the first team\'s stopped')
  assert.deepEqual(asked.teams, [['team-1', null], ['team-2', null]])
  assert.match(text, />a#1</u)
  connected(false)
  view.disconnectedCallback()
})

test('a version pull requests add patched alike links to its review as patched by the first told its patch\'s file, read at its commit', async () => {
  const hash = 'b'.repeat(64), named = { hash, path: 'patches/twice@1.0.0.patch' }
  TEAM.push(13)
  branches[13] = { cut: false, review: { ...terms, unreviewed: 0 }, lockfiles: [dir()] }
  pulls[13] = { items: [pull(1), pull(2)], more: false }
  // The first, adding fewest, is told no file of its patch.
  dependencies['13#1'] = { cut: false, head: '1'.repeat(40), review: terms, lockfiles: [dir({ added: [wants('twice', { patch: { hash } })] })] }
  dependencies['13#2'] = { cut: false, head: '2'.repeat(40), review: terms, lockfiles: [dir({ added: [wants('twice', { patch: named }), wants('extra')] })] }
  Object.assign(state, { teamDependenciesTab: 'versions', teamDependenciesSort: 'fewest' })
  const text = await read(shown([repo(13, 'org/twice')]))
  const row = text.split('<li>').find(one => one.includes('>twice<'))
  assert.match(row, new RegExp(`href=/npm/twice@1\\.0\\.0/review\\?patch=${hash}&repo=13&commit=${'2'.repeat(40)}&path=patches/twice%401\\.0\\.0\\.patch `, 'u'))
  assert.match(row, /class="team-deps-also">twice#1 \+1<\/span>/u, 'told under the first adding it still')
  state.teamDependenciesTab = 'pulls'
})

test('a version several pull requests add: listed under one of those reviewing it alike, that with the fewest reviews left, dimmed under the rest; red under those holding reviews but lacking one made in another\'s comments; dimmed under one holding none where another holds some; those adding only versions others list apart, a line each', async () => {
  // Reviewers of a version, each passing it: in its pull request's comments, or published to the team.
  const by = (...logins) => ({ reviews: logins.length, reviewers: logins.map(login => ({ login, status: 'accept', passes: true, comment: true })), commented: logins.length })
  const three = { ...terms, required: 3 }
  const adds = (...added) => ({ cut: false, review: three, lockfiles: [dir({ added })] })
  TEAM.push(14)
  branches[14] = { cut: false, review: { ...three, unreviewed: 0 }, lockfiles: [dir()] }
  pulls[14] = { items: Array.from({ length: 15 }, (_, at) => pull(at + 1)), more: false }
  Object.assign(dependencies, {
    // Reviewed alike in three: the two adding it alone leave as many reviews, the newer listing it, the other set apart; the one adding more tells it under that one.
    // The reader's reviews to copy of both, the one others list and its own: copied still.
    '14#1': { ...adds(wants('alike', by('ann')), wants('solo')), formatted: 'Reviewed alike, solo', formattedVersions: [{ name: 'alike', version: '1.0.0' }, { name: 'solo', version: '1.0.0' }] },
    // Its lockfiles lock another version wanting reviews, which no other lists.
    // The reader's review to copy of the one others list alone: none to copy, as it is reviewed under that one.
    '14#2': { cut: false, review: { ...three, unreviewed: 1 }, formatted: 'Reviewed alike', formattedVersions: [{ name: 'alike', version: '1.0.0' }],
      lockfiles: [dir({ added: [wants('alike', by('ann'))], unreviewed: [wants('before')] })] },
    // The one listing it, the reader's review of it to copy there.
    '14#3': { ...adds(wants('alike', by('ann'))), formatted: 'Reviewed alike', formattedVersions: [{ name: 'alike', version: '1.0.0' }] },
    // One holds a review the other lacks, which holds one too: the one lacking it red, the other as it was. The review lacked is the reader's.
    '14#4': adds(wants('part', by('ann'))),
    '14#5': adds(wants('part', by('ann', 'bo'))),
    // Each holds a review the other lacks: both red.
    '14#6': adds(wants('differ', by('ann'))),
    '14#7': adds(wants('differ', by('bo'))),
    // The same reviewer, published to the team in one, in the other's comments, her login cased otherwise: alike.
    '14#8': adds(wants('cased', { reviews: 1, reviewers: [{ login: 'Ann', status: 'accept', passes: true }] })),
    '14#9': adds(wants('cased', by('ann'))),
    // Two hold no review of it, a third one: those holding none never red, but unreviewed, dimmed under the one holding one.
    '14#10': adds(wants('none')),
    '14#11': adds(wants('none', by('ann'))),
    // Its reviews to copy told, as kept before, without the versions they are of: copied still.
    '14#12': { ...adds(wants('none')), formatted: 'Reviewed none' },
    // One holding no review of what the two above differ on: under the first of them, as none holds every review.
    '14#13': adds(wants('differ')),
    // One adding a version with a review in its comments, one published to the team not counting of it there, as compared with a version it doesn't replace;
    // and one stacked on it, which but locks the version, that review counting there: the first lacks nothing, as none of it is another's comments'.
    '14#14': adds(wants('stacked', { reviews: 1, commented: 1, reviewers: [{ login: 'dee', status: 'accept' }, { login: 'ann', status: 'accept', passes: true, comment: true }] })),
    '14#15': { cut: false, review: { ...three, unreviewed: 1 }, lockfiles: [dir({ unreviewed: [wants('stacked', { reviews: 1, reviewers: [{ login: 'dee', status: 'accept', passes: true }] })] })] },
  })
  state.managedSession = { id: 'stood', role: 'triage', login: 'Bo' }
  Object.assign(state, { teamDependenciesTab: 'pulls', teamDependenciesSort: 'newest' })
  const view = shown([repo(14, 'org/m')])
  try {
    const text = await read(view)
    assert.deepEqual(tabs(text).slice(0, 2), [['Pull requests', '15', true], ['Versions', '7', false]], 'counted with the rest')
    const main = ['m#15', 'm#14', 'm#11', 'm#9', 'm#7', 'm#6', 'm#5', 'm#4', 'm#3', 'm#1']
    assert.deepEqual(cardsOf(text).map(nameOf), main, 'those listing a version, or lacking a review of one, in the order picked')
    const card = number => cardsOf(text).find(one => nameOf(one) === `m#${number}`)
    const rows = one => one.split('<li>').slice(1)

    // Reviewed alike: one lists it, the rest tell it under that one.
    assert.match(card(3), /<ul class="team-deps-versions"><li><a class="team-deps-row" href=\/npm\/alike@[^]*1\/3<\/span>\s*<span class="team-deps-also">\+2<\/span>/u,
      'listed under one of those leaving fewest reviews, the first of them')
    assert.doesNotMatch(card(3), /is-same|team-deps-under|is-behind/u)
    assert.match(card(3), /<a class="team-deps-together" [^]*?><span class="team-deps-count">1 dep<\/span><\/a>/u, 'how many in its link to review them, one too')
    assert.match(card(1), /class="team-deps-count">2 deps<[^]*<ul class="team-deps-versions"><li><a class="team-deps-row" href=\/npm\/solo@[^]*<\/ul>\s*<ul class="team-deps-versions is-same"><li><a class="team-deps-row" href=\/npm\/alike@[^]*<span class="team-deps-under">m#3<\/span>\s*<span class="team-deps-also">\+1<\/span>/u,
      'dimmed after its own under one leaving more, naming the one listing it, not besides')
    assert.match(card(1), /data-tooltip=alike@1\.0\.0 \.tooltipContent=[^]*<span class="compare-tip-label">Listed<\/span><span>under m#3<\/span>/u, 'told so in its tooltip')
    assert.equal(rows(card(1)).length, 2)

    // One a subset of the other, holding a review itself: the smaller red, the fuller as it was.
    assert.match(card(4), /<a class="team-deps-row is-behind" href=\/npm\/part@[^]*<span class="compare-tip-label">Lacks<\/span><span>your review in m#5<\/span>[^]*1\/3<\/span>\s*<span class="team-deps-also">\+1<\/span>/u,
      'its tooltip telling whose it lacks, the reader\'s as theirs, and where')
    assert.match(card(5), /<a class="team-deps-row" href=\/npm\/part@[^]*2\/3<\/span>\s*<span class="team-deps-also">\+1<\/span>/u)
    assert.doesNotMatch(card(5), /is-behind|compare-tip-label">Lacks|is-same/u)

    // Neither a subset of the other: both red.
    assert.match(card(6), /<a class="team-deps-row is-behind" href=\/npm\/differ@[^]*<span class="compare-tip-label">Lacks<\/span><span>your review in m#7<\/span>[^]*1\/3<\/span>\s*<span class="team-deps-also">\+2<\/span>/u)
    assert.match(card(7), /<a class="team-deps-row is-behind" href=\/npm\/differ@[^]*<span class="compare-tip-label">Lacks<\/span><span>ann’s review in m#6<\/span>[^]*1\/3<\/span>\s*<span class="team-deps-also">\+2<\/span>/u)
    assert.doesNotMatch(cardsOf(text).join(''), /team-deps-lacks/u, 'what each lacks in its tooltip alone')
    assert.match(text, /<p class="team-deps-quiet team-deps-key">3 versions lack reviews made elsewhere<\/p>/u, 'each counted in the line above them')

    // A review published to the team, counting where a pull request but locks the version and not where one adds it: not lacked there, as it is no comment's.
    assert.match(card(14), /<ul class="team-deps-versions"><li><a class="team-deps-row" href=\/npm\/stacked@[^]*<span class=team-deps-tip-pull>\[object Object\]m#15<\/span>\s*<span>on the base branch, 1\/3<\/span>[^]*1\/3<\/span>\s*<\/a>/u)
    assert.doesNotMatch(card(14), /is-behind|compare-tip-label">Lacks|is-same/u)

    // One holding no review of it: never red, but dimmed under the one holding one, which lists it.
    assert.match(card(11), /<ul class="team-deps-versions"><li><a class="team-deps-row" href=\/npm\/none@[^]*1\/3<\/span>\s*<span class="team-deps-also">\+2<\/span>/u)
    assert.doesNotMatch(card(11), /is-behind|is-same/u)

    // Those adding only versions others list: apart, after the rest, a line each.
    assert.match(text, /<\/ol>\s*<section class="team-deps-covered" aria-label="Pull requests adding only versions listed above">\s*<button type="button" class="team-deps-more" aria-expanded=true [^]*?<\/svg>5 more\s+add only versions listed above<\/button>/u)
    const apart = apartOf(text)
    const aside = ['m#13', 'm#12', 'm#10', 'm#8', 'm#2']
    assert.deepEqual(apart.map(nameOf), aside, 'in the order picked')
    assert.match(apart[4], /<button type="button" class="team-deps-fold" aria-expanded=false aria-label=m#2’s versions\s[^]*>m#2<[^]*>Pull 2<\/span>\s*<span class="team-deps-count is-wanted">1 other unreviewed<\/span>\s*<span class="team-deps-under">m#3<\/span>\s*<\/a>(?:<a class="team-deps-together"[^]*?<\/a>)?<\/div>/u,
      'its head alone, naming the one listing its versions; and how many other versions its lockfiles lock want reviews, which none else lists')
    assert.doesNotMatch(apart[4], /dependency-review-copy/u, 'the reader\'s review to copy, of one the other lists alone, not offered')
    assert.match(apart[1], /<\/a><dependency-review-copy \.text=Reviewed none /u, 'one told without the versions it copies offered still')
    assert.match(card(1), /<\/a><dependency-review-copy \.text=Reviewed alike, solo /u, 'one copying its own too offered')
    assert.match(card(3), /<\/a><dependency-review-copy \.text=Reviewed alike /u, 'offered by the one listing it')
    assert.match(apart[3], /<span class="team-deps-under">m#9<\/span>/u, 'one reviewed by the same reviewer, her login cased otherwise, alike')
    assert.match(apart[1] + apart[2], /<span class="team-deps-under">m#11<\/span>[^]*<span class="team-deps-under">m#11<\/span>/u, 'each holding no review under the one holding one')
    assert.match(apart[0], /<span class="team-deps-under">m#7<\/span>/u, 'one holding none of what two differ on under the first of them')
    assert.doesNotMatch(apart.join(''), /<li>|is-behind/u, 'none of their versions listed till asked for, none red')
    assert.doesNotMatch(apart[3].split('</a>')[0], /team-deps-count/u, 'nothing told of one whose lockfiles lock no others')
    assert.match(card(9), /<a class="team-deps-row" href=\/npm\/cased@/u)

    view.toggle('org/m#2:covered')
    const unfolded = apartOf(templateText(view.render()))
    assert.match(unfolded[4], /aria-expanded=true [^]*<ul class="team-deps-versions is-same"><li><a class="team-deps-row" href=\/npm\/alike@[^]*<span class="team-deps-under">m#3<\/span>[^]*<\/svg>1 on the base branch<\/button>/u,
      'its versions once opened, dimmed, and those others to open under them')
    assert.doesNotMatch(unfolded.slice(0, 4).join(''), /<li>/u, 'the others as they were')
    view.toggle('covered')
    const hidden = templateText(view.render())
    assert.deepEqual(apartOf(hidden), [], 'all of them hidden once asked')
    assert.match(hidden, /class="team-deps-more" aria-expanded=false [^]*?<\/svg>5 more\s+add only versions listed above<\/button>\s*<\/section>/u)
    assert.equal(cardsOf(hidden).length, 10)

    // Whatever order is picked, each stands as it did.
    state.teamDependenciesSort = 'fewest'
    const fewest = templateText(view.render())
    assert.deepEqual(cardsOf(fewest).map(nameOf), [...main.slice(1), 'm#15'], 'the one holding none of its own last')
    view.toggle('covered')
    assert.deepEqual(apartOf(templateText(view.render())).map(nameOf), aside)

    view.pick('versions')
    const versions = templateText(view.render())
    const version = name => versions.split('<li>').find(one => one.includes(`>${name}<`))
    assert.match(version('alike'), /1\/3<\/span>\s*<span class="team-deps-elsewhere">m#1 \+2<\/span>\s*<\/a>/u, 'one reviewed alike once, none of those adding it red')
    assert.match(version('part'), /2\/3<\/span>\s*<span class="team-deps-lacks">m#4<\/span>\s*<span class="team-deps-elsewhere">m#5<\/span>/u,
      'as the one holding every review of it tells it, the one lacking them red')
    assert.match(version('differ'), /1\/3<\/span>\s*<span class="team-deps-lacks">m#7 \+1<\/span>\s*<span class="team-deps-also">m#13<\/span>\s*<\/a>/u,
      'each lacking another\'s review red, none listing it: told as one holding most does; the one holding none after, not red')
    assert.doesNotMatch(version('differ'), /team-deps-elsewhere/u)
    assert.match(version('none'), /1\/3<\/span>\s*<span class="team-deps-elsewhere">m#11<\/span>\s*<span class="team-deps-also">m#12 \+1<\/span>/u,
      'as the one listing it tells it; those holding none after it, not red')
    assert.doesNotMatch(version('none'), /team-deps-lacks/u)
  } finally {
    Object.assign(state, { teamDependenciesTab: 'pulls', teamDependenciesSort: 'fewest' })
    routes.length = 0
  }
})

test('a pull request awaiting a build of Stasis\'s is asked again alone, its repository not read again for it; one whose default branch awaits it is read again sooner; none said to want nothing meanwhile', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  // Its head's build made, its merge base's still to be.
  const waiting = { paths: ['stasis.config.json'], builds: [{ commit: 'a'.repeat(40), built: true }, { commit: 'b'.repeat(40), built: false }], error: 'stasis-pending' }
  const none = { ...terms, toReview: 0, unreviewed: 0, unsupported: 0 }
  // How far Stasis is told: its mark, a bar, and how many builds of how many are made.
  const progress = (done, total) => new RegExp(String.raw`<p class="team-deps-quiet team-deps-building" role="status" data-tooltip=Stasis is working out what their stasis\.config\.json entries reach: ${done} of ${total} builds made\.><img class="team-deps-stasis" src="\./stasis\.svg" alt="Stasis">\s*` +
    String.raw`<span class="team-deps-progress" role="progressbar" aria-label="Stasis builds made" aria-valuemin="0" aria-valuemax=${total} aria-valuenow=${done}>[^]*?<span class="team-deps-progress-n">${done}/${total}</span></p>`, 'u')
  TEAM.push(21, 22)
  branches[21] = { cut: false, review: none, lockfiles: [dir()] }
  pulls[21] = { items: [pull(1)], more: false }
  dependencies['21#1'] = { cut: false, review: none, lockfiles: [waiting] }
  Object.assign(state, { teamDependenciesTab: 'pulls', teamDependenciesSort: 'fewest' })
  asked.teams.length = asked.dependencies.length = 0
  const view = shown([repo(21, 'org/built')])
  const text = await read(view)
  assert.match(text, progress(1, 2), 'one made already counted made')
  assert.doesNotMatch(text, /Stasis is still working out/u)
  assert.doesNotMatch(text, /No open pull request/u, 'nothing known to want none till it is built')
  t.mock.timers.tick(30_000)
  await read(view)
  assert.deepEqual([asked.teams, asked.dependencies.map(([repoId, number]) => [repoId, number])], [[['team-1', null]], [[21, 1]]], 'the pull request asked again alone, its repository read once')

  // Its default branch awaiting one: its repository read again, 30 s on.
  branches[22] = { cut: false, review: none, lockfiles: [dir(), waiting] }
  pulls[22] = { items: [], more: false }
  asked.teams.length = 0
  const branch = shown([repo(22, 'org/building')])
  state.teamDependenciesTab = 'branch'
  assert.match(await read(branch), progress(1, 2))
  t.mock.timers.tick(15_000)
  await read(branch)
  assert.equal(asked.teams.length, 1, 'not yet')
  t.mock.timers.tick(15_000)
  await read(branch)
  assert.equal(asked.teams.length, 2)
  state.teamDependenciesTab = 'pulls'
})

test('a version its lockfile alone asks for, the stasis.config.json beside it reaching it not, is marked in each list, every other row as it was; a lockfile\'s are listed while Stasis builds, marked once it has; those reviewed already first, those marked last', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  // The default branch's head, made, the merge base of a pull request still waiting on its own head's.
  const [made, waited] = ['c'.repeat(40), 'd'.repeat(40)]
  const stasis = more => dir({ paths: ['stasis.config.json'], ...more })
  const lone = name => wants(name, { unreached: true })
  const waiting = { paths: ['stasis.config.json'], builds: [{ commit: waited, built: false }, { commit: made, built: true }], error: 'stasis-pending' }
  TEAM.push(23, 24)
  // 23 holds to its lockfile and the stasis.config.json beside it; 24 to its lockfile alone.
  branches[23] = { cut: false, review: { ...terms, unreviewed: 2 }, lockfiles: [dir({ unreviewed: [lone('devtool'), wants('bundled')] }),
    stasis({ unreviewed: [wants('bundled')], builds: [{ commit: made, built: true }] })] }
  pulls[23] = { items: [pull(1), pull(2)], more: false }
  dependencies['23#1'] = { cut: false, review: terms, lockfiles: [dir({ added: [lone('only-pm'), wants('by-both'), lone('mixed'), wants('tooling', { unreached: true, reviews: 1 })] }),
    stasis({ added: [wants('by-both'), wants('only-stasis', { reviews: 1 })] })] }
  dependencies['23#2'] = { cut: false, review: terms, lockfiles: [dir({ added: [wants('early')] }), waiting] }
  branches[24] = { cut: false, review: { ...terms, unreviewed: 0 }, lockfiles: [dir()] }
  pulls[24] = { items: [pull(1)], more: false }
  dependencies['24#1'] = { cut: false, review: terms, lockfiles: [dir({ added: [wants('mixed'), wants('plain')] })] }
  Object.assign(state, { teamDependenciesTab: 'pulls', teamDependenciesSort: 'fewest' })
  asked.teams.length = asked.dependencies.length = 0
  // Each row's version, and whether it is marked.
  const rows = text => text.split('<li>').slice(1).map(row => [row.match(/data-tooltip=([^@]+)@/u)[1], row.includes('class="team-deps-unreached"')])
  const cards = text => new Map(cardsOf(text).map(card => [nameOf(card), rows(card)]))
  try {
    const view = shown([repo(23, 'org/both'), repo(24, 'org/plain')])
    const text = await read(view)
    assert.deepEqual(cards(text), new Map([['plain#1', [['mixed', false], ['plain', false]]], ['both#2', [['early', false]]],
      ['both#1', [['only-stasis', false], ['by-both', false], ['tooling', true], ['only-pm', true], ['mixed', true]]]]),
    'its lockfile\'s alone marked; one Stasis reaches, alone or with it, and one of a lockfile with none beside it, not; one still built, listed unmarked. ' +
    'Those reviewed there already first, those marked last, a reviewed one first among them')
    assert.deepEqual(rows(cardsOf(text).find(card => nameOf(card) === 'both#1').split('team-deps-versions is-same')[1]), [['mixed', true]], 'above the one another lists, dimmed, which comes after all')
    assert.match(text, /<span class="team-deps-progress-n">1\/2<\/span>/u, 'each build once, one both the default branch and a pull request read')
    assert.doesNotMatch(text, /review fails/u, 'one awaiting it fails nothing')
    const marked = text.split('<li>').find(row => row.includes('data-tooltip=only-pm@'))
    assert.match(marked, /<span class="team-deps-unreached" role="img" aria-label=Needed by only lockfile, not stasis\.config\.json>!<\/span>/u, 'an exclamation mark, named')
    assert.match(marked, /<span class="compare-tip-label">Needed by<\/span><span>only lockfile, not stasis\.config\.json<\/span>/u, 'and said in its tooltip')
    assert.doesNotMatch(text.split('<li>').find(row => row.includes('data-tooltip=by-both@')), /compare-tip-label">Needed by</u)

    view.pick('versions')
    assert.deepEqual(rows(templateText(view.render())), [['only-stasis', false], ['early', false], ['mixed', false], ['plain', false], ['by-both', false], ['tooling', true], ['only-pm', true]],
      'each once, in that order too: not marked where another pull request\'s lockfile asks for it too')
    view.pick('branch')
    assert.deepEqual(rows(templateText(view.render())), [['bundled', false], ['devtool', true]], 'its default branch\'s too')
    view.pick('pulls')

    // Built: asked again alone, its rows marked as it tells them, the rest as they were.
    answers.set('23#2', { number: 2, cut: false, review: terms, lockfiles: [dir({ added: [lone('early'), wants('late')] }), stasis({ added: [wants('late')] })] })
    t.mock.timers.tick(30_000)
    const built = await read(view)
    assert.deepEqual(asked.dependencies.map(([repoId, number]) => [repoId, number]), [[23, 2]])
    assert.deepEqual([cards(built).get('both#2'), cards(built).get('both#1')], [[['late', false], ['early', true]], cards(text).get('both#1')])
    assert.doesNotMatch(built, /Stasis is still working/u)
    assert.deepEqual(asked.teams, [['team-1', null]], 'its repositories not read again for it')
  } finally {
    answers.clear()
    routes.length = 0
    Object.assign(state, { teamDependenciesTab: 'pulls', teamDependenciesSort: 'fewest' })
  }
})

// Every version's row of every card of `text`, those set apart too: its card, whether its list is the dimmed one, the pull request it names, and whether it is red.
const rowsOf = text => [...cardsOf(text), ...apartOf(text)].flatMap(card => card.split('<ul class="team-deps-versions').slice(1).map(part => part.split('</ul>')[0])
  .flatMap(list => list.split('<li>').slice(1).map(row => ({ card: nameOf(card), same: list.startsWith(' is-same"'), version: /href=\/npm\/(v\d)@/u.exec(row)[1],
    under: /class="team-deps-under">([^<]+)</u.exec(row)?.[1], red: row.includes('team-deps-row is-behind') }))))

test('however reviews fall across the pull requests adding a version, some pull request lists it, plain or red; one dimming it names a pull request listing it', async () => {
  TEAM.push(15)
  branches[15] = { cut: false, review: { ...terms, required: 4, unreviewed: 0 }, lockfiles: [dir()] }
  let seed = 11
  const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648 }
  // In its comments mostly, else published to the team, which counts in some pull requests and not others.
  const stance = login => {
    const where = random() < 0.7 ? { comment: true } : {}
    return random() < 0.15 ? { login, status: 'reject', ...where } : { login, status: 'accept', ...where.comment || random() < 0.6 ? { passes: true } : {}, ...where }
  }
  Object.assign(state, { teamDependenciesTab: 'pulls', teamDependenciesSort: 'newest' })
  // How many rows were dimmed, and red, over all of them: each some, lest none be tried.
  const seen = { dimmed: 0, red: 0 }
  try {
    for (let round = 0; round < 40; round++) {
      const count = 2 + Math.floor(random() * 6), wanted = new Set()
      pulls[15] = { items: Array.from({ length: count }, (_, at) => pull(at + 1)), more: false }
      for (let number = 1; number <= count; number++) {
        // Each of a few versions, by any of three reviewers, more wanted than they are: every one wants reviews.
        const added = ['v0', 'v1', 'v2', 'v3'].filter(() => random() < 0.6).map(name => {
          const reviewers = ['ann', 'bo', 'cy'].filter(() => random() < 0.35).map(stance)
          wanted.add(name)
          return wants(name, { reviews: reviewers.filter(one => one.passes).length, ...reviewers.some(one => one.status === 'reject') ? { rejected: true } : {}, ...reviewers.length > 0 ? { reviewers } : {} })
        })
        dependencies[`15#${number}`] = { cut: false, review: { ...terms, required: 4 }, lockfiles: [dir({ added })] }
      }
      state.managedSession = { id: `falls-${round}`, role: 'triage' }
      const view = shown([repo(15, 'org/p')])
      await read(view)
      // Those set apart opened, their versions told.
      for (let number = 1; number <= count; number++) view.toggle(`org/p#${number}:covered`)
      const text = templateText(view.render())
      // Each card's versions: those it lists, plain or red, and those it dims, by the pull request each names.
      const dimmed = []
      const listed = new Map()
      for (const row of rowsOf(text)) {
        assert.equal(row.same, row.under !== undefined, 'dimmed where it names another, and there alone')
        if (row.under) dimmed.push([row.card, row.version, row.under])
        else listed.set(row.version, [...listed.get(row.version) ?? [], row.card])
        if (row.red) seen.red++
      }
      for (const version of wanted) assert.ok(listed.has(version), `round ${round}: ${version} listed by some pull request`)
      for (const [card, version, under] of dimmed) {
        assert.ok(listed.get(version).includes(under), `round ${round}: ${card} dims ${version} under ${under}, which lists it`)
        assert.ok(!listed.get(version).includes(card), `round ${round}: ${card} doesn't list ${version} too`)
      }
      seen.dimmed += dimmed.length
    }
    assert.ok(seen.dimmed > 40 && seen.red > 10, `tried: ${seen.dimmed} dimmed, ${seen.red} red`)
  } finally {
    Object.assign(state, { teamDependenciesTab: 'pulls', teamDependenciesSort: 'fewest' })
    routes.length = 0
  }
})

test('where the host names bases, a row reviews its version against the one it names, of its package or another, its lines counted against it; whole where it names none', async () => {
  const { versionRow } = await import('../ui/view/team-dependencies.js')
  const review = { required: 1, canReview: true, reviewedBases: true }
  const row = (pkg, more = review) => templateText(versionRow({ source: 'registry', version: '3.0.0', reviews: 0, ...pkg }, more, { added: true }))
  assert.match(row({ name: 'ms', base: { name: 'ms', version: '2.0.0' } }), /href=\/npm\/ms@3\.0\.0\/review\/ms@2\.0\.0 [^]*<npm-delta \.name=ms \.version=3\.0\.0 \.base=2\.0\.0 \.baseName=ms \.patch= \.tipless=true>/u,
    'with no tooltip of its own')
  // The lines a row's tooltip tells (npm-delta.js npmDeltaTip): those its row shows.
  const told = (...args) => templates(versionRow(...args)).find(template => template.strings.join('').includes('<npm-delta-tip')).values[0]
  assert.deepEqual(told({ source: 'registry', name: 'ms', version: '3.0.0', reviews: 0, base: { name: 'ms', version: '2.0.0' } }, review),
    { name: 'ms', version: '3.0.0', base: '2.0.0', baseName: 'ms', patch: null }, 'told in its row\'s tooltip')
  const forked = row({ name: '@fork/ms', base: { name: 'ms', version: '2.1.3' } })
  assert.match(forked, /href=\/npm\/@fork\/ms@3\.0\.0\/review\/ms@2\.1\.3 /u)
  assert.match(forked, /<npm-delta \.name=@fork\/ms \.version=3\.0\.0 \.base=2\.1\.3 \.baseName=ms \.patch= \.tipless=true>/u, 'its lines counted against another package\'s too')
  const forkPatch = { hash: 'a'.repeat(64), path: 'patches/@fork__ms@3.0.0.patch' }
  assert.match(templateText(versionRow({ source: 'registry', name: '@fork/ms', version: '3.0.0', reviews: 0, patch: forkPatch, base: { name: 'ms', version: '2.1.3' } }, review,
    { repoId: 7, head: 'e'.repeat(40) })), /<npm-delta \.name=@fork\/ms \.version=3\.0\.0 \.base=2\.1\.3 \.baseName=ms \.patch=\[object Object\] \.tipless=true>/u, 'a patched one\'s as patched')
  assert.deepEqual(told({ source: 'registry', name: '@fork/ms', version: '3.0.0', reviews: 0, patch: forkPatch, base: { name: 'ms', version: '2.1.3' } }, review, { repoId: 7, head: 'e'.repeat(40) }),
    { name: '@fork/ms', version: '3.0.0', base: '2.1.3', baseName: 'ms', patch: { hash: forkPatch.hash, repoId: 7, commit: 'e'.repeat(40), path: forkPatch.path } }, 'its tooltip\'s too')
  assert.match(row({ name: 'ms', was: ['2.1.2'] }), /href=\/npm\/ms@3\.0\.0\/review [^]*\.base=\(empty\) \.baseName=ms \.patch= \.tipless=true>/u, 'none named: whole, not against the version it was')
  assert.equal(templates(versionRow({ source: 'registry', name: 'ms', version: '3.0.0', reviews: 1 }, { ...review, required: 1 })).some(template => template.strings.join('').includes('<npm-delta-tip')),
    false, 'none in the tooltip of a row showing none')
  assert.match(row({ name: 'ms', was: ['2.1.2'] }, { ...review, reviewedBases: undefined }), /href=\/npm\/ms@3\.0\.0\/review\/ms@2\.1\.2 /u, 'where the host names none')
})

test('a row\'s tooltip names its reviewers the app knows by their names and avatars, the rest by their logins', async () => {
  const { versionRow } = await import('../ui/view/team-dependencies.js')
  const { knowGithubUsers } = await import('../ui/view/github-users.js')
  knowGithubUsers({ users: { kay: { id: 'u-kay', login: 'kay', name: 'Kay Lee' } }, reviewers: [{ login: 'kay' }, { login: 'stranger' }] })
  const pkg = { name: 'ms', version: '2.1.3', source: 'registry', reviews: 1, reviewers: [{ login: 'kay', status: 'accept', passes: true }, { login: 'stranger', status: 'reject' }] }
  const text = templateText(versionRow(pkg, { required: 2, canReview: true }, { added: true, lacks: [{ login: 'kay', status: 'accept', where: ['a#1'] }] }))
  assert.match(text, /Reviewed by<\/div>[^]*<span class="app-user" data-tooltip=@kay on GitHub><span class="app-user-avatar" aria-hidden="true">K<img src=\/api\/avatar\/u-kay [^]*<span class="app-user-name">Kay Lee<\/span>[^]*<span>stranger<\/span>/u)
  assert.match(text, /Lacks<\/span><span>Kay Lee’s review in a#1<\/span>/u)
  // An answer telling no users, as one seeded of a team's line, forgets none.
  const { seedPullDependencies } = await import('../ui/view/pull-dependencies.js')
  seedPullDependencies(70, new Map([[1, { number: 1, cut: false, review: { required: 2, canReview: true }, lockfiles: [{ paths: ['package-lock.json'], added: [pkg], more: 0 }] }]]), true)
  assert.match(templateText(versionRow(pkg, { required: 2, canReview: true }, { added: true })), /<span class="app-user-name">Kay Lee<\/span>/u)
})

test('a pull request into a branch other than the default is left out where it adds none to review and its comments review none', async () => {
  const was = dependencies['7#9']
  try {
    for (const [session, more, shownToo] of [['into-other', {}, false], ['into-other-commented', { commentReviews: 1 }, true]]) {
      state.managedSession = { id: session, role: 'triage' }
      dependencies['7#9'] = { ...was, intoOther: true, review: { ...was.review, ...more } }
      const names = new Set(cardsOf(await read(shown([repo(7, 'org/a')]))).map(nameOf))
      assert.equal(names.has('a#9'), shownToo, session)
      assert.ok(names.has('a#1'), 'one adding some still')
    }
  } finally { dependencies['7#9'] = was }
})


test('a version its pull request\'s comments alone pass, where the host reads them, is still listed, as its reviews aren\'t yet the host\'s, its pull request with it', async () => {
  const was = dependencies['7#11']
  try {
    state.managedSession = { id: 'by-comments', role: 'triage' }
    dependencies['7#11'] = { ...was, review: { ...terms, byComments: true, reviewedDependencies: true }, lockfiles: [dir({ added: [wants('talked', { reviews: 2, commented: 2 })] })] }
    const card = cardsOf(await read(shown([repo(7, 'org/a')]))).find(one => nameOf(one) === 'a#11')
    assert.match(card ?? '', /talked@[^]*<span class="team-deps-review is-commented">2\/2<\/span>/u)
    assert.match(card, /2 reviews of 2 required, in its comments, not yet in the reviewed dependencies/u)
  } finally { dependencies['7#11'] = was }
})

test('its pull requests\' cards packed as masonry: each spanning as many of its list\'s rows as it is tall, with the gap under it; none out of a list', async t => {
  const { masonrySpan } = await import('../ui/view/team-dependencies.js')
  const list = { style: {} }
  const card = (height, more = {}) => ({ isConnected: true, parentElement: list, style: {}, getBoundingClientRect: () => ({ height }), marginBottom: '8px', ...more })
  const had = globalThis.getComputedStyle
  globalThis.getComputedStyle = element => element === list ? { gridAutoRows: '4px' } : { marginBottom: element.marginBottom }
  t.after(() => { globalThis.getComputedStyle = had })
  const [tall, short, gapless, gone] = [card(300), card(1), card(10, { marginBottom: '' }), card(300, { isConnected: false })]
  for (const one of [tall, short, gapless, gone]) masonrySpan(one)
  assert.deepEqual([tall, short, gapless, gone].map(one => one.style.gridRowEnd), ['span 77', 'span 3', 'span 3', undefined])
})

test('a row\'s tooltip names its ecosystem before it, and the pull requests adding it first, then those with it on their base branch, by name, none of no reviews there told so', async () => {
  const { versionRow } = await import('../ui/view/team-dependencies.js')
  const review = { required: 2, canReview: true }
  const pkg = { name: 'ms', version: '2.1.3', source: 'registry', reviews: 0 }
  const involved = [{ name: 'b#10', adds: false, pkg: { ...pkg }, review }, { name: 'c#3', adds: false, pkg: { ...pkg, reviews: 1 }, review },
    { name: 'b#9', adds: false, pkg: { ...pkg }, review }, { name: 'a#1', adds: true, pkg: { ...pkg }, review }]
  const text = templateText(versionRow(pkg, review, { involved, here: 'a#1' }))
  assert.match(text, /<div class="team-deps-tip-name"><svg class="bundle-code-tree-npm"[^]*?<\/svg><span>ms@2\.1\.3<\/span><\/div>/u)
  const rows = [...text.matchAll(/\[object Object\]([^<]+)<\/span>\s*<span>([^<]*)<\/span>/gu)].map(([, name, said]) => `${name} ${said}`)
  assert.deepEqual(rows, ['a#1 adds it, 0/2', 'b#9 on the base branch', 'b#10 on the base branch', 'c#3 on the base branch, 1/2'])
})

test('a version the reader reviewed, still wanting reviews, others\' or the host\'s, is marked with their review\'s verdict at its row\'s end and in its tooltip; one they reviewed not, not', async () => {
  TEAM.push(16)
  branches[16] = { cut: false, review: { ...terms, unreviewed: 1 }, lockfiles: [dir({ unreviewed: [wants('kept', { yours: { status: 'request-changes' } })] })] }
  pulls[16] = { items: [pull(1)], more: false }
  dependencies['16#1'] = { cut: false, review: terms, lockfiles: [dir({ added: [wants('mine', { reviews: 1, yours: { status: 'accept' } }), wants('nits', { yours: { status: 'accept-with-nits', partial: true } }),
    wants('plain'), wants('odd', { yours: { status: 'maybe' } })] })] }
  Object.assign(state, { managedSession: { id: 'yours', role: 'triage' }, teamDependenciesTab: 'pulls', teamDependenciesSort: 'fewest' })
  try {
    const view = shown([repo(16, 'org/own')])
    const text = await read(view)
    const row = name => text.split('<li>').find(one => one.includes(`data-tooltip=${name}@`))
    assert.match(row('mine'), /1\/2<\/span>\s*<span class="team-deps-yours" role="img" aria-label=Your review: Accept><span class=npm-review-verdict-icon accept aria-hidden="true">✓<\/span><\/span><\/a>/u,
      'its verdict\'s icon after everything else on its row, named')
    assert.match(row('mine'), /<span class="compare-tip-label">Your review<\/span><span>Accept<\/span>/u, 'and said in its tooltip')
    assert.match(row('nits'), /aria-label=Your review: Accept with nits, partial><span class=npm-review-verdict-icon accept-with-nits /u, 'a partial one told so')
    assert.doesNotMatch(row('plain') + row('odd'), /team-deps-yours|>Your review</u, 'none where they reviewed it not, nor of a verdict not one')
    view.pick('branch')
    assert.match(templateText(view.render()).split('<li>').find(one => one.includes('data-tooltip=kept@')), /aria-label=Your review: Request changes>/u, 'its default branch\'s too')
    view.pick('versions')
    assert.match(templateText(view.render()).split('<li>').find(one => one.includes('data-tooltip=mine@')), /class="team-deps-yours"/u, 'and Versions\'')
  } finally {
    Object.assign(state, { teamDependenciesTab: 'pulls', teamDependenciesSort: 'fewest' })
    routes.length = 0
  }
})

test('a card links to review its versions together where one is left to its reader, or one past those it lists may be; where they reviewed each, it tells how many alone', async () => {
  TEAM.push(32)
  branches[32] = { cut: false, review: { ...terms, unreviewed: 0 }, lockfiles: [dir()] }
  pulls[32] = { items: [pull(1), pull(2), pull(3)], more: false }
  const mine = name => wants(name, { reviews: 1, yours: { status: 'accept' } })
  Object.assign(dependencies, {
    '32#1': { cut: false, review: terms, lockfiles: [dir({ added: [mine('one'), mine('two')] })] },
    '32#2': { cut: false, review: terms, lockfiles: [dir({ added: [mine('three'), wants('four')] })] },
    '32#3': { cut: false, review: terms, lockfiles: [dir({ added: [mine('five'), mine('six')], more: 1 })] },
  })
  Object.assign(state, { managedSession: { id: 'together', role: 'triage' }, teamDependenciesTab: 'pulls', teamDependenciesSort: 'fewest' })
  try {
    const cards = cardsOf(await read(shown([repo(32, 'org/mine')])))
    const linked = cards.map(card => [nameOf(card), /class="team-deps-together" href=\/team\/deps\/dependencies\/review\/32\/\d/u.test(card)]).toSorted()
    assert.deepEqual(linked, [['mine#1', false], ['mine#2', true], ['mine#3', true]])
    assert.match(cards.find(card => nameOf(card) === 'mine#1'), /<span class="team-deps-count">2 deps<\/span>/u)
  } finally {
    // Its lines read by no team's after.
    TEAM.splice(TEAM.indexOf(32), 1)
  }
})

test('a card\'s own versions shown whole up to fifteen, more folded to ten; those another lists up to six, more folded to three; those on its base branch, once opened, up to 48; the rest behind "and N more"', async () => {
  TEAM.push(17)
  branches[17] = { cut: false, review: { ...terms, unreviewed: 0 }, lockfiles: [dir()] }
  pulls[17] = { items: [1, 2, 3, 4, 5, 6].map(number => pull(number)), more: false }
  const named = (prefix, count) => Array.from({ length: count }, (_, at) => wants(`${prefix}${at}`))
  Object.assign(dependencies, {
    // Seven alike in two, one of which adds another besides: seven dimmed there.
    '17#1': { cut: false, review: terms, lockfiles: [dir({ added: named('seven-', 7) })] },
    '17#2': { cut: false, review: terms, lockfiles: [dir({ added: [...named('seven-', 7), wants('extra')] })] },
    // Sixteen of its own.
    '17#3': { cut: false, review: terms, lockfiles: [dir({ added: named('own-', 16) })] },
    // Six alike in two, one of which adds another besides: six dimmed there.
    '17#4': { cut: false, review: terms, lockfiles: [dir({ added: named('six-', 6) })] },
    '17#5': { cut: false, review: terms, lockfiles: [dir({ added: [...named('six-', 6), wants('other')] })] },
    '17#6': { cut: false, review: terms, lockfiles: [dir({ added: [wants('sole')], unreviewed: named('base-', 130) })] },
  })
  Object.assign(state, { managedSession: { id: 'folded', role: 'triage' }, teamDependenciesTab: 'pulls', teamDependenciesSort: 'newest' })
  try {
    const view = shown([repo(17, 'org/f')])
    const card = (text, number) => cardsOf(text).find(one => nameOf(one) === `f#${number}`)
    const listed = one => one.split('<li>').length - 1
    let text = await read(view)
    assert.equal(listed(card(text, 3)), 10, 'sixteen of its own folded to ten')
    assert.match(card(text, 3), /aria-expanded=false [^]*<\/svg>and 6 more<\/button>/u)
    assert.match(card(text, 2), /<ul class="team-deps-versions is-same">(?:<li>[^]*?){3}<\/ul>\s*<button type="button" class="team-deps-more is-list" aria-expanded=false [^]*<\/svg>and 4 more<\/button>/u,
      'seven another lists folded to three')
    assert.equal(listed(card(text, 2)), 4, 'its own besides')
    assert.equal(listed(card(text, 5)), 7, 'six another lists shown whole, its own besides')
    assert.doesNotMatch(card(text, 5), /aria-expanded/u)
    view.toggle('org/f#3:own')
    view.toggle('org/f#2:same')
    text = templateText(view.render())
    assert.equal(listed(card(text, 3)), 16, 'all of them once asked for')
    assert.match(card(text, 3), /<\/svg>Show fewer<\/button>/u)
    assert.equal(listed(card(text, 2)), 8)
    view.toggle('org/f#3:own')
    assert.equal(listed(card(templateText(view.render()), 3)), 10, 'and folded again')
    view.toggle('org/f#6:others')
    text = card(templateText(view.render()), 6)
    assert.equal(listed(text), 49, 'those on its base branch cut, its own besides')
    assert.match(text, /aria-expanded=true [^]*130 on the base branch<\/button>[^]*aria-expanded=false [^]*<\/svg>and 82 more<\/button>/u)
    view.toggle('org/f#6:others:all')
    text = card(templateText(view.render()), 6)
    assert.equal(listed(text), 131)
    assert.match(text, /<\/svg>Show fewer<\/button>/u)
  } finally {
    Object.assign(state, { teamDependenciesTab: 'pulls', teamDependenciesSort: 'fewest' })
    routes.length = 0
  }
})

test('a card\'s count of versions to review, in its link to review them, tells how many Stasis reaches where its lockfile alone asks for some', async () => {
  TEAM.push(18)
  branches[18] = { cut: false, review: { ...terms, unreviewed: 0 }, lockfiles: [dir()] }
  pulls[18] = { items: [1, 2, 3, 4, 5].map(number => pull(number)), more: false }
  const lone = name => wants(name, { unreached: true })
  Object.assign(dependencies, {
    '18#1': { cut: false, review: terms, lockfiles: [dir({ added: [lone('solo')] })] },
    '18#2': { cut: false, review: terms, lockfiles: [dir({ added: [wants('reached')] })] },
    // Three, one its lockfile alone asks for; and one of those passed, not counted.
    '18#3': { cut: false, review: terms, lockfiles: [dir({ added: [wants('a'), wants('b'), lone('c'), wants('passed', { unreached: true, reviews: 2 })] })] },
    '18#4': { cut: false, review: terms, lockfiles: [dir({ added: [wants('d'), wants('e')] })] },
    // Five, two of them listed, one its lockfile alone asks for: the reach of the three past them untold.
    '18#5': { cut: false, review: { ...terms, toReview: 5 }, lockfiles: [dir({ added: [wants('f'), lone('g')], more: 3 })] },
  })
  Object.assign(state, { managedSession: { id: 'stasis-count', role: 'triage' }, teamDependenciesTab: 'pulls', teamDependenciesSort: 'newest' })
  try {
    const text = await read(shown([repo(18, 'org/s')]))
    const head = number => cardsOf(text).find(one => nameOf(one) === `s#${number}`).match(/<a class="team-deps-together"[^]*?<\/a>/u)[0]
    const mark = String.raw`<img class="team-deps-stasis" src="\./stasis\.svg" alt="by Stasis">`
    assert.match(head(3), new RegExp(String.raw`<span class="team-deps-count">3 deps<span class="team-deps-reach" data-tooltip=2 by Stasis, 1 only lockfile>\(2 ${mark}\)</span></span>`, 'u'))
    assert.match(head(1), new RegExp(String.raw`<span class="team-deps-count">1 dep<span class="team-deps-reach" data-tooltip=0 by Stasis, 1 only lockfile>\(0 ${mark}\)</span></span>`, 'u'),
      'one its lockfile alone asks for told so')
    assert.match(head(2), /<span class="team-deps-count">1 dep<\/span>/u, 'one Stasis reaches, but how many')
    assert.match(head(4), /<span class="team-deps-count">2 deps<\/span>/u, 'nor any Stasis reaches all of')
    assert.match(head(5), new RegExp(String.raw`<span class="team-deps-count">5 deps<span class="team-deps-reach" data-tooltip=1 by Stasis, 1 only lockfile, 3 more not listed>\(1\+ ${mark}\)</span></span>`, 'u'),
      'of those listed alone, at least as many where some aren\'t')
  } finally {
    Object.assign(state, { teamDependenciesTab: 'pulls', teamDependenciesSort: 'fewest' })
    routes.length = 0
  }
})

test('pull requests into another branch than their repository\'s default hidden, their dependencies not read, till "All branches" is switched on; each then read alone, its branch named', async () => {
  TEAM.push(19, 20)
  branches[19] = branches[20] = { cut: false, review: { ...terms, unreviewed: 0 }, lockfiles: [dir()] }
  pulls[19] = { items: [pull(1, { base: 'main' }), pull(2, { base: 'release/1.x' }), pull(3)], more: false, defaultBranch: 'main' }
  // Into another branch alone.
  pulls[20] = { items: [pull(1, { base: 'next' })], more: false, defaultBranch: 'main' }
  Object.assign(dependencies, {
    '19#1': { cut: false, review: terms, lockfiles: [dir({ added: [wants('onto-main')] })] },
    '19#3': { cut: false, review: terms, lockfiles: [dir({ added: [wants('untold-base')] })] },
  })
  answers.set('19#2', { number: 2, cut: false, review: terms, lockfiles: [dir({ added: [wants('onto-release')] })] })
  Object.assign(state, { managedSession: { id: 'branches', role: 'triage' }, teamDependenciesTab: 'pulls', teamDependenciesSort: 'newest', teamDependenciesAllBranches: false })
  asked.dependencies.length = 0
  try {
    const view = shown([repo(19, 'org/r')])
    let text = await read(view)
    assert.deepEqual(cardsOf(text).map(nameOf), ['r#3', 'r#1'], 'those into its default branch, or into one not told')
    assert.deepEqual(tabs(text)[0], ['Pull requests', '2', true])
    assert.deepEqual(asked.dependencies, [], 'none asked alone')
    assert.match(text, /<span class="team-deps-switches"><mode-switch class="team-deps-branches" label="All branches" \.checked=false\s+data-tooltip=1 pull request into a branch other than the default\s+@click=[^]*?><\/mode-switch><\/span>\s*<span class="bundles-overview-sort"/u,
      'a switch for them, before the order')
    const toggle = templates(view.render()).find(one => one.strings.join('').includes('<mode-switch')).values.find(value => typeof value === 'function')
    toggle()
    assert.equal(state.teamDependenciesAllBranches, true)
    text = await read(view)
    assert.deepEqual(asked.dependencies.map(([repoId, number]) => [repoId, number]), [[19, 2]], 'each into another read alone once shown')
    assert.deepEqual(cardsOf(text).map(nameOf), ['r#3', 'r#2', 'r#1'])
    assert.match(cardsOf(text).find(one => nameOf(one) === 'r#2'), /class="team-deps-pull-name">r#2<\/span><span class="team-deps-pull-base" data-tooltip=Into release\/1\.x>→ release\/1\.x<\/span>[^]*onto-release/u, 'its branch named')
    assert.doesNotMatch(cardsOf(text).filter(one => nameOf(one) !== 'r#2').join(''), /team-deps-pull-base/u)
    assert.doesNotMatch(text, /team-deps-drafts/u, 'no switch for drafts where there are none')
    assert.match(text, /<mode-switch class="team-deps-branches" label="All branches" \.checked=true/u)
    state.teamDependenciesAllBranches = false
    assert.deepEqual(cardsOf(templateText(view.render())).map(nameOf), ['r#3', 'r#1'], 'hidden again')

    const alone = await read(shown([repo(20, 'org/n')]))
    assert.match(alone, /No open pull request into a default branch wants its dependencies reviewed\./u)
    assert.match(alone, /<mode-switch class="team-deps-branches"/u)
  } finally {
    answers.clear()
    Object.assign(state, { teamDependenciesTab: 'pulls', teamDependenciesSort: 'fewest', teamDependenciesAllBranches: false })
    routes.length = 0
  }
})

test('drafts hidden, their dependencies not read, till "Drafts" is switched on; each then read alone, labelled a draft; one into another branch shown where both are', async () => {
  TEAM.push(21)
  branches[21] = { cut: false, review: { ...terms, unreviewed: 0 }, lockfiles: [dir()] }
  pulls[21] = { items: [pull(1, { base: 'main' }), pull(2, { base: 'main', draft: true }), pull(3, { base: 'next', draft: true })], more: false, defaultBranch: 'main' }
  dependencies['21#1'] = { cut: false, review: terms, lockfiles: [dir({ added: [wants('ready')] })] }
  answers.set('21#2', { number: 2, cut: false, review: terms, lockfiles: [dir({ added: [wants('drafted')] })] })
  answers.set('21#3', { number: 3, cut: false, review: terms, lockfiles: [dir({ added: [wants('drafted-elsewhere')] })] })
  Object.assign(state, { managedSession: { id: 'drafts', role: 'triage' }, teamDependenciesTab: 'pulls', teamDependenciesSort: 'newest', teamDependenciesAllBranches: false,
    teamDependenciesDrafts: false })
  asked.dependencies.length = 0
  try {
    const view = shown([repo(21, 'org/d')])
    let text = await read(view)
    assert.deepEqual(cardsOf(text).map(nameOf), ['d#1'])
    assert.deepEqual(asked.dependencies, [], 'none asked alone')
    assert.match(text, /<span class="team-deps-switches"><mode-switch class="team-deps-branches" [^]*?<\/mode-switch><mode-switch class="team-deps-drafts" label="Drafts" \.checked=false data-tooltip=1 draft pull request\s/u,
      'its switch after the branches\', counting those of the branches shown')
    const toggle = cls => templates(view.render()).find(one => one.strings.join('').includes(`class="${cls}"`)).values.find(value => typeof value === 'function')
    toggle('team-deps-drafts')()
    assert.equal(state.teamDependenciesDrafts, true)
    text = await read(view)
    assert.deepEqual(cardsOf(text).map(nameOf), ['d#2', 'd#1'], 'the draft into the default branch shown, read alone')
    assert.deepEqual(asked.dependencies.map(([repoId, number]) => [repoId, number]), [[21, 2]])
    assert.match(cardsOf(text)[0], /class="team-deps-pull-name">d#2<\/span><span class="team-deps-pull-draft">Draft<\/span>[^]*drafted/u, 'labelled a draft')
    assert.doesNotMatch(cardsOf(text)[1], /team-deps-pull-draft/u)
    toggle('team-deps-branches')()
    text = await read(view)
    assert.deepEqual(cardsOf(text).map(nameOf), ['d#3', 'd#2', 'd#1'], 'one into another branch, a draft, where both are')
    assert.match(cardsOf(text)[0], /→ next<\/span><span class="team-deps-pull-draft">Draft<\/span>/u)
    state.teamDependenciesDrafts = false
    assert.deepEqual(cardsOf(templateText(view.render())).map(nameOf), ['d#1'], 'drafts hidden again, whatever branch')

    // None but drafts: said so.
    pulls[21] = { items: [pull(2, { base: 'main', draft: true })], more: false, defaultBranch: 'main' }
    state.managedSession = { id: 'drafts-alone', role: 'triage' }
    assert.match(await read(shown([repo(21, 'org/d')])), /No open pull request wants its dependencies reviewed\. Drafts are hidden\./u)
  } finally {
    answers.clear()
    Object.assign(state, { teamDependenciesTab: 'pulls', teamDependenciesSort: 'fewest', teamDependenciesAllBranches: false, teamDependenciesDrafts: false })
    routes.length = 0
  }
})

test('a pull request read alone, into another branch, holds the lines its versions change that its answer tells, its rows asking none', async () => {
  TEAM.push(22)
  branches[22] = { cut: false, review: { ...terms, unreviewed: 0 }, lockfiles: [dir()] }
  pulls[22] = { items: [pull(1, { base: 'next' })], more: false, defaultBranch: 'main' }
  answers.set('22#1', { number: 1, cut: false, review: terms, lockfiles: [dir({ added: [wants('counted-alone')] })],
    deltas: [['counted-alone', '1.0.0', '(empty)', { additions: 9, deletions: 0, binary: false }]] })
  Object.assign(state, { managedSession: { id: 'alone-deltas', role: 'triage' }, teamDependenciesTab: 'pulls', teamDependenciesAllBranches: true })
  try {
    await read(shown([repo(22, 'org/a')]))
    assert.deepEqual(asked.dependencies.at(-1).slice(0, 2), [22, 1])
    assert.equal(npmDelta('counted-alone', '1.0.0', '(empty)').additions, 9, 'held as its answer told it')
  } finally {
    answers.clear()
    Object.assign(state, { teamDependenciesTab: 'pulls', teamDependenciesSort: 'fewest', teamDependenciesAllBranches: false })
    routes.length = 0
  }
})

test('a tab showing asks which of the versions it lists had reviews counting for its team\'s repositories change since it last asked, and asks again of the pull requests listing them alone', async () => {
  TEAM.push(31)
  branches[31] = { cut: false, review: { ...terms, unreviewed: 0 }, lockfiles: [dir()] }
  pulls[31] = { items: [pull(1), pull(2), pull(3)], more: false }
  Object.assign(dependencies, {
    '31#1': { cut: false, review: terms, lockfiles: [dir({ added: [wants('reviewed')] })] },
    '31#2': { cut: false, review: terms, lockfiles: [dir({ added: [wants('untouched')], unreviewed: [wants('reviewed', { version: '2.0.0' })] })] },
    // A name the server takes none of, and refuses the whole request for.
    '31#3': { cut: false, review: terms, lockfiles: [dir({ added: [wants('untouched'), wants('-', { version: '0.0.1' })] })] },
  })
  // Each as it is told once asked again: the first's version reviewed once since, the second's other version passing, so listed no more.
  answers.set('31#1', { number: 1, cut: false, review: terms, lockfiles: [dir({ added: [wants('reviewed', { reviews: 1 })] })] })
  answers.set('31#2', { number: 2, cut: false, review: terms, lockfiles: [dir({ added: [wants('untouched')] })] })
  answers.set('31#3', { number: 3, ...dependencies['31#3'] })
  Object.assign(state, { managedSession: { id: 'review-changes', role: 'triage', csrfToken: 'csrf' }, teamDependenciesTab: 'pulls', teamDependenciesSort: 'newest' })
  const view = shown([repo(31, 'org/watched')])
  // Drawn till its team's read, of every repository this file's tests added, is told.
  const told = async () => {
    let text = await read(view)
    for (let round = 0; round < 20 && text.includes('Reading pull requests'); round++) text = await read(view)
    return text
  }
  // Those asked again, alone or several of a repository's together.
  const reasked = () => asked.dependencies.flatMap(([repoId, numbers]) => [numbers].flat().map(number => [repoId, number])).toSorted(([, a], [, b]) => a - b)
  const card = (text, number) => cardsOf(text).find(one => nameOf(one) === `watched#${number}`)
  const reviews = text => /data-tooltip=reviewed@1\.0\.0 [^]*?<span>(\d+) reviews? of 2 required<\/span>/u.exec(card(text, 1))?.[1]
  try {
    assert.equal(reviews(await told()), '0')
    asked.dependencies.length = asked.reviews.length = 0
    reviewChanges.push({ now: 500_000, versions: [] })
    await view._askReviews()
    assert.deepEqual(asked.reviews, [['team-1', null, [], 'csrf']], 'first, the server\'s time alone, none asked of')
    reviewChanges.push({ now: 530_000, versions: [{ name: 'reviewed', version: '1.0.0' }, { name: 'reviewed', version: '2.0.0' }] })
    await view._askReviews()
    assert.deepEqual(asked.reviews.at(-1), ['team-1', 500_000 - 120_000, ['reviewed@1.0.0', 'reviewed@2.0.0', 'untouched@1.0.0'], 'csrf'],
      'then since then, less what it shows may be as old, of each version it lists once, those it adds and those locked otherwise')
    const text = await told()
    assert.deepEqual(reasked(), [[31, 1], [31, 2]], 'those listing a version whose reviews changed asked again, one it adds and one its lockfiles lock otherwise; not the other')
    assert.equal(reviews(text), '1', 'told as it is now')
    asked.dependencies.length = 0
    reviewChanges.push({ now: 560_000, versions: [] })
    await view._askReviews()
    assert.equal(asked.reviews.at(-1)[1], 530_000, 'since the last answer')
    await read(view)
    assert.deepEqual(asked.dependencies, [], 'none asked again where none changed')
    assert.deepEqual(asked.reviews.at(-1)[2], ['reviewed@1.0.0', 'reviewed@2.0.0', 'untouched@1.0.0'], 'one that passed since, listed no more, still asked of')

    // Past as many as a request asks of, several, its time the earliest they tell, once all are told.
    for (let at = 0; at < 2500; at++) view._watched.versions.get('31#3').add(`many-${at}@1.0.0`)
    const before = asked.reviews.length
    reviewChanges.push(new Error('Busy.'))
    await view._askReviews()
    assert.equal(view._reviewsSince.at, 560_000, 'one failing: from where it was, asked again')
    reviewChanges.push({ now: 600_000, versions: [] }, { now: 590_000, versions: [{ name: 'many-2400', version: '1.0.0' }] })
    await view._askReviews()
    assert.deepEqual(asked.reviews.slice(before + 1).map(([, at, versions]) => [at, versions.length]), [[560_000, 2000], [560_000, 503]])
    assert.equal(view._reviewsSince.at, 590_000)
    asked.dependencies.length = 0
    await read(view)
    assert.deepEqual(reasked(), [[31, 3]])
  } finally {
    Object.assign(state, { teamDependenciesTab: 'pulls', teamDependenciesSort: 'fewest' })
  }
})
