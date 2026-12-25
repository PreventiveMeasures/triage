// `<annotation-filter>`: chips each cycling an AND-combined tri-state filter
// ('' → 'with' → 'without'). A chip shows while some finding carries its annotation
// or while its filter is on, so a left-active filter can always be switched off.
import { nothing } from 'lit'
import { classMap } from 'lit/directives/class-map.js'
import { appMarkup } from './markup.js'
import { html } from '@rray/frontend/state-element'
import { ToolbarControl } from './toolbar-control.js'
import { state } from '#client/index.js'
import { LINKS_ICON_SVG } from './icons.js'
import { commentIcon, fixIcon, flagIcon, issueIcon } from './lit-icons.js'

// The sidebar's links-file mark: "linked issues", not the copy-link action.
const DUPLICATES_GLYPH = appMarkup(LINKS_ICON_SVG.replace('width="14" height="14"', 'width="12" height="12"'))
const CROSS_CONTEXT_GLYPH = html`<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
  <g fill="none" stroke="currentColor" stroke-width="1.15" stroke-linecap="round" stroke-linejoin="round">
    <path d="M5 1.2 1.3 3.1v5.7L5 10.7l3.7-1.9V3.1Z M1.3 3.1 5 5l3.7-1.9 M5 5v5.7"/>
    <path d="M11 5.2 7.3 7.1v5.7l3.7 1.9 3.7-1.9V7.1Z M7.3 7.1 11 9l3.7-1.9 M11 9v5.7"/>
  </g>
</svg>`
const APP_STACKED_GLYPH = html`<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
  <g fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round">
    <rect x="3.4" y="1.5" width="10" height="3.6" rx=".8"/>
    <rect x="2.2" y="5.3" width="10" height="3.6" rx=".8"/>
    <rect x="1" y="9.1" width="10" height="3.6" rx=".8"/>
  </g>
</svg>`
const SECURITY_GLYPH = html`<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
  <path d="M8 1.5 13 3.5v4c0 3-2.1 5.5-5 7-2.9-1.5-5-4-5-7v-4Z" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/>
</svg>`

const CHIPS = [
  { key: 'comment', glyph: commentIcon(12), label: 'commented findings', stateKey: 'filterComment', hasKey: 'hasComment' },
  { key: 'issue',   glyph: issueIcon(12),   label: 'findings with an issue', stateKey: 'filterIssue', hasKey: 'hasIssue' },
  { key: 'fix',     glyph: fixIcon(12),     label: 'fixed findings',     stateKey: 'filterFix',     hasKey: 'hasFix' },
  { key: 'flag',    glyph: flagIcon(12),    label: 'flagged findings',   stateKey: 'filterFlagged', hasKey: 'hasFlagged' },
  { key: 'duplicates', glyph: DUPLICATES_GLYPH, label: 'rows with duplicates in other reports', stateKey: 'filterDuplicates', hasKey: 'hasDuplicates' },
  { key: 'cross-context', glyph: CROSS_CONTEXT_GLYPH, label: 'rows across multiple repos or packages', stateKey: 'filterCrossContext', hasKey: 'hasCrossContext' },
  { key: 'app-stacked', glyph: APP_STACKED_GLYPH, label: 'stacked App rows', stateKey: 'filterAppStacked', hasKey: 'hasAppStacked' },
  { key: 'security', glyph: SECURITY_GLYPH, label: 'security-related rows', stateKey: 'filterSecurity', hasKey: 'hasSecurityContrast' },
]
const CONTEXT_KEYS = new Set(['duplicates', 'cross-context', 'app-stacked', 'security'])

class AnnotationFilter extends ToolbarControl {
  static properties = {
    group: { type: String },
    hasComment: { attribute: false },
    hasIssue:   { attribute: false },
    hasFix:     { attribute: false },
    hasFlagged: { attribute: false },
    hasDuplicates: { attribute: false },
    hasCrossContext: { attribute: false },
    hasAppStacked: { attribute: false },
    hasSecurityContrast: { attribute: false },
  }

  constructor() {
    super()
    this.group = 'marks'
    for (const { hasKey } of CHIPS) this[hasKey] = false
  }

  get groupLabel() {
    return this.group === 'context' ? 'Finding row filters' : 'Annotation filter'
  }

  render() {
    const visible = CHIPS.filter((c) => (this.group === 'context') === CONTEXT_KEYS.has(c.key))
      .filter((c) => c.key === 'security' ? this.hasSecurityContrast : c.key === 'duplicates'
        ? !state.currentWorkspace && (this.hasDuplicates || state[c.stateKey])
        : this[c.hasKey] || state[c.stateKey])
    if (visible.length === 0) return nothing
    return html`${visible.map(({ key, glyph, label, stateKey }) => {
      const sel = state[stateKey]
      const title = sel === 'with' ? `Showing only ${label} — click to exclude them`
        : sel === 'without' ? `Excluding ${label} — click to clear`
        : `Show only ${label}`
      return html`<button
        type="button"
        class=${classMap({ 'annotation-chip': true, 'sel-with': sel === 'with', 'sel-without': sel === 'without' })}
        aria-label=${title}
        aria-pressed=${String(sel !== '')}
        @click=${() => this.emit('annotation-filter-toggle', { key })}
      >${glyph}</button>`
    })}`
  }
}

customElements.define('annotation-filter', AnnotationFilter)
