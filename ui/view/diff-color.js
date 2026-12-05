// CSS-side adapter over @preventive/diff/color.js, which recognises a diff by
// the text's own markers (so `cat` of a patch is coloured too).
import { diffLineStyles } from '@preventive/diff/color.js'

// Styles come as node:util styleText names, for the ANSI caller; against theme
// tokens they mislead (`cyan` is the accent blue), so they're translated here.
const KIND = { bold: 'head', cyan: 'hunk', green: 'add', red: 'del', yellow: 'chg', gray: 'meta' }

// null when the text is not a diff. An empty `kind` leaves a line unwrapped,
// as context lines and styles this map doesn't know are.
export function classifyDiff(text) {
  const styles = diffLineStyles(text)
  if (styles === null) return null
  return text.split('\n').map((line, i) => ({
    text: line,
    kind: KIND[styles[i]] ?? '',
  }))
}
