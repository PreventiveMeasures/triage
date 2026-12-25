// A dependency a version adds: its download tier, the last two weeks left out
// as a release that just pulled it in could account for them; and below the
// top 20,000, how new its package is (plain-crypto-js was 18 hours old for axios 1.14.1).
import { SEVERITIES } from '../files/stamps.js'
import { DAY_MS, npmDownloadTier, npmSettledDownloads, npmTierLow } from './downloads.js'

// A package with no download counted in the first week npm tells of (two to
// three months back) may be new since, whatever it counts now: downloads are
// cheap to fake, so its tier alone doesn't say it has been around.
const QUIET_START_DAYS = 7
const startsQuiet = ({ days }) => days.length >= QUIET_START_DAYS && days.slice(0, QUIET_START_DAYS).every(count => count === 0)

// `downloads` is null where npm counts none (new or private); `listed` is
// registry.js npmPublicFacts once read. `tier` is Infinity for an uncounted
// public package, null if not yet known; `wanted` asks for `listed`.
export function npmAddedDependency({ downloads, listed = null, published = [], unused = false }, now = Date.now()) {
  const settled = npmSettledDownloads(downloads, now)
  const counted = settled ? npmDownloadTier(settled) : null
  const wanted = !settled || unused || startsQuiet(settled) || (counted !== null && npmTierLow(counted))
  const tier = settled ? counted : listed && !listed.private ? Infinity : null
  const [was, open] = published
  const created = wanted && tier !== null && listed?.created && was && open && Date.parse(listed.created) > Date.parse(was) ? listed.created : null
  const installs = listed?.installs ? { ...listed.installs, new: Boolean(was && listed.installs.published && Date.parse(listed.installs.published) > Date.parse(was)) } : null
  return { tier, wanted, created, gap: created ? Date.parse(open) - Date.parse(created) : null, ...installs ? { installs } : {} }
}

// What grades a dependency by its package, new or unused alike; to be tuned
// as real packages are measured.
// Its package first published since the version compared with.
const NEW_PACKAGE = 'critical'
// The same, but its package out this long as the version came out: no longer
// new, as a release years after the one compared with may take up a package a
// year old. An attack's is hours or days old (plain-crypto-js 18 hours,
// flatmap-stream four days).
const SETTLED_PACKAGE_MS = 90 * DAY_MS
const SETTLED_PACKAGE = 'high'
// The version its spec installs published since then, running install scripts
// and not its package's latest: an old line revived to run them.
const REVIVED_LINE = 'critical'
// npm has its package for no one: unpublished, taken down, or never there.
const MISSING_PACKAGE = 'high'
// A new one whose installed version runs install scripts, its package past the
// top 20,000 or its downloads not counted.
const UNPOPULAR_SCRIPTS = 'high'
// A new one graded below this is not listed.
const LEAST_LISTED = 'moderate'
// How many levels lower a sibling (npmSiblingDependency) is graded.
const SIBLING_LEVELS = 1

const lower = severity => SEVERITIES[Math.min(SEVERITIES.indexOf(severity) + SIBLING_LEVELS, SEVERITIES.length - 1)]
// Among the top 20,000, where its downloads are told.
const popular = told => Boolean(told?.level) && !npmTierLow(told.tier ?? Infinity)

// A package's `@scope`, or null for an unscoped one.
export const npmScopeOf = name => typeof name === 'string' && name.startsWith('@') && name.includes('/') ? name.slice(0, name.indexOf('/')) : null

// Whether a dependency is a sibling: its registry package (`opens`) in one of
// `scopes`, those its dependent's publishers already publish under or depend
// on (assess.js siblingScopes), and the version its spec installs running no
// install scripts. A sibling is graded a level lower, as a monorepo adding one
// is ordinary (`@fluojs/diagnostics` to `@fluojs/email`, a platform's
// `@esbuild/…` to esbuild); not passed over, as whoever can publish a package
// can often publish a sibling.
export const npmSiblingDependency = (scopes, told) => scopes.has(npmScopeOf(told?.opens)) && !told?.installs?.scripts

// A dependency new since the version compared with (assess.js `new-deps`),
// whether or not anything imports it; null for one that calls for no look.
// `sibling` is npmSiblingDependency's, which never holds with install scripts.
export function npmNewDependencySeverity(told, sibling = false) {
  const { scripts, new: anew, version, latest } = told?.installs ?? {}
  const eased = severity => sibling ? lower(severity) : severity
  const severity = scripts && anew && version !== latest ? REVIVED_LINE
    : told?.created ? eased(told.gap >= SETTLED_PACKAGE_MS ? SETTLED_PACKAGE : NEW_PACKAGE) : told?.missing ? eased(MISSING_PACKAGE)
    : scripts && !popular(told) ? UNPOPULAR_SCRIPTS : null
  return severity !== null && SEVERITIES.indexOf(severity) <= SEVERITIES.indexOf(LEAST_LISTED) ? severity : null
}

// An unused dependency (compare.js `unused-deps`). A new non-latest version with
// install scripts is an old line revived to run them; popular ones (top 20,000)
// are usually peers or tool config deps like eslint. A `sibling`
// (npmSiblingDependency) is graded a level lower where its package is new.
export function npmUnusedDependencySeverity(told, kept, sibling = false) {
  if (kept) return 'moderate'
  const { scripts, new: anew, version, latest } = told?.installs ?? {}
  if (scripts && anew && version !== latest) return REVIVED_LINE
  if (told?.created) return sibling ? lower(NEW_PACKAGE) : NEW_PACKAGE
  if (scripts || told?.missing) return 'high'
  return popular(told) ? 'moderate' : 'high'
}
