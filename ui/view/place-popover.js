// Places a popover under its button, or above it where the viewport's bottom would cut
// it, their left edges aligned, or the right ones with `end`. `width` and `height` are
// typical dimensions, for a popover still unmeasured as it opens.
export function placePopover(popover, button, { end = false, width, height }) {
  const at = button.getBoundingClientRect()
  const w = popover.offsetWidth || width
  const h = popover.offsetHeight || height
  const gap = 4
  const margin = 4
  const left = Math.max(margin, Math.min(end ? at.right - w : at.left, window.innerWidth - w - margin))
  const below = at.bottom + gap
  const above = below + h > window.innerHeight - margin && at.top > h + gap
  popover.style.left = `${left}px`
  popover.style.top = `${above ? at.top - h - gap : below}px`
}

// Shows an absolutely positioned tooltip 12px down-right of the pointer, flipped
// where it would overflow its `box` and clamped inside it.
export function placeAtPointer(tip, box, clientX, clientY) {
  tip.classList.add('show')
  const rect = box.getBoundingClientRect()
  const place = (at, size, room) => Math.max(4, at + 12 + size > room - 4 ? at - size - 12 : at + 12)
  // Both measured before either is set: the tooltip wraps by the room `left` leaves.
  const left = place(clientX - rect.left, tip.offsetWidth, rect.width)
  const top = place(clientY - rect.top, tip.offsetHeight, rect.height)
  tip.style.left = `${left}px`
  tip.style.top = `${top}px`
}

// The `beforetoggle` handler placing a popover as it opens, bound on the popover itself,
// as the event doesn't bubble.
export const placeOnOpen = options => ({ newState, currentTarget: popover }) => {
  const button = newState === 'open' && popover.getRootNode().querySelector?.(`[popovertarget="${popover.id}"]`)
  if (button) placePopover(popover, button, options)
}
