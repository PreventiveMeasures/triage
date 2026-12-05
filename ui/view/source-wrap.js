// Line wrap for the source viewer: the gutter is a column of its own, one row
// per line, so each wrapped line's gutter row is given as many line boxes as
// rows it takes. The same pass shows the wrap toggle only where it matters.

const VIEWERS = '.bundle-code-main, .bundle-source-modal, .bundle-search-side'
const watched = new Map()
// Per viewer: the gutter rows given breaks, by the rows each takes, and the
// code width they were measured at.
const synced = new WeakMap()
let canvas = null

// Lit ref callback for `.bundle-source-lines`: undefined as one leaves.
export function watchSourceWrap(lines) {
  // Lit clears the ref before it removes the element.
  if (!lines) { queueMicrotask(unwatchRemoved); return }
  unwatchRemoved()
  if (watched.has(lines)) return
  // Lit calls back before a new element's template joins the document,
  // when the code's scroller is not its parent yet.
  if (!lines.isConnected) {
    queueMicrotask(() => { if (lines.isConnected) watchSourceWrap(lines) })
    return
  }
  const pre = lines.querySelector(':scope > .bundle-source-code')
  if (!pre) return
  // Content or wrap mode changes rewrap at any size; otherwise only the code's
  // width does, not its growing taller once lines wrap.
  const resize = new ResizeObserver(() => {
    if (synced.get(lines)?.width !== codeWidth(lines)) syncSourceWrap(lines)
  })
  resize.observe(pre)
  resize.observe(lines.parentElement)
  const mutation = new MutationObserver(() => syncSourceWrap(lines))
  mutation.observe(pre, { childList: true, subtree: true, characterData: true })
  mutation.observe(lines, { attributes: true, attributeFilter: ['class'] })
  watched.set(lines, () => { resize.disconnect(); mutation.disconnect() })
}

function unwatchRemoved() {
  for (const [element, stop] of watched) {
    if (!element.isConnected) { stop(); watched.delete(element) }
  }
}

// The scroller's width, less the gutter and the code's own padding.
function codeWidth(lines) {
  const pre = lines.querySelector(':scope > .bundle-source-code')
  const gutter = lines.querySelector(':scope > .bundle-source-lineno-col')
  if (!pre || !gutter) return 0
  const style = getComputedStyle(pre)
  return lines.parentElement.clientWidth - gutter.getBoundingClientRect().width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
}

function syncSourceWrap(lines) {
  const pre = lines.querySelector(':scope > .bundle-source-code')
  const gutter = lines.querySelector(':scope > .bundle-source-lineno-col')
  const width = codeWidth(lines)
  if (!pre || !gutter || !lines.isConnected || width <= 0) return
  const wrapped = lines.classList.contains('is-wrapped')
  const previous = synced.get(lines)?.rows ?? new Map()
  // The laid-out row pitch, rounded to layout units, can drift a row over
  // thousands: read it from a gutter row's computed height (six digits, where
  // a rect loses precision far down), the row taking fewest giving the most.
  let sample = null
  for (const row of gutter.children) {
    if (!sample || (previous.get(row) ?? 1) < previous.get(sample)) sample = row
    if (!previous.has(row)) break
  }
  const pitch = sample ? parseFloat(getComputedStyle(sample).height) / (previous.get(sample) ?? 1) : parseFloat(getComputedStyle(pre).lineHeight)
  const { rows, toggles } = measureLines(pre, width, wrapped, pitch)
  const current = new Map()
  for (const [line, count] of rows) {
    const row = gutter.children[line]
    if (!row) continue
    // Each `\A` (the escape takes the space after it) ends a row; the last
    // space opens the final one, which a trailing break alone would not.
    const breaks = `"${'\\A '.repeat(count - 1)} "`
    if (row.style.getPropertyValue('--wrap-breaks') !== breaks) row.style.setProperty('--wrap-breaks', breaks)
    current.set(row, count)
  }
  for (const row of previous.keys()) if (!current.has(row)) row.style.removeProperty('--wrap-breaks')
  synced.set(lines, { rows: current, width })
  const toggle = lines.closest(VIEWERS)?.querySelector('[data-bundle-source-wrap]')
  if (toggle) toggle.hidden = !toggles
}

// The rows each wrapped line takes, by 0-based index, and whether wrapping
// makes a difference. Only lines over `width` / 2ch are measured (no glyph,
// tab included, is wider); trailing whitespace hangs, so it never wraps a line.
function measureLines(pre, width, wrapped, pitch) {
  const style = getComputedStyle(pre)
  canvas ??= document.createElement('canvas').getContext('2d')
  canvas.font = `${style.fontSize} ${style.fontFamily}`
  const limit = width / (2 * canvas.measureText('0').width)
  const candidates = []
  let first = null, last = null, length = 0, line = 0
  const end = () => {
    if (length > limit && last) candidates.push({ line, first, last })
    line++
    length = 0
    first = last = null
  }
  const walker = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.data
    for (let from = 0; from < text.length;) {
      const at = text.indexOf('\n', from)
      const stop = at === -1 ? text.length : at
      if (stop > from) {
        // A surrogate pair is one character, for its rectangle.
        first ??= { node, from, to: from + (text.codePointAt(from) > 0xffff ? 2 : 1) }
        let to = stop
        while (to > from && (text[to - 1] === ' ' || text[to - 1] === '\t')) to--
        if (to > from) last = { node, from: to - (to - 2 >= from && text.codePointAt(to - 2) > 0xffff ? 2 : 1), to }
        length += stop - from
      }
      if (at === -1) break
      end()
      from = at + 1
    }
  }
  end()
  const rows = new Map()
  const range = document.createRange()
  const rect = ({ node, from, to }) => {
    range.setStart(node, from)
    range.setEnd(node, to)
    return range.getBoundingClientRect()
  }
  const left = pre.getBoundingClientRect().left + pre.clientLeft + parseFloat(style.paddingLeft)
  let toggles = false
  for (const { line: index, first: start, last: finish } of candidates) {
    const long = !!start.node.parentElement.closest('.bundle-source-long-line')
    if (wrapped || long) {
      // The first and last characters sit on the line's first and last rows.
      const count = Math.round((rect(finish).top - rect(start).top) / pitch) + 1
      if (count > 1) rows.set(index, count)
      if (count > 1 && !long) toggles = true
    }
    // Within half a pixel: the widths come rounded differently.
    else if (!toggles && rect(finish).right - left > width + 0.5) toggles = true
  }
  return { rows, toggles }
}

// The gutter row at the top of the code of the viewer holding `el`, with its
// scroller and that scroller's top edge; null where it shows no lines.
function topSourceRow(el) {
  const scroller = el.closest(VIEWERS)?.querySelector('.bundle-source-code-wrap')
  const rows = scroller?.querySelectorAll('.bundle-source-lineno-row')
  if (!rows?.length) return null
  const edge = scroller.getBoundingClientRect().top
  let high = rows.length - 1, low = 0
  while (low < high) {
    const middle = (low + high) >> 1
    if (rows[middle].getBoundingClientRect().bottom <= edge) low = middle + 1
    else high = middle
  }
  return { scroller, row: rows[low], edge }
}

// Returns a function putting the top line back in place once lines rewrap.
export function keepSourceLine(toggle) {
  const top = topSourceRow(toggle)
  if (!top) return () => {}
  const { scroller, row, edge } = top
  const offset = row.getBoundingClientRect().top - edge
  return () => {
    if (row.isConnected) scroller.scrollTop += row.getBoundingClientRect().top - edge - offset
  }
}

// The top line's number, for another viewer to open the file at; null for none.
export function topSourceLine(el) {
  const line = Number(topSourceRow(el)?.row.dataset.line)
  return line > 0 ? line : null
}
