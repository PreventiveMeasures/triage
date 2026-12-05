// Renames DeepSec markdown that an earlier build stored as `.deepseek` back
// to `.md`, carrying everything keyed by filename along with it. Idempotent;
// concurrent callers share one run.
import { deleteFile, listFiles, readFile, saveFile } from './storage.js'
import { analyzeContent, getCount, removeCount, setCount } from './counts.js'
import { addReportToWorkspace, listWorkspaces, removeReportFromWorkspace } from './workspaces.js'
import { loadRepoUrlFor, saveRepoUrlFor, state } from './state.ts'
import { ensureTriageLoaded, saveTriage } from './triage.js'
import { getItem as getSecureItem, setItem as setSecureItem } from './secure-storage.js'
import { isReportIgnoreScoped, setReportIgnored } from './triage-entry.ts'
import { decodeReportLocation, encodeReportLocation } from './report-location.js'

// Duplicated from ingest.js (importing it would be circular): keep in sync.
const LAST_FILE_KEY = 'deepview.lastFile'

let migrationPromise = null

export function migrateLegacyFilenames() {
  if (!migrationPromise) {
    migrationPromise = run()
    // A failed run is retried by the next call rather than memoised.
    migrationPromise.catch(() => { migrationPromise = null })
  }
  return migrationPromise
}

async function run() {
  // Membership changes look "newly attached" to sync hydration, which would
  // then override local triage that hasn't loaded yet.
  try { await ensureTriageLoaded() } catch {}
  // Uncaught, so a failure isn't memoised as a completed migration.
  const names = await listFiles()
  const nameSet = new Set(names)
  const filesOnDiskAtStart = new Set(names)
  const renamed = new Set()
  for (const name of names) {
    if (!name.toLowerCase().endsWith('.deepseek')) continue
    const target = name.slice(0, -'.deepseek'.length) + '.md'
    // Never overwrite an existing `.md`.
    if (nameSet.has(target)) continue
    let content
    try {
      content = await readFile(name)
      await saveFile(target, content)
      await deleteFile(name)
    } catch (err) {
      console.warn(`migrate: failed to rename ${name} -> ${target}`, err)
      continue
    }
    nameSet.delete(name)
    nameSet.add(target)
    renamed.add(name)

    const oldCount = getCount(name)
    removeCount(name)
    const { count, source } = analyzeContent(content)
    setCount(target, oldCount === undefined ? count : oldCount, source)

    const repoUrl = loadRepoUrlFor(name)
    if (repoUrl) {
      saveRepoUrlFor(name, '')
      saveRepoUrlFor(target, repoUrl)
    }

    let renamedIgnores = false
    for (const [id, entry] of [...state.triage]) {
      if (!entry.ignoredReports?.includes(name)) continue
      setReportIgnored(state.triage, id, name, false)
      setReportIgnored(state.triage, id, target, true, isReportIgnoreScoped(entry, name))
      renamedIgnores = true
    }
    if (renamedIgnores) await saveTriage()

    const savedReport = decodeReportLocation(getSecureItem(LAST_FILE_KEY))
    if (savedReport?.name === name) {
      try { await setSecureItem(LAST_FILE_KEY, encodeReportLocation(target, savedReport.workspaceId)) } catch {}
    }
  }

  // Memberships move per workspace (not via the single-owner
  // `setReportWorkspace`), so a report in several workspaces stays in all.
  for (const w of listWorkspaces()) {
    for (const r of w.reports) {
      if (!r.toLowerCase().endsWith('.deepseek')) continue
      // Still on disk as `.deepseek` (collision or failed rename): leave it.
      if (!renamed.has(r) && filesOnDiskAtStart.has(r)) continue
      const newName = r.slice(0, -'.deepseek'.length) + '.md'
      await removeReportFromWorkspace(r, w.id)
      await addReportToWorkspace(newName, w.id)
    }
  }
}
