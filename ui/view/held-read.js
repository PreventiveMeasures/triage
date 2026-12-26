// `data` entries are `{ status, until }`. A 'ready' entry gone stale is shown
// while read again, never blanked: a failure keeps it, read again `retryMs`
// after, or as `retry` has it. One made fresh meanwhile (by reading its next
// page) keeps what it holds, unless `renews`: `ready(answer, held)` then adds
// the answer to what is held.
export function heldRead(data, key, ask, { ready, failed, settled = () => {}, retryMs, retry = shown => { shown.until = Date.now() + retryMs }, renews = false, repaint }) {
  const held = data.get(key)
  if (held && Date.now() < held.until) return held
  const shown = held?.status === 'ready' ? held : null
  if (shown?.rereading) return shown
  const pending = shown ?? { status: 'loading', until: Number.POSITIVE_INFINITY }
  if (shown) shown.rereading = true
  else data.set(key, pending)
  ask().then(answer => {
    if (data.get(key) !== pending || (shown && !renews && Date.now() < shown.until)) return null
    const entry = ready(answer, shown)
    data.set(key, entry)
    settled(entry)
    return null
  }, err => {
    if (data.get(key) !== pending) return null
    if (shown) {
      if (err?.name !== 'AbortError') retry(shown)
      return null
    }
    const entry = failed(err)
    if (entry) data.set(key, entry)
    else data.delete(key)
    return null
  }).finally(() => {
    if (shown) shown.rereading = false
    repaint()
  })
  return pending
}
