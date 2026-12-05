// A dependency a version adds: its download tier, the last two weeks left out
// as a release that just pulled it in could account for them; and below the
// top 20,000, how new its package is (plain-crypto-js was 18 hours old for axios 1.14.1).
import { npmDownloadTier, npmSettledDownloads, npmTierLow } from './downloads.js'

// `downloads` is null where npm counts none (a new or private package);
// `listed` (registry.js npmPublicFacts) once its version list is read;
// `published` the compared and open versions' times. `tier` is Infinity for an
// uncounted public package, null if not yet known; `wanted` asks for its version
// list; `gap` is negative when the package came after the open version.
export function npmAddedDependency({ downloads, listed = null, published = [], unused = false }, now = Date.now()) {
  const settled = npmSettledDownloads(downloads, now)
  const counted = settled ? npmDownloadTier(settled) : null
  const wanted = !settled || unused || (counted !== null && npmTierLow(counted))
  const tier = settled ? counted : listed && !listed.private ? Infinity : null
  const [was, open] = published
  const created = wanted && tier !== null && listed?.created && was && open && Date.parse(listed.created) > Date.parse(was) ? listed.created : null
  const installs = listed?.installs ? { ...listed.installs, new: Boolean(was && listed.installs.published && Date.parse(listed.installs.published) > Date.parse(was)) } : null
  return { tier, wanted, created, gap: created ? Date.parse(open) - Date.parse(created) : null, ...installs ? { installs } : {} }
}

// An unused dependency (compare.js `unused-deps`): moderate if `kept` from the
// compared version; critical if its package is new, or a new non-latest
// version with install scripts installs (an old line revived to run them);
// high for install scripts or a `missing` package; moderate in the top 20,000
// (peers and tool config deps like eslint); else high.
export function npmUnusedDependencySeverity(told, kept) {
  if (kept) return 'moderate'
  const { scripts, new: anew, version, latest } = told?.installs ?? {}
  if (told?.created || (scripts && anew && version !== latest)) return 'critical'
  if (scripts || told?.missing) return 'high'
  return told?.level && !npmTierLow(told.tier ?? Infinity) ? 'moderate' : 'high'
}
