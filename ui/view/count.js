// Counts as text: grouped as en-US writes them, whatever the reader's locale.
export const grouped = value => value.toLocaleString('en-US')
export const plural = (count, one, many = `${one}s`) => `${grouped(count)} ${count === 1 ? one : many}`
// `ms` as a time past, in whole minutes, hours or days: `3 hours ago`.
export function timeAgo(ms) {
  const minutes = Math.max(0, Math.floor(ms / 60_000))
  const hours = Math.floor(minutes / 60)
  return `${minutes < 60 ? plural(minutes, 'minute') : hours < 24 ? plural(hours, 'hour') : plural(Math.floor(hours / 24), 'day')} ago`
}
// A day (`Jan 2, 2026`) in the reader's time zone; '' for no time.
export const shortDate = at => at == null ? '' : new Date(at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
// `plural`, its digits not grouped.
export const plainPlural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`
