// Findings (`{ id, severity, ... }`) on a package version against the one
// before it. A version is `{ kind: 'sourcemap', npm, json, fileSizes? }`, its
// files as a source map lists them; `files` is diff.js npmFilesDiff's.
import { bundleFileLink, bundleFileSizes, bundleFilesAsMap } from '../../common/bundle-sources.js'
import { npmLoadedScripts, npmShelledScripts, npmVersionFileRisk, npmVersionHosts } from './files.js'
import { npmHostFinding } from './held.js'
import { HOST_TAGS, npmHostSeverity, npmHostsTagged } from '../files/hosts.js'
import { npmBecameUnreadable, npmBinaryCode, npmHiddenCharacters, npmLargeCode, npmUnreadable } from '../files/readability.js'
import { npmIsScript } from '../files/script.js'
import { besideFile, isSourceMap, mapNamed } from '../files/source-map-link.js'
import { SEVERITIES } from '../files/stamps.js'
import { CODE_FINDINGS, npmFoundAdded, npmIsShell, npmRunsCodeTagged } from '../files/runs-code.js'
import { npmDependencySpecs } from './dependencies.js'
import { npmFilesDiff } from './diff.js'
import { npmBundledInstallScripts, npmGypCommands, npmInstallScripts } from './install-scripts.js'
import { npmInstallScriptsChange, npmProvenanceLost, npmPublisherChange, npmTrustedPublisherLost } from './release.js'

const basePathOf = row => row.renamedFrom ?? row.copiedFrom ?? row.path

// Files `base` held but didn't run that `other` now runs (renamed to `.js`,
// newly loaded, or newly handed to a shell), as `changed` rows: what node or a
// shell runs of them is new.
function npmWokenFiles(base, other, files) {
  const added = new Set(files.onlyOther.map(row => row.path)), rows = new Map(files.changed.map(row => [row.path, row]))
  const before = bundleFilesAsMap(base), rowOf = path => rows.get(path) ?? { path }
  // Those `running` tells of `other` and not of `base`, nor `is` by itself. A
  // file that isn't text is one by its name alone (`payload.js`).
  const newly = (running, is) => {
    const ran = running(base)
    return [...running(other)].filter(path => {
      const was = basePathOf(rowOf(path))
      return !added.has(path) && !ran.has(was) && !(before.has(was) && is(was, typeof before.get(was) === 'string' ? before.get(was) : ''))
    })
  }
  return [...new Set([...newly(npmLoadedScripts, npmIsScript), ...newly(npmShelledScripts, npmIsShell)])].map(rowOf)
}

// What `gained` rows add beyond their files' own code, by finding (runs-code.js
// CODE_FINDINGS). Critical, but high for `runs-code` where some file of `base`
// ran each kind already, as a tool's next command does.
function npmCodeFindings(base, gained) {
  const ran = new Set([...bundleFilesAsMap(base).keys()].flatMap(path => [...npmVersionFileRisk(base, path).runsCode?.keys() ?? []]))
  return [...CODE_FINDINGS].map(([id, tags]) => {
    const files = gained.map(row => ({ path: row.path, added: npmRunsCodeTagged(row.added, tags) })).filter(row => row.added)
    return { id, severity: id === 'runs-code' && files.every(row => [...row.added.keys()].every(kind => ran.has(kind))) ? 'high' : 'critical', files }
  })
}

// Findings on what added, changed or woken files gain against their old paths.
// `now-unreadable` is high in a major release or where every file's source map
// was rebuilt with it.
function npmFileFindings(base, other, files, major) {
  const added = new Set(files.onlyOther)
  const after = row => npmVersionFileRisk(other, row.path)
  const before = row => added.has(row) ? null : npmVersionFileRisk(base, basePathOf(row))
  const changed = files.changed.filter(row => basePathOf(row) === row.path || row.modified)
  const woken = npmWokenFiles(base, other, files)
  const touched = [...new Set([...files.onlyOther, ...changed, ...woken])]
  const loaded = npmLoadedScripts(other), sizes = bundleFileSizes(other)
  const binaryCode = (version, path, readability) => bundleFileLink(version, path) === undefined && npmBinaryCode(path, readability, npmLoadedScripts(version).has(path))
  const gained = key => touched.map(row => ({ path: row.path, added: npmFoundAdded(after(row)[key], before(row)?.[key] ?? null) })).filter(row => row.added)
  const exfiltration = gained('exfiltration')
  return [
    ...npmCodeFindings(base, gained('runsCode')),
    ...[...HOST_TAGS.keys()].map(tag => {
      const rows = exfiltration.map(row => ({ path: row.path, added: npmHostsTagged(row.added, tag) })).filter(row => row.added)
      return { id: npmHostFinding(tag), severity: rows.length > 0 ? npmHostSeverity(tag, rows[0].added, null) : HOST_TAGS.get(tag), files: rows }
    }),
    { id: 'large-code', severity: 'critical', files: [...files.onlyOther, ...woken].filter(row => npmLargeCode(row.path, sizes.get(row.path), loaded.has(row.path)))
      .map(row => ({ path: row.path, bytes: sizes.get(row.path) })) },
    { id: 'now-unreadable', ...unreadableFinding(major, [...new Set([...changed.filter(row => npmBecameUnreadable(row.path, before(row)?.readability, after(row).readability, loaded.has(row.path))),
      ...woken.filter(row => npmUnreadable(row.path, after(row).readability, loaded.has(row.path)) && !npmUnreadable(basePathOf(row), before(row).readability))])]
      .map(row => ({ path: row.path, was: before(row).readability.longest, now: after(row).readability.longest,
        ...rebuiltWithMap(base, other, row.path, basePathOf(row)) ? { rebuilt: true } : {} }))) },
    { id: 'obfuscated', severity: 'critical', files: touched.filter(row => after(row).readability.obfuscation && !before(row)?.readability.obfuscation)
      .map(row => ({ path: row.path, obfuscation: after(row).readability.obfuscation })) },
    { id: 'invisible', severity: 'critical', files: touched.filter(row => npmHiddenCharacters(after(row).readability) > 0 && npmHiddenCharacters(before(row)?.readability) === 0)
      .map(row => ({ path: row.path, added: npmHiddenCharacters(after(row).readability) })) },
    { id: 'binary-code', severity: 'critical', files: touched.filter(row => binaryCode(other, row.path, after(row).readability)
      && !binaryCode(base, basePathOf(row), before(row)?.readability))
      .map(row => ({ path: row.path, bytes: sizes.get(row.path) })) },
  ].filter(finding => finding.files.length > 0)
}

// Docs and code hosts packages commonly link to, none whose content anyone
// may publish (hosts.js githubNamed names repository content apart). Exact
// hosts only, so `api.github.com` still counts; no link shorteners.
const ALLOWED_HOSTS = new Set(['github.com', 'lit.dev', 'developer.mozilla.org', 'json-schema.org', 'nodejs.org', 'babeljs.io', 'tseslint.com',
  'devblogs.microsoft.com', 'semver.org'])

const lower = severity => SEVERITIES[Math.min(SEVERITIES.indexOf(severity) + 1, SEVERITIES.length - 1)]

// Major (or 0.x minor) bump: a rewrite changes how files read and who
// publishes, and `^` ranges don't pull it in, as a hijacked release would want.
function npmMajorRelease(was, now) {
  const [a, b] = [was, now].map(version => /^v?(\d+)\.(\d+)\./u.exec(version ?? '')?.slice(1).map(Number))
  return Boolean(a && b) && (b[0] > a[0] || (a[0] === 0 && b[0] === 0 && b[1] > a[1]))
}

// Whether the file's named source map changed with it, as a build writes them
// together; an attack editing a built file leaves its map as it was.
function rebuiltWithMap(base, other, path, basePath) {
  const files = bundleFilesAsMap(other)
  const name = mapNamed(files.get(path))
  if (!name) return false
  const [map, was] = [files.get(besideFile(path, name)), bundleFilesAsMap(base)]
  return isSourceMap(map) && map !== was.get(besideFile(path, name)) && map !== was.get(besideFile(basePath, name))
}

const unreadableFinding = (major, files) => ({ severity: major || files.every(row => row.rebuilt) ? 'high' : 'critical', ...major ? { major } : {}, files })

// Hosts `other` names that `base` didn't, as `{ host, path, line, places }`.
// Unchanged files name nothing new, so only touched files are read.
function npmNewHosts(base, other, files) {
  const found = new Map(), known = npmVersionHosts(base)
  for (const path of new Set([...files.onlyOther, ...files.changed, ...npmWokenFiles(base, other, files)].map(row => row.path))) {
    for (const [host, line] of npmVersionFileRisk(other, path).hosts ?? []) {
      if (known.has(host) || ALLOWED_HOSTS.has(host)) continue
      const place = { path, line }
      if (found.has(host)) found.get(host).places.push(place)
      else found.set(host, { host, ...place, places: [place] })
    }
  }
  return [...found.values()]
}

// Whether `base`'s files (given only its `manifest`) could change the findings,
// which report only what `other`'s files add: if none of `other`'s holds anything,
// `base`'s don't matter, nor its install scripts unless a binding.gyp adds one,
// or `other` bundles a package with any, new unless `base` bundled it too, or
// its gyp files hold a command, new unless `base`'s did.
export function npmBaseFilesTell(other, manifest) {
  if (npmInstallScripts(other.npm.manifest, other.json.sources).length > 0
    && npmInstallScripts(manifest).length !== npmInstallScripts(manifest, ['binding.gyp']).length) return true
  if (npmBundledInstallScripts(other).length > 0 || npmGypCommands(other).length > 0) return true
  const loaded = npmLoadedScripts(other), sizes = bundleFileSizes(other)
  return [...bundleFilesAsMap(other).keys()].some(path => {
    const { runsCode, exfiltration, readability, hosts } = npmVersionFileRisk(other, path)
    const script = loaded.has(path)
    return Boolean(runsCode || exfiltration || readability.obfuscation) || npmHiddenCharacters(readability) > 0 || npmUnreadable(path, readability, script) || npmLargeCode(path, sizes.get(path), script)
      || npmBinaryCode(path, readability, script)
      || [...hosts?.keys() ?? []].some(host => !ALLOWED_HOSTS.has(host))
  })
}

// From dependencies.js npmFlagDependencyChanges (`base` null for none):
// `non-registry-deps`, and `unused-deps`, which npm installs all the same,
// install scripts and all, as a dependency added to run them would be.
export function npmDependencyFindings({ added, changed }, base) {
  const flagged = check => [...added, ...changed].filter(row => row.flags.some(flag => flag.check === check))
  const was = base ? npmDependencySpecs(base.npm.manifest) : null
  const fetched = flagged('source').map(row => ({ name: row.name, was: was?.get(row.name) ?? null, now: row.to ?? row.range }))
  const unimported = flagged('unimported').map(({ name, kind, range }) => ({ name, kind, range }))
  return [
    ...fetched.length > 0 ? [{ id: 'non-registry-deps', severity: 'high', dependencies: fetched }] : [],
    ...unimported.length > 0 ? [{ id: 'unused-deps', severity: 'high', dependencies: unimported }] : [],
  ]
}

// All findings against `base`, in reading order. A publisher change is a level
// lower in a major release, as a package changing hands with a rewrite is, and
// so is an install script added or changed, as a rewrite's own setup is. A
// `base` without files (`json` null, see npmBaseFilesTell) skips file findings.
export function npmCompareFindings(base, other, dependencies, standing = null) {
  const major = npmMajorRelease(base.npm.version, other.npm.version)
  const publisher = npmPublisherChange(base.npm.manifest, other.npm.manifest, standing)
  const trusted = npmTrustedPublisherLost(base.npm.manifest, other.npm.manifest)
  const scripts = npmInstallScriptsChange(base, other)
  const files = base.json ? npmFilesDiff(base, other) : null
  const hosts = files ? npmNewHosts(base, other, files) : []
  return [
    ...publisher ? [{ id: 'publisher', ...publisher, ...major ? { severity: lower(publisher.severity), major } : {} }] : [],
    ...npmProvenanceLost(base.npm.manifest, other.npm.manifest) ? [{ id: 'provenance-lost', severity: 'critical' }] : [],
    ...trusted ? [{ id: 'trusted-publisher-lost', severity: 'critical', ...trusted }] : [],
    ...scripts ? [{ id: 'install-scripts', ...scripts, ...major ? { severity: lower(scripts.severity), major } : {} }] : [],
    ...npmDependencyFindings(dependencies, base),
    ...files ? npmFileFindings(base, other, files, major) : [],
    ...hosts.length > 0 ? [{ id: 'new-hosts', severity: 'high', hosts }] : [],
  ]
}
