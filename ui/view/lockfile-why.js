// Dependency chains as the bundles' dialog shows them (dialogs/why-dialog.js),
// a lockfile's here, a bundle's in bundle-why.js: of nothing else, as a Manage
// page loads it, whose bundle may hold no local client state.

// What depends on `name` at `versions` (any where none) in a lockfile, read as
// its viewer reads one (lockfile-read.js): its importers, the project and its
// workspaces, are the app's roots; each copy installed is a node of its own,
// by its key, as a bundle's are by their directories.
export function lockfileWhy({ importers = {}, packages = {} }, { name, versions = [] }) {
  const importedBy = new Map(), imports = new Map(), nodes = new Map()
  const owners = [...Object.entries(importers).map(([dir, importer]) => [`link:${dir}`, importer]), ...Object.entries(packages)]
  for (const [id, { name: named = '', version = '' }] of owners) {
    const own = id.startsWith('link:') && Object.hasOwn(importers, id.slice(5))
    nodes.set(id, { id, name: own ? id.slice(5) === '.' ? 'Project' : id.slice(5) : named, ecosystem: own ? '' : 'npm', version, own, root: own })
  }
  // A dependency is a key of `packages`, or `link:` and an importer's (now and then a package's).
  const nodeOf = to => nodes.has(to) ? to : to.startsWith('link:') && nodes.has(to.slice(5)) ? to.slice(5) : null
  for (const [from, { dependencies = [] }] of owners) {
    for (const to of dependencies.map(nodeOf)) {
      if (to === null || to === from) continue
      ;(imports.get(from) ?? imports.set(from, new Set()).get(from)).add(to)
      ;(importedBy.get(to) ?? importedBy.set(to, new Set()).get(to)).add(from)
    }
  }
  return routesTo(nodes, imports, importedBy, node => node.name === name && (versions.length === 0 || versions.includes(node.version)))
}

// Every route from a root to the nodes `isTarget` holds of, but the app's own.
export function routesTo(nodes, imports, importedBy, isTarget) {
  const targets = []
  for (const node of nodes.values()) if (!node.own && isTarget(node)) { node.target = true; targets.push(node.id) }
  // Reverse reachability retains every remaining route without enumerating an
  // exponential number of paths through diamonds or traversing cycles forever.
  const keep = new Set(targets), queue = [...targets]
  for (let i = 0; i < queue.length; i++) {
    for (const parent of importedBy.get(queue[i]) ?? []) {
      if (!keep.has(parent)) { keep.add(parent); queue.push(parent) }
    }
  }
  const keptLinks = links => new Map([...keep].map(id => [id, new Set([...(links.get(id) ?? [])].filter(to => keep.has(to)))]))
  return { nodes: new Map([...nodes].filter(([id]) => keep.has(id))), imports: keptLinks(imports), importedBy: keptLinks(importedBy), targets }
}
