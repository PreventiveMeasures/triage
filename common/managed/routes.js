// Managed client pages only. API paths and E2E share hashes are not routes.
import { BUNDLE_TABS } from '../bundle-tabs.js'
import { MAX_FINDING_ID_LENGTH, isLinkableFindingId } from '../finding-id.js'
import { isGithubRepoName } from '../github-pr.js'
import { isNpmPackageName, isNpmPackageSpec, isPatchHash, isRepositoryPath } from './npm-packages.js'
import { parseRiskRoute, parseRiskView, parseTeamRiskRoute, riskPath, riskViewFields, riskViewPath, riskViewQuery, withRiskSearch } from './risk-routes.js'
import { reviewViewOf, reviewViewQuery } from './review-view-routes.js'
import { isActivitySubtab, isPositiveInteger, isRepositoryDirectory, parseRepositoryPullRoute, repositoryPullPath } from './repository-routes.js'
import { dependenciesPath, dependencyFields, parseDependenciesRoute } from './dependency-routes.js'
import { filtersOf, filtersQuery } from './team-filters.js'

// Compare's mode past its Overview, named after what it compares with: `code`,
// or an older link's `diff`, since folded into Code.
const COMPARE_MODES = new Set(['code', 'diff'])
export const compareModeOf = mode => COMPARE_MODES.has(mode) ? 'code' : 'overview'
// A route's `compareMode` field, where `mode` is one; none for the Overview.
export const compareModeField = mode => COMPARE_MODES.has(mode) ? { compareMode: 'code' } : {}
const compareModeSuffix = mode => COMPARE_MODES.has(mode) ? '/code' : ''

export const MANAGED_PAGES = Object.freeze({
  manage: '/manage',
  'manage-bundles': '/manage/bundle',
  'manage-scans': '/manage/scans',
  'manage-reports': '/manage/report',
  'manage-repos': '/manage/repositories',
  'manage-repo-risk': '/manage/risk',
  'admin-users': '/manage/users',
  'manage-teams': '/manage/team',
  'manage-import': '/manage/import',
  'manage-links': '/manage/links',
  'manage-deduplication': '/manage/deduplication',
  'manage-history': '/manage/history',
})

// A team's lists, each at /team/<slug>/<what it lists>; its dependencies'
// pages (dependency-routes.js); and its risk, scanned at /team/<slug>/risk[/<view>].
const WORKSPACE_CONTENT_VIEWS = new Set(['workspace-reports', 'workspace-bundles', 'workspace-repositories', 'workspace-dependencies', 'workspace-risk'])
const contentFields = route => route.view === 'workspace-risk' ? riskViewFields(route) : dependencyFields(route)
const SLUG = /^[A-Za-z0-9_-]+$/u
export { DEPENDENCY_TABS } from './dependency-routes.js'
export { isActivitySubtab, isRepositoryDirectory }

// Dot-only path components are normalised away by URL parsers, even escaped.
function findingPath(id) {
  if (!isLinkableFindingId(id) || id === '.' || id === '..') return null
  try { return `/finding/${encodeURIComponent(id)}` } catch { return null }
}

export function managedRoutePath(route) {
  if (!route) return null
  if (route.view === 'home') return '/'
  if (route.view === 'reviews') return '/my/reviews'
  if (route.view === 'profile') return '/my/profile'
  if (route.view === 'npm') return npmPackagePath(route)
  if (route.view === 'repository-code') return repositoryCodePath(route)
  if (route.view === 'repository-pull') return repositoryPullPath(route)
  if (WORKSPACE_CONTENT_VIEWS.has(route.view)) {
    if (!SLUG.test(route.teamSlug ?? '')) return null
    if (route.view === 'workspace-dependencies') return dependenciesPath(route.teamSlug, route)
    const query = route.view === 'workspace-risk' ? riskViewQuery(route) : ''
    return `/team/${route.teamSlug}/${route.view.slice(10)}${route.view === 'workspace-risk' ? riskViewPath(route) : ''}${query ? `?${query}` : ''}`
  }
  if (route.view === 'bundles') {
    if (!SLUG.test(route.bundleSlug ?? '')
        || [route.teamSlug, route.compareSlug].some(slug => slug != null && !SLUG.test(slug))) return null
    const tab = route.bundleTab ?? 'overview'
    if (!BUNDLE_TABS.has(tab)) return null
    const parent = route.teamSlug ? `/team/${route.teamSlug}` : '/manage'
    // Code names its file by 1-based number in the bundle's sorted sources, which
    // its content hash fixes, never by a path from the bundle.
    const file = tab === 'code' && isPositiveInteger(route.file) ? `/${route.file}` : ''
    const lines = file && linesFragment(route)
    const compare = tab === 'compare' && route.compareSlug != null
      ? `/${route.compareSlug}${compareModeSuffix(route.compareMode)}` : ''
    return `${parent}/bundle/${route.bundleSlug}${tab === 'overview' ? '' : `/${tab}`}${file}${compare}${lines}`
  }
  if (route.view === 'manage-repo-risk') return riskPath(route)
  if (Object.hasOwn(MANAGED_PAGES, route.view)) {
    const path = MANAGED_PAGES[route.view]
    if (route.view === 'manage-deduplication' && route.linkId) return `${path}?report=${encodeURIComponent(route.linkId)}`
    if (route.view === 'manage-bundles' && isPositiveInteger(route.createRepoId)) return `${path}?createRepo=${route.createRepoId}`
    if (route.view === 'manage-scans' && route.scanMode === 'link') return `${path}?mode=link`
    if (route.view === 'manage-scans' && route.bundleId) {
      return `${path}?bundle=${encodeURIComponent(route.bundleId)}${route.scanMode === 'dependencies' ? '&mode=dependencies' : ''}`
    }
    return route.view === 'manage-history' && route.actor ? `${path}?actor=${encodeURIComponent(route.actor)}` : path
  }
  if (!['findings', 'files'].includes(route.view) || !route.teamSlug
      || [route.teamSlug, route.reportSlug].some(id => id != null && !SLUG.test(id))) return null
  const team = `/team/${encodeURIComponent(route.teamSlug)}`
  const report = route.reportSlug ? `/report/${encodeURIComponent(route.reportSlug)}` : ''
  if (route.finding) {
    const suffix = findingPath(route.finding.id)
    return route.view === 'findings' && suffix ? `${team}${report}${suffix}` : null
  }
  if (route.view === 'files') return `${team}${report}/files`
  return `${team}${report}${report ? '' : filtersQuery(route.filters)}`
}

// `/npm/<name>[@<version or dist-tag>][/<tab>…]`, its tabs as a bundle's. Review
// names the version reviewed against and a pnpm patch applied to each side:
// `?patch=<hash>[&repo=<id or owner/name>&commit=<commit>[&path=<path>]][&basePatch=<hash>]`.
export const NPM_TABS = new Set(['overview', 'code', 'search', 'compare', 'review', 'treemap'])
// A patch as the server reads one (server-managed/npm-patch.ts requestedPatch).
const isPatch = patch => isPatchHash(patch?.hash) && (patch.repoId == null ? patch.commit == null && patch.path == null
  : (isPositiveInteger(patch.repoId) || typeof patch.repoId === 'string' && isGithubRepoName(patch.repoId)) && COMMIT.test(patch.commit ?? '') && (patch.path == null || isRepositoryPath(patch.path)))
const encodedPath = path => path.split('/').map(encodeURIComponent).join('/')
const packageSegment = (name, spec) => `/${name}${spec == null ? '' : `@${spec}`}`
function npmPackagePath(route) {
  if (route.packageName == null) return '/npm'
  const tab = route.bundleTab ?? 'overview'
  if (!isNpmPackageName(route.packageName) || (route.packageSpec != null && !isNpmPackageSpec(route.packageSpec)) || !NPM_TABS.has(tab)
      || (route.compareSpec != null && !isNpmPackageSpec(route.compareSpec))) return null
  if (tab === 'review') {
    if (route.reviewPackage != null && !isNpmPackageName(route.reviewPackage) || route.reviewSpec != null && !isNpmPackageSpec(route.reviewSpec)
      || route.patch != null && !isPatch(route.patch) || route.basePatch != null && (!isPatchHash(route.basePatch) || route.reviewPackage == null)) return null
    const base = route.reviewPackage == null ? '' : packageSegment(route.reviewPackage, route.reviewSpec)
    const { patch } = route
    const query = [...patch == null ? [] : [`patch=${patch.hash}`], ...patch?.repoId == null ? [] : [`repo=${patch.repoId}&commit=${patch.commit}`],
      ...patch?.path == null ? [] : [`path=${encodedPath(patch.path)}`], ...route.basePatch == null ? [] : [`basePatch=${route.basePatch}`], ...reviewViewQuery(route)].join('&')
    return `/npm${packageSegment(route.packageName, route.packageSpec)}/review${base}${query ? `?${query}` : ''}`
  }
  const file = tab === 'code' && isPositiveInteger(route.file) ? `/${route.file}` : ''
  const lines = file && linesFragment(route)
  const compare = tab === 'compare' && route.compareSpec != null ? `/${route.compareSpec}${compareModeSuffix(route.compareMode)}` : ''
  return `/npm${packageSegment(route.packageName, route.packageSpec)}${tab === 'overview' ? '' : `/${tab}`}${file}${compare}${lines}`
}

function parseNpmRoute(path, hash, search) {
  const review = /^\/npm\/((?:@[^/@]+\/)?[^/@]+)(?:@([^/]+))?\/review(?:\/((?:@[^/@]+\/)?[^/@]+)(?:@([^/]+))?)?$/u.exec(path)
  if (review) {
    if (!isNpmPackageName(review[1]) || review[2] != null && !isNpmPackageSpec(review[2])
      || review[3] != null && !isNpmPackageName(review[3]) || review[4] != null && !isNpmPackageSpec(review[4])) return null
    // The full dependency form is canonical; a bare version is a shortcut.
    const versionOnly = review[3] && /^\d+\.\d+\.\d+(?:[-+].*)?$/u.test(review[3]) && review[4] == null
    const at = ['repo', 'commit', 'path'].some(key => search.has(key))
      ? { repoId: /^[1-9]\d*$/u.test(search.get('repo') ?? '') ? Number(search.get('repo')) : search.get('repo'), commit: search.get('commit') } : {}
    const patch = search.has('patch') ? { hash: search.get('patch'), ...at, ...search.has('path') ? { path: search.get('path') } : {} } : null
    const basePatch = search.get('basePatch')
    if (patch && !isPatch(patch) || basePatch !== null && (!isPatchHash(basePatch) || !review[3])) return null
    return { view: 'npm', packageName: review[1], packageSpec: review[2] ?? null, bundleTab: 'review',
      ...(review[3] ? { reviewPackage: versionOnly ? review[1] : review[3], reviewSpec: versionOnly ? review[3] : review[4] ?? null } : {}), ...(patch ? { patch } : {}),
      ...(basePatch ? { basePatch } : {}), ...reviewViewOf(search) }
  }
  const match = /^\/npm(?:\/((?:@[^/@]+\/)?[^/@]+)(?:@([^/]+))?(?:\/(code|search|compare|treemap)(?:\/([^/]+)(?:\/([a-z]+))?)?)?)?$/u.exec(path)
  if (!match) return undefined
  if (match[1] == null) return { view: 'npm' }
  if (!isNpmPackageName(match[1]) || (match[2] != null && !isNpmPackageSpec(match[2]))) return null
  const route = { view: 'npm', packageName: match[1], packageSpec: match[2] ?? null, bundleTab: match[3] ?? 'overview' }
  if (match[4] == null) return route
  if (route.bundleTab === 'compare') {
    return isNpmPackageSpec(match[4]) && (match[5] == null || COMPARE_MODES.has(match[5])) ? { ...route, compareSpec: match[4], ...compareModeField(match[5]) } : null
  }
  return route.bundleTab === 'code' && !match[5] ? codeFileRoute(route, match[4], hash) : null
}

// `/repo/<repo id>/<commit>[/<tab>…][?path=<directory>]`, its tabs as a bundle's
// and an Activity view's sub-tab past the first (`/pulse/year`). Without a commit
// it opens on the default branch's head; older links name `/manage/code/`.
export const REPOSITORY_CODE_TABS = new Set(['code', 'search', 'treemap', 'compare', 'commits', 'issues', 'pulls', 'agents', 'pulse', 'replay', 'risk'])
// Its Activity views, each a tab.
export const REPOSITORY_ACTIVITY_TABS = new Set(['commits', 'issues', 'pulls', 'agents', 'pulse', 'replay'])
// The tabs reading none of the directory's files, which a directory at a
// commit shows alone: its Activity views, and its Risk, which scans the
// repository as its default branch has it.
export const REPOSITORY_FILELESS_TABS = new Set([...REPOSITORY_ACTIVITY_TABS, 'risk'])
const COMMIT = /^[a-f\d]{40}$/u

function repositoryCodePath(route) {
  const tab = route.bundleTab ?? 'code'
  const path = route.path ?? ''
  if (!isPositiveInteger(route.repoId) || (route.commit != null && !COMMIT.test(route.commit)) || !isRepositoryDirectory(path) || !REPOSITORY_CODE_TABS.has(tab)
      || (route.compareCommit != null && !COMMIT.test(route.compareCommit))) return null
  const directory = path ? `?path=${encodedPath(path)}` : ''
  if (route.commit == null) return `/repo/${route.repoId}${directory}`
  const query = [directory.slice(1), tab === 'risk' ? riskViewQuery(route) : ''].filter(Boolean).join('&')
  const file = tab === 'code' && isPositiveInteger(route.file) ? `/code/${route.file}` : tab === 'code' ? '' : `/${tab}`
  const compare = tab === 'compare' && route.compareCommit != null ? `/${route.compareCommit}${compareModeSuffix(route.compareMode)}` : ''
  const subtab = isActivitySubtab(tab, route.subtab) ? `/${route.subtab}` : tab === 'risk' ? riskViewPath(route) : ''
  const lines = tab === 'code' && isPositiveInteger(route.file) ? linesFragment(route) : ''
  return `/repo/${route.repoId}/${route.commit}${file}${compare}${subtab}${query ? `?${query}` : ''}${lines}`
}

function parseRepositoryCodeRoute(url) {
  const match = /^\/(?:repo|manage\/code)\/([1-9]\d*)(?:\/([a-f\d]{40})(?:\/(code|search|treemap|compare|commits|history|issues|pulls|agents|pulse|replay|risk)(?:\/([^/]+)(?:\/([a-z]+)(?:\/([a-z]+))?)?)?)?)?$/u
    .exec(url.pathname.replace(/\/$/u, ''))
  if (!match) return undefined
  // A third segment is Risk's alone (its Packages' filter).
  if (match[6] != null && match[3] !== 'risk') return null
  const repoId = Number(match[1])
  const path = url.searchParams.get('path') ?? ''
  // Commits' tab was History's, `/history`, which links still name.
  const tab = match[3] === 'history' ? 'commits' : match[3] ?? 'code'
  if (!isPositiveInteger(repoId) || !isRepositoryDirectory(path)) return null
  const route = { view: 'repository-code', repoId, commit: match[2] ?? null, path, bundleTab: tab }
  if (match[4] == null) return route
  if (tab === 'compare') {
    return COMMIT.test(match[4]) && (match[5] == null || COMPARE_MODES.has(match[5])) ? { ...route, compareCommit: match[4], ...compareModeField(match[5]) } : null
  }
  if (tab === 'risk') return parseRiskView(match[4], match[5], route, match[6])
  if (REPOSITORY_FILELESS_TABS.has(tab)) return match[5] == null && isActivitySubtab(tab, match[4]) ? { ...route, subtab: match[4] } : null
  return tab === 'code' && match[5] == null ? codeFileRoute(route, match[4], url.hash) : null
}

// `route` at the file its Code names by number and the lines `hash` marks;
// null where `name` is no number.
function codeFileRoute(route, name, hash) {
  const file = Number(name)
  return /^[1-9]\d*$/u.test(name) && Number.isSafeInteger(file) ? { ...route, file, ...codeLines(hash) } : null
}

const linesFragment = ({ line, endLine }) => isPositiveInteger(line) ? `#L${line}${isPositiveInteger(endLine) && endLine > line ? `-L${endLine}` : ''}` : ''

// `#L42` or `#L42-L69`, in either order; anything else marks no lines.
function codeLines(hash) {
  const match = /^#L([1-9]\d*)(?:-L([1-9]\d*))?$/u.exec(hash)
  const [first, last] = match ? [Number(match[1]), Number(match[2] ?? match[1])] : []
  if (!isPositiveInteger(first) || !isPositiveInteger(last)) return {}
  return first === last ? { line: first } : { line: Math.min(first, last), endLine: Math.max(first, last) }
}

// Risk's switches and search past its address too (withRiskSearch).
export function parseManagedRoute(url) { return withRiskSearch(routeOf(url), url.searchParams) }

function routeOf(url) {
  const path = url.pathname.replace(/\/$/u, '') || '/'
  if (path === '/' || path === '/index.html') return { view: 'home' }
  if (path === '/my/reviews') return { view: 'reviews' }
  // Linking an account lands here, naming why GitHub's answer was refused,
  // which the page shows once: the address it settles on drops it.
  if (path === '/my/profile') {
    const linkError = url.searchParams.get('link-error')
    return { view: 'profile', ...(linkError && /^[a-z-]{1,64}$/u.test(linkError) ? { linkError } : {}) }
  }
  const view = Object.keys(MANAGED_PAGES).find(key => MANAGED_PAGES[key] === path)
  if (view) {
    const createRepoId = Number(url.searchParams.get('createRepo'))
    return { view,
      ...(view === 'manage-deduplication' && url.searchParams.get('report') ? { linkId: url.searchParams.get('report') } : {}),
      ...(view === 'manage-bundles' && isPositiveInteger(createRepoId) ? { createRepoId } : {}),
      ...(view === 'manage-history' && url.searchParams.get('actor') ? { actor: url.searchParams.get('actor') } : {}),
      ...(view === 'manage-scans' ? url.searchParams.get('mode') === 'link' ? { scanMode: 'link' }
        : url.searchParams.get('bundle') ? { bundleId: url.searchParams.get('bundle'),
          ...(url.searchParams.get('mode') === 'dependencies' ? { scanMode: 'dependencies' } : {}) } : {} : {}),
    }
  }
  const bundle = /^(?:\/team\/([A-Za-z0-9_-]+)|\/manage)\/bundle\/([A-Za-z0-9_-]+)(?:\/([a-z]+)(?:\/([A-Za-z0-9_-]+)(?:\/([a-z]+))?)?)?$/u.exec(path)
  if (bundle) {
    const bundleTab = bundle[3] ?? 'overview'
    if (!BUNDLE_TABS.has(bundleTab)) return null
    const route = { view: 'bundles', teamSlug: bundle[1] ?? null, bundleSlug: bundle[2], bundleTab }
    if (bundle[4] == null) return route
    if (bundleTab === 'compare') return bundle[5] == null || COMPARE_MODES.has(bundle[5]) ? { ...route, compareSlug: bundle[4], ...compareModeField(bundle[5]) } : null
    return bundleTab === 'code' && !bundle[5] ? codeFileRoute(route, bundle[4], url.hash) : null
  }
  const npm = parseNpmRoute(path, url.hash, url.searchParams)
  if (npm !== undefined) return npm
  const code = parseRepositoryCodeRoute(url)
  if (code !== undefined) return code
  const pull = parseRepositoryPullRoute(url)
  if (pull !== undefined) return pull
  const contentList = /^\/team\/([A-Za-z0-9_-]+)\/(reports|bundles|repositories|dependencies|risk)$/u.exec(path)
  if (contentList) return { view: `workspace-${contentList[2]}`, teamSlug: contentList[1] }
  const teamPage = [parseDependenciesRoute(path), parseTeamRiskRoute(path)].find(route => route !== undefined)
  if (teamPage !== undefined) return teamPage
  const match = /^\/team\/([^/]+)(?:\/report\/([^/]+))?(?:\/(files)|\/finding\/([^/]+))?$/u.exec(path)
  // Risk's scopes, past its own page (MANAGED_PAGES).
  if (!match) return parseRiskRoute(path) ?? null
  try {
    const teamSlug = decodeURIComponent(match[1])
    const reportSlug = match[2] ? decodeURIComponent(match[2]) : null
    if ([teamSlug, reportSlug].some(id => id != null && !SLUG.test(id))) return null
    if (match[4]?.length > MAX_FINDING_ID_LENGTH * 9) return null
    const id = match[4] ? decodeURIComponent(match[4]) : null
    if (id != null && !findingPath(id)) return null
    if (match[3]) return { view: 'files', teamSlug, reportSlug }
    if (id != null) return { view: 'findings', teamSlug, reportSlug, finding: { id } }
    return { view: 'findings', teamSlug, reportSlug, ...(reportSlug == null ? filtersOf(url.searchParams) : {}) }
  } catch { return null }
}

// URL tokens are exact server-assigned slugs. Application state and API calls
// continue to use UUIDs; never guess IDs from suffixes or accept ID aliases.
export function resolveManagedRoute(route, teams, adminBundles = []) {
  if (WORKSPACE_CONTENT_VIEWS.has(route.view)) {
    const matches = teams.filter(team => team.slug === route.teamSlug)
    return matches.length === 1 ? { view: route.view, teamId: matches[0].id, ...contentFields(route) } : null
  }
  if (route.view === 'bundles') {
    const { teamSlug, bundleSlug, compareSlug, compareMode, ...rest } = route
    const matches = teamSlug == null ? [] : teams.filter(team => team.slug === teamSlug)
    if (teamSlug != null && matches.length !== 1) return null
    const team = matches[0]
    const candidates = teamSlug == null ? adminBundles : teams.flatMap(entry => entry.bundles ?? [])
    const idsOf = slug => new Set(candidates.filter(bundle => bundle.slug === slug).map(bundle => bundle.id))
    const ids = idsOf(bundleSlug)
    const bundle = (team?.bundles ?? adminBundles).find(entry => entry.slug === bundleSlug)
    if (!bundleSlug || !bundle || ids.size !== 1) return null
    // A compared bundle no longer listed drops out, leaving Compare to pick again.
    const compared = compareSlug == null ? null : idsOf(compareSlug)
    const compare = compared?.size === 1 ? { compareId: [...compared][0], ...compareModeField(compareMode) } : {}
    return { ...rest, teamId: team?.id ?? null, bundleId: bundle.id, ...compare }
  }
  if (!['findings', 'files'].includes(route.view)) return route
  const { teamSlug, reportSlug, ...rest } = route
  const matches = teams.filter(team => team.slug === teamSlug)
  const team = teamSlug && matches.length === 1 ? matches[0] : null
  const ids = reportSlug == null ? new Set() : new Set(teams.flatMap(entry => entry.reports ?? []).filter(report => report.slug === reportSlug).map(report => report.id))
  const reportId = reportSlug != null && ids.size === 1 ? [...ids][0] : null
  // A finding's team and report are only where its link was copied, so each
  // resolves where its slug names one alone, else null (ui/view/finding-link-route.js).
  // `teamOnly` tells a team's own findings from a report that resolved to none.
  if (rest.finding) return { ...rest, teamId: team?.id ?? null, reportId, teamOnly: reportSlug == null }
  if (!team) return null
  if (reportSlug == null) return { ...rest, teamId: team.id, reportId: null }
  return (team.reports ?? []).some(entry => entry.id === reportId) ? { ...rest, teamId: team.id, reportId } : null
}

export function managedRouteForIds(route, teams, adminBundles = []) {
  if (WORKSPACE_CONTENT_VIEWS.has(route.view)) {
    const team = teams.find(entry => entry.id === route.teamId)
    const result = { view: route.view, teamSlug: team?.slug, ...contentFields(route) }
    return team?.slug && resolveManagedRoute(result, teams) ? result : null
  }
  if (route.view === 'bundles') {
    const { teamId, bundleId, compareId, compareMode, ...rest } = route
    const team = teams.find(entry => entry.id === teamId)
    if (teamId != null && !team?.slug) return null
    const bundle = (team?.bundles ?? adminBundles).find(entry => entry.id === bundleId)
    if (!bundle?.slug) return null
    const compared = compareId == null ? null
      : (teamId == null ? adminBundles : teams.flatMap(entry => entry.bundles ?? [])).find(entry => entry.id === compareId)
    const result = { ...rest, teamSlug: team?.slug ?? null, bundleSlug: bundle.slug,
      ...(compared?.slug ? { compareSlug: compared.slug, ...compareModeField(compareMode) } : {}) }
    const resolved = resolveManagedRoute(result, teams, adminBundles)
    if (!resolved) return null
    // A compared bundle whose slug doesn't name it alone leaves the route.
    if (result.compareSlug != null && resolved.compareId !== compareId) {
      const { compareSlug: _slug, compareMode: _mode, ...bare } = result
      return bare
    }
    return result
  }
  if (!['findings', 'files'].includes(route.view)) return route
  const { teamId, reportId, ...rest } = route
  const team = teams.find(entry => entry.id === teamId)
  const report = reportId == null ? null : team?.reports?.find(entry => entry.id === reportId)
  if (!team?.slug || (reportId != null && !report?.slug)) return null
  const result = { ...rest, teamSlug: team.slug, reportSlug: report?.slug ?? null }
  // Its slugs have to name this team and report, which a finding's link
  // resolves without.
  const resolved = resolveManagedRoute(result, teams)
  return resolved?.teamId === team.id && resolved.reportId === (report?.id ?? null) ? result : null
}
