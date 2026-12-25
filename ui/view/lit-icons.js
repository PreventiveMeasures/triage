// Button glyphs several views draw as Lit templates. icons.js keeps the
// raw-string set that also feeds the static drop zone.
import { html, svg } from 'lit'
import { appMarkup } from './markup.js'
import { GITHUB_ICON_SVG } from './icons.js'

const small = shapes => (size = 11) => html`<svg viewBox="0 0 16 16" width=${size} height=${size} fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" aria-hidden="true">${shapes}</svg>`
// Two offset sheets: copy a finding, a path, a file's contents.
export const copyIcon = small(svg`<rect x="3" y="2.5" width="8" height="10" rx="1"/><rect x="5.5" y="5" width="8" height="9" rx="1"/>`)
export const COPY_ICON = copyIcon()

// What a finding is marked with: a comment, a GitHub issue, a fix link, a flag;
// outlined, some filled by their button's `has-*` / `flagged` classes.
export const commentIcon = small(svg`<path class="bubble" d="M2.5 3h11a.5.5 0 0 1 .5.5v6.5a.5.5 0 0 1-.5.5H8.4l-3 2.6V10.5H2.5a.5.5 0 0 1-.5-.5V3.5a.5.5 0 0 1 .5-.5z"/>`)
export const issueIcon = small(svg`<circle cx="8" cy="8" r="6"/><circle cx="8" cy="8" r="1.7" fill="currentColor" stroke="none"/>`)
export const fixIcon = small(svg`<path class="wrench" d="M10.4 2.6a3 3 0 0 0-3.6 4.5L2 12l2 2 4.9-4.8a3 3 0 0 0 4.5-3.6l-1.8 1.8-1.5-.4-.4-1.5z"/>`)
export const flagIcon = small(svg`<path class="flag-cloth" stroke-width="1.3" d="M5 1.5h6v13l-3-2.7-3 2.7z"/>`)

// A search field's glass: `searchIcon` for a page's own, SEARCH_ICON for a toolbar's.
export const searchIcon = (className, size = 14) => html`<svg class=${className} viewBox="0 0 16 16" width=${size} height=${size} fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><circle cx="6.5" cy="6.5" r="4.5"/><path d="M9.7 9.7L13 13" stroke-linecap="round"/></svg>`
export const SEARCH_ICON = html`<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>`

// What opens a menu: a selector's, sized by its sheet, and a small button's.
export const CHEVRON_DOWN = html`<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg>`
export const MENU_CHEVRON = html`<svg viewBox="0 0 12 12" width="11" height="11" aria-hidden="true"><path d="M2 4l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`

export const GITHUB_ICON = appMarkup(GITHUB_ICON_SVG)

// Chevrons for previous / next steppers (findings, files, history).
export const PREV_ICON = html`<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M10 3 5 8l5 5"/>
</svg>`
export const NEXT_ICON = html`<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M6 3 11 8l-5 5"/>
</svg>`

// Line-wrap toggle of a source or diff viewer.
export const WRAP_ICON = html`<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 3.5h12M2 8h9a2.5 2.5 0 0 1 0 5H8.5M10 11.5 8.5 13l1.5 1.5M2 13h3.5"/></svg>`

// "Collapse directories" in a file tree rail.
export const COLLAPSE_DIRS_ICON = html`<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" aria-hidden="true"><path d="M5 2h8a1 1 0 0 1 1 1v8M3 5h7a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1ZM4.5 9.5h4"/></svg>`

// A prompt in a window: the Code tab's rail opens its terminal pane.
export const TERMINAL_ICON = html`<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="1.5" y="2.5" width="13" height="11" rx="1.5"/><path d="m4.5 6 2 2-2 2M8.5 10h3"/></svg>`

// Takes an entry off a list.
export const REMOVE_ICON = html`<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><path d="m4 4 8 8m0-8-8 8"/></svg>`

// The Code tab's rail search modes (bundle-code-search.js), as Compare's Code
// rail offers them too: filter files (a folder, as the sidebar's packages
// button draws one), and search code.
export const FILES_MODE_ICON = html`<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M2 4.5a1 1 0 0 1 1-1h3.2l1.3 1.5H13a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V4.5Z"/>
</svg>`
export const CODE_MODE_ICON = html`<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M5.5 4.5L2 8l3.5 3.5"/>
  <path d="M10.5 4.5L14 8l-3.5 3.5"/>
</svg>`
