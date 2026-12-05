import { nothing } from 'lit'
import { live } from 'lit/directives/live.js'
import { html } from '@rray/frontend/state-element'
import { ToolbarControl } from './toolbar-control.js'
import { state } from '#client/index.js'

class FindingsSort extends ToolbarControl {
  static properties = {
    showFile:       { type: Boolean, attribute: 'show-file' },
    showConfidence: { type: Boolean, attribute: 'show-confidence' },
    showPriority:   { type: Boolean, attribute: 'show-priority' },
  }

  constructor() {
    super()
    this.showFile = false
    this.showConfidence = false
    this.showPriority = false
  }

  // The sort is bound twice: `?selected=` for the first paint (Lit sets the
  // select's `.value` before its options exist), and `live()` `.value` for
  // later renders, as `?selected=` is ignored once the user has picked.
  render() {
    const opt = (value, label) =>
      html`<option value=${value} ?selected=${state.sortBy === value}>${label}</option>`
    return html`<select
      class="sort-select"
      aria-label="Sort findings"
      .value=${live(state.sortBy)}
      @change=${(e) => this.emit('sort-change', { kind: 'findings', value: e.target.value })}
    >
      ${opt('severity', 'Severity ↓')}
      ${this.showFile ? opt('file', 'File ↑') : nothing}
      ${this.showConfidence ? html`${opt('confidence-desc', 'Confidence ↓')}${opt('confidence-asc', 'Confidence ↑')}` : nothing}
      ${this.showPriority ? html`${opt('priority-desc', 'Priority ↓')}${opt('priority-asc', 'Priority ↑')}` : nothing}
    </select>`
  }
}

customElements.define('findings-sort', FindingsSort)
