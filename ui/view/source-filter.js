// `<source-filter>`: the `Sources` / `Deps` chips narrowing findings to own
// source or node_modules; clicking the active one clears it. events.js applies
// `source-toggle` to `state.filterSources` (a Set, for filters.js's `size === 1`).
import { classMap } from 'lit/directives/class-map.js'
import { html } from '@rray/frontend/state-element'
import { ToolbarControl } from './toolbar-control.js'
import { state } from '#client/index.js'

const SOURCES = [
  ['own',     'Sources'],
  ['modules', 'Deps'],
]

class SourceFilter extends ToolbarControl {
  groupLabel = 'Source filter'

  render() {
    return html`${SOURCES.map(([value, label]) => {
      const active = state.filterSources.has(value)
      return html`<button
        type="button"
        class=${classMap({ 'source-chip': true, active })}
        aria-pressed=${String(active)}
        @click=${() => this.emit('source-toggle', { source: value })}
      >${label}</button>`
    })}`
  }
}

customElements.define('source-filter', SourceFilter)
