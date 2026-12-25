// Release findings beside a version's files, from its manifest (manifest.js):
// too new, publisher changed, provenance lost, install scripts added or changed.
import { DAY_MS } from './downloads.js'
import { npmBundledInstallScripts, npmInstallScripts, npmNativeBuild } from './install-scripts.js'

// A compromised release is mostly found and pulled within days. A caller's
// own packages take 0: trusted however new.
export const DEFAULT_MINIMUM_RELEASE_AGE = 14 * DAY_MS

// `published` is an ISO time.
export const npmTooNew = (published, { minimumReleaseAge = DEFAULT_MINIMUM_RELEASE_AGE, now = Date.now() } = {}) =>
  minimumReleaseAge > 0 && typeof published === 'string' && now - Date.parse(published) < minimumReleaseAge

// An account given a package to take it over publishes its attack within weeks.
const TENURE_MS = 90 * DAY_MS

// `(account, known) => standing` at time `at`: `known`, `maintainer` (published
// it TENURE_MS before, or first), else `new`. First only when certain: no other
// or unnamed publisher ties the earliest time, and every untimed version is its.
export function npmAccountStanding(releases, at) {
  const since = new Map()
  let earliest = null
  for (const { publisher, published } of releases) {
    const time = Date.parse(published)
    if (Number.isNaN(time)) continue
    if (publisher && !(since.get(publisher) <= time)) since.set(publisher, time)
    if (earliest === null || time < earliest.time) earliest = { publisher, time }
    else if (time === earliest.time && publisher !== earliest.publisher) earliest.publisher = null
  }
  const first = earliest?.publisher && releases.every(({ publisher, published }) => publisher === earliest.publisher || !Number.isNaN(Date.parse(published)))
    ? earliest.publisher : null
  return (account, known) => known ? 'known' : account && (account === first || Date.parse(at) - since.get(account) >= TENURE_MS) ? 'maintainer' : 'new'
}

// A change of publishing account, as when a package is taken over; null for
// none. Critical when a known account gave way to one that isn't, moderate
// when the new one is known or a maintainer (`standing`, npmAccountStanding's).
export function npmPublisherChange(from, to, standing = null) {
  const now = to?.publisher, was = from?.publisher
  if (!was || !now || was === now) return null
  const nowKnown = to.knownAccounts?.includes(now) === true, wasKnown = from.knownAccounts?.includes(was) === true
  const told = standing ? { wasStanding: standing(was, wasKnown), nowStanding: standing(now, nowKnown) } : {}
  return { was, now, wasKnown, nowKnown, ...told, severity: nowKnown || told.nowStanding === 'maintainer' ? 'moderate' : wasKnown ? 'critical' : 'high' }
}

// A version published by hand with a stolen token has no provenance.
export const npmProvenanceLost = (from, to) => Boolean(from?.provenance && !to?.provenance)

// Install scripts `other` adds or changes against `base` (versions):
// `{ severity, was, now, flagged, bundled }`, or null. `flagged` its own, by
// npm's document; `bundled` its bundled packages', each with what ran before
// (`was`) where it changed, a `base` whose files weren't read bundling none
// (compare.js npmBaseFilesTell reads them where `other` bundles any). Critical
// where any runs something other than a known native build. Dropped ones
// aren't flagged.
export function npmInstallScriptsChange(base, other) {
  const scripts = version => new Map(npmInstallScripts(version.npm.manifest, version.json?.sources))
  const now = scripts(other), was = scripts(base)
  const flagged = [...now].filter(([script, command]) => was.get(script) !== command).map(([script]) => script)
  const keyOf = row => `${row.path}\0${row.script}`
  const before = new Map(npmBundledInstallScripts(base).map(row => [keyOf(row), row.command]))
  const bundled = npmBundledInstallScripts(other).filter(row => before.get(keyOf(row)) !== row.command)
    .map(row => before.has(keyOf(row)) ? { ...row, was: before.get(keyOf(row)) } : row)
  if (flagged.length === 0 && bundled.length === 0) return null
  const built = [...flagged.map(script => now.get(script)), ...bundled.map(row => row.command)].every(command => command.trim() === '' || npmNativeBuild(command))
  return { severity: built ? 'high' : 'critical', was, now, flagged, bundled }
}
