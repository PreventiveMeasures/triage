// The Activity views' own bundle (ui/activity.js), loaded on first open rather than with view.js.
import { prefetchActivity } from './client-managed.js'
import { lazyTemplate } from './lazy-template.js'
import { activitySubtab, pulseWeeks } from './repository-activity.js'

export const withRepositoryActivity = lazyTemplate('./activity.js')

// Its bundle loaded once the page is idle, so a view opens even where the app was updated since.
const whenIdle = globalThis.requestIdleCallback ?? (run => setTimeout(run, 2000))
export function loadActivityWhenIdle() {
  if (!withRepositoryActivity.loaded()) whenIdle(() => { withRepositoryActivity.load().catch(() => {}) })
}

// Starts the bundle's download and the view's first read together; once loaded, the view reads for itself.
// Not a directory's (`path`) commits' read, listed from a commit not known yet.
export function prefetchActivityView(repoId, tab, path) {
  if (withRepositoryActivity.loaded()) return
  void withRepositoryActivity.start()
  if (tab === 'commits' && path) return
  void prefetchActivity(repoId, tab, { state: activitySubtab(tab) === 'closed' ? 'closed' : 'open', weeks: pulseWeeks() })
}
