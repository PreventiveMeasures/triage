// A copy of `set` with `key` (`on`) or without it, the other way round unless told which.
export const toggled = (set, key, on = !set.has(key)) => {
  const next = new Set(set)
  if (on) next.add(key)
  else next.delete(key)
  return next
}
