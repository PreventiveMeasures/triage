// Name editor for the sidebar's "+", with the note that workspace triage syncs
// end-to-end encrypted while unattached reports stay local.
import { html } from 'lit'
import { actions, button } from './actions.js'
import { openAppDialog } from './app-dialog.js'
import { FieldDialog, onEnter } from './shared.js'
import { workspaceNameInput } from './workspace-dialog.js'

class NewWorkspaceDialog extends FieldDialog {
  // A blank name does nothing, as the disabled Create does, rather than
  // dismissing the dialog.
  _onCreate = () => {
    const trimmed = this._value.trim()
    if (trimmed) this._finish(trimmed)
  }

  _onKeydown = onEnter(() => this._onCreate())

  render() {
    return html`<dialog @close=${this._onClose}>
      <header>
        <h3>New workspace</h3>
      </header>
      ${workspaceNameInput(this._value, this._onInput, this._onKeydown)}
      <p class="nwd-note ui-hint">
        Workspace triage is synchronized by default over an
        end-to-end encrypted channel. Triage on unattached
        reports stays local to this browser.
      </p>
      ${actions(html`${button('Cancel', this._onCancel)}${button('Create', this._onCreate, { kind: 'primary', disabled: !this._value.trim() })}`)}
    </dialog>`
  }
}

customElements.define('new-workspace-dialog', NewWorkspaceDialog)

// Resolves the trimmed name, or null on cancel.
export function openNewWorkspaceDialog() {
  return openAppDialog('new-workspace-dialog')
}
