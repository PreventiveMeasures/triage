// The change blocks between two texts' lines, found by @preventive/diff: what
// the viewer's Compare diffs (ui/view/bundle-compare-code-model.js); and the
// server's check, apart from @preventive/compare's own, that its diff with
// renamed names hidden takes the old side to the new (server-managed/rename-diff.ts).
//
// Lines are numbered the way the diff numbers them: from zero, a final
// newline ending the last line rather than starting an empty one.
import { changeSet } from '@preventive/diff'
import { hidesMixedWhitespace } from '@preventive/compare/view.js'

export function textLines(text) {
  if (text === '') return []
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  return lines
}

// Whether a text's last line ends in a newline. One added or dropped there is
// a change of that line, as diff has it (the viewer marks it on that line's
// row), but for diff -b, which ignores it as it does other trailing blanks.
const endsLine = text => text === '' || text.endsWith('\n')

// A line as diff -b reads it (@preventive/diff's): a run of the C locale's
// blanks as one space, and those that end it as none.
const spacing = line => line.replace(/[ \t\n\v\f\r]+$/u, '').replaceAll(/[ \t\n\v\f\r]+/gu, ' ')

// A text as `leading` reads it: a newline after its last line, as diff -b
// ignores one added or dropped there, then each line's indentation set aside;
// and a line as it reads one.
const INDENT = /(?<=^|\n)[ \t\v\f]+/gu
const unindent = text => (text === '' || text.endsWith('\n') ? text : `${text}\n`).replaceAll(INDENT, '')
const unindentLine = line => line.replace(/^[ \t\v\f]+/u, '')

// Each `a[a0..a1)` replaced by `b[b0..b1)`. `ignoreWhitespace` is diff -b
// (true): lines differing only in how much whitespace they have pair up as
// unchanged, whitespace added or removed between other characters still a
// change; or `leading`: lines differing only in their indentation. Those a
// unified diff with no context shows (horizon 0), found without printing one
// and reading it back.
export function changeBlocks(before, after, ignoreWhitespace = false) {
  const leading = ignoreWhitespace === 'leading'
  return changeSet(leading ? unindent(before) : before, leading ? unindent(after) : after, { horizon: 0, whitespace: ignoreWhitespace === true ? 'change' : 'none' })
    .map(({ a0, a1, b0, b1 }) => ({ a0, a1, b0, b1 }))
}

// The blocks Compare draws with whitespace hidden: indentation set aside, but
// not where that would hide blanks of more than one kind changing.
export function indentHiddenBlocks(before, after) {
  const blocks = changeBlocks(before, after, 'leading')
  return hidesMixedWhitespace(before, after, blocks) ? changeBlocks(before, after) : blocks
}

// Two printed copies as Compare draws their diff, `{ before, after }`: each
// without those of its blank lines that are its layout alone (`blankBefore`,
// `blankAfter`, their numbers: @preventive/compare layoutBlankLines) that the
// other has none of there. The copies without any are diffed: a blank line
// stays between two lines that diff leaves alike, where both sides have one
// there (as many as the side with fewer), and between two lines of one change
// on its side; one beside a change, or that one side alone has, goes. A
// printer keeps one wherever the file it printed has one, so blank lines alone
// then change nothing; and each side drawn is its copy but for blank lines its
// layout alone holds, those kept drawn empty. A side with no numbers is ''.
export function withSharedBlankLines(before, after, blankBefore, blankAfter) {
  if (blankBefore.length === 0 && blankAfter.length === 0) return { before, after }
  const [a, b] = [[before, blankBefore], [after, blankAfter]].map(([text, blank]) => {
    const gaps = [], layout = new Set(blank), lines = []
    let run = 0
    textLines(text).forEach((line, i) => {
      if (layout.has(i)) run++
      else {
        lines.push(line)
        gaps.push(run)
        run = 0
      }
    })
    return { lines, gaps, ends: text.endsWith('\n') }
  })
  const joined = (lines, ends) => (lines.length === 0 ? '' : `${lines.join('\n')}${ends ? '\n' : ''}`)
  // Blank lines drawn before each line of either side without them.
  const [keptA, keptB] = [a, b].map(side => side.gaps.map(() => 0))
  let i = 0, j = 0
  const end = { a0: a.lines.length, a1: a.lines.length, b0: b.lines.length, b1: b.lines.length }
  for (const block of [...changeBlocks(joined(a.lines, a.ends), joined(b.lines, b.ends)), end]) {
    // Lines alike, past the first after a change (or the start).
    for (let k = i + 1, l = j + 1; k < block.a0; k++, l++) keptA[k] = keptB[l] = Math.min(a.gaps[k], b.gaps[l])
    for (let k = block.a0 + 1; k < block.a1; k++) keptA[k] = a.gaps[k]
    for (let k = block.b0 + 1; k < block.b1; k++) keptB[k] = b.gaps[k]
    i = block.a1
    j = block.b1
  }
  // A side as drawn, the text it came as where that is the same: kept by what keeps the drawn texts, a copy alone.
  const drawn = (side, kept, text) => {
    const out = joined(side.lines.map((line, k) => `${'\n'.repeat(kept[k])}${line}`), side.ends)
    return out === text ? text : out
  }
  return { before: drawn(a, keptA, before), after: drawn(b, keptB, after) }
}

// A file that changed in types alone but for what runs (type-only.js
// typeProof), its types set aside: `before` and `after` the texts of each
// side's lines that run (`runs`, `otherRuns`, `[from, to)` each), diffed in
// place of the files'; `lineOf` each of their lines' line in its file, and
// `lines` the file's count, for diffRows to show where the types stand. Null
// where that would hide no change or leave none to show.
export function typeFolds(before, after, { runs, otherRuns }) {
  const side = (text, ranges) => {
    const lineOf = [], lines = textLines(text)
    for (const [from, to] of ranges) for (let i = from; i < Math.min(to, lines.length); i++) lineOf.push(i)
    const run = lineOf.map(i => lines[i]), shown = new Set(lineOf)
    // A last line with no newline after it stays so where it is shown.
    const open = text !== '' && !text.endsWith('\n') && lineOf.at(-1) === lines.length - 1
    return { text: run.length === 0 ? '' : `${run.join('\n')}${open ? '' : '\n'}`, lineOf, lines: lines.length, run: run.join('\n'),
      types: lines.filter((_, i) => !shown.has(i)).join('\n') }
  }
  const a = side(before, runs), b = side(after, otherRuns)
  if (a.types === b.types || a.run === b.run) return null
  return { before: a.text, after: b.text, lineOf: { a: a.lineOf, b: b.lineOf }, lines: { a: a.lines, b: b.lines } }
}

// The lines `blocks` add and remove, those that are one of `marks` (as many
// lines on either side) counted apart (`renamed`), their indexes `marked`.
export function markedCounts(blocks, marks) {
  const told = new Set((marks ?? []).map(({ a0, a1, b0, b1 }) => `${a0},${a1},${b0},${b1}`))
  const marked = new Set()
  let additions = 0, deletions = 0, renamed = 0
  blocks.forEach(({ a0, a1, b0, b1 }, i) => {
    if (told.has(`${a0},${a1},${b0},${b1}`) && a1 - a0 === b1 - b0) {
      marked.add(i)
      renamed += b1 - b0
    } else {
      additions += b1 - b0
      deletions += a1 - a0
    }
  })
  return { additions, deletions, renamed, marked }
}

// A word (a run of letters, digits, `_` and `$`), or any other character but a blank.
const MARK = /[\p{L}\p{N}_$]+|\S/gu

// How much two texts' diff changes, `{ marks, lines }`, as found with
// `ignoreWhitespace` (changeBlocks) where it hides no change in blanks of more
// than one kind, else with whitespace shown, as the view draws it then
// (_fileState, hidesMixedWhitespace): the words and other characters but blanks
// (MARK) each of its blocks removes and adds, as many of each as it removes
// and doesn't add back, or adds and didn't remove, whatever lines they are on;
// and the lines its blocks remove and add. Marks tell what lines don't of a
// change within lines: a printer that adds the semicolon a changed line lacked
// takes a mark out of its diff and no line. But a block counts its marks alone,
// not where they stand, so what moves within one counts nothing: a diff whose
// block runs over the whole file counts few, however much changed.
export function diffSize(before, after, ignoreWhitespace = false) {
  const a = textLines(before), b = textLines(after)
  let blocks = changeBlocks(before, after, ignoreWhitespace), lines = 0, marks = 0
  if (ignoreWhitespace && hidesMixedWhitespace(before, after, blocks)) blocks = changeBlocks(before, after)
  for (const { a0, a1, b0, b1 } of blocks) {
    const counts = new Map()
    for (let i = a0; i < a1; i++) for (const [mark] of a[i].matchAll(MARK)) counts.set(mark, (counts.get(mark) ?? 0) + 1)
    for (let j = b0; j < b1; j++) for (const [mark] of b[j].matchAll(MARK)) counts.set(mark, (counts.get(mark) ?? 0) - 1)
    for (const count of counts.values()) marks += Math.abs(count)
    lines += a1 - a0 + b1 - b0
  }
  return { marks, lines }
}

// A diff past these is computed only when asked: the search takes seconds
// over a few hundred thousand lines that share nothing.
const LARGE_LINES = 100_000
const LARGE_CHARS = 16 * 1024 * 1024
const lineEnds = text => {
  let count = 0
  for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) count++
  return count
}
// A diff too large to compute before it is asked for.
export const isLargeDiff = (before, after) => before.length + after.length > LARGE_CHARS || lineEnds(before) + lineEnds(after) > LARGE_LINES

// Whether `blocks` take `before`'s lines to `after`'s: each in order and apart
// from the last, within both texts, and every line between them alike on both
// sides (alike but for how much whitespace they have where `ignoreWhitespace`,
// as diff -b has them, or for their indentation where it is `leading`), the
// last line in a block where a newline was added or
// dropped after it, so that a diff drawn from them hides no change. A check on
// what changeBlocks found, or on one found apart from the texts drawn.
export function blocksHold(before, after, blocks, ignoreWhitespace = false) {
  if (!Array.isArray(blocks)) return false
  const a = textLines(before), b = textLines(after)
  const read = ignoreWhitespace === 'leading' ? unindentLine : ignoreWhitespace ? spacing : null
  const alike = read ? (x, y) => read(x) === read(y) : (x, y) => x === y
  let i = 0, j = 0
  for (const block of [...blocks, { a0: a.length, a1: a.length, b0: b.length, b1: b.length, last: true }]) {
    const { a0, a1, b0, b1 } = block ?? {}
    if (![a0, a1, b0, b1].every(Number.isInteger) || a0 < i || b0 < j || a1 < a0 || b1 < b0 || a1 > a.length || b1 > b.length) return false
    // A block changes a line, and as many lines are alike before it on each side.
    if ((!block.last && a1 === a0 && b1 === b0) || a0 - i !== b0 - j) return false
    if (block.last && a0 > i && !ignoreWhitespace && endsLine(before) !== endsLine(after)) return false
    for (; i < a0; i++, j++) if (!alike(a[i], b[j])) return false
    i = a1
    j = b1
  }
  return true
}
