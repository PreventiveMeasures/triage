// How the code viewer's repository views read and show what they read: kept for
// the session that read it, lists read a page at a time.
import { html, nothing } from 'lit'
import { state } from '#client/index.js'
import { heldRead } from './held-read.js'
import { openRepositoryItemDialog } from './lazy-dialogs.js'
import { unwatchNearViewport, watchNearViewport } from './lazy-render.js'

// How long a read is kept, and how long after one failed it is read again.
export const KEEP_MS = 5 * 60_000
export const RETRY_MS = 30_000

export const number = value => value.toLocaleString('en-US')

// The session, and its role, a read is kept for.
export const sessionOf = () => state.managedSession ? `${state.managedSession.id}\0${state.managedSession.role}` : null

// Each of `collections` is emptied as another session asks for them; returns the first.
export function sessionKept(...collections) {
  let keptFor = null
  return () => {
    const session = sessionOf()
    if (session !== keptFor) {
      for (const collection of collections) collection.clear()
      keptFor = session
    }
    return collections[0]
  }
}

// None for an abort.
export const failedRead = (err, message) => err?.name === 'AbortError' ? null
  : { status: 'error', until: Date.now() + RETRY_MS, error: err?.message || message }

// Kept KEEP_MS; a failure is read again RETRY_MS after.
export const keptRead = (data, key, ask, { ready, message, failed = err => failedRead(err, message), settled, repaint }) => heldRead(data, key, ask, {
  ready: answer => ({ status: 'ready', until: Date.now() + KEEP_MS, ...ready(answer) }), failed, settled, retryMs: RETRY_MS, repaint,
})

// A list read a page at a time: the first by `first`, the next (`more`) by
// `next(entry.after)`, added by `merge` while it is still the one held.
export function pagedRead(kept, key, { first, next, ready, merge, message, repaint }) {
  const entry = keptRead(kept(), key, first, { ready: answer => ready({ ...answer, loadingMore: false, moreError: null }), message, repaint })
  return { key, entry, more: () => readMore(entry, { held: () => kept().get(key) === entry, ask: () => next(entry.after), error: 'More could not be read.', repaint,
    merge: answer => {
      entry.more = answer.more
      entry.after = answer.after
      merge(entry, answer)
    } }) }
}

export function withNew(list, more, key) {
  const held = new Set(list.map(key))
  return [...list, ...more.filter(item => !held.has(key(item)))]
}

// Those of `items` whose words hold every one of `filter`'s, in any case.
export function filtered(items, filter, words) {
  const wanted = filter.trim().toLowerCase().split(/\s+/u).filter(Boolean)
  return wanted.length === 0 ? items : items.filter(item => {
    const text = words(item).join('\n').toLowerCase()
    return wanted.every(word => text.includes(word))
  })
}

// A modifier key would open the tile's link in a new tab or window instead.
export const plainClick = event => event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey

// A subclass of `Base` whose connected elements are `shown`, all drawn again by
// `repaint`. `repo` is the repository's full name, once known.
export function shownElements(Base) {
  const shown = new Set()
  const repaint = () => { for (const element of shown) element.requestUpdate() }
  class Shown extends Base {
    static properties = { repository: { attribute: false }, repo: { attribute: false } }

    createRenderRoot() { return this }

    constructor() {
      super()
      this.repository = null
      this.repo = null
    }

    connectedCallback() {
      super.connectedCallback()
      shown.add(this)
    }

    disconnectedCallback() {
      super.disconnectedCallback()
      shown.delete(this)
      if (this._moreButton) unwatchNearViewport(this._moreButton)
      this._moreButton = null
    }

    // The next page read as its button nears the viewport, as though clicked; not after
    // one failed, which waits for a click. Call after every update, so nearness is current.
    watchMore(reads) {
      const button = this.querySelector('.history-more > button')
      if (this._moreButton && this._moreButton !== button) unwatchNearViewport(this._moreButton)
      this._moreButton = button
      if (!button) return
      watchNearViewport(button, near => {
        if (near && button === this._moreButton && button.isConnected && !button.disabled && !button.parentElement.querySelector('[role=alert]') && reads()) button.click()
      })
    }

    openPopup(event, target) {
      if (!plainClick(event)) return false
      event.preventDefault()
      openRepositoryItemDialog({ repository: { ...this.repository, repo: this.repo ?? this.repository.repo }, target })
      return true
    }
  }
  return { Shown, shown, repaint }
}

// Kept while it reads, however long it was held already. A failure but an abort's
// is said (`moreError`) for a click to read on.
export function readMore(entry, { held, ask, merge, error, repaint }) {
  if (entry.loadingMore || !entry.more) return
  entry.loadingMore = true
  entry.moreError = null
  entry.until = Date.now() + KEEP_MS
  repaint()
  ask().then(answer => {
    if (!held()) return null
    merge(answer)
    entry.until = Date.now() + KEEP_MS
    return null
  }, err => {
    if (err?.name !== 'AbortError') entry.moreError = err?.message || error
    return null
  }).finally(() => {
    entry.loadingMore = false
    repaint()
  })
}

// `click(value)` gives a button's click handler; `spaced` puts a space between the first two.
export const modeButtons = (label, options, picked, click, { kindOf = () => nothing, spaced = false } = {}) => html`<div class="history-modes" role="group" aria-label=${label}>${
  options.map(([value, content], at) => html`${spaced && at === 1 ? ' ' : nothing}<button type="button" class=${kindOf(value)} aria-pressed=${String(value === picked)} @click=${click(value)}>${content}</button>`)}</div>`

export const moreButton = (entry, more, label, kind = 'history-more') => entry.more || entry.moreError ? html`<div class=${kind}>
    ${entry.moreError ? html`<span role="alert">${entry.moreError}</span>` : nothing}
    <button type="button" ?disabled=${entry.loadingMore} @click=${more}>${entry.loadingMore ? 'Reading…' : label}</button>
  </div>` : nothing

export const readingBody = (entry, reading, retry) => entry.status === 'error'
  ? html`<div class="bundles-slide-placeholder is-error"><p role="alert">${entry.error}</p>
    <button type="button" @click=${retry}>Retry</button></div>`
  : html`<div class="bundles-slide-placeholder" role="status">${reading}</div>`
