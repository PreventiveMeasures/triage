// `<pull-dependency-review>`: a pull request's versions reviewed together,
// at /team/<slug>/dependencies/review/<repo id>/<number>, under its team's
// Dependencies (workspace-content.js). Only of a repository the team's
// Dependencies tab reaches: one of the team's, whose review is in effect for
// the reader, and a pull request whose versions they may review
// (pull-dependencies.js reviewableVersions). Nothing of it is its own: each
// version is reviewed as its review page reviews it (npm-review.js), against
// the base its row links (npm-delta.js reviewBase), a patched one as its
// patch read at the pull request's head changes it, each of its changes
// written as that page writes them (npm-review-draft.js), a draft of its own
// each, its own final verdict and note; so what is kept is what reviewing them
// one by one keeps, and the pull request's copy button (as its card on the
// Dependencies tab has it) copies the same.
//
// Its tree names each version, its changed files under it, the version picked
// shown as its review page shows it (bundle-compare-view.js), beside its own
// rail. Finalize publishes, to the teams picked, those every file of which
// has a verdict, and with Include partial on, partial ones too.
import { LitElement, html, nothing } from 'lit'
import { classMap } from 'lit/directives/class-map.js'
import { live } from 'lit/directives/live.js'
import { state } from '#client/index.js'
import { dependencyReviews, fetchRepositoryItem } from './client-managed.js'
import { loadNpmVersion, loadPatchedNpmVersion } from './npm-package.js'
import { EMPTY_REVIEW_BASE, REVIEW_DISPLAY_LIMITS, reviewContext } from './npm-review.js'
import { ReviewDraft } from './npm-review-draft.js'
import { reviewExtensions, teamOptions, verdictChoices } from './npm-review-view.js'
import { reviewBadge, reviewFileStates, reviewProgress, reviewTitle, verdictIcon, verdictLabels } from './npm-review-presentation.js'
import { isReviewableFile } from '../../common/dependency-reviews.js'
import { bundleComparisonDiff } from './bundle-comparison.js'
import { comparisonFileList, withinComparisonLimits } from './bundle-compare-files.js'
import { buildBundleSourceTree, compactSourceDirectory, compareDirectoryOrder, navigateBundleSourceTree, orderedComparisonFiles } from './bundle-source-tree.js'
import { unifiedSections } from './bundle-compare-unified.js'
import { renderComparisonViewer } from './bundle-compare-view.js'
import { npmComparisonSource } from './npm-compare-source.js'
import { npmReviewLimit } from './npm-overview.js'
import { addedVersions, pullDependencies, reviewOf, reviewableVersions, staleReviews, subscribePullDependencies, versionKey } from './pull-dependencies.js'
import { reviewBase } from './npm-delta.js'
import { managedHistory } from './managed-history.js'
import { managedRouteForIds, managedRoutePath } from '../../common/managed/routes.js'
import { sourceFileIcon, sourcePackageIcon } from './source-file-icon.js'
import { NEXT_ICON } from './lit-icons.js'
import './dependency-review-copy.js'
import './mode-switch.js'
import './bundle-code-splitter.js'

// Versions read at once, each its two versions' files and their comparison.
const LOADS_AT_ONCE = 2
// A version's directories open by default where it changes no more files than this.
const OPEN_FILES = 40
const KIND_LETTERS = { changed: 'M', renamed: '→', added: 'A', removed: 'D', repointed: 'R' }
const plural = (count, noun) => `${count.toLocaleString('en-US')} ${noun}${count === 1 ? '' : 's'}`

// What a version's review holds that draws its page again as it changes, as
// npm-review.js's reactive properties draw it.
const DRAWN = ['_reviews', '_teams', '_loading', '_error', '_saving', '_saveBlocked', '_file', '_continuation', '_notice', '_selectedReview', '_finalStatus',
  '_finalComment', 'status']

// One version of the pull request's, reviewed as its review page reviews it
// (ReviewDraft): `pkg` as the pull request's answer tells it, against
// `target` (reviewBase), as its patch (`_patch`, where it is a patched one's)
// changes it. `status` is 'waiting', 'loading', 'ready' or 'error' (`loadError`).
export class PackageReview extends ReviewDraft(class {}) {
  constructor(page, pkg, { review, repoId, head }) {
    super()
    this._drawn = {}
    this._page = page
    this.pkg = pkg
    this.key = versionKey(pkg)
    this.target = reviewBase(pkg, review)
    this._patch = pkg.patch?.path ? { hash: pkg.patch.hash, repoId, commit: head, path: pkg.patch.path } : null
    // Its final verdict held to what the server would allow it (npm-overview.js), as its page's is.
    this.source = { reviewVerdictLimit: npmReviewLimit }
    this.entry = null; this.details = null; this._patched = null; this._base = null; this._diff = null
    this._teams = []; this._reviews = []; this._files = []; this._nonTextFiles = []; this._kinds = new Map()
    this._unified = null; this._unifiedText = null; this._mode = 'code'
    this._editors = new Map(); this._pendingSaves = []; this._saveBlocked = false
    this._file = null; this._path = null; this._loading = false; this._saving = false; this._error = null
    this._context = null; this._key = null; this._controller = new AbortController()
    this._panel = null; this._selectedReview = null; this._unchecked = false; this._continuation = null
    this._selectedTeams = new Set(); this._publishRevision = null; this._finalStatus = null; this._finalComment = ''
    this.status = 'waiting'; this.loadError = null
  }
  get session() { return this._page.session }
  // Whether it is its patch alone that is reviewed: against its own version as npm has it.
  get patchAlone() { return Boolean(this._patch && this.target?.name === this.pkg.name && this.target.version === this.pkg.version) }
  requestUpdate() { this._page.requestUpdate() }
  // As its review page names it, and its route.
  get title() { return this._context ? reviewTitle(this._context) : `${this.pkg.name} ${this.pkg.version}${this._patch ? ' (patched)' : ''}` }
  get route() {
    return { view: 'npm', packageName: this.pkg.name, packageSpec: this.pkg.version, bundleTab: 'review',
      ...this.target ? { reviewPackage: this.target.name, reviewSpec: this.target.version } : {}, ...this._patch ? { patch: this._patch } : {} }
  }
  // Its own review, published, where it shows one: what its page would freeze.
  get published() { return this._shownReview?.publishedAt == null ? null : this._shownReview }
  dispose() { this._controller.abort(); this._cancelSaves(); this._key = null }
  // Its two versions' files, their comparison and its reviews, as its page
  // reads them (npm-review.js _loadBase, _ensureContext and _refresh).
  async load() {
    if (this.status === 'loading' || this.status === 'ready') return
    this.status = 'loading'; this.loadError = null
    const signal = this._controller.signal
    try {
      const { entry, details } = await loadNpmVersion(this.pkg.name, this.pkg.version, { signal })
      const other = this._patch ? loadPatchedNpmVersion(entry, this._patch, { signal }) : Promise.resolve(details)
      other.catch(() => {})
      const base = this.target ? (await loadNpmVersion(this.target.name, this.target.version, { signal })).details : EMPTY_REVIEW_BASE
      const reviewed = await other
      const diff = await bundleComparisonDiff(base, reviewed)
      if (signal.aborted) return
      this.entry = entry; this.details = details; this._patched = this._patch ? reviewed : null; this._base = base; this._diff = diff
      this._open()
      if (!await this._refresh()) {
        if (!signal.aborted) [this.loadError, this.status] = [this._error ?? 'Its reviews couldn’t be read.', 'error']
        return
      }
      this.status = 'ready'
    } catch (error) {
      if (signal.aborted || error?.name === 'AbortError') return
      this.loadError = error?.message || 'It couldn’t be read.'; this.status = 'error'
    }
  }
  // Read again, after it failed.
  retry() {
    if (this.status !== 'error') return
    this._restart(); this.status = 'waiting'
  }
  _open() {
    const context = reviewContext(this.entry, this._base, this._patch)
    this._context = context; this._key = JSON.stringify([this.session?.id, this.session?.role, context])
    const files = comparisonFileList(this._base, this._other, this._diff)
    this._files = orderedComparisonFiles(buildBundleSourceTree(files.map(file => file.path)))
    const nonText = new Set(files.filter(file => !isReviewableFile(file.before, file.after)).map(file => file.path))
    this._nonTextFiles = this._files.filter(path => nonText.has(path))
    this._kinds = new Map(files.map(file => [file.path, file.kind]))
    const byPath = new Map(files.map(file => [file.path, file]))
    this._unified = unifiedSections(this._files.map(path => byPath.get(path))); this._unifiedText = null
    this._mode = withinComparisonLimits(files, REVIEW_DISPLAY_LIMITS) ? 'diff' : 'code'
    this._editors.clear(); this._path = this._files[0] ?? null
    this._resetEditor(this._path)
  }
  // Its reviews, as the server lists those of its context; whether they were read.
  async _refresh() {
    const key = this._key
    while (key === this._key && this._pendingSaves.length > 0) {
      if ((await Promise.all(this._pendingSaves.map(save => save.promise))).some(review => !review)) return false
    }
    if (key !== this._key) return false
    this._loading = true; this._error = null
    try {
      const { reviews, teams } = await dependencyReviews(this._context, null, null, this._controller.signal)
      if (key !== this._key) return false
      const preserve = this._unsaved
      this._reviews = reviews; this._teams = teams
      if (reviews.some(review => review.publishedAt === null && this._ownHere(review))) this._continuation = null
      if (!preserve) this._clearEditors(this._file)
      return true
    } catch (error) {
      if (key === this._key && error.name !== 'AbortError') this._error = error.message
      return false
    } finally { if (key === this._key) this._loading = false }
  }
  // Its draft's final verdict and note, as Finalize review sets them on its
  // page (npm-review.js _beginPublish), kept while its draft is as it was;
  // whether it has one to publish.
  _preparePublish() {
    const review = this._activeReview
    if (!this._canEdit || !review || this._unsaved || !this._summary.checkedFiles) return false
    if (this._publishRevision !== review.revision) {
      const allowed = this._allowedVerdicts, continued = this._continuation?.source.status
      this._finalStatus = allowed.includes(continued) ? continued : allowed[0]; this._finalComment = review.comment ?? ''
      this._publishRevision = review.revision
    }
    return true
  }
  // Whether its draft is published as Finalize stands: as its page would
  // publish it (npm-review.js _canPublish), partial only where `partial`.
  _publishable(partial) {
    const review = this._activeReview, summary = this._summary
    return this._canEdit && review != null && review.revision === this._publishRevision && summary.checkedFiles > 0
      && (summary.coverage === 'full' || partial) && !this._needsPackageJson && !this._unchangedContinuation && !this._unsaved
      && this._allowedVerdicts.includes(this._finalStatus)
  }
}
for (const name of DRAWN) {
  Object.defineProperty(PackageReview.prototype, name, { configurable: true,
    get() { return this._drawn[name] }, set(value) { this._drawn[name] = value; this.requestUpdate() } })
}

// What a patched version's review is of, as its patch tag's tooltip tells
// it: the patch's file, where it is read, and its hash; and, against the same
// version as npm has it, that its patch alone is reviewed.
function patchSaid(unit) {
  const { hash, path, commit } = unit._patch
  return `${unit.patchAlone ? 'Its patch alone: as' : 'As'} pnpm’s patch ${path} changes it, read at ${commit.slice(0, 7)}; patch:${hash}`
}
// A version as its row names it: its name, then what it is reviewed against
// (none, a new package; its own version unpatched, a patch alone), and
// whether it is reviewed as its patch changes it.
function versionLabel(unit) {
  const { pkg, target } = unit
  const against = target ? unit.patchAlone ? '' : target.name === pkg.name ? `${target.version} →` : `${target.name}@${target.version} →` : 'new'
  return html`<span class="pull-review-package-name">${pkg.name}</span><span class="pull-review-package-version">${against
    ? html`<span class="pull-review-package-against">${against}</span> ` : nothing}${pkg.version}</span>${unit._patch
    ? html`<span class="team-deps-patched pull-review-patched" data-tooltip=${patchSaid(unit)}>${unit.patchAlone ? 'patch alone' : 'patched'}</span>` : nothing}`
}

export class PullDependencyReview extends LitElement {
  static properties = {
    team: { attribute: false }, repositories: { attribute: false }, pull: { attribute: false }, session: { attribute: false },
    _selected: { state: true }, _openPackages: { state: true }, _query: { state: true }, _unchecked: { state: true },
    _panel: { state: true }, _includePartial: { state: true }, _selectedTeams: { state: true }, _publishing: { state: true },
    _notice: { state: true }, _item: { state: true },
  }
  createRenderRoot() { return this }
  constructor() {
    super()
    this.team = null; this.repositories = []; this.pull = null; this.session = null
    // Each version's review, by its key, in the order listed.
    this._units = new Map()
    this._selected = null; this._openPackages = new Set(); this._openDirs = new Map(); this._query = ''; this._unchecked = false
    this._panel = null; this._includePartial = false; this._selectedTeams = null; this._publishing = false; this._notice = ''
    this._item = null
    this._notify = pull => { if (!pull || (pull.repoId === this.pull?.repoId && pull.number === this.pull?.number)) this.requestUpdate() }
  }
  connectedCallback() {
    super.connectedCallback()
    this._unsubscribe = subscribePullDependencies(this._notify)
    this._controller = new AbortController()
    if (this.pull) {
      fetchRepositoryItem(this.pull.repoId, this.pull.number, { signal: this._controller.signal }).then(item => { this._item = item; return null }, () => {})
    }
  }
  disconnectedCallback() {
    super.disconnectedCallback()
    this._unsubscribe?.()
    this._controller?.abort()
    for (const unit of this._units.values()) unit.dispose()
  }
  updated() {
    const dialog = this.querySelector('dialog.pull-review-dialog'); if (dialog && !dialog.open) dialog.showModal?.()
  }
  get _blocked() { return this._publishing || [...this._units.values()].some(unit => unit._blocked) }
  get _loading() { return false }
  // The pull request's repository, of the team's.
  get _repository() { return (this.repositories ?? []).find(repo => repo.repoId === this.pull?.repoId) ?? null }

  // A review of each version it adds the reader reviews here, those listed
  // before kept, whatever their review since; each read in its turn, the one
  // shown first.
  _sync(answer) {
    const head = answer.head ?? null, repoId = this.pull.repoId
    for (const pkg of reviewableVersions(answer).toSorted((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version, 'en', { numeric: true }))) {
      const key = versionKey(pkg)
      if (!this._units.has(key)) this._units.set(key, new PackageReview(this, pkg, { review: answer.review, repoId, head }))
    }
    if (!this._units.has(this._selected)) {
      this._selected = this._units.keys().next().value ?? null
      if (this._selected) this._openPackages = new Set([...this._openPackages, this._selected])
    }
    this._loadNext()
  }
  _loadNext() {
    const units = [...this._units.values()]
    let loading = units.filter(unit => unit.status === 'loading').length
    const waiting = units.filter(unit => unit.status === 'waiting')
    const selected = this._units.get(this._selected)
    for (const unit of selected?.status === 'waiting' ? [selected, ...waiting.filter(one => one !== selected)] : waiting) {
      if (loading >= LOADS_AT_ONCE) break
      loading++
      void unit.load().finally(() => { if (this.isConnected) this._loadNext() })
    }
  }

  _select(unit, path = unit._path) {
    if (unit._blocked || this._panel) return
    if (unit.key !== this._selected) {
      this._selected = unit.key
      if (unit.status === 'waiting') this._loadNext()
    }
    if (path && unit._files.includes(path)) { unit._path = path; unit._resetEditor(path) }
    this.requestUpdate()
  }
  _togglePackage(unit, open) {
    if (open === this._openPackages.has(unit.key)) return
    const next = new Set(this._openPackages)
    if (open) next.add(unit.key)
    else next.delete(unit.key)
    this._openPackages = next
    if (open) this._select(unit)
  }

  // Back to the team's Dependencies, each version's edits saved first.
  async _leave() {
    if (this._blocked) return
    for (const unit of this._units.values()) if (unit._unsaved && !await unit._saveAll()) return
    await managedHistory?.navigate(managedRouteForIds({ view: 'workspace-dependencies', teamId: this.team, dependencyTab: state.teamDependenciesTab ?? 'pulls' }, state.managedTeams ?? []))
  }

  // Those with a draft that has a file checked, as Finalize lists them.
  get _drafts() { return [...this._units.values()].filter(unit => unit.status === 'ready' && unit._canEdit && unit._activeReview && unit._summary.checkedFiles > 0) }
  async _beginPublish() {
    if (this._blocked || this._finalizing) return
    this._finalizing = true
    try {
      for (const unit of this._units.values()) if (unit._unsaved && !await unit._saveAll()) return
      const drafts = this._drafts.filter(unit => unit._preparePublish())
      if (drafts.length === 0) return
      const teams = drafts[0]._teams
      if (this._selectedTeams === null) this._selectedTeams = new Set(teams.length === 1 ? teams.map(team => team.id) : [])
      this._notice = ''; this._panel = 'publish'
    } finally { this._finalizing = false }
  }
  _closePanel() {
    if (this._publishing) return
    this.querySelector('dialog.pull-review-dialog')?.close?.(); this._panel = null
  }
  // Each draft published as Finalize stands, one at a time, as its own page
  // publishes it; then the pull request read again, its copy telling them.
  async _publishAll() {
    const teamIds = [...this._selectedTeams ?? []]
    const units = this._drafts.filter(unit => unit._publishable(this._includePartial))
    if (this._publishing || units.length === 0 || teamIds.length === 0) return
    this._publishing = true
    let published = 0
    try {
      for (const unit of units) {
        const review = await unit._change({ action: 'publish', reviewId: unit._activeReview.id, revision: unit._publishRevision, teamIds,
          finalStatus: unit._finalStatus, finalComment: unit._finalComment })
        if (review) published++
      }
    } finally { this._publishing = false }
    staleReviews([{ repoId: this.pull.repoId, number: this.pull.number }])
    this._notice = `Published ${plural(published, 'review')}${published < units.length ? `; ${(units.length - published).toLocaleString('en-US')} failed` : ''}.`
    if (published === units.length) this._closePanel()
  }

  // The pull request's answer, as held, else asked; its versions' reviews kept in step with it.
  willUpdate() {
    const pull = this.pull
    this._answer = pull && this._repository ? pullDependencies(pull.repoId, pull.number, true) : null
    if (this._answer?.status === 'ready' && this._answer.review?.canReview) this._sync(this._answer)
  }

  render() {
    const pull = this.pull, repo = this._repository
    if (!pull) return nothing
    const name = repo ? `${repo.name}#${pull.number}` : `#${pull.number}`
    const back = html`<button type="button" class="npm-review-button npm-review-text-button" ?disabled=${this._blocked} @click=${() => void this._leave()}>Dependencies</button>`
    const message = (text, role = 'status') => html`<div class="pull-review"><div class="npm-review-toolbar"><nav class="npm-review-toolbar-group" aria-label="Review breadcrumbs">
      ${back}${NEXT_ICON}<span>${name}</span></nav></div><p class="npm-review-empty" role=${role}>${text}</p></div>`
    if (!repo) return message('This pull request’s repository is none of this team’s.', 'alert')
    const answer = this._answer
    if (answer.status === 'loading') return message('Reading its dependencies…')
    if (answer.status === 'error') return message(answer.error, 'alert')
    if (!answer.review) return message('Its repository reviews no dependencies for you.', 'alert')
    if (!answer.review.canReview) return message('You publish reviews to no team counting for its repository.', 'alert')
    return html`<div class="pull-review">${this._toolbar(answer, name, back)}
      ${this._units.size === 0 ? html`<p class="npm-review-empty" role="status">None of its versions wants your review here.</p>` : this._view()}
      <span class="npm-review-announcement" role="status">${this._notice}</span>${this._dialog(name)}</div>`
  }

  // Its breadcrumbs, the pull request's copy of the reader's reviews (as its
  // card has it), how many of its files are checked, and Finalize.
  _toolbar(answer, name, back) {
    const units = [...this._units.values()]
    const ready = units.filter(unit => unit.status === 'ready')
    const checked = ready.reduce((sum, unit) => sum + (unit._summary.checkedFiles ?? 0), 0), total = ready.reduce((sum, unit) => sum + (unit._summary.totalFiles ?? 0), 0)
    const href = `https://github.com/${this._repository.name}/pull/${this.pull.number}`
    // Those it adds that wait on reviews it can't take here, and those past those listed.
    const elsewhere = addedVersions(answer).versions.filter(pkg => reviewOf(pkg, answer.review) === 'wanted' && !this._units.has(versionKey(pkg))).length
    const untold = Math.max(0, (answer.review.toReview ?? 0) - addedVersions(answer).versions.filter(pkg => reviewOf(pkg, answer.review) === 'wanted').length)
    return html`<div class="npm-review-toolbar pull-review-toolbar"><nav class="npm-review-toolbar-group" aria-label="Review breadcrumbs">
        ${back}${NEXT_ICON}<a class="pull-review-pull" href=${href} target="_blank" rel="noopener noreferrer">${name}</a>
        ${this._item?.title ? html`<span class="pull-review-title" data-tooltip-truncated data-tooltip=${this._item.title}>${this._item.title}</span>` : nothing}
        ${elsewhere + untold > 0 ? html`<span class="npm-review-muted" data-tooltip=${[elsewhere > 0 ? `${plural(elsewhere, 'version')} not reviewable here` : '',
          untold > 0 ? `${plural(untold, 'version')} past those listed` : ''].filter(Boolean).join('; ')}>+${(elsewhere + untold).toLocaleString('en-US')}</span>` : nothing}</nav>
      <div class="npm-review-summary-actions">
        ${answer.formatted ? html`<span class="npm-review-status"><dependency-review-copy .text=${answer.formatted} .label=${'Copy your dependency reviews'}></dependency-review-copy></span>` : nothing}
        <div class="npm-review-progress-block"><span><strong>${checked.toLocaleString('en-US')} of ${total.toLocaleString('en-US')}</strong> files checked</span>
          ${reviewProgress(checked, total)}</div>
        <button type="button" class="npm-review-button npm-review-primary npm-review-finalize" ?disabled=${this._blocked || this._drafts.length === 0}
          @click=${() => void this._beginPublish()}>Finalize reviews ${NEXT_ICON}</button>
      </div></div>`
  }

  _view() {
    const unit = this._units.get(this._selected) ?? null
    return html`<div class="bundle-code-view pull-review-view">${this._rail(unit)}
      <bundle-code-splitter role="separator" tabindex="0" aria-orientation="vertical" aria-label="Resize file tree" data-tooltip="Drag to resize · double-click to reset"></bundle-code-splitter>
      <div class="bundle-code-main pull-review-main">${unit ? this._main(unit) : nothing}</div></div>`
  }

  // The tree: each version by its name, as what it is reviewed against, its
  // changed files under it, each with its verdict; those the query names, or
  // whose files it does, and only files still to check where so filtered.
  _rail(current) {
    const query = this._query.trim().toLowerCase()
    const units = [...this._units.values()]
    const states = new Map(units.map(unit => [unit.key, reviewFileStates(unit._shownReview?.entries, unit._nonTextFiles)]))
    const total = units.reduce((sum, unit) => sum + unit._files.length, 0)
    const unchecked = units.reduce((sum, unit) => sum + unit._files.filter(path => !states.get(unit.key).get(path)?.status).length, 0)
    const rows = units.flatMap(unit => {
      const named = !query || `${unit.pkg.name}@${unit.pkg.version}`.toLowerCase().includes(query)
      const shown = unit._files.filter(path => (named || path.toLowerCase().includes(query)) && (!this._unchecked || !states.get(unit.key).get(path)?.status))
      return named || shown.length > 0 ? [{ unit, shown }] : []
    })
    return html`<aside class="bundle-code-rail pull-review-rail">
      <div class="bundle-code-rail-head"><span class="bundle-code-rail-label">Packages</span><span class="bundle-code-rail-count">${units.length.toLocaleString('en-US')}</span></div>
      <div class="bundle-compare-code-filter">
        <label class="bundle-compare-code-search">
          <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 3.5 3.5"/></svg>
          <input type="search" placeholder="Find a package or file…" aria-label="Find a package or file" spellcheck="false" autocomplete="off"
            .value=${live(this._query)} @input=${event => { this._query = event.target.value }}>
        </label>
        <div class="npm-review-filters" aria-label="Filter review files">
          <button type="button" class="npm-review-button" aria-pressed=${String(!this._unchecked)} @click=${() => { this._unchecked = false }}>All ${total.toLocaleString('en-US')}</button>
          <button type="button" class="npm-review-button" aria-pressed=${String(this._unchecked)} @click=${() => { this._unchecked = true }}>Unchecked ${unchecked.toLocaleString('en-US')}</button>
        </div>
      </div>
      <div class="bundle-code-rail-body bundle-compare-code-tree">
        ${rows.length === 0 ? html`<div class="bundle-code-search-empty">No packages or files match.</div>` : html`<ul class="bundle-code-tree root pull-review-tree"
          aria-label="Packages to review" @keydown=${navigateBundleSourceTree}>${rows.map(({ unit, shown }) => this._packageRow(unit, shown, states.get(unit.key), unit === current, Boolean(query)))}</ul>`}
      </div>
    </aside>`
  }

  // A version's row and, open, its files: how many are checked, its review's
  // state, or that it is still read, or why it couldn't be. A click on it
  // opens it, shown; one open, not shown, is shown; the one shown is closed.
  _packageRow(unit, shown, states, current, searching) {
    const open = searching || this._openPackages.has(unit.key)
    const summary = unit.status === 'ready' ? unit._summary : null
    const own = unit.published ?? unit._activeReview
    const stand = unit.status === 'error' ? html`<span class="pull-review-package-state is-error" data-tooltip=${unit.loadError}>!</span>`
      : unit.status === 'ready' ? html`${own ? reviewBadge(own) : nothing}<span class="bundle-compare-code-dir-count"
        data-tooltip=${`${summary.checkedFiles} of ${summary.totalFiles} files checked`}>${summary.checkedFiles}/${summary.totalFiles}</span>`
      : html`<span class="pull-review-package-state" aria-label="Reading it">…</span>`
    return html`<li class=${classMap({ 'bundle-code-tree-dir': true, 'pull-review-package': true, current })}>
      <details .open=${live(open)} @toggle=${event => { if (!searching) this._togglePackage(unit, event.currentTarget.open) }}>
        <summary aria-label=${`${unit.title}${summary ? `, ${summary.checkedFiles} of ${summary.totalFiles} checked` : ''}`} aria-current=${current ? 'true' : nothing}
          @click=${event => { if (open && !current) { event.preventDefault(); this._select(unit) } }}>
          <span class="bundle-code-tree-chevron" aria-hidden="true"></span>${sourcePackageIcon('npm')}
          <span class="bundle-code-tree-dirname bundle-code-tree-package pull-review-package-label" data-tooltip-truncated data-tooltip=${unit.title}>${versionLabel(unit)}</span>${stand}
        </summary>
        ${open ? this._packageFiles(unit, shown, states, current, searching) : nothing}
      </details>
    </li>`
  }

  // A version's files as its row lists them, or that they are still read, or why they couldn't be.
  _packageFiles(unit, shown, states, current, searching) {
    if (unit.status === 'ready') return this._readyFiles(unit, shown, states, current, searching)
    return unit.status === 'error' ? html`<p class="pull-review-package-note" role="alert">${unit.loadError}
      <button type="button" class="npm-review-button npm-review-text-button" @click=${() => { unit.retry(); this._loadNext() }}>Retry</button></p>`
      : html`<p class="pull-review-package-note" role="status">Reading its files…</p>`
  }
  _readyFiles(unit, shown, states, current, searching) {
    if (unit._files.length === 0) return html`<p class="pull-review-package-note">No files differ.</p>`
    if (shown.length === 0) return html`<p class="pull-review-package-note">Every file has a verdict.</p>`
    return this._files(unit, buildBundleSourceTree(shown), states, current, searching || unit._files.length <= OPEN_FILES, 1)
  }

  // A version's files under `node`, as Compare's tree lays them out (bundle-compare-code.js).
  _files(unit, node, states, current, openAll, depth) {
    const dirs = [...node.dirs.entries()].toSorted(compareDirectoryOrder)
    const leaves = [...node.files.entries()].toSorted(([a], [b]) => a.localeCompare(b))
    const shownPath = current ? unit._path : null
    const contains = (child, path) => path != null && path.startsWith(`${child.sourcePath}/`)
    return html`<ul class="bundle-code-tree">${dirs.map(([name, child]) => {
      const compact = compactSourceDirectory(name, child, depth)
      const key = `${unit.key}\0${child.path}`
      const open = this._openDirs.get(key) ?? (openAll || contains(child, shownPath))
      const counts = [...pathsUnder(compact.node)].reduce((sum, path) => ({ total: sum.total + 1, checked: sum.checked + Number(Boolean(states.get(path)?.status)) }), { total: 0, checked: 0 })
      return html`<li class="bundle-code-tree-dir"><details .open=${live(open)} @toggle=${event => {
          if (this._openDirs.get(key) === event.currentTarget.open) return
          this._openDirs.set(key, event.currentTarget.open); this.requestUpdate()
        }}>
        <summary aria-label=${`${compact.node.sourcePath}, ${counts.checked} of ${counts.total} checked`}><span class="bundle-code-tree-chevron" aria-hidden="true"></span>
          <span class="bundle-code-tree-dirname bundle-compare-code-name" data-tooltip-truncated data-tooltip=${compact.node.sourcePath}>${compact.names.map((part, index) => html`${index > 0
            ? html`<span class="bundle-code-tree-separator">/</span>` : nothing}${part}`)}</span>
          <span class="bundle-compare-code-dir-count">${counts.checked}/${counts.total}</span></summary>
        ${open ? this._files(unit, compact.node, states, current, openAll, depth + 1) : nothing}</details></li>`
    })}${leaves.map(([name, path]) => {
      const kind = unit._kinds.get(path) ?? 'changed', status = states.get(path)?.status
      return html`<li class="bundle-code-tree-file"><button type="button" class=${classMap({ 'bundle-code-tree-link': true, current: path === shownPath })}
        aria-label=${`${path}, ${verdictLabels[status] ?? 'Not reviewed'}`} aria-current=${path === shownPath ? 'true' : nothing} @click=${() => this._select(unit, path)}>
        ${verdictIcon(status)}${sourceFileIcon(path)}<span class=${`bundle-code-tree-name bundle-compare-code-name ${kind}`} data-tooltip-truncated data-tooltip=${path}>${name}</span>
        ${states.get(path)?.notes ? html`<span class="npm-review-note-dot" aria-label="Has notes">•</span>` : nothing}
        <span class=${`bundle-compare-code-letter ${kind}`}>${KIND_LETTERS[kind] ?? 'M'}</span></button></li>`
    })}</ul>`
  }

  // The version picked: its title, its review's state and its own page; then
  // its comparison, as its review page draws it, each file's verdict and note
  // with it.
  _main(unit) {
    const shown = unit._shownReview, summary = unit.status === 'ready' ? unit._summary : null
    const own = shown?.publishedAt != null && shown.revokedAt === null && shown.user === this.session?.id
    const bar = html`<header class="bundle-code-main-bar pull-review-package-bar">
      <strong class="bundle-code-main-path" data-tooltip-truncated data-tooltip=${unit.title}>${unit.title}</strong>
      ${unit._patch ? html`<span class="npm-review-patched" data-tooltip=${patchSaid(unit)}>patch:${unit._patch.hash}</span>` : nothing}
      ${shown ? html`<span class="npm-review-status">${own ? html`<dependency-review-copy .text=${shown.formatted}></dependency-review-copy>` : nothing}${reviewBadge(shown)}</span>` : nothing}
      <span class="bundle-code-main-spacer"></span>
      ${summary ? html`<span class="npm-review-muted">${summary.checkedFiles} of ${summary.totalFiles} files checked</span>` : nothing}
      <a class="npm-review-button" href=${managedRoutePath(unit.route) ?? '#'} target="_blank" rel="noopener noreferrer" data-tooltip="Open its review page">Open alone</a>
    </header>`
    if (unit.status === 'error') {
      return html`${bar}<div class="npm-review-empty" role="alert">${unit.loadError}
        <button type="button" class="npm-review-button" @click=${() => { unit.retry(); this._loadNext() }}>Retry</button></div>`
    }
    if (unit.status !== 'ready') return html`${bar}<div class="npm-review-empty" role="status">Loading comparison…</div>`
    const extensions = { ...reviewExtensions(unit), rail: false, canSelect: () => !unit._blocked && !this._panel }
    return html`${bar}${unit._error ? html`<p class="npm-review-error" role="alert">${unit._error}</p>` : nothing}
      ${renderComparisonViewer({ base: unit._base, other: unit._other, diff: unit._diff, source: npmComparisonSource(unit.entry), path: unit._path, seek: null,
        baseName: unit._base.npm ? `${unit._base.npm.name}@${unit._base.npm.version}` : 'Empty package',
        otherName: `${unit.pkg.name}@${unit.pkg.version}${unit._patch ? ' (patched)' : ''}`,
        select: path => this._select(unit, path), extensions, mode: unit._mode })}
      ${unit._saveBlocked ? html`<div class="npm-review-saving" role="status">Saving changes…</div>` : nothing}`
  }

  // Finalize: each draft with a file checked, its coverage, its final
  // verdict and note, and, past those every file of which has a verdict,
  // the partial ones with Include partial on; the teams to publish to.
  _dialog(name) {
    if (this._panel !== 'publish') return nothing
    const drafts = this._drafts, teams = drafts[0]?._teams ?? []
    const publishing = drafts.filter(unit => unit._publishable(this._includePartial))
    const selected = this._selectedTeams ?? new Set()
    const busy = this._publishing
    return html`<dialog class="npm-review-dialog pull-review-dialog" aria-label="Publish reviews" @cancel=${event => { event.preventDefault(); this._closePanel() }}>
      <button type="button" class="detail-action npm-review-close" aria-label="Close panel" ?disabled=${busy} @click=${() => this._closePanel()}>×</button>
      <header class="npm-review-dialog-head"><h2>Publish reviews</h2><p>${name}</p></header>
      <form class="npm-review-publish-form" @submit=${event => { event.preventDefault(); void this._publishAll() }}>
        <div class="npm-review-dialog-body">
          <mode-switch class="pull-review-partial" label="Include partial" .checked=${this._includePartial} .disabled=${busy}
            data-tooltip="Publish too the reviews some files of which have no verdict yet"
            @click=${() => { if (!busy) this._includePartial = !this._includePartial }}></mode-switch>
          <ul class="pull-review-finals" aria-label="Reviews to publish">${drafts.map(unit => this._final(unit, busy))}</ul>
          ${teamOptions(this, 'Publish to teams', teams, selected, next => { this._selectedTeams = next },
            selected.size > 0 ? nothing : html`<p class="npm-review-error">${teams.length === 0 ? 'No teams you belong to have dependency review enabled.'
              : 'Select at least one team to publish.'}</p>`)}
        </div>
        <footer class="npm-review-dialog-footer"><p>Publishing freezes their verdicts and notes.<br>You can continue each in a new review to make changes.</p>
          <button type="submit" class="npm-review-button npm-review-primary npm-review-finalize" ?disabled=${busy || publishing.length === 0 || selected.size === 0}>Publish
            ${plural(publishing.length, 'review')} to ${plural(selected.size, 'team')} ${NEXT_ICON}</button></footer>
      </form>
    </dialog>`
  }

  // A draft as Finalize lists it: published with its verdict and note where
  // it is to be, else why not.
  _final(unit, busy) {
    const summary = unit._summary
    const full = summary.coverage === 'full'
    const why = !full && !this._includePartial ? 'Partial: published only with Include partial on.'
      : unit._needsPackageJson ? 'Review package.json before publishing a partial review.'
      : unit._unchangedContinuation ? 'Change a verdict or note to publish a new review.' : null
    return html`<li class=${classMap({ 'pull-review-final': true, 'is-left': why !== null })}>
      <div class="pull-review-final-head"><strong>${unit.title}</strong><span class=${full ? '' : 'dependency-review-partial'}>${full ? 'Full' : 'Partial'} · ${summary.checkedFiles}/${summary.totalFiles}</span></div>
      ${why ? html`<p class="npm-review-help">${why}</p>` : html`
        ${verdictChoices(`final:${unit.key}`, unit._finalStatus, status => { unit._finalStatus = status }, busy, unit._allowedVerdicts)}
        ${unit._securityLimit === 'reject' ? html`<p class="npm-review-help">Malware detected. Only Reject is available.</p>`
          : unit._securityLimit === 'request-changes' ? html`<p class="npm-review-help">Critical vulnerabilities detected.</p>` : nothing}
        <textarea aria-label=${`Final comment on ${unit.title}`} rows="2" maxlength="20000" .value=${live(unit._finalComment)} placeholder="Final note (optional)…"
          ?disabled=${busy} @input=${event => { unit._finalComment = event.target.value }}></textarea>`}
      ${unit._error ? html`<p class="npm-review-error" role="alert">${unit._error}</p>` : nothing}
    </li>`
  }
}

// The paths under a node of the tree.
function* pathsUnder(node) {
  yield* node.files.values()
  for (const child of node.dirs.values()) yield* pathsUnder(child)
}

customElements.define('pull-dependency-review', PullDependencyReview)
