// `<bundle-search>`: the Search tab's bar. Its events are written to state by events.js.
import { html } from '@rray/frontend/state-element'
import { state } from '#client/index.js'
import { searchField } from './search-field.js'
import { ToolbarControl, pressButton } from './toolbar-control.js'

class BundleSearch extends ToolbarControl {
  render() {
    const regex = state.bundleSearchRegex
    const caseSensitive = state.bundleSearchCase
    const placeholder = regex ? 'Search by regular expression…' : 'Search all source…'
    return html`${searchField(this, { name: 'bundle-search', kind: 'bundle-search', placeholder, query: state.bundleSearchQuery, iconSize: 15, verbatim: true })}
      <span class="bundle-search-mods">
        ${pressButton('bundle-search-mod', caseSensitive, () => this.emit('bundle-search-case-toggle'), 'Aa',
          { label: 'Match case', tooltip: caseSensitive ? 'Case-sensitive on — click to ignore case' : 'Match case' })}
        ${pressButton('bundle-search-mod', regex, () => this.emit('bundle-search-regex-toggle'), '.*',
          { label: 'Match by regular expression', tooltip: regex ? 'Regular expression on — click for plain text' : 'Match by regular expression' })}
      </span>`
  }
}

customElements.define('bundle-search', BundleSearch)
