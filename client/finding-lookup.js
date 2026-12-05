import { state } from './state.ts'

// Per-finding metadata for the triage conflict dialogs.

export function firstDescriptionLine(text) {
  if (!text) return ''
  return text.split('\n').find((line) => line.trim())?.trim() ?? ''
}

// `id → { severity, file, line, description }` for the conflicting ids,
// from the reports already loaded.
export function buildFindingLookupForLoadedReports(conflicts) {
  const wanted = new Set(conflicts.map((c) => c.id))
  const lookup = new Map()
  for (const r of state.reports) {
    for (const g of r.groups) {
      for (const f of g) {
        const id = f.id ?? String(f._id)
        if (!wanted.has(id) || lookup.has(id)) continue
        lookup.set(id, {
          severity: f.severity,
          file: f.file,
          line: f.line,
          description: firstDescriptionLine(f.description),
        })
        if (lookup.size === wanted.size) return lookup
      }
    }
  }
  return lookup
}
