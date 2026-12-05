import { migrateStoredIgnores } from './ignored-triage.js'
import { adoptRepoUrls, state } from './state.ts'
import { saveBundle, saveFile } from './storage.js'
import { upsertWorkspace } from './workspaces.js'
import { saveTriage } from './triage.js'
import { analyzeContent, getKind, setCount } from './counts.js'
import { firstDescriptionLine } from './finding-lookup.js'
import { loadFindings } from '@preventive/report'
import { allowsReportIgnores, bucketOf, isReportIgnoreScoped, patchEntry, setReportIgnored } from './triage-entry.ts'

// Workspace import without DOM. Imported triage fills values the local side
// lacks; where both sides set different values, `conflictResolver` decides
// (local wins without one).

export { MAX_REPORTS_PER_EXPORT, isWorkspaceExport, readBundleBytes, parseWorkspaceBundleBytes, parseWorkspaceJson } from './workspace-format.js'

// Legacy exports carry `deleted: true` instead of `triage: 'deleted'`.
export function readImportedTriageBucket(entry) {
  return bucketOf(entry) ?? null
}

// `id → { severity, file, line, description }` for the conflict dialog.
async function buildImportedFindingLookup(reportEntries) {
  const lookup = new Map()
  for (const r of reportEntries ?? []) {
    if (typeof r?.content !== 'string') continue
    const report = await loadFindings(r.content)
    if (!report) continue
    for (const f of report.findings) {
      if (!f.id || lookup.has(f.id)) continue
      lookup.set(f.id, {
        severity: f.severity,
        file: f.file,
        line: f.line,
        description: firstDescriptionLine(f.description),
      })
    }
  }
  return lookup
}

// Non-conflicting changes apply immediately; per-property conflicts go to
// `conflictResolver` (local wins when it's omitted or returns null).
async function mergeTriage(triage, conflictResolver, findingLookup) {
  if (!triage || typeof triage !== 'object' || Array.isArray(triage)) return
  const map = state.triage
  const conflicts = []
  for (const [id, entry] of Object.entries(triage)) {
    if (!entry || typeof entry !== 'object') continue

    for (const property of ['color', 'comment', 'fix']) {
      const local = map.get(id)?.[property]
      const imported = typeof entry[property] === 'string' ? entry[property] : ''
      if (!imported || imported === local) continue
      if (local) conflicts.push({ id, property, local, imported })
      else patchEntry(map, id, { [property]: imported })
    }

    const importedTriage = readImportedTriageBucket(entry)
    const localTriage = bucketOf(map.get(id)) ?? null
    if (importedTriage && localTriage && localTriage !== importedTriage) {
      conflicts.push({ id, property: 'triage', local: localTriage, imported: importedTriage })
    } else if (importedTriage && !localTriage) {
      // Only shared ignored keeps per-report ignores alongside it.
      patchEntry(map, id, { triage: importedTriage, ...(importedTriage === 'ignored' ? {} : { ignoredReports: undefined }) })
    }

    // Tri-state: `false` is an explicit un-flag, adopted like `true`.
    const localFlag = map.get(id)?.flagged
    const importedFlag = typeof entry.flagged === 'boolean' ? entry.flagged : undefined
    if (importedFlag !== undefined && localFlag !== undefined && localFlag !== importedFlag) {
      conflicts.push({
        id, property: 'flagged',
        local: localFlag ? 'flagged' : 'not flagged',
        imported: importedFlag ? 'flagged' : 'not flagged',
      })
    } else if (importedFlag !== undefined && importedFlag !== localFlag) {
      patchEntry(map, id, { flagged: importedFlag })
    }

    // Per-report ignores union in, unless the id's triage state excludes them.
    const ignoredReports = Array.isArray(entry.ignoredReports) ? entry.ignoredReports : []
    if (allowsReportIgnores(map.get(id))) {
      for (const r of ignoredReports) {
        if (typeof r === 'string') setReportIgnored(map, id, r, true, isReportIgnoreScoped(entry, r))
      }
    }
  }
  if (conflicts.length > 0 && conflictResolver) {
    const decisions = await conflictResolver(conflicts, findingLookup ?? new Map())
    if (decisions) applyConflictDecisions(conflicts, decisions)
  }
  await saveTriage()
}

// The dialog takes user time, so an 'imported' decision whose local value
// has changed meanwhile is skipped: local was effectively re-chosen.
function applyConflictDecisions(conflicts, decisions) {
  for (const c of conflicts) {
    const key = `${c.id}:${c.property}`
    if (decisions[key] !== 'imported') continue
    if (currentLocalValue(c.id, c.property) !== c.local) continue
    if (c.property === 'triage') {
      patchEntry(state.triage, c.id, { triage: c.imported, ...(c.imported === 'ignored' ? {} : { ignoredReports: undefined }) })
    } else if (c.property === 'flagged') {
      patchEntry(state.triage, c.id, { flagged: c.imported === 'flagged' ? true : c.imported === 'not flagged' ? false : undefined })
    } else {
      patchEntry(state.triage, c.id, { [c.property]: c.imported })
    }
  }
}

// In the form `mergeTriage` recorded as a conflict's `local`.
function currentLocalValue(id, property) {
  const entry = state.triage.get(id)
  if (property === 'triage') return bucketOf(entry) ?? null
  if (property === 'flagged') return entry?.flagged === true ? 'flagged' : entry?.flagged === false ? 'not flagged' : ''
  return entry?.[property]
}

// Best effort per blob. saveBundle keys the bytes by the integrity it
// computes, never the claimed one, so a tampered blob can't take over a
// legitimate integrity. Bytes never go into the workspaces row.
async function persistImportedBundleBlobs(blobs) {
  if (!Array.isArray(blobs)) return
  for (const blob of blobs) {
    let bytes
    try {
      bytes = Uint8Array.fromBase64(blob.data)
    } catch (err) {
      console.warn(`Workspace import: failed to decode bundle ${blob.integrity}: ${err?.message ?? err}`)
      continue
    }
    try {
      const result = await saveBundle(blob.name, bytes)
      if (result?.integrity !== blob.integrity) {
        console.warn(`Workspace import: bundle ${blob.name} integrity mismatch (claimed ${blob.integrity}, computed ${result?.integrity})`)
      }
    } catch (err) {
      console.warn(`Workspace import: failed to save bundle ${blob.name}: ${err?.message ?? err}`)
    }
  }
}

// Returns the upserted workspace.
export async function applyWorkspaceImport(data, { conflictResolver } = {}) {
  // The workspace lists only the reports that saved.
  const savedNames = []
  for (const r of data.reports) {
    if (typeof r?.name !== 'string' || typeof r?.content !== 'string') continue
    try {
      await saveFile(r.name, r.content)
      const { count, source } = analyzeContent(r.content)
      // Keep the cached kind when the content doesn't name its source.
      setCount(r.name, count, source ?? getKind(r.name))
      savedNames.push(r.name)
    } catch (err) {
      console.warn(`Workspace import: failed to save ${r.name}: ${err.message}`)
    }
  }

  // Before the upsert, so the sidebar finds the bytes for its pointers.
  if (Array.isArray(data.bundleBlobs) && data.bundleBlobs.length > 0) {
    await persistImportedBundleBlobs(data.bundleBlobs)
  }

  // Merge triage BEFORE the upsert: its membership listener gap-fills
  // state.* from the sync chain, which would then surface as conflicts the
  // user never made.
  const hasIncomingTriage = data.triage && Object.keys(data.triage).length > 0
  const lookup = hasIncomingTriage
    ? await buildImportedFindingLookup(data.reports)
    : new Map()
  const migrated = await migrateStoredIgnores(data.triage, name => data.reports.find(report => report.name === name)?.content)
  await mergeTriage(migrated.entries, conflictResolver, lookup)

  // Older exports have no `bundles`: keep the target's own rather than
  // detaching them all. Other workspaces keep their claims either way.
  const bundlesProvided = Array.isArray(data.bundles)
  const ws = await upsertWorkspace({
    id: data.workspace.id,
    name: data.workspace.name,
    privateKey: data.workspace.privateKey,
    reports: savedNames,
    bundles: bundlesProvided ? data.bundles.filter((b) => typeof b === 'string' && b.length > 0) : undefined,
    preserveBundles: !bundlesProvided,
    createdAt: data.workspace.createdAt,
  })

  // Repo URLs for saved reports, adopted only where there is no local one
  // (checked under adoptRepoUrls' lock). Best effort: the import is done.
  const savedSet = new Set(savedNames)
  // Null-prototype: keys from the file must never reach `__proto__`.
  const offered = Object.create(null)
  if (data.repoUrls && typeof data.repoUrls === 'object') {
    for (const [name, url] of Object.entries(data.repoUrls)) {
      if (!savedSet.has(name) || typeof url !== 'string' || !url) continue
      offered[name] = url
    }
  }
  if (Object.keys(offered).length > 0) {
    try {
      await adoptRepoUrls(offered)
    } catch (err) {
      console.warn('Workspace import: failed to adopt per-report repository URLs:', err)
    }
  }

  return ws
}
