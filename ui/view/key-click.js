// Focusable elements wired for clicks alone, which Enter and Space click
// so the click delegates run as for the mouse.
export const KEY_CLICK_TARGETS = '.kanban-card[role="button"], finding-row, .tree-table-row[data-tree-select]'

// The element a keydown activates, else null. `composedPath()[0]` is the
// focused element even inside a shadow root, so keys from controls within a
// card or row stay theirs. App dialogs open in Lit shadow roots, out of the
// querySelector's sight, but showModal() traps focus so they are on the path.
export function keyClickTarget(e, selector = KEY_CLICK_TARGETS, doc = document) {
  if (e.key !== 'Enter' && e.key !== ' ') return null
  if (e.defaultPrevented || e.isComposing || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return null
  const path = e.composedPath()
  const el = path[0]
  if (!el?.matches?.(selector)) return null
  if (doc.querySelector('dialog[open]')) return null
  if (path.some((node) => node?.tagName === 'DIALOG' && node.open)) return null
  return el
}
