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
import { fetchRepositoryItem } from './client-managed.js'
import { loadNpmVersion, loadPatchedNpmVersion } from './npm-package.js'
import { EMPTY_REVIEW_BASE, reviewContext } from './npm-review.js'
import { DRAFT_STATE, ReviewDraft } from './npm-review-draft.js'
import { patchSaid, patchTag, reviewExtensions, teamOptions, verdictChoices } from './npm-review-view.js'
import { reviewBadge, reviewProgress, reviewTitle } from './npm-review-presentation.js'
import { compareSemver } from '../../common/bundle-compare-versions.js'
import { bundleComparisonDiff } from './bundle-comparison.js'
import { buildBundleSourceTree, compactSourceDirectory, compareDirectoryOrder, defaultOpenDirectories, filterBundleSourceTree, navigateBundleSourceTree } from './bundle-source-tree.js'
import { KIND } from './bundle-compare-code.js'
import { renderComparisonViewer } from './bundle-compare-view.js'
import { npmComparisonSource } from './npm-compare-source.js'
import { npmReviewLimit } from './npm-overview.js'
import { addedVersions, pullDependencies, reviewOf, reviewableVersions, staleReviews, subscribePullDependencies, versionKey } from './pull-dependencies.js'
import { reviewBase } from './npm-delta.js'
import { managedHistory } from './managed-history.js'
import { managedRouteForIds, managedRoutePath } from '../../common/managed/routes.js'
import { sourceFileIcon, sourcePackageIcon } from './source-file-icon.js'
import { NEXT_ICON, SEARCH_ICON } from './lit-icons.js'
import './dependency-review-copy.js'
import './mode-switch.js'
import './bundle-code-splitter.js'

// Versions read at once, each its two versions' files and their comparison;
// and published at once, each read again by the server as it is.
const LOADS_AT_ONCE = 2
const PUBLISHES_AT_ONCE = 3
const plural = (count, noun) => `${count.toLocaleString('en-US')} ${noun}${count === 1 ? '' : 's'}`

// What a version's review holds that draws its page again as it changes:
// its draft's (npm-review-draft.js), and how far it is read.
const DRAWN = [...DRAFT_STATE, 'status']

// One version of the pull request's, reviewed as its review page reviews it
// (ReviewDraft): `pkg` as the pull request's answer tells it, against
// `target` (reviewBase), as its patch (`_patch`, where it is a patched one's)
// changes it. `status` is 'waiting', 'loading', 'ready' or 'error' (`loadError`).
class PackageReview extends ReviewDraft(class {}) {
  constructor(page, pkg, { review, repoId, head }) {
    super()
    this._drawn = {}
    this._page = page
    this.pkg = pkg
    this.key = versionKey(pkg)
    this.target = reviewBase(pkg, review)
    this._patch = pkg.patch?.path ? { hash: pkg.patch.hash, repoId, commit: head, path: pkg.patch.path } : null
    this.entry = null; this.details = null; this._patched = null; this._base = null; this._diff = null; this._tree = null
    this._teams = []; this._reviews = []; this._files = []; this._nonTextFiles = []; this._kinds = new Map(); this._mode = 'code'
    this._editors = new Map(); this._pendingSaves = []; this._saveBlocked = false
    this._file = null; this._path = null; this._loading = false; this._saving = false; this._error = null
    this._context = null; this._key = null; this._controller = new AbortController()
    this._selectedReview = null; this._continuation = null; this._publishRevision = null; this._finalStatus = null; this._finalComment = ''
    this.status = 'waiting'; this.loadError = null
  }
  get session() { return this._page.session }
  requestUpdate() { this._page.requestUpdate() }
  // Its final verdict held to what the server would allow it, as its page's is (npm-overview.js).
  get _securityLimit() { return npmReviewLimit(this.entry, this._base) }
  // What its comparison shows beside its files, as its page has it, once.
  get viewSource() { return this._viewSource ??= npmComparisonSource(this.entry) }
  // Whether it is its patch alone that is reviewed: against its own version as npm has it.
  get patchAlone() { return Boolean(this._patch && this.target?.name === this.pkg.name && this.target.version === this.pkg.version) }
  // As its review page names it, and its route.
  get title() { return this._context ? reviewTitle(this._context) : `${this.pkg.name} ${this.pkg.version}${this._patch ? ' (patched)' : ''}` }
  get route() {
    return { view: 'npm', packageName: this.pkg.name, packageSpec: this.pkg.version, bundleTab: 'review',
      ...this.target ? { reviewPackage: this.target.name, reviewSpec: this.target.version } : {}, ...this._patch ? { patch: this._patch } : {} }
  }
  // Its own review, published, where it shows one: what its page would freeze.
  get published() { return this._shownReview?.publishedAt == null ? null : this._shownReview }
  dispose() { this._controller.abort(); this._cancelSaves(); this._key = null }
  // Its two versions' files, as its patch changes them where it does, their
  // comparison and its reviews, as its page reads them, each as soon as what
  // it needs is read.
  async load() {
    if (this.status === 'loading' || this.status === 'ready') return
    this.status = 'loading'; this.loadError = null
    const signal = this._controller.signal, { pkg, target } = this
    try {
      const version = loadNpmVersion(pkg.name, pkg.version, { signal })
      const [{ entry, details }, base, reviewed] = await Promise.all([version,
        target ? loadNpmVersion(target.name, target.version, { signal }).then(read => read.details) : EMPTY_REVIEW_BASE,
        version.then(read => this._patch ? loadPatchedNpmVersion(read.entry, this._patch, { signal }) : read.details)])
      if (signal.aborted) return
      Object.assign(this, { entry, details, _patched: this._patch ? reviewed : null, _base: base })
      this._context = reviewContext(entry, base, this._patch); this._key = JSON.stringify([this.session?.id, this.session?.role, this._context])
      const reviews = this._refresh()
      const byPath = this._compared(base, await bundleComparisonDiff(base, reviewed))
      this._kinds = new Map([...byPath].map(([path, file]) => [path, file.kind]))
      this._tree = buildBundleSourceTree(this._files)
      this._path = this._files[0] ?? null; this._clearEditors(this._path)
      if (!await reviews) throw new Error(this._error ?? 'Its reviews couldn’t be read.')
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
  // Its draft's final verdict and note, as Finalize review sets them on its
  // page, kept while its draft is as it was; whether it has one to publish.
  _preparePublish() {
    const review = this._activeReview
    if (!this._canEdit || !review || this._unsaved || !this._summary.checkedFiles) return false
    if (this._publishRevision !== review.revision) this._seedFinal(review)
    return true
  }
  // Whether its draft is published as Finalize stands, as its page would publish it, partial only where `partial`.
  _publishable(partial) { return (partial || this._summary.coverage === 'full') && this._publishReady }
}
for (const name of DRAWN) {
  Object.defineProperty(PackageReview.prototype, name, { configurable: true, get() { return this._drawn[name] },
    set(value) { if (this._drawn[name] !== value) { this._drawn[name] = value; this.requestUpdate() } } })
}

// What a version is reviewed against, as its row names it: none, a new
// package's; nothing, of its patch alone; else the version it replaced.
function againstOf({ pkg, target, patchAlone }) {
  if (!target) return 'new'
  if (patchAlone) return ''
  return target.name === pkg.name ? `${target.version} →` : `${target.name}@${target.version} →`
}
// A version as its row names it: its name, what it is reviewed against, and
// whether it is reviewed as its patch changes it.
function versionLabel(unit) {
  const against = againstOf(unit)
  return html`<span class="pull-review-package-name">${unit.pkg.name}</span><span class="pull-review-package-version">${against
    ? html`<span class="pull-review-package-against">${against}</span> ` : nothing}${unit.pkg.version}</span>${unit._patch
    ? html`<span class="team-deps-patched pull-review-patched" data-tooltip=${`${unit.patchAlone ? 'Its patch alone. ' : ''}${patchSaid(unit)}`}>${unit.patchAlone
      ? 'patch alone' : 'patched'}</span>` : nothing}`
}
// Where a version's row stands: why it couldn't be read, that it is still
// read, else its review's state and how many of its files are checked.
function standing(unit) {
  if (unit.status === 'error') return html`<span class="pull-review-package-state is-error" data-tooltip=${unit.loadError}>!</span>`
  if (unit.status !== 'ready') return html`<span class="pull-review-package-state" aria-label="Reading it">…</span>`
  const checked = unit._treeProgress.checked, own = unit.published ?? unit._activeReview, total = unit._files.length
  return html`${own ? reviewBadge(own) : nothing}<span class="bundle-compare-code-dir-count" data-tooltip=${`${checked} of ${total} files checked`}>${checked}/${total}</span>`
}

export class PullDependencyReview extends LitElement {
  static properties = {
    team: { attribute: false }, repositories: { attribute: false }, pull: { attribute: false }, session: { attribute: false },
    _selected: { state: true }, _openPackages: { state: true }, _query: { state: true }, _unchecked: { state: true },
    _panel: { state: true }, _includePartial: { state: true }, _selectedTeams: { state: true }, _publishing: { state: true },
    _notice: { state: true }, _title: { state: true },
  }
  createRenderRoot() { return this }
  constructor() {
    super()
    this.team = null; this.repositories = []; this.pull = null; this.session = null
    // Each version's review, by its key, in the order listed.
    this._units = new Map()
    this._selected = null; this._openPackages = new Set(); this._openDirs = new Map(); this._query = ''; this._unchecked = false
    this._panel = null; this._includePartial = false; this._selectedTeams = null; this._publishing = false; this._notice = ''
    this._title = null
    this._notify = pull => { if (!pull || (pull.repoId === this.pull?.repoId && pull.number === this.pull?.number)) this.requestUpdate() }
  }
  connectedCallback() {
    super.connectedCallback()
    this._unsubscribe = subscribePullDependencies(this._notify)
    this._controller = new AbortController()
    if (this.pull) {
      fetchRepositoryItem(this.pull.repoId, this.pull.number, { signal: this._controller.signal }).then(item => { this._title = item?.title || null; return null }, () => {})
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
  // The pull request's repository, of the team's.
  get _repository() { return (this.repositories ?? []).find(repo => repo.repoId === this.pull?.repoId) ?? null }

  // A review of each version it adds the reader reviews here, those listed
  // before kept, whatever their review since; each read in its turn, the one
  // shown first.
  _sync(answer) {
    const head = answer.head ?? null, repoId = this.pull.repoId
    for (const pkg of reviewableVersions(answer).toSorted((a, b) => a.name.localeCompare(b.name) || compareSemver(a.version, b.version))) {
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
  _retry(unit) { unit.retry(); this._loadNext() }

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
  // Each draft published as Finalize stands, as its own page publishes it, a
  // few at once; then the pull request read again, its copy telling them.
  async _publishAll() {
    const teamIds = [...this._selectedTeams ?? []]
    const units = this._drafts.filter(unit => unit._publishable(this._includePartial))
    if (this._publishing || units.length === 0 || teamIds.length === 0) return
    this._publishing = true
    const queue = [...units]
    let published = 0
    try {
      await Promise.all(Array.from({ length: Math.min(PUBLISHES_AT_ONCE, queue.length) }, async () => {
        for (let unit = queue.shift(); unit; unit = queue.shift()) {
          if (await unit._change({ action: 'publish', reviewId: unit._activeReview.id, revision: unit._publishRevision, teamIds,
            finalStatus: unit._finalStatus, finalComment: unit._finalComment })) published++
        }
      }))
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
    const message = (text, role = 'status') => html`<div class="npm-review-toolbar">${this._crumbs(name)}</div><p class="npm-review-empty" role=${role}>${text}</p>`
    if (!repo) return message('This pull request’s repository is none of this team’s.', 'alert')
    const answer = this._answer
    if (answer.status === 'loading') return message('Reading its dependencies…')
    if (answer.status === 'error') return message(answer.error, 'alert')
    if (!answer.review) return message('Its repository reviews no dependencies for you.', 'alert')
    if (!answer.review.canReview) return message('You publish reviews to no team counting for its repository.', 'alert')
    // Each version's decorations of its files (npm-review-view.js), how many are checked among them.
    const extensions = new Map([...this._units.values()].map(unit => [unit, reviewExtensions(unit)]))
    return html`${this._toolbar(answer, name)}
      ${this._units.size === 0 ? html`<p class="npm-review-empty" role="status">None of its versions wants your review here.</p>` : this._view(extensions)}
      <span class="npm-review-announcement" role="status">${this._notice}</span>${this._dialog(name)}`
  }

  // Back to the team's Dependencies, then the pull request, linked where `href` is given, and `extra`.
  _crumbs(name, href = null, extra = nothing) {
    return html`<nav class="npm-review-toolbar-group" aria-label="Review breadcrumbs"><button type="button" class="npm-review-button npm-review-text-button"
      ?disabled=${this._blocked} @click=${() => void this._leave()}>Dependencies</button>${NEXT_ICON}${href
      ? html`<a class="pull-review-pull" href=${href} target="_blank" rel="noopener noreferrer">${name}</a>` : html`<span>${name}</span>`}${extra}</nav>`
  }

  // Its breadcrumbs, the pull request's copy of the reader's reviews (as its
  // card has it), how many of its files are checked, and Finalize.
  _toolbar(answer, name) {
    const units = [...this._units.values()]
    const checked = units.reduce((sum, unit) => sum + unit._treeProgress.checked, 0), total = units.reduce((sum, unit) => sum + unit._files.length, 0)
    // Those it adds that wait on reviews it can't take here, and those past those listed.
    const wanted = addedVersions(answer).versions.filter(pkg => reviewOf(pkg, answer.review) === 'wanted')
    const elsewhere = wanted.filter(pkg => !this._units.has(versionKey(pkg))).length, untold = Math.max(0, (answer.review.toReview ?? 0) - wanted.length)
    const said = [elsewhere > 0 ? `${plural(elsewhere, 'version')} not reviewable here` : '', untold > 0 ? `${plural(untold, 'version')} past those listed` : '']
    return html`<div class="npm-review-toolbar pull-review-toolbar">${this._crumbs(name, `https://github.com/${this._repository.name}/pull/${this.pull.number}`, html`
        ${this._title ? html`<span class="pull-review-title" data-tooltip-truncated data-tooltip=${this._title}>${this._title}</span>` : nothing}
        ${elsewhere + untold > 0 ? html`<span class="npm-review-muted" data-tooltip=${said.filter(Boolean).join('; ')}>+${(elsewhere + untold).toLocaleString('en-US')}</span>` : nothing}`)}
      <div class="npm-review-summary-actions">
        ${answer.formatted ? html`<span class="npm-review-status"><dependency-review-copy .text=${answer.formatted} .label=${'Copy your dependency reviews'}></dependency-review-copy></span>` : nothing}
        <div class="npm-review-progress-block"><span><strong>${checked.toLocaleString('en-US')} of ${total.toLocaleString('en-US')}</strong> files checked</span>
          ${reviewProgress(checked, total)}</div>
        <button type="button" class="npm-review-button npm-review-primary npm-review-finalize" ?disabled=${this._blocked || this._drafts.length === 0}
          @click=${() => void this._beginPublish()}>Finalize reviews ${NEXT_ICON}</button>
      </div></div>`
  }

  _view(extensions) {
    const unit = this._units.get(this._selected) ?? null
    return html`<div class="bundle-code-view pull-review-view">${this._rail(unit, extensions)}
      <bundle-code-splitter role="separator" tabindex="0" aria-orientation="vertical" aria-label="Resize file tree" data-tooltip="Drag to resize · double-click to reset"></bundle-code-splitter>
      <div class="bundle-code-main pull-review-main">${unit ? this._main(unit, extensions.get(unit)) : nothing}</div></div>`
  }

  // The tree: each version by its name, as what it is reviewed against, its
  // changed files under it, each with its verdict; those the query names, or
  // whose files it does, and only files still to check where so filtered.
  _rail(current, extensions) {
    const query = this._query.trim().toLowerCase()
    const units = [...this._units.values()]
    const checked = units.reduce((sum, unit) => sum + unit._treeProgress.checked, 0), total = units.reduce((sum, unit) => sum + unit._files.length, 0)
    const rows = units.flatMap(unit => {
      const named = !query || `${unit.pkg.name}@${unit.pkg.version}`.toLowerCase().includes(query), { states } = unit._treeProgress
      const tree = unit._tree && filterBundleSourceTree(unit._tree, named ? '' : query, '', this._unchecked ? path => !states.get(path)?.status : null)
      return named || tree ? [{ unit, tree }] : []
    })
    return html`<aside class="bundle-code-rail pull-review-rail">
      <div class="bundle-code-rail-head"><span class="bundle-code-rail-label">Packages</span><span class="bundle-code-rail-count">${units.length.toLocaleString('en-US')}</span></div>
      <div class="bundle-compare-code-filter">
        <label class="bundle-compare-code-search">${SEARCH_ICON}
          <input type="search" placeholder="Find a package or file…" aria-label="Find a package or file" spellcheck="false" autocomplete="off"
            .value=${live(this._query)} @input=${event => { this._query = event.target.value }}>
        </label>
        <div class="npm-review-filters" aria-label="Filter review files">
          <button type="button" class="npm-review-button" aria-pressed=${String(!this._unchecked)} @click=${() => { this._unchecked = false }}>All ${total.toLocaleString('en-US')}</button>
          <button type="button" class="npm-review-button" aria-pressed=${String(this._unchecked)} @click=${() => { this._unchecked = true }}>Unchecked ${(total - checked).toLocaleString('en-US')}</button>
        </div>
      </div>
      <div class="bundle-code-rail-body bundle-compare-code-tree">
        ${rows.length === 0 ? html`<div class="bundle-code-search-empty">No packages or files match.</div>` : html`<ul class="bundle-code-tree root pull-review-tree"
          aria-label="Packages to review" @keydown=${navigateBundleSourceTree}>${rows.map(({ unit, tree }) => this._packageRow(unit, tree, extensions.get(unit), unit === current,
            Boolean(query)))}</ul>`}
      </div>
    </aside>`
  }

  // A version's row and, open, its files (`tree`, as filtered): how many are
  // checked, its review's state, or that it is still read, or why it
  // couldn't be. A click on it opens it, shown; one open, not shown, is
  // shown; the one shown is closed.
  _packageRow(unit, tree, ext, current, searching) {
    const open = searching || this._openPackages.has(unit.key)
    const checked = unit.status === 'ready' ? `, ${unit._treeProgress.checked} of ${unit._files.length} checked` : ''
    return html`<li class=${classMap({ 'bundle-code-tree-dir': true, 'pull-review-package': true, current })}>
      <details .open=${live(open)} @toggle=${event => { if (!searching) this._togglePackage(unit, event.currentTarget.open) }}>
        <summary aria-label=${`${unit.title}${checked}`} aria-current=${current ? 'true' : nothing}
          @click=${event => { if (open && !current) { event.preventDefault(); this._select(unit) } }}>
          <span class="bundle-code-tree-chevron" aria-hidden="true"></span>${sourcePackageIcon('npm')}
          <span class="bundle-code-tree-dirname bundle-code-tree-package pull-review-package-label" data-tooltip-truncated data-tooltip=${unit.title}>${versionLabel(unit)}</span>${standing(unit)}
        </summary>
        ${open ? this._packageFiles(unit, tree, ext, current, searching) : nothing}
      </details>
    </li>`
  }

  // Why a version couldn't be read, to read it again.
  _failed(unit, className) {
    return html`<p class=${className} role="alert">${unit.loadError}
      <button type="button" class="npm-review-button npm-review-text-button" @click=${() => this._retry(unit)}>Retry</button></p>`
  }

  // A version's files as its row lists them, or that they are still read, or why they couldn't be.
  _packageFiles(unit, tree, ext, current, searching) {
    if (unit.status === 'error') return this._failed(unit, 'pull-review-package-note')
    if (unit.status !== 'ready') return html`<p class="pull-review-package-note" role="status">Reading its files…</p>`
    if (unit._files.length === 0) return html`<p class="pull-review-package-note">No files differ.</p>`
    if (!tree) return html`<p class="pull-review-package-note">Every file has a verdict.</p>`
    return this._files(unit, tree, ext, current ? unit._path : null, searching ? null : defaultOpenDirectories(unit._tree), 1)
  }

  // A version's files under `node`, as Compare's tree lays them out
  // (bundle-compare-code.js), decorated as Review's (`ext`); its directories
  // open as there (`opened`, all where null), those above the file shown too.
  _files(unit, node, ext, shown, opened, depth) {
    const dirs = [...node.dirs.entries()].toSorted(compareDirectoryOrder)
    const leaves = [...node.files.entries()].toSorted(([a], [b]) => a.localeCompare(b))
    return html`<ul class="bundle-code-tree">${dirs.map(([name, child]) => {
      const compact = compactSourceDirectory(name, child, depth)
      const key = `${unit.key}\0${child.path}`
      const open = this._openDirs.get(key) ?? (!opened || opened.has(child.path) || Boolean(shown?.startsWith(`${child.sourcePath}/`)))
      return html`<li class="bundle-code-tree-dir"><details .open=${live(open)} @toggle=${event => {
          if (this._openDirs.get(key) === event.currentTarget.open) return
          this._openDirs.set(key, event.currentTarget.open); this.requestUpdate()
        }}>
        <summary aria-label=${ext.directoryLabel(compact.node)}><span class="bundle-code-tree-chevron" aria-hidden="true"></span>
          <span class="bundle-code-tree-dirname bundle-compare-code-name" data-tooltip-truncated data-tooltip=${compact.node.sourcePath}>${compact.names.map((part, index) => html`${index > 0
            ? html`<span class="bundle-code-tree-separator">/</span>` : nothing}${part}`)}</span>
          <span class="bundle-compare-code-dir-count">${ext.directorySummary(compact.node)}</span></summary>
        ${open ? this._files(unit, compact.node, ext, shown, opened, depth + 1) : nothing}</details></li>`
    })}${leaves.map(([name, path]) => {
      const kind = KIND[unit._kinds.get(path)] ?? KIND.changed
      return html`<li class="bundle-code-tree-file"><button type="button" class=${classMap({ 'bundle-code-tree-link': true, current: path === shown })}
        aria-label=${ext.fileLabel(path)} aria-current=${path === shown ? 'true' : nothing} @click=${() => this._select(unit, path)}>
        ${ext.filePrefix(path)}${sourceFileIcon(path)}<span class=${`bundle-code-tree-name bundle-compare-code-name ${kind.kind}`} data-tooltip-truncated data-tooltip=${path}>${name}</span>
        ${ext.fileSuffix(path)}<span class=${`bundle-compare-code-letter ${kind.kind}`} data-tooltip=${kind.label}>${kind.letter}</span></button></li>`
    })}</ul>`
  }

  // The version picked: its title, its patch, its review's state and its own
  // page; then its comparison, as its review page draws it, each file's
  // verdict and note with it.
  _main(unit, ext) {
    const ready = unit.status === 'ready', shown = unit._shownReview
    const own = shown?.publishedAt != null && shown.revokedAt === null && shown.user === this.session?.id
    const bar = html`<header class="bundle-code-main-bar pull-review-package-bar">
      <strong class="bundle-code-main-path" data-tooltip-truncated data-tooltip=${unit.title}>${unit.title}</strong>${patchTag(unit)}
      ${shown ? html`<span class="npm-review-status">${own ? html`<dependency-review-copy .text=${shown.formatted}></dependency-review-copy>` : nothing}${reviewBadge(shown)}</span>` : nothing}
      <span class="bundle-code-main-spacer"></span>
      ${ready ? html`<span class="npm-review-muted">${unit._treeProgress.checked} of ${unit._files.length} files checked</span>` : nothing}
      <a class="npm-review-button" href=${managedRoutePath(unit.route) ?? '#'} target="_blank" rel="noopener noreferrer" data-tooltip="Open its review page">Open alone</a>
    </header>`
    if (unit.status === 'error') return html`${bar}${this._failed(unit, 'npm-review-empty')}`
    if (!ready) return html`${bar}<div class="npm-review-empty" role="status">Loading comparison…</div>`
    return html`${bar}${unit._error ? html`<p class="npm-review-error" role="alert">${unit._error}</p>` : nothing}
      ${renderComparisonViewer({ base: unit._base, other: unit._other, diff: unit._diff, source: unit.viewSource, path: unit._path, seek: null,
        baseName: unit._base.npm ? `${unit._base.npm.name}@${unit._base.npm.version}` : 'Empty package',
        otherName: `${unit.pkg.name}@${unit.pkg.version}${unit._patch ? ' (patched)' : ''}`,
        select: path => this._select(unit, path), extensions: { ...ext, rail: false, canSelect: () => !unit._blocked && !this._panel }, mode: unit._mode })}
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

customElements.define('pull-dependency-review', PullDependencyReview)
