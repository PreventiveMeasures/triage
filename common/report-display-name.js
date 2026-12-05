// Strip the bucket-marker suffixes ingest adds at drop time; `.codex` names
// are `org__repo:scan-suffix.codex`, shown as `org/repo:scan-suffix`.
export function displayName(name) {
  const lower = name.toLowerCase()
  // New names keep spaces; older imports also encoded spaces and separators.
  if (lower.endsWith('.generic-md')) {
    const stem = name.slice(0, -'.generic-md'.length)
    try { return decodeURIComponent(stem) } catch { return stem }
  }
  if (lower.endsWith('.codex')) return name.slice(0, -'.codex'.length).replaceAll('__', '/')
  return name
}
