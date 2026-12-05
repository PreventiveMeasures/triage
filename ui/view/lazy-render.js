// Viewport-proximity gate for the long lists' heavy items: building every
// card's DOM cost seconds, so they render an empty shell until a screen away.
// The observer root must be the container that actually scrolls: `rootMargin`
// extends the ROOT's box, and a nested scroller clips before the margin applies.

const MARGIN = '100% 0px'

// scroll root (`document` for the viewport) → observer
const observers = new WeakMap()
// watched element → { cb, io }, `io` null until the batch observes it.
const watched = new WeakMap()
let pending = []
let batchQueued = false
// Asked once per ancestor, as a list connects thousands of items in one
// render. Never invalidated: a stale answer costs the lookahead margin only.
const scrollerCache = new WeakMap()

function isScroller(el) {
  if (!scrollerCache.has(el)) scrollerCache.set(el, ['auto', 'scroll', 'overlay'].includes(getComputedStyle(el).overflowY))
  return scrollerCache.get(el)
}

// The nearest vertically scrolling ancestor, crossing shadow boundaries;
// `null` for the viewport.
export function scrollRootOf(el) {
  let node = el.parentNode
  while (node) {
    if (node.nodeType === Node.DOCUMENT_FRAGMENT_NODE) {
      node = node.host ?? null
      continue
    }
    if (node.nodeType !== Node.ELEMENT_NODE || node === document.documentElement) return null
    if (isScroller(node)) return node
    node = node.parentNode
  }
  return null
}

function onEntries(entries) {
  for (const entry of entries) watched.get(entry.target)?.cb(entry.isIntersecting)
}

function observerFor(root) {
  const key = root ?? document
  if (!observers.has(key)) observers.set(key, new IntersectionObserver(onEntries, { root, rootMargin: MARGIN, threshold: 0 }))
  return observers.get(key)
}

// Calls `cb(near)` for `target` on every crossing of the margin. The root is
// resolved in a microtask batch: registration runs mid-insert, where each
// computed-style read forces a style recalc, so one recalc pays for all.
export function watchNearViewport(target, cb) {
  const prev = watched.get(target)
  if (prev?.io) prev.io.unobserve(target)
  watched.set(target, { cb, io: null })
  pending.push(target)
  if (!batchQueued) {
    batchQueued = true
    queueMicrotask(observePending)
  }
}

function observePending() {
  batchQueued = false
  const batch = pending
  pending = []
  for (const target of batch) {
    const rec = watched.get(target)
    // Unwatched again before the batch ran, or registered twice in one
    // render and already observing from its first turn in the batch.
    if (!rec || rec.io) continue
    rec.io = observerFor(scrollRootOf(target))
    rec.io.observe(target)
  }
}

export function unwatchNearViewport(target) {
  const rec = watched.get(target)
  if (!rec) return
  rec.io?.unobserve(target)
  watched.delete(target)
}

// The gate as a Lit element's: `_near` says whether its body is rendered,
// `lazy` whether it waits at all. Once in range the body is kept while
// connected; a reconnect out of range is back to the shell.
export const NearViewport = (Base) => class extends Base {
  // Not reactive: each flip requests its own update.
  _near = false
  // Kept to unwatch: a detached element can no longer find its wrapper.
  _watched = null

  _watchNear(target) {
    this._watched = target
    watchNearViewport(target, (near) => this._onNear(near))
  }

  _unwatchNear() {
    if (!this._watched) return
    unwatchNearViewport(this._watched)
    this._watched = null
  }

  disconnectedCallback() {
    this._unwatchNear()
    super.disconnectedCallback()
  }

  _onNear(near) {
    if (near) this._unwatchNear()
    else if (!this._near) return
    this._near = near
    this.requestUpdate()
  }

  // The body rendered now, for print and deep links. `sync` updates on the
  // spot: a `beforeprint` handler can't await, and the browser may snapshot.
  ensureRendered({ sync = false } = {}) {
    if (this.lazy && !this._near) this._onNear(true)
    if (sync && this.isConnected && this.isUpdatePending) this.performUpdate()
    return this.updateComplete
  }
}
