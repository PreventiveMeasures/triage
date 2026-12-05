// When the "Reports out of sync" suggestion opens, as the sync badge asks on
// every render: once per workspace until closed (in memory only), one at a time,
// and never over another modal (`showModal()` stacks), retrying a little later.
import { hasOpenModal } from './open-modal.js'

export { hasOpenModal }

const RETRY_AFTER_CONFLICT_MS = 1500

// `open(names)` → `{ shown, sync }`; `later` and `modalOpen` injectable for tests.
export function createSyncSuggester({ open, later = (fn, ms) => setTimeout(fn, ms), modalOpen = hasOpenModal }) {
  const closedFor = new Set()
  let showing = false

  // `retry()` re-renders, so the badge calls back in after a modal conflict.
  function suggestSync(workspaceId, names, { onSync, retry } = {}) {
    if (!workspaceId || !Array.isArray(names) || names.length === 0) return
    if (showing || closedFor.has(workspaceId)) return
    showing = true
    later(async () => {
      let result
      if (modalOpen()) result = { shown: false, sync: false }
      else {
        try { result = await open([...names]) }
        catch { result = { shown: false, sync: false } }
      }
      showing = false
      if (!result.shown) {
        if (typeof retry === 'function') later(retry, RETRY_AFTER_CONFLICT_MS)
        return
      }
      closedFor.add(workspaceId)
      if (result.sync && typeof onSync === 'function') onSync()
    }, 0)
  }

  return { suggestSync, isClosedFor: (workspaceId) => closedFor.has(workspaceId) }
}
