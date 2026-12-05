// A pull request's versions reviewed together, under its team's Dependencies. Each version runs
// its own Review tab headless (npm-review.js ReviewTab), so its drafts and publications are those
// of its own page.
import { LitElement, html, nothing } from 'lit'
import { classMap } from 'lit/directives/class-map.js'
import { live } from 'lit/directives/live.js'
import { loadNpmVersion, loadNpmVersionAhead } from './npm-package.js'
import { ReviewTab } from './npm-review.js'
import { patchTag, reviewExtensions, teamOptions, verdictChoices } from './npm-review-view.js'
import { reviewBadge, reviewProgress, reviewTitle, yoursMark } from './npm-review-presentation.js'
import { renderComparisonViewer } from './bundle-compare-view.js'
import { npmComparisonSource } from './npm-compare-source.js'
import { addedVersions, depsCount, pullDependencies, reviewableVersions, seedPullDependencies, staleReviews, subscribePullDependencies, unreachedMark, versionKey } from './pull-dependencies.js'
import { reviewBase } from './npm-delta.js'
import { managedRoutePath } from '../../common/managed/routes.js'
import { sourcePackageIcon } from './source-file-icon.js'
import { NEXT_ICON } from './lit-icons.js'
import { publishDependencyReviews } from './client-managed.js'
import { later, retryWait } from './server-asks.js'
import './dependency-review-copy.js'
import './mode-switch.js'

// Versions read at once, each with the one it is against, as the server loads few at once (npm-loads.ts).
const LOADS_AT_ONCE = 2
const plural = (count, noun) => `${count.toLocaleString('en-US')} ${noun}${count === 1 ? '' : 's'}`
// Versions by name, those only a lockfile asks for (`unreached`, marked !) last, as the Dependencies tab lists them.
const unitOrder = (a, b) => Number(a.unreached === true) - Number(b.unreached === true) || a.name.localeCompare(b.name)

class PackageReview extends ReviewTab(class {}) {
  constructor(page, pkg, { review, repoId, head }) {
    super()
    this._page = page
    this.pkg = pkg
    this.key = versionKey(pkg)
    this.target = reviewBase(pkg, review)
    // Read where its row's review link reads it (team-dependencies.js versionRow).
    this._patch = pkg.patch?.path ? { hash: pkg.patch.hash, repoId, commit: head, path: pkg.patch.path } : null
    this._started = false; this._busyTries = 0
  }
  get session() { return this._page.session }
  // Asked for once needed: it lists the package's versions.
  get source() { return this._source ??= npmComparisonSource(this.entry) }
  get status() { return this._baseError ? 'error' : this._base ? 'ready' : this._started ? 'loading' : 'waiting' }
  get _routed() { return false }
  _loadingShown() { return () => {} }
  requestUpdate() { this._page?.requestUpdate() }
  get title() { return this._context ? reviewTitle(this._context) : `${this.pkg.name} ${this.pkg.version}` }
  get route() {
    return { view: 'npm', packageName: this.pkg.name, packageSpec: this.pkg.version, bundleTab: 'review',
      ...this.target ? { reviewPackage: this.target.name, reviewSpec: this.target.version } : {}, ...this._patch ? { patch: this._patch } : {} }
  }
  dispose() { this._controller.abort(); this._cancelSaves(); this._key = this._baseKey = null }
  async load() {
    this._started = true; this._baseError = null; this._baseStatus = null; this._baseKey = null
    // Its base read meanwhile, for _loadBase to take.
    if (this.target) loadNpmVersionAhead(this.target.name, this.target.version)
    try {
      ({ entry: this.entry, details: this.details } = await loadNpmVersion(this.pkg.name, this.pkg.version))
      await this._loadBase(this.target ? `${this.target.name}@${this.target.version}` : '(empty)')
    } catch (error) { [this._baseError, this._baseStatus] = [error.message, error.status ?? null] }
    // Refused while the server loads others' versions: told reading still, and read again in its turn a while after.
    if (this._baseStatus !== 429) { this._busyTries = 0; return }
    this._baseError = null
    later(retryWait(this._busyTries++), () => {
      this._started = false
      if (this._page?.isConnected) this._page._loadNext()
    })
  }
}
// Its Review tab's reactive state redraws the page instead.
for (const name of Object.keys(PackageReview.properties)) {
  if (Object.hasOwn(PackageReview.prototype, name)) continue
  Object.defineProperty(PackageReview.prototype, name, { get() { return this._drawn?.[name] },
    set(value) { (this._drawn ??= {})[name] = value; this.requestUpdate() } })
}

// The reader's own review of a version, as its row ends with it: once its
// reviews are read, the one it shows (their draft, else their latest
// published one); before, as the pull request's answer tells it (`told`,
// the server's `draft` against the version it is reviewed against, then
// `yours`), so each row tells it before its versions are read. Their
// published review of it against another version, which it shows none of,
// marked so all the same, as the Dependencies tab marks it.
function ownMark(unit, told) {
  const read = unit.status === 'ready' && !unit._loading, shown = read ? unit._shownReview : null
  if (shown) return shown.publishedAt != null && shown.revokedAt === null ? yoursMark({ status: shown.status, partial: unit._summary.coverage === 'partial' }) : reviewBadge(shown)
  if (!read && told.draft) return reviewBadge({ publishedAt: null, revokedAt: null })
  return told.yours ? yoursMark(told.yours) : nothing
}
// How many of its files are checked, of how many: before its versions are
// read, of a draft the answer tells, how many it checks.
function checkedCount(unit, told) {
  if (unit.status === 'ready') return `${unit._summary.checkedFiles}/${unit._summary.totalFiles}`
  if (unit.status === 'error') return '!'
  return told.draft ? `${told.draft.checked}/…` : '…'
}

// A version's row, `told` as the pull request's answer tells it now.
function packageRow(unit, told = unit.pkg) {
  const { pkg, target } = unit
  return html`${sourcePackageIcon('npm')}<span class="bundle-code-tree-dirname pull-review-package-label" data-tooltip-truncated data-tooltip=${unit.title}>
      <span class="pull-review-package-name">${pkg.name}</span><span class="pull-review-package-version">${target
        ? `${target.name === pkg.name ? target.version : `${target.name}@${target.version}`} → ` : 'new '}${pkg.version}</span>${unit._patch
        ? html`<span class="team-deps-patched">patched</span>` : nothing}</span>${unreachedMark(pkg)}
    ${ownMark(unit, told)}
    <npm-delta .name=${pkg.name} .version=${pkg.version} .base=${target?.version ?? '(empty)'} .baseName=${target?.name ?? pkg.name} .patch=${unit._patch}></npm-delta>
    <span class="bundle-compare-code-dir-count">${checkedCount(unit, told)}</span>`
}

export class PullDependencyReview extends LitElement {
  static properties = {
    team: { attribute: false }, repositories: { attribute: false }, pull: { attribute: false }, session: { attribute: false },
    _selected: { state: true }, _panel: { state: true }, _includePartial: { state: true }, _selectedTeams: { state: true }, _publishing: { state: true },
    _notice: { state: true },
  }
  createRenderRoot() { return this }
  constructor() {
    super()
    this._units = new Map()
    this._selected = null; this._panel = null; this._includePartial = false; this._selectedTeams = null; this._publishing = false; this._notice = ''
    this._notify = pull => { if (!pull || (pull.repoId === this.pull?.repoId && pull.number === this.pull?.number)) this.requestUpdate() }
    // Its publication given up as it leaves.
    this._controller = new AbortController()
  }
  connectedCallback() { super.connectedCallback(); this._unsubscribe = subscribePullDependencies(this._notify) }
  disconnectedCallback() {
    super.disconnectedCallback()
    this._controller.abort()
    this._controller = new AbortController()
    this._unsubscribe?.()
    for (const unit of this._units.values()) unit.dispose()
  }
  updated() { const dialog = this.querySelector(':scope > dialog'); if (dialog && !dialog.open) dialog.showModal?.() }
  get _blocked() { return this._publishing || [...this._units.values()].some(unit => unit._blocked) }
  get _repository() { return (this.repositories ?? []).find(repo => repo.repoId === this.pull?.repoId) ?? null }

  willUpdate() {
    const pull = this.pull
    // Its versions its reader didn't review alone, as the server tells them (`remaining`).
    this._answer = pull && this._repository ? pullDependencies(pull.repoId, pull.number, true, { remaining: true }) : null
    if (this._answer?.status !== 'ready' || !this._answer.review?.canReview) return
    // Each version as the answer tells it now, the reader's reviews of it with it.
    this._told = new Map(addedVersions(this._answer).versions.map(pkg => [versionKey(pkg), pkg]))
    // Versions listed once stay, though their reviews pass since, or their reader's published review leaves them out.
    const size = this._units.size
    for (const pkg of reviewableVersions(this._answer)) {
      if (!this._units.has(versionKey(pkg))) this._units.set(versionKey(pkg), new PackageReview(this, pkg, { review: this._answer.review, repoId: pull.repoId, head: this._answer.head }))
    }
    if (this._units.size > size) this._units = new Map([...this._units].toSorted(([, a], [, b]) => unitOrder(a.pkg, b.pkg)))
    if (!this._units.has(this._selected)) this._selected = this._units.keys().next().value ?? null
    this._loadNext()
  }
  // The one shown first, then in order.
  _loadNext() {
    const units = [...this._units.values()]
    let loading = units.filter(unit => unit.status === 'loading').length
    for (const unit of new Set([this._units.get(this._selected), ...units])) {
      if (unit?.status !== 'waiting') continue
      if (loading++ >= LOADS_AT_ONCE) break
      void unit.load().finally(() => { if (this.isConnected) this._loadNext() })
    }
  }
  _select(unit, path = null) {
    if (unit._blocked || this._panel) return
    if (unit.key !== this._selected) { this._selected = unit.key; this._loadNext() }
    if (path) unit._selectFile(path)
  }

  get _drafts() { return [...this._units.values()].filter(unit => unit.status === 'ready' && unit._canEdit && unit._activeReview && unit._summary.checkedFiles > 0) }
  _publishable(unit) { return unit._canPublish && (this._includePartial || unit._summary.coverage === 'full') }
  _pickTeams(teams) {
    this._selectedTeams = teams
    for (const unit of this._units.values()) unit._selectedTeams = teams
  }
  async _beginPublish() {
    if (this._blocked) return
    for (const unit of this._drafts) await unit._beginPublish()
    const teams = this._drafts[0]?._teams
    if (!teams) return
    this._pickTeams(this._selectedTeams ?? new Set(teams.length === 1 ? [teams[0].id] : []))
    this._notice = ''; this._panel = 'publish'
  }
  _closePanel() {
    if (this._publishing) return
    for (const unit of this._units.values()) unit._panel = null
    this.querySelector(':scope > dialog')?.close?.(); this._panel = null
  }
  // Those publishable published in one request (POST /api/npm/reviews/publish),
  // each told its own answer, each saving meanwhile; the pull request's
  // dependencies its reader didn't review, its copy button's reviews among
  // them, told with them, else asked for again, as are those others show.
  async _publishAll() {
    const units = this._drafts.filter(unit => this._publishable(unit))
    if (this._publishing || units.length === 0) return
    this._publishing = true
    const { repoId, number } = this.pull
    let published = 0, pull = null
    // Each one's continuation saved first, one at a time, as each loads both
    // its versions; one refused (changed in another tab, say) told why on it alone.
    const asked = []
    try {
      for (const unit of units) {
        const key = unit._key
        try {
          const publication = await unit._publication()
          if (publication && key === unit._key) asked.push({ unit, key, publication })
        } catch (error) { if (key === unit._key && error.name !== 'AbortError') unit._error = error.message }
      }
      for (const { unit } of asked) unit._saving = true
      const told = await publishDependencyReviews(asked.map(one => one.publication), this.session.csrfToken, this._controller.signal, { repoId, number, remaining: true })
      for (const [at, { unit, key }] of asked.entries()) if (key === unit._key && unit._published(told.results[at])) published++
      pull = told.pull
    } catch (error) {
      if (error.name === 'AbortError') return
      for (const unit of units) unit._error = error.message
    } finally {
      for (const { unit, key } of asked) if (key === unit._key) unit._saving = false
      this._publishing = false
    }
    // Its copy button tells them at once, as read again with them, else once read again.
    if (pull) seedPullDependencies(repoId, [[number, pull]], true, { remaining: true })
    staleReviews([{ repoId, number }], { remaining: !pull })
    this._notice = `Published ${plural(published, 'review')}${published < units.length ? `; ${units.length - published} failed` : ''}.`
    if (published === units.length) this._closePanel()
  }

  // Why nothing is shown, where it isn't.
  _said(answer) {
    if (!answer) return 'This pull request’s repository is none of this team’s.'
    if (answer.status === 'loading') return 'Reading its dependencies…'
    if (answer.status === 'error') return answer.error
    if (!answer.review) return 'Its repository reviews no dependencies for you.'
    if (!answer.review.canReview) return 'You publish reviews to no team counting for its repository.'
    return this._units.size === 0 ? 'None of its versions wants your review here.' : null
  }

  render() {
    const answer = this._answer, said = this.pull ? this._said(answer) : ''
    if (said !== null) return html`<p class="npm-review-empty" role="status">${said}</p>`
    const unit = this._units.get(this._selected)
    return html`${this._toolbar(answer, unit)}${this._view(unit)}<span class="npm-review-announcement" role="status">${this._notice}</span>${this._dialog()}`
  }

  _toolbar(answer, unit) {
    const ready = [...this._units.values()].filter(one => one.status === 'ready')
    const checked = ready.reduce((sum, one) => sum + one._summary.checkedFiles, 0), total = ready.reduce((sum, one) => sum + one._summary.totalFiles, 0)
    return html`<div class="npm-review-toolbar"><nav class="npm-review-toolbar-group" aria-label="Review breadcrumbs">
        <a class="pull-review-pull" href=${`https://github.com/${this._repository.name}/pull/${this.pull.number}`} target="_blank" rel="noopener noreferrer">${this._repository.name}#${this.pull.number}</a>
        ${depsCount(answer, true)}${NEXT_ICON}<a class="npm-review-button npm-review-text-button npm-review-package" href=${managedRoutePath(unit.route)} target="_blank" rel="noopener noreferrer"><span>${unit.title}</span></a>${patchTag(unit)}</nav>
      <div class="npm-review-summary-actions">
        ${answer.formatted ? html`<dependency-review-copy .text=${answer.formatted} .label=${'Copy your dependency reviews'}></dependency-review-copy>` : nothing}
        <div class="npm-review-progress-block"><span><strong>${checked} of ${total}</strong> files checked</span>${reviewProgress(checked, total)}</div>
        <button type="button" class="npm-review-button npm-review-primary" ?disabled=${this._blocked || this._drafts.length === 0}
          @click=${() => void this._beginPublish()}>Finalize reviews ${NEXT_ICON}</button>
      </div></div>`
  }

  // Each version a row of the tree, the one shown holding its viewer's own tree of files.
  _tree(shown, files) {
    return html`<ul class="bundle-code-tree root" aria-label="Versions to review">${[...this._units.values()].map(unit => html`<li
      class=${classMap({ 'bundle-code-tree-dir': true, 'pull-review-package': true, current: unit === shown })}><details ?open=${unit === shown}>
      <summary @click=${event => { event.preventDefault(); this._select(unit) }}><span class="bundle-code-tree-chevron" aria-hidden="true"></span>${packageRow(unit,
        this._told?.get(unit.key))}</summary>
      ${unit === shown ? files : nothing}</details></li>`)}</ul>`
  }

  _view(unit) {
    if (unit.status !== 'ready') {
      const note = unit.status === 'error' ? html`${unit._baseError} <button type="button" class="npm-review-button npm-review-text-button"
        @click=${() => { void unit.load(); this.requestUpdate() }}>Retry</button>` : 'Reading its files…'
      return html`<div class="bundle-code-view"><aside class="bundle-code-rail"><div class="bundle-code-rail-body">${this._tree(unit,
        html`<p class="pull-review-package-note" role="status">${note}</p>`)}</div></aside></div>`
    }
    return html`${unit._error ? html`<p class="npm-review-error" role="alert">${unit._error}</p>` : nothing}
      ${renderComparisonViewer({ base: unit._base, other: unit._other, diff: unit._diff, source: unit.source, path: unit._path, seek: null,
        baseName: unit._base.npm ? `${unit._base.npm.name}@${unit._base.npm.version}` : 'Empty package', otherName: `${unit.pkg.name}@${unit.pkg.version}${unit._patch ? ' (patched)' : ''}`,
        select: path => this._select(unit, path), extensions: { ...reviewExtensions(unit), railTree: files => this._tree(unit, files) }, mode: unit._mode })}
      ${unit._saveBlocked ? html`<div class="npm-review-saving" role="status">Saving changes…</div>` : nothing}`
  }

  _dialog() {
    if (this._panel !== 'publish') return nothing
    const busy = this._publishing, drafts = this._drafts, selected = this._selectedTeams ?? new Set(), teams = drafts[0]?._teams ?? []
    const publishing = drafts.filter(unit => this._publishable(unit)).length
    return html`<dialog class="npm-review-dialog" aria-label="Publish reviews" @cancel=${event => { event.preventDefault(); this._closePanel() }}>
      <button type="button" class="detail-action npm-review-close" aria-label="Close panel" ?disabled=${busy} @click=${() => this._closePanel()}>×</button>
      <header class="npm-review-dialog-head"><h2>Publish reviews</h2><p>${this._repository.name}#${this.pull.number}</p></header>
      <form class="npm-review-publish-form" @submit=${event => { event.preventDefault(); void this._publishAll() }}>
        <div class="npm-review-dialog-body">
          <mode-switch class="pull-review-partial" label="Include partial" .checked=${this._includePartial} .disabled=${busy}
            @click=${() => { if (!busy) this._includePartial = !this._includePartial }}></mode-switch>
          <ul class="pull-review-finals" aria-label="Reviews to publish">${drafts.map(unit => this._final(unit, busy))}</ul>
          ${teamOptions(this, 'Publish to teams', teams, selected, next => this._pickTeams(next),
            selected.size > 0 ? nothing : html`<p class="npm-review-error">Select at least one team to publish.</p>`)}
        </div>
        <footer class="npm-review-dialog-footer"><p>Publishing freezes their verdicts and notes.</p>
          <button type="submit" class="npm-review-button npm-review-primary" ?disabled=${busy || publishing === 0}>Publish
            ${plural(publishing, 'review')} to ${plural(selected.size, 'team')} ${NEXT_ICON}</button></footer>
      </form>
    </dialog>`
  }

  _final(unit, busy) {
    const summary = unit._summary
    const full = summary.coverage === 'full'
    const why = !full && !this._includePartial ? 'Partial: published with Include partial on.'
      : unit._needsPackageJson ? 'Review package.json before publishing a partial review.'
      : unit._unchangedContinuation ? 'Change a verdict or note to publish a new review.' : null
    return html`<li class=${classMap({ 'pull-review-final': true, 'is-left': why !== null })}>
      <div class="pull-review-final-head"><strong>${unit.title}</strong><span>${full ? 'Full' : 'Partial'} · ${summary.checkedFiles}/${summary.totalFiles}</span></div>
      ${why ? html`<p class="npm-review-help">${why}</p>` : html`
        ${verdictChoices(`final:${unit.key}`, unit._finalStatus, status => { unit._finalStatus = status }, busy, unit._allowedVerdicts)}
        <textarea aria-label=${`Final comment on ${unit.title}`} rows="2" maxlength="20000" .value=${live(unit._finalComment)} placeholder="Final note (optional)…"
          ?disabled=${busy} @input=${event => { unit._finalComment = event.target.value }}></textarea>`}
      ${unit._error ? html`<p class="npm-review-error" role="alert">${unit._error}</p>` : nothing}
    </li>`
  }
}

customElements.define('pull-dependency-review', PullDependencyReview)
