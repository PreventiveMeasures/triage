import { state } from '#client/index.js'
import { store } from '@rray/frontend/state-management'
import { reportEntries } from '@preventive/report'
import { setManagedWorkspace } from '../../client/managed/workspace.js'
import { FINDING_DETAIL_FIELDS } from '../../common/managed/finding-detail.js'
import { forgetFindingText } from './format.js'
import { clearMergedGroups, getRevalidationConflicts } from './group.js'
import { showToast } from './toast.js'

// A team's board is drawn from `lite` reports while the whole ones load.
// Once in, each finding is filled in where it is, or, where the board's copy
// left rows out, the whole reports are ingested in its place.
let current = null

const awaited = () => current !== null && (current.replacing || current.reports === store(state.reports))

// null once the loaded findings have their detail or need none, else 'loading' or 'failed'.
export function managedDetailsWaiting() {
  if (!awaited() || current.ok) return null
  return current.done ? 'failed' : 'loading'
}

// The view is held as it was while the whole reports replace the board's copy.
export function managedDetailsReplacing() {
  return current?.replacing === true
}

// Settles once the detail is in or never will be: false where the request failed.
export function managedDetailsReady() {
  return awaited() ? current.ready : Promise.resolve(true)
}

// The rows the board's copy left out till the whole reports are in: 'rows'
// (those beneath App rows), 'app' (all but its App view's), or false.
export function managedDetailsFolded() {
  return awaited() && !current.ok && current.folded
}

// Meanwhile, the lens the rows left out tell the team's view offers, or null.
export function managedDetailsLens() {
  return managedDetailsFolded() ? current.lens ?? null : null
}

// Settles true once `shown`, the view standing, false once `signal` aborts.
function standing(shown, signal) {
  return new Promise(resolve => {
    if (signal?.aborted) { resolve(false); return }
    signal?.addEventListener('abort', () => resolve(false), { once: true })
    shown.then(resolve, () => resolve(false))
  })
}

// Fills the loaded findings from `request`'s whole reports, then `loaded()`.
// Whole reports holding other findings (a `folded` copy) are ingested by
// `replace(workspace)` once the view is `shown`; a failure keeps the board.
export function awaitManagedDetails(teamId, request, loaded, { folded = false, lens = null, shown = Promise.resolve(true), signal, replace } = {}) {
  const entry = current = { reports: store(state.reports), folded, lens, done: false, ok: false, replacing: false, ready: null }
  const loadedStill = () => current === entry && store(state.reports) === entry.reports
  entry.ready = (async () => {
    const workspace = await Promise.resolve(request).catch(() => null)
    const fill = loadedStill() && workspace && detailsFill(entry.reports, workspace)
    if (fill) fill()
    else if (loadedStill() && workspace && replace) {
      if (!await standing(shown, signal) || !loadedStill()) { entry.done = true; return false }
      entry.replacing = true
      try { entry.ok = await replace(workspace) } catch { entry.ok = false } finally { entry.replacing = false }
      if (entry.ok) entry.reports = store(state.reports)
    }
    entry.done = true
    if (!loadedStill()) return false
    if (fill || entry.ok) {
      entry.ok = true
      setManagedWorkspace(teamId, workspace)
      // Merged rows are copies of their findings, rebuilt with the detail,
      // whose revalidation prose alone can tell conflicting copies apart.
      clearMergedGroups()
      state.revalidateConflicts = getRevalidationConflicts()
    } else showToast('Could not load finding details. Open the team again to retry.')
    loaded()
    return entry.ok
  })()
}

// Fills each finding from the member at the same place in its whole report:
// all together, or null where any changed between the reads.
function detailsFill(reports, workspace) {
  const whole = new Map(workspace.map(report => [report.id, report.data]))
  const pairs = []
  for (const report of reports) {
    const entries = reportEntries(whole.get(report._managedReportId))
    if (!entries) return null
    const groups = entries.map(entry => Array.isArray(entry) ? entry : [entry]).filter(group => group.length > 0)
    if (groups.length !== report.groups.length) return null
    for (const [index, group] of report.groups.entries()) {
      if (groups[index].length !== group.length) return null
      for (const [member, finding] of group.entries()) {
        const detail = groups[index][member]
        if (detail?.id !== finding.id) return null
        pairs.push([finding, detail])
      }
    }
  }
  return () => {
    for (const [finding, detail] of pairs) {
      for (const field of FINDING_DETAIL_FIELDS) if (Object.hasOwn(detail, field)) finding[field] = detail[field]
      forgetFindingText(finding)
    }
  }
}
