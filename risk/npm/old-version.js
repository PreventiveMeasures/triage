// The version to compare an open one with (assess.js `oldVersion: true`): the
// one most likely free of an attack, since comparing with an attack's own
// earlier version would hide what it injected. Chosen from npm's document alone.
import { DAY_MS } from './downloads.js'
import { npmAccountStanding } from './release.js'

// Attacks are mostly pulled within days, publish their versions within days
// of each other, and npm removes those it finds.
const SETTLED_MS = 30 * DAY_MS
const CLOSE_MS = 7 * DAY_MS
const REMOVED_MS = DAY_MS

// `{ core, pre }` as semver takes a version (safe-integer parts), or null.
const VERSION = /^(0|[1-9]\d{0,15})\.(0|[1-9]\d{0,15})\.(0|[1-9]\d{0,15})(?:-([\da-z-]+(?:\.[\da-z-]+)*))?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?$/iu
function parsed(version) {
  const match = VERSION.exec(version)
  const core = match?.slice(1, 4).map(Number)
  return core?.every(Number.isSafeInteger) ? { core, pre: match[4]?.split('.') ?? [] } : null
}

// Semver precedence.
function compared(a, b) {
  const core = a.core.findIndex((part, at) => part !== b.core[at])
  if (core !== -1) return a.core[core] - b.core[core]
  if (a.pre.length === 0 || b.pre.length === 0) return b.pre.length - a.pre.length
  for (let at = 0; at < Math.max(a.pre.length, b.pre.length); at++) {
    const x = a.pre[at], y = b.pre[at]
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1
    if (x === y) continue
    const xNumber = /^\d+$/u.test(x), yNumber = /^\d+$/u.test(y)
    if (xNumber !== yNumber) return xNumber ? -1 : 1
    if (xNumber && x.length !== y.length) return x.length - y.length
    return x < y ? -1 : 1
  }
  return 0
}

// The highest lower version (a release, unless the open one is a prerelease)
// that survives each preference in turn; a preference no version meets is
// skipped. Accounts rank by standing when the open version was published.
const RANKS = { new: 0, maintainer: 1, known: 2 }
export function npmOldVersion(version, releases, now) {
  const open = releases.find(row => row.version === version && !row.removed)
  const at = open && parsed(version)
  if (!at) return null
  const prefer = (rows, wanted) => { const kept = rows.filter(wanted); return kept.length > 0 ? kept : rows }
  const time = row => row.published === null ? Number.NaN : Date.parse(row.published)
  const opened = time(open)
  const versions = releases.flatMap(row => { const of = parsed(row.version); return of ? [{ ...row, of }] : [] })
  const removed = versions.filter(row => row.removed).map(time).filter(Number.isFinite)
  const standing = npmAccountStanding(releases, open.published)
  const rank = row => row?.publisher ? RANKS[standing(row.publisher, row.known)] : RANKS.new
  const own = rank(open)
  let rows = prefer(versions.filter(row => !row.removed && compared(row.of, at) < 0).toSorted((a, b) => compared(b.of, a.of)),
    row => row.of.pre.length === 0 || at.pre.length > 0)
  // A new account may have published more than one version of an attack.
  if (open.publisher && own === RANKS.new) rows = prefer(rows, row => row.publisher !== open.publisher)
  // One published since (a backport) is no version it came from.
  rows = prefer(rows, row => time(row) < opened)
  // A package taken from its maintainers: keep to their standing or higher.
  const top = rank(rows[0])
  if (open.publisher && top > own) rows = rows.filter(row => rank(row) >= top)
  rows = prefer(rows, row => removed.every(gone => Math.abs(time(row) - gone) >= REMOVED_MS))
  // A week apart and a month old; another known account's are trusted however
  // new, another maintainer's held to the week. Its own account may be the one taken.
  const vouched = row => row.publisher === open.publisher ? RANKS.new : rank(row)
  rows = prefer(prefer(rows, row => vouched(row) === RANKS.known || Math.abs(time(row) - opened) >= CLOSE_MS),
    row => vouched(row) >= RANKS.maintainer || now - time(row) >= SETTLED_MS)
  return prefer(rows, row => !row.deprecated)[0]?.version ?? null
}

// When time alone could next change npmOldVersion's pick for `version`, as the
// next of `releases` below it settles (SETTLED_MS); null where none is yet to.
export function npmOldVersionSettles(version, releases, now) {
  const open = parsed(version)
  return releases.reduce((next, row) => {
    const at = Date.parse(row.published) + SETTLED_MS, of = parsed(row.version)
    return open && of && compared(of, open) < 0 && at > now && (next === null || at < next) ? at : next
  }, null)
}
