// One comparison model for Compare and Review: bytes, metadata, resolutions,
// dependency versions and line counts. Worked out by the server, and by the
// viewer only for bundles it opened itself, which no server holds.
import { layoutPackageDirs, treeLayout } from '@preventive/compare'
import { bundlePkgOf } from './bundle-pkg-of.js'
import { bundlePackageDirs, bundlePackageVersions } from './bundle-sources.js'
import { bundleFileMeta, computeBundleDiff, computeResolutionDiff } from './bundle-compare-diff.js'
import { comparePackages, computeVersionUpdates } from './bundle-compare-versions.js'
import { bundleCompareFiles, bundleCompareResolutions, bundleCompareSideScopes } from './bundle-compare-inputs.js'
import { bundleLineCounts } from './bundle-metadata.js'

export function prepareComparison(base, other, scope = null) {
  // Every file each side mounts, resources included: a diff of source alone
  // would call two bundles identical when only their images differ.
  const [baseScope, otherScope] = bundleCompareSideScopes(base, other, scope)
  const baseSources = bundleCompareFiles(base, baseScope)
  const otherSources = bundleCompareFiles(other, otherScope)
  // Preserve recorded Stasis package boundaries from either side, as the open
  // one lays its files out where their roots differ.
  const layout = treeLayout(baseSources.keys(), otherSources.keys())
  const packageDirs = layoutPackageDirs(bundlePackageDirs(base), bundlePackageDirs(other), layout)
  const pkgOf = (p) => bundlePkgOf(p, { packageDir: packageDirs?.get(p) })
  const diff = computeBundleDiff(baseSources, otherSources, pkgOf, layout, [bundleFileMeta(base), bundleFileMeta(other)])
  const baseLines = bundleLineCounts(base), otherLines = bundleLineCounts(other)
  const linesOf = (lines, paths) => { let total = 0; for (const path of paths) total += lines.get(path) ?? 0; return total }
  Object.assign(diff.totals, { baseLines: linesOf(baseLines, baseSources.keys()), otherLines: linesOf(otherLines, otherSources.keys()) })
  for (const row of diff.files.onlyBase) row.lines = baseLines.get(row.basePath ?? row.path) ?? 0
  for (const row of diff.files.onlyOther) row.lines = otherLines.get(row.path) ?? 0
  for (const row of diff.files.changed) Object.assign(row, { baseLines: baseLines.get(row.basePath ?? row.path) ?? 0, otherLines: otherLines.get(row.path) ?? 0 })
  // An import resolution one side records alone is told only of files both
  // sides hold with the same contents, which a copy, however exact, isn't.
  const differs = new Set([...diff.files.onlyOther, ...diff.files.changed.filter(row => row.modified !== false || row.copiedFrom != null)].map(row => row.path))
  diff.resolutions = computeResolutionDiff(
    bundleCompareResolutions(base, baseScope),
    bundleCompareResolutions(other, otherScope),
    new Map(diff.files.changed.filter(row => row.renamedFrom != null).map(row => [row.basePath, row.path])),
    diff.files.basePaths,
    diff.files.root,
    path => otherSources.has(path) && !differs.has(path),
  )
  // Dependency versions come from stasis per-module metadata (none for
  // sourcemap / v0 pairs), keyed by install directory as the sizes are.
  const versionKey = dir => bundlePkgOf('', { packageDir: dir })
  const baseVersions = bundlePackageVersions(base, baseScope ? baseSources.keys() : null, versionKey)
  const otherVersions = bundlePackageVersions(other, otherScope ? otherSources.keys() : null, versionKey)
  diff.versionUpdates = computeVersionUpdates(baseVersions, otherVersions)
  diff.packageRows = comparePackages(diff.packages, baseVersions, otherVersions)
  diff.scope = scope ?? ''
  return diff
}
