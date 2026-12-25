import { LitElement, css, html, nothing } from 'lit'
import { live } from 'lit/directives/live.js'
import { repeat } from 'lit/directives/repeat.js'
import { MAX_SCHEDULE_NAME, SCHEDULE_SCAN_MODES } from '../../common/managed/scan-schedule.ts'
import '../view/scan-model-picker.js'
import './depth-toggle.js'
import './mode-selector.js'
import './regime-editor.js'
import './schedule-lockfiles.js'
import { SCAN_PAGE_STYLES } from './page-styles.js'
import { ADD_ROW_ICON, REMOVE_ROW_ICON, ROW_ACTION_STYLES } from './row-actions.js'
import { SWITCH_STYLES } from './switch-styles.js'
import { WEEKDAYS, cadenceLabel, canAddPrompt, canAddScan, lastRunSummary, localTime, nextRun, promptDraft, resultLabel, scanDraft, scanLabel, scanProblem, scheduleDraft, scheduleErrorMessage, scheduleInput, utcHour } from './schedule-format.js'
import { plainPlural } from '../view/count.js'

const HOURS = Array.from({ length: 24 }, (_, hour) => hour)
const errorText = err => err?.code || err?.status ? scheduleErrorMessage(err.code, err.status) : String(err?.message ?? err)
const CHEVRON = html`<svg class="chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 3 5 5-5 5"/></svg>`

// `host` is the page host's `schedules` (ui/scan/README.md). Only the owner
// edits a schedule (`mine`); an admin may still pause or delete another's.
export class ScanSchedules extends LitElement {
  static properties = {
    host: { attribute: false }, repositories: { attribute: false }, loadModels: { attribute: false },
    loadingRepositories: { type: Boolean, attribute: 'loading-repositories' },
    _schedules: { state: true }, _error: { state: true }, _draft: { state: true }, _expanded: { state: true },
    _saving: { state: true }, _saveError: { state: true }, _busy: { state: true }, _notice: { state: true },
  }

  static styles = [SWITCH_STYLES, SCAN_PAGE_STYLES, ROW_ACTION_STYLES, css`
    .list-head { align-items: center; }
    .list .scan-row { grid-template-columns: minmax(0, 1fr) auto; }
    .scan-meta.targets { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .66rem; }
    .scan-meta.warn { color: var(--critical, #e5534b); }
    .action.danger:hover { border-color: var(--critical, #e5534b); color: var(--critical, #e5534b); }
    .action:disabled { opacity: .5; }
    .schedule-fields { display: grid; grid-template-columns: minmax(12rem, 1fr) minmax(16rem, 1.2fr); gap: .8rem 1rem; padding: .85rem .9rem 1rem; }
    .field > span { color: var(--muted); font-size: .68rem; }
    .field input[type=text] { height: 2rem; padding: .28rem .5rem; border: 1px solid var(--border); border-radius: var(--ui-radius, 5px); color: var(--text); background: var(--bg); font-size: .76rem; }
    .cadence { display: flex; flex-wrap: wrap; gap: .4rem; }
    .cadence select { flex: 1 1 7rem; }
    .hint { margin: 0; color: var(--muted); font-size: .68rem; }
    .switches { display: flex; flex-wrap: wrap; align-items: center; gap: .6rem 1.4rem; grid-column: 1 / -1; }
    .switch small { color: var(--muted); font-size: .68rem; }
    .scans-head { align-items: center; }
    .schedule-scan + .schedule-scan { border-top: 1px solid var(--border); }
    .scan-head { display: flex; align-items: center; gap: .4rem; padding: .3rem .6rem .3rem .3rem; }
    .scan-toggle { display: flex; flex: 1; align-items: center; gap: .5rem; min-width: 0; padding: .4rem .5rem; border: 0; border-radius: var(--ui-radius, 6px); color: var(--text); background: transparent; text-align: left; }
    .scan-toggle:hover { background: var(--surface-active); }
    .scan-toggle strong { flex: none; font-size: .76rem; font-weight: 600; }
    .scan-toggle span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--muted); font-size: .72rem; }
    .scan-toggle span.unready { color: var(--critical, #e5534b); }
    .chevron { flex: none; width: .85rem; height: .85rem; transition: transform .15s; }
    .schedule-scan.open .chevron { transform: rotate(90deg); }
    .scan-body { display: grid; gap: .85rem; padding: .2rem .9rem 1rem; container: scan-controls / inline-size; }
    .scan-body .agentic-fields { padding: 0; }
    .prompts-head { display: flex; align-items: center; justify-content: space-between; color: var(--muted); font-size: .68rem; }
    .footer { display: flex; flex-wrap: wrap; align-items: center; gap: .7rem; padding: .85rem .9rem; }
    .footer .summary { padding: 0; }
    .footer .error { flex-basis: 100%; margin: 0; color: var(--critical, #e5534b); font-size: .74rem; }
    @container scan-page (max-width: 42rem) { .schedule-fields { grid-template-columns: 1fr; } .list .scan-row { grid-template-columns: 1fr; } .scan-actions { flex-wrap: wrap; } }
  `]

  constructor() {
    super()
    Object.assign(this, { host: null, repositories: [], loadModels: null, loadingRepositories: false, _schedules: null, _error: null, _draft: null,
      _expanded: null, _saving: false, _saveError: null, _busy: null, _notice: null })
    this._controller = null
    this._lockfiles = (repoId, signal) => this.host.lockfiles(repoId, signal)
  }

  disconnectedCallback() {
    super.disconnectedCallback()
    this._controller?.abort()
    this._controller = null
  }

  connectedCallback() {
    super.connectedCallback()
    if (this.hasUpdated && this._schedules == null) void this._load()
  }

  updated(changed) {
    if (changed.has('host')) {
      this._lockfiles = (repoId, signal) => this.host.lockfiles(repoId, signal)
      void this._load()
    }
  }

  async _load() {
    this._controller?.abort()
    this._controller = null
    if (!this.host) return
    const controller = this._controller = new AbortController()
    this._error = null
    try {
      const schedules = await this.host.list(controller.signal)
      if (!controller.signal.aborted) this._schedules = schedules
    } catch (err) {
      if (!controller.signal.aborted) this._error = errorText(err)
    }
  }

  render() {
    return html`${this._notice ? html`<p class="notice" role="status">${this._notice}</p>` : nothing}${this._draft ? this._editor(this._draft) : this._list()}`
  }

  _list() {
    const schedules = this._schedules
    return html`<section class="panel history list" aria-busy=${schedules == null && !this._error}>
      <div class="panel-head list-head"><h2>Schedules</h2><button type="button" class="action" @click=${() => this._edit(null)}>New schedule</button></div>
      ${this._error ? html`<p class="notice" role="alert">Couldn’t load schedules: ${this._error} <button type="button" class="action" @click=${() => void this._load()}>Retry</button></p>`
        : schedules == null ? html`<p class="empty" role="status">Loading schedules…</p>`
          : schedules.length === 0 ? html`<p class="empty">No schedules yet. A schedule builds stasis.lock.json files into bundles on a cadence and scans each build.</p>`
            : schedules.map(schedule => this._row(schedule))}
    </section>`
  }

  _row(schedule) {
    const busy = this._busy === schedule.id
    const targets = schedule.targets.map(target => `${target.fullName}/${target.path}`)
    const next = schedule.enabled && schedule.nextRunAt != null ? `Next run ${localTime(schedule.nextRunAt)}` : 'Paused'
    return html`<div class="scan-row"><div class="scan-main">
        <div class="scan-title"><strong data-tooltip-truncated data-tooltip=${schedule.name}>${schedule.name}</strong><span class=${`status ${schedule.enabled ? 'running' : 'stopped'}`}>${schedule.enabled ? 'Active' : 'Paused'}</span></div>
        <span class="scan-meta">${cadenceLabel(schedule.cadence)}${schedule.onlyChanged ? ' · when changed' : ''} · ${plainPlural(schedule.targets.length, 'lockfile')} · ${plainPlural(schedule.scans.length, 'scan')} · ${next}${schedule.mine ? '' : ` · Owner ${schedule.owner.login}`}</span>
        ${targets.length > 0 ? html`<span class="scan-meta targets" data-tooltip-truncated data-tooltip=${targets.join('\n')}>${targets.join(', ')}</span>` : nothing}
        ${this._lastRun(schedule, targets)}
        ${schedule.hiddenTargets > 0 ? html`<span class="scan-meta warn">${plainPlural(schedule.hiddenTargets, 'lockfile is', 'lockfiles are')} in a repository or directory you can no longer read.</span>` : nothing}
      </div>
      <span class="scan-actions">
        <button type="button" class="action" ?disabled=${busy} @click=${() => void this._setEnabled(schedule, !schedule.enabled)}>${schedule.enabled ? 'Pause' : 'Resume'}</button>
        ${schedule.mine ? html`<button type="button" class="action" ?disabled=${busy} @click=${() => this._edit(schedule)}>Edit</button>` : nothing}
        <button type="button" class="action danger" ?disabled=${busy} @click=${() => void this._remove(schedule)}>Delete</button>
      </span></div>`
  }

  // Each lockfile's own result in its tooltip, `targets` naming them.
  _lastRun(schedule, targets) {
    if (schedule.lastRunAt == null) return nothing
    const summary = lastRunSummary(schedule.targets)
    const results = schedule.targets.map((target, i) => `${targets[i]}: ${resultLabel(target.result)}`)
    return html`<span class="scan-meta last-run" data-tooltip=${results.join('\n')}>Last run ${localTime(schedule.lastRunAt)}${summary ? `: ${summary}` : ''}</span>`
  }

  _editor(draft) {
    const { input, missing } = scheduleInput(draft)
    const cadence = draft.cadence
    const at = nextRun(cadence)
    const runs = draft.targets.length * draft.scans.length
    return html`<div class="setup">
      <section class="panel"><div class="panel-head"><h2>${draft.id ? 'Edit schedule' : 'New schedule'}</h2></div>
        <div class="schedule-fields">
          <label class="field"><span>Name</span><input type="text" maxlength=${MAX_SCHEDULE_NAME} placeholder="Nightly security scan" .value=${live(draft.name)} @input=${e => this._change({ name: e.target.value })}></label>
          <div class="field"><span id="runs-label">Runs</span>
            <div class="cadence" role="group" aria-labelledby="runs-label">
              <select aria-label="Frequency" .value=${live(cadence.every)} @change=${e => this._change({ cadence: { ...cadence, every: e.target.value, weekday: cadence.weekday ?? 1 } })}><option value="day">Daily</option><option value="week">Weekly</option></select>
              ${cadence.every === 'week' ? html`<select aria-label="Weekday" @change=${e => this._change({ cadence: { ...cadence, weekday: Number(e.target.value) } })}>${WEEKDAYS.map((day, index) => html`<option value=${index} ?selected=${index === (cadence.weekday ?? 1)}>${day}</option>`)}</select>` : nothing}
              <select aria-label="Hour (UTC)" @change=${e => this._change({ cadence: { ...cadence, hour: Number(e.target.value) } })}>${HOURS.map(hour => html`<option value=${hour} ?selected=${hour === cadence.hour}>${utcHour(hour)}</option>`)}</select>
            </div>
            <p class="hint">${draft.enabled ? `Next run ${localTime(at)} your time` : 'Paused: it won’t run till it is resumed'}</p>
          </div>
          <div class="switches">
            <label class="switch"><input type="checkbox" .checked=${draft.onlyChanged} @change=${e => this._change({ onlyChanged: e.target.checked })}><span class="switch-track" aria-hidden="true"></span><span>Only when changed</span><small>Skip a lockfile while its default branch head is the commit last built</small></label>
            <label class="switch"><input type="checkbox" .checked=${draft.enabled} @change=${e => this._change({ enabled: e.target.checked })}><span class="switch-track" aria-hidden="true"></span><span>Active</span></label>
          </div>
        </div>
      </section>
      ${draft.hiddenTargets > 0 ? html`<p class="notice" role="status">${plainPlural(draft.hiddenTargets, 'lockfile')} of this schedule ${draft.hiddenTargets === 1 ? 'is' : 'are'} in a repository or directory you can no longer read, and will be removed when you save.</p>` : nothing}
      <scan-schedule-lockfiles .repositories=${this.repositories} .load=${this._lockfiles} .value=${draft.targets} ?loading-repositories=${this.loadingRepositories} @targets-change=${e => this._change({ targets: e.detail.value })}></scan-schedule-lockfiles>
      <section class="panel scans"><div class="panel-head scans-head"><h2>Scans</h2><button type="button" class="row-action" aria-label="Add scan" ?disabled=${!canAddScan(draft)} @click=${() => this._addScan()}>${ADD_ROW_ICON}</button></div>
        ${draft.scans.length === 0 ? html`<p class="empty">Add a scan to run on each build.</p>` : repeat(draft.scans, scan => scan.id, (scan, index) => this._scan(scan, index, draft.scans.length))}
      </section>
      <section class="panel"><div class="footer">
        <button type="button" class="run" ?disabled=${!input || this._saving} @click=${() => void this._save(input)}>${this._saving ? 'Saving…' : draft.id ? 'Save schedule' : 'Create schedule'}</button>
        <button type="button" class="action" ?disabled=${this._saving} @click=${() => this._close()}>Cancel</button>
        <span class="summary">${missing ?? `${plainPlural(draft.targets.length, 'lockfile')} × ${plainPlural(draft.scans.length, 'scan')}: ${plainPlural(runs, 'scan')} a run`}</span>
        ${this._saveError ? html`<p class="error" role="alert">Couldn’t save: ${this._saveError}</p>` : nothing}
      </div></section>
    </div>`
  }

  _scan(scan, index, total) {
    const open = this._expanded === scan.id
    const advanced = scan.mode === 'code' && scan.analyzer === 'advanced'
    const label = scanLabel(scan)
    const unready = scanProblem(scan) != null
    return html`<div class=${`schedule-scan ${open ? 'open' : ''}`}>
      <div class="scan-head"><button type="button" class="scan-toggle" aria-expanded=${open} @click=${() => { this._expanded = open ? null : scan.id }}>${CHEVRON}<strong>Scan ${index + 1}</strong><span class=${unready ? 'unready' : ''}>${label}</span></button>
        ${total > 1 ? html`<button type="button" class="row-action" aria-label=${`Remove scan ${index + 1}`} @click=${() => this._removeScan(scan.id)}>${REMOVE_ROW_ICON}</button>` : nothing}</div>
      ${open ? html`<div class="scan-body">
        <scan-mode-selector .modes=${SCHEDULE_SCAN_MODES} .mode=${scan.mode} .analyzer=${scan.analyzer}
          @scan-mode-change=${e => this._updateScan(scan.id, { mode: e.detail.mode })}
          @scan-analyzer-change=${e => this._setAnalyzer(scan, e.detail.analyzer)}></scan-mode-selector>
        ${advanced ? html`<scan-regime-editor .loadModels=${this.loadModels} .value=${scan.regimes} .appModel=${scan.appModel} .appModelAutomatic=${scan.appModelAutomatic}
            @regimes-change=${e => this._updateScan(scan.id, { regimes: e.detail.value, regimesReady: e.detail.ready, appModel: e.detail.appModel, appModelAutomatic: e.detail.appModelAutomatic })}></scan-regime-editor>`
          : html`<scan-model-picker .loadModels=${this.loadModels} ?has-extra=${scan.mode === 'code'} .value=${scan.model} .effort=${scan.effort}
            @model-change=${e => this._updateScan(scan.id, { model: e.detail.model, effort: e.detail.effort })}>${scan.mode === 'code' ? html`<scan-depth-toggle slot="effort-extra" .isolate=${scan.isolate} @depth-change=${e => this._updateScan(scan.id, { isolate: e.detail.isolate })}></scan-depth-toggle>` : nothing}</scan-model-picker>`}
        ${scan.mode === 'agentic' ? this._prompts(scan) : nothing}
      </div>` : nothing}
    </div>`
  }

  _prompts(scan) {
    return html`<div class="agentic-fields"><div class="prompts-head"><span>Agentic instructions</span><button type="button" class="row-action" aria-label="Add prompt" ?disabled=${!canAddPrompt(scan)} @click=${() => this._addPrompt(scan)}>${ADD_ROW_ICON}</button></div>
      ${repeat(scan.prompts, prompt => prompt.id, (prompt, index) => html`<div class="prompt-row"><textarea aria-label=${`Prompt ${index + 1}`} rows="3" placeholder="What should this agent focus on?" .value=${live(prompt.text)}
        @input=${e => this._updateScan(scan.id, { prompts: scan.prompts.map(item => item.id === prompt.id ? { ...item, text: e.target.value } : item) })}></textarea>${scan.prompts.length > 1 ? html`<button type="button" class="row-action" aria-label=${`Remove prompt ${index + 1}`} @click=${() => this._updateScan(scan.id, { prompts: scan.prompts.filter(item => item.id !== prompt.id) })}>${REMOVE_ROW_ICON}</button>` : nothing}</div>`)}
    </div>`
  }

  _edit(schedule) {
    this._draft = scheduleDraft(schedule)
    this._expanded = schedule ? null : this._draft.scans[0]?.id ?? null
    this._saveError = null
    this._notice = null
  }

  _close() {
    this._draft = null
    this._expanded = null
    this._saveError = null
  }

  _change(patch) { this._draft = { ...this._draft, ...patch } }

  _updateScan(id, patch) {
    this._draft = { ...this._draft, scans: this._draft.scans.map(scan => scan.id === id ? { ...scan, ...patch } : scan) }
  }

  // Seed Advanced from the current settings, as Run scan does, so switching loses nothing.
  _setAnalyzer(scan, analyzer) {
    if (analyzer === scan.analyzer) return
    const patch = { analyzer }
    if (analyzer === 'advanced') {
      patch.regimesReady = false
      if (scan.regimes.length === 0) patch.regimes = [{ mode: scan.analyzer, model: scan.model, effort: scan.effort, isolate: scan.isolate }]
    }
    this._updateScan(scan.id, patch)
  }

  // Most schedules use one model throughout.
  _addScan() {
    if (!canAddScan(this._draft)) return
    const last = this._draft.scans.at(-1)
    const scan = scanDraft()
    if (last?.model) Object.assign(scan, { model: last.model, effort: last.effort })
    this._draft = { ...this._draft, scans: [...this._draft.scans, scan] }
    this._expanded = scan.id
  }

  _removeScan(id) {
    if (this._draft.scans.length <= 1) return
    this._draft = { ...this._draft, scans: this._draft.scans.filter(scan => scan.id !== id) }
    if (this._expanded === id) this._expanded = null
  }

  async _addPrompt(scan) {
    if (!canAddPrompt(scan)) return
    this._updateScan(scan.id, { prompts: [...scan.prompts, promptDraft()] })
    await this.updateComplete
    this.renderRoot?.querySelector('.schedule-scan.open .prompt-row:last-child textarea')?.focus()
  }

  async _save(input) {
    if (!input || this._saving) return
    this._saving = true
    this._saveError = null
    try {
      const saved = await this.host.save(input, this._draft.id)
      const listed = this._schedules ?? []
      this._schedules = listed.some(schedule => schedule.id === saved.id) ? listed.map(schedule => schedule.id === saved.id ? saved : schedule) : [...listed, saved]
      this._close()
      this._notice = `Schedule “${saved.name}” saved.${saved.enabled && saved.nextRunAt != null ? ` Next run ${localTime(saved.nextRunAt)} your time.` : ''}`
      void this._load()
    } catch (err) {
      this._saveError = errorText(err)
    } finally { this._saving = false }
  }

  async _setEnabled(schedule, enabled) {
    this._busy = schedule.id
    this._notice = null
    try {
      const saved = await this.host.setEnabled(schedule.id, enabled)
      this._schedules = (this._schedules ?? []).map(item => item.id === saved.id ? saved : item)
    } catch (err) {
      this._notice = `Couldn’t ${enabled ? 'resume' : 'pause'} “${schedule.name}”: ${errorText(err)}`
    } finally { this._busy = null }
  }

  async _remove(schedule) {
    if (!globalThis.confirm?.(`Delete the schedule “${schedule.name}”? Its bundles and scans already made are kept.`)) return
    this._busy = schedule.id
    this._notice = null
    try {
      await this.host.remove(schedule.id)
      this._schedules = (this._schedules ?? []).filter(item => item.id !== schedule.id)
      this._notice = `Schedule “${schedule.name}” deleted.`
    } catch (err) {
      this._notice = `Couldn’t delete “${schedule.name}”: ${errorText(err)}`
    } finally { this._busy = null }
  }
}
if (!customElements.get('scan-schedules')) customElements.define('scan-schedules', ScanSchedules)
