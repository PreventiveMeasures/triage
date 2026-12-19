// Import-free: a Manage page loads it, whose bundle may hold no local client state.

// What depends on `name` at `versions` (any where none) in a lockfile read by
// lockfile-read.js: its importers are the app's roots, and each installed copy
// is a node of its own, by its key. `only` keeps to a part of it where that
// part reaches a copy (`partial`), else all of it is drawn (partOf).
export function lockfileWhy({ importers = {}, packages = {} }, { name, versions = [], only = null }) {
  const dependencies = new Map(), nodes = new Map()
  const owners = [...Object.entries(importers).map(([dir, importer]) => [`link:${dir}`, importer]), ...Object.entries(packages)]
  for (const [id, { name: named = '', version = '' }] of owners) {
    const own = id.startsWith('link:') && Object.hasOwn(importers, id.slice(5))
    nodes.set(id, { id, name: own ? id.slice(5) === '.' ? 'Project' : id.slice(5) : named, ecosystem: own ? '' : 'npm', version, own, root: own })
  }
  // A dependency is a key of `packages`, or `link:` and an importer's (now and then a package's);
  // each whether only devDependencies ask for it (an importer's, readLockfile's `dev`).
  const nodeOf = to => nodes.has(to) ? to : to.startsWith('link:') && nodes.has(to.slice(5)) ? to.slice(5) : null
  for (const [from, { dependencies: on = [], devDependencies: dev = [] }] of owners) {
    const devOnly = new Set(dev.map(nodeOf))
    dependencies.set(from, new Map(on.map(nodeOf).filter(to => to !== null && to !== from).map(to => [to, devOnly.has(to)])))
  }
  const isTarget = node => node.name === name && (versions.length === 0 || versions.includes(node.version))
  const part = only && partOf(nodes, dependencies, packages, only, isTarget)
  return part ? { ...part, partial: true } : { ...graphOf(nodes, dependencies, new Set(nodes.keys()), () => true, isTarget), partial: false }
}

// A part of a lockfile, from its importers through what it takes; null where
// that reaches no copy:
// - `production`: what an install without devDependencies takes, neither a
//   dependency only an importer's devDependencies ask for nor a package only
//   they reach (readLockfile's `dev`);
// - `installed`: the packages of those versions (`name@version`) alone, as a
//   Stasis build installs them, from the importers of `from` (directories)
//   where they reach a copy, else from any.
// Without importers (a yarn.lock of workspaces, say), what it takes wherever from.
function partOf(nodes, dependencies, packages, { production = false, installed = null, from = [] }, isTarget) {
  const takes = node => node.own || !(production && packages[node.id].dev) && (!installed || installed.has(`${node.name}@${node.version}`))
  const follows = (to, dev) => !(production && dev) && takes(nodes.get(to))
  // A Set is walked through what is added to it on the way.
  const reach = roots => {
    const reached = new Set(roots)
    for (const id of reached) for (const [to, dev] of dependencies.get(id)) if (follows(to, dev)) reached.add(to)
    return reached
  }
  const importers = [...nodes.values()].filter(node => node.own).map(node => node.id)
  const named = importers.filter(id => from.includes(id.slice(5)))
  const tries = importers.length === 0 ? [() => new Set([...nodes.keys()].filter(id => takes(nodes.get(id))))]
    : [...named.length > 0 ? [() => reach(named)] : [], () => reach(importers)]
  for (const each of tries) {
    const kept = each()
    if ([...kept].some(id => !nodes.get(id).own && isTarget(nodes.get(id)))) return graphOf(nodes, dependencies, kept, follows, isTarget)
  }
  return null
}

// The routes to what `isTarget` holds of among the nodes `kept`, by the
// dependencies `follows` (routesTo).
function graphOf(nodes, dependencies, kept, follows, isTarget) {
  const importedBy = new Map(), imports = new Map()
  for (const from of kept) {
    for (const [to, dev] of dependencies.get(from)) {
      if (!kept.has(to) || !follows(to, dev)) continue
      ;(imports.get(from) ?? imports.set(from, new Set()).get(from)).add(to)
      ;(importedBy.get(to) ?? importedBy.set(to, new Set()).get(to)).add(from)
    }
  }
  return routesTo(new Map([...nodes].filter(([id]) => kept.has(id))), imports, importedBy, isTarget)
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
