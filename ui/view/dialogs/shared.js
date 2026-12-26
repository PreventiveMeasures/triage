// Pieces several dialogs share. Dependency-light: some of its importers are
// held up front (view/lazy-dialogs.js).
import { html, nothing } from 'lit'
import { state } from '#client/index.js'
import { displayedSeverity } from '../format.js'
import { AppDialog } from './app-dialog.js'

// Severity chip (`.conflict-sev`, dialog-severity.css), of an already resolved
// severity: a finding's as its card shows it, or sync metadata's as is.
export function severityBadge(sev) {
  if (!sev) return nothing
  return html`<span class=${`conflict-sev sev-${sev}`}>${sev.replaceAll('_', ' ')}</span>`
}

// A finding's severity and location, then its description, each truncated with
// the whole on hover. `extra` ends the first row.
export function findingHead(f, severity, className, extra = nothing) {
  const loc = f?.file ? (f.line ? `${f.file}:${f.line}` : f.file) : ''
  return html`<div class=${className}>
      ${severityBadge(severity)}
      ${loc ? html`<span class="loc" data-tooltip-truncated data-tooltip=${loc}>${loc}</span>` : nothing}
      ${extra}
    </div>
    ${f?.description ? html`<div class="desc" data-tooltip-truncated data-tooltip=${f.description}>${f.description}</div>` : nothing}`
}

// The finding an editor annotates, under its title.
export const findingContext = (f) => findingHead(f, displayedSeverity(f, state.severityMode), 'finding')

// Enter runs `action`: single-line fields, no wrapping <form>. Not one that commits
// an input method's composition, as the text goes on after it.
export const onEnter = (action) => (e) => {
  if (e.key !== 'Enter' || e.isComposing) return
  e.preventDefault()
  action()
}

// A one-off secret (a sync-server or share-link password), which password
// managers are told not to save or fill.
export const secretInput = ({ name, value, input, keydown, maxlength = 1024, placeholder = nothing, disabled = false }) => html`<input
  type="password"
  class="nwd-input"
  placeholder=${placeholder}
  autocomplete="off"
  data-1p-ignore="true"
  data-lpignore="true"
  data-bwignore="true"
  data-form-type="other"
  name=${name}
  maxlength=${maxlength}
  ?disabled=${disabled}
  .value=${value}
  @input=${input}
  @keydown=${keydown}
>`

// A dialog around one text field, its text in `_value`.
export class FieldDialog extends AppDialog {
  static properties = { _value: { state: true } }

  // What it opens on, set by the open helper.
  initial = ''

  constructor() {
    super()
    this._value = ''
  }

  beforeOpen() { this._value = this.initial }
  _onInput = (e) => { this._value = e.target.value }
}

// A dialog whose button starts slow work: `_busy` meanwhile, its failure in `_error`.
export class AttemptDialog extends AppDialog {
  static properties = { _busy: { state: true }, _error: { state: true } }

  constructor() {
    super()
    this._busy = false
    this._error = ''
  }

  // A throw shows its message and keeps the dialog open; once the dialog is
  // closed the outcome is dropped, so nothing outlives it.
  async _attempt(work, done) {
    this._busy = true
    this._error = ''
    this._abortController = new AbortController()
    try {
      const result = await work(this._abortController.signal)
      if (!this._settled) done(result)
    } catch (err) {
      if (!this._settled) this._error = err?.message ?? String(err)
    } finally {
      this._busy = false
    }
  }

  // Aborts what is in flight, or the OS's passkey prompt would outlive a cancel.
  _finish(result) {
    this._abortController?.abort()
    super._finish(result)
  }
}
