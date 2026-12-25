// A bundle search bar's field: a glass, the input and, while it holds `query`, a ×, each classed
// after `name`. `live()` lets a reset (another bundle) clear the kept `<input>`. events.js writes
// what it emits, as `kind`'s, to state.
import { html, nothing } from 'lit'
import { live } from 'lit/directives/live.js'
import { emit } from './emit.js'
import { searchIcon } from './lit-icons.js'

// `verbatim` for a query searched exactly as typed.
export function searchField(el, { name, kind, placeholder, query, iconSize, verbatim = false }) {
  const search = value => emit(el, 'search-input', { kind, value })
  return html`${searchIcon(`${name}-icon`, iconSize)}
    <input
      type="text"
      class=${`${name}-input`}
      placeholder=${placeholder}
      aria-label=${placeholder}
      spellcheck=${verbatim ? 'false' : nothing}
      autocapitalize=${verbatim ? 'off' : nothing}
      autocomplete=${verbatim ? 'off' : nothing}
      .value=${live(query)}
      @input=${e => search(e.target.value)}
    >
    ${query ? html`<button type="button" class=${`${name}-clear`} aria-label="Clear search" @click=${() => search('')}>×</button>` : nothing}`
}
