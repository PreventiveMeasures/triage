import { effectiveSeverity, revalidateKindOf } from '@preventive/report'
import { recordRevalidationCopies } from './revalidation-conflicts.js'

// Gap-fill a derived finding only within a mergeable row. Raw report copies
// remain intact so App and code modes can use different row partitions.
// Provenance stays with the first copy; corrected severity keeps per-report
// variants. Missing/null fields are gaps, never disagreements.
const KEEPS_ITS_OWN = new Set(['correctedSeverity', 'correctedSeverityReason', 'isApp', 'isUpstream', 'isSecurity', 'source'])

// Contradictory revalidate* answers disable App mode for this loaded set.
// Retain the first answer on the derived copy; the conflict dialog exposes all
// answers instead of presenting that arbitrary choice as the pass's verdict.
export function mergeDuplicateFields(survivor, dup) {
  if (!survivor || !dup || survivor === dup) return false
  let conflicted = false
  for (const [key, value] of Object.entries(dup)) {
    if (key.startsWith('_') || KEEPS_ITS_OWN.has(key)) continue
    if (value == null) continue
    // The stamp is compared as the app reads it (revalidateKindOf): a value it
    // can't read is no answer at all, so it neither blocks the other copy's
    // stamp nor takes the layer off a whole workspace for a typo.
    if (key === 'revalidate') {
      const theirs = revalidateKindOf(dup)
      if (!theirs) continue
      const mine = revalidateKindOf(survivor)
      if (!mine) survivor[key] = value
      else if (mine !== theirs) conflicted = true
      continue
    }
    const own = survivor[key]
    if (own == null) { survivor[key] = value; continue }
    if (key.startsWith('revalidate') && String(own).trim() !== String(value).trim()) conflicted = true
  }
  return conflicted
}

// Must run for every duplicate, including agreeing copies and missing-field
// fills, so the conflict dialog can name the reports that supplied a value.
// The derived copy opens as an App view where any copy does.
export function mergeReportDuplicateFields(survivor, dup, reportName, conflicts) {
  if (!survivor || !dup || survivor === dup) return
  if (dup._opensAsApp === true) survivor._opensAsApp = true
  if (survivor.correctedSeverity || dup.correctedSeverity) {
    survivor._correctedByReport ??= {
      [survivor._reportName ?? '']: { severity: effectiveSeverity(survivor), reason: survivor.correctedSeverityReason },
    }
    survivor._correctedByReport[reportName] = { severity: effectiveSeverity(dup), reason: dup.correctedSeverityReason }
  }
  const copies = recordRevalidationCopies(survivor, dup, reportName)
  if (mergeDuplicateFields(survivor, dup) || conflicts.has(survivor.id)) {
    conflicts.set(survivor.id, { finding: survivor, copies })
  }
}
