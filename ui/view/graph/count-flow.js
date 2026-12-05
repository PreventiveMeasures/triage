import { eachBit, maskSpreader, memberGraph, removalCounts } from './size-flow-removal.js'

// Package flow counts on members, never on links merged per package, so
// grouping never invents a path (a's copy 1 depending on b doesn't make a's
// copy 2 bring b along).

// For each source (a list of member indices), how many groups have a member it
// reaches, its own included. One bit per source lets 32 sources share a pass.
function distinctReach(next, groups, groupCount, sources) {
  const counts = sources.map(() => 0)
  const groupMasks = new Int32Array(groupCount), reached = new Int32Array(next.length)
  const spread = maskSpreader(next)
  for (let base = 0; base < sources.length; base += 32) {
    const count = Math.min(32, sources.length - base)
    reached.fill(0)
    const starts = []
    for (let bit = 0; bit < count; bit++) {
      for (const i of sources[base + bit]) { reached[i] |= 1 << bit; starts.push(i) }
    }
    spread(reached, starts)
    groupMasks.fill(0)
    for (let i = 0; i < next.length; i++) groupMasks[groups[i]] |= reached[i]
    for (const mask of groupMasks) eachBit(mask, bit => { counts[base + bit]++ })
  }
  return counts
}

// Rows get `size` (packages reachable from its members, itself included) and
// `removable` (packages deleting it removes from every root, itself included);
// each edge the packages reachable from the members it leads to.
export function packageCounts(links, roots, rows, edges) {
  const { ids, index, groups, next } = memberGraph(links, rows)
  const sources = [...ids.map(id => rows.get(id).files), ...edges.map(edge => [...edge.targets])]
  const counts = distinctReach(next, groups, ids.length, sources.map(files => files.map(file => index.get(file))))
  ids.forEach((id, i) => Object.assign(rows.get(id), { own: 1, size: counts[i], missing: 0 }))
  edges.forEach((edge, i) => Object.assign(edge, { size: counts[ids.length + i], missing: 0 }))
  removalCounts(links, roots, rows)
}
