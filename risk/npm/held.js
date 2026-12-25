// Findings on a version on its own, as the npm Overview shows them; Compare's
// (compare.js) say what changed.
import { bundleFileLink, bundleFilesAsMap, symlinkTarget } from '../../common/bundle-sources.js'
import { npmDownloadTier, npmTierLevel, npmTierLow } from './downloads.js'
import { npmBundledInstallScripts, npmInstallScripts, npmUnlistedScripts } from './install-scripts.js'
import { npmTooNew } from './release.js'
import { HOST_TAGS, npmHostsTagged } from '../files/hosts.js'
import { npmHiddenCharacters } from '../files/readability.js'
import { CODE_FINDINGS, npmRunsCodeTagged } from '../files/runs-code.js'
import { npmVersionFileRisk } from './files.js'

// What npm says of a version, which changes over time. Popularity is only
// moderate for a known publisher (few download its new packages) or provenance
// in a known scope, which a stolen token alone can't publish with. `uncounted`:
// npm, asked, counts no download of this public package, as of a new one.
export function npmVersionFindings({ deprecated, published, minimumReleaseAge, now, downloads, uncounted = false, known = false, scope = null, provenance = false }) {
  const tier = downloads ? npmDownloadTier(downloads) : uncounted ? Infinity : null
  const scoped = provenance ? scope : null
  const severity = known || scoped ? 'moderate' : npmTierLevel(tier) === 'is-unpopular' ? 'critical' : 'high'
  return [
    ...deprecated ? [{ id: 'deprecated', severity: 'critical', message: deprecated }] : [],
    ...published && npmTooNew(published, { minimumReleaseAge, now }) ? [{ id: 'too-new', severity: 'high', published }] : [],
    ...tier !== null && npmTierLow(tier) ? [{ id: 'popularity', severity, tier, ...downloads ? {} : { uncounted }, ...known ? { known } : scoped ? { known: true, ...scoped } : {} }] : [],
  ]
}

// What a version holds that calls for a look whatever came before it: install
// scripts (its own as npm's document lists them, its bundled packages', and
// those its package.json holds that the document doesn't), files by what they
// do, and symlinks, which Yarn installs (npm and pnpm skip them), critical
// where one points out of the package.
export function npmHeldFindings(version) {
  const scripts = npmInstallScripts(version.npm.manifest, version.json?.sources)
  const bundled = npmBundledInstallScripts(version), unlisted = npmUnlistedScripts(version)
  const reads = [...bundleFilesAsMap(version).keys()].map(path => ({ path, read: npmVersionFileRisk(version, path) }))
  const holding = of => reads.map(({ path, read }) => ({ path, found: of(read) })).filter(row => row.found)
  const links = reads.map(({ path }) => ({ path, link: bundleFileLink(version, path) })).filter(row => row.link !== undefined)
    .map(row => symlinkTarget(row.path, row.link) === null ? { ...row, outside: true } : row)
  return [
    ...scripts.length > 0 || bundled.length > 0 ? [{ id: 'held-install-scripts', severity: 'high', scripts, ...bundled.length > 0 ? { bundled } : {} }] : [],
    ...unlisted ? [{ id: 'held-unlisted-scripts', severity: 'critical', ...unlisted }] : [],
    ...[...CODE_FINDINGS].map(([id, tags]) => ({ id: `held-${id}`, severity: 'high', files: holding(read => npmRunsCodeTagged(read.runsCode, tags)) })),
    ...[...HOST_TAGS].map(([tag, severity]) => ({ id: `held-${npmHostFinding(tag)}`, severity, files: holding(read => npmHostsTagged(read.exfiltration, tag)) })),
    { id: 'held-obfuscated', severity: 'high', files: holding(read => read.readability.obfuscation) },
    { id: 'held-invisible', severity: 'high', files: holding(read => npmHiddenCharacters(read.readability)) },
    { id: 'held-symlinks', severity: links.some(row => row.outside) ? 'critical' : 'high', files: links },
  ].filter(finding => !finding.files || finding.files.length > 0)
}

// `Exfiltration` -> `exfiltration`, `IP lookup` -> `ip-lookup`.
export const npmHostFinding = tag => tag.toLowerCase().replaceAll(' ', '-')
