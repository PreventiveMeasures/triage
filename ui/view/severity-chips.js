// `<severity-chips>`: a chip per severity tier present, a click emitting
// `severity-toggle`. kind="graph" reads `selected` (`graph2.*` isn't observed):
// events.js pushes a fresh array into it on every toggle — DO NOT drop that push.
import { nothing } from 'lit'
import { classMap } from 'lit/directives/class-map.js'
import { html } from '@rray/frontend/state-element'
import { ToolbarControl } from './toolbar-control.js'
import { state } from '#client/index.js'

const TIERS = [
  ['critical',      'Critical'],
  ['high',          'High'],
  ['medium',        'Medium'],
  ['low',           'Low'],
  ['high_bug',      'High bug'],
  ['bug',           'Bug'],
  ['informational', 'Info'],
]

class SeverityChips extends ToolbarControl {
  static properties = {
    counts:   { attribute: false },
    selected: { attribute: false },
    kind:     { type: String },
  }

  groupLabel = 'Filter by severity'

  constructor() {
    super()
    this.counts = {}
    this.selected = []
    this.kind = 'findings'
  }

  render() {
    const selected = this.kind === 'graph' ? new Set(this.selected) : state.filterSeverities
    // A selected tier stays even at zero, so it can always be untoggled
    // (a graph filter can outlive its data).
    const visibleTiers = TIERS.filter(([sev]) => (this.counts[sev] ?? 0) || selected.has(sev))
    // No tiers: no pill, or its bordered shell shows as a thin line.
    if (visibleTiers.length === 0) return nothing
    return html`${visibleTiers.map(([sev, label]) => {
      const active = selected.has(sev)
      return html`<button
        type="button"
        class=${classMap({ 'sev-chip': true, [sev]: true, active })}
        aria-pressed=${String(active)}
        @click=${() => this.emit('severity-toggle', { severity: sev, kind: this.kind })}
      ><span class="sd"></span><span class="name">${label}</span><span class="n">${this.counts[sev] ?? 0}</span></button>`
    })}`
  }
}

customElements.define('severity-chips', SeverityChips)
