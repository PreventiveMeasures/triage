import { LitElement, nothing } from 'lit'
import { state } from '#client/index.js'
import { dependencyReviews, discardDependencyReview, latestDependencyReview } from './client-managed.js'
import { openDiscardReviewDialog } from './lazy-dialogs.js'
import { loadNpmVersion, loadPatchedNpmVersion, npmPackageRoute, parseNpmPackageInput } from './npm-package.js'
import { managedHistory } from './managed-history.js'
import { showToast } from './toast.js'
import { allowedReviewVerdicts, isReviewableFile, needsPackageJsonReview, summarizeReview } from '../../common/dependency-reviews.js'
import { bundleComparisonDiff } from './bundle-comparison.js'
import { comparisonFileList, withinComparisonLimits } from './bundle-compare-files.js'
import { buildBundleSourceTree, orderedComparisonFiles } from './bundle-source-tree.js'
import { unifiedSections } from './bundle-compare-unified.js'
import { reviewTitle, sameReviewContext, selectReviewOnOpen, takeReviewSelection } from './npm-review-presentation.js'
import { renderReview } from './npm-review-view.js'
import { reviewView } from './bundle-compare-prefs.js'
import './bundle-selector.js'
import './mode-switch.js'

// A review's entries where none is shown, the same each time (`_summary`).
const NO_ENTRIES = Object.freeze([])

export const REVIEW_DISPLAY_LIMITS = { maxLines: 50_000, maxBytes: 2 * 1024 * 1024 }
export const EMPTY_REVIEW_BASE = { integrity: '(empty)', kind: 'sourcemap', json: { version: 3, sources: [], sourcesContent: [] }, fileSizes: new Map() }
// A review's context: its version, as `patch` changes it where given,
// against `base` or none, each as its patch changes it where it is so
// (npm-package.js loadPatchedNpmVersion, `npmPatch`).
export const reviewContext = (entry, base, patch = null) => ({ ecosystem: 'npm', package: entry.npm.name, version: entry.npm.version, integrity: entry.integrity,
  patchHash: patch?.hash ?? null, basePackage: base?.npm?.name ?? null, baseVersion: base?.npm?.version ?? null,
  baseIntegrity: base?.npm ? base.npmPatch?.integrity ?? base.integrity : null, basePatchHash: base?.npmPatch?.patch.hash ?? null })
// A review base as the route names it, `(empty)` for none.
const targetOf = (name, spec) => name ? `${name}@${spec ?? 'latest'}` : '(empty)'

// The Review tab as a mixin: pull-dependency-review.js runs one per version, headless.
export const ReviewTab = Base => class extends Base {
  static properties = {
    entry: { attribute: false }, details: { attribute: false }, request: { attribute: false }, session: { attribute: false }, source: { attribute: false },
    _teams: { state: true }, _selectedTeams: { state: true }, _additionalTeams: { state: true },
    _reviews: { state: true }, _loading: { state: true }, _error: { state: true }, _saving: { state: true }, _saveBlocked: { state: true },
    _file: { state: true }, _seek: { state: true },
    _finalStatus: { state: true }, _finalComment: { state: true },
    _base: { state: true }, _baseError: { state: true }, _panel: { state: true }, _path: { state: true },
    _selectedReview: { state: true }, _unchecked: { state: true }, _notice: { state: true }, _continuation: { state: true },
  }
  createRenderRoot() { return this }
  constructor() {
    super()
    this._teams = []; this._reviews = []; this._files = []; this._nonTextFiles = []; this._unified = null; this._unifiedText = null
    this._selectedTeams = new Set(); this._additionalTeams = new Map(); this._editors = new Map()
    this._file = null; this._path = null; this._patch = null; this._patched = null; this._basePatch = null
    this._loading = false; this._saving = false; this._error = null; this._context = null; this._key = null
    this._controller = new AbortController(); this._mode = 'code'
    this._panel = null; this._selectedReview = null; this._unchecked = false
    this._pendingSaves = []; this._saveBlocked = false
  }
  disconnectedCallback() { super.disconnectedCallback(); this._controller.abort(); this._cancelSaves(); this._dismissLoading?.(); this._key = null; this._baseKey = null }
  updated() {
    const dialog = this.querySelector('dialog'); if (dialog && !dialog.open) dialog.showModal()
    this._rememberBase()
  }
  // Whether it is the npm page's review, which that page's route and state follow.
  get _routed() { return state.bundleDetailsTab === 'review' && state.selectedBundle === this.entry?.integrity }
  _rememberBase() {
    if (!this._routed || !this._context || (!this._activeReview && this._ownPublished.length === 0 && !this._unsaved)) return
    state.npmReview = { bundle: this.entry.integrity,
      ...(this._context.basePackage ? { reviewPackage: this._context.basePackage, reviewSpec: this._context.baseVersion } : {}),
      ...(this._patch ? { patch: this._patch } : {}), ...(this._context.basePatchHash ? { basePatch: this._context.basePatchHash } : {}), started: true, user: this.session?.id }
  }
  get _writable() { return ['triage', 'manage', 'admin'].includes(this.session?.role) && !this.session?.viewer }
  // The files reviewed: the version's as its patch changes them, where the review is of it patched.
  get _other() { return this._patched ?? this.details }
  // Writes and publishes reviews: writable, with a team to publish to (the
  // server's dependency-reviews.ts reviewsIn); revoking and discarding need writable alone.
  get _reviewer() { return this._writable && this._teams.length > 0 }
  // The reader's own review of this context.
  _ownHere(review) { return review.user === this.session?.id && sameReviewContext(review, this._context) }
  get _activeReview() { return this._reviews.find(review => review.publishedAt === null && this._ownHere(review))
    ?? (this._continuation && this._continuation.review.user === this.session?.id ? this._continuation.review : null) }
  get _ownPublished() { return this._reviews.filter(review => review.publishedAt !== null && this._ownHere(review)).toSorted((a, b) => b.publishedAt - a.publishedAt) }
  get _shownReview() { return this._selectedReview ? this._reviews.find(review => review.id === this._selectedReview) : this._activeReview ?? this._ownPublished[0] ?? null }
  get _canEdit() { return this._reviewer && !this._selectedReview && (this._activeReview !== null || this._ownPublished.length === 0) }
  _isDirty(file, editor) { return !this._nonTextFiles.includes(file) && (editor.comment !== (editor.edit?.comment ?? '') || editor.status !== (editor.edit?.status ?? '')) }
  get _dirtyFiles() { return [...this._editors].filter(([file, editor]) => this._isDirty(file, editor)).map(([file]) => file) }
  get _blocked() { return this._saving || this._saveBlocked }
  get _unsaved() { return this._pendingSaves.length > 0 || this._dirtyFiles.length > 0 }
  get _draftStarted() { return this._canEdit && (this._unsaved || this._activeReview && !this._continuation
    || this._continuation && this._publishRevision != null && !this._unchangedContinuation) }
  // Worked out once for the review shown and the files compared, as a page of
  // many versions asks for each one's often (pull-dependency-review.js).
  get _summary() {
    const entries = this._shownReview?.entries ?? NO_ENTRIES, held = this._summaryHeld
    if (held?.entries === entries && held.files === this._files && held.nonText === this._nonTextFiles) return held.summary
    const summary = summarizeReview(entries, this._files, this._nonTextFiles)
    this._summaryHeld = { entries, files: this._files, nonText: this._nonTextFiles, summary }
    return summary
  }
  get _securityLimit() { return this.source?.reviewVerdictLimit?.(this.entry, this._base) ?? 'accept' }
  get _allowedVerdicts() {
    const entries = new Map((this._shownReview?.entries ?? []).map(entry => [entry.file, entry]))
    if (this._canEdit) {
      for (const [file, draft] of this._editors) entries.set(file, { file, status: draft.status || null })
    }
    return allowedReviewVerdicts([...entries.values()].filter(entry => !this._nonTextFiles.includes(entry.file)), this._securityLimit)
  }
  get _needsPackageJson() { return needsPackageJsonReview(this._activeReview?.entries ?? [], this._files, this._nonTextFiles) }
  get _unchangedContinuation() {
    const source = this._continuation?.source
    return Boolean(source && this._finalStatus === source.status && this._finalComment === source.comment)
  }
  // Whether the publish panel's draft may be published, as it is, and now, nothing else asked meanwhile.
  get _publishReady() {
    return this._canEdit && this._panel === 'publish' && this._activeReview?.revision === this._publishRevision
      && this._summary.checkedFiles > 0 && !this._needsPackageJson && !this._unchangedContinuation
      && this._selectedTeams.size > 0 && !this._unsaved && this._allowedVerdicts.includes(this._finalStatus)
  }
  get _canPublish() { return this._askable && this._publishReady }
  // The route's location of a review against `target`, of this version as
  // patched where it is (unless `patched` is false), `target` as `basePatch`
  // changes it, by default the base's now where it is the same.
  _location(target, patched = true, basePatch = target === this._target ? this._basePatch : null) {
    const parsed = target && target !== '(empty)' ? parseNpmPackageInput(target) : null
    return { ...parsed ? { reviewPackage: parsed.name, reviewSpec: parsed.spec } : {}, ...patched && this._patch ? { patch: this._patch } : {},
      ...parsed && basePatch ? { basePatch } : {} }
  }
  // `subject`'s context, the page's or a review's, as a change to it is
  // asked: a patched one's with where its patch is read.
  _asked(subject = this._context) {
    const context = Object.fromEntries(Object.keys(this._context).map(field => [field, subject[field] ?? null]))
    const source = (subject === this._context ? null : subject.patchSource) ?? this._patch
    return context.patchHash && source?.repoId != null
      ? { ...context, patchRepoId: source.repoId, patchCommit: source.commit, ...source.path == null ? {} : { patchPath: source.path } } : context
  }
  _navigate(target, basePatch = target === this._target ? this._basePatch : null) {
    return this._navigateTo(npmPackageRoute(this.entry, 'review', this._location(target, true, basePatch)))
  }
  // `route` opened, a review's drawn as this one's diff is (reviewView):
  // opening a review sets its view from its route alone (npm-package.js openNpmRoute).
  async _navigateTo(route) {
    if (this._blocked || this._loading) return
    const key = this._key, navigation = this._navigation = {}
    if (this._unsaved && !await this._saveAll()) return
    if (key === this._key && navigation === this._navigation && !this._unsaved) await managedHistory?.navigate(route.bundleTab === 'review' ? { ...route, ...reviewView(state) } : route)
  }
  // The route of the review shown, against its base as loaded (its exact
  // version, as its patch changes it where it does), drawn as its diff is.
  _shownRoute(base = this._base) {
    const location = this._location(targetOf(base.npm?.name, base.npm?.version), true, base.npmPatch?.patch.hash ?? null)
    return npmPackageRoute(this.entry, 'review', { ...location, ...reviewView(state) })
  }
  // A view setting changed in its diff (whitespace or type-only changes
  // hidden, pretty-printing): the URL of the review shown names it.
  _viewChanged() {
    if (!this._routed || !this._base || !this._context) return
    managedHistory?.replaceRoute(this._shownRoute())
  }
  // What a base load is for: the version, `target`, both patches and the session.
  _baseKeyOf(target) { return JSON.stringify([this.entry.integrity, target, this._patch, this._basePatch, this.session?.id, this.session?.role]) }
  // Pending requests and saves given up, for a new base or context.
  _restart() { this._controller.abort(); this._cancelSaves(); this._controller = new AbortController() }
  // Its base as `target` names it, as its patch (`_basePatch`, by its hash)
  // changes it where named so, and this version's files as its patch changes
  // them where the review is of it patched (`_patched`).
  async _loadBase(target, resume = false) {
    const key = this._baseKeyOf(target)
    if (this._baseKey === key) return
    this._baseKey = key; this._base = null; this._baseError = null; this._key = null
    this._restart()
    try {
      const signal = this._controller.signal
      const other = this._patch ? loadPatchedNpmVersion(this.entry, this._patch, { signal }) : Promise.resolve(this.details)
      other.catch(() => {})
      const latest = resume ? await latestDependencyReview(reviewContext(this.entry, null, this._patch), signal) : null
      if (this._baseKey !== key) return
      if (latest) [target, this._basePatch] = [targetOf(latest.basePackage, latest.baseVersion), latest.basePatchHash ?? null]
      const parsed = target === '(empty)' ? null : parseNpmPackageInput(target)
      const loaded = parsed ? await loadNpmVersion(parsed.name, parsed.spec ?? 'latest') : null
      const base = loaded && this._basePatch ? { ...await loadPatchedNpmVersion(loaded.entry, { hash: this._basePatch }, { signal }), npm: loaded.details.npm }
        : loaded?.details ?? EMPTY_REVIEW_BASE
      const reviewed = await other
      if (this._baseKey !== key) return
      // Its files as the server pairs them with the base's (bundle-comparison.js), the review opening on them.
      const diff = await bundleComparisonDiff(base, reviewed)
      if (this._baseKey !== key) return
      if (resume) {
        if (latest) selectReviewOnOpen(latest)
        this._target = target
        this.request = { bundle: this.entry.integrity, ...this._location(target) }
        this._baseKey = this._baseKeyOf(target)
      }
      this._patched = this._patch ? reviewed : null; this._base = base; this._ensureContext(base, diff)
    } catch (error) { if (this._baseKey === key) [this._baseError, this._baseStatus] = [error.message, error.status ?? null] }
  }
  _ensureContext(base, diff) {
    const context = reviewContext(this.entry, base, this._patch), key = JSON.stringify([this.session?.id, this.session?.role, context])
    if (key === this._key) return
    this._restart()
    this._context = context; this._diff = diff
    const files = comparisonFileList(base, this._other, this._diff)
    this._files = orderedComparisonFiles(buildBundleSourceTree(files.map(file => file.path)))
    const nonText = new Set(files.filter(file => !isReviewableFile(file.before, file.after)).map(file => file.path))
    this._nonTextFiles = this._files.filter(path => nonText.has(path))
    // The whole diff in the tree's order, where it is of text alone, as the
    // Files rail copies it: its sections, and its text once it is asked for.
    const byPath = new Map(files.map(file => [file.path, file]))
    this._unified = unifiedSections(this._files.map(path => byPath.get(path))); this._unifiedText = null
    this._mode = withinComparisonLimits(files, REVIEW_DISPLAY_LIMITS) ? 'diff' : 'code'
    this._key = key; this._teams = []; this._reviews = []; this._selectedTeams = new Set(); this._additionalTeams = new Map()
    this._selectedReview = null; this._continuation = null; this._editors.clear(); this._path = this._files[0] ?? null; this._panel = null; this._notice = ''
    this._resetEditor(this._path); this._saving = false
    void this._refresh(true)
    if (this._routed) {
      const target = targetOf(base.npm?.name, base.npm?.version)
      const location = this._location(target, true, base.npmPatch?.patch.hash ?? null)
      state.npmReview = { bundle: this.entry.integrity, ...location }
      // Pin tags to the exact bytes shown without loading the same base again.
      this._baseKey = this._baseKeyOf(target)
      managedHistory?.replaceRoute(this._shownRoute(base))
    }
  }
  async _refresh(initializeTeams = false) {
    const key = this._key
    while (key === this._key && this._pendingSaves.length > 0) {
      if ((await Promise.all(this._pendingSaves.map(save => save.promise))).some(review => !review)) return
    }
    if (key !== this._key) return
    const dismiss = this._loadingShown()
    this._loading = true; this._error = null
    try {
      const { reviews, teams } = await dependencyReviews({ ...this._context, allBases: true }, null, null, this._controller.signal)
      if (key === this._key) {
        const preserve = this._unsaved
        this._reviews = reviews; this._teams = teams
        if (reviews.some(review => review.publishedAt === null && this._ownHere(review))) this._continuation = null
        this._rememberBase()
        const selection = takeReviewSelection(this._context)
        const selected = selection && reviews.find(review => review.id === selection.review.id)
        if (selected?.publishedAt != null) {
          if (selection.continueReview) this._continue(selected.id, selected.revision)
          else this._selectedReview = selected.id
        }
        this._selectedTeams = new Set(teams.filter(team => initializeTeams ? teams.length === 1 : this._selectedTeams.has(team.id)).map(team => team.id))
        if (!preserve) this._clearEditors(this._file)
      }
    } catch (error) { if (key === this._key && error.name !== 'AbortError') this._error = error.message }
    finally { dismiss(); if (key === this._key) this._loading = false }
  }
  _loadingShown() {
    this._dismissLoading?.()
    return this._dismissLoading = showToast('Loading reviews…', { duration: 0 })
  }
  _resetEditor(file = null) { this._publishRevision = null; this._file = file; this._editorState(file) }
  _clearEditors(file = this._path) { this._editors.clear(); this._resetEditor(file) }
  _editorState(file) {
    let editor = this._canEdit ? this._editors.get(file) : null
    if (!editor) {
      const edit = this._shownReview?.entries.find(row => row.file === file && row.status) ?? null, nonText = this._nonTextFiles.includes(file)
      editor = { edit, revision: this._activeReview?.revision ?? null, comment: nonText ? '' : edit?.comment ?? '', status: nonText ? '' : edit?.status ?? '' }
      if (this._canEdit) this._editors.set(file, editor)
    }
    return { ...editor, dirty: this._isDirty(file, editor) }
  }
  _editFile(file, values) {
    if (!this._canEdit || this._blocked) return
    this._resetEditor(file)
    Object.assign(this._editors.get(file), values)
    this.requestUpdate()
  }
  _setFileStatus(file, status) { if (this._blocked || this._nonTextFiles.includes(file)) return; this._editFile(file, { status, ...status ? {} : { comment: '' } }); return this._saveFile(file) }
  _selectFile(path) {
    if (this._blocked || !this._files.includes(path)) return
    this._path = path; this._resetEditor(path)
  }
  _openLine({ path, line, query }) {
    if (this._blocked || !this._files.includes(path)) return
    this._seek = { path, line: line - 1, query }
    this._selectFile(path)
  }
  _openPanel(panel) { this._panel = panel }
  async _openReview(review, continueReview = false) {
    if (this._blocked || this._loading) return
    if (sameReviewContext(review, this._context)) {
      if (continueReview) this._continue(review.id, review.revision)
      else if (review.publishedAt === null) this._resume()
      else this._showPublished(review)
      return
    }
    const key = this._key
    if (this._unsaved && !await this._saveAll() || key !== this._key) return
    selectReviewOnOpen(review, continueReview)
    await this._navigate(targetOf(review.basePackage, review.baseVersion), review.basePatchHash ?? null)
  }
  _closePanel() {
    if (this._blocked) return
    this.querySelector('dialog')?.close(); this._panel = null
  }
  _showPublished(review) {
    this._selectedReview = review.id; this._panel = null
    // Private buffers survive, but published snapshots never use them.
    this._file = this._path
  }
  _resume() { this._selectedReview = null; this._panel = null; this._resetEditor(this._path) }
  async _discard(review) {
    if (this._blocked || this._loading || !this._writable || review.user !== this.session.id || review.publishedAt !== null) return
    const active = review === this._activeReview, key = this._key, signal = this._controller.signal
    this._saving = true; this._error = null
    try {
      const { confirmed } = await openDiscardReviewDialog({ reviewTitle: reviewTitle(review), signal })
      if (!confirmed || signal.aborted || key !== this._key) return
      // Let pending saves settle so deletion uses their revision and cannot race them.
      await Promise.all(this._pendingSaves.map(save => save.promise))
      if (signal.aborted || key !== this._key || !this._writable) return
      review = active ? this._activeReview : this._reviews.find(row => row.id === review.id)
      if (!review || review.user !== this.session.id || review.publishedAt !== null) return
      const local = review === this._continuation?.review
      if (!local) await discardDependencyReview(review.id, review.revision, this.session.csrfToken, signal)
      if (signal.aborted || key !== this._key) return
      if (!local) this._reviews = this._reviews.filter(row => row.id !== review.id)
      if (sameReviewContext(review, this._context)) {
        this._continuation = null; this._selectedReview = null; this._clearEditors()
        this._finalStatus = null; this._finalComment = ''; this._panel = null
        if (this._ownPublished.length === 0 && state.npmReview?.bundle === this.entry.integrity) delete state.npmReview.started
      }
      this._notice = 'Draft discarded.'
    } catch (error) { if (key === this._key && error.name !== 'AbortError') this._error = error.message }
    finally { if (key === this._key) this._saving = false }
  }
  _continue(reviewId, revision) {
    const source = this._reviews.find(review => review.id === reviewId && review.revision === revision && review.publishedAt !== null && this._ownHere(review))
    if (!source || this._activeReview || !this._reviewer) return null
    this._continuation = { source, review: { ...source, publishedAt: null, revokedAt: null, status: null, teams: [] } }
    this._selectedTeams = new Set(this._teams.length === 1 ? this._teams.map(team => team.id) : [])
    this._selectedReview = null; this._panel = null; this._clearEditors()
    this._notice = 'A new draft will be saved when you make a change.'
    return this._activeReview
  }
  async _persistContinuation(save) {
    const continuation = this._continuation, key = this._key
    const { review } = await dependencyReviews(this._asked(), { action: 'continue', reviewId: continuation.source.id,
      revision: continuation.source.revision }, this.session.csrfToken, this._controller.signal)
    if (key !== this._key || this._continuation !== continuation || save && this._pendingSaves[0] !== save) return null
    this._acceptSave(review, { revision: continuation.source.revision })
    return review
  }
  _cancelSaves() {
    for (const save of this._pendingSaves) { clearTimeout(save.timer); save.resolve(null) }
    this._pendingSaves = []; this._saveBlocked = false
  }
  _queueSave(change) {
    const pending = this._pendingSaves.findLast(save => save.change.file === change.file)
    if (pending && pending.change.comment === change.comment && pending.change.status === change.status) return pending.promise
    const save = { change, slow: false }
    save.promise = new Promise(resolve => { save.resolve = resolve })
    save.timer = setTimeout(() => { save.slow = true; this._saveBlocked = true }, 3000)
    this._pendingSaves.push(save)
    this.requestUpdate()
    if (this._pendingSaves.length === 1) void this._flushSaves()
    return save.promise
  }
  // A review as the server answered it, in place of the one before.
  _putReview(review) { this._reviews = [...this._reviews.filter(row => row.id !== review.id), review] }
  _acceptSave(review, change) {
    this._putReview(review)
    this._continuation = null
    // Rebase only our own edits; a revision changed in another tab still conflicts.
    for (const [file, buffer] of this._editors) {
      if (buffer.revision !== change.revision) continue
      buffer.revision = review.revision; buffer.edit = review.entries.find(row => row.file === file && row.status) ?? null
    }
    for (const { change: pending } of this._pendingSaves.slice(1)) {
      if (pending.revision !== change.revision) continue
      pending.revision = review.revision; pending.reviewId = review.id
      pending.entryId = review.entries.find(row => row.file === pending.file)?.id ?? null
    }
    if (this._canEdit) this._resetEditor(this._file)
    this._notice = 'Saved privately.'; this._rememberBase()
  }
  async _flushSaves() {
    while (this._pendingSaves.length > 0) {
      const save = this._pendingSaves[0]
      this._error = null
      try {
        if (this._continuation) {
          const continued = await this._persistContinuation(save)
          if (!continued || this._pendingSaves[0] !== save) return
          Object.assign(save.change, { reviewId: continued.id, revision: continued.revision,
            entryId: continued.entries.find(row => row.file === save.change.file)?.id ?? null })
        }
        const { review } = await dependencyReviews(this._asked(), save.change, this.session.csrfToken, this._controller.signal)
        if (this._pendingSaves[0] !== save) return
        this._acceptSave(review, save.change)
        clearTimeout(save.timer); this._pendingSaves.shift(); save.resolve(review)
        this._saveBlocked = this._pendingSaves.some(pending => pending.slow)
        this.requestUpdate()
      } catch (error) {
        if (this._pendingSaves[0] !== save) return
        this._cancelSaves()
        if (error.name !== 'AbortError') this._error = error.message
        this.requestUpdate(); return
      }
    }
  }
  // Whether a change may be asked now: none while another is saved or the reviews are read.
  get _askable() { return !this._blocked && this._pendingSaves.length === 0 && !this._loading && this._writable }
  // A change asked (`ask()`'s `{ context, change }`, as dependencyReviews
  // takes them; null for none), its review told to `apply`: that review, else
  // null, why said (`_error`).
  async _ask(ask, apply) {
    if (!this._askable) return null
    const key = this._key
    this._saving = true; this._error = null
    try {
      const asked = await ask()
      if (!asked || key !== this._key) return null
      const { review } = await dependencyReviews(asked.context, asked.change, this.session.csrfToken, this._controller.signal)
      if (key !== this._key) return null
      apply(review)
      return review
    } catch (error) { if (key === this._key && error.name !== 'AbortError') this._error = error.message; return null }
    finally { if (key === this._key) this._saving = false }
  }
  // `change` as dependencyReviews takes it, of the review it names, else of the versions shown.
  _askedFor(change) { return { context: this._asked(this._reviews.find(review => review.id === change.reviewId) ?? this._context), change } }
  _change(change) {
    if (change.action === 'continue') return Promise.resolve(this._askable ? this._continue(change.reviewId, change.revision) : null)
    return this._ask(() => this._askedFor(change), review => { this._putReview(review); this._rememberBase() })
  }
  _saveFile(file) {
    if (!this._canEdit || this._saving || this._loading) return null
    const editor = this._editorState(file), pending = this._pendingSaves.some(save => save.change.file === file), review = this._activeReview
    if (!editor.dirty && !pending) return review
    if (!editor.status && !editor.comment.trim() && !editor.edit?.id && !pending) {
      this._editors.delete(file)
      if (file === this._file) this._resetEditor(file)
      return review
    }
    return this._queueSave({ action: 'save', reviewId: review?.id ?? null, revision: editor.revision,
      entryId: editor.edit?.id ?? null, file, comment: editor.comment, status: this._nonTextFiles.includes(file) ? null : editor.status || null })
  }
  async _saveAll() {
    const key = this._key
    while (key === this._key && this._canEdit) {
      if (this._pendingSaves.length > 0) {
        if ((await Promise.all(this._pendingSaves.map(save => save.promise))).some(review => !review)) return false
        continue
      }
      const files = this._dirtyFiles
      if (files.length === 0) return true
      if (!await this._saveFile(files[0])) return false
    }
    return false
  }
  async _beginPublish() {
    if (!this._canEdit || this._saving || this._loading || this._finalizing || !this._summary.checkedFiles) return
    const key = this._key
    this._finalizing = true
    try {
      if (this._unsaved && !await this._saveAll()) return
      if (key !== this._key || !this._canEdit || this._unsaved || !this._summary.checkedFiles) return
      const review = this._activeReview
      if (!review) return
      const allowed = this._allowedVerdicts, continued = this._continuation?.source.status
      this._finalStatus = allowed.includes(continued) ? continued : allowed[0]; this._finalComment = review.comment ?? ''
      this._publishRevision = review.revision; this._panel = 'publish'
    } finally { this._finalizing = false }
  }
  _publish() { return this._ask(() => this._publication(), review => this._published({ review })) }
  // The publication the publish panel asks for, as one alone or several
  // together ask it (pull-dependency-review.js): `{ context, change }` as
  // dependencyReviews takes them, a continuation saved first as a draft of
  // its own; null where none may be asked.
  async _publication() {
    if (!this._publishReady) return null
    let change = { action: 'publish', reviewId: this._activeReview.id, revision: this._publishRevision, teamIds: [...this._selectedTeams],
      finalStatus: this._finalStatus, finalComment: this._finalComment }
    if (change.finalStatus && this._continuation) {
      const continued = await this._persistContinuation()
      if (!continued) return null
      change = { ...change, reviewId: continued.id, revision: continued.revision }
    }
    return this._askedFor(change)
  }
  // A publication answered, `{ review }`, or `{ error }`: whether it was
  // published, shown so where it is of the versions shown.
  _published({ review, error }) {
    if (error) { this._error = error; return false }
    this._putReview(review)
    if (sameReviewContext(review, this._context)) {
      this._selectedReview = review.id; this._panel = null
      this._editors.clear(); this._notice = 'Published. Verdicts and notes are now frozen.'
    }
    this._rememberBase()
    return true
  }
  render() {
    if (!this.entry?.npm || !this.details) return nothing
    const request = this.request?.bundle === this.entry.integrity ? this.request : {}
    this._target = targetOf(request.reviewPackage, request.reviewSpec)
    // One patch for as long as it names the same, as the route's is made anew.
    if (JSON.stringify(request.patch ?? null) !== JSON.stringify(this._patch)) this._patch = request.patch ?? null
    this._basePatch = request.basePatch ?? null
    void this._loadBase(this._target, request.resume)
    return renderReview(this)
  }
}
export class NpmReview extends ReviewTab(LitElement) {}
customElements.define('npm-review', NpmReview)
