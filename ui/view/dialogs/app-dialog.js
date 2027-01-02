// Base class for the app's modal dialogs. Not a slot wrapper: the bodies style
// deep elements, which `::slotted` can't reach. `showModal()` stacks over an open
// modal; one opened `exclusive` refuses with `modal-conflict` instead.
import { html, nothing, unsafeCSS } from 'lit'
import { SeededElement } from '../initially.js'
import { hasOpenModal } from '../open-modal.js'
import { installShadowTooltipListener } from '../tooltip.js'
import severityCSS from '../../styles/severity.css'
import dialogBaseCSS from './dialog-base.css'

export class AppDialog extends SeededElement {
  // Subclasses extend it: `static styles = [...AppDialog.styles, unsafeCSS(css)]`.
  static styles = [unsafeCSS(severityCSS), unsafeCSS(dialogBaseCSS)]

  // Fields holding a secret (a password, a key, bytes to decrypt), with the
  // empty value each is reset to on every way out, shown or not.
  static secrets = {}

  // Set by the open helper before the element is attached.
  exclusive = false

  firstUpdated() {
    // Every dialog is its own shadow root, so each needs the tooltip listener.
    installShadowTooltipListener(this.renderRoot)
    this.beforeOpen()
    const dialog = this.renderRoot.querySelector('dialog')
    if (!dialog) return
    if (this.exclusive && hasOpenModal()) {
      this._conflict(new DOMException('Another modal dialog is already open', 'InvalidStateError'))
      return
    }
    try {
      dialog.showModal()
    } catch (err) {
      // Not another modal (that stacks): the element was detached first, or
      // the dialog is already open.
      this._conflict(err)
      return
    }
    this.focusInitial()
  }

  // Never shown. Settled, so a stray `close` can't drive `_finish`, wiped,
  // and `modal-conflict` for the open helper's `conflict` to settle on.
  _conflict(cause) {
    this._settled = true
    Object.assign(this, this.constructor.secrets)
    this.dispatchEvent(new CustomEvent('modal-conflict', { detail: { cause } }))
  }

  // Seed state from the props the open helper assigned, before showModal.
  beforeOpen() {}

  // What takes focus as the dialog opens: the first of these it has.
  static initialFocus = ['input, textarea', 'button.primary', 'button']
  focusInitial() {
    this.constructor.initialFocus.map((selector) => this.renderRoot.querySelector(selector)).find(Boolean)?.focus()
  }

  // The whole dialog: `title` as its heading, `extra` after it in the header, then
  // `body`. `titleId` names the dialog by its heading, `cancel` is told of Esc.
  frame(title, body, { titleId = nothing, extra = nothing, cancel = nothing } = {}) {
    return html`<dialog aria-labelledby=${titleId} @close=${this._onClose} @cancel=${cancel}>
      <header><h3 id=${titleId}>${title}</h3>${extra}</header>
      ${body}
    </dialog>`
  }

  // Close and emit the one `resolve` the open helper awaits. Guarded, so
  // Enter followed by the `close` event resolves once.
  _finish(result) {
    if (this._settled) return
    this._settled = true
    Object.assign(this, this.constructor.secrets)
    this.renderRoot.querySelector('dialog')?.close()
    this.dispatchEvent(new CustomEvent('resolve', { detail: result }))
  }

  _onClose = () => this._finish(null)
  _onCancel = () => this._onClose()

  // Opt in with @click=${this._onBackdrop}. Backdrop clicks target the dialog
  // itself, as do clicks on its padding; only close from outside.
  _onBackdrop = (event) => {
    if (event.target !== event.currentTarget) return
    const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect()
    if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) this._onClose()
  }
}

// Appends `tagName` with `props` to <body>, resolving its result. A dialog that
// never showed settles by `conflict(cause)`, returning or throwing: without one
// the promise never settles, so every `exclusive` dialog passes one.
export function openAppDialog(tagName, props = {}, { exclusive = false, conflict } = {}) {
  return new Promise((resolve, reject) => {
    const el = Object.assign(document.createElement(tagName), props, { exclusive })
    const settle = (value) => {
      el.remove()
      try { resolve(value()) } catch (err) { reject(err) }
    }
    el.addEventListener('resolve', (e) => settle(() => e.detail))
    if (conflict) el.addEventListener('modal-conflict', (e) => settle(() => conflict(e.detail?.cause)))
    document.body.append(el)
  })
}

// Registers `dialog` as `tagName`; what it returns opens one with its `props`.
export function defineDialog(tagName, dialog, options) {
  customElements.define(tagName, dialog)
  return (props) => openAppDialog(tagName, props, options)
}

// `conflict` for callers that surface why the dialog didn't open.
export const rejectStacked = (cause) => { throw new Error('Another dialog is already open. Close it and try again.', { cause }) }
