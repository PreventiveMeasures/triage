// Owners control `checked` and handle the native composed click event.
import { LitElement, html, unsafeCSS } from 'lit'
import { live } from 'lit/directives/live.js'
import switchCSS from './mode-switch.css'

class ModeSwitch extends LitElement {
  static properties = {
    checked: { type: Boolean, reflect: true },
    disabled: { type: Boolean, reflect: true },
    label: { type: String },
    accessibleLabel: { type: String, attribute: 'accessible-label' },
  }

  static styles = unsafeCSS(switchCSS)

  constructor() {
    super()
    this.checked = false
    this.disabled = false
    this.label = ''
    this.accessibleLabel = ''
  }

  _checkboxClick(event) {
    // A label click also synthesizes an input click. Only the input click
    // reaches the owner, so clicking either the box or its text toggles once.
    if (this.disabled || event.target.tagName !== 'INPUT') event.stopPropagation()
    // The box ticks itself; it shows `checked` again, which the owner may leave as it is.
    else this.requestUpdate()
  }

  render() {
    return html`<button type="button" part="button" aria-pressed=${String(this.checked)}
      aria-label=${this.accessibleLabel || this.label} ?disabled=${this.disabled}
    ><span>${this.label}</span><span class="track" part="track" aria-hidden="true"></span></button>
    <label class="checkbox-mode" @click=${this._checkboxClick}>
      <input type="checkbox" part="checkbox" .checked=${live(this.checked)} ?disabled=${this.disabled}
        aria-label=${this.accessibleLabel || this.label}>
      <span>${this.label}</span>
    </label>`
  }
}

if (!customElements.get('mode-switch')) customElements.define('mode-switch', ModeSwitch)
