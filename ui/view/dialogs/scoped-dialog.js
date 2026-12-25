// A viewer of what was read in one session or team: `isCurrent()`, the opener's,
// turns false once that scope is left, which closes the dialog.
import { unsafeCSS } from 'lit'
import { autorun } from '@rray/frontend/state-management'
import { AppDialog } from './app-dialog.js'
import viewerCSS from './dialog-viewer.css'

export class ScopedDialog extends AppDialog {
  static styles = [...AppDialog.styles, unsafeCSS(viewerCSS)]
  static properties = { _current: { state: true } }

  connectedCallback() {
    super.connectedCallback()
    this._dispose = autorun(() => {
      this._current = this.isCurrent()
      if (!this._current) queueMicrotask(this._onClose)
      this.track()
    })
  }
  disconnectedCallback() { this._dispose?.(); super.disconnectedCallback() }

  // What else to redo as the state it reads changes.
  track() {}
}
