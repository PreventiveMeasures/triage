// Per-file finding counts for the Files tab and the graph's data prep; not in
// `graph/`, as the main bundle assembles the prep before the lazy module loads.
import { html, nothing } from 'lit'
import { SEVERITIES, displayedSeverity } from './format.js'

// Paths carry `/` `.` `@`, none valid in an anchor id.
export function treeAnchor(file) {
  return 'tree-' + file.replaceAll(/[^\w-]+/gu, '_')
}

export const emptySeverityCounts = () => Object.fromEntries(SEVERITIES.map((s) => [s, 0]))

// file → { critical, high, … }, counting individual findings, not groups.
export function computeFindingCountsByFile(allGroups, mode) {
  const counts = new Map()
  for (const g of allGroups) {
    for (const f of g) {
      if (!counts.has(f.file)) counts.set(f.file, emptySeverityCounts())
      const c = counts.get(f.file)
      const sev = displayedSeverity(f, mode)
      if (c[sev] !== undefined) c[sev]++
    }
  }
  return counts
}

// The reports' trees as one file → { imports, size, … } map, null with none:
// imports unioned, the first report winning other fields (later ones fill a
// missing `size`). Cached by tree identity, as an ingested tree never changes.
let lastMerge = { trees: [], merged: null }
export function mergeReportsTree(reports) {
  const trees = reports.map((r) => r?.tree ?? null)
  if (trees.length === lastMerge.trees.length && trees.every((tree, i) => tree === lastMerge.trees[i])) return lastMerge.merged
  lastMerge = { trees, merged: mergeTrees(reports) }
  return lastMerge.merged
}

function mergeTrees(reports) {
  let merged = null
  for (const r of reports) {
    if (!r?.tree) continue
    if (!merged) merged = {}
    for (const file of Object.keys(r.tree)) {
      const entry = r.tree[file]
      if (!merged[file]) {
        merged[file] = { ...entry, imports: [...(entry.imports ?? [])] }
        continue
      }
      const seen = new Set(merged[file].imports)
      for (const imp of entry.imports ?? []) {
        if (!seen.has(imp)) { seen.add(imp); merged[file].imports.push(imp) }
      }
      if (merged[file].size == null && entry.size != null) merged[file].size = entry.size
    }
  }
  return merged
}

// Walks out from each finding-bearing file (most have none) to add its counts
// once to every importer, transitively; visit stamps avoid a Set per walk. In
// a cycle a file counts its own findings, reached again by a non-empty path.
export function computeTransitiveCounts(tree, ownCounts) {
  const files = Object.keys(tree)
  const index = new Map(files.map((file, i) => [file, i]))
  const sums = files.map(() => emptySeverityCounts())
  const importers = files.map(() => [])
  for (const [i, file] of files.entries()) {
    for (const target of tree[file].imports ?? []) {
      const to = index.get(target)
      if (to !== undefined) importers[to].push(i)
    }
  }
  const visited = new Uint32Array(files.length)
  let stamp = 0
  for (const [file, counts] of ownCounts) {
    const target = index.get(file)
    if (target === undefined || !counts) continue
    const values = SEVERITIES.map((severity) => [severity, counts[severity] ?? 0]).filter(([, value]) => value !== 0)
    if (values.length === 0) continue
    const currentStamp = ++stamp
    const stack = []
    const visit = (i) => {
      if (visited[i] !== currentStamp) { visited[i] = currentStamp; stack.push(i) }
    }
    for (const i of importers[target]) visit(i)
    while (stack.length > 0) {
      const i = stack.pop()
      for (const [severity, value] of values) sums[i][severity] += value
      for (const parent of importers[i]) visit(parent)
    }
  }
  return new Map(files.map((file, i) => [file, sums[i]]))
}

// A chip per severity among `counts`, null with none; `compact` leaves the
// severity's name to its tooltip.
export function severityCountChips(counts, { compact = false } = {}) {
  const present = SEVERITIES.filter((s) => (counts?.[s] ?? 0) > 0)
  if (present.length === 0) return null
  return present.map((s) => {
    const name = s.replaceAll('_', ' ')
    return html`<span class=${`tree-count-chip ${s}`} data-tooltip=${compact ? name : nothing}>${compact ? counts[s] : `${counts[s]} ${name}`}</span>`
  })
}

export function fileHasFindings(file, ownCounts, transitiveCounts) {
  return totalFindings(ownCounts.get(file)) > 0 || totalFindings(transitiveCounts.get(file)) > 0
}

export function totalFindings(counts) {
  return counts ? SEVERITIES.reduce((total, k) => total + (counts[k] ?? 0), 0) : 0
}
