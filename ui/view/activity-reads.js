// How the code viewer's repository views read and show what they read: kept for
// the session that read it, lists read a page at a time.
import { html, nothing } from 'lit'
import { state } from '#client/index.js'
import { heldRead } from './held-read.js'
import { SeededElement } from './initially.js'
import { openRepositoryItemDialog } from './lazy-dialogs.js'
import { unwatchNearViewport, watchNearViewport } from './lazy-render.js'

// How long a read is kept, and how long after one failed it is read again.
export const KEEP_MS = 5 * 60_000
export const RETRY_MS = 30_000
// How long heldAnswers keeps an answer.
export const ANSWER_MS = 2 * 60_000
// How soon an answer the server says it is reading again behind it (`stale`)
// is asked for again: at once, the server waiting a while for what is new;
// where still so, STALE_MS after, twice as long after each, as many times as
// STALE_TRIES (a minute or so), then as any held.
export const STALE_MS = 1000
export const STALE_TRIES = 6
// How long before its reader comes to a view what it shows was read for it to
// be asked for again.
const RENEW_MS = 30_000
// How long since an answer was read is worth telling, while a later one is.
const STALE_TOLD_MS = 60 * 60_000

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

// A session's answers by key, held for that session and role alone, as are the
// `opened` keys. `ask` reads again past ANSWER_MS (RETRY_MS after a failure),
// showing what it held meanwhile; `changed` is told as an answer comes or one is toggled.
export function heldAnswers() {
  const held = new Map(), opened = new Set()
  const answers = {
    held, opened,
    changed: () => {},
    current: sessionKept(held, opened),
    // `next` (none for null) replaces `was`, unless something else has since.
    settle(key, was, next) {
      if (held.get(key) !== was) return
      if (next) held.set(key, next)
      else held.delete(key)
      answers.changed()
    },
    ask(key, fetch, read, { fresh = entry => Date.now() < entry.until } = {}) {
      const entry = answers.current().get(key)
      if (entry && fresh(entry)) return entry
      const loading = entry?.status === 'ready' ? { ...entry, until: Number.POSITIVE_INFINITY } : { status: 'loading', until: Number.POSITIVE_INFINITY }
      held.set(key, loading)
      fetch().then(answer => ({ status: 'ready', until: Date.now() + ANSWER_MS, ...read(answer) }))
        .catch(err => failedRead(err, 'It couldn’t be read.'))
        .then(next => answers.settle(key, loading, next))
      return loading
    },
    toggle(key) {
      if (opened.has(key)) opened.delete(key)
      else opened.add(key)
      answers.changed()
    },
  }
  return answers
}

// An answer's `stale`: when the server read what it answered from days ago,
// say, and is reading again; null, one as it is now.
export const staleOf = answer => Number.isSafeInteger(answer?.stale) ? answer.stale : null

// Marks `entry` by its answer's `stale`, to be asked for again soon where it is
// (as it is drawn next, `repaint` drawing it then): at once, or after as many
// tries as `held`, what showed before it, had. `further`: it tells more than that did.
export function askedAgain(entry, stale, held, repaint, further = false) {
  const tries = stale === null || !held?.updating ? 0 : further ? 1 : held.tries
  const again = stale !== null && tries <= STALE_TRIES
  const wait = again ? tries === 0 ? 0 : STALE_MS * 2 ** (tries - 1) : KEEP_MS
  // A little past it, for a timer a moment early to find it due.
  if (again && wait > 0) setTimeout(repaint, wait + 20)
  return Object.assign(entry, { stale, updating: again, tries: again ? tries + 1 : 0, until: Date.now() + wait })
}

// What `held` is asked for with, by the elements showing it (shownElements
// `showing`): one asked for again, for the server to wait for what is new, let
// go of as the last of them goes. One that landed `renewMs` before its reader
// came to it is, as one told stale since it landed, or since before where it
// was told so: once each time, while its page is looked at and no more of it
// is being read.
export function askedWith(held, showing, renewMs = RENEW_MS) {
  if (held?.status === 'ready' && showing.since - held.landed >= renewMs && held.renewedFor !== showing.since && !globalThis.document?.hidden
    && !held.updating && !held.loadingMore && !held.refreshing && !held.asking) {
    Object.assign(held, { renewedFor: showing.since, until: 0, stale: held.stale ?? held.landed, updating: true, tries: 1 })
  }
  return held?.updating ? { again: true, signal: showing.signal } : {}
}

// Kept KEEP_MS, or till asked again (askedAgain, askedWith); a failure is read
// again RETRY_MS after, or as one still stale is. `ask` is given what to ask
// with. `renew(held, answer)` makes one shown already what it is now, so pages
// read past its first stay.
export function keptRead(data, key, ask, { ready, renew = null, message, failed = err => failedRead(err, message), settled, repaint, showing, renewMs }) {
  const asked = askedWith(data.get(key), showing, renewMs)
  return heldRead(data, key, () => ask(asked), {
    ready: (answer, held) => askedAgain(Object.assign(held && renew ? renew(held, answer) : { status: 'ready', ...ready(answer), renewedFor: held?.renewedFor }, { landed: Date.now() }),
      staleOf(answer), held, repaint),
    failed, settled, retryMs: RETRY_MS, renews: renew !== null, repaint,
    ...asked.again ? { retry: shown => askedAgain(shown, shown.stale, shown, repaint) } : {},
  })
}

// What a view says of an answer read a while ago (`stale`): that it is being
// read again (`updating`), or, once that is given up on, when it was; null for
// one read lately.
export function staleText(stale, updating) {
  if (stale === null || stale === undefined || Date.now() - stale < STALE_TOLD_MS) return null
  return updating ? 'Updating…' : `As of ${new Date(stale).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}`
}
export function staleNote({ stale, updating }) {
  const text = staleText(stale, updating)
  return text ? html`<span class="activity-updating" role="status">${text}</span>` : nothing
}

// A list read a page at a time: the first by `first`, the next (`more`) by
// `next(entry.after)`, added by `merge` while it is still the one held, and
// goes on from there. The first read again (`renew`) keeps the pages read past
// it, where it reaches them; the second, read `renewMs` before, is then asked
// for again too, `renewNext(entry, first, answer)` making it what it is now.
export function pagedRead(kept, key, { first, next, ready, renew, renewNext, merge, message, repaint, showing, renewMs = RENEW_MS }) {
  const again = (held, answer) => {
    const shown = Object.assign(renew(held, answer), { first: answer })
    if (answer.stale === null && shown.paged && Date.now() - shown.nextLanded >= renewMs) {
      next(answer.after, { again: true, signal: showing.signal }).then(told => {
        if (kept().get(key) === shown && shown.first === answer) renewNext(shown, answer, told)
        return null
      }, () => null).finally(repaint)
    }
    return shown
  }
  showing.shows(key)
  const entry = keptRead(kept(), key, first, { ready: answer => ready({ ...answer, loadingMore: false, moreError: null }), renew: again, message, repaint, showing, renewMs })
  const more = () => {
    const { after } = entry
    readMore(entry, { held: () => kept().get(key) === entry && entry.after === after, ask: () => next(after), error: 'More could not be read.', repaint,
      merge: answer => {
        entry.more = answer.more
        entry.after = answer.after
        if (!entry.paged) Object.assign(entry, { paged: true, nextLanded: Date.now() })
        merge(entry, answer)
      } })
  }
  return { key, entry, more }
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
// `repaint`. `showing` holds a `signal` aborted as the last of them goes, and
// `since`, when their reader last came to what they show, which they name as
// they are drawn (`shows(key)`): as it opened, or its page was looked at again,
// all then drawn again. One added to `shown` by hand goes by `leaves`. `repo`
// is the repository's full name, once known.
export function shownElements(Base = SeededElement) {
  const shown = new Set()
  const repaint = () => { for (const element of shown) element.requestUpdate() }
  let leaving = new AbortController()
  const showing = { signal: leaving.signal, key: null, since: 0,
    shows(key) { if (key !== showing.key) Object.assign(showing, { key, since: Date.now() }) } }
  globalThis.document?.addEventListener('visibilitychange', () => {
    if (globalThis.document.hidden || showing.key === null) return
    showing.since = Date.now()
    repaint()
  })
  const leaves = element => {
    shown.delete(element)
    if (shown.size > 0) return
    leaving.abort()
    leaving = new AbortController()
    Object.assign(showing, { signal: leaving.signal, key: null })
  }
  class Shown extends Base {
    static properties = { repository: { attribute: false, initial: null }, repo: { attribute: false, initial: null } }

    createRenderRoot() { return this }

    connectedCallback() {
      super.connectedCallback()
      shown.add(this)
    }

    disconnectedCallback() {
      super.disconnectedCallback()
      leaves(this)
      if (this._end) unwatchNearViewport(this._end)
      this._end = null
    }

    // What has the focus and is moved, as a tile updated since is to the top, loses
    // it to the page: given back.
    update(changed) {
      const focused = globalThis.document?.activeElement
      super.update(changed)
      if (focused && focused !== globalThis.document.activeElement && this.contains(focused)) focused.focus({ preventScroll: true })
    }

    // `nears()` as `end`, the list's last element, nears the viewport; none where null.
    // Call after every update, so nearness is current.
    watchEnd(end, nears) {
      if (this._end && this._end !== end) unwatchNearViewport(this._end)
      this._end = end
      if (end) watchNearViewport(end, near => { if (near && end === this._end && end.isConnected) nears() })
    }

    // The next page read as its button nears the viewport, as though clicked; not after
    // one failed, which waits for a click.
    watchMore(reads) {
      const button = this.querySelector('.history-more > button')
      this.watchEnd(button, () => { if (!button.disabled && !button.parentElement.querySelector('[role=alert]') && reads()) button.click() })
    }

    openPopup(event, target) {
      if (!plainClick(event)) return false
      event.preventDefault()
      openRepositoryItemDialog({ repository: { ...this.repository, repo: this.repo ?? this.repository.repo }, target })
      return true
    }
  }
  return { Shown, shown, leaves, repaint, showing }
}

// Kept while it reads, however long it was held already; one to be asked for
// again soon (askedAgain) is, as it was due, once the page settles, or as a read
// again that settled meanwhile says. A failure but an abort's is said
// (`moreError`) for a click to read on, while the page is still wanted.
export function readMore(entry, { held, ask, merge, error, repaint }) {
  if (entry.loadingMore || !entry.more) return
  const due = entry.until
  entry.loadingMore = true
  entry.moreError = null
  const kept = Date.now() + KEEP_MS
  entry.until = kept
  repaint()
  ask().then(answer => {
    if (held()) merge(answer)
    return null
  }, err => {
    if (err?.name !== 'AbortError' && held()) entry.moreError = err?.message || error
    return null
  }).finally(() => {
    entry.loadingMore = false
    if (entry.updating && entry.until === kept) entry.until = due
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
