// Owners control `checked` and handle the native composed click event.
import { html, unsafeCSS } from 'lit'
import { SeededElement } from './initially.js'
import switchCSS from './mode-switch.css'

class ModeSwitch extends SeededElement {
  static properties = {
    checked: { type: Boolean, reflect: true, initial: false },
    disabled: { type: Boolean, reflect: true, initial: false },
    label: { type: String, initial: '' },
    accessibleLabel: { type: String, attribute: 'accessible-label', initial: '' },
  }

  static styles = unsafeCSS(switchCSS)

  _checkboxClick(event) {
    // A label click also synthesizes an input click. Only the input click
    // reaches the owner, so clicking either the box or its text toggles once.
    if (this.disabled || event.target.tagName !== 'INPUT') event.stopPropagation()
  }

  render() {
    return html`<button type="button" part="button" aria-pressed=${String(this.checked)}
      aria-label=${this.accessibleLabel || this.label} ?disabled=${this.disabled}
    ><span>${this.label}</span><span class="track" part="track" aria-hidden="true"></span></button>
    <label class="checkbox-mode" @click=${this._checkboxClick}>
      <input type="checkbox" part="checkbox" .checked=${this.checked} ?disabled=${this.disabled}
        aria-label=${this.accessibleLabel || this.label}>
      <span>${this.label}</span>
    </label>`
  }
}

if (!customElements.get('mode-switch')) customElements.define('mode-switch', ModeSwitch)
