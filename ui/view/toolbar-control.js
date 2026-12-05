// Base of the toolbar's filter controls: light DOM, for toolbar.css; a
// `role="group"` host where `groupLabel` names one; events that bubble,
// composed, to events.js's listeners on `report`.
import { StateElement } from '@rray/frontend/state-element'
import { ensureHostAria } from './host-aria.js'

export class ToolbarControl extends StateElement {
  createRenderRoot() { return this }

  connectedCallback() {
    super.connectedCallback()
    if (this.groupLabel) ensureHostAria(this, { role: 'group', 'aria-label': this.groupLabel })
  }

  emit(name, detail) {
    this.dispatchEvent(new CustomEvent(name, { detail, bubbles: true, composed: true }))
  }
}
