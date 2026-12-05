// Source text as Chromium can show it: no run of text over 2^21 characters
// paints, so long text goes in as nodes of at most 2^20; nothing over 2^25px
// lays out, so a viewer always wraps a line over 2^25 / 15 (2ch of ~7.5px each).
import { controlParts, hasControls } from './control-chars.js'

export const TEXT_NODE_MAX = 2 ** 20
export const LONG_LINE = Math.floor(2 ** 25 / 15)

// Text as nodes of at most TEXT_NODE_MAX characters, a surrogate pair in one.
function textNodes(text) {
  const nodes = []
  for (let from = 0; from < text.length;) {
    let to = Math.min(from + TEXT_NODE_MAX, text.length)
    if (to < text.length && text.codePointAt(to - 1) > 0xffff) to--
    nodes.push(text.slice(from, to))
    from = to
  }
  return nodes
}

// Text as a viewer renders it: text nodes, and invisible characters as boxes
// (control-chars.js), or the text itself where it can be. `lineEnd`: a newline follows.
export function sourceText(text, lineEnd = false) {
  if (text.length <= TEXT_NODE_MAX && !hasControls(text)) return text
  return controlParts(text, lineEnd).flatMap(part => typeof part === 'string' ? textNodes(part) : [part])
}
