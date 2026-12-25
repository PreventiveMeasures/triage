// Sender side of "Share by link": the outgoing name and a password derive an
// AES-GCM key (PBKDF2) sealing a copyable `#share=…` link. The receiver's side
// is workspace-unlock-link-dialog.js.
import { html } from 'lit'
import { buildShareUrl, encodeShareLink } from '#client/index.js'
import { actions, button } from './actions.js'
import { openAppDialog, rejectStacked } from './app-dialog.js'
import { onEnter } from './shared.js'
import { PasswordDialog, alertLine, field, workspaceNameInput } from './workspace-dialog.js'

class WorkspaceShareLinkDialog extends PasswordDialog {
  static properties = { _name: { state: true }, _url: { state: true }, _copied: { state: true } }

  // The link embeds the private key.
  static secrets = { _password: '', _confirm: '', _url: '', privateKeyBase64: '' }

  constructor() {
    super()
    this._name = ''
    this._url = ''
    this._copied = false
  }

  beforeOpen() { this._name = this.initialName }

  disconnectedCallback() {
    clearTimeout(this._copiedTimer)
    super.disconnectedCallback()
  }

  _onNameInput = (e) => { this._name = e.target.value }

  _canGenerate() {
    return this._name.trim().length > 0 && this._passwordsMatch() && !this._busy
  }

  _onGenerate = () => {
    if (!this._canGenerate()) return
    const link = { id: this.workspaceId, name: this._name.trim(), privateKeyBase64: this.privateKeyBase64, password: this._password }
    void this._attempt(() => encodeShareLink(link), (encoded) => {
      this._url = buildShareUrl(encoded)
      // The link is all that's copied; don't keep the password bound.
      this._password = ''
      this._confirm = ''
    })
  }

  _onCopy = async () => {
    if (!this._url) return
    this._error = ''
    try {
      await navigator.clipboard.writeText(this._url)
      if (this._settled) return
      this._copied = true
      clearTimeout(this._copiedTimer)
      this._copiedTimer = setTimeout(() => { this._copied = false }, 1500)
    } catch {
      // Blocked clipboard (insecure context, denied permission).
      if (!this._settled) this._error = 'Copy failed — select the link and copy it manually.'
    }
  }

  _onKeydown = onEnter(() => {
    if (!this._url) this._onGenerate()
  })

  _body() {
    if (this._url) {
      return html`
        <p class="nwd-note ui-hint">
          Anyone with the link <strong>and</strong> the password can attach
          this workspace. Share them through separate channels.
        </p>
        ${field('Share link', html`<textarea
          class="wsl-link"
          readonly
          rows="3"
          @focus=${(e) => e.target.select()}
        >${this._url}</textarea>`)}
        ${alertLine(this._error)}
        ${actions(html`${button('Close', this._onCancel)}${button(this._copied ? 'Copied' : 'Copy link', this._onCopy, { kind: 'primary' })}`)}
      `
    }
    return html`
      ${field('Workspace name', workspaceNameInput(this._name, this._onNameInput, this._onKeydown))}
      ${this.newPasswordFields('dv-share-link-pw')}
      <p class="nwd-note ui-hint">
        The link carries the workspace's identity (id, name, and
        private key) so the recipient joins the same sync chain.
        Triage, reports, and comments aren't in the link itself —
        they sync over once the recipient joins. The link decrypts
        with the password above; without it the link is useless.
      </p>
      ${alertLine(this._error)}
      ${this._mismatchLine()}
      ${actions(html`${button('Cancel', this._onCancel)}
        ${button(this._busy ? 'Generating…' : 'Generate link', this._onGenerate, { kind: 'primary', disabled: !this._canGenerate() })}`)}
    `
  }

  render() {
    return html`<dialog @close=${this._onClose}>
      <header>
        <h3>${this._url ? 'Workspace share link' : 'Share workspace by link'}</h3>
      </header>
      ${this._body()}
    </dialog>`
  }
}

customElements.define('workspace-share-link-dialog', WorkspaceShareLinkDialog)

// Resolves, to nothing, on close; rejects when the dialog can't open.
export function openWorkspaceShareLinkDialog({ id, name, privateKeyBase64 } = {}) {
  return openAppDialog('workspace-share-link-dialog', {
    workspaceId: id ?? '',
    initialName: name ?? '',
    privateKeyBase64: privateKeyBase64 ?? '',
  }, { conflict: rejectStacked }).then(() => undefined)
}
