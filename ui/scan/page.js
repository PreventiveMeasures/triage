import { LitElement, html, nothing } from 'lit'
import { appMarkup } from '../view/markup.js'
import { live } from 'lit/directives/live.js'
import { repeat } from 'lit/directives/repeat.js'
import { BUNDLE_ICON_SVG, CODE_ICON_SVG, REPORT_ICON_SVG } from '../view/icons.js'
import { fetchScanModels } from '../view/scan-models.js'
import { loadLatest } from '../view/scan-model-picker.js'
import '../view/repository-selector.js'
import '../view/workspace-selector.js'
import '../view/bundle-selector.js'
import './report-inputs.js'
import './regime-editor.js'
import './depth-toggle.js'
import './mode-selector.js'
import './schedules.js'
import { SCAN_PAGE_STYLES } from './page-styles.js'
import { ADD_ROW_ICON, REMOVE_ROW_ICON, ROW_ACTION_STYLES } from './row-actions.js'
import { SWITCH_STYLES } from './switch-styles.js'
import { codeScanFiles, formatBytes, sourceMetrics, sourceStats } from './metrics.js'
import '../view/bundle-scope-selector.js'
import { toggled } from '../view/toggled.js'

const SCAN_MODE_ICONS = {
  code: appMarkup(CODE_ICON_SVG),
  report: appMarkup(REPORT_ICON_SVG),
}

export class ScanPage extends LitElement {
  static properties = {
    hideHeading: { type: Boolean, attribute: 'hide-heading' },
    sourceLoading: { type: Boolean, attribute: false },
    selection: { attribute: false },
    scopeLabel: { type: String, attribute: 'scope-label' },
    createBundleHref: { attribute: false },
    source: { attribute: false }, loadBundle: { attribute: false }, loadModels: { attribute: false }, loadReportSources: { attribute: false }, canRun: { attribute: false },
    // No Schedules tab without it.
    schedules: { attribute: false },
    _loadingBundle: { state: true }, _error: { state: true },
    _tab: { state: true },
    _mode: { state: true },
    _bundles: { state: true },
    _reportMode: { state: true }, _reportInput: { state: true }, _reportRestore: { state: true },
    _scans: { state: true },
    _selectedRepoId: { state: true },
    _selectedBundleId: { state: true },
    _reason: { state: true },
    _excluded: { state: true },
    _excludedModules: { state: true },
    _prompts: { state: true },
    _options: { state: true }, _regimes: { state: true }, _regimesReady: { state: true },
    _appModel: { state: true }, _appModelAutomatic: { state: true },
    _notice: { state: true },
  }

  static styles = [SWITCH_STYLES, SCAN_PAGE_STYLES, ROW_ACTION_STYLES]

  constructor() {
    super()
    Object.assign(this, { loadModels: fetchScanModels, canRun: true, hideHeading: false, source: null, selection: null, scopeLabel: 'Repository', schedules: null,
      sourceLoading: false, loadBundle: null, _tab: 'new', _mode: 'code', _loadingBundle: false, _error: null, _bundles: [],
      _reportMode: 'link', _reportInput: null, _reportRestore: null, _scans: [], _selectedRepoId: null,
      _selectedBundleId: null, _reason: '', _prompts: [{ id: 1, text: '' }],
      _options: { analyzer: 'generic', model: null, effort: null, cached: false, isolate: false },
      _regimes: [], _appModel: null, _appModelAutomatic: true, _regimesReady: false, _notice: null })
    this._clearExclusions()
    this._pendingSelection = null
    this._nextPromptId = 1
    this._timers = new Set()
    // Scans run from this page, which its source doesn't tell of.
    this._started = new Set()
  }

  _clearExclusions() {
    this._excluded = new Set()
    this._excludedModules = new Set()
  }

  willUpdate(changed) {
    if (changed.has('selection')) this._open(this.selection)
    if (changed.has('source')) {
      this._bundles = this.source?.bundles ?? []
      this._scans = [...this._scans.filter(scan => this._started.has(scan)), ...this.source?.scans ?? []]
    }
    // Without a source there is nothing to choose from: the default waits for
    // it, the same whether it arrives before this element upgrades or after.
    if (this.source && (changed.has('source') || changed.has('selection'))) this._chooseBundle()
  }

  // What the host asks for. Its mode is applied once, here, so one the person
  // picks while the source loads stays; its bundle waits for the source.
  _open(requested) {
    this._pendingSelection = requested?.mode === 'report' ? null : requested
    if (!requested) return
    this._tab = 'new'
    this._mode = ['report', 'dependencies'].includes(requested.mode) ? requested.mode : 'code'
    this._notice = null
    if (requested.mode !== 'report') return
    this._reportMode = 'link'
    this._reportRestore = null
    this._reportInput = null
  }

  // The bundle asked for; else the one already selected, or another of its
  // repository's; else the first in the list.
  _chooseBundle() {
    const requested = this._pendingSelection
    const repo = this._repositories.find(item => item.id === this._selectedRepoId)
    const bundle = requested
      ? this._bundles.find(item => item.id === requested.bundleId && (requested.repoId == null || item.repoId === requested.repoId))
      : this._bundles.find(item => item.id === this._selectedBundleId && item.repoId === this._selectedRepoId)
        ?? (this.scopeLabel === 'Workspace' ? null : this._bundles.find(item => item.id === this._selectedBundleId))
        ?? (repo ? this._bundles.find(item => item.repoId === repo.id) : this._bundles[0])
    // The same bundle in a refreshed source, its scope and source filter as they were set.
    if (!requested && bundle && bundle.id === this._selectedBundleId && bundle.repoId === this._selectedRepoId) return
    this._show(bundle?.repoId ?? requested?.repoId ?? repo?.id ?? this._repositories[0]?.id ?? null, bundle)
    if (!requested) return
    if (bundle) this._pendingSelection = null
    if (this._mode !== 'report') this._notice = bundle ? null : 'The selected bundle is no longer available in this source. Choose another bundle.'
  }

  updated(changed) {
    // Reports use no bundle: entering them drops its load, leaving them starts it.
    const reports = changed.has('_mode') && (changed.get('_mode') === 'report') !== (this._mode === 'report')
    if (reports || changed.has('source') || changed.has('selection') || changed.has('loadBundle')) void this._loadSelectedBundle()
    if (changed.has('schedules') && !this.schedules && this._tab === 'schedules') this._tab = 'new'
  }

  async _loadSelectedBundle() {
    this._controller?.abort()
    this._loadingBundle = false
    this._error = null
    const bundle = this._bundle
    if (this._mode === 'report' || !this.loadBundle || !bundle || Array.isArray(bundle.files)) return
    this._loadingBundle = true
    await loadLatest(this, signal => this.loadBundle(bundle, signal), loaded => {
      this._bundles = this._bundles.map(item => item.id === bundle.id ? { ...loaded, repoId: item.repoId, repo: item.repo } : item)
      if (!loaded.reasons?.some(reason => reason.id === this._reason)) this._reason = loaded.reasons?.[0]?.id ?? ''
    }, () => { this._loadingBundle = false })
  }

  disconnectedCallback() {
    super.disconnectedCallback()
    this._controller?.abort()
    for (const timer of this._timers) clearTimeout(timer)
    this._timers.clear()
  }

  get _repositories() { return this.source?.repositories ?? [] }

  // Kept while the source is, so the lockfile picker doesn't relist on every render.
  get _scheduleRepositories() {
    if (this._scheduleSource !== this.source) {
      this._scheduleSource = this.source
      this._scheduleRepos = this._repositories.filter(repo => Number.isSafeInteger(repo.id) && repo.id > 0)
    }
    return this._scheduleRepos
  }

  get _repoBundles() { return this._bundles.filter((bundle) => bundle.repoId === this._selectedRepoId) }

  get _bundle() { return this._repoBundles.find((bundle) => bundle.id === this._selectedBundleId) }

  get _reasonData() { return this._bundle?.reasons.find((reason) => reason.id === this._reason) ?? this._bundle?.reasons[0] }

  _packageLabel(module) { return module === '__own__' ? 'Own code' : module }

  get _scopeFiles() {
    const reason = this._reasonData
    const paths = reason?.filePaths ? new Set(reason.filePaths) : null
    return (this._bundle?.files ?? []).filter((file) => paths == null || paths.has(file.path)).toSorted((a, b) => b.bytes - a.bytes)
  }

  get _files() { return codeScanFiles(this._scopeFiles) }

  // The mode's files (`all`): code's, a scope's, or the bundle's; and those the
  // source filter leaves in.
  _scanFiles() {
    const all = this._mode === 'code' ? this._files : this._mode === 'dependencies' ? this._scopeFiles : (this._bundle?.files ?? [])
    return { all, included: all.filter((file) => !this._excluded.has(file.path) && !this._excludedModules.has(file.module)) }
  }

  render() {
    return html`<div class="wrap">
      ${this.hideHeading ? html`<h1 class="sr-only">Scans</h1>` : html`<div class="head"><div class="head-title"><slot name="navigation"></slot><h1>Scans</h1></div></div>`}
      <div class="intro-row">
        <p class="intro">${this._tab === 'history' ? 'Review past scans and save completed results as reports.' : this._tab === 'schedules' ? html`Build stasis.lock.json files into bundles on a schedule and scan each build. <span>Runs build and keep each bundle, but don’t send scans yet: scans aren’t connected to a scan service.</span>` : this._mode === 'report' ? 'Choose inputs and start a scan. Save the report when it finishes.' : 'Choose a bundle and start a scan. Save the report when it finishes.'}</p>
        <div class="head-tabs" role="tablist" aria-label="Scan views">
          <button class=${this._tab === 'new' ? 'active' : ''} role="tab" aria-selected=${this._tab === 'new'} @click=${() => { this._tab = 'new' }}>New scan</button>
          <button class=${this._tab === 'history' ? 'active' : ''} role="tab" aria-selected=${this._tab === 'history'} @click=${() => { this._tab = 'history' }}>Scan history</button>
          ${this.schedules ? html`<button class=${this._tab === 'schedules' ? 'active' : ''} role="tab" aria-selected=${this._tab === 'schedules'} @click=${() => { this._tab = 'schedules' }}>Schedules</button>` : nothing}
        </div>
      </div>
      ${this._notice && this._tab !== 'schedules' ? html`<p class="notice" role="status">${this._notice}</p>` : nothing}
      ${this._error && this._tab !== 'schedules' ? html`<p class="notice" role="alert">Couldn’t load bundle: ${this._error}<button @click=${() => void this._loadSelectedBundle()}>Retry</button></p>` : nothing}
      ${this._tab === 'new' ? this._newScan() : this._tab === 'schedules' && this.schedules ? html`<scan-schedules .host=${this.schedules} .repositories=${this._scheduleRepositories} .loadModels=${this.loadModels} ?loading-repositories=${this.sourceLoading}></scan-schedules>` : this._history()}
    </div>`
  }

  _newScan() {
    const mode = this._mode
    const bundle = this._bundle
    const { all: files, included } = this._scanFiles()
    const excluded = this._excluded
    const excludedModules = this._excludedModules
    const includedMetrics = sourceMetrics(bundle?.files ? included : null)
    const moduleStats = new Map()
    for (const file of files) {
      const stats = moduleStats.get(file.module) ?? { bytes: 0, count: 0, included: 0 }
      stats.bytes += file.bytes
      stats.count++
      if (!excluded.has(file.path)) stats.included++
      moduleStats.set(file.module, stats)
    }
    const modules = [...moduleStats.keys()].toSorted((a, b) => moduleStats.get(b).bytes - moduleStats.get(a).bytes || this._packageLabel(a).localeCompare(this._packageLabel(b)))
    const previewFiles = files.slice(0, 80)
    const includedPackages = modules.filter((module) => !excludedModules.has(module)).length
    const reportInputs = this._reportInput?.mode === this._reportMode ? this._reportInput.inputs : []
    return html`<div class="setup">
      <scan-mode-selector .mode=${mode} .analyzer=${this._options.analyzer} .reportMode=${this._reportMode}
        @scan-mode-change=${event => this._changeMode(event.detail.mode)}
        @scan-analyzer-change=${event => this._setOption('analyzer', event.detail.analyzer)}
        @scan-report-mode-change=${event => { this._reportMode = event.detail.mode; this._reportRestore = null }}></scan-mode-selector>
      ${mode === 'report' ? html`<scan-report-inputs .mode=${this._reportMode} .loadSources=${this.loadReportSources} .restore=${this._reportRestore} @report-inputs-change=${e => { this._reportInput = e.detail }}></scan-report-inputs>` : this._sourcePanel(bundle, files)}
      ${mode === 'code' ? html`<details class="panel scope-panel">
        <summary class="scope-head"><svg class="scope-chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 3 5 5-5 5"/></svg><h2>Source filter</h2><p><span>${included.length} of ${files.length} files · ${includedPackages} of ${modules.length} packages</span> <span>${formatBytes(includedMetrics.bytes)} · ${includedMetrics.lines == null ? '—' : includedMetrics.lines.toLocaleString()} LoC</span></p></summary>
        <div class="scope-grid"><section class="scope-pane package-pane" aria-label="Packages in bundle"><div class="pane-head"><strong>Packages</strong><span>${modules.length} total · sorted by size</span></div><div class="package-list">${modules.map((module) => { const { bytes, count, included: includedCount } = moduleStats.get(module); const isIncluded = !excludedModules.has(module); return html`<label class=${`package-row ${isIncluded ? '' : 'excluded'}`}><input type="checkbox" .checked=${isIncluded} @change=${(_event) => this._toggleModule(module)}><span class="package-name" data-tooltip-truncated data-tooltip=${this._packageLabel(module)}>${this._packageLabel(module)}</span><span class="package-size">${formatBytes(bytes)} · ${includedCount}/${count}</span></label>` })}</div></section><section class="scope-pane file-panel" aria-label="Largest files in bundle"><div class="pane-head"><strong>Largest files</strong><span>showing ${previewFiles.length} of ${files.length}</span></div>${files.length === 0 ? html`<p class="empty">No files in this selection.</p>` : html`<div class="file-list">${previewFiles.map((file) => { const isIncluded = !excluded.has(file.path) && !excludedModules.has(file.module); return html`<label class=${`file ${isIncluded ? '' : 'excluded'}`}><input type="checkbox" .checked=${isIncluded} ?disabled=${excludedModules.has(file.module)} @change=${(e) => this._toggleFile(file, e.target.checked)}><span class="file-copy"><span class="file-path" data-tooltip-truncated data-tooltip=${file.path}>${file.path}</span><span class="file-meta">${file.size} · ${this._packageLabel(file.module)}</span></span></label>` })}</div>`}</section></div>
      </details>` : nothing}
      ${mode === 'agentic' ? this._agenticPanel() : nothing}
      <slot name="access"></slot>
      ${this._optionsPanel(mode, bundle, mode === 'report' ? reportInputs.length : included.length)}
    </div>`
  }

  _sourcePanel(bundle, files) {
    if (this.sourceLoading) return html`<section class="panel source-panel" aria-busy="true"><div class="panel-head"><h2>Source</h2></div><p class="empty" role="status">Loading scan sources…</p></section>`
    const bundles = this._mode === 'code' ? this._repoBundles.map(item => item.files ? { ...item, files: codeScanFiles(item.files) }
      : item.summary ? { ...item, summary: { ...item.summary, files: item.summary.codeFiles } } : item) : this._repoBundles
    const stats = sourceStats(bundle, files, this._mode)
    const showRepositoryPicker = this._repositories.length > 1
    // Sourcemaps have no named graph scopes; Stasis may discover them after loading.
    const reserveScope = ['code', 'agentic', 'dependencies'].includes(this._mode) && bundle != null
      && (!bundle.filename.toLowerCase().endsWith('.map') || bundle.reasons?.some(reason => reason.id !== 'all'))
    const repositories = this._repositories.map(repo => { const count = this._bundles.filter(item => item.repoId === repo.id).length; return { value: repo.id, label: repo.label, detail: `${count} ${count === 1 ? 'bundle' : 'bundles'}`, special: repo.id === 'unattached' } })
    return html`<section class="panel source-panel" aria-busy=${this._loadingBundle}><div class="panel-head"><h2>Source</h2></div><div class=${`source-choice ${showRepositoryPicker ? '' : 'single-repository'}`}><!-- A single repository is implicit. -->${showRepositoryPicker ? html`<div class="field"><span>${this.scopeLabel}</span>${this.scopeLabel === 'Workspace' ? html`<workspace-selector .options=${repositories} .value=${this._selectedRepoId} @workspace-change=${e => this._selectRepoById(e.detail.value)}></workspace-selector>` : html`<repository-selector .options=${repositories} .value=${this._selectedRepoId} @repository-change=${e => this._selectRepoById(e.detail.value)}></repository-selector>`}</div>` : nothing}<div class="field">${showRepositoryPicker || this.createBundleHref ? this._bundleLabel() : nothing}${bundles.length > 0 ? html`<bundle-selector .bundles=${bundles} .value=${bundle?.id ?? null} @bundle-change=${event => this._selectBundleById(event.detail.value)}></bundle-selector>` : this._emptyBundles()}</div><div class="source-footer"><div class="bundle-stats" aria-label="Bundle statistics"><div class="metric"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><ellipse cx="8" cy="4" rx="5" ry="2"/><path d="M3 4v8c0 1.1 2.2 2 5 2s5-.9 5-2V4M3 8c0 1.1 2.2 2 5 2s5-.9 5-2"/></svg><strong>${bundle?.size ?? '—'}</strong><span>bundle size</span></div><div class="metric">${SCAN_MODE_ICONS.report}<strong>${stats.files ?? '—'}</strong><span>files</span></div><div class="metric">${SCAN_MODE_ICONS.code}<strong>${stats.lines == null ? '—' : stats.lines.toLocaleString()}</strong><span>LoC</span></div><div class="metric">${appMarkup(BUNDLE_ICON_SVG)}<strong>${stats.packages ?? '—'}</strong><span>packages</span></div></div>${reserveScope ? html`<div class="scope-slot">${this._scopeField(bundle)}</div>` : nothing}</div></div></section>`
  }

  _bundleLabel() {
    const href = this.createBundleHref?.(this._selectedRepoId)
    return html`<div class="bundle-label"><span>Bundle</span>${href ? html`<a class="create-bundle-button" href=${href}>Create a bundle</a>` : nothing}</div>`
  }

  _emptyBundles() {
    const href = this.createBundleHref?.(this._selectedRepoId)
    return html`<div class="choice-empty"><span>${this._bundles.length === 0 ? 'No stored bundles.' : `No stored bundles for this ${this.scopeLabel.toLowerCase()}.`}</span>${href ? html`<a href=${href}>Create?</a>` : nothing}</div>`
  }

  _scopeField(bundle) {
    const reasons = (bundle?.reasons ?? []).filter(reason => reason.id !== 'all')
    if (reasons.length === 0) return nothing
    return html`<bundle-scope-selector .reasons=${reasons} .value=${this._reason} label=${this._mode === 'agentic' ? 'Choose agentic scope' : 'Choose scan scope'} @scope-change=${event => this._changeReason(event.detail.value)}></bundle-scope-selector>`
  }

  _optionsPanel(mode, bundle, count) {
    const summary = mode === 'report' ? `${count} ${this._reportMode === 'merge' ? 'scan results' : 'reports'} selected` : `${bundle?.filename ?? 'No bundle selected'} · ${count} files will be analyzed`
    const advanced = mode === 'code' && this._options.analyzer === 'advanced'
    const disabled = !this.canRun || (mode === 'report' ? count === 0 : bundle == null || count === 0 || (advanced && (!this._regimesReady || this._regimes.length === 0)))
    return html`<section class="panel options"><div class="options-grid">${advanced ? html`<scan-regime-editor .loadModels=${this.loadModels} .value=${this._regimes} .appModel=${this._appModel} .appModelAutomatic=${this._appModelAutomatic} @regimes-change=${e => { this._regimesReady = e.detail.ready; this._regimes = e.detail.value; this._appModel = e.detail.appModel; this._appModelAutomatic = e.detail.appModelAutomatic }}></scan-regime-editor>` : html`<scan-model-picker .loadModels=${this.loadModels} ?has-extra=${mode === 'code'} .value=${this._options.model} .effort=${this._options.effort} @model-change=${(event) => { this._options = { ...this._options, model: event.detail.model, effort: event.detail.effort } }}>${mode === 'code' ? html`<scan-depth-toggle slot="effort-extra" .isolate=${this._options.isolate} @depth-change=${event => this._setOption('isolate', event.detail.isolate)}></scan-depth-toggle>` : nothing}</scan-model-picker>`}</div><div class="options-footer"><slot name="before-run"></slot><button type="button" class="run" ?disabled=${disabled} @click=${() => this._runScan()}>${mode === 'report' ? this._reportMode === 'merge' ? 'Merge results' : 'Link reports' : 'Run scan'}</button><span class="summary">${summary}</span></div><div class="checks"><label class="switch"><input type="checkbox" aria-describedby=${this._options.cached ? 'offline-help' : nothing} .checked=${this._options.cached} @change=${(e) => this._setOption('cached', e.target.checked)}><span class="switch-track" aria-hidden="true"></span><span>Offline</span></label>${this._options.cached ? html`<small class="offline-help" id="offline-help">Cache only, no new model requests</small>` : nothing}</div></section>`
  }

  _history() {
    return html`<section class="panel history"><div class="panel-head"><h2>Scan history</h2><p>${this._scans.length} scans</p></div>${this._scans.length === 0 ? html`<p class="empty">No scans yet.</p>` : this._scans.map((scan) => this._scanRow(scan))}</section>`
  }

  _scanRow(scan) {
    const reportAction = scan.status === 'completed'
      ? (scan.reportSaved ? html`<button type="button" class="action" @click=${() => this._setReportSaved(scan, false)}>Delete saved report</button>` : html`<button type="button" class="action" @click=${() => this._setReportSaved(scan, true)}>Save report</button>`)
      : nothing
    return html`<div class="scan-row"><div class="scan-main"><div class="scan-title"><strong data-tooltip-truncated data-tooltip=${scan.bundleName}>${scan.bundleName}</strong><span class=${`status ${scan.status}`}>${scan.status}</span></div><span class="scan-meta">${scan.reason} · ${scan.files} ${scan.mode === 'report' ? scan.reportMode === 'merge' ? 'results' : 'reports' : 'files'} · ${scan.createdAt}${scan.duration ? ` · ${scan.duration}` : ''}${scan.reportSaved ? ' · Report saved' : scan.status === 'completed' ? ' · Report available' : ''}</span></div><span class="scan-actions">${reportAction}${scan.status === 'running' ? html`<button type="button" class="action" @click=${() => this._stopScan(scan)}>Stop</button>` : nothing}${scan.status === 'stopped' ? html`<button type="button" class="action" @click=${() => this._restartScan(scan)}>Restart as new scan</button>` : nothing}</span><span aria-hidden="true"></span></div>`
  }

  // `bundle` of repository `repoId` (none for a repository without bundles),
  // at its first scope.
  _show(repoId, bundle) {
    this._selectedRepoId = repoId
    this._selectedBundleId = bundle?.id ?? null
    this._reason = bundle?.reasons?.[0]?.id ?? ''
    this._clearExclusions()
  }

  // Chosen: what was asked for before is forgotten.
  _select(repoId, bundle) {
    this._pendingSelection = null
    this._show(repoId, bundle)
    this._notice = null
    void this._loadSelectedBundle()
  }

  _selectBundleById(id) {
    const bundle = this._repoBundles.find((candidate) => candidate.id === id)
    if (bundle != null) this._select(bundle.repoId, bundle)
  }

  _selectRepoById(id) {
    if (id === this._selectedRepoId || !this._repositories.some(repo => repo.id === id)) return
    this._select(id, this._bundles.find((candidate) => candidate.repoId === id))
  }

  _changeMode(mode) {
    if (!['dependencies', 'code', 'agentic', 'report'].includes(mode) || mode === this._mode) return
    this._mode = mode
    this._reportInput = null
    this._reportRestore = null
    this._clearExclusions()
    this._notice = null
  }

  _changeReason(value) {
    this._reason = value
    this._clearExclusions()
  }

  _toggleFile(file, included) { this._excluded = toggled(this._excluded, file.path, !included) }

  _toggleModule(module) { this._excludedModules = toggled(this._excludedModules, module) }

  _setOption(key, value) {
    if (this._options[key] === value) return
    if (key === 'analyzer' && value === 'advanced') {
      this._regimesReady = false
      if (this._regimes.length === 0) this._regimes = [{ mode: this._options.analyzer, model: this._options.model, effort: this._options.effort, isolate: this._options.isolate }]
    }
    this._options = { ...this._options, [key]: value }
  }

  _agenticPanel() {
    return html`<section class="panel agentic-panel"><div class="panel-head"><h2>Agentic instructions</h2><button type="button" class="row-action" aria-label="Add prompt" @click=${() => this._addPrompt()}>${ADD_ROW_ICON}</button></div><div class="agentic-fields">${repeat(this._prompts, prompt => prompt.id, (prompt, index) => html`<div class="prompt-row"><textarea aria-label=${`Prompt ${index + 1}`} rows="3" placeholder=${this._promptPlaceholder(index)} .value=${live(prompt.text)} @input=${e => { this._prompts = this._prompts.map(item => item.id === prompt.id ? { ...item, text: e.target.value } : item) }}></textarea>${this._prompts.length > 1 ? html`<button type="button" class="row-action" aria-label=${`Remove prompt ${index + 1}`} @click=${() => this._removePrompt(prompt.id)}>${REMOVE_ROW_ICON}</button>` : nothing}</div>`)}</div></section>`
  }

  _promptPlaceholder(index) {
    const ordinal = ['', 'second ', 'third ', 'fourth ', 'fifth ', 'sixth ', 'seventh ', 'eighth ', 'ninth ', 'tenth '][index]
    return ordinal == null ? `What should agent ${index + 1} focus on?` : `What should the ${ordinal}agent focus on?`
  }

  async _addPrompt() {
    this._prompts = [...this._prompts, { id: ++this._nextPromptId, text: '' }]
    await this.updateComplete
    this.renderRoot?.querySelector('.prompt-row:last-child textarea')?.focus()
  }

  _removePrompt(id) {
    if (this._prompts.length > 1) this._prompts = this._prompts.filter(prompt => prompt.id !== id)
  }

  _runScan() {
    if (!this.canRun) return
    const mode = this._mode
    const advanced = mode === 'code' && this._options.analyzer === 'advanced'
    if (advanced && (!this._regimesReady || this._regimes.length === 0)) return
    const bundle = this._bundle
    const reportInput = this._reportInput?.mode === this._reportMode ? this._reportInput : null
    const reports = reportInput?.inputs ?? []
    const files = this._scanFiles().included
    if (mode === 'report' && (!reportInput?.source || reports.length === 0)) return
    if (mode !== 'report' && (!bundle || files.length === 0)) return
    const scan = { id: `scan-${Date.now()}`, mode, bundleId: mode === 'report' ? (this._reportMode === 'merge' ? reportInput.source.id : null) : bundle?.id ?? null, bundleName: mode === 'report' ? reportInput.source.label : bundle.filename, reason: mode === 'report' ? this._reportMode === 'merge' ? 'Merge scan results' : 'Link saved reports' : this._reasonData?.label ?? 'All files', status: 'running', createdAt: 'Just now', duration: '', files: mode === 'report' ? reports.length : files.length, reportSaved: false, cached: this._options.cached, isolate: mode === 'code' && this._options.isolate, model: this._options.model, effort: this._options.effort }
    if (mode !== 'report') { scan.repoId = this._selectedRepoId; scan.scopeId = this._reason }
    if (mode === 'code') {
      scan.analyzer = this._options.analyzer
      scan.excluded = [...this._excluded]
      scan.excludedModules = [...this._excludedModules]
    }
    if (advanced) {
      scan.regimes = this._regimes.map(regime => ({ ...regime }))
      scan.appModel = this._appModel ? { ...this._appModel } : null
      scan.appModelAutomatic = this._appModelAutomatic
      scan.reason = `Advanced · ${scan.regimes.length} regimes · ${scan.reason}`
      scan.model = null
      scan.effort = null
      scan.isolate = false
    }
    if (mode === 'agentic') scan.prompts = this._prompts.map(prompt => prompt.text)
    if (mode === 'report') {
      scan.reportMode = this._reportMode
      scan.reportSource = { ...reportInput.source }
      scan.inputIds = reports.map(report => report.id)
    }
    this._started.add(scan)
    this._scans = [scan, ...this._scans]
    this._tab = 'history'
    this._notice = 'Scan started. The server will update its status as work progresses.'
    const timer = setTimeout(() => {
      this._timers.delete(timer)
      if (scan.status !== 'running') return
      scan.status = 'completed'
      scan.duration = '2m 14s'
      this._notice = 'Scan completed. Its report is ready to save.'
      this.requestUpdate()
    }, 2200)
    this._timers.add(timer)
  }

  _stopScan(scan) {
    if (scan.status !== 'running') return
    scan.status = 'stopped'
    scan.duration = scan.duration || 'stopped by user'
    this._notice = 'Scan stopped. It cannot continue, but you can restart it as a new scan.'
    this.requestUpdate()
  }

  _restartScan(scan) {
    this._options = { ...this._options, model: scan.model ?? this._options.model, effort: scan.effort ?? this._options.effort,
      cached: scan.cached ?? false, isolate: scan.isolate ?? false, analyzer: scan.analyzer ?? 'generic' }
    if (scan.mode === 'report') {
      this._mode = 'report'
      this._reportMode = scan.reportMode === 'link' ? 'link' : 'merge'
      this._reportInput = null
      this._reportRestore = { mode: this._reportMode, source: scan.reportSource, inputIds: scan.inputIds ?? [] }
      this._tab = 'new'
      this._notice = 'New report scan settings restored from the stopped run.'
      return
    }
    const bundle = this._bundles.find(candidate => candidate.id === scan.bundleId && (scan.repoId == null || candidate.repoId === scan.repoId))
    if (!bundle) return
    this._select(bundle.repoId, bundle)
    this._mode = scan.mode ?? 'dependencies'
    if (scan.mode === 'agentic') this._prompts = (scan.prompts?.length > 0 ? scan.prompts : ['']).map(text => ({ id: ++this._nextPromptId, text }))
    if (scan.regimes?.length > 0) {
      this._options = { ...this._options, analyzer: 'advanced' }
      this._regimes = scan.regimes.map(regime => ({ ...regime }))
      this._appModel = scan.appModel ? { ...scan.appModel } : null
      this._appModelAutomatic = scan.appModelAutomatic !== false
      this._regimesReady = false
    }
    this._reason = scan.scopeId ?? bundle.reasons.find((reason) => reason.label === scan.reason)?.id ?? bundle.reasons[0]?.id ?? ''
    this._excluded = new Set(scan.excluded)
    this._excludedModules = new Set(scan.excludedModules)
    this._tab = 'new'
    this._notice = 'New scan settings restored from the stopped run.'
  }

  // A completed scan's report saved, or deleted again.
  _setReportSaved(scan, saved) {
    scan.reportSaved = saved
    this._notice = saved ? 'Report saved. You can delete it from Reports and save this completed scan again.' : 'Saved report deleted. The completed scan can be saved again.'
    this.requestUpdate()
  }
}
if (!customElements.get('deepview-scan-page')) customElements.define('deepview-scan-page', ScanPage)
