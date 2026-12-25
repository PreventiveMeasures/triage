// `<severity-mode-switch>`: the findings toolbar's Corrected / Original toggle
// for `state.severityMode` (format.js `displayedSeverity`), one chip always
// active. A click emits `severity-mode-change`.
import { nothing } from 'lit'
import { html } from '@rray/frontend/state-element'
import { state } from '#client/index.js'
import { ToolbarControl, pressButton } from './toolbar-control.js'

const MODES = [
  ['corrected', 'Corrected', 'Show corrected severities (application-specific re-ratings)'],
  ['original',  'Original',  nothing],
]

class SeverityModeSwitch extends ToolbarControl {
  groupLabel = 'Severity display mode'

  render() {
    const mode = state.severityMode
    return html`<span class="severity-mode-label">Severity</span><span class="severity-mode-chips">${MODES.map(([value, label, tooltip]) =>
      pressButton('severity-mode-chip', mode === value, () => this._select(value), label, { tooltip }))}</span>`
  }

  _select(mode) {
    if (mode !== state.severityMode) this.emit('severity-mode-change', { mode })
  }
}

customElements.define('severity-mode-switch', SeverityModeSwitch)
