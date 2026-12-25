// `<bundle-code-search>`: the Code rail's search row, with the `modes` its parent
// offers as tabs. A stored mode not offered reads as Files, as the rail falls back to.
import { classMap } from 'lit/directives/class-map.js'
import { StateElement, html } from '@rray/frontend/state-element'
import { state } from '#client/index.js'
import { emit } from './emit.js'
import { CODE_MODE_ICON, FILES_MODE_ICON } from './lit-icons.js'
import { searchField } from './search-field.js'

const MODES = {
  files: { label: 'Filter files', placeholder: 'Filter files…', icon: FILES_MODE_ICON },
  code: { label: 'Search code', placeholder: 'Search code…', icon: CODE_MODE_ICON },
  issues: { label: 'Search issues', placeholder: 'Search issues…', icon: html`<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true">
    <circle cx="8" cy="8" r="6"/>
    <path d="M8 4.8v3.6" stroke-linecap="round"/>
    <circle cx="8" cy="11" r=".7" fill="currentColor" stroke="none"/>
  </svg>` },
  // Bars shortening down the list, largest first.
  largest: { label: 'Largest files', placeholder: 'Filter largest files…', icon: html`<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true">
    <path d="M2.5 4h11M2.5 8h7.5M2.5 12h4"/>
  </svg>` },
}

class BundleCodeSearch extends StateElement {
  static properties = {
    modes: { attribute: false },
  }

  createRenderRoot() { return this }

  constructor() {
    super()
    this.modes = []
  }

  render() {
    const stored = state.bundleCodeSearchMode
    const activeMode = this.modes.includes(stored) ? stored : 'files'
    return html`${searchField(this, { name: 'bundle-code-search', kind: 'bundle-code', placeholder: MODES[activeMode].placeholder, query: state.bundleCodeSearchQuery })}
      <span class="bundle-code-search-modes" role="tablist">
        ${this.modes.map((m) => html`<button
          type="button"
          class=${classMap({ 'bundle-code-search-mode': true, active: activeMode === m })}
          role="tab"
          aria-selected=${String(activeMode === m)}
          data-tooltip=${MODES[m].label}
          aria-label=${MODES[m].label}
          @click=${() => this._selectMode(m)}
        >${MODES[m].icon}</button>`)}
      </span>`
  }

  _selectMode(mode) {
    emit(this, 'bundle-search-mode-change', { mode })
  }
}

customElements.define('bundle-code-search', BundleCodeSearch)
