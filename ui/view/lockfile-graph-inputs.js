// A lockfile as the bundle graph viewer's prep (buildGraphFromPrep in ui/graph.js),
// each installed copy a member node of its package. The lockfile is
// { id, importers: { [dir]: { version?, dependencies } }, packages: { [key]: { name, version?, dependencies } } };
// dependencies are a key of `packages` or `link:` and an importer's dir, others left out.

// An importer's node is the target linking to it; its package is its directory.
const importerNode = dir => `link:${dir}`
const importerPackage = dir => dir === '.' ? '__own__' : dir

export function lockfileGraphPrep(lockfile) {
  const importers = Object.entries(lockfile?.importers ?? {})
  const packages = Object.entries(lockfile?.packages ?? {})
  const pkgOf = new Map([...importers.map(([dir]) => [importerNode(dir), importerPackage(dir)]),
    ...packages.map(([key, pkg]) => [key, pkg.name])])
  const info = new Map([...importers.map(([dir, importer]) => [importerNode(dir), importer]), ...packages])
  const nodeOf = target => pkgOf.has(target) ? target : target.startsWith('link:') && pkgOf.has(target.slice(5)) ? target.slice(5) : null
  // Keys are the lockfile's, which no prototype's may shadow.
  const treeData = Object.create(null)
  for (const [file, { dependencies }] of info) {
    treeData[file] = { imports: [...new Set(dependencies.map(nodeOf).filter(target => target !== null && target !== file))] }
  }
  const files = [...info.keys()]
  if (files.length === 0) return null
  const roots = [...new Set(importers.map(([dir]) => importerPackage(dir)))]
  return {
    treeData, files, ownCounts: new Map(), transitiveCounts: null,
    severitySets: new Map(), colorSets: new Map(), fileFindings: new Map(),
    options: { pkgOf: file => pkgOf.get(file), packageInfoOf: file => ({ version: info.get(file).version }) },
    // No file altitude: a package's members are its copies.
    packagesOnly: true,
    // Importers lead Dependencies and Matrix, and Package flow flows from
    // every one of them, depended on or not.
    supportsLayers: true,
    layerRoots: { roots, appImports: [] },
    flowEntries: importers.map(([dir]) => ({ file: importerNode(dir) })),
    ownSourcePackages: new Set(roots),
    entryPackages: new Set(roots),
    ownSourceFiles: new Set(importers.map(([dir]) => importerNode(dir))),
    hasIssues: false,
    issuesShown: false,
    viewId: lockfile.id ?? null,
  }
}
