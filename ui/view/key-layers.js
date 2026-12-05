// Import-free past open-modal.js, so node tests can drive it with a stub DOM.
import { hasOpen } from './open-modal.js'

// Whether a key belongs to an open modal dialog or a field being typed in.
// Walks the composed path, as shadow roots retarget `e.target`; showModal()
// traps focus, so a dialog in a Lit shadow root is on the path too.
export function focusNavBlocked(e, root = document) {
  if (root.querySelector('dialog[open]')) return true
  for (const el of e.composedPath()) {
    if (!el || el.nodeType !== 1) continue
    const tag = el.tagName
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
    if (tag === 'DIALOG' && el.open) return true
    if (el.isContentEditable) return true
  }
  return false
}

// Modal dialogs and popovers close themselves on Escape after the keydown
// dispatches, so they are still open while a document listener reads it.
// The hover tooltip is a manual popover Escape only hides: never leave it the press.
const NATIVE_LAYERS = 'dialog:modal, :popover-open:not(#styled-tooltip)'

export const nativeLayerOpen = (root = document) => hasOpen(NATIVE_LAYERS, root)

// Escape unwinds the topmost layer per press: a native layer, then the source
// viewer (its own listener), then these. Returns the layer this press closes,
// or null when the press is another's.
export function findingsEscapeLayer(e, open, root = document) {
  const { sourceViewer, linksPreview, kanbanModal, kanbanColumn } = open
  if (sourceViewer || !(linksPreview || kanbanModal || kanbanColumn) || nativeLayerOpen(root)) return null
  // A field being typed in keeps its Escape, as does a handler that took it.
  if (linksPreview) return e.defaultPrevented || focusNavBlocked(e, root) ? null : 'links-preview'
  return kanbanModal ? 'kanban-modal' : 'kanban-column'
}
