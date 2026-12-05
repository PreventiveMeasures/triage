// A bundle path's package: `<pkg>` under `node_modules/<pkg>/` (for Solidity,
// also Soldeer's `dependencies/<pkg>/`), past pnpm's `.pnpm/<name>@<version>/`,
// else `__own__`.
export function bundlePkgOf(path, { packageDir = null } = {}) {
  // A recorded stasis package dir wins over the path. It is the package's
  // identity, so a vendored one keeps its dir (Cargo's `vendor/log` isn't npm's
  // `log`); pkgLabel names it.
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

// First-party code: own source and workspace modules (a recorded package dir
// outside `node_modules/`, `dependencies/` and `vendor/`), which stay separate
// packages in `bundlePkgOf` but are own code even when another imports them.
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
