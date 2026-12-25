// How views keep what they ask the server: the last few answers kept, and a
// failure that may pass asked again a while after.

export const retryable = status => !(status >= 400 && status < 500 && status !== 429)

// Twice as long after each failure in a row, up to five minutes.
export const retryWait = tries => Math.min(5_000 * 2 ** tries, 5 * 60_000)

// `fn` called after `ms`, holding no Node process open.
export const later = (ms, fn) => setTimeout(fn, ms)?.unref?.()

export const failureOf = err => ({ status: 'error', message: err?.message ?? String(err), retry: retryable(err?.status) })

// A request aborted as the session changed, asked again on its view's next render.
export const aborted = err => err?.name === 'AbortError'

// Whether `err` is that, `map`'s `entry` for `key` then dropped so a later view asks again.
export function droppedAborted(err, map, key, entry) {
  if (!aborted(err)) return false
  if (map.get(key) === entry) map.delete(key)
  return true
}

// `map`'s entries past `kept`, the least recent `done` ones dropped.
export function evict(map, kept, done) {
  for (const [key, value] of map) {
    if (map.size <= kept) break
    if (done(value)) map.delete(key)
  }
}

// `map`'s entry for `key` moved to most recent, made anew where `stale(was)`.
export function touch(map, key, kept, done, make, stale = was => !was) {
  let entry = map.get(key)
  map.delete(key)
  if (stale(entry)) entry = make(entry)
  map.set(key, entry)
  evict(map, kept, done)
  return entry
}

// At most `max` works running at once, the rest waiting in order.
export function limiter(max) {
  let running = 0
  const turns = []
  return async work => {
    if (running < max) running++
    else await new Promise(resolve => { turns.push(resolve) })
    try { return await work() }
    finally {
      const next = turns.shift()
      if (next) next()
      else running--
    }
  }
}

// Tells views of what came, each once, `ms` after the first of a burst.
export function teller(ms) {
  const told = new Set()
  return notify => {
    if (!notify) return
    if (told.size === 0) {
      setTimeout(() => {
        const views = [...told]
        told.clear()
        for (const view of views) view()
      }, ms)
    }
    told.add(notify)
  }
}

// Failures in a row by key: one that may pass (`retry`) is `drop`ped once due
// and its view (`notify()`) told to ask again; success or a final failure resets.
export function retrier() {
  const failures = new Map()
  return (key, retry, drop, notify) => {
    if (!retry) {
      failures.delete(key)
      return
    }
    const tries = failures.get(key) ?? 0
    failures.set(key, tries + 1)
    later(retryWait(tries), () => { if (drop()) notify()?.() })
  }
}

export const KEEP_MS = 2 * 60_000
const RETRY_MS = 30_000

// A session's answers by key, held for that session and role alone, as are the
// `opened` keys. `ask` reads again past KEEP_MS (RETRY_MS after a failure),
// showing what it held meanwhile; `changed` is told as an answer comes or one is toggled.
export function heldAnswers(state) {
  let keptFor = null
  const answers = {
    held: new Map(),
    opened: new Set(),
    changed: () => {},
    current() {
      const session = state.managedSession ? `${state.managedSession.id}\0${state.managedSession.role}` : null
      if (session !== keptFor) {
        answers.held.clear()
        answers.opened.clear()
        keptFor = session
      }
      return answers.held
    },
    // `next` (none for null) replaces `was`, unless something else has since.
    settle(key, was, next) {
      if (answers.held.get(key) !== was) return
      if (next) answers.held.set(key, next)
      else answers.held.delete(key)
      answers.changed()
    },
    ask(key, fetch, read, { fresh = entry => Date.now() < entry.until, refresh = {} } = {}) {
      const held = answers.current()
      const entry = held.get(key)
      if (entry && fresh(entry)) return entry
      const loading = entry?.status === 'ready' ? { ...entry, until: Number.POSITIVE_INFINITY, ...refresh } : { status: 'loading', until: Number.POSITIVE_INFINITY }
      held.set(key, loading)
      fetch().then(answer => ({ status: 'ready', until: Date.now() + KEEP_MS, ...read(answer) }))
        .catch(err => aborted(err) ? null : { status: 'error', until: Date.now() + RETRY_MS, error: err?.message || 'It couldn’t be read.' })
        .then(next => answers.settle(key, loading, next))
      return loading
    },
    toggle(key) {
      if (answers.opened.has(key)) answers.opened.delete(key)
      else answers.opened.add(key)
      answers.changed()
    },
  }
  return answers
}
