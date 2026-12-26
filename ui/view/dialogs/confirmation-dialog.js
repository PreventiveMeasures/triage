import { html, nothing, unsafeCSS } from 'lit'
import { actions, button } from './actions.js'
import { AppDialog } from './app-dialog.js'
import listCSS from './dialog-list.css'

// Prompts before something is deleted, detached or let out. Cancel takes focus,
// so a stray Enter backs out; an aborted `signal` cancels, before or after
// opening. They resolve `{ confirmed }` plus what `confirmationResult` adds.
export class ConfirmationDialog extends AppDialog {
  static styles = [...AppDialog.styles, unsafeCSS(listCSS)]
  static initialFocus = ['button[data-role="cancel"]']

  firstUpdated() {
    if (this.signal?.aborted) { this._onCancel(); return }
    this.signal?.addEventListener('abort', this._onCancel, { once: true })
    super.firstUpdated()
  }

  disconnectedCallback() {
    this.signal?.removeEventListener('abort', this._onCancel)
    super.disconnectedCallback()
  }

  confirmationResult(confirmed) {
    return { confirmed: confirmed && !this.signal?.aborted }
  }

  _finish(confirmed) {
    if (this._settled) return
    super._finish(this.confirmationResult(Boolean(confirmed)))
  }

  _onClose = () => this._finish(false)
  _onConfirm = () => this._finish(true)

  // The whole of a prompt: its title, the question, what else to know, and
  // Cancel before the action (none without `action`).
  prompt({ title, titleId, body, notes = nothing, action, kind = 'danger', disabled = false, cancel = 'Cancel', status = nothing }) {
    return this.frame(title, html`
      <p class="lwd-body">${body}</p>
      ${notes}
      ${actions(html`${button(cancel, this._onCancel, { role: 'cancel' })}${action ? button(action, this._onConfirm, { kind, disabled }) : nothing}`, status)}
    `, { titleId })
  }
}

// What a delete or detach of something the workspace's remote inventory holds
// also does there: nothing where the remote is out of reach (`kept`), so the
// workspace gets it back.
export const remoteNote = (kind, { kept = false, detach = false } = {}) => html`<p class="lwd-note">
  This ${kind} is also stored in the workspace's <strong>remote</strong> inventory ${kept
    ? 'and stays there, as sync is off. The workspace downloads it again once sync is on.'
    : 'and will be removed from there too. Newly synced workspace members won\'t see it; members who already downloaded it keep their local copy (and could re-upload).'}${detach
    ? ` The ${kind} bytes stay on this device — drop it onto another workspace to attach it there.` : ''}
</p>`

// One row of a `.lwd-choice` radio fieldset: its title, then `detail`.
export const radioOption = ({ name, value, current, change, title }, detail) => html`<label class="lwd-option">
  <input type="radio" name=${name} value=${value} ?checked=${current === value} @change=${change}>
  <span class="lwd-option-text">
    <span class="lwd-option-title">${title}</span>
    ${detail}
  </span>
</label>`

export const optionHint = (text) => html`<span class="lwd-option-hint">${text}</span>`

// A prompt that also asks what becomes of the triage a deletion leaves no report
// to reach (`triageImpact`, client/triage-gc.js): keep, the default (reapplied
// should a matching report be imported), or wipe.
export class TriageFateDialog extends ConfirmationDialog {
  static properties = { _triage: { state: true } }

  constructor() {
    super()
    this._triage = 'keep'
  }

  // What was chosen, 'keep' where nothing was asked.
  get triageFate() { return this.triageImpact?.orphanedCount > 0 ? this._triage : 'keep' }
  _onTriageChange = (e) => { this._triage = e.target.value }

  triageChoice(name, subject, sharedSubject = subject) {
    const { orphanedCount: orphaned = 0, sharedCount: shared = 0 } = this.triageImpact ?? {}
    if (orphaned === 0) {
      return html`<p class="lwd-note">${shared === 0 ? `No local triage is attached to ${subject}.`
        : `Local triage on ${sharedSubject} is also attached to ${shared === 1 ? 'a report' : 'reports'} you're keeping. Nothing will be orphaned.`}</p>`
    }
    const one = orphaned === 1
    const option = { name, current: this._triage, change: this._onTriageChange }
    return html`<fieldset class="lwd-choice">
      <legend>
        <strong>${orphaned}</strong> ${one ? 'triage entry won\'t' : 'triage entries won\'t'} be reachable from any remaining report. What should happen ${one ? 'to it' : 'to them'}?
      </legend>
      ${radioOption({ ...option, value: 'keep', title: 'Keep' }, optionHint('Reapplied automatically if a matching report is imported later.'))}
      ${radioOption({ ...option, value: 'wipe', title: 'Wipe' }, optionHint('Drop the orphaned triage from this browser.'))}
    </fieldset>`
  }
}
