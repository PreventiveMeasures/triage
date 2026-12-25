// `<entity-search>`: the Packages and Repositories toolbars' search field,
// emitting `search-input` as `<toolbar-search>` does. `live()` makes the
// matching write a no-op, so the caret survives every keystroke.
import { live } from 'lit/directives/live.js'
import { html } from '@rray/frontend/state-element'
import { state } from '#client/index.js'
import { KindControl } from './toolbar-control.js'

class EntitySearch extends KindControl {
  static kinds = {
    packages:     { stateKey: 'packagesSearchQuery',     label: 'Filter packages' },
    repositories: { stateKey: 'repositoriesSearchQuery', label: 'Filter repositories' },
  }

  draw({ stateKey, label }) {
    return html`<input
      type="search"
      class="packages-search"
      placeholder=${`${label}…`}
      aria-label=${label}
      .value=${live(state[stateKey])}
      @input=${this._onInput}
    >`
  }

  _onInput = (e) => { this.emit('search-input', { kind: this.kind, value: e.target.value }) }
}

customElements.define('entity-search', EntitySearch)
