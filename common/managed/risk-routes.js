// Risk's pages by scope: `/manage/risk/all`, `/manage/risk/team[/<slug>]`,
// `/manage/risk/repository[/<repo id>]`, each scanning one followed by its results'
// view (riskViewPath). No `riskScope` means a team still to choose, as `/manage/risk`
// and the old `/manage/repositories/risk` open.
const RISK_SCOPES = Object.freeze({ all: 'all', team: 'team', repo: 'repository' })
const isRiskTarget = (scope, target) => scope === 'team' ? typeof target === 'string' && /^[A-Za-z0-9_-]+$/u.test(target)
  : scope === 'repo' && Number.isSafeInteger(target) && target > 0

// Risk's results tab and the kind its toggle picks (repository-risk.js), `/<tab>[/<kind>]` past
// any Risk page's own address: none for Advisories', nor for a tab's first kind.
const RISK_VIEWS = { advisories: ['prod', 'all', 'stasis', 'runtime', 'tool', 'build', 'test', 'dev', 'actions'],
  packages: ['all', 'stasis', 'runtime', 'tool', 'build', 'test', 'prod', 'dev'], actions: ['all', 'actions', 'steps'] }

// `riskTab` and `riskKind` where they name a view, else none.
export function riskViewFields({ riskTab: tab, riskKind: kind } = {}) {
  if (!Object.hasOwn(RISK_VIEWS, tab)) return {}
  return { riskTab: tab, ...(RISK_VIEWS[tab].includes(kind) ? { riskKind: kind } : {}) }
}

export function riskViewPath(route) {
  const { riskTab: tab = 'advisories', riskKind: kind = RISK_VIEWS[tab][0] } = riskViewFields(route)
  if (kind === RISK_VIEWS[tab][0]) return tab === 'advisories' ? '' : `/${tab}`
  return `/${tab}/${kind}`
}

// `route` with the view `/<tab>[/<kind>]` names, none where no tab; null where it names none.
export function parseRiskView(tab, kind, route = {}) {
  if (tab == null) return route
  if (!Object.hasOwn(RISK_VIEWS, tab) || !RISK_VIEWS[tab].includes(kind ?? RISK_VIEWS[tab][0])) return null
  return { ...route, riskTab: tab, ...(kind == null ? {} : { riskKind: kind }) }
}

// A team's Risk past `/team/<slug>/risk`; undefined where `path` is none of it.
export function parseTeamRiskRoute(path) {
  const match = /^\/team\/([A-Za-z0-9_-]+)\/risk\/([a-z]+)(?:\/([a-z]+))?$/u.exec(path)
  return match ? parseRiskView(match[2], match[3], { view: 'workspace-risk', teamSlug: match[1] }) : undefined
}

export function riskPath(route) {
  const scope = route.riskScope ?? 'team'
  const target = route.riskTarget ?? null
  if (!Object.hasOwn(RISK_SCOPES, scope) || target != null && !isRiskTarget(scope, target)) return null
  return `/manage/risk/${RISK_SCOPES[scope]}${target == null ? '' : `/${target}`}${scope === 'all' || target != null ? riskViewPath(route) : ''}`
}

// Risk's route of `path` past its own page (MANAGED_PAGES); undefined where
// it is none of Risk's pages.
export function parseRiskRoute(path) {
  if (path === '/manage/risk/team' || path === '/manage/repositories/risk') return { view: 'manage-repo-risk' }
  if (!path.startsWith('/manage/risk/')) return undefined
  const match = /^\/manage\/risk\/(?:(all)|(team)\/([A-Za-z0-9_-]+)|repository(?:\/([1-9]\d*))?)(?:\/([a-z]+)(?:\/([a-z]+))?)?$/u.exec(path)
  const view = match && parseRiskView(match[5], match[6])
  if (!view) return null
  if (match[1]) return { view: 'manage-repo-risk', riskScope: 'all', ...view }
  const [scope, target] = match[2] ? ['team', match[3]] : ['repo', match[4] == null ? null : Number(match[4])]
  if (target == null ? match[5] != null : !isRiskTarget(scope, target)) return null
  return { view: 'manage-repo-risk', riskScope: scope, ...(target == null ? {} : { riskTarget: target, ...view }) }
}
