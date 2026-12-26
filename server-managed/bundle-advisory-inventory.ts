import type { Package } from '@preventive/upstream/advisories.js'
import type { BundleDetails } from '../common/bundle-metadata.js'
import { type AuditedModule, type BundleModule, type SkippedAdvisoryPackage, auditedKey, auditedModule } from './audited-module.js'

export interface BundleAdvisoryInventory { packages: Package[]; skipped: SkippedAdvisoryPackage[] }

// The packages of versions audited (auditedModule), each with its versions and
// the repository they name, as upstream is asked of them.
type Audited = Extract<AuditedModule, { audited: unknown }>['audited']
export function auditedPackages(audited: Iterable<Audited>): Package[] {
  const packages = new Map<string, { ecosystem: Package['ecosystem']; name: string; versions: Set<string>; github?: Package['github'] | null }>()
  for (const one of audited) {
    const { ecosystem, name, version, github } = one
    const key = auditedKey(one)
    if (!packages.has(key)) packages.set(key, { ecosystem, name, versions: new Set() })
    const pkg = packages.get(key)!
    pkg.versions.add(version)
    if (github !== undefined) {
      // Upstream accepts one repository per package. Conflicting hints (for
      // example, versions from before and after a move) use registry discovery.
      if (pkg.github === undefined) pkg.github = github
      else if (pkg.github !== null && pkg.github.toLowerCase() !== github.toLowerCase()) pkg.github = null
    }
  }
  return [...packages.values()].map(({ github, ...pkg }) => ({ ...pkg, versions: [...pkg.versions].toSorted(), ...(github ? { github } : {}) })).toSorted(byPackage)
}
const byPackage = (a: { ecosystem: string; name: string }, b: { ecosystem: string; name: string }) => a.ecosystem.localeCompare(b.ecosystem) || a.name.localeCompare(b.name)

export function bundleAdvisoryInventory(details: BundleDetails, paths: Iterable<string> | null = null): BundleAdvisoryInventory {
  const modules = (details.bundle as { modules?: ReadonlyMap<string, BundleModule> } | undefined)?.modules
  if (details.kind !== 'stasis' || !modules) return { packages: [], skipped: [] }
  const selected = paths === null ? null : new Set(paths)
  const audited: Audited[] = []
  const skipped = new Map<string, SkippedAdvisoryPackage>()
  for (const [dir, info] of modules) {
    const told = auditedModule(dir, info, selected)
    if (told === null) continue
    if ('skipped' in told) skipped.set(JSON.stringify([told.skipped.ecosystem, told.skipped.name, told.skipped.version]), told.skipped)
    else audited.push(told.audited)
  }
  return {
    packages: auditedPackages(audited),
    skipped: [...skipped.values()].toSorted((a, b) => byPackage(a, b) || a.version.localeCompare(b.version)),
  }
}
