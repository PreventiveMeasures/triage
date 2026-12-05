// The links file: JSON naming findings that are the same finding, reported
// twice, as one array per link: `[["a", "b"], ["c", "d", "e"]]`. Entries may
// also be `{"id": "a"}` objects (extra fields ignored). Not a report: it only
// names ids of findings in reports the reader already holds.

import { isLinkableFindingId } from './finding-link.js'

// Filed in the counts cache's `source` slot, beside report producers.
export const LINKS_KIND = 'links'

function entryId(entry) {
  if (typeof entry === 'string') return entry.length > 0 ? entry : null
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
  const { id } = entry
  return typeof id === 'string' && id.length > 0 ? id : null
}

// `{ groups, skipped }` (`skipped` counts unlinkable ids), or null when not
// a links file. Recognition is strict, as it runs on every dropped file
// first; `[]` is refused as not distinctive. Links left naming fewer than
// two findings are dropped.
export function parseLinkedFindings(content) {
  // A report opens with `{`, so it is turned away without a JSON parse.
  if (typeof content === 'string' && !/^\s*\[/u.test(content)) return null
  let data
  try { data = JSON.parse(content) } catch { return null }
  if (!Array.isArray(data) || data.length === 0) return null
  const groups = []
  let skipped = 0
  for (const raw of data) {
    if (!Array.isArray(raw)) return null
    const ids = new Set()
    for (const entry of raw) {
      const id = entryId(entry)
      if (id === null) return null
      if (isLinkableFindingId(id)) ids.add(id)
      else skipped++
    }
    if (ids.size > 1) groups.push([...ids])
  }
  return { groups, skipped }
}

// Distinct findings the links name.
export function countLinkedIds(groups) {
  const ids = new Set()
  for (const group of groups) for (const id of group) ids.add(id)
  return ids.size
}

// Fold links into `index` (`Map<id, Set<id>>`). A union, not a transitive
// closure: a↔b and b↔c never claim a↔c.
export function collectDuplicates(groups, index) {
  for (const group of groups) {
    for (const id of group) {
      let set = index.get(id)
      if (!set) index.set(id, set = new Set())
      for (const other of group) if (other !== id) set.add(other)
    }
  }
  return index
}
