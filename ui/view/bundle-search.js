// `<bundle-search>`: the Search tab's bar. Its events are written to state by
// events.js; `live()` lets a reset (another bundle) clear the kept `<input>`.
import { nothing } from 'lit'
import { classMap } from 'lit/directives/class-map.js'
import { live } from 'lit/directives/live.js'
import { StateElement, html } from '@rray/frontend/state-element'
import { state } from '#client/index.js'
import { emit } from './emit.js'

const SEARCH_ICON = html`<svg class="bundle-search-icon" viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
  <circle cx="6.5" cy="6.5" r="4.5"/>
  <path d="M9.7 9.7L13 13" stroke-linecap="round"/>
</svg>`

class BundleSearch extends StateElement {
  createRenderRoot() { return this }

  render() {
    const query = state.bundleSearchQuery
    const regex = state.bundleSearchRegex
    const caseSensitive = state.bundleSearchCase
    const placeholder = regex ? 'Search by regular expression…' : 'Search all source…'
    return html`${SEARCH_ICON}
      <input
        type="text"
        class="bundle-search-input"
        placeholder=${placeholder}
        aria-label=${placeholder}
        spellcheck="false"
        autocapitalize="off"
        autocomplete="off"
        .value=${live(query)}
        @input=${this._onInput}
      >
      ${query ? html`<button
        type="button"
        class="bundle-search-clear"
        aria-label="Clear search"
        @click=${this._onClear}
      >×</button>` : nothing}
      <span class="bundle-search-mods">
        <button
          type="button"
          class=${classMap({ 'bundle-search-mod': true, active: caseSensitive })}
          data-tooltip=${caseSensitive ? 'Case-sensitive on — click to ignore case' : 'Match case'}
          aria-label="Match case"
          aria-pressed=${String(caseSensitive)}
          @click=${this._onToggleCase}
        >Aa</button>
        <button
          type="button"
          class=${classMap({ 'bundle-search-mod': true, active: regex })}
          data-tooltip=${regex ? 'Regular expression on — click for plain text' : 'Match by regular expression'}
          aria-label="Match by regular expression"
          aria-pressed=${String(regex)}
          @click=${this._onToggleRegex}
        >.*</button>
      </span>`
  }

  _onInput = (e) => { emit(this, 'search-input', { kind: 'bundle-search', value: e.target.value }) }

  _onClear = () => { emit(this, 'search-input', { kind: 'bundle-search', value: '' }) }

  _onToggleRegex = () => { emit(this, 'bundle-search-regex-toggle') }

  _onToggleCase = () => { emit(this, 'bundle-search-case-toggle') }
}

customElements.define('bundle-search', BundleSearch)
