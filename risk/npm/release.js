// Release findings beside a version's files, from its manifest (manifest.js):
// too new, publisher changed, provenance lost, install scripts added or changed.
import { DAY_MS } from './downloads.js'
import { npmInstallScripts } from './install-scripts.js'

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

// Install scripts `other` adds or changes against `base` (each
// `{ manifest, paths }`): `{ was, now, flagged }`, or null. Dropped ones aren't flagged.
export function npmInstallScriptsChange(base, other) {
  const scripts = ({ manifest, paths }) => new Map(npmInstallScripts(manifest, paths))
  const now = scripts(other), was = scripts(base)
  const flagged = [...now].filter(([script, command]) => was.get(script) !== command).map(([script]) => script)
  return flagged.length === 0 ? null : { was, now, flagged }
}
