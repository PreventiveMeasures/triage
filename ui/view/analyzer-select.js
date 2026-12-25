// `<analyzer-select>`: the toolbar dropdown filtering findings by analyzer, model and,
// in App mode, validation model, one popover column each. The panel stays open after a
// pick (a combination takes two clicks); each count is cross-filtered by the other columns.
import { nothing } from 'lit'
import { classMap } from 'lit/directives/class-map.js'
import { html } from '@rray/frontend/state-element'
import { ToolbarControl, pressButton } from './toolbar-control.js'
import { state } from '#client/index.js'
import { NULL_ANALYZER_SENTINEL, NULL_MODEL_SENTINEL, runFilterCounts, runFilterValue } from './filters.js'
import { SOURCE_LABELS } from '@preventive/report'
import { MENU_CHEVRON } from './lit-icons.js'
import { placePopover } from './place-popover.js'

const analyzerLabel = (a) => a == null ? '(none)' : SOURCE_LABELS[a] ?? a

// Not "(none)": the trigger shows the value bare, where "(none)" wouldn't say which
// dimension it came from.
const modelLabel = (m) => m == null ? '(no model)' : m

// A column's values are the `${dim}s` property, shown when they reach `min`: the
// validation model's with a single value too, as a row with no pass then matches none.
const DIMENSIONS = [
  { dim: 'analyzer', heading: 'Analyzer', allLabel: 'All analyzers', stateKey: 'filterAnalyzer',
    sentinel: NULL_ANALYZER_SENTINEL, labelOf: analyzerLabel, min: 2, picked: analyzerLabel },
  { dim: 'model', heading: 'Model', allLabel: 'All models', stateKey: 'filterModel',
    sentinel: NULL_MODEL_SENTINEL, labelOf: modelLabel, min: 2, picked: modelLabel },
  { dim: 'validationModel', heading: 'Validation model', allLabel: 'All validation models', stateKey: 'filterValidationModel',
    sentinel: NULL_MODEL_SENTINEL, labelOf: modelLabel, min: 1, picked: (v) => `validated by ${modelLabel(v)}` },
]

class AnalyzerSelect extends ToolbarControl {
  static properties = {
    analyzers: { attribute: false },
    models:    { attribute: false },
    validationModels: { attribute: false },
    groups:    { attribute: false },
    // Opening triggers an update whose `updated()` re-measures the panel:
    // `beforetoggle` fires while it is still display:none.
    _open: { state: true },
  }

  constructor() {
    super()
    this.analyzers = []
    this.models = []
    this.validationModels = []
    this.groups = []
    this._open = false
  }

  render() {
    const shown = DIMENSIONS.filter((d) => this[`${d.dim}s`].length >= d.min)
    if (shown.length === 0) return nothing
    const counts = runFilterCounts(this.groups)
    // Reads like the header combo tags; unfiltered, it names the first dimension that varies.
    const selected = DIMENSIONS.flatMap((d) => {
      const want = runFilterValue(state[d.stateKey], d.sentinel)
      return want === undefined ? [] : [d.picked(want)]
    })
    const filtering = selected.length > 0
    const summary = filtering ? selected.join(' · ') : shown[0].allLabel
    const showValidation = shown.at(-1).dim === 'validationModel'
    return html`<button
      type="button"
      class=${classMap({ 'analyzer-btn': true, active: filtering })}
      popovertarget="analyzer-select-menu"
      popovertargetaction="toggle"
      aria-label=${`Filter by ${showValidation ? 'analyzer / model / validation model' : 'analyzer / model'}: ${summary}`}
    >
      <span class="analyzer-btn-label">${summary}</span>
      ${MENU_CHEVRON}
    </button>
    <div popover="auto" id="analyzer-select-menu" class="analyzer-menu" @beforetoggle=${this._onToggle}>
      ${shown.map((d, i) => (i === 0 ? this._column(d, counts) : html`<div class="analyzer-menu-sep"></div>${this._column(d, counts)}`))}
    </div>`
  }

  // Toggle buttons in a group, not a `listbox`, which would promise arrow-key
  // navigation the popover doesn't implement.
  _column({ dim, heading, allLabel, stateKey, sentinel, labelOf }, counts) {
    const current = state[stateKey]
    return html`<div class="analyzer-menu-col" role="group" aria-label=${`Filter by ${heading.toLowerCase()}`}>
      <div class="analyzer-menu-head">${heading}</div>
      ${pressButton('analyzer-menu-item', current === '', () => this._pick(dim, ''), html`<span class="analyzer-menu-label">${allLabel}</span>`)}
      ${this[`${dim}s`].map((v) => {
        const value = v == null ? sentinel : v
        const n = counts[`${dim}s`].get(v) ?? 0
        return pressButton(n === 0 ? 'analyzer-menu-item zero' : 'analyzer-menu-item', current === value, () => this._pick(dim, value),
          html`<span class="analyzer-menu-label">${labelOf(v)}</span><span class="analyzer-menu-count">${n}</span>`)
      })}
    </div>`
  }

  _pick(dim, value) {
    const detail = Object.fromEntries(DIMENSIONS.map((d) => [d.dim, state[d.stateKey]]))
    // Re-clicking the active value clears the dimension.
    detail[dim] = value !== '' && detail[dim] === value ? '' : value
    this.emit('analyzer-change', detail)
  }

  _onToggle = (e) => {
    this._open = e.newState === 'open'
    if (this._open) this._position()
  }

  // Re-run from `updated()`, correcting the `beforetoggle` pass's fallback measurements.
  _position() {
    const menu = this.querySelector('.analyzer-menu')
    const button = this.querySelector('.analyzer-btn')
    if (menu && button) placePopover(menu, button, { width: 240, height: 200 })
  }

  updated() {
    if (this._open && this.querySelector('.analyzer-menu')?.matches(':popover-open')) {
      this._position()
    }
  }
}

customElements.define('analyzer-select', AnalyzerSelect)
