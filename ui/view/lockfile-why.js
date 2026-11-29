// What depends on a package a lockfile locks, as the bundles' dependency
// chains dialog (dialogs/why-dialog.js) shows a bundle's (bundle-why.js
// bundleWhy): the lockfile read as its viewer takes one (lockfile-read.js),
// `importers`, the project and its workspaces by directory, `.` the
// project, and `packages`, each copy installed by its key; a dependency a
// key of `packages`, or `link:` and an importer's directory (now and then a
// key of `packages`), as lockfile-graph-inputs.js reads them.
//
// Its nodes are the importers, the roots, and the copies installed, each by
// its key, as a bundle's are by their installation directories: merging
// copies would invent routes between their dependents. The graph keeps every
// route from a root to a copy of `name` at one of `versions` (any where
// none), by reverse reachability, as bundleWhy does.
const importerId = dir => `link:${dir}`

export function lockfileWhy(lockfile, { name, versions = [] }) {
  const importedBy = new Map(), imports = new Map(), nodes = new Map()
  const importers = Object.entries(lockfile?.importers ?? {})
  const packages = Object.entries(lockfile?.packages ?? {})
  for (const [dir, importer] of importers) {
    nodes.set(importerId(dir), { id: importerId(dir), name: dir === '.' ? 'Project' : dir, ecosystem: '', version: importer.version ?? '',
      own: true, root: true, target: false, location: dir })
  }
  for (const [key, pkg] of packages) {
    nodes.set(key, { id: key, name: pkg.name, ecosystem: 'npm', version: pkg.version ?? '', own: false, root: false, target: false })
  }
  for (const id of nodes.keys()) { imports.set(id, new Set()); importedBy.set(id, new Set()) }
  const nodeOf = target => nodes.has(target) ? target : target.startsWith('link:') && nodes.has(target.slice(5)) ? target.slice(5) : null
  for (const [id, { dependencies = [] }] of [...importers.map(([dir, importer]) => [importerId(dir), importer]), ...packages]) {
    for (const dependency of dependencies) {
      const to = nodeOf(dependency)
      if (to === null || to === id) continue
      imports.get(id).add(to)
      importedBy.get(to).add(id)
    }
  }
  const targets = []
  for (const node of nodes.values()) {
    if (!node.own && node.name === name && (versions.length === 0 || versions.includes(node.version))) { node.target = true; targets.push(node.id) }
  }
  const keep = new Set(targets), queue = [...targets]
  for (let at = 0; at < queue.length; at++) {
    for (const parent of importedBy.get(queue[at])) if (!keep.has(parent)) { keep.add(parent); queue.push(parent) }
  }
  const keptLinks = links => new Map([...keep].map(id => [id, new Set([...links.get(id)].filter(to => keep.has(to)))]))
  return { nodes: new Map([...nodes].filter(([id]) => keep.has(id))), imports: keptLinks(imports), importedBy: keptLinks(importedBy), targets }
}
