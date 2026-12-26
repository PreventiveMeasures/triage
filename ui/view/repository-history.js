// The code viewer's Commits: a repository's commits as `git log --oneline
// --decorate --graph [--all]` lists them, every branch's or those not merged
// (the revision's alone where every branch needs the reader's GitHub sign-in).
import { LitElement, html, nothing, svg } from 'lit'
import { classMap } from 'lit/directives/class-map.js'
import { keyed } from 'lit/directives/keyed.js'
import { repeat } from 'lit/directives/repeat.js'
import { styleMap } from './style-map.js'
import { appMarkup } from './markup.js'
import { fetchRepositoryHistory } from './client-managed.js'
import { firstParentLine, historyLayout, historyOrder } from './history-graph.js'
import { PULL_ICON_SVG, TAG_ICON_SVG } from './icons.js'
import { navigateToRepositoryCode, shownRevision } from './repository-code.js'
import { activityPicker } from './repository-activity.js'
import { commitAuthors } from './github-users.js'
import { KEEP_MS, failedRead, keptRead, modeButtons, moreButton, readMore, readingBody, sessionKept, shownElements, staleNote, withNew } from './activity-reads.js'
import { whileConnected } from './while-connected.js'

// The graph's geometry, in pixels: a lane's width, a line's height, and the
// margin before the first lane and after the last.
const LANE = 12
const ROW = 24
const EDGE = 9
const LANE_COLORS = 8
// How many lines are drawn at first, and how many more each time their end nears.
const LINES = 200
const MAX_REFS = 3
// What keys reach in a line: its links on GitHub, then its button.
const LINE_KEYS = 'a[href], .history-commit'
// The longest a read again of every branch, answered as the server kept them, waits to ask once more.
const RETRY_FRESH_MS = 15_000
// How long at least from asking for squashed pull requests GitHub is still
// looking up to asking again, and how many times (askPulls).
const PULLS_MS = 3000
const PULLS_TRIES = 10
// Where every branch's next page reads on from, as many as the server reads
// branches at first (repository-history.ts ALL_BRANCHES).
const ALL_STARTS = 25

// What the reader asked for, every branch ('all') or those not merged
// ('unmerged'); and the repositories every branch was refused for want of a
// sign-in, which show the revision's own ('revision').
let preferred = 'all'
const allRefused = new Set()
const sessionHistories = sessionKept(new Map(), allRefused)
const { Shown, shown: shownHistories, leaves, repaint, showing } = shownElements(LitElement)

// A history's first page as read, `sought` the commits shown it was read
// again, afresh, for (refreshHistory). `partial`: the default branch's commits
// alone, every branch's being read, asked for again (`stale`) till they come;
// `failed`, why they last didn't.
function readEntry(answer, settle, sought = new Set()) {
  const entry = { status: 'ready', until: Date.now() + KEEP_MS, page: 1, commits: answer.commits, more: answer.more === true,
    branches: answer.branches ?? [], tags: answer.tags ?? [], defaultBranch: answer.defaultBranch ?? null, unread: answer.unread, cut: answer.cut === true,
    pulls: answer.pulls, pullsPending: answer.pullsPending === true, openPulls: answer.openPulls, loadingMore: false, moreError: null, sought,
    partial: answer.partial === true, failed: null }
  settle?.(entry)
  return entry
}

// A history's first page read again, those read past it kept: its branches,
// tags and open pull requests as they are now, its commits added to those held.
function renewed(held, answer, settle) {
  // The server no longer keeps the branches: what is held is more.
  if (answer.partial && !held.partial) return held
  const fresh = readEntry(answer, null, held.sought)
  if (held.page === 1 && !held.loadingMore) {
    const { loadingMore: _loadingMore, moreError: _moreError, ...first } = fresh
    Object.assign(held, first, { asked: undefined })
  } else {
    // Where it was to go on from is told anew, but by a page being read, which tells it as it lands.
    if (!held.loadingMore) for (const sha of held.next ?? []) held.asked?.delete(sha)
    Object.assign(held, { commits: withNew(fresh.commits, held.commits, commit => commit.sha), more: held.more || fresh.more, pullsPending: fresh.pullsPending,
      branches: fresh.branches, tags: fresh.tags, defaultBranch: fresh.defaultBranch, unread: fresh.unread, cut: fresh.cut, openPulls: fresh.openPulls })
    addPulls(held, fresh.pulls)
  }
  settle?.(held, held.loadingMore)
  return held
}

// The pull requests squashed into `pulls`' commits added to those `entry`
// holds, each once.
function addPulls(entry, pulls) {
  const added = withNew(entry.pulls, pulls, pull => pull.merge)
  if (added.length > entry.pulls.length) entry.pulls = added
}

// The pull requests squashed into a page, where its answer left them `pending`
// as GitHub still looks them up: asked for alone, at once, the server waiting a
// while for them, then again as long as it says so, PULLS_TRIES times at most.
// A page's asked for already (the first, read again meanwhile) go on so, their
// tries counted anew. `pullsTries` counts them by page, till told; Infinity
// where given up on. `looked`: an ask was answered. While the history doesn't
// show, none is asked for: `pullsLeft` ask on as it does (historyRead).
function askPulls(key, entry, ask, page, held, pending) {
  const tries = entry.pullsTries ??= new Map()
  const asking = tries.get(page) <= PULLS_TRIES
  if (pending) tries.set(page, 0)
  else if (!asking) tries.delete(page)
  if (!pending || asking) return
  const next = () => {
    if (sessionHistories().get(key) !== entry) return
    if (showing.key !== key) { (entry.pullsLeft ??= []).push(next); return }
    const began = Date.now()
    tries.set(page, tries.get(page) + 1)
    ask(page, held, { again: true, only: 'pulls', signal: showing.signal }).then(answer => {
      if (sessionHistories().get(key) === entry) addPulls(entry, answer.pulls)
      entry.looked = true
      return answer.pullsPending === true
    }, err => {
      if (err?.name === 'AbortError') tries.set(page, 0)
      return null
    }).then(looking => {
      const tried = tries.get(page)
      // None: said so again while this was asked, or let go of as its reader left.
      if (tried === 0 || (looking && tried < PULLS_TRIES)) setTimeout(next, Math.max(0, began + PULLS_MS - Date.now()))
      else if (looking === false) tries.delete(page)
      else tries.set(page, Number.POSITIVE_INFINITY)
      return null
    }).finally(repaint)
  }
  next()
}
const asksPulls = entry => [...entry.pullsTries?.values() ?? []].some(tries => tries <= PULLS_TRIES)

// Whether what `entry` lacks may come without being asked for afresh: more of it is being read.
const awaiting = entry => entry.updating || entry.partial || entry.refreshing || entry.retryAt > Date.now() || asksPulls(entry)

// The history `key` names, as held, else read (keptRead): 'loading', then
// 'ready' (readEntry), or 'error' with its `error` and `code`. A revision's
// stays as it is, so none but `every` branch's is asked for as its reader comes back.
function historyRead(key, ask, settle, every) {
  showing.shows(key)
  for (const next of sessionHistories().get(key)?.pullsLeft?.splice(0) ?? []) next()
  return keptRead(sessionHistories(), key, asked => ask(1, null, asked).catch(err => {
    const held = sessionHistories().get(key)
    if (held?.partial && err?.name !== 'AbortError') held.failed = err?.message || 'GitHub failed to answer.'
    throw err
  }), {
    ready: answer => readEntry(answer, settle),
    renew: (held, answer) => renewed(held, answer, settle),
    settled: entry => { if (!entry.partial) askPulls(key, entry, ask, 1, null, entry.pullsPending) },
    failed: err => {
      const failed = failedRead(err, 'The history could not be read.')
      return failed && { ...failed, code: err?.code ?? null }
    },
    repaint, showing, ...every ? {} : { renewMs: Number.POSITIVE_INFINITY },
  })
}

// Every branch's history read again afresh for the commit shown, the one held
// shown meanwhile and kept where that read fails; once per commit shown, and
// once more where the server answered as it kept them (`retryIn`).
function refreshHistory(key, held, ask, settle, commit) {
  const sought = held.sought
  held.sought = new Set(sought).add(commit)
  held.refreshing = true
  ask(1, null, { fresh: true }).then(answer => {
    if (sessionHistories().get(key) !== held) return null
    const retryIn = held.retried === commit ? 0 : Math.min(Number(answer.retryIn) || 0, RETRY_FRESH_MS)
    const entry = Object.assign(readEntry(answer, settle, retryIn > 0 ? sought : held.sought), { landed: Date.now() })
    if (retryIn > 0) {
      Object.assign(entry, { retried: commit, retryAt: Date.now() + retryIn })
      setTimeout(repaint, retryIn)
    }
    sessionHistories().set(key, entry)
    askPulls(key, entry, ask, 1, null, entry.pullsPending)
    return null
  }, () => null).finally(() => {
    held.refreshing = false
    repaint()
  })
}

// As each page of a whole repository's history is read, the next reads on
// from the parents not listed and the branches not read, the newest first
// (a parent by its child's time), ALL_STARTS at most, none twice; before them
// the default branch's own next, or its line waits for every branch with newer
// commits. While a page is read (`reading`), it stays where that one was asked
// from, which may fail and be asked again.
function settleFrontier(entry, reading = false) {
  const listed = new Set(entry.commits.map(commit => commit.sha))
  entry.branches = [...entry.branches, ...entry.unread.flatMap(({ name, sha }) => listed.has(sha) ? [{ name, sha }] : [])]
  entry.unread = entry.unread.filter(head => !listed.has(head.sha))
  if (reading) return entry
  entry.asked ??= new Set()
  const starts = new Map()
  const start = (sha, at) => { if (!entry.asked.has(sha)) starts.set(sha, Math.max(starts.get(sha) ?? Number.NEGATIVE_INFINITY, at ?? 0)) }
  const trunk = firstParentLine(entry.commits, entry.branches.find(branch => branch.name === entry.defaultBranch)?.sha)
  for (const commit of entry.commits) {
    for (const [at, parent] of commit.parents.entries()) if (!listed.has(parent)) start(parent, at === 0 && trunk.has(commit.sha) ? Number.POSITIVE_INFINITY : commit.committedAt)
  }
  for (const head of entry.unread) start(head.sha, head.at)
  entry.next = [...starts].toSorted((a, b) => b[1] - a[1]).slice(0, ALL_STARTS).map(([sha]) => sha)
  for (const sha of entry.next) entry.asked.add(sha)
  entry.more &&= entry.next.length > 0
  return entry
}

// The next page of a history; where it read on from, for its pull requests
// asked again.
function readOn(key, entry, ask, settle) {
  const from = { next: entry.next }
  readMore(entry, {
    held: () => sessionHistories().get(key) === entry,
    ask: () => ask(entry.page + 1, from),
    merge: answer => {
      entry.commits = withNew(entry.commits, answer.commits, commit => commit.sha)
      addPulls(entry, answer.pulls)
      entry.page += 1
      entry.more = answer.more === true
      settle?.(entry)
      askPulls(key, entry, ask, entry.page, from, answer.pullsPending === true)
    },
    error: 'More commits could not be read.', repaint,
  })
}

// A server's answer, its commits and unread branches those naming an id.
const isSha = value => typeof value === 'string' && /^[a-f\d]{40}$/u.test(value)
const isCommit = commit => isSha(commit?.sha) && Array.isArray(commit.parents)
function checked(answer) {
  if (!Array.isArray(answer?.commits)) throw new TypeError('The server answered with no history.')
  const commits = answer.commits.filter(isCommit)
  const unread = Array.isArray(answer.unread) ? answer.unread.filter(head => typeof head?.name === 'string' && isSha(head.sha)) : []
  // The open pull requests' heads.
  const openPulls = Array.isArray(answer.openPulls)
    ? answer.openPulls.filter(pull => Number.isSafeInteger(pull?.number) && isSha(pull.sha)) : []
  return { ...answer, commits, unread, pulls: squashedInto(answer), openPulls }
}
// The pull requests squashed into its commits, each with its own commits.
const squashedInto = answer => Array.isArray(answer?.pulls) ? answer.pulls.filter(pull => isSha(pull?.merge) && Number.isSafeInteger(pull.number) && isSha(pull.head)
  && Array.isArray(pull.commits)).map(pull => ({ ...pull, commits: pull.commits.filter(isCommit) })) : []

// The commits the default branch's `tip` doesn't reach, as `git log --all
// --not <tip>` lists them; only those newer than the oldest of the tip's own
// line read, as one older may be merged where the default branch isn't read yet.
export function unmergedCommits(commits, pulls, tip) {
  const planted = plantedCommits(commits, pulls)
  const bySha = new Map(planted.map(commit => [commit.sha, commit]))
  if (!bySha.has(tip)) return planted
  const merged = new Set()
  for (const queue = [tip]; queue.length > 0;) {
    const sha = queue.pop()
    if (merged.has(sha) || !bySha.has(sha)) continue
    merged.add(sha)
    queue.push(...bySha.get(sha).parents)
  }
  // The oldest of its own line read, unless it goes on to its root.
  let line = bySha.get(tip)
  for (const seen = new Set(); bySha.has(line.parents[0]) && !seen.has(line.sha); line = bySha.get(line.parents[0])) seen.add(line.sha)
  const since = line.parents.length > 0 ? line.committedAt ?? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY
  return planted.filter(commit => !merged.has(commit.sha) && (commit.committedAt ?? Number.NEGATIVE_INFINITY) > since)
}

// The commits drawn of those listed: each a pull request was squashed into
// as the merge it was, its pull request's head its other parent, and that
// one's own commits, each once, marked by the pull request (`pull`).
export function plantedCommits(commits, pulls) {
  if (pulls.length === 0) return commits
  const squashed = new Map(pulls.map(pull => [pull.merge, pull]))
  const listed = new Set(commits.map(commit => commit.sha))
  const own = new Map()
  for (const pull of pulls) for (const commit of pull.commits) if (!listed.has(commit.sha) && !own.has(commit.sha)) own.set(commit.sha, { ...commit, pull: pull.number })
  return [...commits.map(commit => {
    const pull = squashed.get(commit.sha)
    return pull && commit.parents.length === 1 && pull.head !== commit.parents[0] ? { ...commit, parents: [commit.parents[0], pull.head] } : commit
  }), ...own.values()]
}

// Made once: every line formats a date each time it is drawn.
const dateFormat = options => new Intl.DateTimeFormat('en-US', options).format
const monthDay = dateFormat({ month: 'short', day: 'numeric' })
const monthDayYear = dateFormat({ month: 'short', day: 'numeric', year: 'numeric' })
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
// A commit's time as a line has room for: how long ago, within a week, else
// its day, and its year where not this one's.
export function compactTime(at, now = Date.now()) {
  if (at == null) return ''
  const ago = now - at
  if (ago >= -MINUTE && ago < MINUTE) return 'now'
  if (ago > 0 && ago < HOUR) return `${Math.floor(ago / MINUTE)}m`
  if (ago > 0 && ago < DAY) return `${Math.floor(ago / HOUR)}h`
  if (ago > 0 && ago < 7 * DAY) return `${Math.floor(ago / DAY)}d`
  const date = new Date(at)
  return (date.getFullYear() === new Date(now).getFullYear() ? monthDay : monthDayYear)(date)
}

export const timeAgo = (at, className = nothing) => at == null ? nothing
  : html`<time class=${className} datetime=${new Date(at).toISOString()}>${compactTime(at)}</time>`

// The refs naming each commit, by its id, as `--decorate` lists them: the
// default branch first, then branches, then the pull requests whose heads
// they are (squashed or open), then tags.
export function historyRefs({ branches = [], tags = [], pulls = [], openPulls = [] }, defaultBranch) {
  const named = new Map()
  const add = (sha, ref) => named.set(sha, [...named.get(sha) ?? [], ref])
  for (const branch of branches.toSorted((a, b) => Number(b.name === defaultBranch) - Number(a.name === defaultBranch))) {
    add(branch.sha, { kind: 'branch', name: branch.name, main: branch.name === defaultBranch })
  }
  const numbered = new Set()
  for (const { number, sha } of [...pulls.map(pull => ({ number: pull.number, sha: pull.head })), ...openPulls]) {
    if (numbered.has(number)) continue
    numbered.add(number)
    add(sha, { kind: 'pull', name: `#${number}`, number })
  }
  for (const tag of tags) add(tag.sha, { kind: 'tag', name: tag.name })
  return named
}

// The repository's page on GitHub, once its full name is known.
export const githubOf = repo => repo ? `https://github.com/${repo.split('/').map(encodeURIComponent).join('/')}` : null

// A subject, each `#12` in it (as GitHub links them: alone or after a space
// or bracket) linking to it on GitHub (`github`, githubOf's), in a new tab,
// by its issue's address, which GitHub sends on to a pull request's.
export function subjectLinks(subject, github) {
  if (!github) return subject
  const parts = []
  let at = 0
  for (const match of subject.matchAll(/(?<=^|[\s([])#(\d+)\b/gu)) {
    parts.push(subject.slice(at, match.index), html`<a href=${`${github}/issues/${match[1]}`} target="_blank" rel="noopener noreferrer"
      tabindex="-1">${match[0]}</a>`)
    at = match.index + match[0].length
  }
  return at === 0 ? subject : [...parts, subject.slice(at)]
}

const laneX = lane => EDGE + lane * LANE
const rowY = row => row * ROW + ROW / 2
const graphWidth = layout => EDGE * 2 + (layout.width - 1) * LANE

// A line from a lane at a row to a lane at the next: straight down, or
// curving across between them.
function segmentPath({ row, from, to }) {
  const [x1, x2, y1, y2] = [laneX(from), laneX(to), rowY(row), rowY(row + 1)]
  if (x1 === x2) return `M${x1} ${y1}V${y2}`
  const middle = (y1 + y2) / 2
  return `M${x1} ${y1}C${x1} ${middle} ${x2} ${middle} ${x2} ${y2}`
}

// A parent not listed: a short dotted line on from its child, down its lane
// or aside.
const stubPath = ({ row, col, straight }) => straight
  ? `M${laneX(col)} ${rowY(row) + 6}v${ROW * .55}` : `M${laneX(col) + 4} ${rowY(row) + 5}l${LANE * .6} ${ROW * .5}`

// The graph of `layout` (history-graph.js historyLayout), its first `drawn`
// rows, `shown` the commit to mark: the lines of each color as one path, then
// the nodes over them.
function historyGraph(layout, shown, drawn) {
  // Each color's `lines` (each drawn by `path`) as one path, of `kind`.
  const paths = (lines, path, kind = '') => {
    const parts = Array.from({ length: LANE_COLORS }, () => [])
    for (const line of lines) if (line.row < drawn) parts[line.color].push(path(line))
    return parts.map((ds, color) => ds.length > 0 ? svg`<path class=${`${kind}lane-${color}`} d=${ds.join('')}/>` : nothing)
  }
  return html`<svg class="history-graph" width=${graphWidth(layout)} height=${drawn * ROW} aria-hidden="true">
    ${paths(layout.segments, segmentPath)}
    ${paths(layout.stubs, stubPath, 'history-stub ')}
    ${layout.rows.slice(0, drawn).map(({ commit, col, color }, row) => svg`<circle class=${`lane-${color}${commit.sha === shown ? ' is-shown' : ''}`} cx=${laneX(col)} cy=${rowY(row)}
      r=${commit.sha === shown ? 4.5 : commit.parents.length > 1 ? 3 : 3.5}/>`)}
  </svg>`
}

// A commit's refs as chips in its line's `color`: the first few, then how
// many more, named in its tooltip. A pull request's opens it on GitHub.
function refChips(refs, color, revision, github) {
  if (!refs?.length) return nothing
  const chip = ref => {
    const classes = classMap({ 'history-ref': true, [`is-${ref.kind}`]: true, 'is-default': ref.main === true,
      'is-shown': ref.kind === revision.kind && ref.name === revision.name })
    const label = html`${ref.kind === 'tag' ? appMarkup(TAG_ICON_SVG) : ref.kind === 'pull' ? appMarkup(PULL_ICON_SVG) : nothing}<span>${ref.name}</span>`
    return ref.kind === 'pull' && github ? html`<a class=${classes} href=${`${github}/pull/${ref.number}`} target="_blank" rel="noopener noreferrer" tabindex="-1"
      aria-label=${`Pull request ${ref.name} on GitHub`}>${label}</a>` : html`<span class=${classes}>${label}</span>`
  }
  const rest = refs.slice(MAX_REFS)
  return html`<span class="history-refs" style=${styleMap({ '--ref': `var(--lane-${color})` })}>${refs.slice(0, MAX_REFS).map(chip)}${rest.length > 0
    ? html`<span class="history-ref is-more" data-tooltip=${rest.map(ref => ref.name).join(', ')}>+${rest.length}</span>` : nothing}</span>`
}

// The history `repository` shows in `mode`; every branch's refused for want
// of a sign-in falls back to the revision's. Shown at once (`now`), its branches
// and squashed pull requests as they come, but for Unmerged's, which are told by them.
function readHistory(repository, mode) {
  const { repoId, commit, path } = repository
  const every = mode === 'all' || mode === 'unmerged'
  const key = every ? `all\0${repoId}` : `${repoId}\0${commit}\0${path}`
  const ask = (page, held, asked) => fetchRepositoryHistory(repoId, every ? '' : commit, path, { page, all: every, ...asked,
    ...mode === 'path' || mode === 'unmerged' || asked?.only ? {} : { now: true }, ...mode !== 'path' && page > 1 ? { from: held.next } : {} }).then(answer => {
    if (asked?.only) return { pulls: squashedInto(answer), pullsPending: answer?.pullsPending }
    if (!every && answer?.commit !== commit) throw new Error('The server answered with another revision\'s history.')
    return checked(answer)
  })
  const settle = mode === 'path' ? null : settleFrontier
  const entry = historyRead(key, ask, settle, every)
  // Every branch's, as the server kept them, missing the commit shown (the
  // squashed pull requests' planted too): read again, afresh, once no answer
  // waited for may tell it.
  if (every && entry.status === 'ready' && !awaiting(entry) && !entry.sought.has(commit)
    && !plantedCommits(entry.commits, entry.pulls ?? []).some(item => item.sha === commit)) {
    refreshHistory(key, entry, ask, settle, commit)
  }
  if (every && entry.status === 'error' && entry.code === 'github-token-required') {
    allRefused.add(repoId)
    return readHistory(repository, 'revision')
  }
  return { mode, key, entry, more: () => readOn(key, entry, ask, settle) }
}

// What Replay plays (repository-replay.js): the history of the revision a
// directory shows (a directory's below the root), as Commits keeps it;
// `element` drawn again as it is read while it watches.
export const revisionHistory = repository => readHistory(repository, repository.path ? 'path' : 'revision')
export const watchHistories = element => { shownHistories.add(element) }
export const unwatchHistories = leaves
export function rereadHistory(key) {
  sessionHistories().delete(key)
  repaint()
}

const readNote = text => html`<span class="activity-updating" role="status">${text}</span>`

class RepositoryHistory extends Shown {
  static properties = { refs: { attribute: false } }

  constructor() {
    super()
    this.refs = null
    this._drawn = null
    this._mode = null
    this._lines = LINES
    this._stop = null
    whileConnected(this, signal => { window.addEventListener('beforeprint', () => this.drawAll(), { signal }) })
  }

  willUpdate(changed) {
    if (changed.has('repository') && changed.get('repository')?.repoId !== this.repository?.repoId) this._lines = LINES
  }

  // More lines drawn as the end of those drawn nears; all drawn, older commits
  // read as their button does, but not for Unmerged, a page of which may add no
  // line, and would read the whole history on its own.
  updated() {
    // Its line gone, the commit shown's button is the stop, else the first line's.
    if (this._stop && !this._stop.isConnected) this._stop = this.querySelector('.history-row.is-shown .history-commit') ?? this.querySelector('.history-commit')
    // The commit shown, its line drawn since, may be a stop too.
    if (this._stop) this.stopAt(this._stop)
    const end = this.querySelector('.history-end')
    if (end) this.watchEnd(end, () => this.drawMore(end.closest('.history-scroll')))
    else this.watchMore(() => this._mode !== 'unmerged')
  }

  // LINES more, or at once to a screen past where `scroll` jumped to.
  drawMore({ scrollTop, clientHeight }) {
    this.draw(Math.max(this._lines + LINES, Math.ceil((scrollTop + 2 * clientHeight) / ROW)))
  }

  draw(lines) {
    this._lines = lines
    this.requestUpdate()
  }

  // Every line held, before returning: neither End's focus nor the printer waits.
  drawAll() {
    const held = this._drawn?.layout.rows.length ?? 0
    if (this._lines >= held) return
    this.draw(held)
    this.performUpdate()
  }

  mode() {
    const { repoId, path } = this.repository
    if (path) return 'path'
    sessionHistories()
    return allRefused.has(repoId) ? 'revision' : preferred
  }

  history(mode) {
    return readHistory(this.repository, mode)
  }

  // Laid out again only as what it draws changes.
  layout(mode, entry, defaultBranch) {
    const drawn = this._drawn
    if (drawn?.commits === entry.commits && drawn.pulls === entry.pulls && drawn.mode === mode && drawn.defaultBranch === defaultBranch) return drawn.layout
    const linear = mode === 'path'
    const defaultTip = entry.branches.find(branch => branch.name === defaultBranch)?.sha
    const ordered = linear ? entry.commits : historyOrder(mode === 'unmerged' ? unmergedCommits(entry.commits, entry.pulls ?? [], defaultTip)
      : plantedCommits(entry.commits, entry.pulls ?? []))
    const tip = mode === 'all' ? defaultTip : mode === 'revision' ? ordered[0]?.sha : null
    const layout = historyLayout(ordered, { linear, trunk: tip && !linear ? firstParentLine(ordered, tip) : null, colors: LANE_COLORS })
    // The lines drawn stay so, however many come above them: the scroll keeps its place by them.
    if (drawn?.mode === mode) {
      const last = drawn.layout.rows[Math.min(this._lines, drawn.layout.rows.length) - 1]?.commit.sha
      this._lines = Math.max(this._lines, layout.rows.findIndex(row => row.commit.sha === last) + 1)
    }
    this._drawn = { commits: entry.commits, pulls: entry.pulls, mode, defaultBranch, layout }
    return layout
  }

  pick(mode) {
    preferred = mode
    this._lines = LINES
    repaint()
  }

  // A commit shown in its place, the view staying on Commits, named by the
  // branch, the default first, else the tag, naming it.
  open(commit, refs) {
    const { repoId, repo, path } = this.repository
    const ref = refs?.find(item => item.kind === 'branch') ?? refs?.find(item => item.kind === 'tag')
    navigateToRepositoryCode({ repoId, repo, path, commit: commit.sha, bundleTab: 'commits', ...ref ? { revision: { kind: ref.kind, name: ref.name } } : {} })
  }

  // `item`, reached by keys or clicked, as the list's one stop for Tab.
  stopAt(item) {
    this._stop = item
    for (const each of this.querySelectorAll(`.history-row :is(${LINE_KEYS})[tabindex="0"]`)) each.tabIndex = -1
    item.tabIndex = 0
  }

  // Up / down / Home / End move between lines' buttons, left and right along
  // a line; End to the last held, all drawn for it.
  keydown(event) {
    if (event.key === 'End') this.drawAll()
    const lines = [...this.querySelectorAll('.history-row')]
    const line = event.target.closest('.history-row')
    const own = line ? [...line.querySelectorAll(LINE_KEYS)] : []
    const at = own.indexOf(event.target)
    if (at === -1) return
    const along = { ArrowLeft: -1, ArrowRight: 1 }[event.key]
    const across = { ArrowUp: -1, ArrowDown: 1 }[event.key]
    const to = along ? own[at + along]
      : (across ? lines[lines.indexOf(line) + across] : { Home: lines[0], End: lines.at(-1) }[event.key])?.querySelector('.history-commit')
    if (!to) return
    event.preventDefault()
    this.stopAt(to)
    to.focus()
  }

  render() {
    if (!this.repository) return nothing
    const { mode, key, entry, more } = this.history(this.mode())
    this._mode = mode
    // What Unmerged lists goes by every branch, and by the squashed pull requests: said not to be told yet, or,
    // till an ask for them is answered, waited for.
    const looking = mode === 'unmerged' && entry.pullsTries?.size > 0
    const ready = entry.status === 'ready' && !(mode === 'unmerged' && (entry.partial || (asksPulls(entry) && !entry.looked && this._drawn?.mode !== mode)))
    const defaultBranch = mode === 'all' || mode === 'unmerged' ? entry.defaultBranch : this.refs?.status === 'ready' ? this.refs.value.defaultBranch ?? null : null
    const layout = ready ? this.layout(mode, entry, defaultBranch) : null
    // The commits listed (those not merged, the branches not merged's), and the branches naming them.
    const listed = mode === 'unmerged' ? layout?.rows.length ?? 0 : entry.commits?.length ?? 0
    const unmerged = mode === 'unmerged' && layout ? new Set(layout.rows.map(row => row.commit.sha)) : null
    const branches = ready && mode === 'all' && !entry.partial ? entry.branches.length : unmerged ? entry.branches.filter(branch => unmerged.has(branch.sha)).length : 0
    const count = ready && !looking ? `${listed}${entry.more || entry.cut || entry.partial ? '+' : ''} commit${listed === 1 ? '' : 's'}` : ''
    const refused = allRefused.has(this.repository.repoId)
    return html`<div class="history-bar">
        ${activityPicker('commits')}
        ${mode === 'path' ? html`<span class="history-scope">Commits touching <code>${this.repository.path}</code></span>`
          : refused ? html`<span class="history-scope">Every branch needs your GitHub sign-in.</span>`
          : modeButtons('Branches', [['all', 'All branches'], ['unmerged', 'Unmerged']], mode, picked => () => this.pick(picked), { spaced: true })}
        ${ready ? entry.partial ? readNote(entry.failed ? `The other branches could not be read. ${entry.failed}` : 'Reading the other branches…')
          : looking ? readNote(asksPulls(entry) ? 'Looking up merged pull requests…' : 'Some may be merged.') : staleNote(entry) : nothing}
        ${count ? html`<span class="history-summary">${count}${branches > 0 ? ` on ${branches} branch${branches === 1 ? '' : 'es'}` : ''}</span>` : nothing}
      </div>
      ${ready ? this.renderCommits(mode, entry, more, layout, defaultBranch)
        : readingBody(entry.partial && entry.failed ? { status: 'error', error: entry.failed } : entry, 'Reading the history…', () => rereadHistory(key))}`
  }

  renderCommits(mode, entry, more, layout, defaultBranch) {
    if (layout.rows.length === 0 && !(mode === 'unmerged' && (entry.more || entry.moreError))) {
      return html`<div class="bundles-slide-placeholder">${mode === 'unmerged' ? 'Every branch read is merged.' : 'No commits.'}</div>`
    }
    const shown = this.repository.commit
    const revision = shownRevision(this.repository, this.refs)
    const named = historyRefs(entry, defaultBranch)
    const lines = layout.rows.slice(0, this._lines)
    const hidden = layout.rows.length - lines.length
    // The list's stop for Tab: the commit shown, else, or while it isn't drawn, the first.
    const focused = Math.max(0, lines.findIndex(line => line.commit.sha === shown))
    const github = githubOf(this.repo ?? this.repository.repo)
    return html`<div class="history-scroll">
      ${mode === 'all' && !awaiting(entry) && !layout.rows.some(row => row.commit.sha === shown) ? html`<p class="history-note">
        <code>${shown.slice(0, 7)}</code> isn’t among these commits.</p>` : nothing}
      <div class="history-lines" style=${styleMap({ '--history-graph': `${graphWidth(layout)}px` })}>
        ${historyGraph(layout, shown, lines.length)}
        <ol class="history-list" aria-label="Commits" @keydown=${this.keydown}>${keyed(mode, repeat(lines, line => line.commit.sha, ({ commit, color }, row) => {
          const refs = named.get(commit.sha)
          const short = commit.sha.slice(0, 7)
          return html`<li class=${classMap({ 'history-row': true, 'is-shown': commit.sha === shown })}>
            ${github ? html`<a class="history-sha" href=${`${github}/commit/${commit.sha}`} target="_blank" rel="noopener noreferrer" tabindex="-1"
              aria-label=${`Commit ${short} on GitHub`}>${short}</a>` : html`<code class="history-sha">${short}</code>`}
            ${refChips(refs, color, revision, github)}
            <span class="history-subject" id=${`history-subject-${commit.sha}`}>${subjectLinks(commit.subject || '(no message)', github)}</span>
            <button type="button" class="history-commit" id=${`history-commit-${commit.sha}`} tabindex=${row === focused ? 0 : -1}
              aria-labelledby=${`history-subject-${commit.sha} history-commit-${commit.sha}`} aria-current=${commit.sha === shown ? 'true' : nothing}
              @click=${event => { this.stopAt(event.currentTarget); this.open(commit, refs) }}>
              <span class="history-author">${commitAuthors(commit.authorLogin, commit.authorName, commit.coauthors)}</span>
              ${commit.committedAt == null ? html`<span class="history-time"></span>` : timeAgo(commit.committedAt, 'history-time')}
            </button>
          </li>`
        }))}</ol>
        ${hidden > 0 ? html`<div class="history-end" style=${styleMap({ height: `${hidden * ROW}px` })}></div>` : nothing}
      </div>
      ${entry.cut ? html`<p class="history-note">Only the first 5,000 branches by name are read.</p>` : nothing}
      ${hidden > 0 ? nothing : moreButton(entry, more, 'Older commits')}
    </div>`
  }
}
if (!customElements.get('repository-history')) customElements.define('repository-history', RepositoryHistory)
