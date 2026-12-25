// `<triage-selector>`: the triage bucket buttons switching `state.shownTriage`
// (events.js, by `data-triage-show`); an empty bucket shows only while active, so
// it can be clicked out of.
import { nothing } from 'lit'
import { classMap } from 'lit/directives/class-map.js'
import { TRIAGE_LABELS } from '@preventive/report'
import { html } from '@rray/frontend/state-element'
import { ToolbarControl } from './toolbar-control.js'
import { state } from '#client/index.js'

class TriageSelector extends ToolbarControl {
  static properties = { counts: { attribute: false } }

  groupLabel = 'Triage view'

  constructor() {
    super()
    this.counts = {}
  }

  render() {
    // With nothing to show, the host (the bordered pill, toolbar.css) hides
    // by class: `:empty` misses the part markers Lit leaves for `nothing`.
    const isEmpty = !state.shownTriage && !Object.keys(TRIAGE_LABELS).some((s) => this.counts[s])
    this.classList.toggle('is-empty', isEmpty)
    if (isEmpty) return nothing
    return html`${Object.entries(TRIAGE_LABELS).map(([s, label]) => {
      const n = this.counts[s] ?? 0
      const active = state.shownTriage === s
      if (n === 0 && !active) return nothing
      return html`<button
        type="button"
        class=${classMap({ 'triage-state-btn': true, [`triage-state-${s}`]: true, active })}
        data-triage-show=${s}
        aria-pressed=${String(active)}
      ><span>${label}</span><span class="n">${n}</span></button>`
    })}`
  }
}

customElements.define('triage-selector', TriageSelector)
