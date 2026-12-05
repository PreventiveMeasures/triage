// The export preview lays out and highlights a Markdown document in chunks,
// so its cost follows the screen, not the file. A cut never splits a fence,
// a setext heading or a table's header from its delimiter (Prism needs them).
import { fenceRanges } from '@preventive/report'

// Smaller targets cost more per scrolled frame than they save; the maximum
// cuts the summary table, whose long rows offer no paragraph end.
export const CHUNK_TARGET = 160
export const CHUNK_MAX = 320

const HEADING_RE = /^ {0,3}#{1,6}(?: |$)/u
const SETEXT_UNDERLINE_RE = /^ {0,3}(?:=+|-+) *$/u
// Prism's markdown `tableRow` / `tableLine`: two cells at least, no indent.
const TABLE_ROW_RE = /^\|?[^|\n]+(?:\|[^|\n]+)+\|?$/u
const TABLE_DELIM_RE = /^\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)+\|?$/u

// `[start, end)` ranges covering every line once; `text` is the whole
// document, for the fence scan.
export function chunkLines(lines, text = lines.join('\n'), { target = CHUNK_TARGET, max = CHUNK_MAX } = {}) {
  const n = lines.length
  if (n === 0) return []
  // A cut before line `i` is fenced when the newline ending line `i - 1` is;
  // both run forward, so one cursor into the sorted ranges serves every line.
  const fences = fenceRanges(text)
  let fence = 0
  let offset = 0 // of line `i`
  const fenced = () => {
    while (fence < fences.length && fences[fence][1] <= offset - 1) fence++
    return fence < fences.length && offset - 1 >= fences[fence][0]
  }
  const blank = (i) => lines[i].trim() === ''
  const safe = (i) => !fenced()
    && !(TABLE_DELIM_RE.test(lines[i]) && TABLE_ROW_RE.test(lines[i - 1]))
    && !(SETEXT_UNDERLINE_RE.test(lines[i]) && !blank(i - 1))
  const preferred = (i) => blank(i - 1) || HEADING_RE.test(lines[i])
  const chunks = []
  let start = 0
  for (let i = 1; i < n; i++) {
    offset += lines[i - 1].length + 1
    const length = i - start
    if (length < target || !safe(i)) continue
    if (length >= max || preferred(i)) {
      chunks.push([start, i])
      start = i
    }
  }
  chunks.push([start, n])
  return chunks
}

// The `[from, to)` header row and delimiter of the table a chunk starting in
// its body cuts into, prepended for Prism; null outside a table body. Prism
// starts a table at the run's FIRST row-then-delimiter pair.
export function tableLead(lines, start) {
  if (start < 2 || !TABLE_ROW_RE.test(lines[start]) || !TABLE_ROW_RE.test(lines[start - 1])) return null
  let top = start - 1
  while (top > 0 && TABLE_ROW_RE.test(lines[top - 1])) top--
  for (let i = top + 1; i < start; i++) {
    if (TABLE_DELIM_RE.test(lines[i])) return [i - 1, i + 1]
  }
  return null
}

// For lines shown before (or without) Prism's colour, which escapes the same way.
export function escapeHtml(s) {
  return s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}
