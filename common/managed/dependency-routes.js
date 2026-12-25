import { isPositiveInteger } from './repository-routes.js'

// A team's Dependencies: its sub-tabs, `/team/<slug>/dependencies[/<tab>]`, and a pull request's
// versions reviewed together, `/team/<slug>/dependencies/review/<repo id>/<number>` (`pullReview`).
export const DEPENDENCY_TABS = new Set(['pulls', 'versions', 'branch', 'reviews'])
const isPullReview = pull => [pull?.repoId, pull?.number].every(isPositiveInteger)

export function dependencyFields(route) {
  if (route.view !== 'workspace-dependencies') return {}
  if (isPullReview(route.pullReview)) return { pullReview: { repoId: route.pullReview.repoId, number: route.pullReview.number } }
  return route.dependencyTab == null ? {} : { dependencyTab: route.dependencyTab }
}

export function dependenciesPath(slug, route) {
  const { dependencyTab: tab = 'pulls', pullReview } = dependencyFields(route)
  if (!DEPENDENCY_TABS.has(tab)) return null
  if (pullReview) return `/team/${slug}/dependencies/review/${pullReview.repoId}/${pullReview.number}`
  return `/team/${slug}/dependencies${tab === 'pulls' ? '' : `/${tab}`}`
}

// Undefined where `path` is none of these.
export function parseDependenciesRoute(path) {
  const match = /^\/team\/([A-Za-z0-9_-]+)\/dependencies\/(?:([a-z]+)|review\/([1-9]\d{0,14})\/([1-9]\d{0,14}))$/u.exec(path)
  if (!match) return undefined
  if (match[3]) return { view: 'workspace-dependencies', teamSlug: match[1], pullReview: { repoId: Number(match[3]), number: Number(match[4]) } }
  return DEPENDENCY_TABS.has(match[2]) ? { view: 'workspace-dependencies', teamSlug: match[1], dependencyTab: match[2] } : null
}
