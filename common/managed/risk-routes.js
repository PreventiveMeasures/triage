import { isPositiveInteger } from './repository-routes.js'

// Risk's pages by scope: `/manage/risk/all`, `/manage/risk/team[/<slug>]`,
// `/manage/risk/repository[/<repo id>]`, each scanning one followed by its results'
// view (riskViewPath). No `riskScope` means a team still to choose, as `/manage/risk`
// and the old `/manage/repositories/risk` open.
const RISK_SCOPES = Object.freeze({ all: 'all', team: 'team', repo: 'repository' })
const isRiskTarget = (scope, target) => scope === 'team' ? typeof target === 'string' && /^[A-Za-z0-9_-]+$/u.test(target)
  : scope === 'repo' && isPositiveInteger(target)

// Risk's results tab and the kind its toggle picks (repository-risk.js), `/<tab>[/<kind>]` past
// any Risk page's own address: none for Advisories', nor for a tab's first kind.
const RISK_VIEWS = { advisories: ['prod', 'all', 'stasis', 'runtime', 'tool', 'build', 'test', 'dev', 'actions'],
  packages: ['all', 'stasis', 'runtime', 'tool', 'build', 'test', 'prod', 'dev'], actions: ['all', 'actions', 'steps'] }
// Packages' filter, `/<filter>` past its kind, named then: none for Flagged, the first.
const RISK_FILTERS = ['flagged', 'all', 'failed', 'elsewhere']
const RISK_VIEW_KEYS = new Set(['riskTab', 'riskKind', 'riskFilter', 'riskDos', 'riskDismissed', 'riskSearch'])

// `riskTab`, `riskKind` and Packages' `riskFilter` where they name a view; the switches and
// search where not as Risk opens (DoS shown, dismissed hidden, no search).
export function riskViewFields({ riskTab: tab, riskKind: kind, riskFilter: filter, riskDos: dos, riskDismissed: dismissed, riskSearch: search } = {}) {
  return { ...Object.hasOwn(RISK_VIEWS, tab) ? { riskTab: tab, ...RISK_VIEWS[tab].includes(kind) ? { riskKind: kind } : {},
    ...tab === 'packages' && RISK_FILTERS.includes(filter) && filter !== RISK_FILTERS[0] ? { riskFilter: filter } : {} } : {},
  ...dos === false ? { riskDos: false } : {}, ...dismissed === true ? { riskDismissed: true } : {}, ...typeof search === 'string' && search !== '' ? { riskSearch: search } : {} }
}

// `route` showing `view` (riskViewFields) in place of its own.
export const withRiskView = (route, view) => ({ ...Object.fromEntries(Object.entries(route).filter(([key]) => !RISK_VIEW_KEYS.has(key))), ...riskViewFields(view) })

export function riskViewPath(route) {
  const { riskTab: tab = 'advisories', riskKind: kind = RISK_VIEWS[tab][0], riskFilter: filter } = riskViewFields(route)
  if (filter) return `/${tab}/${kind}/${filter}`
  if (kind === RISK_VIEWS[tab][0]) return tab === 'advisories' ? '' : `/${tab}`
  return `/${tab}/${kind}`
}

// The switches and search as query parameters, `dos=0&dismissed=1&search=…`, of those not as Risk opens.
export function riskViewQuery(route) {
  const { riskDos: dos, riskDismissed: dismissed, riskSearch: search } = riskViewFields(route)
  return String(new URLSearchParams([...dos === false ? [['dos', '0']] : [], ...dismissed ? [['dismissed', '1']] : [], ...search ? [['search', search]] : []]))
}

// A Risk page's `route` with the switches and search `search` (URLSearchParams) names, as riskViewFields keeps them.
export function withRiskSearch(route, search) {
  if (!['manage-repo-risk', 'workspace-risk'].includes(route?.view) && !(route?.view === 'repository-code' && route.bundleTab === 'risk')) return route
  return { ...route, ...riskViewFields({ riskDos: search.get('dos') !== '0', riskDismissed: search.get('dismissed') === '1', riskSearch: search.get('search') }) }
}

// `route` with the view `/<tab>[/<kind>[/<filter>]]` names, none where no tab; null where it names none.
export function parseRiskView(tab, kind, route = {}, filter = null) {
  if (tab == null) return route
  if (!Object.hasOwn(RISK_VIEWS, tab) || !RISK_VIEWS[tab].includes(kind ?? RISK_VIEWS[tab][0])) return null
  if (filter != null && (tab !== 'packages' || !RISK_FILTERS.includes(filter))) return null
  return { ...route, riskTab: tab, ...(kind == null ? {} : { riskKind: kind }), ...(filter == null ? {} : { riskFilter: filter }) }
}

// A team's Risk past `/team/<slug>/risk`; undefined where `path` is none of it.
export function parseTeamRiskRoute(path) {
  const match = /^\/team\/([A-Za-z0-9_-]+)\/risk\/([a-z]+)(?:\/([a-z]+)(?:\/([a-z]+))?)?$/u.exec(path)
  return match ? parseRiskView(match[2], match[3], { view: 'workspace-risk', teamSlug: match[1] }, match[4]) : undefined
}

export function riskPath(route) {
  const scope = route.riskScope ?? 'team'
  const target = route.riskTarget ?? null
  if (!Object.hasOwn(RISK_SCOPES, scope) || target != null && !isRiskTarget(scope, target)) return null
  if (scope !== 'all' && target == null) return `/manage/risk/${RISK_SCOPES[scope]}`
  const query = riskViewQuery(route)
  return `/manage/risk/${RISK_SCOPES[scope]}${target == null ? '' : `/${target}`}${riskViewPath(route)}${query ? `?${query}` : ''}`
}

// Risk's route of `path` past its own page (MANAGED_PAGES); undefined where
// it is none of Risk's pages.
export function parseRiskRoute(path) {
  if (path === '/manage/risk/team' || path === '/manage/repositories/risk') return { view: 'manage-repo-risk' }
  if (!path.startsWith('/manage/risk/')) return undefined
  const match = /^\/manage\/risk\/(?:(all)|(team)\/([A-Za-z0-9_-]+)|repository(?:\/([1-9]\d*))?)(?:\/([a-z]+)(?:\/([a-z]+)(?:\/([a-z]+))?)?)?$/u.exec(path)
  const view = match && parseRiskView(match[5], match[6], {}, match[7])
  if (!view) return null
  if (match[1]) return { view: 'manage-repo-risk', riskScope: 'all', ...view }
  const [scope, target] = match[2] ? ['team', match[3]] : ['repo', match[4] == null ? null : Number(match[4])]
  if (target == null ? match[5] != null : !isRiskTarget(scope, target)) return null
  return { view: 'manage-repo-risk', riskScope: scope, ...(target == null ? {} : { riskTarget: target, ...view }) }
}
