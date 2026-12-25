// `<bundle-search>`: the Search tab's bar. Its events are written to state by events.js.
import { classMap } from 'lit/directives/class-map.js'
import { StateElement, html } from '@rray/frontend/state-element'
import { state } from '#client/index.js'
import { emit } from './emit.js'
import { searchField } from './search-field.js'

class BundleSearch extends StateElement {
  createRenderRoot() { return this }

  render() {
    const regex = state.bundleSearchRegex
    const caseSensitive = state.bundleSearchCase
    const placeholder = regex ? 'Search by regular expression…' : 'Search all source…'
    return html`${searchField(this, { name: 'bundle-search', kind: 'bundle-search', placeholder, query: state.bundleSearchQuery, iconSize: 15, verbatim: true })}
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

  _onToggleRegex = () => { emit(this, 'bundle-search-regex-toggle') }

  _onToggleCase = () => { emit(this, 'bundle-search-case-toggle') }
}

customElements.define('bundle-search', BundleSearch)
