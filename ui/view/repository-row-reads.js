// What a team's Repositories tab reads per repository path, shared by its rows. A few reads at
// once: a team may link many repositories, and each read may ask GitHub.
import { LitElement } from 'lit'
import { sessionKept } from './activity-reads.js'

const KEEP_MS = 2 * 60_000
const RETRY_MS = 60_000
const READ_AT_ONCE = 4

// Values are undefined till first told and null for none (an empty repository, or one no longer readable).
const held = new Map()
// A `later` kind's reads wait for every other's: the sparkline matters less than the commit.
const waiting = { soon: [], later: [] }
const listeners = new Set()
let inFlight = 0
const sessionHeld = sessionKept(held)
const changed = () => { for (const notify of listeners) notify() }
const next = () => { (waiting.soon.shift() ?? waiting.later.shift())?.() }

function queued(ask, live, later) {
  return new Promise((resolve, reject) => {
    const run = () => {
      if (!live()) { reject(new DOMException('No longer shown', 'AbortError')); next(); return }
      inFlight++
      ask().then(resolve, reject).finally(() => {
        inFlight--
        next()
      })
    }
    const start = () => {
      if (inFlight < READ_AT_ONCE && waiting.soon.length === 0 && (!later || waiting.later.length === 0)) run()
      else waiting[later ? 'later' : 'soon'].push(run)
    }
    // A task later: each row renders in its own microtask, and every row's commit read must queue first.
    if (later) setTimeout(start, 0)
    else start()
  })
}

async function read(data, key, entry, kind, repoId, path) {
  const live = () => data.get(key) === entry
  entry.reading = true
  let again = KEEP_MS
  try {
    if (entry.value === undefined) {
      const kept = await queued(() => kind.fetch(repoId, path), live, kind.later)
      if (!live()) return
      entry.value = kind.valueOf(kept)
      changed()
      if (!kept.kept) return
    }
    const latest = await queued(() => kind.fetch(repoId, path, { fresh: true }), live, kind.later)
    if (live()) entry.value = kind.valueOf(latest)
  } catch (err) {
    if (!live() || err?.name === 'AbortError') return
    // Refused means the repository or the reader's access to it is gone; another failure leaves what shows.
    if (err?.status === 403 || err?.status === 404 || entry.value === undefined) entry.value = null
    again = RETRY_MS
  } finally {
    if (live()) {
      entry.reading = false
      entry.until = Date.now() + again
      changed()
    }
  }
}

// `kind`: { name, fetch, valueOf(answer), seed(told), later }. A `told` value never replaces one
// held: the catalog's can be older than what this page read.
function heldRead(kind, repoId, path, told) {
  const data = sessionHeld()
  const key = `${kind.name}\0${repoId}\0${path}`
  let entry = data.get(key)
  if (!entry) data.set(key, entry = { value: undefined, until: 0, reading: false })
  if (entry.value === undefined && Object.hasOwn(told, path)) entry.value = told[path] === null ? null : kind.seed(told[path])
  if (!entry.reading && entry.until <= Date.now()) void read(data, key, entry, kind, repoId, path)
  return entry.value
}

// `heldRead` of each of a repository's paths, all of it where none are named.
export const heldReads = (kind, repoId, paths, told = {}) => (paths.length > 0 ? paths : ['']).map(path => heldRead(kind, repoId, path, told))

// A row's element drawn from these reads, again as each is told.
export class RowReadsElement extends LitElement {
  static properties = { repoId: { attribute: false }, paths: { attribute: false }, told: { attribute: false } }

  createRenderRoot() { return this }

  constructor() {
    super()
    this.paths = []
    this.told = {}
    this._changed = () => this.requestUpdate()
  }

  connectedCallback() {
    super.connectedCallback()
    listeners.add(this._changed)
  }

  disconnectedCallback() {
    super.disconnectedCallback()
    listeners.delete(this._changed)
  }
}
