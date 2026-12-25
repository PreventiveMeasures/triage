// `<conf-filter>`: the findings toolbar's Confidence range and, where the loaded set
// has outcomes, the revalidation-outcome dropdown. A picked outcome replaces the range
// by `visibility`, not `display`, so the toolbar doesn't reflow.
import { nothing } from 'lit'
import { classMap } from 'lit/directives/class-map.js'
import { html } from '@rray/frontend/state-element'
import { ToolbarControl } from './toolbar-control.js'
import { state } from '#client/index.js'

class ConfFilter extends ToolbarControl {
  static properties = {
    rangeDisabled: { type: Boolean, attribute: 'range-disabled' },
    revalidateOptions: { attribute: false },
    hasPartial: { type: Boolean, attribute: 'has-partial' },
    // The range under a held thumb: state takes it on release.
    _dragged: { state: true },
  }

  constructor() {
    super()
    this.rangeDisabled = false
    this.revalidateOptions = []
    this.hasPartial = false
    this._dragged = null
  }

  render() {
    const low = state.filterConfMin
    const high = state.filterConfMax
    const shown = this._dragged ?? { low, high }
    const outcomes = this.revalidateOptions ?? []
    const disabled = this.rangeDisabled
    // With no dropdown, a stale outcome must not blank the range that is the whole control.
    const replaced = outcomes.length > 0 && Boolean(state.filterRevalidate)
    const title = disabled ? 'No confidence range: some findings on screen carry no confidence score' : nothing
    return html`<span class=${classMap({ 'conf-range-label': true, replaced, disabled })} data-tooltip=${title}>Confidence</span>
      <span
        class=${classMap({ 'conf-range': true, replaced, disabled })}
        ?inert=${disabled || replaced}
      >
        <range-slider
          id="conf-range" min="0" max="10" step="1"
          low=${low}
          high=${high}
          aria-label="Confidence range"
          @range-input=${(e) => { this._dragged = e.detail }}
          @range-change=${() => { this._dragged = null }}
        ></range-slider>
        <span class="conf-vals"><span>${shown.low}</span><span class="dash">–</span><span>${shown.high}</span></span>
      </span>
      ${outcomes.length > 0
        ? html`<revalidate-filter
            class=${classMap({ replaces: replaced })}
            .options=${outcomes}
            ?has-partial=${this.hasPartial}
          ></revalidate-filter>`
        : nothing}`
  }
}

customElements.define('conf-filter', ConfFilter)
