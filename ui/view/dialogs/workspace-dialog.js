// What the workspace dialogs are made of (dialog-share.css): labelled fields,
// alert lines, and the base of those asking for a password or setting one.
import { html, nothing, unsafeCSS } from 'lit'
import { actions, button } from './actions.js'
import { AttemptDialog, onEnter, secretInput } from './shared.js'
import shareCSS from './dialog-share.css'

export const field = (label, control) => html`<label class="wsl-field">
  <span>${label}</span>
  ${control}
</label>`

export const workspaceNameInput = (value, input, keydown) => html`<input
  type="text"
  class="nwd-input"
  data-role="name"
  placeholder="Workspace name"
  maxlength="200"
  .value=${value}
  @input=${input}
  @keydown=${keydown}
>`

export const alertLine = (message) => message ? html`<p class="wsl-error" role="alert">${message}</p>` : nothing

// A dialog whose password feeds slow work (PBKDF2). Unlocking ones give
// `unlock(password)` and `unlocked(result)` and render `passwordStage`;
// those setting a new password render `newPasswordFields`.
export class PasswordDialog extends AttemptDialog {
  static styles = [...AttemptDialog.styles, unsafeCSS(shareCSS)]

  static properties = { _password: { state: true }, _confirm: { state: true } }

  constructor() {
    super()
    this._password = ''
    this._confirm = ''
  }

  _onPasswordInput = (e) => { this._password = e.target.value; this._error = '' }
  _onConfirmInput = (e) => { this._confirm = e.target.value; this._error = '' }

  _onUnlock = () => {
    if (this._password && !this._busy) void this._attempt(() => this.unlock(this._password), (result) => this.unlocked(result))
  }

  _onKeydown = onEnter(() => this._onUnlock())

  newPasswordFields(name, disabled = false) {
    return html`
      ${field('Password', secretInput({ name, value: this._password, input: this._onPasswordInput, keydown: this._onKeydown, disabled }))}
      ${field('Confirm password', secretInput({ name: `${name}-confirm`, value: this._confirm, input: this._onConfirmInput, keydown: this._onKeydown, disabled }))}
    `
  }

  _passwordsMatch() { return this._password.length > 0 && this._password === this._confirm }

  _mismatchLine() {
    return alertLine(this._password && this._confirm && !this._passwordsMatch() ? "Passwords don't match." : '')
  }

  passwordStage(note, name) {
    return html`
      <p class="nwd-note ui-hint">${note}</p>
      ${field('Password', secretInput({ name, value: this._password, input: this._onPasswordInput, keydown: this._onKeydown }))}
      ${alertLine(this._error)}
      ${actions(html`${button('Cancel', this._onCancel)}
        ${button(this._busy ? 'Unlocking…' : 'Unlock', this._onUnlock, { kind: 'primary', disabled: !this._password || this._busy })}`)}
    `
  }
}
