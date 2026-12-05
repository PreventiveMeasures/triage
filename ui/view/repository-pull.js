// A pull request's changes (`<repository-pull>`, `/repo/<repo id>/pull/<number>`,
// repository-pull-route.js): its head against the commit it left its base
// at, as GitHub's Files changed shows them, in the viewer an npm version's
// Review draws (bundle-compare-view.js), without a review's verdicts. Its
// two commits (GET /api/admin/repositories/pull) are read as the code viewer
// reads a repository (GET /api/admin/repositories/code), compared here, and
// kept by this page alone, only while it shows.
import { LitElement, html, nothing } from 'lit'
import { state } from '#client/index.js'
import { managedRoutePath } from '../../common/managed/routes.js'
import { fetchRepositoryCode, fetchRepositoryPull } from './client-managed.js'
import { number, plainClick, readingBody } from './activity-reads.js'
import { renderComparisonHeader, renderComparisonSummary } from './bundle-compare-picker.js'
import { unifiedDiff } from './bundle-compare-unified.js'
import { renderComparisonViewer } from './bundle-compare-view.js'
import { githubUser } from './github-users.js'
import { REPO_ICON_SVG } from './icons.js'
import { managedHistory } from './managed-history.js'
import { appMarkup } from './markup.js'
import { navigateToRepositoryCode, repositoryCodeDetails, repositoryCodeEntry, repositoryFullName } from './repository-code.js'
import { repositoryPullRoute } from './repository-pull-route.js'
import { STATE_ICONS, issueState } from './repository-tiles.js'
import { reviewLayout } from './review-layout.js'

const COMMIT = /^[a-f\d]{40}$/iu
const short = commit => commit.slice(0, 7)
const plural = (count, noun) => `${number(count)} ${noun}${count === 1 ? '' : 's'}`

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
    this._key = null; this._controller = null
  }

  // What it reads given up once it is left, which lets go of it with the page.
  disconnectedCallback() {
    super.disconnectedCallback()
    this._controller?.abort()
    this._key = null
  }

  willUpdate() {
    const key = JSON.stringify([this.repoId, this.number, this.session?.id ?? null, this.session?.role ?? null])
    if (key === this._key) return
    this._key = key
    void this._load()
  }

  // The pull request, then its base's and head's files, compared.
  async _load() {
    this._controller?.abort()
    const controller = new AbortController(), { signal } = controller
    this._controller = controller
    const { repoId } = this, asked = this.number
    this._pull = null; this._compared = null; this._error = null; this._path = null
    try {
      const pull = await fetchRepositoryPull(repoId, asked, { signal })
      if (signal.aborted) return
      if (pull?.number !== asked || !COMMIT.test(pull.baseCommit ?? '') || !COMMIT.test(pull.headCommit ?? '')) {
        throw new Error('The server answered with another pull request.')
      }
      this._pull = pull
      const base = pull.baseCommit.toLowerCase(), head = pull.headCommit.toLowerCase()
      const baseRead = this._read(repoId, base, signal)
      const [before, after] = await Promise.all([baseRead, head === base ? baseRead : this._read(repoId, head, signal)])
      // Paired here, as no server holds them, not kept among others' comparisons (bundle-comparison.js).
      const { prepareComparison } = await import('../../common/bundle-comparison.js')
      if (signal.aborted) return
      const diff = prepareComparison(before, after, '')
      const { order, sections, mode } = reviewLayout(before, after, diff)
      let text = null
      this._compared = { base: before, other: after, diff, mode, copy: sections?.length > 0 ? () => text ??= unifiedDiff(sections) : null }
      this._path = order[0] ?? null
    } catch (error) {
      if (!signal.aborted) this._error = error?.message ?? String(error)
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

  // The repository's code, in the app; a click for a new tab the browser's.
  _openRepository(event, repo) {
    if (!plainClick(event) || !managedHistory?.active) return
    event.preventDefault()
    navigateToRepositoryCode({ repoId: this.repoId, repo })
  }

  render() {
    const pull = this._pull, stated = pull ? issueState('pulls', pull) : null
    return html`<div class="bundles-view bundles-slide-view repository-pull-view">
      <bundle-slide-header class="bundles-slide-header"><header class="bundles-slide-bar">
        <span class="bundles-slide-icon" aria-hidden="true">${appMarkup(REPO_ICON_SVG)}</span>
        <div class="bundles-slide-title repository-pull-title">${this._title(pull, stated)}</div>
        ${pull ? html`<a class="repository-pull-link repository-pull-github" href=${`https://github.com/${pull.repo}/pull/${pull.number}/files`}
          target="_blank" rel="noopener noreferrer">Open on GitHub</a>` : nothing}
      </header></bundle-slide-header>
      <div class="bundles-slide-body repository-pull-body">${pull ? this._head(pull, stated) : nothing}${this._body(pull)}</div>
    </div>`
  }

  // The repository, opening its code, then the pull request: its state,
  // title and number.
  _title(pull, stated) {
    const { repoId } = this, repo = repositoryFullName({ repoId, repo: pull?.repo })
    const title = pull ? pull.title || '(no title)' : 'Pull request'
    return html`${repo ? html`<a class="repository-pull-link repository-pull-repo" href=${managedRoutePath({ view: 'repository-code', repoId })}
        @click=${event => this._openRepository(event, repo)}>${repo}</a><span class="repository-pull-separator" aria-hidden="true">/</span>` : nothing}
      ${stated ? html`<span class=${`repository-pull-state is-${stated[0]}`} role="img" aria-label=${stated[1]} data-tooltip=${stated[1]}>${
        STATE_ICONS.pulls[stated[0]]}</span>` : nothing}
      <h1 class="repository-pull-name" data-tooltip-truncated data-tooltip=${title}>${title}</h1>
      <span class="repository-pull-number">#${this.number}</span>`
  }

  // Who asks to merge what into what, as GitHub counts it, and the
  // comparison's own count once it is read, the commits it is between.
  _head(pull, [stateClass, stateName]) {
    const diff = this._compared?.diff
    const meta = html`<div class="repository-pull-meta">
      <span class=${`repository-pull-badge is-${stateClass}`}>${STATE_ICONS.pulls[stateClass]}${stateName}</span>
      <span class="repository-pull-what"><span class="repository-pull-author">${pull.author ? githubUser(pull.author) : 'Someone'}</span>
        ${pull.state === 'merged' ? 'merged' : 'wants to merge'} ${plural(pull.commits, 'commit')} into ${pull.base ? html`<code>${pull.base}</code>` : 'its base'}
        from ${pull.head ? html`<code>${pull.head}</code>` : 'a deleted branch'}</span>
      <span class="repository-pull-lines"><span class="is-added">+${number(pull.additions)}</span> <span class="is-deleted">−${number(pull.deletions)}</span></span>
    </div>`
    const commits = html`<a class="repository-pull-link repository-pull-range" href=${`https://github.com/${pull.repo}/compare/${pull.baseCommit}...${pull.headCommit}`}
      target="_blank" rel="noopener noreferrer" data-tooltip=${`${pull.baseCommit} → ${pull.headCommit}`}>${short(pull.baseCommit)}…${short(pull.headCommit)}</a>`
    return renderComparisonHeader(meta, diff ? renderComparisonSummary(diff, commits) : nothing)
  }

  // The comparison, once read; till then what it reads, or why it failed.
  _body(pull) {
    const compared = this._compared
    if (!compared) {
      return readingBody({ status: this._error ? 'error' : 'loading', error: this._error },
        pull ? `Reading its files at ${short(pull.baseCommit)} and ${short(pull.headCommit)}…` : `Reading pull request #${this.number}…`, () => this._retry())
    }
    return renderComparisonViewer({ base: compared.base, other: compared.other, diff: compared.diff, source: null, path: this._path, seek: null,
      baseName: `${pull.base ?? 'base'} @ ${short(pull.baseCommit)}`, otherName: `${pull.head ?? 'head'} @ ${short(pull.headCommit)}`,
      select: path => { this._path = path },
      extensions: { railLabel: 'Files changed', treeLabel: 'Files changed', searchLabel: 'Find a file', searchPlaceholder: 'Find a file…',
        treePageSize: 300, fullPaths: true, copyDiff: compared.copy },
      mode: compared.mode, viewChanged: () => this._viewChanged() })
  }
}
if (!customElements.get('repository-pull')) customElements.define('repository-pull', RepositoryPull)
