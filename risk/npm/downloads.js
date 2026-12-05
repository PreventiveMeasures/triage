// A package's daily downloads from npm's API (`{ start, end, days }`): by week
// and month, and the popularity tier they put it in.

export const DAY_MS = 24 * 60 * 60_000
export const dayOf = (start, offset) => new Date(Date.parse(start) + offset * DAY_MS)

// 7-day weeks ending on the last day, oldest first, without a partial oldest
// week: `{ from, to, total }`, dates as `Date`s.
export function npmDownloadWeeks(downloads) {
  const weeks = []
  if (!downloads?.days) return weeks
  for (let end = downloads.days.length - 1; end >= 6; end -= 7) {
    let total = 0
    for (let day = end - 6; day <= end; day++) total += downloads.days[day]
    weeks.push({ from: dayOf(downloads.start, end - 6), to: dayOf(downloads.start, end), total })
  }
  return weeks.toReversed()
}

// Whole calendar months (UTC), oldest first, as npmDownloadWeeks has them.
export function npmDownloadMonths(downloads) {
  const months = []
  if (!downloads?.days) return months
  const start = Date.parse(downloads.start)
  let month = null
  downloads.days.forEach((count, i) => {
    const day = new Date(start + i * DAY_MS)
    if (day.getUTCDate() === 1) {
      month = { from: day, to: day, total: 0 }
      months.push(month)
    }
    if (month) { month.total += count; month.to = day }
  })
  const last = months.at(-1)
  if (last && new Date(last.to.getTime() + DAY_MS).getUTCDate() !== 1) months.pop()
  return months
}

// Weekly downloads to rank in npm's top N: download-counts' Feb 2026 snapshot
// grown by nearby ranks' median growth to Sep–Oct 2026. An estimate, to be
// revisited. Below the last, a package is unpopular (Infinity).
const TIERS = [
  [10, 550e6], [20, 405e6], [50, 285e6], [100, 225e6], [200, 165e6], [500, 95e6], [1000, 50e6], [2000, 20e6], [5000, 4e6],
  [10_000, 850e3], [20_000, 155e3], [50_000, 18e3], [100_000, 2e3], [Infinity, 0],
]

// By the best of the latest six weeks, so a day npm failed to count or a
// holiday doesn't lower it. Null without a week.
export function npmDownloadTier(downloads) {
  const latest = npmDownloadWeeks(downloads).slice(-6)
  if (latest.length === 0) return null
  const most = Math.max(...latest.map(week => week.total))
  return TIERS.find(([, from]) => most >= from)[0]
}

// A tier's tint, from solid green to red for a package few would notice changing.
export const npmTierLevel = tier => tier <= 200 ? 'is-solid' : tier <= 5000 ? 'is-top' : tier <= 20_000 ? 'is-mid' : tier <= 100_000 ? 'is-low' : 'is-unpopular'
// A dependency's downloads without the latest two weeks, which a release that
// just pulled it in could account for alone.
const DEPENDENCY_DAYS_LEFT_OUT = 14
export function npmSettledDownloads(downloads, now = Date.now()) {
  if (!downloads) return null
  const first = Math.floor(Date.parse(downloads.start) / DAY_MS), last = Math.floor(now / DAY_MS) - 1 - DEPENDENCY_DAYS_LEFT_OUT
  const days = downloads.days.slice(0, Math.max(0, last - first + 1))
  return { start: downloads.start, end: new Date((first + days.length - 1) * DAY_MS).toISOString().slice(0, 10), days }
}

// Past the top 20,000: few would notice it changing.
export const npmTierLow = tier => tier > 20_000
