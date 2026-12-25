// `<triage-filter>`: a circle per mark color, a click emitting `color-toggle`.
import { nothing } from 'lit'
import { html } from '@rray/frontend/state-element'
import { CountedChips, pressButton } from './toolbar-control.js'

const COLORS = [
  ['none', 'none', 'unmarked'],
  ['red',  'r',    'red'],
  ['blue', 'b',    'blue'],
  ['green', 'g',   'green'],
  ['gray', 'x',    'gray'],
]

class TriageFilter extends CountedChips {
  groupLabel = 'Filter by mark color'

  render() {
    const selected = this.picked('filterColors')
    // Nothing to filter from and nothing active: no pill at all.
    if (!COLORS.some(([color]) => (this.counts[color] ?? 0) || selected.has(color))) return nothing
    return html`${COLORS.map(([color, tdClass, label]) => {
      const count = this.counts[color] ?? 0
      return pressButton('', selected.has(color),
        () => this.emit('color-toggle', { color, kind: this.kind }),
        html`<span class=${`td ${tdClass}`}></span><span class="count">${count}</span>`,
        { label: `${label} (${count})` })
    })}`
  }
}

customElements.define('triage-filter', TriageFilter)
