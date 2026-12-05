// `<entity-sort>`: the Packages and Repositories toolbars' sort dropdown. Bound
// twice, as `<findings-sort>`: `?selected=` for the first paint (Lit sets the
// select's value before its options exist), `.value=` with `live()` after.
import { nothing } from 'lit'
import { live } from 'lit/directives/live.js'
import { StateElement, html } from '@rray/frontend/state-element'
import { state } from '#client/index.js'
import { kindConfig } from './kind-config.js'
import { emit } from './emit.js'

const OPTIONS = [
  ['findings-desc', 'Findings ↓'],
  ['files-desc',    'Files ↓'],
  ['reports-desc',  'Reports ↓'],
  ['name-asc',      'Name A→Z'],
]

const KIND = {
  packages:     { stateKey: 'packagesSortBy',     aria: 'Sort packages' },
  repositories: { stateKey: 'repositoriesSortBy', aria: 'Sort repositories' },
}

class EntitySort extends StateElement {
  static properties = {
    kind: { type: String },
  }

  createRenderRoot() { return this }

  constructor() {
    super()
    // No default: a missing kind warns (kindConfig) rather than silently
    // routing to one.
    this.kind = ''
  }

  render() {
    const config = kindConfig('entity-sort', KIND, this.kind)
    if (!config) return nothing
    return html`<select
      class="packages-sort"
      aria-label=${config.aria}
      .value=${live(state[config.stateKey])}
      @change=${this._onChange}
    >
      ${OPTIONS.map(([value, label]) =>
        html`<option value=${value} ?selected=${state[config.stateKey] === value}>${label}</option>`)}
    </select>`
  }

  _onChange = (e) => { emit(this, 'sort-change', { kind: this.kind, value: e.target.value }) }
}

customElements.define('entity-sort', EntitySort)
