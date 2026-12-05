// The one way markup written as a string reaches the page, checked against an
// allowlist of the markup this app writes. Anything else is drawn as text and
// reported, so a report's or GitHub's text handed over as markup stays text.
//
// Rejecting rather than cleaning keeps this small, and nothing is parsed, so
// what is checked is what the browser reads: lowercase names, double-quoted
// values, the HTML parser's whitespace, and no comments or declarations.
import { nothing } from 'lit'
import { unsafeHTML } from 'lit/directives/unsafe-html.js'

const ANY = /^/u
const TRUE = /^true$/u
// An SVG presentation value: numbers, names, colours, path data,
// transforms. No `:` or `/`, so no `url()` reaching off the page.
const SVG = /^[\w .,#%()-]*$/u
const PAINT = Object.fromEntries(['fill', 'fill-opacity', 'fill-rule', 'clip-rule', 'stroke', 'stroke-width', 'stroke-linecap',
  'stroke-linejoin', 'stroke-opacity', 'stroke-dasharray', 'opacity', 'transform'].map(name => [name, SVG]))
const shape = (...names) => ({ ...PAINT, ...Object.fromEntries(names.map(name => [name, SVG])) })

// Prism's token names, read off its grammars (never the code it colours), so a
// token's span can't name one of the app's classes, some of which pin an
// element over the page. No app style matches `language-…`.
const TOKENS = new Set()
export function allowTokenNames(names) {
  for (const name of names) TOKENS.add(name)
}
const tokenClass = value => {
  const [first, ...rest] = value.split(' ')
  return first === 'token' && rest.every(word => TOKENS.has(word) || /^language-[\w-]+$/u.test(word))
}
const SPAN_CLASS = { test: value => tokenClass(value) || /^(?:code-control|code-look-alike|evd-lineno|report-logo brand-[\w-]+)$/u.test(value) }

// Element → attribute → the pattern its whole value must match (`test`).
const ELEMENTS = {
  __proto__: null,
  span: { class: SPAN_CLASS, title: ANY, 'data-tooltip': ANY, 'aria-hidden': TRUE },
  mark: { class: /^diff-word$/u },
  code: { class: /^evd-line$/u },
  button: { type: /^button$/u, class: /^bundle-source-link$/u, 'data-bundle-source-link': ANY },
  a: { class: /^source-node-doc$/u, href: /^https:\/\/nodejs\.org\/api\/[\w/-]+\.html(?:#[\w-]*)?$/u, target: /^_blank$/u, rel: /^noopener noreferrer$/u, 'aria-label': ANY },
  svg: { ...shape('viewBox', 'width', 'height'), class: /^file-icon(?: brand-[\w-]+)?$/u, 'aria-hidden': TRUE },
  g: PAINT,
  path: { ...shape('d'), class: /^(?:bg|fg)$/u },
  rect: shape('x', 'y', 'width', 'height', 'rx', 'ry'),
  circle: shape('cx', 'cy', 'r'),
  ellipse: shape('cx', 'cy', 'rx', 'ry'),
  line: shape('x1', 'y1', 'x2', 'y2'),
  polyline: shape('points'),
  polygon: shape('points'),
}

// One tag, read whole: an open tag's name and attributes, or a close tag's
// name. `[\t\n\f\r ]` is the HTML parser's whitespace, not JavaScript's.
const TAG = /<(?:([a-z]+)((?:[\t\n\f\r ]+[a-zA-Z][\w-]*="[^"]*")*)[\t\n\f\r ]*\/?|\/([a-z]+)[\t\n\f\r ]*)>/uy
const ATTRIBUTE = /([a-zA-Z][\w-]*)="([^"]*)"/gu

export function isAppMarkup(html) {
  if (typeof html !== 'string') return false
  for (let at = html.indexOf('<'); at !== -1; at = html.indexOf('<', TAG.lastIndex)) {
    TAG.lastIndex = at
    const [, open, attributes, close] = TAG.exec(html) ?? []
    const allowed = ELEMENTS[open ?? close]
    if (!allowed) return false
    for (const [, name, value] of attributes?.matchAll(ATTRIBUTE) ?? []) {
      if (!Object.hasOwn(allowed, name) || !allowed[name].test(value)) return false
    }
  }
  return true
}

export function refusedMarkup(html) {
  console.error('Not markup this app writes, shown as text instead:', html.length > 300 ? `${html.slice(0, 300)}…` : html)
  return html
}

// Strings already checked, so the same icon or colouring isn't re-read on
// every render; dropped whole when full.
const checked = new Set()

// `unsafeHTML` for the app's own markup; anything else is drawn as text.
export function appMarkup(html) {
  if (html == null || html === nothing) return html
  if (checked.has(html)) return unsafeHTML(html)
  if (!isAppMarkup(html)) return refusedMarkup(String(html))
  if (checked.size >= 256) checked.clear()
  checked.add(html)
  return unsafeHTML(html)
}
