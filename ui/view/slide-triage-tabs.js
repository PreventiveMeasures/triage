// `<slide-triage-tabs>`: the Invalid / Deleted tabs of the Packages /
// Repositories detail slides, reading the state slice `kind` picks; a click
// emits `slide-triage-toggle`. `counts` is `{ invalid, deleted }`.
import { nothing } from 'lit'
import { html } from '@rray/frontend/state-element'
import { KindControl, pressButton } from './toolbar-control.js'
import { state } from '#client/index.js'

const BUCKETS = ['invalid', 'deleted']

class SlideTriageTabs extends KindControl {
  static properties = { counts: { attribute: false } }

  static kinds = {
    package:    { stateKey: 'packageSlideTriage' },
    repository: { stateKey: 'repositorySlideTriage' },
  }

  groupLabel = 'Triage view'

  constructor() {
    super()
    this.counts = {}
  }

  draw({ stateKey }) {
    const current = state[stateKey]
    const visible = BUCKETS.filter((b) => (this.counts[b] ?? 0) > 0 || current === b)
    if (visible.length === 0) return nothing
    return html`${visible.map((b) => pressButton(`triage-state-btn triage-state-${b}`, current === b,
      () => this.emit('slide-triage-toggle', { kind: this.kind, value: b }),
      `${b.charAt(0).toUpperCase() + b.slice(1)} (${this.counts[b] ?? 0})`))}`
  }
}

customElements.define('slide-triage-tabs', SlideTriageTabs)
