// A finding's tooltip as repository risk shows it, a package's
// (repository-risk.js) and a reference's or step's
// (repository-risk-actions.js) alike, laid out as an advisory's is
// (repository-risk-advisory.js): its label, small and pale, its severity's
// chip at the line's end; what it is, as text, its `code` as code; then its
// rows of what was found, each a value (findingValue) beside its label; and a
// note under them.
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

// A row whose label is longer than this many characters (a deep file's
// path, a scoped package's name) takes the tooltip's width, its value on a
// line beneath, as beside it neither would read.
const WIDE_LABEL = 40

// A row: its label, then its value, beside it, or, where its label is long
// (WIDE_LABEL), beneath it, a little in.
const rowOf = ([name, value]) => {
  const label = markupOf(name), shown = markupOf(value)
  if (textOf(name).length > WIDE_LABEL) {
    return html`<span class="advisory-tip-label is-wide">${label}</span>${value?.lines ? html`<div class="advisory-tip-wide">${shown}</div>` : html`<span class="advisory-tip-wide">${shown}</span>`}`
  }
  return html`<span class="advisory-tip-label">${label}</span>${value?.lines ? html`<div>${shown}</div>` : html`<span>${shown}</span>`}`
}

// A finding's tooltip, as text (`text`) and as markup (`tip`): `label`, its
// `severity`, what it is (`about`, code in backticks), its `rows`
// (`[label, value]` each, a label a value too: a file's path as code, rowOf),
// and a `note`.
export function findingTip({ label, severity, about = null, rows = [], note = null }) {
  const said = SEVERITY_SAID[severity] ?? severity
  const text = [`${label} · ${said}`, about?.replaceAll('`', ''), ...rows.map(([name, value]) => `${textOf(name)}: ${textOf(value)}`), note].filter(Boolean).join('\n')
  const tip = html`<div class="advisory-tip">${tipHead([label], [{ level: CHIP_LEVELS.has(severity) ? severity : 'unrated', said }])}
    ${about ? html`<div class="advisory-tip-title">${described(about)}</div>` : nothing}
    ${rows.length > 0 ? html`<div class="advisory-tip-rows">${rows.map(rowOf)}</div>` : nothing}
    ${note ? html`<div class="advisory-tip-note">${note}</div>` : nothing}</div>`
  return { text, tip }
}
