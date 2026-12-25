// Bases and templates of the toolbar's controls.
import { nothing } from 'lit'
import { live } from 'lit/directives/live.js'
import { repeat } from 'lit/directives/repeat.js'
import { StateElement, html } from '@rray/frontend/state-element'
import { state } from '#client/index.js'
import { emit } from './emit.js'
import { ensureHostAria } from './host-aria.js'

// Light DOM, for toolbar.css; a `role="group"` host where `groupLabel` names one.
export class ToolbarControl extends StateElement {
  createRenderRoot() { return this }

  connectedCallback() {
    super.connectedCallback()
    if (this.groupLabel) ensureHostAria(this, { role: 'group', 'aria-label': this.groupLabel })
  }

  emit(name, detail) { emit(this, name, detail) }
}

// A control whose `draw` takes the entry of `static kinds` its `kind` names. A missing
// or mistyped `kind` warns with the accepted values rather than silently rendering nothing.
export class KindControl extends ToolbarControl {
  static properties = { kind: { type: String } }

  constructor() {
    super()
    this.kind = ''
  }

  render() {
    const { kinds } = this.constructor
    if (kinds[this.kind]) return this.draw(kinds[this.kind])
    console.warn(`<${this.localName}>: unknown kind ${JSON.stringify(this.kind)}; ` +
      `expected one of ${Object.keys(kinds).map((k) => JSON.stringify(k)).join(', ')}.`)
    return nothing
  }
}

// A chip per value findings can have, each with its count. kind="graph" reads
// `selected` (`graph2.*` isn't observed): events.js pushes a fresh array into it
// on every toggle — DO NOT drop that push.
export class CountedChips extends ToolbarControl {
  static properties = {
    counts:   { attribute: false },
    selected: { attribute: false },
    kind:     { type: String },
  }

  constructor() {
    super()
    this.counts = {}
    this.selected = []
    this.kind = 'findings'
  }

  // The picked values: `selected` on the graph, else the filter's set in state.
  picked(stateKey) {
    return this.kind === 'graph' ? new Set(this.selected) : state[stateKey]
  }
}

// A toggle button, pressed while `active` and with the class `on` then.
export const pressButton = (className, active, click, content, { label = nothing, tooltip = nothing, disabled = false, on = 'active' } = {}) => html`<button
  type="button"
  class=${active ? `${className} ${on}` : className}
  aria-label=${label}
  aria-pressed=${String(active)}
  data-tooltip=${tooltip}
  ?disabled=${disabled}
  @click=${click}
>${content}</button>`

// A dropdown of `[value, text]` options. The choice is bound twice: `?selected=` for the
// first paint (Lit sets the select's `.value` before its options exist), and `live()`
// `.value` for later renders, as `?selected=` is ignored once the user has picked.
export const boundSelect = (className, label, value, options, change) => html`<select
  class=${className}
  aria-label=${label}
  .value=${live(value)}
  @change=${(e) => change(e.target.value)}
>
  ${repeat(options, ([option]) => option, ([option, text]) => html`<option value=${option} ?selected=${option === value}>${text}</option>`)}
</select>`
