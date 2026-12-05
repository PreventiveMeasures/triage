// What calls for a look at a package version, or a repository's GitHub
// Actions, for a reviewer: risk's heuristics, apart from any view of them.
// See README.md.
export { assessNpm, npmMalware } from './npm/assess.js'
export { npmMalwareAdvisory } from './npm/malware.js'
export { DEFAULT_MINIMUM_RELEASE_AGE } from './npm/release.js'
export { NpmRiskError, npmPackument, npmReadyDownload, npmReadyDownloads } from './npm/registry.js'
export { NPM_PATH_FOLDS, NPM_SYMLINKS_ABOVE, npmTarLayout } from './npm/tarball.js'
export { SEVERITIES, npmFileRisk } from './files/stamps.js'
export { ownFilesOf, scanWorkflow } from './actions/findings.js'
export { dockerfileFindings, keptSource, resolveAction } from './actions/resolve.js'
export { usesOfKey } from './actions/uses.js'
