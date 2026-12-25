// `<source-filter>`: the `Sources` / `Deps` chips narrowing findings to own
// source or node_modules; clicking the active one clears it. events.js applies
// `source-toggle` to `state.filterSources` (a Set, for filters.js's `size === 1`).
import { html } from '@rray/frontend/state-element'
import { ToolbarControl, pressButton } from './toolbar-control.js'
import { state } from '#client/index.js'

const SOURCES = [
  ['own',     'Sources'],
  ['modules', 'Deps'],
]

class SourceFilter extends ToolbarControl {
  groupLabel = 'Source filter'

  render() {
    return html`${SOURCES.map(([value, label]) => pressButton('source-chip', state.filterSources.has(value),
      () => this.emit('source-toggle', { source: value }), label))}`
  }
}

customElements.define('source-filter', SourceFilter)
