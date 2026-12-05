// `showModal()` stacks a second modal over an open one rather than refusing, so code that
// must not stack has to look first. `:modal` doesn't see through the shadow roots the app's
// dialogs render in, so this walks them. Import-free, so node tests can stub the DOM.
export function hasOpenModal(root = document) {
  return hasOpen(':modal', root)
}

// Does anything on the page match `selector`, inside open shadow roots too?
export function hasOpen(selector, root = document) {
  if (root.querySelector(selector)) return true
  for (const el of root.querySelectorAll('*')) {
    if (el.shadowRoot && hasOpen(selector, el.shadowRoot)) return true
  }
  return false
}
