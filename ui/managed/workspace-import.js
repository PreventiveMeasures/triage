import { html, nothing, unsafeCSS } from 'lit'
import { FileDrop, ManagedPage, initially } from './page.js'
import { pickFiles } from './file-uploads.js'
import { whileConnected } from '../view/while-connected.js'
import commonStyles from './styles/common.css'
import importStyles from './styles/workspace-import.css'
import { managedFetch } from '../../client/managed/request.js'
import { decodeWorkspaceFile, prepareWorkspaceImport, runWorkspaceImport, workspaceImportApi } from '../../client/managed/workspace-import.js'
import { localTriageReader, localWorkspaceReader } from '../../client/managed/workspace-import-local.js'
import { runLocalTriageImport } from '../../client/managed/triage-import.js'
import { prepareLocalContentImport, runLocalContentImport } from '../../client/managed/content-import.js'
import { prepareLocalTriageComparison } from '../../client/managed/triage-compare.js'

class WorkspaceImport extends ManagedPage {
  static view = 'manage-import'
  static styles = [unsafeCSS(commonStyles), unsafeCSS(importStyles)]
  static properties = { localDeps: { attribute: false }, _busy: initially(false), _error: initially(''), _message: initially(''),
    _plan: initially(null), _catalog: initially(null), _localOpen: initially(false), _workspaces: initially(() => []), _localId: initially(''),
    _triage: initially(''), _repo: initially(null) }
  constructor() {
    super()
    this._files = []; this._local = false
    this._drop = new FileDrop(this)
    // What to do again once a change to local data stops the operation reading it.
    this._again = ''
    this._localChanged = () => {
      this._workspaces = []; this._localId = ''
      if (this._unlocking) return
      // A local workspace being read, or read and not imported yet.
      const local = this._local && (this._plan || this._busy)
      if (local) this._plan = null
      if (local || this._again) {
        this._operation?.abort(); this._message = ''
        this._error = `Local data changed or was locked. ${this._again || 'Choose the workspace again.'}`
      }
    }
    this._blur = () => { if (this._readingLocal) this._localChanged() }
    whileConnected(this, signal => {
      globalThis.addEventListener('blur', this._blur, { signal })
      globalThis.addEventListener('storage', this._localChanged, { signal })
      const offVault = this.localDeps?.onVaultStateChange(this._localChanged)
      return () => {
        this._operation?.abort(); offVault?.()
        this._plan = null; this._files = []
      }
    })
  }
  updated(changed) {
    if (changed.has('session') && (this._role !== 'admin' || changed.get('session')?.id !== this.session?.id)) { this._operation?.abort(); this._plan = null; this._files = [] }
  }
  async _action(work) {
    if (this._busy || this._role !== 'admin') return
    const operation = this._operation = new AbortController()
    const signal = AbortSignal.any([operation.signal, this.appState.sessionController.signal])
    this._busy = true; this._error = ''
    try { await work(signal); signal.throwIfAborted() }
    catch (err) {
      // What it was doing when it ended.
      this._message = ''
      if (!signal.aborted) this._error = String(err?.message ?? err)
    }
    finally { if (this._operation === operation) this._busy = false }
  }
  _api(signal) { return workspaceImportApi(managedFetch, this.session, signal) }
  async _load() {
    if (this._role !== 'admin') return
    await this._loadCollection('workspace-import:catalog', 'import options', async signal => {
      const api = this._api(signal)
      const [reports, teams, bundles, aliases] = await Promise.all([api.send('/api/admin/reports'), api.send('/api/admin/teams'), api.send('/api/admin/bundles'), api.send('/api/admin/repositories/aliases')])
      return { repos: reports.repos, teams: teams.teams, bundles: bundles.bundles, aliases: aliases.aliases }
    }, data => { this._catalog = data })
  }
  // Dropped files, ignored while busy; those browsed for wait their turn.
  _upload(files) { if (!this._busy) this._queueFiles(files) }
  _queueFiles(files) { this._files.push(...files); void this._nextFile() }
  async _prepare(data, signal) {
    if (!data) return
    if (!this._catalog) await this._load()
    signal.throwIfAborted()
    if (!this._catalog) throw new Error('Could not load repositories. Try again.')
    const plan = await prepareWorkspaceImport(data, this._catalog.repos, this._catalog.aliases)
    signal.throwIfAborted()
    const names = new Set(this._catalog.teams.map(team => team.name))
    const base = plan.name || 'Imported workspace'
    let n = 2
    while (names.has(plan.name)) { const suffix = ` (${n++})`; plan.name = base.slice(0, 100 - suffix.length) + suffix }
    const repos = new Set(plan.reports.map(report => report.repoId).filter(id => id != null))
    this._repo = repos.size === 1 ? [...repos][0] : null
    this._triage = Object.keys(plan.triage).length > 0 ? '' : 'skip'
    this._plan = plan; this._message = ''
  }
  async _nextFile() {
    if (this._files.length === 0 || this._busy) return
    const file = this._files.shift()
    this._local = false; this._plan = null
    await this._action(async signal => {
      const data = await decodeWorkspaceFile(file, this.promptPassword)
      signal.throwIfAborted()
      await this._prepare(data, signal)
    })
  }
  async _unlock(reader, signal) {
    this._unlocking = true
    try { return !reader.locked || await reader.unlock({ signal }) }
    finally { this._unlocking = false }
  }
  async _chooseLocal() {
    this._localOpen = true
    await this._action(async signal => {
      const reader = localWorkspaceReader(this.localDeps)
      if (!(await this._unlock(reader, signal))) return
      signal.throwIfAborted()
      this._workspaces = await reader.list({ signal })
    })
  }
  async _readLocal() {
    if (!this._localId) return
    const id = this._localId
    this._local = true; this._plan = null
    await this._action(async signal => {
      const reader = localWorkspaceReader(this.localDeps)
      if (!(await this._unlock(reader, signal))) return
      let data
      this._readingLocal = true
      try { data = await reader.read(id, { signal }) }
      finally { this._readingLocal = false }
      await this._prepare(data, signal)
    })
  }
  async _import() {
    if (!this._plan || !this._triage || !this._csrf) return
    await this._action(async signal => {
      if (this._local && localWorkspaceReader(this.localDeps).locked) throw new Error('Unlock local data and choose the workspace again.')
      const plan = this._plan
      const families = ['teams', 'reports', 'bundles', 'history', 'workspace-import', 'scan-sources', 'repo-impact']
      try {
        const team = await this.appState.mutate(() => runWorkspaceImport(plan, {
          api: this._api(signal), session: this.session,
          defaultRepo: this._repo, includeTriage: this._triage === 'include', resolveConflicts: this.resolveConflicts, signal,
          progress: message => { this._message = message },
        }), families)
        this._catalog.teams.push(team)
        this._message = `Imported into ${team.name}.`
        this._plan = null
      } finally {
        // A failed multi-step import can already have created managed records.
        this.appState.invalidate(families)
        if (plan.team) this._emit('managed-import-complete')
      }
    })
    if (!this._plan && !this._error) await this._nextFile()
  }
  // `work` on the local data of `source`, once unlocked, stopped by a change to
  // that data. It clears `_readingLocal` once done reading, as leaving the window
  // stops it no more. An import names the `families` it writes, and adds what it stored to
  // `imported`: earlier batches may have committed even if a later one failed or
  // the session was cancelled before its response arrived.
  async _localWork(again, source, work, families = null) {
    if (!this._csrf) return
    await this._action(async signal => {
      this._again = again; this._message = ''
      const imported = new Set()
      const unsubscribe = source.subscribe?.(this._localChanged)
      try {
        if (!(await this._unlock(source, signal))) return
        signal.throwIfAborted()
        this._readingLocal = true
        await work(signal, imported)
      } finally {
        unsubscribe?.(); this._readingLocal = false; this._again = ''
        if (families) this.appState.invalidate(families)
        if (imported.size > 0) this._emit('managed-import-complete')
      }
    })
  }
  async _importLocalTriage() {
    const reader = localTriageReader(this.localDeps)
    await this._localWork('Import triage again to continue.', reader, async (signal, importedIds) => {
      const triage = await reader.read({ signal })
      this._readingLocal = false
      const count = await runLocalTriageImport(triage, {
        api: this._api(signal), session: this.session,
        resolveConflicts: this.resolveConflicts, signal, importedIds,
        confirmImport: async counts => (await this.confirmTriageImport({ ...counts, signal }))?.confirmed === true,
      })
      signal.throwIfAborted()
      if (count === null) return
      this._message = count ? `Imported triage for ${count} finding${count === 1 ? '' : 's'}.` : 'No local triage matches findings in managed reports.'
    }, ['reports', 'history'])
  }
  async _compareLocalTriage() {
    const source = this.localImportSource
    await this._localWork('Compare triage again to continue.', source, async signal => {
      const reader = localTriageReader(this.localDeps)
      let comparison
      try {
        comparison = await prepareLocalTriageComparison({ source, signal,
          // Read last, after the reports.
          readTriage: async () => { const triage = await reader.read({ signal }); this._readingLocal = false; return triage },
          api: this._api(signal),
          progress: message => { this._message = message },
        })
      } finally { this._message = '' }
      signal.throwIfAborted()
      await this.showTriageComparison({ comparison, signal })
    })
  }
  async _importLocalContent(kind) {
    const source = this.localImportSource
    await this._localWork('Choose files again to continue.', source, async (signal, imported) => {
      const api = this._api(signal)
      const plan = await prepareLocalContentImport(kind, { source, deps: this.localDeps, api, signal })
      // The import reads each file again, and refuses one that changed.
      this._readingLocal = false
      const decision = await this.confirmContentImport({ plan, signal })
      signal.throwIfAborted()
      if (!decision?.confirmed) return
      const count = await runLocalContentImport(plan, decision.selected, {
        source, api, signal, imported, progress: message => { this._message = message },
      })
      this._message = `Imported ${count} ${kind}${count === 1 ? '' : 's'}.`
    }, ['reports', 'bundles', 'bundle-metadata', 'history', 'workspace-import', 'scan-sources', 'repo-impact'])
  }
  render() {
    if (this._role !== 'admin') return nothing
    const plan = this._plan
    const triageCount = plan ? Object.keys(plan.triage).length : 0
    const bundleHashes = new Set([...(plan?.references ?? []), ...(plan?.bundles.map(bundle => bundle.integrity) ?? [])])
    const reusedBundles = (this._catalog?.bundles ?? []).filter(bundle => bundleHashes.has(bundle.integrity))
    const missing = plan?.references.filter(hash => !plan.bundles.some(bundle => bundle.integrity === hash)).length ?? 0
    return html`<div class="wrap">${this._nav()}
      <h1>Import</h1>
      <section class="triage-import" aria-label="Import local files">
        <div class="actions"><button type="button" class="btn" ?disabled=${this._busy || !this._csrf} @click=${() => this._importLocalContent('bundle')}>Import bundles</button>
          <button type="button" class="btn" ?disabled=${this._busy || !this._csrf} @click=${() => this._importLocalContent('report')}>Import reports</button></div>
        <p>Choose files from this browser, grouped by workspace. Import files without teams or triage.</p>
      </section>
      <section class="triage-import" aria-label="Local triage">
        <div class="actions"><button type="button" class="btn" ?disabled=${this._busy || !this._csrf} @click=${() => this._importLocalTriage()}>Import triage</button>
          <button type="button" class="btn" ?disabled=${this._busy || !this._csrf} @click=${() => this._compareLocalTriage()}>Compare triage</button></div>
        <p>Import saved triage and comments for findings already in managed reports.<br>
        Unmatched data stays in this browser.<br>
        Conflicting values prompt for resolution; per-report ignores are skipped.</p>
      </section>
      <h2>Import workspace</h2><p class="intro ui-hint">Create a new team from a workspace export or a workspace stored in this browser.</p>
      <section class=${`workspace-drop ${this._drop.active ? 'dragging' : ''}`} aria-label="Workspace files">
        <strong>Drop workspace files here</strong><span>Encrypted exports, JSON, or compressed JSON. Encrypted files prompt for a password.</span>
        <div class="actions"><button type="button" class="btn" ?disabled=${this._busy || !this._catalog} @click=${() => pickFiles(files => this._queueFiles(files), '.enc,.gz,.json')}>Choose files</button>
        <button type="button" class="btn" ?disabled=${this._busy} @click=${() => this._chooseLocal()}>Choose local workspace</button></div>
      </section>
      ${this._localOpen ? html`<section class="local-choice"><label for="local-workspace">Local workspace</label>
        <select id="local-workspace" .value=${this._localId} ?disabled=${this._busy} @change=${e => { this._localId = e.target.value }}><option value="">Choose a workspace…</option>${this._workspaces.map(ws => html`<option value=${ws.id}>${ws.name}</option>`)}</select>
        <button type="button" class="btn" ?disabled=${this._busy || !this._localId} @click=${() => this._readLocal()}>Select workspace</button>
        ${!this._busy && this._workspaces.length === 0 ? html`<p class="ui-hint">No unlocked local workspaces. Choose local workspace to unlock or refresh.</p>` : nothing}</section>` : nothing}
      ${plan ? html`<section class="import-preview" aria-label="Import options">
        ${plan.team ? html`<p>Team ${plan.team.name} has been created. Retry continues its remaining import steps.</p>` : nothing}
        <label for="import-team">New team name</label><input id="import-team" maxlength="100" .value=${plan.name} ?disabled=${this._busy || !!plan.team} @input=${e => { plan.name = e.target.value; this.requestUpdate() }}>
        <p>${plan.reports.length} reports / links · ${bundleHashes.size} source bundles · ${triageCount} triaged findings</p>
        <label for="import-repo">Repository for files and source bundles without an active repository</label>
        <select id="import-repo" .value=${String(this._repo ?? '')} ?disabled=${this._busy || !!plan.team} @change=${e => { this._repo = e.target.value ? Number(e.target.value) : null }}><option value="" ?selected=${this._repo == null}>Choose a repository…</option>${(this._catalog?.repos ?? []).map(repo => html`<option value=${String(repo.repoId)} ?selected=${this._repo === repo.repoId}>${repo.fullName}</option>`)}</select>
        <p>Declared report repositories and directories are preserved. Stored reports without an active repository use the selected repository. The new team receives those repository paths; other published reports in the same paths are also visible to that team.</p>
        <ul>${plan.reports.map(report => html`<li>${report.name}<span>${report.links ? 'Global deduplication — enabled for all teams' : report.github ?? 'Uses selected repository'}${report.links || report.github == null || report.repoId != null ? '' : report.embedded ? ' — connect this repository first' : ' — not connected; uses selected repository'}</span></li>`)}</ul>
        ${reusedBundles.length > 0 ? html`<p>Existing source bundles in active repositories keep their locations. The new team also receives access to those directories. Unassigned bundles and bundles in inactive repositories use the selected repository.</p>
          <ul>${reusedBundles.map(bundle => html`<li>${bundle.filename}<span>${bundle.repoFullName ? `${bundle.repoFullName}${bundle.repoDirectory ? `/${bundle.repoDirectory}` : ''}` : 'Uses selected repository'}</span></li>`)}</ul>` : nothing}
        ${missing ? html`<p>${missing} referenced source bundles have no bytes in this export. Reports can use matching bundles already on the server.</p>` : nothing}
        ${triageCount ? html`<fieldset ?disabled=${this._busy || !!plan.team}><legend>Import triage?</legend>
          <label><input type="radio" name="import-triage" value="include" ?checked=${this._triage === 'include'} @change=${() => { this._triage = 'include' }}> Include triage and comments</label>
          <label><input type="radio" name="import-triage" value="skip" ?checked=${this._triage === 'skip'} @change=${() => { this._triage = 'skip' }}> Skip triage</label>
          <p>Conflicting values prompt for resolution. Triage stays shared by finding ID across teams. Per-report local ignores are not imported.</p></fieldset>` : nothing}
        <button type="button" class="btn primary" ?disabled=${this._busy || !this._triage || !this._csrf} @click=${() => this._import()}>${this._busy ? 'Importing…' : plan.team ? 'Retry remaining import' : 'Import workspace'}</button>
      </section>` : nothing}
      ${this._message ? html`<p role="status">${this._message}</p>` : nothing}
      ${this._error ? html`<p class="error" role="alert">${this._error}${this._catalog ? nothing : html` <button class="btn" @click=${() => this._load()}>Retry</button>`}</p>` : nothing}
      ${this._files.length > 0 && !this._busy ? html`<button class="btn" @click=${() => this._nextFile()}>Next workspace file (${this._files.length} waiting)</button>` : nothing}
    </div>`
  }
}
customElements.define('managed-admin-import', WorkspaceImport)
