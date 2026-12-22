// Never waits on GitHub: what was last told shows at once (from the team catalog, the
// session, or the server's kept read), and the latest is read behind it.
import { LitElement, html, nothing } from 'lit'
import { fetchRepositoryLastCommit } from './client-managed.js'
import { sessionKept } from './activity-reads.js'
import { tooltipTitle } from './bundle-origin-links.js'
import { listDate } from './format.js'
import { commitAuthor, knowGithubUsers } from './github-users.js'
import { COMMIT_ICON_SVG } from './icons.js'
import { appMarkup } from './markup.js'

// How long a commit read is shown before it is read again, and a failed read.
const KEEP_MS = 2 * 60_000
const RETRY_MS = 60_000
// Reads at once, the rest waiting their turn: a team may link many repositories.
const READ_AT_ONCE = 4

// By repository and path: `{ commit, until, reading }`, `commit` undefined
// till first told and null for none (an empty repository, or one no longer readable).
const held = new Map()
const waiting = []
const listeners = new Set()
let inFlight = 0
// Forgotten as another session or role reads.
const sessionHeld = sessionKept(held)
const changed = () => { for (const notify of listeners) notify() }

const keyOf = (repoId, path) => `${repoId}\0${path}`

// `ask` once fewer than READ_AT_ONCE are, unless no longer `live` by then.
function queued(ask, live) {
  return new Promise((resolve, reject) => {
    const run = () => {
      if (!live()) { reject(new DOMException('No longer shown', 'AbortError')); waiting.shift()?.(); return }
      inFlight++
      ask().then(resolve, reject).finally(() => {
        inFlight--
        waiting.shift()?.()
      })
    }
    if (inFlight < READ_AT_ONCE) run()
    else waiting.push(run)
  })
}

// What the server kept first, where nothing is shown yet, then the latest.
async function read(data, key, entry, repoId, path) {
  const live = () => data.get(key) === entry
  entry.reading = true
  let again = KEEP_MS
  try {
    if (entry.commit === undefined) {
      const kept = await queued(() => fetchRepositoryLastCommit(repoId, path), live)
      if (!live()) return
      entry.commit = kept.commit ?? null
      changed()
      if (!kept.kept) return
    }
    const latest = await queued(() => fetchRepositoryLastCommit(repoId, path, { fresh: true }), live)
    if (live()) entry.commit = latest.commit ?? null
  } catch (err) {
    if (!live() || err?.name === 'AbortError') return
    // Refused: the repository or the reader's access to it is gone. Any other
    // failure leaves what was shown, if any.
    if (err?.status === 403 || err?.status === 404 || entry.commit === undefined) entry.commit = null
    again = RETRY_MS
  } finally {
    if (live()) {
      entry.reading = false
      entry.until = Date.now() + again
      changed()
    }
  }
}

// The catalog's commit never replaces one held: it can be older than what this page read.
export function lastCommit(repoId, path, told = {}) {
  const data = sessionHeld()
  const key = keyOf(repoId, path)
  let entry = data.get(key)
  if (!entry) data.set(key, entry = { commit: undefined, until: 0, reading: false })
  if (entry.commit === undefined && Object.hasOwn(told, path)) {
    if (told[path] === null) entry.commit = null
    else {
      const { users, ...commit } = told[path]
      knowGithubUsers({ commit, users })
      entry.commit = commit
    }
  }
  if (!entry.reading && entry.until <= Date.now()) void read(data, key, entry, repoId, path)
  return entry
}

// Of a repository linked at several paths, the latest of theirs; undefined
// while none is told.
export function latestCommit(repoId, paths, told = {}) {
  const commits = (paths.length > 0 ? paths : ['']).map(path => lastCommit(repoId, path, told).commit).filter(commit => commit !== undefined)
  if (commits.length === 0) return undefined
  return commits.reduce((latest, commit) => !latest || (commit && (commit.committedAt ?? 0) > (latest.committedAt ?? 0)) ? commit : latest, null)
}

// The tooltip's content (tooltip.js `tooltipContent`), laid out as a commit's
// details are there: its hash, then its subject, then its author and time.
export function commitTip(commit) {
  const author = commit.authorLogin || commit.authorName ? commitAuthor(commit.authorLogin ?? null, commit.authorName ?? null) : null
  const time = commit.committedAt == null ? null : new Date(commit.committedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
  return html`<span class="tooltip-text tooltip-commit">${appMarkup(COMMIT_ICON_SVG)}<span>${commit.sha}</span></span>
    <div class="tooltip-commit-details">${commit.subject ? html`<span class="tooltip-commit-message">${tooltipTitle(commit.subject)}</span>` : nothing}${author || time
      ? html`<span class="tooltip-commit-meta">${author ?? nothing}${author && time ? ' · ' : ''}${time ?? nothing}</span>` : nothing}</div>`
}

class RepositoryLastCommitElement extends LitElement {
  static properties = { repoId: { attribute: false }, paths: { attribute: false }, told: { attribute: false } }

  createRenderRoot() { return this }

  constructor() {
    super()
    this.paths = []
    this.told = {}
    this._notify = () => this.requestUpdate()
  }

  connectedCallback() {
    super.connectedCallback()
    listeners.add(this._notify)
  }

  disconnectedCallback() {
    super.disconnectedCallback()
    listeners.delete(this._notify)
  }

  render() {
    if (!Number.isSafeInteger(this.repoId)) return nothing
    const commit = latestCommit(this.repoId, this.paths ?? [], this.told ?? {})
    if (commit === undefined) return html`<span class="workspace-content-last-commit is-loading" aria-label="Reading its last commit">…</span>`
    if (commit === null) return nothing
    return html`<span class="workspace-content-last-commit" data-tooltip=${commit.sha} .tooltipContent=${commitTip(commit)}>
      <span class="workspace-content-commit">${appMarkup(COMMIT_ICON_SVG)}<code>${commit.sha.slice(0, 7)}</code></span>${commit.committedAt == null ? nothing
        : html`<span class="workspace-content-date">${listDate(commit.committedAt)}</span>`}</span>`
  }
}

if (!customElements.get('repository-last-commit')) customElements.define('repository-last-commit', RepositoryLastCommitElement)
