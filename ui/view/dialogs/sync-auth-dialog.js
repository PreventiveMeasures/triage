// The sync server's password, asked when the relay answers `unauthorized` for a
// workspace tag it hasn't seen (client/sync/triage-sync.ts `runAuthFlow`).
// `retry`: the last password was wrong.
import { html } from 'lit'
import { actions, button } from './actions.js'
import { openAppDialog } from './app-dialog.js'
import { FieldDialog, onEnter, secretInput } from './shared.js'

class SyncAuthDialog extends FieldDialog {
  static secrets = { _value: '' }

  _onSubmit = () => {
    if (this._value) this._finish(this._value)
  }
  _onKeydown = onEnter(this._onSubmit)

  render() {
    return html`<dialog @close=${this._onClose}>
      <header>
        <h3>Sync server password</h3>
      </header>
      <p class="nwd-intro">${this.retry
        ? 'That password didn\'t match. Try again, or cancel to leave the workspace unsynced for now.'
        : 'This sync server requires a password before it accepts a new workspace. Enter it to create the workspace on the server.'}</p>
      ${secretInput({
        name: 'dv-sync-auth', maxlength: 4096, placeholder: 'Password', value: this._value, input: this._onInput, keydown: this._onKeydown,
      })}
      ${actions(html`${button('Cancel', this._onCancel)}
        ${button(this.retry ? 'Retry' : 'Authenticate', this._onSubmit, { kind: 'primary', disabled: !this._value })}`)}
    </dialog>`
  }
}

customElements.define('sync-auth-dialog', SyncAuthDialog)

// Resolves the password entered, or null on cancel.
export function openSyncAuthDialog({ retry = false } = {}) {
  return openAppDialog('sync-auth-dialog', { retry: Boolean(retry) })
}
