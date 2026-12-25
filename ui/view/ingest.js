import { splitMarkdownImport } from '../../common/markdown-import.js'
import { isStasisBundleName } from '../../common/stasis-files.js'
import { dependencyDirectory } from '../../client/dependency-paths.js'
import { BUNDLE_TABS } from '../../common/bundle-tabs.js'
import { managedBundleRoute, managedTabLocation, managedTeamBundleEntries } from './managed-bundle-navigation.js'
import { npmPackageRoute } from './npm-package.js'
import { repositoryCodeRoute } from './repository-code.js'
import { setManagedWorkspace } from '../../client/managed/workspace.js'
import { DEPENDENCY_TABS, managedRouteForIds, parseManagedRoute } from '../../common/managed/routes.js'
import { managedTeamTabShown } from './managed-sidebar.js'
import { plainClick } from './activity-reads.js'
import { LINKS_KIND, adoptRepoUrlFor, analyzeContent, computeLinkHint, deleteBundle, deleteFile, deleteWorkspace, dropBundleFromHashIndex, ensureTriageLoaded, getSecureItem, getWorkspaceAppMetadata, isManagedUiMode, listBundles, listFiles, listWorkspaces, loadRepoUrlFor, parseLinkedFindings, pruneOrphanTriage, readFile, readFileBytes, removeCount, removeSecureItem, saveBundle, saveFile, saveRepoUrlFor, setBundleWorkspace, setCount, setReportWorkspace, setSecureItem, state, workspaceAppCacheToken } from '#client/index.js'
import { closeWorkspace as closePresence, deleteBundleFromRemote, deleteFromRemote as deletePresence, holdLocalChangeChecks, isInRemoteOrCached, openWorkspace as openPresence, putFile, triageSync } from './client-sync.js'
import { openImportConflictDialog, openSyncDownloadDialog } from './lazy-dialogs.js'
// Up front, not in the dialogs' bundle (lazy-dialogs.js says why).
import { openPasskeyUnlockDialog } from './dialogs/passkey-unlock-dialog.js'
import { dropZone, replaceReport, report } from './dom.js'
import { clearMergedGroups, getRevalidationConflicts, getShownGroups } from './group.js'
import { configureDepsDir, stampUpstreamFindings } from './format.js'
import { hasRevalidateStamp } from '../../common/finding-filters.js'
import { reportCommit } from '../../common/repo-commit.js'
import { dropForeignRepo } from '../../common/finding-repo.js'
import { applyOpeningFilters, resetFilters } from './filters.js'
import { reportWorkspaceFor } from './finding-link.js'
import { readManagedReport } from '../../common/managed/report-content.ts'
import { encodeReportLocation } from '../../client/report-location.js'
import { configureReportRevalidation, render, renderEmptyWorkspace, renderTriageLoading } from './render.js'
import { ensureClientMode, navigateToAdminPage, renderSidebar } from './sidebar.js'
import { createManagedAnnotationRead, hydrateManagedReportTriage } from './managed-triage.js'
import { resetBundleTerminal } from './terminal-attach.js'
import { cleanupGraph2, graph2 } from './graph/state.js'
import { openBundle, prefetchBundleHashesAfterPaint, selectBundle } from './bundle-load.js'
import { backfillFindingIds, detectFormat, inheritReportMeta, isAppFinding, parseCodexCsvToScans, readReport, repoDirectory, reportEntries, reportRepoGithub, stampSecurityGroups } from '@preventive/report'
import { importWorkspaceFromGzip } from './workspace-import.js'
import { maybePromptFirstUse } from './first-import-prompt.js'
import { droppedLockfile, openDroppedLockfile as readAndShowLockfile } from './lockfile-drop.js'
import { clearReportSources, fetchTeamReports, loadManagedBundle, login as managedLogin } from './client-managed.js'
import { showToast } from './toast.js'
import { managedHistory } from './managed-history.js'
import { loadManagedReportComments } from './managed-comments.js'
import { preloadManagedTeam, startManagedTeamFeed } from './managed-feed.js'
import { awaitManagedDetails } from './managed-details.js'
import { setLoadedWorkspaceAppReports, updateWorkspaceAppMetadata } from './workspace-app-load.js'
import { beginViewNavigation, currentViewGeneration, currentViewSignal } from './view-navigation.js'
export { beginViewNavigation, currentViewGeneration } from './view-navigation.js'

// The last-viewed selection, restored on page load in local mode: a report
// filename, or `r:` + JSON of its name and workspace parent; `ws:<id>`,
// `wrs:`/`wbs:<id>` for its report / bundle lists; `b:<integrity>[ <tab>]`.
export const LAST_FILE_KEY = 'deepview.lastFile'
export { BUNDLE_TABS } from '../../common/bundle-tabs.js'

// Managed, as the route (`push` adds a history entry); local, as LAST_FILE_KEY.
export function persistLastBundle(integrity, tab = 'overview', { push = false } = {}) {
  if (isManagedUiMode()) {
    const entry = state.bundles.find(bundle => bundle.integrity === integrity)
    const route = entry?.npm ? npmPackageRoute(entry, tab, managedTabLocation(state, tab))
      : entry?.repository ? repositoryCodeRoute(entry, tab, managedTabLocation(state, tab))
      : managedBundleRoute(state.managedTeams, entry, state.currentManagedTeam, tab, managedTabLocation(state, tab), state.bundles)
    if (push) managedHistory.pushRoute(route)
    else managedHistory.replaceRoute(route)
    return
  }
  const suffix = tab && tab !== 'overview' && BUNDLE_TABS.has(tab) ? ` ${tab}` : ''
  setSecureItem(LAST_FILE_KEY, `b:${integrity}${suffix}`).catch(() => {})
}

// Async loads bail once a newer navigation bumps the generation, so two quick
// clicks can't interleave their reports. A `null` generation (headless
// `window.__loadFile`) is unguarded so the print flow's ingests accumulate.
const isStaleLoad = (captured) => captured !== currentViewGeneration()
const isStale = (gen) => gen !== null && isStaleLoad(gen)

const toGroup = (entry) => (Array.isArray(entry) ? entry : [entry])

// Renders wait for a frame: a workspace parses many reports, and a render per
// parse would block the next one.
function nextAnimationFrame() {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(resolve)
    else setTimeout(resolve, 0)
  })
}

async function renderAfterAnimationFrame(gen) {
  await nextAnimationFrame()
  if (isStale(gen)) return false
  render()
  void prefetchBundleHashesAfterPaint(state.reports.flatMap((r) => r.bundleHashes ?? []),
    () => !isStale(gen)).catch(() => {})
  return true
}

function resetGraph2() {
  graph2.selected = null
  graph2.focusedPkg = null
  graph2.layoutCache = null
  graph2.solo = null
  graph2.hidden.clear()
  graph2.pathFilter = ''
  cleanupGraph2()
}

// `url` for a single report, else none.
function resetRepoAndGraph(url = '') {
  state.repoUrl = url
  state.repoEditing = false
  resetGraph2()
}

function clearLoadedReports() {
  state.reports = []
  clearMergedGroups()
  state.workspaceMerges = []
  state.revalidateConflicts = new Map()
}

function clearManagedReport() {
  state.managedReport = null
  state.managedReports = []
  state.managedComments.clear()
  state.managedIssues.clear()
}

// Report navigation leaves non-report surfaces, but keeps the Files lens.
function openFindingsView() {
  if (state.currentView !== 'findings' && state.currentView !== 'files') state.currentView = 'findings'
}

function showReportPane() {
  report.classList.add('active')
  dropZone.classList.add('hidden')
}

function workspacesWith(name) {
  return listWorkspaces().filter((w) => Array.isArray(w.reports) && w.reports.includes(name))
}

// In lockstep: presence rides sync's `workspace-subscribe`, so a presence
// session must never outlive its sync one.
function closeSessionsExcept(keepIds) {
  for (const info of triageSync.openSessions) {
    if (info && !keepIds.has(info.workspaceId)) {
      triageSync.closeSession(info.workspaceId)
      closePresence(info.workspaceId)
    }
  }
}

// The welcome surface, selection untouched. #report's containers are removed
// so their Lit views disconnect.
function showEmptyMainPane() {
  report.classList.remove('active')
  replaceReport()
  dropZone.classList.remove('hidden')
  document.title = 'Triage'
}

// OPFS `NotFoundError`, or the localStorage fallback's `File not found:`.
function isMissingFileError(err) {
  return (err instanceof DOMException && err.name === 'NotFoundError')
    || (typeof err?.message === 'string' && err.message.startsWith('File not found:'))
}

// A dropped bundle's kind by its filename, or null. Bundles are archived
// as-is, unvalidated.
export function bundleKind(name) {
  const lower = stripDownloadDup(name.toLowerCase())
  if (lower.endsWith('.map')) return 'sourcemap'
  if (isStasisBundleName(lower)) return 'stasis'
  return null
}

// Browsers name a re-downloaded duplicate `bar.stasis.code (1).br` (bare
// digits only, so `foo (final).enc` stays).
function stripDownloadDup(name) {
  return name.replace(/ \(\d+\)(?=\.[^.]*$)/u, '')
}

// A same-name collision with other content asks to Replace, Rename or Cancel (null). Replace
// re-uploads only where the remote ALREADY holds it: elsewhere it would prompt for a password
// for a report the user thinks local. `existingNames` is kept current for the drop.
async function importReportContent({ name, content, existingNames }) {
  const saveAs = async (as) => {
    await saveFile(as, content)
    existingNames.add(as)
    return { name: as, content }
  }
  if (!existingNames.has(name)) return saveAs(name)
  // Compared on the LOGICAL content. Any read failure but a missing file
  // propagates: never overwrite what the user can't currently see.
  let existing
  try { existing = await readFile(name) }
  catch (err) {
    if (!isMissingFileError(err)) throw err
    return saveAs(name)
  }
  if (existing === content) return { name, content }
  const uploadableWorkspaces = workspacesWith(name).filter((w) => isInRemoteOrCached(w.id, name))
  const decision = await openImportConflictDialog({
    name,
    workspaceNames: uploadableWorkspaces.map((w) => w.name),
    existingNames,
  })
  if (decision.action === 'cancel') return null
  if (decision.action === 'rename') return saveAs(decision.newName)
  // Replace: while the save and uploads run, sync must not read the new bytes
  // as an un-uploaded change. Both are best-effort: the local replace stands.
  let release
  if (uploadableWorkspaces.length > 0) {
    try { release = await holdLocalChangeChecks(name) }
    catch (err) { console.warn(`Import: couldn't announce the replace of "${name}" to sync:`, err) }
  }
  try {
    await saveFile(name, content)
    if (uploadableWorkspaces.length > 0) {
      await uploadReportToWorkspaces(name, uploadableWorkspaces)
    }
  } finally {
    if (typeof release === 'function') release()
  }
  return { name, content }
}

// The repository a raw reports export named for a report, keyed on the name
// it LANDED under, never over a URL this browser already holds. Best-effort.
async function adoptImportedRepo(name, repo) {
  const url = typeof repo?.github === 'string' ? repo.github : ''
  if (!url) return
  try {
    await adoptRepoUrlFor(name, url)
  } catch (err) {
    console.warn(`Import: failed to adopt the repository "${url}" for "${name}":`, err)
  }
}

// Best-effort. `openPresence` MUST be awaited before `putFile`, which throws
// for a workspace whose session isn't open yet.
async function uploadReportToWorkspaces(name, workspaces) {
  let bytes
  try {
    bytes = await readFileBytes(name)
  } catch (err) {
    console.warn(`Import: failed to read freshly-saved "${name}" for cloud sync:`, err)
    return
  }
  for (const ws of workspaces) {
    try {
      await openPresence(ws.id)
      const result = await putFile(ws.id, name, bytes)
      if (result && result.ok === false) {
        console.warn(`Import: failed to upload "${name}" to workspace "${ws.name}" (${ws.id}): ${result.reason ?? 'unknown'}`)
      }
    } catch (err) {
      console.warn(`Import: failed to upload "${name}" to workspace "${ws.name}" (${ws.id}):`, err)
    }
  }
}

async function addFiles(files) {
  // A FileList is only readable during the drop: keep the File objects before waiting.
  files = [...files]
  if (files.length === 0) return
  // The landing can show while /api/config is pending. Managed servers take
  // uploads server-side only, so nothing here writes to disk.
  await ensureClientMode()
  if (isManagedUiMode()) return
  // A lockfile is shown, never saved; dropped with files that are saved, it
  // opens only if none is.
  const lockfile = droppedLockfile(files, file => stripDownloadDup(file.name))
  if (lockfile) files = files.filter(file => !lockfile.taken.has(file))
  if (files.length === 0) { await openDroppedLockfile(lockfile); return }
  // Ask about passkey encryption before the first write, so an accepted
  // enable seals it rather than migrating plaintext after.
  await maybePromptFirstUse()
  if (isManagedUiMode()) return
  let last = null
  let lastBundleIntegrity = null
  // Prefetched after the sidebar refreshes `state.bundles`, so "Code →" finds them.
  const newBundleIntegrities = new Set()
  // Re-listed after a workspace import, which saves reports out of its reach.
  const existingNames = new Set(await listFiles())
  const unreadable = []
  const land = async (name, content, { count, source }) => {
    const saved = await importReportContent({ name, content, existingNames })
    if (saved) {
      setCount(saved.name, count, source)
      last = saved
    }
    return saved
  }
  for (const file of files) {
    try {
      // Before `file.text()`, which would mangle their bytes.
      const lower = stripDownloadDup(file.name.toLowerCase())
      if (lower.endsWith('.gz') || lower.endsWith('.deepview-workspace.enc')) {
        const imported = await importWorkspaceFromGzip(file)
        // A raw reports export is a drop of the reports in it.
        if (imported?.kind === 'reports') {
          for (const r of imported.reports) {
            if (typeof r?.name !== 'string' || !r.name || typeof r?.content !== 'string') continue
            const result = analyzeContent(r.content)
            if (!result.recognized) { unreadable.push(r.name); continue }
            const saved = await land(r.name, r.content, result)
            if (saved) await adoptImportedRepo(saved.name, r.repo)
          }
        }
        try {
          const refreshed = await listFiles()
          existingNames.clear()
          for (const n of refreshed) existingNames.add(n)
        } catch (err) {
          console.warn('Import: failed to refresh existingNames after workspace import:', err)
        }
        continue
      }
      const kind = bundleKind(file.name)
      if (kind) {
        const buf = new Uint8Array(await file.arrayBuffer())
        const { integrity } = await saveBundle(file.name, buf)
        lastBundleIntegrity = integrity
        newBundleIntegrities.add(integrity)
        continue
      }
      const content = await file.text()
      // Codex is named by the file, not its content (see @preventive/report).
      const products = splitMarkdownImport(content, file.name)
      if (products) {
        for (const product of products) await land(product.name, product.content, analyzeContent(product.content))
      } else if (detectFormat(content, lower) === 'codex') {
        for (const { displayName, data } of parseCodexCsvToScans(content)) {
          // OPFS names can't hold '/'; file-display.js maps '__' back.
          const json = JSON.stringify(data)
          await land(displayName.replaceAll('/', '__') + '.codex', json, analyzeContent(json))
        }
      } else {
        // Only what a parser here recognises is saved, links files included.
        const result = analyzeContent(content)
        if (!result.recognized) {
          throw new Error('not a recognized DeepView, DeepSec, Piolium, Claude Security, Codex, or Markdown (generic) report, and not a links file')
        }
        await land(file.name, content, result)
      }
    } catch (err) {
      alert(`Failed to load ${file.name}: ${err.message}`)
    }
  }
  if (unreadable.length > 0) {
    const n = unreadable.length
    alert(`Skipped ${n} report${n === 1 ? '' : 's'} no parser recognised: ${unreadable.join(', ')}`)
  }
  // Refreshes state.bundles.
  await renderSidebar()
  if (last) {
    // A report wins over a bundle dropped beside it.
    await switchToFile(last.name, last.content)
  } else if (lastBundleIntegrity) {
    selectBundle(lastBundleIntegrity)
    persistLastBundle(lastBundleIntegrity, state.bundleDetailsTab)
    render()
    await renderSidebar()
    openBundle(lastBundleIntegrity)
  } else if (lockfile) {
    await openDroppedLockfile(lockfile)
  }
  void prefetchBundleHashesAfterPaint(newBundleIntegrities).catch(() => {})
}

// In place of the view, as Home leaves it: nothing saved or reopened next visit.
function openDroppedLockfile(dropped) {
  return readAndShowLockfile(dropped, file => stripDownloadDup(file.name), (lockfile) => {
    closeSessionsExcept(new Set())
    clearActiveView()
    state.droppedLockfile = lockfile
    state.bundleSourceLockfile = true
    state.currentView = 'lockfile'
    render()
    return renderSidebar()
  }, err => alert(`Failed to load ${dropped.lockfile.name}: ${err.message}`))
}

// Replace the view with the named OPFS file (`content` when already read).
// Resolves true only when this load ended up on screen.
export async function switchToFile(name, content, { workspaceId } = {}) {
  if (isManagedUiMode()) return
  const gen = beginViewNavigation()
  state.currentManagedTeam = null
  state.currentManagedReport = null
  state.currentReportWorkspace = reportWorkspaceFor(name, workspaceId)
  // A report rides the chain of every workspace it sits in, so peer edits
  // arrive; these sessions stay warm across switches (no re-paid key derivation).
  const desiredWorkspaceIds = new Set(workspacesWith(name).map((w) => w.id))
  closeSessionsExcept(desiredWorkspaceIds)
  clearLoadedReports()
  state.currentFile = name
  state.currentWorkspace = null
  state.currentLinks = null
  clearManagedReport()
  // Through 'findings' first, a report never inherits the previous file's view.
  openFindingsView()
  // Set before ingest so the previous file's URL doesn't drive the chip meanwhile.
  resetRepoAndGraph(loadRepoUrlFor(name))
  setSecureItem(LAST_FILE_KEY, encodeReportLocation(name, state.currentReportWorkspace)).catch(() => {})
  if (content === undefined) {
    const unselect = async () => {
      if (isStaleLoad(gen)) return
      state.currentFile = null
      await renderSidebar()
    }
    try {
      content = await readFile(name)
    } catch (err) {
      if (isStaleLoad(gen)) return
      if (err && err.message?.includes('vault locked')) {
        const ok = await openPasskeyUnlockDialog()
        if (ok && !isStaleLoad(gen)) await switchToFile(name)
        else await unselect()
        return
      }
      // A missing file isn't worth an alert; where a workspace's remote holds
      // it, offer the sync badge's re-download, and retry.
      if (isMissingFileError(err)) {
        const cloudWs = workspacesWith(name).find((w) => isInRemoteOrCached(w.id, name))
        if (cloudWs) {
          try {
            await openPresence(cloudWs.id)
            if (isStaleLoad(gen)) return
            const result = await openSyncDownloadDialog({
              workspaceId: cloudWs.id,
              items: [{ kind: 'report', identifier: name }],
            })
            if (isStaleLoad(gen)) return
            if (result?.downloaded?.some((d) => d.kind === 'report' && d.identifier === name)) {
              await switchToFile(name)
              return
            }
          } catch (redownloadErr) {
            console.warn(`Re-download prompt for missing "${name}" failed:`, redownloadErr)
            if (isStaleLoad(gen)) return
          }
        }
        await unselect()
        return
      }
      alert(`Failed to read ${name}: ${err.message}`)
      await unselect()
      return
    }
    if (isStaleLoad(gen)) return
  }
  // A links file carries no findings of its own, so it skips ingest.
  const linked = parseLinkedFindings(content)
  if (linked) {
    state.currentLinks = { name, ...linked }
    state.currentView = 'links'
    render()
  } else {
    await ingestReport(name, content, gen)
  }
  if (isStaleLoad(gen)) return
  // Sessions open AFTER ingest, which their id-sets are built from;
  // `refreshSession` updates an already-open one.
  for (const id of desiredWorkspaceIds) {
    triageSync.openSession(id)
    triageSync.refreshSession(id)
    openPresence(id)
  }
  await renderSidebar()
  return true
}

export function switchToManagedDeduplication(id) {
  if (state.managedSession?.role !== 'admin') return false
  // An in-memory management scope: no team or catalog entry is created.
  return switchToManagedTeam({ id: null, reports: [{ id }] }, id, { history: false, deduplication: true })
}

// Dependencies open on `tab`, or a pull request's versions reviewed together (`pullReview`).
export async function switchToWorkspaceContent(id, kind, { history = true, tab = state.teamDependenciesTab, pullReview = null } = {}) {
  const managed = isManagedUiMode()
  if (!['reports', 'bundles', ...managed ? ['repositories', 'dependencies', 'risk'] : []].includes(kind)) return false
  const view = `workspace-${kind}`
  const parent = managed ? state.managedTeams.find(team => team.id === id) : listWorkspaces().find(workspace => workspace.id === id)
  if (!parent || !managedTeamTabShown(parent, state.managedSession, kind) || kind === 'dependencies' && !DEPENDENCY_TABS.has(tab)) return false
  if (managed && history && managedHistory.active) {
    return managedHistory.navigate(managedRouteForIds({ view, teamId: id, ...kind === 'dependencies' ? { dependencyTab: tab, pullReview } : {} }, state.managedTeams))
  }
  if (kind === 'dependencies') {
    if (!pullReview) state.teamDependenciesTab = tab
    state.teamDependenciesReview = pullReview
  }
  // Another view of the team's Risk shown, as Back gives, keeps its scan.
  if (kind === 'risk' && state.currentView === view && state.currentManagedTeam === id) {
    render({ animate: false })
    return true
  }
  const workspaceId = managed ? `managed-team:${id}` : id
  const gen = beginViewNavigation()
  closeSessionsExcept(new Set())
  clearActiveView({ forgetLastView: false })
  state.currentWorkspace = workspaceId
  state.currentManagedTeam = managed ? id : null
  state.currentView = view
  if (managed) state.bundles = managedTeamBundleEntries(state.managedTeams)
  showReportPane()
  document.body.classList.remove('report-fullscreen')
  render({ animate: false })
  document.querySelector('#main-content')?.scrollTo({ top: 0 })
  if (!managed) setSecureItem(LAST_FILE_KEY, `${kind === 'reports' ? 'wrs' : 'wbs'}:${id}`).catch(() => {})
  await renderSidebar()
  if (isStaleLoad(gen)) return false
  render({ animate: false })
  return !isStaleLoad(gen)
}

// A team is a server-backed workspace: fetched on demand, never a local
// workspace or persisted report bytes.
export async function switchToManagedTeam(team, reportId = null, { history = true, deduplication = false } = {}) {
  if (!isManagedUiMode() || !team || !Array.isArray(team.reports)) return false
  if (history && managedHistory.active) return managedHistory.navigate(managedRouteForIds({ view: 'findings', teamId: team.id, reportId }, state.managedTeams))
  if (reportId !== null && !team.reports.some(r => r.id === reportId)) return false
  const gen = beginViewNavigation()
  const hiddenReport = team.reports.find(r => r.id === reportId && r.visible === false)
  const viewSignal = currentViewSignal()
  const opened = reportId === null ? null : team.reports.find(r => r.id === reportId)
  // No partially hydrated finding may stay interactive during the awaits, and
  // a failed load goes Home rather than leave a partial view.
  closeSessionsExcept(new Set())
  clearReportSources()
  renderTriageLoading(reportId === null && !deduplication ? team.id : null)
  showReportPane()
  state.currentView = 'findings'
  clearLoadedReports()
  state.currentFile = opened?.filename ?? null
  // In-memory workspace identity: workspace lens rules apply, with no local
  // workspace or sync subscription.
  state.currentWorkspace = reportId === null ? `managed-team:${team.id}` : null
  state.currentManagedTeam = team.id
  state.currentManagedReport = reportId
  // As the catalog names them, so a catalog that agrees finds nothing changed.
  state.managedReports = deduplication ? []
    : reportId === null ? team.reports.filter(r => r.visible !== false).map(r => ({ id: r.id, filename: r.filename }))
      : opened.analyzer === LINKS_KIND ? [] : [{ id: opened.id, filename: opened.filename }]
  state.managedComments.clear()
  state.managedIssues.clear()
  state.managedReport = null
  // The board is drawn from `lite` reports, so they are asked for first; the
  // whole ones, far larger, are asked for beside them, at a low priority.
  const previewed = hiddenReport?.id ?? null
  const board = deduplication ? null : fetchTeamReports(team.id, { reportId: previewed, lite: true })
  const preload = deduplication ? undefined : preloadManagedTeam(viewSignal)
  const details = deduplication ? null : fetchTeamReports(team.id, { reportId: previewed, priority: 'low' })
  void renderSidebar()
  let workspace
  try {
    workspace = deduplication ? await (await loadManagedBundle()).fetchManagedLinkWorkspace(reportId, { signal: viewSignal })
      : await board
  } catch (error) {
    if (!isStaleLoad(gen)) await failManagedTeamLoad(error.message || 'Could not load link report.')
    return false
  }
  if (isStaleLoad(gen)) return false
  if (workspace === null || reportId !== null && !workspace.some(r => r.id === reportId)) {
    await failManagedTeamLoad('Could not load all team reports. Please try again.')
    return false
  }
  const selectedLink = workspace.find(r => r.id === reportId && r.data.source === 'links' && Array.isArray(r.data.links))
  const selected = workspace.filter(r => reportId === null || selectedLink || r.id === reportId)
  const findings = selected.filter(r => r.data.source !== 'links' || !Array.isArray(r.data.links))
  state.currentFile = reportId === null ? null : workspace.find(r => r.id === reportId).filename
  setManagedWorkspace(team.id, workspace)
  state.managedReports = selected.map((entry) => ({ id: entry.id, filename: entry.filename }))
  state.managedReport = reportId === null ? null : state.managedReports[0] ?? null
  state.currentReportWorkspace = null
  state.currentLinks = null
  state.selectedBundle = null
  state.selectedBundleWorkspace = null
  state.scanSelection = null
  resetRepoAndGraph()
  for (const entry of findings) {
    await ingestReport(entry.filename, entry.data, gen, {
      renderView: false, managedReportId: entry.id, managedRepo: entry.repo, managedOpensAsApp: entry.opensAsApp === true, keepLens: Boolean(workspace.folded),
    })
    if (isStaleLoad(gen)) return false
  }
  // Every report is hydrated before the merged view becomes interactive, as
  // later edits route by the per-report ids stamped above.
  const hydrate = async (signal, readAnnotations = createManagedAnnotationRead(state.currentManagedTeam, signal), except = undefined) => {
    const results = await Promise.all(findings.flatMap(entry => [
      hydrateManagedReportTriage(entry.id, { renderView: false, signal, readAnnotations, except }),
      loadManagedReportComments(entry.id, { signal, readAnnotations, except }),
    ]))
    return results.every(Boolean) && !signal.aborted && !isStaleLoad(gen)
  }
  // A link report read as one of findings is read again for those it links.
  const annotations = selectedLink ? undefined : preload
  // The folded copy is replaced once the view is shown; details arriving sooner wait.
  const shown = Promise.withResolvers()
  let opening = null
  if (details) {
    awaitManagedDetails(team.id, details, () => { void shown.promise.then(() => render()) }, { folded: workspace.folded ?? false, lens: workspace.lens, shown: shown.promise, signal: viewSignal,
      replace: whole => replaceManagedReports(whole, findings, { gen, hydrate, annotations, opening }) })
  }
  if (findings.length > 0) {
    const hydrated = deduplication ? await hydrate(currentViewSignal()) : await startManagedTeamFeed({ hydrate, annotations })
    if (isStaleLoad(gen)) return false
    if (!hydrated) {
      await failManagedTeamLoad('Could not load report annotations. Open the team or report again to retry.')
      return false
    }
  }
  if (selectedLink) {
    state.currentView = 'links'
    state.currentLinks = { name: selectedLink.filename, groups: selectedLink.data.links, skipped: 0,
      ...(deduplication ? { managedId: reportId } : {}) }
    if (!(await renderAfterAnimationFrame(gen))) return false
  } else if (findings.length === 0) {
    renderEmptyWorkspace()
  } else {
    applyOpeningFilters(getShownGroups())
    if (!(await renderAfterAnimationFrame(gen))) return false
  }
  startManagedTeamFeed()
  await renderSidebar()
  opening = OPENING_FIELDS.map(key => state[key])
  shown.resolve(true)
  return true
}

// A later answer reopens a view only while these are untouched.
const OPENING_FIELDS = ['showRevalidation', 'upstreamOnly', 'revalidationDetailed', 'filterConfMin', 'filterConfMax', 'filterRevalidate', 'filterPartial', 'sortBy', 'severityMode']

// The whole reports in place of a team board's folded copy. The reader's
// filters are kept unless untouched since opening; findings the copy held keep
// their annotations. The board is inert meanwhile; a failure goes Home.
async function replaceManagedReports(workspace, findings, { gen, hydrate, annotations, opening }) {
  const whole = new Map(workspace.map(entry => [entry.id, entry]))
  const entries = findings.map(entry => whole.get(entry.id))
  if (isStaleLoad(gen) || entries.some(entry => !entry)) return false
  const held = new Set(state.reports.flatMap(loaded => loaded.groups.flat().map(finding => finding.id)))
  const board = document.querySelector('#findings-body-slot')
  let settled = null, untouched = false
  board?.setAttribute('inert', '')
  try {
    state.reports = []
    clearMergedGroups()
    for (const entry of entries) {
      const ingested = await ingestReport(entry.filename, entry.data, gen, {
        renderView: false, managedReportId: entry.id, managedRepo: entry.repo, managedOpensAsApp: entry.opensAsApp === true, keepFilters: true, keepLens: true,
      })
      if (isStaleLoad(gen)) return false
      if (!ingested) { await failManagedTeamLoad('Could not load all team reports. Please try again.'); return false }
    }
    untouched = OPENING_FIELDS.every((key, index) => state[key] === opening[index])
    configureReportRevalidation()
    settled = OPENING_FIELDS.map(key => state[key])
    if (!await startManagedTeamFeed({ hydrate: (signal, readAnnotations) => hydrate(signal, readAnnotations, held), annotations }) || isStaleLoad(gen)) {
      if (!isStaleLoad(gen)) await failManagedTeamLoad('Could not load report annotations. Open the team or report again to retry.')
      return false
    }
  } finally {
    board?.removeAttribute('inert')
  }
  if (untouched && OPENING_FIELDS.every((key, index) => state[key] === settled[index])) applyOpeningFilters(getShownGroups())
  return true
}

async function failManagedTeamLoad(message) {
  await goHome({ history: false })
  showToast(message)
}

function openAppLens() {
  state.showRevalidation = true
  state.upstreamOnly = false
  state.revalidationDetailed = false
  configureReportRevalidation()
}

// Each report's repo URL rides its findings' `_repoFallback`, so there is no
// global `state.repoUrl`; reports gone from OPFS are skipped.
export async function switchToWorkspace(workspaceId) {
  if (isManagedUiMode()) return
  state.currentManagedTeam = null
  state.currentManagedReport = null
  clearManagedReport()
  const ws = listWorkspaces().find((w) => w.id === workspaceId)
  if (!ws) return
  const gen = beginViewNavigation()
  closeSessionsExcept(new Set([workspaceId]))
  openFindingsView()
  void computeLinkHint('workspace', workspaceId)
  clearLoadedReports()
  state.currentFile = null
  state.currentWorkspace = workspaceId
  state.currentReportWorkspace = null
  state.currentLinks = null
  resetRepoAndGraph()
  setSecureItem(LAST_FILE_KEY, `ws:${workspaceId}`).catch(() => {})
  if (ws.reports.length === 0) showEmptyMainPane()
  const appToken = await workspaceAppCacheToken(ws)
  if (isStaleLoad(gen)) return
  let complete = true
  // Every read starts at once, so the first findings don't wait for the slowest.
  const reads = ws.reports.map((name) => readFile(name).catch(() => null))
  let ingested = 0
  for (let i = 0; i < ws.reports.length; i++) {
    const content = await reads[i]
    if (isStaleLoad(gen)) return
    if (content === null) { complete = false; continue }
    if (parseLinkedFindings(content)) continue
    if (await ingestReport(ws.reports[i], content, gen, { renderView: false })) ingested++
    else complete = false
    if (isStaleLoad(gen)) return
  }
  if (ingested === 0 && ws.reports.length > 0) showEmptyMainPane()
  if (complete && getWorkspaceAppMetadata(ws)?.appMode) openAppLens()
  const loadedReports = state.reports.slice()
  setLoadedWorkspaceAppReports(ws, loadedReports, appToken, {
    complete,
    isCurrent: () => !isStaleLoad(gen) && state.currentWorkspace === workspaceId
      && ['findings', 'files'].includes(state.currentView),
  })
  const sidebarRender = renderSidebar().catch((err) => console.warn('workspace sidebar:', err))
  // Asked again now every member is in (each ingest asked only of the first).
  if (ingested > 0) {
    applyOpeningFilters(getShownGroups())
    if (!(await renderAfterAnimationFrame(gen))) return
  } else renderEmptyWorkspace()
  // In the background: a cold counts cache must never delay opening. Late
  // promotion updates the opening defaults only while the user left them alone.
  const opening = OPENING_FIELDS.map((key) => state[key])
  void updateWorkspaceAppMetadata(ws, loadedReports, appToken, {
    complete,
    isCurrent: () => !isStaleLoad(gen),
    onReady: async (metadata) => {
      if (!metadata.appMode || state.currentWorkspace !== workspaceId
          || !['findings', 'files'].includes(state.currentView)
          || OPENING_FIELDS.some((key, i) => state[key] !== opening[i])) return
      openAppLens()
      applyOpeningFilters(getShownGroups())
      await renderAfterAnimationFrame(gen)
    },
  }).catch((err) => console.warn('workspace App metadata:', err))
  triageSync.openSession(workspaceId)
  triageSync.refreshSession(workspaceId)
  openPresence(workspaceId)
  await sidebarRender
}

// Best-effort and BEFORE the local delete, so an auto-download can't re-pull
// through a remaining tag. False once a newer navigation took over.
async function deleteFromRemotes(workspaceIds, gen, what, remove) {
  for (const wsId of workspaceIds) {
    try {
      const result = await remove(wsId)
      if (isStaleLoad(gen)) return false
      if (result && result.ok === false && result.reason !== 'not-found') {
        console.warn(`Failed to delete ${what} from workspace ${wsId} remote: ${result.reason}`)
      }
    } catch (err) {
      console.warn(`Failed to delete ${what} from workspace ${wsId} remote:`, err)
    }
  }
  return true
}

async function pruneOrphans() {
  try { await pruneOrphanTriage() }
  catch (err) { console.warn('Skipped orphan-triage GC:', err) }
}

// Also from every workspace listing it, so no export or other machine
// resurrects it. `triage: 'wipe'` prunes orphaned triage.
export async function deleteCurrent({ triage = 'keep', deleteFromRemoteWorkspaceIds = [] } = {}) {
  if (!state.currentFile) return
  const gen = beginViewNavigation()
  const name = state.currentFile
  // Before any await: a stale bail must not leave a repo URL that resurfaces
  // on a same-name re-import.
  removeCount(name)
  saveRepoUrlFor(name, '')
  if (!await deleteFromRemotes(deleteFromRemoteWorkspaceIds, gen, `'${name}'`, (wsId) => deletePresence(wsId, name))) return
  await deleteFile(name)
  if (isStaleLoad(gen)) return
  await setReportWorkspace(name, null)
  if (triage === 'wipe' && !isStaleLoad(gen)) await pruneOrphans()
  if (isStaleLoad(gen)) return
  clearActiveView()
  await renderSidebar()
}

// Navigation and sync sessions are the callers' to order with their own operations.
function clearActiveView({ forgetLastView = true } = {}) {
  resetBundleTerminal()
  state.currentManagedTeam = null
  state.currentManagedReport = null
  state.currentFile = null
  state.currentWorkspace = null
  state.currentReportWorkspace = null
  state.currentLinks = null
  clearManagedReport()
  state.selectedBundle = null
  state.selectedBundleWorkspace = null
  state.scanSelection = null
  state.bundleDetails = null
  state.bundleDetailsTab = 'overview'
  state.bundleSourceFile = null
  state.bundleSourceFindingIdx = null
  state.selectedPackage = null
  state.selectedPackageVersion = null
  state.packageDetailsTab = 'overview'
  state.packageSlideTriage = null
  state.packageSlideTransient = false
  state.expandedPackages.clear()
  state.selectedRepository = null
  state.repositoryDetailsTab = 'overview'
  state.repositorySlideTriage = null
  state.repositorySlideTransient = false
  state.filesSelectedFile = null
  state.tableSelectedGid = null
  state.kanbanPopoverGid = null
  state.kanbanExpandedColumn = null
  state.focusGid = null
  state.activeTabByGroup.clear()
  clearLoadedReports()
  state.repoUrl = ''
  state.repoEditing = false
  state.shownTriage = null
  state.droppedLockfile = null
  state.currentView = 'findings'
  resetGraph2()
  if (forgetLastView) removeSecureItem(LAST_FILE_KEY)
  showEmptyMainPane()
}

// One operation: in-flight loads can't put the old view back, local triage
// updates stop during the landing paint, and the last-view pointer goes.
export function resetForClientModeTransition(options) {
  beginViewNavigation()
  closeSessionsExcept(new Set())
  clearActiveView(options)
}

// Closes the view's sync sessions, which would otherwise echo edits to a
// chain nothing shows.
export async function goHome({ history = true } = {}) {
  if (history && isManagedUiMode() && managedHistory.active) return managedHistory.navigate({ view: 'home' })
  beginViewNavigation()
  closeSessionsExcept(new Set())
  clearActiveView({ forgetLastView: !isManagedUiMode() })
  await renderSidebar()
  return true
}

// deleteCurrent for the selected bundle.
export async function deleteCurrentBundle({ deleteFromRemoteWorkspaceIds = [] } = {}) {
  if (!state.selectedBundle) return
  const gen = beginViewNavigation()
  const integrity = state.selectedBundle
  if (!await deleteFromRemotes(deleteFromRemoteWorkspaceIds, gen, 'bundle', (wsId) => deleteBundleFromRemote(wsId, integrity))) return
  await deleteBundle(integrity)
  if (isStaleLoad(gen)) return
  await setBundleWorkspace(integrity, null)
  if (isStaleLoad(gen)) return
  state.selectedBundle = null
  state.selectedBundleWorkspace = null
  state.bundleDetails = null
  state.bundleSourceFile = null
  state.bundleSourceFindingIdx = null
  // Only a pointer to THIS bundle (`b:<integrity>[ <tab>]`): the slot is
  // shared with workspace and report pointers.
  const lastFile = getSecureItem(LAST_FILE_KEY)
  if (typeof lastFile === 'string'
      && (lastFile === `b:${integrity}` || lastFile.startsWith(`b:${integrity} `))) {
    removeSecureItem(LAST_FILE_KEY)
  }
  dropBundleFromHashIndex(integrity)
  state.bundles = await listBundles()
  if (isStaleLoad(gen)) return
  render()
  await renderSidebar()
}

// From THIS browser only: the server's chain is untouched. Its reports stay
// ('detach') or go with their counts and repo URLs ('delete').
export async function leaveWorkspace(workspaceId, mode = 'detach', { triage = 'keep' } = {}) {
  const ws = listWorkspaces().find((w) => w.id === workspaceId)
  if (!ws) return
  beginViewNavigation()
  const reports = Array.isArray(ws.reports) ? [...ws.reports] : []
  // Before the entry goes, so no doomed save targets a vanishing chain.
  triageSync.closeSession(workspaceId)
  closePresence(workspaceId)
  if (mode === 'delete') {
    // A copy another workspace lists loses its bytes too; that workspace
    // skips it until re-imported or re-downloaded.
    for (const name of reports) {
      try { await deleteFile(name) } catch {}
      removeCount(name)
      saveRepoUrlFor(name, '')
    }
    if (triage === 'wipe') await pruneOrphans()
  }
  const wasActiveWorkspace = state.currentWorkspace === workspaceId
  const wasActiveFile = mode === 'delete'
    && state.currentFile != null
    && reports.includes(state.currentFile)
  if (wasActiveWorkspace || wasActiveFile) clearActiveView()
  await deleteWorkspace(workspaceId)
  await renderSidebar()
}

// Parse + store one report, no OPFS. `gen` (see isStaleLoad) is re-checked
// after every await.
async function ingestReport(name, content, gen = null, { renderView = true, managedReportId = null, managedRepo = null, managedOpensAsApp = false, keepFilters = false, keepLens = false } = {}) {
  const stale = () => isStale(gen)
  try {
    // Before rendering the Link button, so Copy stays synchronous in its click handler.
    await Promise.all([
      computeLinkHint('report', name),
      computeLinkHint('workspace', state.currentWorkspace || state.currentReportWorkspace),
    ])
    if (stale()) return
    await ensureTriageLoaded()
    if (stale()) return
    // Managed responses are already parsed: clone before stamping IDs, so the
    // session's cached report stays independent of the active view.
    const { data, reason } = managedReportId === null
      ? isManagedUiMode() ? readManagedReport(content, name) : readReport(content)
      : { data: structuredClone(content), reason: null }
    if (!data) throw new Error(reason)
    const isFirst = state.reports.length === 0
    // Ids are derived BEFORE grouping, so imports dedupe and keep triage across reloads.
    const rawEntries = reportEntries(data) ?? []
    const rawFindings = rawEntries.flatMap(toGroup)
    await backfillFindingIds(rawFindings)
    if (stale()) return
    // Per producer, as a re-imported export mixes a revalidated analysis with
    // imports no pass saw (filters.js filterRevalidateKind).
    const judgedSources = new Set(rawFindings
      .filter(hasRevalidateStamp)
      .map((f) => f.source ?? data.source ?? null))
    // A report-level `repo.github` outranks the URL typed for it; a managed
    // assignment, even an unassigned one, overrides the embedded one.
    const reportRepo = managedRepo ?? data?.repo
    const declaredRepo = reportRepoGithub({ repo: reportRepo })
    const repoFallback = declaredRepo ?? (managedReportId == null ? loadRepoUrlFor(name) : '')
    const repoDir = repoDirectory(reportRepo)
    const repoCommit = reportCommit(data, declaredRepo)
    // Report boundaries and every original copy are kept: workspace grouping
    // depends on the App lens.
    const depsDirectory = dependencyDirectory([{ groups: rawEntries.map(toGroup), tree: data.tree, treeDependencies: data.treeDependencies }])
    const groups = []
    for (const entry of rawEntries) {
      const members = toGroup(entry)
      if (members.length === 0) continue
      const stamped = []
      for (const f of members) {
        const filled = {
          ...dropForeignRepo(f, repoFallback),
          _id: state.nextFindingId++,
          _repoFallback: repoFallback,
          _repoDirectory: repoDir,
          _repoCommit: repoCommit,
          _reportName: name,
          _depsDirectory: depsDirectory,
          _managedReportId: managedReportId,
          _bundleHashes: data.bundleHashes ?? [],
          // As the server told it beside the report, never as its content
          // wrote; its team then counts the finding as covered.
          _opensAsApp: managedReportId !== null && managedOpensAsApp === true,
        }
        inheritReportMeta(filled, data)
        // The PRODUCER (null for DeepView's own dump): a re-imported export
        // stamps it per finding.
        filled._source = filled.source ?? data.source ?? null
        if (!('isApp' in filled)) filled.isApp = isAppFinding(filled, filled._source)
        filled._sourcePass = judgedSources.has(filled._source)
        filled._analyzer = filled._source ?? filled.type ?? null
        stamped.push(filled)
      }
      groups.push(stamped)
    }
    stampSecurityGroups(groups)
    state.reports.push({
      type: data.type || 'analysis',
      source: data.source ?? null,
      fileName: name,
      _managedReportId: managedReportId,
      groups,
      repo: declaredRepo,
      tree: data.tree ?? null,
      // A team's report holds counts in place of its tree, asked for once shown.
      treeFiles: data.treeFiles ?? null,
      treeDependencies: data.treeDependencies ?? null,
      bundleHashes: data.bundleHashes ?? [],
    })
    configureDepsDir(state.reports)
    if (stampUpstreamFindings(state.reports)) clearMergedGroups()
    state.revalidateConflicts = getRevalidationConflicts()
    // The lens is set before the opening filters are derived, except under
    // `keepLens` (a folded copy, whose left-out rows might say otherwise).
    configureReportRevalidation({ held: keepLens })
    // Opening filters are tuned over the rows the view SHOWS.
    if (isFirst && !keepFilters) {
      resetFilters()
      applyOpeningFilters(getShownGroups())
    }
    if (renderView) await renderAfterAnimationFrame(gen)
    return true
  } catch (err) {
    alert(`Failed to parse ${name}: ${err.message}`)
  }
}

// Headless entry point for the `print` command; repeated calls accumulate.
window.__loadFile = (name, content) => ingestReport(name, content)

// `severities`: an array (empty clears; null/undefined leaves it).
window.__setFilters = ({ severities, confMin } = {}) => {
  if (severities != null) state.filterSeverities = new Set(severities)
  if (confMin !== undefined) state.filterConfMin = confMin
  render()
}

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && document.body.classList.contains('report-fullscreen')) {
    document.body.classList.remove('report-fullscreen')
  }
})

document.addEventListener('dragover', (e) => e.preventDefault())
document.addEventListener('drop', (e) => {
  e.preventDefault()
  if (e.target.closest('#drop-zone')) return
  addFiles(e.dataTransfer.files)
})

dropZone.addEventListener('dragover', (e) => {
  e.preventDefault()
  if (!isManagedUiMode()) dropZone.classList.add('hover')
})
dropZone.addEventListener('dragleave', () => dropZone.classList.remove('hover'))
dropZone.addEventListener('drop', (e) => {
  e.preventDefault()
  dropZone.classList.remove('hover')
  addFiles(e.dataTransfer.files)
})

// Only the `.drop-prompt-action` button opens the picker: the surface around
// it is a window drag handle in WCO mode. The value is reset after each change
// so the same file can be picked again.
let filePickerInput = null
function openFilePicker() {
  if (isManagedUiMode()) return
  if (!filePickerInput) {
    filePickerInput = document.createElement('input')
    filePickerInput.type = 'file'
    filePickerInput.multiple = true
    filePickerInput.hidden = true
    filePickerInput.addEventListener('change', () => {
      // Copied BEFORE the reset: `input.files` is live, `.value = ''`
      // empties it, and async addFiles reaches its loop only after.
      const files = [...filePickerInput.files]
      if (files.length > 0) addFiles(files)
      filePickerInput.value = ''
    })
    document.body.append(filePickerInput)
  }
  filePickerInput.click()
}
dropZone.addEventListener('click', (e) => {
  const managedPage = e.target.closest('[data-managed-page]')
  if (managedPage) { void navigateToAdminPage(managedPage.dataset.managedPage); return }
  if (e.target.closest('[data-managed-login]')) { void managedLogin(state.managed?.loginPath); return }
  // Held with a key, a team card's link opens as the browser would.
  const link = e.target.closest('a[data-team-card-link]')
  if (link) {
    const route = plainClick(e) && managedHistory?.active ? parseManagedRoute(new URL(link.href)) : null
    if (!route) return
    e.preventDefault()
    void managedHistory.navigate(link.dataset.repositoryName ? { ...route, repo: link.dataset.repositoryName } : route)
    return
  }
  const workspace = e.target.closest('[data-landing-workspace]')
  if (workspace) {
    void switchToWorkspace(workspace.dataset.landingWorkspace)
    return
  }
  if (e.target.closest('.drop-prompt-action')) openFilePicker()
})
