// Never waits on GitHub: what was last told shows at once (from the team catalog, the
// session, or the server's kept read), and the latest is read behind it.
import { LitElement, html, nothing, svg } from 'lit'
import { fetchRepositoryCommitWeeks, fetchRepositoryLastCommit } from './client-managed.js'
import { tooltipTitle } from './bundle-origin-links.js'
import { listDate } from './format.js'
import { commitAuthor, knowGithubUsers } from './github-users.js'
import { COMMIT_ICON_SVG } from './icons.js'
import { appMarkup } from './markup.js'
import { heldRead, onRowReads } from './repository-row-reads.js'

const LAST_COMMIT = { name: 'commit', fetch: fetchRepositoryLastCommit, valueOf: answer => answer.commit ?? null, seed({ users, ...commit }) {
  knowGithubUsers({ commit, users })
  return commit
} }
const COMMIT_WEEKS = { name: 'weeks', fetch: fetchRepositoryCommitWeeks, valueOf: answer => answer.weeks ?? null, seed: weeks => weeks, later: true }

export const lastCommit = (repoId, path, told = {}) => heldRead(LAST_COMMIT, repoId, path, told)

export function latestCommit(repoId, paths, told = {}) {
  const commits = (paths.length > 0 ? paths : ['']).map(path => lastCommit(repoId, path, told)).filter(commit => commit !== undefined)
  if (commits.length === 0) return undefined
  return commits.reduce((latest, commit) => !latest || (commit && (commit.committedAt ?? 0) > (latest.committedAt ?? 0)) ? commit : latest, null)
}

const WEEK_MS = 7 * 24 * 60 * 60_000

// Summed over the paths, so a commit touching two of them counts twice; undefined till every path is told.
// Each path's weeks refresh apart, so one may still start a week earlier: summed by date, not by index,
// its weeks past the latest's reach counting none.
export function commitWeeks(repoId, paths, told = {}) {
  const weeks = (paths.length > 0 ? paths : ['']).map(path => heldRead(COMMIT_WEEKS, repoId, path, told))
  if (weeks.includes(undefined)) return undefined
  const counted = weeks.filter(Boolean)
  if (counted.length === 0) return null
  const since = Math.max(...counted.map(series => series.since))
  return counted[0].counts.map((_, week) => counted.reduce((sum, series) => sum + (series.counts[week + Math.round((since - series.since) / WEEK_MS)] ?? 0), 0))
}

const PULSE_HEIGHT = 13
// As GitHub's lists draw it, each repository scaled to its own busiest week.
function pulse(counts) {
  const top = Math.max(...counts)
  const points = counts.map((count, week) => `${week},${(PULSE_HEIGHT - .75 - (top > 0 ? count / top : 0) * (PULSE_HEIGHT - 1.5)).toFixed(2)}`).join(' ')
  return svg`<svg viewBox=${`0 0 ${counts.length - 1} ${PULSE_HEIGHT}`} preserveAspectRatio="none" aria-hidden="true"><polyline points=${points}></polyline></svg>`
}

function pulseTip(counts, paths) {
  if (paths.length > 1) return 'Commits a week in the past year, within its paths'
  const total = counts.reduce((sum, count) => sum + count, 0)
  return `${total.toLocaleString()} ${total === 1 ? 'commit' : 'commits'} in the past year`
}

// Laid out as the Commits tab's commit tooltip, for the two to read alike.
export function commitTip(commit) {
  const author = commit.authorLogin || commit.authorName ? commitAuthor(commit.authorLogin ?? null, commit.authorName ?? null) : null
  const time = commit.committedAt == null ? null : new Date(commit.committedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
  return html`<span class="tooltip-text tooltip-commit">${appMarkup(COMMIT_ICON_SVG)}<span>${commit.sha}</span></span>
    <div class="tooltip-commit-details">${commit.subject ? html`<span class="tooltip-commit-message">${tooltipTitle(commit.subject)}</span>` : nothing}${author || time
      ? html`<span class="tooltip-commit-meta">${author ?? nothing}${author && time ? ' · ' : ''}${time ?? nothing}</span>` : nothing}</div>`
}

class RepositoryLastCommitElement extends LitElement {
  static properties = { repoId: { attribute: false }, paths: { attribute: false }, told: { attribute: false }, toldWeeks: { attribute: false } }

  createRenderRoot() { return this }

  constructor() {
    super()
    this.paths = []
    this.told = {}
    this.toldWeeks = {}
  }

  connectedCallback() {
    super.connectedCallback()
    this._unlisten = onRowReads(() => this.requestUpdate())
  }

  disconnectedCallback() {
    super.disconnectedCallback()
    this._unlisten?.()
  }

  render() {
    if (!Number.isSafeInteger(this.repoId)) return nothing
    const paths = this.paths ?? []
    const commit = latestCommit(this.repoId, paths, this.told ?? {})
    const weeks = commitWeeks(this.repoId, paths, this.toldWeeks ?? {})
    // Its cell is always there, so a sparkline arriving late moves nothing.
    const line = html`<span class="workspace-content-pulse" data-tooltip=${weeks ? pulseTip(weeks, paths) : nothing}>${weeks ? pulse(weeks) : nothing}</span>`
    if (commit === undefined) return html`${line}<span class="workspace-content-last-commit is-loading" aria-label="Reading its last commit">…</span>`
    if (commit === null) return line
    return html`${line}<span class="workspace-content-last-commit" data-tooltip=${commit.sha} .tooltipContent=${commitTip(commit)}>
      <span class="workspace-content-commit">${appMarkup(COMMIT_ICON_SVG)}<code>${commit.sha.slice(0, 7)}</code></span>${commit.committedAt == null ? nothing
        : html`<span class="workspace-content-date">${listDate(commit.committedAt)}</span>`}</span>`
  }
}

if (!customElements.get('repository-last-commit')) customElements.define('repository-last-commit', RepositoryLastCommitElement)
