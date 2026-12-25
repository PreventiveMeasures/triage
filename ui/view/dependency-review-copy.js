// A button copying `text`, the comment the server's host formats of one's own
// dependency reviews (server-managed/dependency-review-comments.ts); nothing
// where there is none.
import { LitElement, html, nothing } from 'lit'
import { Copied } from './copied.js'
import { COPY_ICON } from './lit-icons.js'

export class DependencyReviewCopy extends LitElement {
  static properties = { text: { attribute: false }, label: { attribute: false }, _error: { state: true } }
  _copied = new Copied(this, 2000)
  createRenderRoot() { return this }
  constructor() {
    super()
    this.text = null
    this.label = 'Copy dependency review'
  }
  async _copy() {
    if (!this._copyable()) return
    this._error = false
    if (!(await this._copied.copy(this.text))) this._error = true
  }
  _copyable() { return typeof this.text === 'string' && this.text.trim() !== '' }
  render() {
    if (!this._copyable()) return nothing
    return html`<button type="button" class=${`bundle-code-copy-path dependency-review-copy-button${this._copied.state === 'done' ? ' copied' : ''}`} aria-label=${this.label}
      data-tooltip=${this.label} @click=${() => this._copy()}>${COPY_ICON}</button>
      ${this._error ? html`<span role="alert">Could not copy to the clipboard.</span>` : nothing}`
  }
}
customElements.define('dependency-review-copy', DependencyReviewCopy)
