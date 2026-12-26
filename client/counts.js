// Cached per-file finding count and source kind for the sidebar, which
// can't afford to parse reports on every render. One JSON blob, versioned by
// a reserved `__v` key; each entry is `{ count, source }`.
import { readFile } from './storage.js'
import { analyzeReport } from '@preventive/report'
import { LINKS_KIND, countLinkedIds, parseLinkedFindings } from './linked-findings.js'
import { getItem as getSecureItem, mutate as mutateSecureItem, onAfterHydrate } from './secure-storage.js'

const COUNTS_KEY = 'deepview.fileCounts'

// Bump only when existing entries can be wrong (cached entries are never
// re-analyzed otherwise): a bump discards every entry and re-parses every
// stored report. Keep it monotonic; drop old markers from the accepted set.
const COUNTS_VERSION = 4
// v3 → v4 changed which files are recognised, not what an entry means.
const COMPATIBLE_VERSIONS = new Set([3, COUNTS_VERSION])

function parse(raw) {
  let data
  try { data = JSON.parse(raw || '{}') } catch { data = {} }
  if (COMPATIBLE_VERSIONS.has(data?.__v)) data.__v = COUNTS_VERSION
  else data = { __v: COUNTS_VERSION }
  return data
}

// Filenames are sensitive metadata, hence secure storage (hydrated at boot).
// Parsed again once it reads what a sibling tab stored.
let cache = null
onAfterHydrate(() => { cache = null })
// This tab's changes until they are stored: name → { entry }, with an
// `undefined` entry for a count removed.
const unsaved = new Map()
function applyUnsaved(data) {
  for (const [name, { entry }] of unsaved) {
    if (entry === undefined) delete data[name]
    else data[name] = entry
  }
  return data
}
function load() {
  cache ??= applyUnsaved(parse(getSecureItem(COUNTS_KEY)))
  return cache
}
// Only the changes are stored, over what sibling tabs wrote. One made during a
// write, or that failed to be stored, goes with the next.
let persistQueued = false
async function persist(name, entry) {
  unsaved.set(name, { entry })
  applyUnsaved(load())
  if (persistQueued) return
  persistQueued = true
  try {
    let saving
    await mutateSecureItem(COUNTS_KEY, (raw) => {
      persistQueued = false
      saving = [...unsaved]
      return JSON.stringify(applyUnsaved(parse(raw)))
    })
    for (const [saved, change] of saving) if (unsaved.get(saved) === change) unsaved.delete(saved)
  } catch (err) {
    persistQueued = false
    console.warn('counts persist:', err)
  }
}

// Legacy entries are bare counts, with the source unknown.
function entryOf(name) {
  if (name === '__v') return undefined
  const v = load()[name]
  if (v === undefined) return undefined
  if (typeof v === 'number') return { count: v }
  return v
}

export function getCount(name) {
  return entryOf(name)?.count
}

// The kind marker (e.g. 'deepsec', 'links'); `null` for a report analyzed as
// naming no producer; `undefined` for a file never analyzed.
export function getKind(name) {
  return entryOf(name)?.source
}

// An `undefined` source (a native dump) is stored as null: analyzed, no producer.
export function setCount(name, count, source) {
  persist(name, { count, source: source ?? null })
}

export function removeCount(name) {
  persist(name, undefined)
}

// A links file is not a report: it is counted in linked findings (as the
// Links view leads with) under the `links` kind. Reports count entries, not
// flattened group members.
export function analyzeContent(content) {
  const links = parseLinkedFindings(content)
  if (links) {
    return { count: countLinkedIds(links.groups), source: LINKS_KIND, recognized: true }
  }
  return analyzeReport(content)
}

// Fills the cache for names not yet known, calling `onUpdate(name, count)`
// as each lands. One walk at a time: re-entrant calls add their names (and
// their own onUpdate, for just those names) to the active walk.
let activeRun = null
let activePending = null      // Set<name> queued during the current run
let activeCallbacks = null    // Array<{ names: Set<name>, onUpdate }>

function fireCallbacksFor(name, count) {
  for (const { names: nset, onUpdate } of activeCallbacks) {
    if (!nset.has(name)) continue
    try { onUpdate(name, count) } catch (err) { console.warn('ensureCounts onUpdate:', err) }
  }
}

export function ensureCounts(names, onUpdate) {
  if (activeRun) {
    if (onUpdate) activeCallbacks.push({ names: new Set(names), onUpdate })
    for (const n of names) activePending.add(n)
    return activeRun
  }
  activePending = new Set(names)
  activeCallbacks = onUpdate ? [{ names: new Set(names), onUpdate }] : []
  activeRun = (async () => {
    // Yield so `activeRun` is assigned before a fully-cached walk reaches its
    // `finally`; otherwise it would stay set to a finished run.
    await Promise.resolve()
    try {
      // Drained rather than iterated: re-entrant calls add names mid-walk.
      while (activePending.size > 0) {
        const n = activePending.values().next().value
        activePending.delete(n)
        if (entryOf(n) !== undefined) continue
        try {
          const content = await readFile(n, { keep: false })
          // A concurrent setCount (an ingest) may have landed during the read.
          if (entryOf(n) !== undefined) continue
          const { count, source } = analyzeContent(content)
          persist(n, source ? { count, source } : { count })
          fireCallbacksFor(n, count)
        } catch {
          // Leave missing — the sidebar omits the badge for unknown counts.
        }
      }
    } finally {
      activeRun = null
      activePending = null
      activeCallbacks = null
    }
  })()
  return activeRun
}
