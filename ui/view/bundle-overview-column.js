import { html, nothing } from 'lit'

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
