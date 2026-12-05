// A bundle path's package: `<pkg>` under `node_modules/<pkg>/` (or, for
// Solidity, Soldeer's `dependencies/<pkg>/`), else `__own__`. pnpm's synthetic
// `node_modules/.pnpm/<name>@<version>/` is walked past to the inner package.
// `packageDir`, a recorded stasis package directory, takes precedence over the
// path heuristic. The result is the package's identity, so a vendored package
// keeps its dir (Cargo's `vendor/log` is not npm's `log`); pkgLabel names it.
export function bundlePkgOf(path, { packageDir = null } = {}) {
  if (packageDir) {
    if (packageDir === '.') return '__own__'
    const npm = packageDir.match(/(?:^|\/)node_modules\/(@[^/]+\/[^/]+|[^/]+)$/u)
    return npm && npm[1] !== '.pnpm' ? npm[1] : packageDir
  }
  const re = /\.sol$/iu.test(path)
    ? /(?:^|\/)(?:node_modules\/(@[^/]+\/[^/]+|[^/]+)|dependencies\/(@[^/]+\/[^/]+|[^/]+)\/)/gu
    : /(?:^|\/)node_modules\/(@[^/]+\/[^/]+|[^/]+)/gu
  let m
  while ((m = re.exec(path)) !== null) {
    const name = m[1] ?? m[2]
    if (name !== '.pnpm') return name
  }
  return '__own__'
}

// First-party code: own source, and named workspace modules (a recorded
// package dir outside `node_modules/`, `dependencies/` and `vendor/`).
// Workspace modules stay separate packages in `bundlePkgOf`, but are
// own code even when another workspace imports them.
export function isOwnSourcePath(path, packageDir = null) {
  return bundlePkgOf(path, { packageDir }) === '__own__'
    || Boolean(packageDir) && !/(?:^|\/)(?:node_modules|dependencies|vendor)(?:\/|$)/u.test(packageDir)
}

// Own code first, then dependencies, each in input order: package code
// shouldn't push own-code search matches past the result caps.
export function ownSourceFirst(paths, packageDirs = null) {
  const own = []
  const deps = []
  for (const path of paths) (isOwnSourcePath(path, packageDirs?.get(path)) ? own : deps).push(path)
  return [...own, ...deps]
}

// A vendored package is shown by the path after the last `vendor/`, what it is
// called in Cargo's, Composer's and Go's layouts. Anything but a package key
// passes through as it came.
export function pkgLabel(pkg) {
  if (pkg === '__own__') return 'Own source'
  if (typeof pkg !== 'string') return pkg
  return pkg.match(/^(?:.*\/)?vendor\/(.+)$/u)?.[1] ?? pkg
}
