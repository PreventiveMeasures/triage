import { isManagedUiMode } from './state.ts'
import { managedWorkspace } from './managed/workspace.js'
// OPFS-wide index of links files, behind the Links view and the finding
// card's "Duplicates:" row. Links files are few and tiny, so the id index is
// rebuilt whenever they change rather than pruned. A file's cached kind is
// only a scheduling hint: every file's bytes are verified once per page load.

import { LINKS_KIND, collectDuplicates, countLinkedIds, parseLinkedFindings } from './linked-findings.js'
import { listFiles, onFileMutated, readFile } from './storage.js'
import { analyzeContent, getKind, setCount } from './counts.js'

// name → `{ groups, skipped }` for links files, or null for any other file
// already read (so the walk doesn't re-read every report).
const byFile = new Map()
// finding id → Set of the ids it is linked to, derived from `byFile`.
let byId = new Map()

// Per-name write generation: a read that a save overtook must not be filed,
// as the re-walk would then skip the name.
const fileGen = new Map()

const listeners = new Set()
let activeRun = null
let knownRun = null
let mutationEpoch = 0
// Set when a file changes mid-walk, so the walk runs again.
let needsRescan = false
// True only once a complete walk has verified every listed file's bytes: an
// empty index is no proof that there are no links.
let ready = false

export function isLinkedFindingsIndexReady() { return isManagedUiMode() || ready }

export function subscribeToLinkedFindings(callback) {
  listeners.add(callback)
  return () => listeners.delete(callback)
}

function notify() {
  for (const cb of listeners) {
    try { cb() } catch (err) { console.warn('linked-findings listener:', err) }
  }
}

function reindex() {
  const next = new Map()
  for (const parsed of byFile.values()) {
    if (parsed) collectDuplicates(parsed.groups, next)
  }
  byId = next
}

// `[{ name, groups, skipped }]`; the arrays are the index's own.
export function linkFiles() {
  if (isManagedUiMode()) return managedWorkspace()?.links ?? []
  const out = []
  for (const [name, parsed] of byFile) {
    if (parsed) out.push({ name, groups: parsed.groups, skipped: parsed.skipped })
  }
  // By name: an overwritten file is re-inserted at the Map's end.
  return out.toSorted((a, b) => a.name.localeCompare(b.name))
}

export function hasLinkedFindings() {
  if (isManagedUiMode()) return Boolean(managedWorkspace()?.duplicates.size)
  return byId.size > 0
}

// Every id `id` has been linked to, across all links files.
export function duplicatesOf(id) {
  if (isManagedUiMode()) return [...managedWorkspace()?.duplicates.get(id) ?? []]
  return [...byId.get(id) ?? []]
}

// Classifies a name by its current bytes. A read failure records nothing,
// so a transient error isn't memoised as "not a links file".
async function indexOne(name) {
  if (byFile.has(name)) return false
  const gen = fileGen.get(name) ?? 0
  let content
  try { content = await readFile(name, { keep: false }) } catch { return false }
  if (content == null) return false
  // Overtaken by a save or delete: leave it unclassified for another pass.
  if ((fileGen.get(name) ?? 0) !== gen) { needsRescan = true; return false }
  const parsed = parseLinkedFindings(content)
  byFile.set(name, parsed)
  // Repair a stale cached kind for the sidebar.
  if (parsed && getKind(name) !== LINKS_KIND) setCount(name, countLinkedIds(parsed.groups), LINKS_KIND)
  else if (!parsed && getKind(name) === LINKS_KIND) {
    const { count, source } = analyzeContent(content)
    setCount(name, count, source)
  }
  return parsed !== null
}

// Indexes the files cached as links first, for the initial findings paint.
// Doesn't mark the index ready: stale classifications may hide more links.
// Resolves to the file listing.
export function ensureKnownLinkedFindingsIndexed() {
  if (isManagedUiMode()) return Promise.resolve()
  if (knownRun) return knownRun
  knownRun = (async () => {
    try {
      let names, started
      do {
        started = mutationEpoch
        names = await listFiles()
        if (ready && names.some((name) => !byFile.has(name))) {
          ready = false
          notify()
        }
        const known = names.filter((name) => getKind(name) === LINKS_KIND)
        const added = await Promise.all(known.map((name) => indexOne(name)))
        if (added.some(Boolean)) { reindex(); notify() }
      } while (started !== mutationEpoch)
      return names
    } catch (err) {
      if (ready) { ready = false; notify() }
      throw err
    } finally {
      knownRun = null
    }
  })()
  return knownRun
}

// Concurrent callers share the in-flight walk; already-classified files
// aren't re-read.
export function ensureLinkedFindingsIndexed() {
  if (isManagedUiMode()) return Promise.resolve()
  if (activeRun) return activeRun
  activeRun = (async () => {
    try {
      do {
        needsRescan = false
        const names = await ensureKnownLinkedFindingsIndexed()
        let added = false
        for (const name of names) {
          if (await indexOne(name)) added = true
        }
        const nextReady = !needsRescan && names.every((name) => byFile.has(name))
        const readinessChanged = ready !== nextReady
        ready = nextReady
        if (added) reindex()
        if (added || readinessChanged) notify()
      } while (needsRescan)
    } catch (err) {
      if (ready) { ready = false; notify() }
      throw err
    } finally {
      activeRun = null
    }
  })()
  return activeRun
}

// Reindexed at once, so a deleted links file's duplicates stop being claimed
// before the next walk.
onFileMutated((name) => {
  const wasReady = ready
  ready = false
  mutationEpoch++
  fileGen.set(name, (fileGen.get(name) ?? 0) + 1)
  needsRescan = true
  const wasLinks = byFile.get(name) != null
  byFile.delete(name)
  if (wasLinks) reindex()
  if (wasLinks || wasReady) notify()
})
