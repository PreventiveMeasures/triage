// The cited span is centred, unless it is as tall as the box or taller:
// then the scroll stops one line short of it, so the reader doesn't open
// mid-citation. 'instant' keeps an arrow-key run from queueing animations.
export function revealCitedLines(scroller, rows) {
  if (!scroller || !rows || rows.length === 0) return
  const boxTop = scroller.getBoundingClientRect().top
  const first = rows[0].getBoundingClientRect()
  const last = rows.item(rows.length - 1).getBoundingClientRect()
  // Offsets within the scrolled content, not the viewport.
  const top = first.top - boxTop + scroller.scrollTop
  const bottom = last.bottom - boxTop + scroller.scrollTop
  const centred = top + (bottom - top) / 2 - scroller.clientHeight / 2
  scroller.scrollTo({ top: Math.max(0, Math.min(centred, top - first.height)), behavior: 'instant' })
}
