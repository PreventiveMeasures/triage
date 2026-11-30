// A team's Dependencies pages (ui/view/team-dependencies.js): its sub-tabs,
// `/team/<slug>/dependencies[/<tab>]`, Pull requests the first, which names
// none; and a pull request's versions reviewed together
// (ui/view/pull-dependency-review.js), by its repository's id and its
// number, `/team/<slug>/dependencies/review/<repo id>/<number>` (`pullReview`).
export const DEPENDENCY_TABS = new Set(['pulls', 'versions', 'branch', 'reviews'])
// A pull request a team's Dependencies review: its repository's id and its number.
export const isPullReview = pull => Number.isSafeInteger(pull?.repoId) && pull.repoId > 0 && Number.isSafeInteger(pull.number) && pull.number > 0

// A route's fields of its Dependencies page, where it is one: its
// `pullReview`, else its `dependencyTab`, where it names one.
export function dependencyFields(route) {
  if (route.view !== 'workspace-dependencies') return {}
  if (isPullReview(route.pullReview)) return { pullReview: { repoId: route.pullReview.repoId, number: route.pullReview.number } }
  return route.dependencyTab == null ? {} : { dependencyTab: route.dependencyTab }
}

// The path of team `slug`'s Dependencies page `route` names, past the team's own.
export function dependenciesPath(slug, route) {
  const { dependencyTab: tab = 'pulls', pullReview } = dependencyFields(route)
  if (!DEPENDENCY_TABS.has(tab)) return null
  if (pullReview) return `/team/${slug}/dependencies/review/${pullReview.repoId}/${pullReview.number}`
  return `/team/${slug}/dependencies${tab === 'pulls' ? '' : `/${tab}`}`
}

// The route of `path` past a team's Dependencies' first page, where it is
// one of its others; undefined where it is none.
export function parseDependenciesRoute(path) {
  const review = /^\/team\/([A-Za-z0-9_-]+)\/dependencies\/review\/([1-9]\d*)\/([1-9]\d*)$/u.exec(path)
  if (review) {
    const pull = { repoId: Number(review[2]), number: Number(review[3]) }
    return isPullReview(pull) ? { view: 'workspace-dependencies', teamSlug: review[1], pullReview: pull } : null
  }
  const tab = /^\/team\/([A-Za-z0-9_-]+)\/dependencies\/([a-z]+)$/u.exec(path)
  if (!tab) return undefined
  return DEPENDENCY_TABS.has(tab[2]) ? { view: 'workspace-dependencies', teamSlug: tab[1], dependencyTab: tab[2] } : null
}
