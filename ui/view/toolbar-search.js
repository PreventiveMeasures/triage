// `<toolbar-search>`: the search field of the findings toolbar and the Files
// tab, with a negate toggle for findings while it has a query. The value binds
// through `live()`, as resetFilters() can rewrite it after the user typed.
import { nothing } from 'lit'
import { live } from 'lit/directives/live.js'
import { html } from '@rray/frontend/state-element'
import { state } from '#client/index.js'
import { KindControl, pressButton } from './toolbar-control.js'
import { SEARCH_ICON } from './lit-icons.js'

// The logic-NOT sign (¬), which reads as "negate the query" where a
// circle-slash would read as "clear the field".
const NEGATE_ICON = html`<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M3 6h10v4"/>
</svg>`

class ToolbarSearch extends KindControl {
  static kinds = {
    findings: { stateKey: 'filterInclude', placeholder: 'Search findings…' },
    files:    { stateKey: 'filesSearch',   placeholder: 'Search files…' },
  }

  draw({ stateKey, placeholder }) {
    const value = state[stateKey]
    return html`${SEARCH_ICON}
      <input
        type="text"
        aria-label=${placeholder}
        placeholder=${placeholder}
        .value=${live(value)}
        @input=${this._onInput}
      >
      ${this.kind === 'findings' && value ? this._negateToggle() : nothing}`
  }

  // Reads `state.filterIncludeNegate` only when rendered, so the files
  // variant's autorun never tracks it.
  _negateToggle() {
    const negate = state.filterIncludeNegate
    return pressButton('search-negate-btn', negate, () => this.emit('search-negate-toggle'), NEGATE_ICON,
      { label: 'Negate search', tooltip: negate ? 'Negation on — click to undo' : 'Negate: show non-matching findings' })
  }

  _onInput = (e) => { this.emit('search-input', { kind: this.kind, value: e.target.value }) }
}

customElements.define('toolbar-search', ToolbarSearch)
