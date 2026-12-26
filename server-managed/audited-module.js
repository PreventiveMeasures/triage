import { isEvidenceFile } from '@exodus/stasis/audit-corrections'
import { packageRepo } from '@exodus/stasis-core/bundle-util'
import { MALFORMED_DIRECTORY_PACKAGE, isDirectoryEcosystem, malformedDirectoryPackage } from '../common/managed/directory-packages.js'

// The GitHub repository a bundled package.json's text names, read as Stasis
// records a dependency's (packageRepo) and as Node reads the file, past a byte
// order mark the bundle keeps. Undefined where it names none or doesn't parse.
function manifestRepo(text) {
  if (typeof text !== 'string') return undefined
  try { return packageRepo(JSON.parse(text.replace(/^\uFEFF/u, '')))?.github } catch { return undefined }
}

const supported = ecosystem => ['npm', 'cargo', 'composer', 'soldeer', 'github'].includes(ecosystem)

function skipReason(ecosystem, version) {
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
export function auditedModule(dir, info, selected = null) {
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
export const auditedKey = ({ ecosystem, name }) => JSON.stringify([ecosystem, ecosystem === 'github' ? name.toLowerCase() : name])
