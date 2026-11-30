// What a review of one version holds and how it is written, as the Review
// tab (npm-review.js) and a pull request's review of its versions together
// (pull-dependency-review.js) share it: the reader's reviews of its context
// (`_context`, its version against its base), their draft's verdicts and
// notes by file as edited (`_editors`), each change saved in its turn
// (`_pendingSaves`), and a review published, continued or revoked
// (`_change`). Both ask the server alike, a change at a time, so what is
// kept of a review is the same whichever wrote it.
//
// A class it extends holds `session`, `entry` (the version), `details` (its
// files), `_patched` (them as its patch changes them, where it is so),
// `_base`, `source` (its verdict limit), `_controller`, `_key` (the
// context's, changed as it is), and draws itself again as DRAFT_STATE
// changes; `_rememberBase` hears that a draft or a publication was written,
// `_reviewsLoading` and `_reviewsRead` that its reviews are read.
import { dependencyReviews } from './client-managed.js'
import { allowedReviewVerdicts, isReviewableFile, needsPackageJsonReview, summarizeReview } from '../../common/dependency-reviews.js'
import { sameReviewContext } from './npm-review-presentation.js'
import { comparisonFileList, withinComparisonLimits } from './bundle-compare-files.js'
import { buildBundleSourceTree, orderedComparisonFiles } from './bundle-source-tree.js'

// A comparison short enough to draw as one diff, else drawn a file at a time.
export const REVIEW_DISPLAY_LIMITS = { maxLines: 50_000, maxBytes: 2 * 1024 * 1024 }
// What it holds that draws its page again as it changes.
export const DRAFT_STATE = ['_teams', '_reviews', '_loading', '_error', '_saving', '_saveBlocked', '_file', '_finalStatus', '_finalComment', '_selectedReview', '_continuation']

export const ReviewDraft = Base => class extends Base {
  _rememberBase() {}
  // What shows its reviews are read, answering what hides it; and what hears them read.
  _reviewsLoading() { return () => {} }
  _reviewsRead() {}
  // Its files as `diff` pairs them with `base`'s: the paths changed
  // (`_files`) in its tree's order, those not text (`_nonTextFiles`), and
  // whether they are drawn as one diff (`_mode`); each one's row, by path.
  _compared(base, diff) {
    this._diff = diff
    const files = comparisonFileList(base, this._other, diff)
    this._files = orderedComparisonFiles(buildBundleSourceTree(files.map(file => file.path)))
    const nonText = new Set(files.filter(file => !isReviewableFile(file.before, file.after)).map(file => file.path))
    this._nonTextFiles = this._files.filter(path => nonText.has(path))
    this._mode = withinComparisonLimits(files, REVIEW_DISPLAY_LIMITS) ? 'diff' : 'code'
    return new Map(files.map(file => [file.path, file]))
  }
  // Its reviews, of any base, as the server lists them once its saves are
  // made; whether they were read.
  async _refresh(initializeTeams = false) {
    const key = this._key
    while (key === this._key && this._pendingSaves.length > 0) {
      if ((await Promise.all(this._pendingSaves.map(save => save.promise))).some(review => !review)) return false
    }
    if (key !== this._key) return false
    const dismiss = this._reviewsLoading()
    this._loading = true; this._error = null
    try {
      const { reviews, teams } = await dependencyReviews({ ...this._context, allBases: true }, null, null, this._controller.signal)
      if (key !== this._key) return false
      const preserve = this._unsaved
      this._reviews = reviews; this._teams = teams
      if (reviews.some(review => review.publishedAt === null && this._ownHere(review))) this._continuation = null
      this._reviewsRead(reviews, teams, initializeTeams)
      if (!preserve) this._clearEditors(this._file)
      return true
    } catch (error) {
      if (key === this._key && error.name !== 'AbortError') this._error = error.message
      return false
    } finally { dismiss(); if (key === this._key) this._loading = false }
  }
  // Its final verdict and note as Finalize sets them out of its draft
  // `review`: a continued one's verdict where still allowed, else the most
  // favorable allowed; and the revision they are of.
  _seedFinal(review) {
    const allowed = this._allowedVerdicts, continued = this._continuation?.source.status
    this._finalStatus = allowed.includes(continued) ? continued : allowed[0]; this._finalComment = review.comment ?? ''
    this._publishRevision = review.revision
  }
  // Whether its draft publishes as its final verdict stands: as Finalize
  // read it, a file checked, package.json too where partial, changed from
  // what it continues, saved, its verdict allowed.
  get _publishReady() {
    return this._canEdit && this._activeReview?.revision === this._publishRevision && this._summary.checkedFiles > 0 && !this._needsPackageJson
      && !this._unchangedContinuation && !this._unsaved && this._allowedVerdicts.includes(this._finalStatus)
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
  get _summary() { return summarizeReview(this._shownReview?.entries ?? [], this._files, this._nonTextFiles) }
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
  // `subject`'s context, the page's or a review's, as a change to it is
  // asked: a patched one's with where its patch is read.
  _asked(subject = this._context) {
    const context = Object.fromEntries(Object.keys(this._context).map(field => [field, subject[field] ?? null]))
    const source = (subject === this._context ? null : subject.patchSource) ?? this._patch
    return context.patchHash && source?.repoId != null
      ? { ...context, patchRepoId: source.repoId, patchCommit: source.commit, ...source.path == null ? {} : { patchPath: source.path } } : context
  }
  // Pending requests and saves given up, for a new base or context.
  _restart() { this._controller.abort(); this._cancelSaves(); this._controller = new AbortController() }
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
  async _change(change) {
    if (this._blocked || this._pendingSaves.length > 0 || this._loading || !this._writable) return null
    if (change.action === 'continue') return this._continue(change.reviewId, change.revision)
    const key = this._key
    this._saving = true; this._error = null
    try {
      if (change.action === 'publish' && change.finalStatus && this._continuation) {
        const continued = await this._persistContinuation()
        if (!continued) return null
        change = { ...change, reviewId: continued.id, revision: continued.revision }
      }
      const subject = this._reviews.find(review => review.id === change.reviewId) ?? this._context
      const { review } = await dependencyReviews(this._asked(subject), change, this.session.csrfToken, this._controller.signal)
      if (key !== this._key) return null
      this._putReview(review)
      if (change.action === 'publish' && change.finalStatus && sameReviewContext(review, this._context)) {
        this._selectedReview = review.id; this._panel = null
        this._editors.clear(); this._notice = 'Published. Verdicts and notes are now frozen.'
      }
      this._rememberBase()
      return review
    } catch (error) { if (key === this._key && error.name !== 'AbortError') this._error = error.message; return null }
    finally { if (key === this._key) this._saving = false }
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
}
