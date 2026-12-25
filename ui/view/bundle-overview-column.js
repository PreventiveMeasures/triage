import { html, nothing } from 'lit'

// A choice of one of `options`, each `[value, text]`, as pressed buttons.
export const orderButtons = (label, options, value, pick, className = 'bundles-overview-sort') => html`<span class="${className}" role="group" aria-label="${label}">${
  options.map(([option, text]) => html`<button type="button" aria-pressed=${String(value === option)} @click=${() => pick(option)}>${text}</button>`)}</span>`

// A column of a bundle's or package's Overview: `extra` follows the title and
// count, `tools` sit at the head's end.
export function overviewColumn({ title, count, extra = nothing, tools = nothing, body, list = false, className = '' }) {
  return html`<section class=${`bundles-overview-col ${className}`}>
    <header class="bundles-overview-col-head">
      <span class="bundles-overview-col-title">${title} <span class="bundles-overview-col-count">${count}</span>${extra}</span>${tools}
    </header>
    <div class=${`bundles-overview-col-body${list ? ' bundles-overview-col-body--list' : ''}`}>${body}</div>
  </section>`
}
