// The Activity views' own bundle (ui/activity.js), loaded on first open rather than with view.js.
import { prefetchActivity } from './client-managed.js'
import { lazyTemplate } from './lazy-template.js'
import { activitySubtab, pulseWeeks } from './repository-activity.js'

export const withRepositoryActivity = lazyTemplate('./activity.js')

// Starts the view's first read while the bundle downloads; once loaded, the view reads for itself.
// Not a directory's (`path`) commits, listed from a commit not known yet.
export function prefetchActivityView(repoId, tab, path) {
  if (withRepositoryActivity.loaded() || (tab === 'commits' && path)) return
  void prefetchActivity(repoId, tab, { state: activitySubtab(tab) === 'closed' ? 'closed' : 'open', weeks: pulseWeeks() })
}
