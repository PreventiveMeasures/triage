// A pull request's diff page (`<repository-pull>`, repository-pull.js, in
// Compare's own bundle): opened by its route, `/repo/<repo id>/pull/<number>`
// (common/managed/routes.js), for any team member who may read repository
// code (sidebar.js). Its diff is drawn as its URL names it, what it doesn't
// name off, as a review's is (npm-package.js openNpmRoute).
import { state } from '#client/index.js'
import { prefs, reviewView } from './bundle-compare-prefs.js'
import { cleanupGraph2 } from './graph/state.js'
import { setPrettySource } from './pretty-source.js'
import { render } from './render.js'

// The route of the pull request shown, as its diff is drawn now.
export const repositoryPullRoute = ({ repoId, number }) => ({ view: 'repository-pull', repoId, number, ...reviewView(state) })

export function openRepositoryPullRoute(route, renderSidebar) {
  const { repoId, number } = route
  cleanupGraph2()
  prefs.ignoreWhitespace = route.hideWhitespace === true
  prefs.ignoreTypes = route.hideTypes === true
  setPrettySource(route.pretty ?? false)
  state.currentView = 'repository-pull'
  state.repositoryPull = { repoId, number }
  state.currentManagedTeam = null
  state.currentManagedReport = null
  state.reports = []
  document.body.classList.remove('report-fullscreen')
  render({ animate: false })
  renderSidebar()
  document.querySelector('#main-content')?.scrollTo({ top: 0 })
  return repositoryPullRoute(state.repositoryPull)
}
