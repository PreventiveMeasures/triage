// The files the viewer prints itself by their path (ui/view/pretty-source.js), as the server counts them too
// (npm-delta-worker.js): JSON in the toggle's layout, source maps listed, whose listings' diff is drawn only where
// it reads back to the new map (`refusal`: why not).
import { isSourceMap } from '../risk/files/source-map-link.js'
import { JSON_LAYOUT_WIDTHS, jsonPrinted, prettyJsonText } from './pretty-json.js'
import { printableSize } from './pretty-print.js'
import { listSourcemap, sourcemapDiffRebuilds, sourcemapPrinted } from './pretty-sourcemap.js'

const parses = text => {
  try { JSON.parse(text); return true } catch { return false }
}
const KINDS = [
  { printed: jsonPrinted, printable: parses, layouts: true, copy: (text, layout) => prettyJsonText(text, { width: JSON_LAYOUT_WIDTHS[layout] }) },
  { printed: sourcemapPrinted, printable: isSourceMap, layouts: false, copy: text => listSourcemap(text),
    refusal: (drawn, [before, after], [listed, listing]) => sourcemapDiffRebuilds(drawn, { text: before, listing: listed }, { text: after, listing }) },
]

export const viewerKind = path => KINDS.find(kind => kind.printed(path)) ?? null
// Whether a file of `kind` can be printed: no larger than formatted, and read as one.
export const viewerPrintable = (kind, text) => printableSize(text) && kind.printable(text)
