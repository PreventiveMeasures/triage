// A pull request's changes (`<repository-pull>`, `/repo/<repo id>/pull/<number>`,
// repository-pull-route.js): its head against the commit it left its base
// at, as GitHub's Files changed shows them, in the viewer an npm version's
// Review draws (bundle-compare-view.js), without a review's verdicts. Its
// two commits (GET /api/admin/repositories/pull) are read as the code viewer
// reads a repository (GET /api/admin/repositories/code), compared here
// (bundle-comparison.js), and kept only while shown.
import { LitElement, html, nothing } from 'lit'
import { classMap } from 'lit/directives/class-map.js'
import { state } from '#client/index.js'
import { fetchRepositoryCode, fetchRepositoryPull } from './client-managed.js'
import { plainClick } from './activity-reads.js'
import { bundleComparisonDiff } from './bundle-comparison.js'
import { REVIEW_DISPLAY_LIMITS, comparisonFileList, withinComparisonLimits } from './bundle-compare-files.js'
import { renderComparisonHeader, renderComparisonSummary } from './bundle-compare-picker.js'
import { unifiedDiff, unifiedSections } from './bundle-compare-unified.js'
import { renderComparisonViewer } from './bundle-compare-view.js'
import { buildBundleSourceTree, orderedComparisonFiles } from './bundle-source-tree.js'
import { githubUser } from './github-users.js'
import { REPO_ICON_SVG } from './icons.js'
import { managedHistory } from './managed-history.js'
import { appMarkup } from './markup.js'
import { navigateToRepositoryCode, repositoryCodeDetails, repositoryCodeEntry, repositoryFullName } from './repository-code.js'
import { repositoryPullRoute } from './repository-pull-route.js'
import { STATE_ICONS, issueState } from './repository-tiles.js'

const COMMIT = /^[a-f\d]{40}$/iu
const short = commit => commit.slice(0, 7)
const count = value => value.toLocaleString('en-US')
const plural = (value, noun) => `${count(value)} ${noun}${value === 1 ? '' : 's'}`

// What its author did, or asks to, as GitHub says it.
const merging = pull => pull.state === 'merged' ? 'merged' : 'wants to merge'

export class RepositoryPull extends LitElement {
  static properties = {
    repoId: { attribute: false }, number: { attribute: false }, session: { attribute: false },
    _pull: { state: true }, _compared: { state: true }, _error: { state: true }, _path: { state: true },
  }

  createRenderRoot() { return this }

  constructor() {
    super()
    this.repoId = null; this.number = null; this.session = null
    // The pull request read, then both its commits' files compared
    // (`{ base, other, diff, mode, copy }`), the file shown; `_key` what they
    // are of, null to read them again.
    this._pull = null; this._compared = null; this._error = null; this._path = null
    this._key = null; this._controller = null; this._gone = false
  }

  // What it read is let go once it is not shown, and read again once it is.
  connectedCallback() {
    super.connectedCallback()
    this._gone = false
    if (this._key === null) this.requestUpdate()
  }

  disconnectedCallback() {
    super.disconnectedCallback()
    this._gone = true
    this._controller?.abort()
    this._key = null; this._pull = null; this._compared = null; this._error = null
  }

  willUpdate() {
    const key = JSON.stringify([this.repoId, this.number, this.session?.id ?? null, this.session?.role ?? null])
    if (key === this._key || this._gone) return
    this._key = key
    void this._load(key)
  }

  // The pull request, then its base's and head's files, compared.
  async _load(key) {
    this._controller?.abort()
    const controller = new AbortController(), { signal } = controller
    this._controller = controller
    const { repoId, number } = this
    this._pull = null; this._compared = null; this._error = null; this._path = null
    const current = () => this._key === key && !signal.aborted
    try {
      const pull = await fetchRepositoryPull(repoId, number, { signal })
      if (!current()) return
      if (pull?.number !== number || !COMMIT.test(pull.baseCommit ?? '') || !COMMIT.test(pull.headCommit ?? '')) {
        throw new Error('The server answered with another pull request.')
      }
      this._pull = pull
      const base = pull.baseCommit.toLowerCase(), head = pull.headCommit.toLowerCase()
      const baseRead = this._read(repoId, base, signal)
      const headRead = head === base ? baseRead : this._read(repoId, head, signal)
      const [before, after] = await Promise.all([baseRead, headRead])
      if (!current()) return
      const diff = await bundleComparisonDiff(before, after)
      if (!current()) return
      // Its files in the tree's order, the first shown; the whole diff, of
      // text alone, as the rail copies it, its text once it is asked for.
      const files = comparisonFileList(before, after, diff)
      const order = orderedComparisonFiles(buildBundleSourceTree(files.map(file => file.path)))
      const byPath = new Map(files.map(file => [file.path, file]))
      const sections = unifiedSections(order.map(path => byPath.get(path)))
      let text = null
      this._compared = { base: before, other: after, diff, mode: withinComparisonLimits(files, REVIEW_DISPLAY_LIMITS) ? 'diff' : 'code',
        copy: sections.length > 0 ? () => text ??= unifiedDiff(sections) : null }
      this._path = order[0] ?? null
    } catch (error) {
      if (current()) this._error = error?.message ?? String(error)
    }
  }

  // The repository at `commit`, whole, as Code opens it.
  async _read(repoId, commit, signal) {
    const data = await fetchRepositoryCode(repoId, commit, '', { signal })
    if (data?.repoId !== repoId || data.path !== '' || typeof data.commit !== 'string' || data.commit.toLowerCase() !== commit) {
      throw new Error('The server answered with another commit.')
    }
    return repositoryCodeDetails(repositoryCodeEntry({ ...data, commit }), data)
  }

  _retry() {
    this._key = null
    this.requestUpdate()
  }

  // A view setting changed (whitespace, types, pretty source): its URL says so.
  _viewChanged() {
    const shown = state.repositoryPull
    if (state.currentView !== 'repository-pull' || shown?.repoId !== this.repoId || shown.number !== this.number) return
    managedHistory?.replaceRoute(repositoryPullRoute(this))
  }

  render() {
    const pull = this._pull
    const repo = pull?.repo ?? repositoryFullName({ repoId: this.repoId, repo: null })
    return html`<div class="bundles-view bundles-slide-view repository-pull-view">
      <bundle-slide-header class="bundles-slide-header"><header class="bundles-slide-bar">
        <span class="bundles-slide-icon" aria-hidden="true">${appMarkup(REPO_ICON_SVG)}</span>
        <div class="bundles-slide-title repository-pull-title">${this._title(repo, pull)}</div>
        ${pull ? html`<a class="repository-pull-github" href=${`https://github.com/${pull.repo}/pull/${pull.number}/files`} target="_blank"
          rel="noopener noreferrer">Open on GitHub</a>` : nothing}
      </header></bundle-slide-header>
      <div class="bundles-slide-body repository-pull-body">${this._body(pull)}</div>
    </div>`
  }

  // The repository, opening its code, then the pull request: its state,
  // title and number.
  _title(repo, pull) {
    const { repoId } = this
    const open = event => {
      if (!plainClick(event) || !managedHistory?.active) return
      event.preventDefault()
      navigateToRepositoryCode({ repoId, repo })
    }
    const [stateClass, stateName] = pull ? issueState('pulls', pull) : []
    return html`${repo ? html`<a class="repository-pull-repo" href=${`/repo/${repoId}`} @click=${open}>${repo}</a>
        <span class="repository-pull-separator" aria-hidden="true">/</span>` : nothing}
      ${pull ? html`<span class=${`repository-pull-state is-${stateClass}`} role="img" aria-label=${stateName} data-tooltip=${stateName}>${STATE_ICONS.pulls[stateClass]}</span>
        <h1 class="repository-pull-name" data-tooltip-truncated data-tooltip=${pull.title || '(no title)'}>${pull.title || '(no title)'}</h1>` : html`<h1
        class="repository-pull-name">Pull request</h1>`}
      <span class="repository-pull-number">#${this.number}</span>`
  }

  _body(pull) {
    if (this._error) {
      return html`${pull ? this._head(pull) : nothing}<div class="bundles-slide-placeholder is-error repository-pull-note" role="alert">
        <span>${this._error}</span><button type="button" class="npm-review-button" @click=${() => this._retry()}>Retry</button></div>`
    }
    if (!pull) return html`<div class="bundles-slide-placeholder" role="status">Reading pull request #${this.number}…</div>`
    const compared = this._compared
    if (!compared) {
      return html`${this._head(pull)}<div class="bundles-slide-placeholder" role="status">Reading its files at ${short(pull.baseCommit)} and ${short(pull.headCommit)}…</div>`
    }
    return html`${this._head(pull, compared.diff)}
      ${renderComparisonViewer({ base: compared.base, other: compared.other, diff: compared.diff, source: null, path: this._path, seek: null,
        baseName: `${pull.base ?? 'base'} @ ${short(pull.baseCommit)}`, otherName: `${pull.head ?? 'head'} @ ${short(pull.headCommit)}`,
        select: path => { this._path = path },
        extensions: { railLabel: 'Files changed', treeLabel: 'Files changed', searchLabel: 'Find a file', searchPlaceholder: 'Find a file…',
          treePageSize: 300, fullPaths: true, copyDiff: compared.copy },
        mode: compared.mode, viewChanged: () => this._viewChanged() })}`
  }

  // Who asks to merge what into what, as GitHub counts it, and the
  // comparison's own count once it is read, the commits it is between.
  _head(pull, diff = null) {
    const [stateClass, stateName] = issueState('pulls', pull)
    const range = `${short(pull.baseCommit)}…${short(pull.headCommit)}`
    const meta = html`<div class="repository-pull-meta">
      <span class=${classMap({ 'repository-pull-badge': true, [`is-${stateClass}`]: true })}>${STATE_ICONS.pulls[stateClass]}${stateName}</span>
      <span class="repository-pull-what"><span class="repository-pull-author">${pull.author ? githubUser(pull.author) : 'Someone'}</span>
        ${merging(pull)} ${plural(pull.commits, 'commit')} into ${pull.base ? html`<code>${pull.base}</code>` : 'its base'}
        from ${pull.head ? html`<code>${pull.head}</code>` : 'a deleted branch'}</span>
      <span class="repository-pull-lines"><span class="is-added">+${count(pull.additions)}</span> <span class="is-deleted">−${count(pull.deletions)}</span></span>
    </div>`
    const commits = html`<a class="repository-pull-range" href=${`https://github.com/${pull.repo}/compare/${pull.baseCommit}...${pull.headCommit}`}
      target="_blank" rel="noopener noreferrer" data-tooltip=${`${pull.baseCommit} → ${pull.headCommit}`}>${range}</a>`
    return renderComparisonHeader(meta, diff ? renderComparisonSummary(diff, commits) : nothing)
  }
}
if (!customElements.get('repository-pull')) customElements.define('repository-pull', RepositoryPull)
