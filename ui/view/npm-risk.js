// What calls for a look at an npm version, as the managed server's risk tells
// it (GET /api/npm/risk, server-managed/npm-risk.ts), shown in the Overview and Compare.
import { fetchNpmRisk } from './client-managed.js'
import { npmPackageData } from './npm-package.js'
import { npmRiskOf } from './file-risk.js'

// `{ findings, files, dependencies }` of `npm` (`{ name, version }`), against `otherVersion`
// where given; null until it arrives. `signal` aborts the request only where this is the
// first to ask, as the server makes only a few at once.
export function npmRisk(npm, otherVersion = null, signal) {
  const data = npmPackageData('risk', `${npm.name}@${npm.version}${otherVersion === null ? '' : `..${otherVersion}`}`,
    () => fetchNpmRisk(npm.name, npm.version, otherVersion, { signal }), npmRiskOf)
  return data.status === 'ready' ? data : null
}

// The version risk is asked of `npm` against where a view compares it with `base` (its
// details, none of `npm` for no package): null, the one risk picks, for another package's,
// as risk compares a package's own and may have another by that number.
export function npmRiskBase(npm, base) {
  if (!base?.npm) return '(empty)'
  return base.npm.name === npm.name ? base.npm.version : null
}
