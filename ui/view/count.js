// Counts as text: grouped as en-US writes them, whatever the reader's locale.
export const grouped = value => value.toLocaleString('en-US')
export const plural = (count, one, many = `${one}s`) => `${grouped(count)} ${count === 1 ? one : many}`
// `plural`, its digits not grouped.
export const plainPlural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`
