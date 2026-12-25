// Boot-time prompt while the passkey vault is enabled but locked in this tab.
// Dismissable: the app stays usable, and view.js keeps the locked banner up.
import { html, nothing, unsafeCSS } from 'lit'
import { unlockEncryption } from '#client/index.js'
import { actions, button } from './actions.js'
import { openAppDialog } from './app-dialog.js'
import { AttemptDialog } from './shared.js'
import shareCSS from './dialog-share.css'

class PasskeyUnlockDialog extends AttemptDialog {
  static styles = [...AttemptDialog.styles, unsafeCSS(shareCSS)]

  _onClose = () => this._finish(false)

  _onUnlock = () => {
    // Not unlocked only for a user cancel, which stays quiet so they can retry.
    if (!this._busy) void this._attempt((signal) => unlockEncryption({ signal }), (unlocked) => { if (unlocked) this._finish(true) })
  }

  render() {
    return html`<dialog @close=${this._onClose}>
      <header>
        <h3>Unlock your data</h3>
      </header>
      <p class="nwd-note ui-hint">
        Your triage data and report files are encrypted with a passkey
        on this device. Unlock to load them.
      </p>
      ${this._error ? html`<p class="wsl-error">${this._error}</p>` : nothing}
      ${actions(html`${button(this._busy ? 'Cancel' : 'Later', this._onCancel)}
        ${button(this._busy ? 'Waiting…' : 'Unlock with passkey', this._onUnlock, { kind: 'primary', disabled: this._busy })}`)}
    </dialog>`
  }
}

customElements.define('passkey-unlock-dialog', PasskeyUnlockDialog)

// Resolves whether it unlocked.
export function openPasskeyUnlockDialog() {
  return openAppDialog('passkey-unlock-dialog')
}
