import { condense } from './strong-components.js'

// Preserve one real entry-point path to every retained file/package. Grouped
// parent links can form cycles, so maxima propagate through the condensed DAG,
// in O(files + links + packages).
export function filterSizes(rows, parents, idOf) {
  const links = new Map([...rows.keys()].map(id => [id, new Set()]))
  for (const [file, parent] of parents) {
    const child = idOf(file), from = idOf(parent)
    if (child !== from) links.get(child).add(from)
  }
  const { groups, componentOf, next, order } = condense([...rows.keys()], links)
  const sizes = groups.map(group => group.reduce((max, id) => {
    const node = rows.get(id)
    return Math.max(max, node.own, node.removable)
  }, 0))
  for (const child of order) for (const parent of next[child]) sizes[parent] = Math.max(sizes[parent], sizes[child])
  for (const [id, node] of rows) node.filterSize = sizes[componentOf.get(id)]
}
