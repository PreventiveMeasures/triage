import { graph2 } from './state.js'

// Equal keys mean a re-attach may keep the previous pan and zoom. `viewId`
// (e.g. the bundle's integrity) keeps two builds with the same file list
// apart; the file list is hashed rather than stored.
export function graphViewKey(graph) {
  let hash = 0x811c9dc5
  for (const file of graph.files) {
    for (let i = 0; i < file.length; i++) hash = Math.imul(hash ^ file.codePointAt(i), 0x01000193)
    hash = Math.imul(hash ^ 10, 0x01000193)
  }
  return [graph.viewId ?? '', hash >>> 0, graph.files.length, graph.edges.length, graph2.bundleLayout, graph2.packagesView,
    graph2.dependencyPackagesView, graph2.focusedPkg, graph2.showAll].join('|')
}
