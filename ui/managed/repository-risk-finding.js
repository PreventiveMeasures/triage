// A finding's tooltip as repository risk shows it, a package's and an action's
// alike, laid out as an advisory's is (repository-risk-advisory.js).
import { html, nothing } from 'lit'
import { tipHead } from './repository-risk-advisory.js'

const SEVERITY_SAID = { critical: 'Critical', high: 'High', moderate: 'Moderate', low: 'Low', notice: 'Notice' }
const CHIP_LEVELS = new Set(['critical', 'high', 'moderate'])

// A row's value: text, code (`code`), markup with its text (`styled`), parts
// of any of these side by side (an array), or lines of them (`lines`), a
// line each.
export const code = text => ({ code: String(text) })
export const styled = (markup, text) => ({ markup, text })
export const lines = items => ({ lines: items })

const markupOf = value => value?.lines ? value.lines.map(line => html`<div class="advisory-tip-line">${markupOf(line)}</div>`)
  : Array.isArray(value) ? value.map(markupOf) : value?.markup ?? (value?.code === undefined ? value : html`<code>${value.code}</code>`)
const textOf = value => value?.lines ? value.lines.map(textOf).join(', ') : Array.isArray(value) ? value.map(textOf).join('') : value?.text ?? value?.code ?? value

// Text with code in backticks, as markup, or as text without them.
const described = text => text.split(/`([^`]*)`/u).map((part, at) => at % 2 === 1 ? html`<code>${part}</code>` : part)

// A row whose label is longer than this (a deep file's path) puts its value on
// a line beneath, as beside it neither would read.
const WIDE_LABEL = 40

const rowOf = ([name, value]) => {
  const label = markupOf(name), shown = markupOf(value)
  if (textOf(name).length > WIDE_LABEL) {
    return html`<span class="advisory-tip-label is-wide">${label}</span>${value?.lines ? html`<div class="advisory-tip-wide">${shown}</div>` : html`<span class="advisory-tip-wide">${shown}</span>`}`
  }
  return html`<span class="advisory-tip-label">${label}</span>${value?.lines ? html`<div>${shown}</div>` : html`<span>${shown}</span>`}`
}

// A finding's tooltip as text and as markup; `about` has code in backticks, and
// `rows` are `[label, value]`, a label a value too (a file's path as code). No chip without a `severity`.
export function findingTip({ label, severity, about = null, rows = [], note = null }) {
  const said = severity ? SEVERITY_SAID[severity] ?? severity : null
  const text = [said ? `${label} · ${said}` : label, about?.replaceAll('`', ''), ...rows.map(([name, value]) => `${textOf(name)}: ${textOf(value)}`), note].filter(Boolean).join('\n')
  const tip = html`<div class="advisory-tip">${tipHead([label], said ? [{ level: CHIP_LEVELS.has(severity) ? severity : 'unrated', said }] : [])}
    ${about ? html`<div class="advisory-tip-title">${described(about)}</div>` : nothing}
    ${rows.length > 0 ? html`<div class="advisory-tip-rows">${rows.map(rowOf)}</div>` : nothing}
    ${note ? html`<div class="advisory-tip-note">${note}</div>` : nothing}</div>`
  return { text, tip }
}
