// Triage garbage collection and the pre-deletion impact analysis, for the
// report-delete flows.
import { state } from './state.ts'
import { bucketOf, isReportIgnored, patchEntry, setReportIgnored } from './triage-entry.ts'
import { SESSION_ID_RE, saveTriage } from './triage.js'
import { listFiles, readFileFresh } from './storage.js'
import { loadFindings } from '@preventive/report'

// Read failures propagate: pruning keys a destructive decision on these ids,
// and an unreadable report would orphan all of its triage. Only a file
// deleted since `listFiles` (say, by a sibling tab) is skipped.
function isReadFileNotFound(err) {
  return err?.name === 'NotFoundError'
    || (typeof err?.message === 'string' && err.message.startsWith('File not found:'))
}
async function collectReachableIds(names) {
  const ids = new Set()
  for (const name of names) {
    let content
    try {
      // `readFile` may return a kept text without findings a sibling tab has imported since.
      content = await readFileFresh(name)
    } catch (err) {
      if (isReadFileNotFound(err)) continue
      throw new Error(`Failed to read ${name}: ${err.message}`, { cause: err })
    }
    if (content == null) continue
    // A file that isn't a report is skipped, so it can't block deletion.
    const report = await loadFindings(content)
    if (!report) continue
    for (const f of report.findings) if (f.id) ids.add(f.id)
  }
  return ids
}

// Session-only ids don't survive a reload, so they never count.
function collectPersistedTriageIds() {
  const ids = new Set()
  for (const id of state.triage.keys()) {
    if (!SESSION_ID_RE.test(id)) ids.add(id)
  }
  return ids
}

// Of the persisted triage on the reports to delete, how much no kept report
// reaches (orphaned) and how much one does (shared). Throws on read failure,
// so the dialog never offers to wipe orphans it miscounted.
export async function analyzeTriageImpact(deletedReportNames) {
  const persisted = collectPersistedTriageIds()
  if (persisted.size === 0) return { orphanedCount: 0, sharedCount: 0 }
  const deletedIds = await collectReachableIds(deletedReportNames)
  const persistedInDeleted = [...persisted].filter((id) => deletedIds.has(id))
  if (persistedInDeleted.length === 0) return { orphanedCount: 0, sharedCount: 0 }
  const allFiles = await listFiles()
  const deletedSet = new Set(deletedReportNames)
  const keptFiles = allFiles.filter((n) => !deletedSet.has(n))
  const keptIds = await collectReachableIds(keptFiles)
  let orphanedCount = 0
  let sharedCount = 0
  for (const id of persistedInDeleted) {
    if (keptIds.has(id)) sharedCount++
    else orphanedCount++
  }
  return { orphanedCount, sharedCount }
}

// Drops triage (and report ignores) no stored report reaches, after the
// delete lands. Session-only ids stay. Throws on read failure, as an empty
// reachable set would wipe every entry and sync the loss to peers.
export async function pruneOrphanTriage() {
  // Snapshot before awaiting: entries added meanwhile wait for the next prune.
  const snapIds = new Set(state.triage.keys())
  const snapIgnored = []
  for (const [id, entry] of state.triage) {
    if (entry.ignoredReports) {
      for (const report of entry.ignoredReports) snapIgnored.push({ id, report })
    }
  }
  const names = await listFiles()
  const nameSet = new Set(names)
  const reachable = await collectReachableIds(names)
  let changed = false
  for (const id of snapIds) {
    if (SESSION_ID_RE.test(id)) continue
    if (reachable.has(id)) continue
    // Re-read: another tab may have dropped it since. Ignores go below.
    const cur = state.triage.get(id)
    // A flag-only orphan counts too, `false` tombstone included.
    if (!cur || !(cur.color || bucketOf(cur) || cur.comment || cur.fix || cur.flagged !== undefined)) continue
    if (patchEntry(state.triage, id, { color: undefined, triage: undefined, comment: undefined, fix: undefined, flagged: undefined, deleted: undefined })) {
      changed = true
    }
  }
  for (const { id, report } of snapIgnored) {
    if (SESSION_ID_RE.test(id)) continue
    if (reachable.has(id) && nameSet.has(report)) continue
    if (!isReportIgnored(state.triage, id, report)) continue
    if (setReportIgnored(state.triage, id, report, false)) changed = true
  }
  if (changed) await saveTriage()
}
