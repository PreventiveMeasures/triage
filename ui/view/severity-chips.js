// `<severity-chips>`: a chip per severity tier present, a click emitting
// `severity-toggle`.
import { nothing } from 'lit'
import { html } from '@rray/frontend/state-element'
import { CountedChips, pressButton } from './toolbar-control.js'

const TIERS = [
  ['critical',      'Critical'],
  ['high',          'High'],
  ['medium',        'Medium'],
  ['low',           'Low'],
  ['high_bug',      'High bug'],
  ['bug',           'Bug'],
  ['informational', 'Info'],
]

class SeverityChips extends CountedChips {
  groupLabel = 'Filter by severity'

  render() {
    const selected = this.picked('filterSeverities')
    // A selected tier stays even at zero, so it can always be untoggled
    // (a graph filter can outlive its data).
    const visibleTiers = TIERS.filter(([sev]) => (this.counts[sev] ?? 0) || selected.has(sev))
    // No tiers: no pill, or its bordered shell shows as a thin line.
    if (visibleTiers.length === 0) return nothing
    return html`${visibleTiers.map(([sev, label]) => pressButton(`sev-chip ${sev}`, selected.has(sev),
      () => this.emit('severity-toggle', { severity: sev, kind: this.kind }),
      html`<span class="sd"></span><span class="name">${label}</span><span class="n">${this.counts[sev] ?? 0}</span>`))}`
  }
}

customElements.define('severity-chips', SeverityChips)
