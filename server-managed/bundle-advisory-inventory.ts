import { isEvidenceFile } from '@exodus/stasis/audit-corrections'
import { packageRepo } from '@exodus/stasis-core/bundle-util'
import type { Package } from '@preventive/upstream/advisories.js'
import type { BundleDetails } from '../common/bundle-metadata.js'
import { MALFORMED_DIRECTORY_PACKAGE, isDirectoryEcosystem, malformedDirectoryPackage } from '../common/managed/directory-packages.ts'

interface SkippedAdvisoryPackage {
  ecosystem: string
  name: string
  version: string
  because: string
}
export interface BundleAdvisoryInventory { packages: Package[]; skipped: SkippedAdvisoryPackage[] }
interface BundleModule { ecosystem?: string; name?: string; version?: string; integrity?: string; directory?: string; repo?: { github?: Package['github'] }; files: Record<string, unknown> }

// The GitHub repository a bundled package.json's text names, read as Stasis
// records a dependency's (packageRepo) and as Node reads the file, past a byte
// order mark the bundle keeps. Undefined where it names none or doesn't parse.
function manifestRepo(text: unknown): Package['github'] {
  if (typeof text !== 'string') return undefined
  try { return packageRepo(JSON.parse(text.replace(/^\uFEFF/u, '')))?.github } catch { return undefined }
}

function supported(ecosystem: string): ecosystem is Package['ecosystem'] {
  return ['npm', 'cargo', 'composer', 'soldeer', 'github'].includes(ecosystem)
}

function skipReason(ecosystem: string, version: string): string | undefined {
  if (ecosystem === 'cargo-git') return 'Crate vendored from git; its identity is not a crates.io package.'
  if (ecosystem === 'cargo-unknown') return 'Crate source is unknown because .cargo-checksum.json is missing.'
  if (ecosystem === 'composer' && /^dev-|-dev$/iu.test(version.replace(/#.*$/su, ''))) return 'Composer dev versions cannot be matched against release advisories.'
  return undefined
}

// What a module is to an advisory audit: the package and version upstream is
// asked of (`audited`), with the repository it names (`github`); or why it is
// skipped; null where it is neither, as the project itself, one with no
// evidence file among `selected` (all where null), or the repository's own code.
// Package and reason presence both require a recorded evidence file, by Stasis's
// audit rule (server-only, as its semver uses Node's npm). Entry and manually
// added files count even when they have no incoming import edge.
type AuditedModule = { audited: { ecosystem: Package['ecosystem']; name: string; version: string; github?: Package['github'] } } | { skipped: SkippedAdvisoryPackage } | null
export function auditedModule(dir: string, info: BundleModule, selected: ReadonlySet<string> | null = null): AuditedModule {
  if (dir === '.') return null
  const ecosystem = info.ecosystem ?? (/(?:^|\/)node_modules\//u.test(dir) ? 'npm' : undefined)
  const { name, version } = info
  if (ecosystem === undefined || typeof name !== 'string' || !name || typeof version !== 'string' || !version) return null
  if (!Object.keys(info.files).some(file => (!selected || selected.has(`${dir}/${file}`)) && isEvidenceFile(name, version, file, ecosystem))) return null
  // One installed from a directory is the repository's own code, neither
  // audited nor reviewed as a dependency; one whose record isn't as Stasis
  // records one is skipped, its bundle's dependency review failing.
  if (isDirectoryEcosystem(ecosystem)) return malformedDirectoryPackage(info) ? { skipped: { ecosystem, name, version, because: MALFORMED_DIRECTORY_PACKAGE } } : null
  const because = skipReason(ecosystem, version)
  if (!supported(ecosystem) || because !== undefined) return { skipped: { ecosystem, name, version, because: because ?? `No advisory source is supported for ${ecosystem}.` } }
  // Foundry's branch '.' means the superproject's branch. As in Stasis,
  // 0.0.0 tells upstream its actual version is unknown, so every range covers it.
  const audited = ecosystem === 'github' && version === '.' ? '0.0.0' : version
  // A bundle from before Stasis recorded `repo` may still carry the npm
  // package's package.json; ask the repository it names, as Stasis does.
  let github = ecosystem === 'github' ? undefined : info.repo?.github
  if (github === undefined && ecosystem === 'npm') github = manifestRepo(info.files['package.json'])
  return { audited: { ecosystem, name, version: audited, ...github !== undefined && { github } } }
}

// A package's key: a GitHub repository's name in any case.
export const auditedKey = ({ ecosystem, name }: { ecosystem: string; name: string }) => JSON.stringify([ecosystem, ecosystem === 'github' ? name.toLowerCase() : name])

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
