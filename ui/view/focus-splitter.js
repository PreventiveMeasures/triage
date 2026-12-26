// The focus view's card | Code split, as a percentage in `state.focusSplit`.
// A drag never renders (that would rebuild the card and every highlighted
// line): it writes the `--focus-split` property directly, persisting on release.
import { FOCUS_SPLIT_DEFAULT, FOCUS_SPLIT_KEY, clampFocusSplit, state } from '#client/index.js'

// Percentage points per arrow press on the focused handle (ARIA separator).
export const FOCUS_SPLIT_STEP = 2

function applySplit(handle, pct) {
  state.focusSplit = pct
  handle.closest('.focus-main')?.style.setProperty('--focus-split', String(pct))
  handle.setAttribute('aria-valuenow', String(Math.round(pct)))
}

function persistSplit() {
  try { localStorage.setItem(FOCUS_SPLIT_KEY, String(state.focusSplit)) } catch {}
}

function setFocusSplit(handle, pct) {
  applySplit(handle, clampFocusSplit(pct))
  persistSplit()
}

export function nudgeFocusSplit(handle, delta) {
  setFocusSplit(handle, state.focusSplit + delta)
}

export function resetFocusSplit(e) {
  setFocusSplit(e.currentTarget, FOCUS_SPLIT_DEFAULT)
}

// Pointer capture keeps the whole gesture on the handle's own listeners,
// even past the Code scroller or the window edge.
export function startFocusSplitDrag(e) {
  if (e.button !== 0) return
  const handle = e.currentTarget
  const main = handle.closest('.focus-main')
  // No text selection, and no focus on the handle: a mouse user still
  // expects ← / → to walk the queue, not nudge the split.
  e.preventDefault()
  handle.classList.add('dragging')
  try { handle.setPointerCapture(e.pointerId) } catch {}

  const onMove = (ev) => {
    const rect = main.getBoundingClientRect()
    if (rect.width === 0) return
    // The grid centres the divider on the split, so the handle stays under the pointer.
    applySplit(handle, clampFocusSplit(((ev.clientX - rect.left) / rect.width) * 100))
  }
  const onEnd = () => {
    handle.removeEventListener('pointermove', onMove)
    handle.removeEventListener('pointerup', onEnd)
    handle.removeEventListener('pointercancel', onEnd)
    handle.classList.remove('dragging')
    persistSplit()
  }
  handle.addEventListener('pointermove', onMove)
  handle.addEventListener('pointerup', onEnd)
  handle.addEventListener('pointercancel', onEnd)
}
