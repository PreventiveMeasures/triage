// A package installed from a directory (ecosystem `npm:directory` etc., e.g. a
// `file:` dependency) is the repository's own code, never reviewed as a
// dependency nor audited. No archive was installed, so it carries no integrity.
export const isDirectoryEcosystem = ecosystem => typeof ecosystem === 'string' && ecosystem.endsWith(':directory')

// Whether `info`, recorded as installed from a directory, isn't as Stasis
// records one: with an integrity, or naming no directory.
export const malformedDirectoryPackage = info => isDirectoryEcosystem(info.ecosystem)
  && (info.integrity !== undefined || typeof info.directory !== 'string' || info.directory === '')

export const MALFORMED_DIRECTORY_PACKAGE = 'Recorded as installed from a directory, but with an integrity or naming no directory.'

// Whether `info` is a package installed from a directory, the repository's
// own code; one recorded so that is malformed throws.
export function isDirectoryPackage(info) {
  if (!info || !isDirectoryEcosystem(info.ecosystem)) return false
  if (malformedDirectoryPackage(info)) {
    throw Object.assign(new Error(`${String(info.name ?? 'A package')}@${String(info.version ?? '?')} (${info.ecosystem}): ${MALFORMED_DIRECTORY_PACKAGE}`),
      { code: 'directory-package-malformed' })
  }
  return true
}
