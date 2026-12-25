// A renamed file's label, `src/{a.js → a.ts}`, the old part red, the new green.
import { html } from 'lit'
import { renameParts } from '@preventive/compare/view.js'

export function renameTemplate(from, to) {
  const { head, from: before, to: after, tail } = renameParts(from, to)
  return html`${head}{<span class="bundle-compare-rename-from">${before}</span> → <span class="bundle-compare-rename-to">${after}</span>}${tail}`
}

// Where the base bundle's files sit and where the other's do: `./ → ./src/`.
export function rootTemplate({ from, to }) {
  return html`<span class="bundle-compare-rename-from">${from}</span> → <span class="bundle-compare-rename-to">${to}</span>`
}
