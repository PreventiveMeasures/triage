// `<kanban-rail>`: the finding dialog's same-column rail, virtualized as a
// column holds thousands of findings. Undrawn cards' heights are guessed at the
// measured average; the rail anchors scroll by hand, as Safari has none.
// Light DOM, so the page's card styles and click delegates reach the cards.
// `renderItem` gives each item exactly one element.
import { LitElement, html, nothing } from 'lit'
import { repeat } from 'lit/directives/repeat.js'

const FIRST_GUESS = 48
// Measure-and-redraw passes before giving up covering the view; two settle
// it, the cap guards against heights that keep changing.
const MAX_PASSES = 4

// Item `i` runs from `tops[i]` to `tops[i + 1]`; the last entry is the list's height.
export function itemTops(count, heightOf) {
  const tops = new Float64Array(count + 1)
  for (let i = 0; i < count; i++) tops[i + 1] = tops[i] + heightOf(i)
  return tops
}

export function indexAt(tops, y) {
  let lo = 0
  let hi = tops.length - 2
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (tops[mid + 1] > y) hi = mid
    else lo = mid + 1
  }
  return Math.max(0, lo)
}

// Those in view and a view's worth either side; `to` is one past the last.
export function drawnRange(tops, top, height) {
  const count = tops.length - 1
  if (count === 0) return { from: 0, to: 0 }
  return { from: indexAt(tops, top - height), to: Math.min(count, indexAt(tops, top + 2 * height) + 1) }
}

// As `scrollIntoView({ block: 'nearest' })`; an item taller than the view shows its top.
export function nearestTop(tops, index, top, height) {
  if (tops[index] < top) return tops[index]
  if (tops[index + 1] > top + height) return Math.min(tops[index], tops[index + 1] - height)
  return top
}

class KanbanRail extends LitElement {
  static properties = {
    items: { attribute: false },
    activeKey: { attribute: false },
    keyOf: { attribute: false },
    renderItem: { attribute: false },
  }

  constructor() {
    super()
    this.items = []
    this.activeKey = null
    this.keyOf = item => item
    this.renderItem = () => nothing
    // Measured heights by key, and their sum, for the guess.
    this._heights = new Map()
    this._total = 0
    // Each list's keys and the tops last worked out, for scroll events; a
    // height changing bumps `_version`.
    this._keys = new WeakMap()
    this._version = 0
    this._tops = null
    this._range = { from: 0, to: 0 }
    // Where the list goes once drawn: the card the reader was looking at,
    // held where it was, or the open finding's, brought into view.
    this._hold = null
    this._goal = null
    // The held card, worked out before the heights were let go (below).
    this._carried = null
    // The open finding changed while the rail had no height; shown once it has.
    this._reveal = false
    this._passes = 0
    this.addEventListener('scroll', () => {
      if (!this.isUpdatePending && !this._covers()) this.requestUpdate()
    }, { passive: true })
  }

  createRenderRoot() { return this }

  connectedCallback() {
    super.connectedCallback()
    this._resizes = new ResizeObserver(() => {
      if (!this.isUpdatePending && (this._reveal || !this._covers())) this.requestUpdate()
    })
    this._resizes.observe(this)
    // Another theme sets the cards in another face and size.
    this._themes = new AbortController()
    globalThis.addEventListener('deepview-theme-changed', () => this._forgetHeights(), { signal: this._themes.signal })
  }

  disconnectedCallback() {
    super.disconnectedCallback()
    this._resizes?.disconnect()
    this._themes?.abort()
  }

  // Keeps the card at the top of the view, found by the old heights before
  // they go; a second change before the redraw keeps the first's card.
  _forgetHeights() {
    this._carried ??= this._holdOf(this.items, this.scrollTop)
    this._heights.clear()
    this._total = 0
    this._version++
    this.requestUpdate()
  }

  _keysOf(list) {
    let keys = this._keys.get(list)
    if (!keys) this._keys.set(list, keys = list.map(item => this.keyOf(item)))
    return keys
  }

  _topsOf(list) {
    const cached = this._tops
    if (cached?.list === list && cached.version === this._version) return cached.tops
    const keys = this._keysOf(list)
    const guess = this._heights.size > 0 ? this._total / this._heights.size : FIRST_GUESS
    const tops = itemTops(list.length, i => this._heights.get(keys[i]) ?? guess)
    this._tops = { list, version: this._version, tops }
    return tops
  }

  // Inside its padding (W95 draws a bevel over it), so `scrollTop` is where
  // the view starts.
  _viewHeight() {
    const style = getComputedStyle(this)
    return Math.max(0, this.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom))
  }

  _covers() {
    const tops = this._topsOf(this.items)
    const { from, to } = this._range
    const top = this.scrollTop
    return indexAt(tops, top) >= from && (to >= this.items.length || indexAt(tops, top + this._viewHeight()) < to)
  }

  // The card at the top of a view scrolled to `top`, and its offset above it.
  _holdOf(list, top) {
    if (list.length === 0) return null
    const tops = this._topsOf(list)
    const at = indexAt(tops, top)
    return { key: this._keysOf(list)[at], index: at, offset: tops[at] - top }
  }

  _heldTop(tops) {
    const hold = this._hold
    if (!hold) return null
    const keys = this._keysOf(this.items)
    const index = keys[hold.index] === hold.key ? hold.index : keys.indexOf(hold.key)
    return index < 0 ? null : tops[index] - hold.offset
  }

  willUpdate(changed) {
    if (changed.has('activeKey')) this._reveal = true
    const top = this.scrollTop
    const height = this._viewHeight()
    // By the list as it was drawn: `items` may have just changed under it.
    this._hold = this._carried ?? this._holdOf(changed.get('items') ?? this.items, top)
    this._carried = null
    this._goal = null
    if (this._reveal && height > 0) {
      this._reveal = false
      const index = this._keysOf(this.items).indexOf(this.activeKey)
      if (index >= 0) this._goal = { index, from: top }
    }
    const tops = this._topsOf(this.items)
    const target = this._goal ? nearestTop(tops, this._goal.index, top, height) : this._heldTop(tops) ?? top
    this._range = drawnRange(tops, target, height)
  }

  render() {
    const { from, to } = this._range
    return html`<div class="kanban-rail-spacer" aria-hidden="true"></div>${repeat(this.items.slice(from, to), this.keyOf, this.renderItem)}<div class="kanban-rail-spacer" aria-hidden="true"></div>`
  }

  updated() {
    // Hidden: every card would read as no height at all.
    if (this.clientHeight === 0) return
    const height = this._viewHeight()
    const { from, to } = this._range
    const drawn = [...this.children]
    // Each card from its top to the next one's, the last to the spacer.
    const keys = this._keysOf(this.items)
    let y = drawn[1].getBoundingClientRect().top
    for (let i = from; i < to; i++) {
      const next = drawn[i - from + 2].getBoundingClientRect().top
      const was = this._heights.get(keys[i])
      if (was !== next - y) {
        this._total += next - y - (was ?? 0)
        this._heights.set(keys[i], next - y)
        this._version++
      }
      y = next
    }
    const tops = this._topsOf(this.items)
    drawn[0].style.height = `${tops[from]}px`
    drawn.at(-1).style.height = `${tops[this.items.length] - tops[to]}px`
    const target = this._goal ? nearestTop(tops, this._goal.index, this._goal.from, height) : this._heldTop(tops)
    if (target !== null && Math.abs(this.scrollTop - target) >= 1) this.scrollTop = target
    // Cards shorter than guessed can leave the view's edge undrawn.
    if (this._covers() || ++this._passes >= MAX_PASSES) this._passes = 0
    else this.requestUpdate()
  }
}

customElements.define('kanban-rail', KanbanRail)
