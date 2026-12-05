// Lazy source loader for finding panels and previews. Managed views fetch only
// report-selected files; local/e2e views read bundles. Neither changes the
// active bundle view.
import { bundleFilePath, bundlesForFileHash, isManagedUiMode, readBundleIndex, state } from '#client/index.js'
import { fetchReportSources, readReportSources } from './client-managed.js'
import { activeTabFor } from './group.js'
import { buildBundleDetails } from './bundle-load.js'
import { parseBundleMetadata } from '../../common/bundle-metadata.js'
import { bundleFilesAsMap, bundlePackageDirs, bundlePackageRepos, bundleSourcesAsMap } from '../../common/bundle-sources.js'
import { bundleSourceImports, sourceLinkResolver } from '../../common/bundle-source-links.js'
import { controlMarkup } from './control-chars.js'
import { historyFor } from './focus-code-history.js'
import { readKept, trimKept } from './kept-entries.js'
import { lineRange } from './format.js'
import { langForPath, highlight as prismHighlight } from './prism-highlight.js'
import { render } from './render.js'
import { report } from './dom.js'
import { revealCitedLines } from './reveal-cited.js'

// integrity → { sources, packageFiles, packageDirs, imports, formats, loading, error }:
// the last KEPT_BUNDLE_SOURCES bundles read, plus any loading or on screen.
const KEPT_BUNDLE_SOURCES = 4
const sourcesCache = new Map()
// The bundles the last render's reads touched, and those the current one has.
let shownSources = new Set()
let showingSources = null
function readSources(integrity) {
  if (!showingSources) {
    showingSources = new Set()
    queueMicrotask(() => {
      shownSources = showingSources
      showingSources = null
    })
  }
  showingSources.add(integrity)
  return readKept(sourcesCache, integrity)
}
// Never lets go of one on screen, which a repaint would read again at once.
function trimSources() {
  const held = (entry, integrity) => entry.loading || shownSources.has(integrity) || showingSources?.has(integrity)
  trimKept(sourcesCache, KEPT_BUNDLE_SOURCES, held, integrity => {
    sourcesCache.delete(integrity)
    for (const key of [...highlightCache.keys()]) if (key.startsWith(`${integrity}\0`)) highlightCache.delete(key)
  })
}

// integrity\0file → prism's HTML, or null for a language it can't highlight.
const highlightCache = new Map()
const highlightPending = new Set()
// Weak ownership gives highlighted managed bodies their response's lifetime.
const managedHighlights = new WeakMap()
const managedLoads = new Set()

// The tick for observer-util's readers, render() a microtask later.
function repaintCode(reveal = false) {
  state.focusCodeTick++
  queueMicrotask(render)
  if (reveal) queueMicrotask(revealFocusCodeLines)
}

function kickHighlight(integrity, file, content, format, resolveString, cache = highlightCache, pending = highlightPending) {
  const key = `${integrity}\0${file}`
  if (cache.has(key) || pending.has(key)) return
  const lang = langForPath(file, format, content)
  if (!lang) {
    cache.set(key, null)
    return
  }
  pending.add(key)
  ;(async () => {
    const html = await prismHighlight(content, lang, resolveString)
    pending.delete(key)
    // Not for a bundle let go meanwhile, which would keep it for nothing.
    if (cache === highlightCache && !sourcesCache.has(integrity)) return
    cache.set(key, typeof html === 'string' ? controlMarkup(html) : null)
    repaintCode()
  })()
}

async function loadSources(integrity) {
  // A bundle `state.bundles` doesn't list yet isn't remembered: the list
  // fills on the sidebar's first render, perhaps after a focus-view click.
  const existing = sourcesCache.get(integrity)
  if (existing && (existing.loading || existing.sources)) return
  const entry = (state.bundles ?? []).find((b) => b.integrity === integrity)
  if (!entry) return
  sourcesCache.set(integrity, { sources: null, loading: true, error: null })
  try {
    const details = await buildBundleDetails(integrity, entry)
    rememberPackageRepos(integrity, details)
    const sources = bundleSourcesAsMap(details)
    sourcesCache.set(integrity, { sources, packageFiles: bundleFilesAsMap(details), packageDirs: bundlePackageDirs(details), imports: bundleSourceImports(details, sources), formats: details.kind === 'stasis' ? details.bundle?.formats : null, loading: false, error: details.error ?? null })
  } catch (err) {
    sourcesCache.set(integrity, { sources: null, loading: false, error: err.message })
  }
  trimSources()
  // On a fresh microtask: inside the await chain, Lit could commit before the
  // panel sees the cache and stay on "Loading…".
  repaintCode(true)
}

export function revealFocusCodeLines() {
  const rows = report.querySelectorAll('.focus-code-line-active')
  if (rows.length === 0) return
  revealCitedLines(rows[0].closest('.focus-code-body'), rows)
}

// integrity → `{ dirs, repos }` (dirs longest first, so a path's own package
// matches first), null for none, or a pending read of the bundle's index.
const packageRepoCache = new Map()

function rememberPackageRepos(integrity, details) {
  const repos = bundlePackageRepos(details)
  packageRepoCache.set(integrity, repos.size === 0 ? null
    : { dirs: [...details.bundle.modules.keys()].filter((dir) => dir !== '.').toSorted((a, b) => b.length - a.length), repos })
}

// Only the index: a bundle without a current one isn't opened for this;
// loadSources answers for it when the panel loads it.
function loadPackageRepos(integrity) {
  const known = packageRepoCache.get(integrity)
  if (known instanceof Promise) return known
  if (known !== undefined) return Promise.resolve()
  const job = (async () => {
    let details = null
    try {
      const data = await readBundleIndex(integrity)
      details = data ? parseBundleMetadata(data, integrity) : null
    } catch { details = null }
    // The panel's load may have answered while this read.
    if (packageRepoCache.get(integrity) !== job) return
    if (details && !details.stale) rememberPackageRepos(integrity, details)
    else packageRepoCache.set(integrity, null)
    repaintCode()
  })()
  packageRepoCache.set(integrity, job)
  return job
}

// `{ file, repo }` for an evidence row in a dependency the finding's bundle
// records (format.js evidenceUrl's `shipped`), else null. Answers from what
// is loaded, starting a read of a local bundle's index where needed.
export function bundleDependencyRepo(f, row) {
  const bundle = attachedBundle(f)
  if (!bundle || typeof row?.file !== 'string' || row.file === '') return null
  if (bundle.reportId) {
    const data = readReportSources(bundle.reportId)?.data
    const path = data ? data.paths.get(row.file) ?? (data.sources.has(row.file) ? row.file : null) : null
    const dir = path === null ? null : data.packageDirs.get(path)
    const repo = dir ? data.packageRepos?.get(dir) : null
    return repo ? { file: path.slice(dir.length + 1), repo } : null
  }
  if (isManagedUiMode()) return null
  const known = packageRepoCache.get(bundle.integrity)
  if (known === undefined) void loadPackageRepos(bundle.integrity)
  if (!known || known instanceof Promise) return null
  const path = bundleFilePath(bundle.integrity, row.file)
  const dir = typeof path === 'string' ? known.dirs.find((d) => path.startsWith(`${d}/`)) : null
  const repo = dir ? known.repos.get(dir) : null
  return repo ? { file: path.slice(dir.length + 1), repo } : null
}

// Settles once bundleDependencyRepo can answer for the finding.
export async function loadBundleDependencyRepos(f) {
  const bundle = attachedBundle(f)
  if (!bundle) return
  if (bundle.reportId) await fetchReportSources(bundle.reportId).catch(() => null)
  else if (!isManagedUiMode()) await loadPackageRepos(bundle.integrity)
}

// `{ integrity, file, reportId? }`, else null: the one answer to "do we have
// its code". Locally, a bundle the analyzer ran against holding the file's
// content hash; managed, the report endpoint's paths.
export function attachedBundle(f) {
  if (isManagedUiMode()) {
    if (!f?._managedReportId || !Array.isArray(f._bundleHashes) || f._bundleHashes.length === 0) return null
    void state.focusCodeTick
    const entry = readReportSources(f._managedReportId)
    if (entry?.data === null || entry?.error) return null
    const bundle = { integrity: entry?.data?.integrity ?? null, reportId: f._managedReportId }
    const locations = [f, ...(Array.isArray(f.evidence) ? f.evidence : [])]
    for (const location of locations) {
      const file = findingSourcePath(bundle, location?.file)
      if (file) return { ...bundle, file, line: location.line }
    }
    return null
  }
  const allowed = f?._bundleHashes
  if (!f?.fileHash || !Array.isArray(allowed) || allowed.length === 0) return null
  // `includes`, not a Set: one or two bundles, asked per card of thousands.
  return bundlesForFileHash(f.fileHash).find(({ integrity }) => allowed.includes(integrity)) ?? null
}

export function findingSourcePath(bundle, path) {
  if (typeof path !== 'string' || !path) return null
  if (!bundle.reportId) return bundleFilePath(bundle.integrity, path)
  const entry = readReportSources(bundle.reportId)
  if (!entry || entry.data === undefined && !entry.error) return path
  const data = entry.data
  return data?.paths.get(path) ?? (data?.sources.has(path) ? path : null)
}

function managedSource(reportId, file, kick) {
  if (!isManagedUiMode()) return null
  const entry = readReportSources(reportId)
  if (!entry || entry.data === undefined && !entry.error) {
    if (kick && !managedLoads.has(reportId)) {
      managedLoads.add(reportId)
      fetchReportSources(reportId).catch(() => {}).finally(() => {
        managedLoads.delete(reportId)
        repaintCode(true)
      })
    }
    return kick ? { loading: true } : null
  }
  const data = entry.data
  if (!data) return null
  file = data.paths.get(file) ?? file
  const content = data.sources.get(file)
  if (typeof content !== 'string') return null
  let highlights = managedHighlights.get(data)
  if (!highlights) { highlights = { cache: new Map(), pending: new Set() }; managedHighlights.set(data, highlights) }
  kickHighlight(data.integrity, file, content, data.formats?.get(file), sourceLinkResolver(data.sources, file, data.imports, data.sources, data.packageDirs), highlights.cache, highlights.pending)
  return { content, highlighted: highlights.cache.get(`${data.integrity}\0${file}`) ?? null, loading: false }
}

// `{ content, highlighted, loading: false }` (`highlighted` null for no
// grammar, undefined until it settles), `{ loading: true }`, or null. Safe in
// render(). `kick: false` answers from what is loaded alone, never loading.
export function bundleSource(integrity, file, { kick = true, reportId = null } = {}) {
  if (reportId) return managedSource(reportId, file, kick)
  if (isManagedUiMode()) return null
  const cached = readSources(integrity)
  if (!cached) {
    if (!kick) return null
    // loadSources marks it loading at once, so a sibling call doesn't load it twice.
    void loadSources(integrity)
    return { loading: true }
  }
  if (cached.loading) return kick ? { loading: true } : null
  if (!cached.sources) return null
  const content = cached.sources.get(file)
  if (typeof content !== 'string') return null
  kickHighlight(integrity, file, content, cached.formats?.get(file), sourceLinkResolver(cached.sources, file, cached.imports, cached.packageFiles, cached.packageDirs))
  return { content, highlighted: highlightCache.get(`${integrity}\0${file}`), loading: false }
}

// Where the panel starts: the finding's own file and cited range. None for a
// managed placeholder until the endpoint resolves the bundle.
function basePosition(f) {
  const match = attachedBundle(f)
  if (!match?.integrity) return null
  return { integrity: match.integrity, file: match.file, range: lineRange(match.reportId ? match.line : f.line) }
}

// Read-only, as it runs in render().
export function focusCodeHistory(focusedGroup) {
  const base = focusedGroup ? basePosition(activeTabFor(focusedGroup)) : null
  if (!base) return null
  return { base, ...historyFor(state.focusCodeStack, state.focusCodeAt, base) }
}

export function focusCodePosition(f) {
  const base = basePosition(f)
  if (!base) return null
  return historyFor(state.focusCodeStack, state.focusCodeAt, base).pos
}

// A link belongs to the panel's current bundle/file, never the separately
// selected bundle view. Managed targets must be in this report's source set.
export function focusCodeLinkPosition(group, integrity, parent, file) {
  const history = focusCodeHistory(group)
  if (!history || history.pos.integrity !== integrity || history.pos.file !== parent) return null
  const finding = activeTabFor(group)
  const source = bundleSource(integrity, file, { kick: false, reportId: finding?._managedReportId })
  return source && !source.loading ? { integrity, file, range: null } : null
}

// bundleSource's answer plus the file, integrity and range the panel needs.
export function getFocusCode(focusedGroup) {
  const finding = focusedGroup && activeTabFor(focusedGroup)
  const bundle = attachedBundle(finding)
  if (bundle?.reportId && !bundle.integrity) return managedSource(bundle.reportId, bundle.file, true)
  const history = focusCodeHistory(focusedGroup)
  if (!history) return null
  const { pos } = history
  const source = bundleSource(pos.integrity, pos.file, { reportId: finding?._managedReportId })
  if (!source || source.loading) return source
  return { ...source, file: pos.file, integrity: pos.integrity, range: pos.range }
}
