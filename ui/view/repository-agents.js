// The code viewer's Agents tab: the sessions of Claude, Codex and the agents
// the server knows by their GitHub Apps, reconstructed (agent-tasks.ts) from
// the repository's pull requests, commits, branches and issues, each read apart
// and shown as it comes, the last year's of itself.
import { LitElement, html, nothing, svg } from 'lit'
import { agentSessions } from '../../common/managed/agent-tasks.ts'
import { fetchRepositoryAgents } from './client-managed.js'
import { timeAgo } from './repository-history.js'
import { BRANCH_ICON, COMMIT_ICON, PULL_ICON, agentIcon, agentName, changedLines, knowAgents, sessionLink } from './repository-tiles.js'
import { activityPicker, activitySubtab, pickActivitySubtab, watchActivitySubtabs } from './repository-activity.js'
import { commitAgent, githubUser, githubUserName } from './github-users.js'
import { RETRY_MS, askedAgain, askedWith, filtered, modeButtons, moreButton, readingBody, sessionKept, shownElements, staleOf, staleText, withNew } from './activity-reads.js'
import { grouped, plural } from './count.js'

const APP_AGENT = /^[a-z][a-z\d-]{0,31}$/u
// An app agent's avatar, as the server serves it: a GitHub App's or account's.
const AGENT_AVATAR = /^(?:app|user)-[1-9]\d{0,11}$/u
const MAX_CHIPS = 12

// What is read, each apart, and the tab's name for it where it could not be.
const PARTS = { pulls: 'pull requests', commits: 'commits', branches: 'branches', issues: 'issues' }
// Those read past the last year a page at a time, as the list's end nears, till
// QUIET_PAGES in a row add no session: most of what is older is no agent's.
const OLDER = ['pulls', 'commits']
const QUIET_PAGES = 10
// How many tiles show at first, and how many more each time their end nears.
const TILES = 60

const agentReads = sessionKept(new Map())
const { Shown, repaint, showing } = shownElements(LitElement)
watchActivitySubtabs(tab => { if (tab === 'agents') repaint() })

const appAgent = id => typeof id === 'string' && APP_AGENT.test(id) && !['claude', 'codex', 'all'].includes(id)
const signed = item => Array.isArray(item?.signals?.sessions) && Array.isArray(item.signals.tasks)
// An artifact's app agents, by id.
const marked = item => ({ ...item, signals: { ...item.signals, agents: Array.isArray(item.signals.agents) ? item.signals.agents.filter(appAgent) : [] } })
const WELL_FORMED = {
  pulls: items => items.filter(pull => Number.isSafeInteger(pull?.number) && typeof pull.title === 'string' && Array.isArray(pull.closes) && signed(pull)).map(marked),
  commits: items => items.filter(commit => typeof commit?.oid === 'string' && /^[a-f\d]{40}$/u.test(commit.oid) && signed(commit)).map(marked),
  branches: items => items.filter(branch => typeof branch?.name === 'string' && signed(branch)).map(marked),
  issues: items => items.filter(issue => Number.isSafeInteger(issue?.number)),
}
const amount = value => Number.isSafeInteger(value) && value > 0 ? value : 0

// A server's answer of a `part`, its artifacts those naming a number, id or
// name, and the agents it knows by their GitHub Apps or accounts, each by id,
// name and avatar; an artifact's those of them it names.
function checked(part, answer) {
  if (!Array.isArray(answer?.[part])) throw new TypeError(`The server answered with no ${PARTS[part]}.`)
  const agents = (Array.isArray(answer.agents) ? answer.agents : []).filter(agent => appAgent(agent?.id) && typeof agent.name === 'string' && agent.name.trim()
    && (agent.avatar === undefined || (typeof agent.avatar === 'string' && AGENT_AVATAR.test(agent.avatar))))
    .map(({ id, name, avatar }) => [id, { id, name: name.trim().slice(0, 64), avatar: avatar ?? null }])
  return { items: WELL_FORMED[part](answer[part]), agents: [...new Map(agents).values()], after: typeof answer.after === 'string' ? answer.after : null, stale: staleOf(answer),
    reading: part === 'commits' ? Number.isSafeInteger(answer.reading) ? answer.reading : null : answer.reading === true,
    read: amount(answer.read), past: amount(answer.past), highest: amount(answer.highest) }
}

// A part as it is read: `asked`, being asked for, again when `until` has passed;
// `next`, where the year's pull requests read on from, while they do
// (`reading`); `after`, where those past the year do, null where none are left;
// `quiet`, the pages past it in a row that added no session. Of the pull
// requests, how many were read of the year's (`read`), and past it (`past`),
// and the highest number of them.
const newPart = () => ({ status: 'loading', asked: false, until: 0, error: null, stale: null, updating: false, tries: 0, reading: null, next: null, after: null, paged: false,
  quiet: 0, read: 0, past: 0, highest: 0 })
const timeOf = cursor => Number(cursor.split('.', 1)[0])

// Whether some of the last year of a part is not read yet, and whether that is
// being read, or is to be of itself.
const yearLeft = part => part.status !== 'ready' || (part.reading ?? false) !== false
const readsOn = part => !part.error && yearLeft(part)

// When the pull requests are read back to: null, all of them.
function pullsReadTo({ status, reading, next, after }) {
  if (status !== 'ready') return Number.POSITIVE_INFINITY
  if (reading) return next === null ? Number.POSITIVE_INFINITY : timeOf(next)
  return after === null ? null : timeOf(after)
}

// The sessions what `entry` holds makes: where pull requests are left to read,
// those of branches alone older than the oldest read wait.
const reconstructed = entry => { entry.sessions = agentSessions(entry, { branchesSince: pullsReadTo(entry.parts.pulls) }) }

// What a part's answer tells added to what `entry` holds of it: the latest
// (`cursor` null), or those from `cursor` on, of the year's (`older` false) or
// past it.
const MERGES = {
  pulls(entry, part, { items, stale, reading: left, after, read, past, highest }, cursor, older) {
    entry.pulls = cursor === null ? withNew(items, entry.pulls, pull => pull.number) : withNew(entry.pulls, items, pull => pull.number)
    Object.assign(part, { read: Math.max(part.read, read), past: part.past + past, highest: Math.max(part.highest, highest) })
    if (older) { part.after = after; return }
    // The year read before, the latest told again go on from where it did.
    const whole = cursor === null && !yearLeft(part)
    const reading = left && !whole
    const further = after !== part.next
    Object.assign(part, { reading, next: reading ? after : null })
    if (!left && (!part.paged || after === null)) part.after = after
    if (!reading) askedAgain(part, cursor === null ? stale : part.stale, part, repaint)
    else if (further) Object.assign(part, { stale: cursor === null ? stale : part.stale, updating: true, tries: 0, until: 0 })
    else askedAgain(part, part.stale ?? Date.now(), part, repaint)
  },
  // The server reads the year on behind an answer of part of it (`reading`, how
  // many so far), till one holds it whole, in place of all it told before.
  commits(entry, part, { items, stale, reading, after }, cursor, older) {
    if (older) {
      entry.older = withNew(entry.older, items, commit => commit.oid)
      entry.commits = withNew(entry.commits, items, commit => commit.oid)
      part.after = after
      return
    }
    entry.commits = withNew(items, reading === null ? entry.older : entry.commits, commit => commit.oid)
    if (reading === null && (!part.paged || after === null)) part.after = after
    askedAgain(part, reading === null ? stale : stale ?? Date.now(), part, repaint, reading !== null && reading > (part.reading ?? 0))
    part.reading = reading
  },
  branches(entry, part, { items, stale }) {
    entry.branches = items
    askedAgain(part, stale, part, repaint)
  },
  issues(entry, part, { items, stale }) {
    entry.issues = items
    askedAgain(part, stale, part, repaint)
  },
}

// Asks for a part of `repoId`'s, what it tells shown as it lands. One failing
// keeps what is shown, and says why where that is not all there was to show.
function ask(repoId, entry, name, asked, older = false) {
  const cursor = asked.after ?? null, part = entry.parts[name]
  Object.assign(part, { asked: true, error: null })
  const held = () => agentReads().get(repoId) === entry
  fetchRepositoryAgents(repoId, name, asked).then(told => {
    if (!held()) return null
    const answer = checked(name, told)
    if (answer.agents.length > 0) {
      knowAgents(answer.agents)
      entry.agents = answer.agents
    }
    const before = entry.sessions.length
    MERGES[name](entry, part, answer, cursor, older)
    part.status = 'ready'
    if (cursor === null) part.landed = Date.now()
    if (yearLeft(part) && !part.updating) part.error = `Not all of the last year’s ${PARTS[name]} could be read.`
    reconstructed(entry)
    if (older) Object.assign(part, { paged: true, quiet: entry.sessions.length > before ? 0 : part.quiet + 1 })
    return null
  }).catch(err => {
    // Let go of as the tab was left, it is asked for as it is drawn next.
    if (asked.again && err?.name === 'AbortError') return
    if (asked.again) askedAgain(part, part.stale, part, repaint)
    else part.until = Math.max(part.until, Date.now() + (older ? 0 : RETRY_MS))
    if (err?.name !== 'AbortError' && (yearLeft(part) || older) && !(asked.again && part.updating)) part.error = err?.message || `The agents’ ${PARTS[name]} could not be read.`
  }).finally(() => {
    part.asked = false
    if (held()) repaint()
  })
}

// What is held of `repoId`, each part asked for that is due: as drawn, so none
// reads on that no longer shows.
function agentsRead(repoId) {
  const kept = agentReads()
  if (!kept.has(repoId)) {
    kept.set(repoId, { pulls: [], commits: [], branches: [], issues: [], older: [], agents: [], sessions: [],
      parts: Object.fromEntries(Object.keys(PARTS).map(name => [name, newPart()])) })
  }
  const entry = kept.get(repoId)
  showing.shows(repoId)
  for (const [name, part] of Object.entries(entry.parts)) {
    if (part.asked) continue
    const asked = part.next === null ? askedWith(part, showing) : { after: part.next }
    if (Date.now() >= part.until) ask(repoId, entry, name, asked)
  }
  return entry
}

// Whether the last year of a part is read, and more past it is not.
const olderLeft = part => !yearLeft(part) && part.after !== null
// A page past the year of each part any is left of; `clicked`, though one
// failed, or QUIET_PAGES added no session.
function readOlder(repoId, entry, clicked = false) {
  let asked = false
  for (const name of OLDER) {
    const part = entry.parts[name]
    if (!olderLeft(part) || part.asked || (!clicked && (part.error || part.quiet >= QUIET_PAGES))) continue
    if (clicked) part.quiet = 0
    ask(repoId, entry, name, { after: part.after }, true)
    asked = true
  }
  if (asked) repaint()
}

// Those of `sessions` of `agent` ('all' for every one's), and matching every
// word of `filter`: in a title, author (a login, or its user's name),
// branch, pull request, commit, issue or session id.
export const filterSessions = (sessions, agent, filter) => filtered(sessions.filter(session => agent === 'all' || session.agents.includes(agent)), filter, session => [
  session.title, ...session.authors, ...session.authors.map(githubUserName), ...session.branches, ...session.sessions, ...session.tasks,
  ...session.pulls.flatMap(pull => [`#${pull.number}`, pull.title]), ...session.commits.flatMap(commit => [commit.oid.slice(0, 7), commit.title]),
  ...session.issues.flatMap(issue => [`#${issue.number}`, issue.title])])

const TILE_STATES = { open: 'open', merged: 'merged', closed: 'closed', branch: 'draft' }
// The app agents with a session among those read; the picker puts Claude and
// Codex first, the stats at the bar's end last.
const appAgentsOf = entry => (entry.agents ?? []).map(agent => agent.id).filter(agent => (entry.sessions ?? []).some(session => session.agents.includes(agent)))
const agentsOf = entry => ['claude', 'codex', ...appAgentsOf(entry)]
// What an agent did, by icon: the pull requests it opened, the branches it
// pushed, and its commits to the default branch no pull request merged.
const STATS = [
  ['pulls', PULL_ICON, 'pull request', 'pull requests'],
  ['branches', BRANCH_ICON, 'branch', 'branches'],
  ['commits', COMMIT_ICON, 'commit to the default branch without a pull request', 'commits to the default branch without a pull request'],
]

// The percent of the repository's pull requests read, of the numbers up to the
// highest (issues' among them, so it may undercount), short of 100 while any
// are left to read.
export function pullsReadShare(part) {
  if (!yearLeft(part) && part.after === null) return 100
  return part.highest > 0 ? Math.min(99, Math.floor(100 * (part.read + part.past) / part.highest)) : 0
}

// A ring filling as `share` percent of them are read, the percent in it, a check
// once all are, what it counts (`label`) its tooltip; pulsing while any are
// being read (`reading`).
function readGauge(share, label, reading) {
  const length = 2 * Math.PI * 9
  return html`<span class=${`history-summary read-gauge${reading ? ' is-reading' : ''}`} role="progressbar" aria-valuemin="0" aria-valuemax="100"
    aria-valuenow=${share} aria-label=${label} data-tooltip=${label}>
    <svg class="read-gauge-ring" viewBox="0 0 22 22" aria-hidden="true"><circle class="read-gauge-track" cx="11" cy="11" r="9"/>${share > 0
      ? svg`<circle class="read-gauge-arc" cx="11" cy="11" r="9" transform="rotate(-90 11 11)" stroke-dasharray=${`${length * share / 100} ${length}`}/>` : nothing}</svg>
    ${share === 100 ? html`<svg class="read-gauge-check" viewBox="0 0 16 16" aria-hidden="true"><path d="m4.25 8.5 2.5 2.5 5-5.5"/></svg>`
      : html`<span class="read-gauge-value" aria-hidden="true">${share}%</span>`}</span>`
}

// How many pull requests, branches and commits to the default branch
// without one `agent`'s `sessions` hold.
export function agentStats(sessions, agent) {
  const its = sessions.filter(session => session.agents.includes(agent))
  return { pulls: its.reduce((sum, session) => sum + session.pulls.length, 0), branches: new Set(its.flatMap(session => session.branches)).size,
    commits: its.reduce((sum, session) => sum + session.commits.length, 0) }
}

// The tab's body, for the repository a directory shown (`repository`, an
// entry's) is in, by its full name (`repo`, repository-code.js
// repositoryFullName, once known).
class RepositoryAgents extends Shown {
  static properties = { _filter: { state: true }, _tiles: { state: true } }

  constructor() {
    super()
    this._filter = ''
    this._tiles = TILES
  }

  willUpdate(changed) {
    if (changed.has('repository') && changed.get('repository')?.repoId !== this.repository?.repoId) this._tiles = TILES
  }

  updated() {
    this.watchEnd(this.querySelector('.agents-end'), () => this.nearEnd())
  }

  read() {
    return agentsRead(this.repository.repoId)
  }

  // As the list's end nears, more of its tiles, then, all shown, the work past
  // the last year; not while a filter picks among those read.
  nearEnd() {
    const entry = this.read()
    if (this.shownSessions(entry).length > this._tiles) this._tiles += TILES
    else if (!this._filter.trim()) readOlder(this.repository.repoId, entry)
  }

  // Every agent's sessions, or one's, as its route's sub-tab names it
  // (repository-activity.js); one whose sessions are none of those read
  // now, all.
  picked(entry) {
    const named = activitySubtab('agents')
    return agentsOf(entry).includes(named) ? named : 'all'
  }

  shownSessions(entry) {
    return filterSessions(entry.sessions, this.picked(entry), this._filter)
  }

  pick(agent) {
    this._tiles = TILES
    pickActivitySubtab(this.repository, 'agents', agent)
  }

  render() {
    if (!this.repository) return nothing
    const entry = this.read()
    const parts = Object.values(entry.parts)
    const { pulls } = entry.parts
    // The first of them to tell a session shows it.
    const ready = pulls.status === 'ready' || entry.sessions.length > 0
    const reading = parts.some(readsOn)
    const sessions = entry.sessions
    const more = parts.some(part => yearLeft(part) || part.after !== null)
    const counted = agent => ready ? html`<span class="n">${(agent === 'all' ? sessions : sessions.filter(session => session.agents.includes(agent))).length}${more ? '+' : ''}</span>` : nothing
    const picked = this.picked(entry)
    // What was read a while ago is said by the ring as it is read again, the bar
    // not moved for it; and in words once that is given up on.
    const stale = parts.flatMap(part => part.stale ?? [])
    const updating = parts.some(part => part.stale !== null && part.updating)
    const told = stale.length > 0 ? staleText(Math.min(...stale), updating) : null
    const read = pulls.read + pulls.past
    return html`<div class="history-bar issues-bar">
        ${activityPicker('agents')}${modeButtons('Agents', [['all', html`All${counted('all')}`], ...agentsOf(entry).map(agent => [agent, html`${agentIcon(agent)}${agentName(agent)}${counted(agent)}`])],
          picked, agent => () => this.pick(agent), { kindOf: agent => agent === 'all' ? nothing : `agent-pick is-${agent}`, spaced: true })}<input class="issues-filter" type="search" placeholder="Filter" aria-label="Filter the sessions read" .value=${this._filter}
          @input=${event => { this._filter = event.target.value; this._tiles = TILES }}>
        ${ready ? this.renderStats(entry) : nothing}
        ${ready ? readGauge(pullsReadShare(pulls), `${plural(read, 'pull request')} read${told && updating ? `. ${told}` : ''}`,
          reading || Boolean(told && updating) || (pulls.asked && olderLeft(pulls))) : nothing}
        ${ready && told && !updating ? html`<span class="activity-updating" role="status">${told}</span>` : nothing}
      </div>
      ${ready ? this.renderSessions(entry, this.shownSessions(entry), picked, reading)
        : readingBody({ status: pulls.error ? 'error' : 'loading', error: pulls.error }, 'Reading what the agents did…', () => this.retry(entry))}`
  }

  // Every part that failed asked for again.
  retry(entry) {
    for (const part of Object.values(entry.parts)) if (part.error) Object.assign(part, { error: null, tries: 0, until: 0 })
    repaint()
  }

  // Each agent with a session among those read, its mark and what it did,
  // each by its icon and count, "+" where pages are left to read: pull
  // requests', which a branch alone may wait for, or commits'.
  renderStats(entry) {
    const [pulls, commits] = OLDER.map(name => yearLeft(entry.parts[name]) || entry.parts[name].after !== null)
    const left = { pulls, branches: pulls, commits }
    const shown = agent => entry.sessions.some(session => session.agents.includes(agent))
    return html`<span class="agent-totals">${[...appAgentsOf(entry), 'claude', 'codex'].filter(shown).map(agent => {
      const stats = agentStats(entry.sessions, agent)
      return html`<span class="agent-stats" role="group" aria-label=${agentName(agent)}>
        <span class=${`agent-mark is-${agent}`}>${agentIcon(agent)}</span>
        ${STATS.filter(([kind]) => stats[kind] > 0).map(([kind, glyph, one, many]) => {
          const count = `${grouped(stats[kind])}${left[kind] ? '+' : ''}`
          const name = `${count} ${stats[kind] === 1 && !left[kind] ? one : many}`
          return html`<span class="agent-stat" role="img" aria-label=${name} data-tooltip=${name}>${glyph}${count}</span>`
        })}
      </span>`
    })}</span>`
  }

  renderSessions(entry, shown, picked, reading) {
    const what = picked === 'all' ? 'agents\' sessions' : `${agentName(picked)} sessions`
    return html`<div class="issues-scroll">
      ${shown.length > 0 ? html`<ol class="issues-grid" aria-label="Sessions">${shown.slice(0, this._tiles).map(session => this.renderSession(session))}</ol>`
        : reading ? nothing
        : html`<p class="history-note">${entry.sessions.length > 0 && this._filter.trim() ? `None of the ${what} read match.` : `No ${what} among those read.`}</p>`}
      ${this.renderEnd(entry, shown.length > this._tiles, reading)}
    </div>`
  }

  // Under the tiles: the rest of them, or of what is read, coming as this nears;
  // else why not, a click trying again, or reading on.
  renderEnd(entry, hidden, reading) {
    if (hidden) return html`<div class="agents-end"></div>`
    const errors = [...new Set(Object.values(entry.parts).flatMap(part => part.error ?? []))]
    const older = OLDER.map(name => entry.parts[name]).filter(olderLeft)
    if (errors.length > 0) return moreButton({ moreError: errors.join(' ') }, () => this.retry(entry), 'Retry', 'history-more issues-more')
    if (reading) return html`<p class="history-note agents-reading" role="status">Reading what the agents did…</p>`
    if (older.length === 0) return nothing
    const asked = older.some(part => part.asked)
    if (!asked && (this._filter.trim() || older.every(part => part.quiet >= QUIET_PAGES))) {
      return moreButton({ more: true }, () => readOlder(this.repository.repoId, entry, true), 'Read older', 'history-more issues-more')
    }
    return html`<p class="history-note agents-end agents-reading" role="status">${asked ? 'Reading older work…' : ''}</p>`
  }

  // A session clicked, its card or title, opens its popup; a pull request or
  // issue of it, that one's; a commit opens on GitHub.
  openSession(event, session) {
    if (!event.target?.closest?.('.agent-chip.is-commit')) this.openPopup(event, { session })
  }

  openItem(event, itemNumber, preview) {
    if (this.openPopup(event, { number: itemNumber, preview })) event.stopPropagation()
  }

  // A single task's age and lines sit beside its chip; each chip carries how
  // many follow it, seen only past the last shown (report.css).
  renderSession(session) {
    const repo = this.repo ?? this.repository.repo
    const link = sessionLink(session, repo)
    const author = session.authors.find(login => !commitAgent(login))
    const tasks = session.pulls.length + session.commits.length
    const age = timeAgo(session.updatedAt)
    const size = session.additions || session.deletions ? html`<span class="issue-diff">${changedLines(session)}</span>` : nothing
    const single = tasks === 1
    const meta = [
      author ? html`<span class="issue-author">${githubUser(author)}</span>` : nothing,
      single ? nothing : age,
      tasks === 0 ? html`<span>no pull request</span>` : nothing,
      single ? nothing : size,
    ].filter(part => part !== nothing)
    const chips = [
      ...session.pulls.map(pull => [`is-${pull.draft && pull.state === 'open' ? 'draft' : pull.state}`, `pull/${pull.number}`, `#${pull.number}`,
        { kind: 'pulls', ...pull }]),
      ...session.commits.map(commit => ['is-commit', `commit/${commit.oid}`, html`<code>${commit.oid.slice(0, 7)}</code>`, null]),
      // An issue closed, purple, as GitHub's completed are.
      ...session.issues.map(issue => [`is-issue is-${issue.state === 'open' ? 'open' : 'merged'}`, `issues/${issue.number}`,
        html`<span class="sr-only">Issue </span>#${issue.number}`, { kind: 'issues', reason: null, ...issue }]),
    ]
    return html`<li class=${`issue-tile agent-tile is-${TILE_STATES[session.state]}`}><div class="issue-body" @click=${event => this.openSession(event, session)}>
      <span class="issue-rail">${session.agents.map(agent => html`<span class=${`agent-mark is-${agent}`} role="img" aria-label=${agentName(agent)}>${agentIcon(agent)}</span>`)}</span>
      <span class="issue-lines">
        ${link ? html`<a class="issue-name" href=${link} target="_blank" rel="noopener noreferrer">${session.title || '(no title)'}</a>`
          : html`<button type="button" class="issue-name">${session.title || '(no title)'}</button>`}
        ${meta.length > 0 ? html`<span class="issue-meta">${meta}</span>` : nothing}
        ${chips.length > 0 ? html`<span class="agent-task-row"><span class="agent-chips">${chips.slice(0, MAX_CHIPS).map(([kind, path, label, preview], index) => html`<a class=${`agent-chip ${kind}`}
          href=${repo ? `https://github.com/${repo}/${path}` : nothing} target="_blank" rel="noopener noreferrer"
          @click=${preview ? event => this.openItem(event, preview.number, preview) : nothing}
          data-rest=${index < chips.length - 1 ? chips.length - 1 - index : nothing}>${label}</a>`)}</span>${single && (age !== nothing || size !== nothing)
          ? html`<span class="issue-meta">${age}${size}</span>` : nothing}</span>` : nothing}
        ${session.branches[0] ? html`<span class="issue-branch"><code>${session.branches[0]}</code>${session.branches.length > 1
          ? html`<span>+${session.branches.length - 1}</span>` : nothing}</span>` : nothing}
      </span>
    </div></li>`
  }
}
if (!customElements.get('repository-agents')) customElements.define('repository-agents', RepositoryAgents)
