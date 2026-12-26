import { store } from '@rray/frontend/state-management'
import type { ManagedComment } from '../common/managed/comments.ts'
import { getItem as getSecureItem, mutate as mutateSecureItem, onAfterHydrate } from './secure-storage.js'
import { type ManagedServerInfo, type ServerMode, type ServerProtocol, isCombinedServerMode, isManagedModeLink, readCachedServerInfo, resolveServerMode } from './sync/server-mode.ts'

export const VIEW_MODE_KEY = 'deepview.viewMode'
export const SEVERITY_MODE_KEY = 'deepview.severityMode'
export const REPO_URLS_KEY = 'deepview.repoUrls'
export const FOCUS_SPLIT_KEY = 'deepview.focusSplit'
export const KANBAN_DETAIL_FULLSCREEN_KEY = 'deepview.kanbanDetailFullscreen'
export const BUNDLE_SOURCE_WRAP_KEY = 'deepview.bundleSourceWrap'
const VALID_SEVERITY_MODES = new Set(['corrected', 'original'])

// Focus view: the card / Code panel divider, as a percentage of the pane's
// width, clamped so neither pane can be dragged shut.
export const FOCUS_SPLIT_DEFAULT = 50
export const FOCUS_SPLIT_MIN = 20
export const FOCUS_SPLIT_MAX = 80

export type ViewMode = 'table' | 'list' | 'grouped' | 'kanban' | 'focus'

// A place the focus view's Code panel has shown; `range` is null for a link
// that named no line.
export type FocusCodePos = {
  integrity: string
  file: string
  range: { start: number, end: number } | null
}
// Display lens only: 'corrected' shows a finding's `correctedSeverity` where
// present, 'original' the analyzer's `severity`.
export type SeverityMode = 'corrected' | 'original'
export type CurrentView = 'findings' | 'files' | 'bundles' | 'lockfile' | 'workspace-reports' | 'workspace-bundles' | 'workspace-repositories' | 'links' | 'scan' | 'manage' | 'admin-users' | 'manage-repos' | 'manage-reports' | 'manage-bundles' | 'manage-history' | 'manage-scans' | 'manage-teams' | 'npm' | 'reviews' | 'profile' | 'repository-pull'

// The lockfile the 'lockfile' view shows, dropped in local or e2e mode and
// never saved (ui/view/lockfile-drop.js): its name, as the Code tab's pane
// takes a bundle's file, in a bundle of it alone.
export type DroppedLockfile = {
  name: string
  details: { kind: 'sourcemap'; integrity: string; size: number; json: { version: 3; sources: string[]; sourcesContent: string[] } }
}

// The links file the 'links' view shows (client/linked-findings.js). While
// it is open `state.reports` is empty, but `currentFile` still names it.
export type OpenLinksFile = {
  managedId?: string
  name: string
  groups: string[][]
  skipped: number
}
export type TriageBucket = 'inprogress' | 'fixed' | 'invalid' | 'deleted' | 'ignored'
// The board adds an untriaged column; Ignored covers shared App/own-code
// triage and per-report dependency ignores.
export type KanbanColumnKey = TriageBucket | 'untriaged'
export type ShownTriage = TriageBucket

// '' = off, 'with' = only findings carrying it, 'without' = only those lacking it.
export type AnnotationFilterState = '' | 'with' | 'without'

// One finding's triage annotations. Unset fields are absent, and emptied
// entries are dropped (triage-entry.ts).
export type TriageEntry = {
  color?: string
  triage?: TriageBucket
  comment?: string
  fix?: string
  // `false` is an explicit unflag, kept (not pruned) so sync lets it
  // overwrite a peer's stale `true`.
  flagged?: boolean
  // Reports in which a dependency finding is ignored.
  ignoredReports?: string[]
  // Report ignores already classified as dependency-only. Legacy scopes
  // lack this marker and still need App/own-code migration.
  scopedIgnoredReports?: string[]
  // Legacy form of `triage: 'deleted'`, migrated on load.
  deleted?: boolean
}

// Nested shapes not yet typed (bundle metadata, ingested findings) are `unknown`.
export interface State {
  reports: unknown[]
  workspaceMerges: Array<Set<string>>
  currentFile: string | null
  currentWorkspace: string | null
  currentManagedTeam: string | null
  currentManagedReport: string | null
  currentReportWorkspace: string | null
  currentView: CurrentView
  currentLinks: OpenLinksFile | null
  storedFiles: string[]
  bundles: unknown[]
  selectedBundle: string | null
  selectedBundleWorkspace: string | null
  scanSelection: { bundleId: string, repoId?: string | number } | { mode: 'report', reportMode: 'link' } | null
  bundleCreationRepoId: number | null
  // The scope Risk scans, as its route names it (common/managed/routes.js).
  riskSelection: { riskScope?: 'all' | 'team' | 'repo', riskTarget?: string | number } | null
  // The results Risk shows, as the route of any of its pages names them (risk-routes.js riskViewFields).
  riskView: { riskTab?: string, riskKind?: string }
  bundleDetails: unknown
  bundleDetailsTab: string
  teamDependenciesTab: 'pulls' | 'versions' | 'branch' | 'reviews'
  teamDependenciesReview: { repoId: number, number: number } | null
  teamDependenciesSort: 'newest' | 'updated' | 'fewest'
  teamDependenciesAllBranches: boolean
  teamDependenciesDrafts: boolean
  selectedPackage: string | null
  selectedPackageVersion: string | null
  packageDetailsTab: 'overview' | 'issues'
  packageSlideTriage: 'invalid' | 'deleted' | null
  packageSlideTransient: boolean
  packagesSearchQuery: string
  packagesSortBy: string
  expandedPackages: Set<string>
  selectedRepository: string | null
  repositoryDetailsTab: 'overview' | 'issues'
  repositorySlideTriage: 'invalid' | 'deleted' | null
  repositorySlideTransient: boolean
  repositoriesSearchQuery: string
  repositoriesSortBy: string
  bundleSourceFile: string | null
  bundleSourceFindingIdx: number | null
  bundleSourceTargetLine: { bundle: string | null; path: string; line: number; end?: number; anchor?: number } | null
  bundleSourceWrap: boolean
  bundleSourcePretty: false | 'indented' | 'folded'
  bundleCodeTerminal: boolean
  bundleSourceLockfile: boolean
  droppedLockfile: DroppedLockfile | null
  // A file for the Code tab to open once its sources load: by a link's
  // number, or by path.
  bundleCodeFileRequest: { bundle: string; file: number; line?: number; endLine?: number } | { bundle: string; path: string } | null
  npmLookup: { input: string; error: string | null }
  // The npm version opening, as its route names it (render-bundle.js).
  npmOpening: { name: string; spec: string | null; tab: string } | null
  repositoryCodeOpening: { repoId: number; commit: string | null; path: string; tab: string; repo: string | null; error: string | null } | null
  // Why linking a GitHub account was refused, from the profile's route.
  profileLinkError: string | null
  repositoryPull: { repoId: number; number: number } | null
  // A directory or revision opening in place of the one shown, while the
  // navigation that asked for it is current.
  repositoryCodePending: { integrity: string; generation: number; repository: object } | null
  bundleCompare: { bundle: string; target: string; mode: 'overview' | 'code' } | null
  bundleOverviewFilesSort: 'name' | 'size' | 'flags'
  bundleOverviewPackagesSort: 'name' | 'size'
  bundleCodeHistory: { bundle: string | null; files: string[]; at: number } | null
  bundleCodeSearchMode: string
  bundleCodeSearchQuery: string
  bundleSearchQuery: string
  bundleSearchRegex: boolean
  bundleSearchCase: boolean
  bundleSearchContext: boolean
  filterSeverities: Set<string>
  filterColors: Set<string>
  filterSources: Set<string>
  filterAnalyzer: string
  filterModel: string
  filterValidationModel: string
  filterRepo: string
  filterRevalidate: string
  filterPartial: string
  showRevalidation: boolean
  revalidationDetailed: boolean
  upstreamOnly: boolean
  revalidateConflicts: Map<string, { finding: unknown, copies: Array<{ reportName: string, fields: Record<string, unknown> }> }>
  codePreviews: Set<string>
  filterConfMin: number
  filterConfMax: number
  filterInclude: string
  filterIncludeNegate: boolean
  // Annotation filters, AND-combined.
  filterComment: AnnotationFilterState
  filterIssue: AnnotationFilterState
  filterFix: AnnotationFilterState
  filterFlagged: AnnotationFilterState
  // Report-only links to resolved finding IDs absent from this report.
  filterDuplicates: AnnotationFilterState
  // Source/underlying rows spanning multiple repositories or npm packages.
  filterCrossContext: AnnotationFilterState
  // App rows with more than one App finding in the row.
  filterAppStacked: AnnotationFilterState
  filterSecurity: AnnotationFilterState
  repoUrl: string
  repoEditing: boolean
  sortBy: string
  viewMode: ViewMode
  severityMode: SeverityMode
  triage: Map<string, TriageEntry>
  shownTriage: ShownTriage | null
  nextFindingId: number
  activeTabByGroup: Map<string, string>
  tableSelectedGid: string | null
  filesViewMode: 'table' | 'list'
  filesSearch: string
  filesSelectedFile: string | null
  kanbanPopoverGid: string | null
  kanbanDetailFullscreen: boolean
  kanbanExpandedColumn: KanbanColumnKey | null
  focusGid: string | null
  focusCodeTick: number
  focusCodeStack: FocusCodePos[]
  focusCodeAt: number
  focusSplit: number
  codeBlockTick: number
  bundleHashTick: number
  linksTick: number
  findingIndexTick: number
  // The active server protocol, seeded from the cache so the first paint is
  // right, then confirmed by the `server-info` connect frame.
  serverMode: ServerProtocol | 'standalone'
  // Advertised modes/default stay separate from the active protocol. The
  // selection is memory-only; managed URLs can seed it on page load.
  serverModeConfig: ServerMode | null
  serverModeSelection: ServerProtocol | null
  // UI-only: a managed server viewed in local (offline) mode, or the offline
  // fallback while the protocol is unknown. The protocol stays managed.
  localMode: boolean
  // Managed entry points are retained while viewing the e2e side of a
  // combined deployment, so switching back can use the same login route.
  managed: ManagedServerInfo | null
  // Fresh runtime discovery only; never restored from the protocol cache.
  deepviewScanServer: string | null
  githubNewIssueLabels: string
  // Null when logged out / e2e / standalone (client/managed/session.js).
  managedSession: { id: string; login: string; name: string | null; avatarUrl: string | null; role: string; csrfToken: string | null; publicShare?: boolean } | null
  // Empty when logged out / e2e.
  managedTeams: { id: string; name: string; permissions?: { dependencies: boolean; security: boolean }; reports: { id: string; filename: string; analyzer?: string | null }[]; bundles: { id: string; filename: string; repoFullName: string }[] }[]
  // The open managed team report, which keys server-side triage
  // (ui/view/managed-triage.js).
  managedReport: { id: string; filename: string } | null
  // A merged team view's reports, to route each finding's triage.
  managedReports: { id: string; filename: string }[]
  managedComments: Map<string, ManagedComment[]>
  managedIssues: Map<string, { url: string; autoFix: string | null; duplicateOf: string | null }>
}

// View mode is session-local; clear what older builds persisted.
try { localStorage.removeItem(VIEW_MODE_KEY) } catch {}

// Non-sensitive preferences live in raw localStorage, validated on read.
function readSavedSeverityMode(): SeverityMode | null {
  try {
    const v = localStorage.getItem(SEVERITY_MODE_KEY)
    return v !== null && VALID_SEVERITY_MODES.has(v) ? (v as SeverityMode) : null
  } catch { return null }
}

// 'true' / 'false'; anything else reads as unset.
function readSavedBoolean(key: string): boolean | null {
  try {
    const v = localStorage.getItem(key)
    return v === 'true' ? true : v === 'false' ? false : null
  } catch { return null }
}

// Clamped, and rounded to a tenth of a percent to drop a drag's sub-pixel
// noise; non-numeric input gives the default.
export function clampFocusSplit(pct: number): number {
  if (!Number.isFinite(pct)) return FOCUS_SPLIT_DEFAULT
  const rounded = Math.round(pct * 10) / 10
  return Math.min(Math.max(rounded, FOCUS_SPLIT_MIN), FOCUS_SPLIT_MAX)
}

// An out-of-range stored split is clamped rather than discarded.
function readSavedFocusSplit(): number | null {
  try {
    const raw = localStorage.getItem(FOCUS_SPLIT_KEY)
    // `Number('')` is 0, which would clamp to the minimum.
    if (raw === null || raw.trim() === '') return null
    const pct = Number(raw)
    return Number.isFinite(pct) ? clampFocusSplit(pct) : null
  } catch { return null }
}

// Repo URLs the user typed, per report filename, as one JSON map.
function parseRepoUrlMap(raw: string | null): Record<string, string> {
  try {
    const parsed = JSON.parse(raw || '{}')
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, string>
    }
    return {}
  } catch { return {} }
}
// This tab's edits until they are stored, '' for a URL removed.
const unsavedRepoUrls = new Map<string, { url: string }>()
function putRepoUrl(map: Record<string, string>, name: string, url: string): void {
  if (url) map[name] = url
  else delete map[name]
}
export function readRepoUrlMap(): Record<string, string> {
  const map = parseRepoUrlMap(getSecureItem(REPO_URLS_KEY))
  for (const [name, { url }] of unsavedRepoUrls) putRepoUrl(map, name, url)
  return map
}
export function loadRepoUrlFor(name: string | null | undefined): string {
  if (!name) return ''
  return readRepoUrlMap()[name] ?? ''
}

// Fired after the cache update, so listeners read the new value.
const repoUrlChangeListeners = new Set<(name: string) => void>()
export function onRepoUrlChanged(cb: (name: string) => void): () => void {
  repoUrlChangeListeners.add(cb)
  return (): void => { repoUrlChangeListeners.delete(cb) }
}
function notifyRepoUrlChanged(name: string): void {
  for (const cb of repoUrlChangeListeners) {
    try { cb(name) } catch (err) { console.warn('repo-url listener:', err) }
  }
}

export function saveRepoUrlFor(name: string | null | undefined, url: string): void {
  // Managed report metadata belongs to the server; inline edits stay in memory.
  if (isManagedUiMode()) return
  if (!name) return
  // Callers read the value straight back. Only this edit is stored, over what
  // sibling tabs wrote: this tab's map may not have it yet.
  const edit = { url }
  unsavedRepoUrls.set(name, edit)
  void mutateSecureItem(REPO_URLS_KEY, (currentFromDisk) => {
    const map = parseRepoUrlMap(currentFromDisk)
    putRepoUrl(map, name, url)
    return JSON.stringify(map)
  }).catch((err: unknown) => console.warn('saveRepoUrlFor:', err)).finally(() => {
    if (unsavedRepoUrls.get(name) === edit) unsavedRepoUrls.delete(name)
  })
  notifyRepoUrlChanged(name)
}

// Merges a triage backup's repo URLs, in `applyTriageImport`'s modes.
export async function importRepoUrls(imported: Record<string, string>, mode: 'replace' | 'prefer-imported' | 'prefer-current'): Promise<void> {
  await mutateSecureItem(REPO_URLS_KEY, (currentFromDisk) => {
    const current = parseRepoUrlMap(currentFromDisk)
    const merged =
      mode === 'replace' ? { ...imported }
      : mode === 'prefer-imported' ? { ...current, ...imported }
      : { ...imported, ...current }
    return JSON.stringify(merged)
  })
  propagateRepoUrlChangesFromStorage()
}

// Adopts an import's repo URLs only where this browser has none, deciding
// inside one `mutateSecureItem` turn so a sibling tab's URL can't be
// overwritten. Resolves with the names adopted.
export async function adoptRepoUrls(imported: Record<string, string>): Promise<string[]> {
  if (!imported || typeof imported !== 'object') return []
  let landed: string[] = []
  await mutateSecureItem(REPO_URLS_KEY, (currentFromDisk: string | null) => {
    const map = parseRepoUrlMap(currentFromDisk)
    landed = []
    for (const [name, url] of Object.entries(imported)) {
      if (!name || typeof url !== 'string' || !url || map[name]) continue
      map[name] = url
      landed.push(name)
    }
    // Unchanged, so nothing is written.
    if (landed.length === 0) return currentFromDisk
    return JSON.stringify(map)
  })
  if (landed.length === 0) return landed
  propagateRepoUrlChangesFromStorage()
  for (const name of landed) notifyRepoUrlChanged(name)
  return landed
}

export async function adoptRepoUrlFor(name: string | null | undefined, url: string): Promise<boolean> {
  if (!name || !url) return false
  const landed = await adoptRepoUrls({ [name]: url })
  return landed.length > 0
}

// The cached server protocol, so the first render is in the right mode.
const INITIAL_SERVER_INFO = readCachedServerInfo()
const INITIAL_MODE_SELECTION = isManagedModeLink(INITIAL_SERVER_INFO?.mode ?? 'e2e', globalThis.location?.pathname ?? '') ? 'managed' : null

export const state: State = store<State>({
  // One OPFS-backed report at a time, except for headless callers
  // (`window.__loadFile` in src/print.js), whose repeated ingests accumulate.
  reports: [],
  // Duplicate-merge instructions recorded at ingest, each an order-preserving
  // Set of member ids, for entries whose ids span already-loaded groups. The
  // workspace view (group.js getMergedGroups) unions the groups they name.
  workspaceMerges: [],
  // The displayed OPFS basename, or null (drop zone visible).
  currentFile: null,
  // The workspace of a merged-workspace load; mutually exclusive with
  // `currentFile`.
  currentWorkspace: null,
  currentManagedTeam: null,
  currentManagedReport: null,
  // Parent of the selected report row, without enabling merged mode.
  currentReportWorkspace: null,
  // Views whose gate fails ('files', 'bundles') fall back to 'findings'.
  currentView: 'findings',
  // Set by `switchToFile` for a links file; cleared by every other load path.
  currentLinks: null,
  // Cached for synchronous render; every renderSidebar() refreshes it.
  bundles: [],
  // The report names on this device, cached for synchronous render (the sync
  // badge asks while painting); every renderSidebar() refreshes it.
  storedFiles: [],
  // The open bundle row's integrity, and its parsed details once loaded.
  selectedBundle: null,
  selectedBundleWorkspace: null,
  scanSelection: null,
  bundleCreationRepoId: null,
  riskSelection: null,
  riskView: {},
  bundleDetails: null,
  // The bundle view's tab. The overview's nested 'packages' / 'files' /
  // 'reports' ride this field too, so the persisted value needs no migration.
  bundleDetailsTab: 'overview',
  // A team's Dependencies sub-tab, as /team/<slug>/dependencies[/<tab>] names it.
  teamDependenciesTab: 'pulls',
  // The pull request whose versions its Dependencies review together, none on its sub-tabs.
  teamDependenciesReview: null,
  // Pull requests order: newest opened, latest updated, or fewest versions to review.
  teamDependenciesSort: 'newest',
  // Whether pull requests into non-default branches show too.
  teamDependenciesAllBranches: false,
  teamDependenciesDrafts: false,
  // The open package row; a selection that falls out of the filter clears at render.
  selectedPackage: null,
  // The pinned version of a multi-version package, or null.
  selectedPackageVersion: null,
  // 'issues' opens the full-width slide in place of list + details.
  packageDetailsTab: 'overview',
  // The Issues slide's bucket: null = live, else 'invalid' / 'deleted'.
  packageSlideTriage: null,
  // Opened from the row's Issues shortcut, so going back also clears the
  // selection.
  packageSlideTransient: false,
  packagesSearchQuery: '',
  packagesSortBy: 'findings-desc',
  // Packages whose older versions are expanded; session-only.
  expandedPackages: new Set<string>(),
  // The Repositories view mirrors Packages, for own-source findings.
  selectedRepository: null,
  repositoryDetailsTab: 'overview',
  repositorySlideTriage: null,
  repositorySlideTransient: false,
  repositoriesSearchQuery: '',
  repositoriesSortBy: 'findings-desc',
  // The source viewer's open file and highlighted finding, reset on bundle
  // change / view switch.
  bundleSourceFile: null,
  bundleSourceFindingIdx: null,
  // The line (or `line`–`end` range, extended from `anchor` by shift-click)
  // a link last opened, scoped to its bundle and file.
  bundleSourceTargetLine: null,
  bundleSourceWrap: readSavedBoolean(BUNDLE_SOURCE_WRAP_KEY) ?? true,
  // Pretty-printing of minified files, and the JSON layout: 'indented' as
  // JSON.stringify writes it, or 'folded' (whatever fits on a line stays).
  bundleSourcePretty: false,
  // Whether the Code tab shows the Terminal shell under its code panel; kept
  // for the page session.
  bundleCodeTerminal: false,
  bundleSourceLockfile: false,
  // A lockfile dropped in local or e2e mode, kept in memory only
  // (ui/view/lockfile-drop.js).
  droppedLockfile: null,
  // Kept until the tab has the sources to read it from; dropped with any
  // other bundle or tab.
  bundleCodeFileRequest: null,
  npmLookup: { input: '', error: null },
  npmOpening: null,
  repositoryCodeOpening: null,
  repositoryCodePending: null,
  profileLinkError: null,
  repositoryPull: null,
  // Dropped with any other bundle or tab, like the Code request.
  bundleCompare: null,
  bundleOverviewFilesSort: 'name',
  bundleOverviewPackagesSort: 'size',
  bundleCodeHistory: null,
  // The Code tab's rail filter: `mode` picks paths, content or findings.
  bundleCodeSearchMode: 'files',
  bundleCodeSearchQuery: '',
  // The Search tab's full-bundle search, separate from the rail filter.
  bundleSearchQuery: '',
  bundleSearchRegex: false,
  bundleSearchCase: false,
  bundleSearchContext: true,
  // Multi-select; empty = no filter. Colors include 'none' for unmarked.
  filterSeverities: new Set<string>(),
  filterColors: new Set<string>(),
  // 'own' | 'modules'; empty = no filter.
  filterSources: new Set<string>(),
  // '' = no filter. NULL_ANALYZER_SENTINEL / NULL_MODEL_SENTINEL
  // (view/filters.js) select findings with none. Models match by pretty name;
  // a revalidation pass's own row answers to `filterValidationModel`.
  filterAnalyzer: '',
  filterModel: '',
  filterValidationModel: '',
  // '' = no filter; NO_REPO_SENTINEL selects findings with no derivable repo.
  filterRepo: '',
  // A REVALIDATE_FILTERS outcome, or 'unrevalidated'; '' = no filter. An
  // outcome the loaded set no longer reaches is cleared in render.js.
  filterRevalidate: '',
  // Partial rows under Confirmed: '' keeps them, 'exclude' / 'only'.
  filterPartial: '',
  // The toolbar's "App" switch: off shows the code as written, without the
  // revalidation pass. render.js forces it on where there is nothing to hide.
  showRevalidation: true,
  // Shows the analyzer's rows beneath a pass row, and the Partial chip.
  revalidationDetailed: false,
  // The upstream lens: the dependencies' own code
  // (workspace-groups.js mergeReportGroups).
  upstreamOnly: false,
  // Copies of one finding disagreeing about the revalidation pass, recorded
  // at ingest; render.js then drops the layer. Cleared with `state.reports`.
  revalidateConflicts: new Map(),
  // Open source previews, keyed `<tabKey>\0<path>\0<line>`; not persisted.
  codePreviews: new Set<string>(),
  // 0 / 10 means no filter (see matchesFilters).
  filterConfMin: 0,
  filterConfMax: 10,
  filterInclude: '',
  filterIncludeNegate: false,
  filterComment: '',
  filterIssue: '',
  filterFix: '',
  filterFlagged: '',
  filterDuplicates: '',
  filterCrossContext: '',
  filterAppStacked: '',
  filterSecurity: '',
  repoUrl: '',
  // While the header's repo chip is expanded into its input.
  repoEditing: false,
  sortBy: 'severity',
  // Deliberately not persisted: every load opens on the triage board.
  viewMode: 'kanban',
  severityMode: readSavedSeverityMode() ?? 'corrected',
  // Keyed by `tabKey(f)` = `f.id ?? String(f._id)`, per finding even within a
  // dedup group. Written through triage-entry.ts (whole-entry replace) so
  // readers re-render.
  triage: new Map<string, TriageEntry>(),
  // null = live view; otherwise only that triage bucket.
  shownTriage: null,
  nextFindingId: 0,
  // The active tab per dedup group, by `groupKey(g)`; session-only.
  activeTabByGroup: new Map<string, string>(),
  tableSelectedGid: null,
  filesViewMode: 'table',
  filesSearch: '',
  filesSelectedFile: null,
  kanbanPopoverGid: null,
  // Persisted, unlike the board's other state: a reading preference.
  kanbanDetailFullscreen: readSavedBoolean(KANBAN_DETAIL_FULLSCREEN_KEY) ?? false,
  // The column shown alone across the board, or null.
  kanbanExpandedColumn: null,
  // Null = position 0. A stale gid falls back to the previous index, so
  // triaging the focused finding advances the queue.
  focusGid: null,
  // Ticks bumped when module-level caches fill (Code panel sources, code
  // block highlights, the hash, links and finding indexes), so renders that
  // read them track the change.
  focusCodeTick: 0,
  // The Code panel's history: entry 0 is the focused finding's own file.
  // Cleared when the focus moves to another finding.
  focusCodeStack: [],
  focusCodeAt: 0,
  // Persisted by ui/view/focus-splitter.js.
  focusSplit: readSavedFocusSplit() ?? FOCUS_SPLIT_DEFAULT,
  codeBlockTick: 0,
  bundleHashTick: 0,
  linksTick: 0,
  findingIndexTick: 0,
  // Reload uses the advertised default unless the URL names a managed page.
  serverMode: resolveServerMode(INITIAL_SERVER_INFO?.mode ?? 'e2e', INITIAL_MODE_SELECTION),
  serverModeConfig: INITIAL_SERVER_INFO?.mode ?? null,
  serverModeSelection: INITIAL_MODE_SELECTION,
  deepviewScanServer: null,
  githubNewIssueLabels: INITIAL_SERVER_INFO?.githubNewIssueLabels ?? '',
  localMode: false,
  managed: INITIAL_SERVER_INFO?.managed ?? null,
  managedSession: null,
  managedTeams: [],
  managedReport: null,
  managedReports: [],
  managedComments: new Map(),
  managedIssues: new Map(),
})

// `serverMode` stays managed in local mode; this is what the UI shows.
export function isManagedUiMode(): boolean {
  return state.serverMode === 'managed' && !state.localMode
}

export function setLocalMode(enabled: boolean): void {
  state.localMode = Boolean(enabled)
}

export function configureClientMode(mode: ServerMode, pathname = globalThis.location?.pathname ?? ''): void {
  const managedLink = isManagedModeLink(mode, pathname)
  if (managedLink) state.serverModeSelection = 'managed'
  state.serverModeConfig = mode
  state.serverMode = resolveServerMode(mode, state.serverModeSelection)
  if (state.serverModeSelection !== state.serverMode) state.serverModeSelection = null
  if (managedLink || state.serverMode === 'e2e' || isCombinedServerMode(mode)) setLocalMode(false)
}

export function toggleClientMode(): boolean {
  if (isCombinedServerMode(state.serverModeConfig)) {
    state.serverModeSelection = state.serverMode === 'managed' ? 'e2e' : 'managed'
    state.serverMode = state.serverModeSelection
    setLocalMode(false)
    return true
  }
  if (state.serverMode !== 'managed') return false
  setLocalMode(!state.localMode)
  return true
}

export function clientModeLabel(): 'managed' | 'local' | 'e2e' | 'standalone' {
  if (state.serverMode === 'standalone' && state.localMode) return 'local'
  if (state.serverMode !== 'managed') return state.serverMode
  return state.localMode ? 'local' : 'managed'
}

// Re-derives the header chip's URL after a hydrate (not on the raw
// `storage` event, which precedes the decrypted cache), unless the user is
// mid-edit.
export function propagateRepoUrlChangesFromStorage(): void {
  if (isManagedUiMode() || state.repoEditing) return
  if (state.currentFile) state.repoUrl = loadRepoUrlFor(state.currentFile)
}
onAfterHydrate(propagateRepoUrlChangesFromStorage)
