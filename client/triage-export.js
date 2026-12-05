import { gunzipToText, gzipText } from '../common/gzip.js'
import { allowsReportIgnores, bucketOf, isReportIgnoreScoped, patchEntry, setReportIgnored } from './triage-entry.ts'
import { importRepoUrls, readRepoUrlMap, state } from './state.ts'
import { SESSION_ID_RE, buildPersistedTriageEntries, migrateLocalStoredIgnores, saveTriage } from './triage.js'

// The global triage backup: every persisted triage entry and repo URL, no
// reports (unlike `client/workspace-export.js`). The dialog lives in
// `ui/view/triage-export-dialog.js`.

const EXPORT_VERSION = 1

// Repo URLs come through secure-storage, which decrypts under an enabled
// vault; `state.repoUrl` holds only the active report's.
export function buildTriageExportPayload() {
  const triage = buildPersistedTriageEntries()
  return {
    version: EXPORT_VERSION,
    exportedAt: new Date().toISOString(),
    triage,
    repoUrls: readRepoUrlMap(),
  }
}

// Sorts chronologically; colons and dots are illegal in Windows names.
function timestampFilename() {
  const dt = new Date().toISOString().replaceAll(/[:.]/gu, '-').slice(0, 19)
  return `deepview-triage-${dt}.json.gz`
}

export async function buildTriageExportGzip() {
  const payload = buildTriageExportPayload()
  const blob = new Blob([await gzipText(JSON.stringify(payload))])
  return { blob, filename: timestampFilename() }
}

export async function parseTriageExportGzip(file) {
  let text
  try {
    text = await gunzipToText(new Uint8Array(await file.arrayBuffer()))
  } catch (err) {
    throw new Error(`Failed to gunzip: ${err.message}`, { cause: err })
  }
  let payload
  try {
    payload = JSON.parse(text)
  } catch (err) {
    throw new Error(`Failed to parse JSON: ${err.message}`, { cause: err })
  }
  if (!payload || typeof payload !== 'object') throw new Error('Invalid backup file (not an object)')
  if (payload.version !== EXPORT_VERSION) {
    throw new Error(`Unsupported backup version: ${payload.version} (expected ${EXPORT_VERSION})`)
  }
  if (!payload.triage || typeof payload.triage !== 'object') {
    throw new Error('Backup is missing the `triage` map')
  }
  if (!payload.repoUrls || typeof payload.repoUrls !== 'object') {
    throw new Error('Backup is missing the `repoUrls` map')
  }
  return payload
}

// `mode`: 'replace' drops persisted entries first; 'prefer-imported' and
// 'prefer-current' merge, the named side winning collisions. Session-only
// ids are never touched: they aren't in backups and hold live triage.
export async function applyTriageImport(payload, mode) {
  if (!['replace', 'prefer-imported', 'prefer-current'].includes(mode)) {
    throw new Error(`Unknown merge mode: ${mode}`)
  }
  // Validated before any mutation, so a bad payload never half-applies.
  if (!payload || typeof payload !== 'object') {
    throw new Error('Invalid payload: not an object')
  }
  if (!payload.triage || typeof payload.triage !== 'object' || Array.isArray(payload.triage)) {
    throw new Error('Invalid payload: missing or non-object `triage`')
  }
  if (!payload.repoUrls || typeof payload.repoUrls !== 'object' || Array.isArray(payload.repoUrls)) {
    throw new Error('Invalid payload: missing or non-object `repoUrls`')
  }
  const imported = payload.triage
  const map = state.triage

  if (mode === 'replace') {
    for (const id of [...map.keys()]) {
      if (!SESSION_ID_RE.test(id)) map.delete(id)
    }
  }

  const keepCurrent = mode === 'prefer-current'

  for (const [id, v] of Object.entries(imported)) {
    if (SESSION_ID_RE.test(id)) continue
    if (!v || typeof v !== 'object') continue

    if (typeof v.color === 'string' && v.color && (!keepCurrent || !map.get(id)?.color)) {
      patchEntry(map, id, { color: v.color })
    }
    const triageVal = bucketOf(v)
    if (triageVal && (!keepCurrent || !bucketOf(map.get(id)))) {
      patchEntry(map, id, { triage: triageVal })
    }
    if (typeof v.comment === 'string' && v.comment && (!keepCurrent || !map.get(id)?.comment)) {
      patchEntry(map, id, { comment: v.comment })
    }
    if (typeof v.fix === 'string' && v.fix && (!keepCurrent || !map.get(id)?.fix)) {
      patchEntry(map, id, { fix: v.fix })
    }
    // `false` is a tombstone, so prefer-current fills only an unset flag.
    if (typeof v.flagged === 'boolean' && (!keepCurrent || map.get(id)?.flagged === undefined)) {
      patchEntry(map, id, { flagged: v.flagged })
    }
    // Report ignores are exclusive with other triage states.
    if (Array.isArray(v.ignoredReports) && allowsReportIgnores(map.get(id))) {
      for (const r of v.ignoredReports) {
        if (typeof r !== 'string') continue
        setReportIgnored(map, id, r, true, isReportIgnoreScoped(v, r))
      }
    }
  }

  await migrateLocalStoredIgnores()
  await saveTriage()

  // Best-effort: triage has already landed, so a repo-URL failure (say, a
  // sibling tab locking the vault) is reported rather than thrown.
  let repoUrlsApplied = 0
  let repoUrlError = null
  try {
    await importRepoUrls(payload.repoUrls, mode)
    repoUrlsApplied = Object.keys(payload.repoUrls).length
  } catch (err) {
    console.warn('applyTriageImport: repo-URL import failed:', err)
    repoUrlError = err
  }

  return {
    triageEntries: Object.keys(imported).length,
    repoUrls: repoUrlsApplied,
    repoUrlError,
  }
}
