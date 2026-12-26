// Server-side triage for managed team reports: server entries hydrate the
// local triage map and local edits push back, debounced. Both sides are keyed
// by finding id alone; `ignoredReports` stays local.
import { bucketOf, saveTriage, setEntry, setManagedTriageChangeNotifier, state } from '#client/index.js'
import { clearManagedWorkspace } from '../../client/managed/workspace.js'
import { roleAtLeast } from '../../common/managed/roles.ts'
import { MAX_FINDING_ID, MAX_TRIAGE_BODY_BYTES, MAX_TRIAGE_COLOR, MAX_TRIAGE_ENTRIES, MAX_TRIAGE_TEXT } from '../../common/managed/triage.ts'
import { fetchReportTriage, fetchTeamAnnotations, pushReportTriage } from './client-managed.js'
import { invalidateManagedFixes, refreshManagedIssueMetadata } from './managed-pull-requests.js'
import { applyManagedIssues } from './managed-issues.js'
import { render } from './render.js'
import { unlessAborted } from './unless-aborted.js'

const PUSH_DEBOUNCE_MS = 500
// The request body's fixed part around the entries: `{"entries":{}}`.
const BODY_OVERHEAD_BYTES = 14

// The four server-persisted fields, null when none remain (pushed as a clear).
// Applied to SERVER values too, so a hydrated entry can't smuggle unexpected
// fields into the local map.
function wireEntryOf(entry) {
  if (!entry) return null
  const out = {}
  if (entry.color) out.color = entry.color
  const bucket = bucketOf(entry)
  if (bucket) out.triage = bucket
  if (typeof entry.fix === 'string' && entry.fix) out.fix = entry.fix
  if (typeof entry.flagged === 'boolean') out.flagged = entry.flagged
  return Object.keys(out).length > 0 ? out : null
}

// '' = no entry, so "unknown to the server" and "cleared" compare equal.
function wireKey(e) {
  return e == null ? '' : JSON.stringify([e.color ?? '', e.triage ?? '', e.fix ?? '', e.flagged])
}

// The server's per-entry caps (parseTriageEntryPatch's).
function fitsWire(id, wire) {
  if (id.length > MAX_FINDING_ID) return false
  if (wire == null) return true
  return (wire.color?.length ?? 0) <= MAX_TRIAGE_COLOR
    && (wire.fix?.length ?? 0) <= MAX_TRIAGE_TEXT
}

const utf8Length = (s) => new TextEncoder().encode(s).length

// Per finding ID: the last accepted/suppressed wire key and the last
// server-confirmed Fix. Refused entries suppress retries, but cannot advance
// the confirmed Fix used to decide whether metadata needs refreshing.
const baseline = new Map()

// Pushes for a report wait for its hydrate, so nothing goes up before the
// server's copy has been read.
const hydratedReports = new Set()
const scopeFor = (id, teamId = state.currentManagedTeam) => JSON.stringify([teamId, id])

// Edits captured at edit time, per report, so no view switch or later hydrate
// changes what is sent; a batch failing transiently comes back here.
const pending = new Map()
// Per finding ID, the wire key last captured, until the server settles it: an
// edit is compared with it first, so an undo follows what it undoes.
const captured = new Map()
let pushTimer = null
// A later batch must not overtake an earlier one (whole-entry replace: the
// last to land wins).
let flushChain = Promise.resolve()

// Real `f.id` values only: session-local `_id` fallbacks never leave the client.
const findingIdsOf = reports => new Set(reports.flatMap(report => (report.groups ?? []).flat())
  .flatMap(f => typeof f.id === 'string' && f.id ? [f.id] : []))
const loadedFindingIds = () => findingIdsOf(state.reports)

function activeManagedReports() {
  if (Array.isArray(state.managedReports) && state.managedReports.length > 0) return state.managedReports
  return state.managedReport == null ? [] : [state.managedReport]
}

function findingIdsForManagedReport(reportId) {
  const own = state.reports.filter(report => report._managedReportId === reportId)
  // A single-report open predates the source-id stamp; its loaded findings
  // are the complete scope for the active report.
  return own.length > 0 || state.reports.length === 0 ? findingIdsOf(own) : loadedFindingIds()
}

function reportForFinding(id) {
  const active = activeManagedReports()
  for (const report of state.reports) {
    if (report._managedReportId == null) continue
    if ((report.groups ?? []).some((group) => group.some((finding) => finding.id === id))) {
      const match = active.find((candidate) => candidate.id === report._managedReportId)
      if (match) return match
    }
  }
  return active[0] ?? null
}

function canPushTriage() {
  const session = state.managedSession
  return state.serverMode === 'managed' && state.localMode !== true
    && session != null && roleAtLeast(session.role, 'triage')
}

// A batch refused AS SENT won't land by sending it again; the network, a 5xx,
// a lapsed session or rate limiting may pass. An admin's view as another user
// is refused every write.
function refusedAsSent(status) {
  if (status === 403 && state.managedSession?.viewer) return true
  return status >= 400 && status < 500 && status !== 401 && status !== 403 && status !== 408 && status !== 429
}

function queueFor(key, report, teamId) {
  if (!pending.has(key)) pending.set(key, { report, key, teamId, changes: new Map() })
  return pending.get(key)
}

// In one report's queue alone: an older value left in another's could be sent
// after it.
function capture(q, id, wire) {
  for (const other of pending.values()) if (other !== q) other.changes.delete(id)
  q.changes.set(id, wire)
  captured.set(id, wireKey(wire))
}

// A newer capture for the same id (made while the batch was in flight, maybe
// from another report) wins over what didn't land.
function requeue(p, ids) {
  const q = queueFor(p.key, p.report, p.teamId)
  for (const id of ids) {
    const wire = p.changes.get(id)
    const key = wireKey(wire)
    if ((captured.get(id) ?? key) === key) capture(q, id, wire)
  }
}

// No longer on its way; a newer capture for the same id stays.
function release(id, wire) {
  if (captured.get(id) === wireKey(wire)) captured.delete(id)
}

// Nothing is sent, kept or recorded once another account is signed in: the
// edits are not that account's, and the reset has dropped the rest.
async function flush(p, changedFixTeams, viewRefused, userId) {
  if (state.managedSession?.id !== userId) return
  if (!canPushTriage()) {
    for (const [id, wire] of p.changes) release(id, wire)
    return
  }
  const ids = [...p.changes.keys()]
  let i = 0
  while (i < ids.length) {
    // Body bytes are measured, since the text is free-form; an entry alone
    // always fits, its fields capped well below the body.
    const start = i
    const batch = {}
    let count = 0
    let bytes = BODY_OVERHEAD_BYTES
    while (i < ids.length && count < MAX_TRIAGE_ENTRIES) {
      const id = ids[i]
      const entryBytes = utf8Length(`${JSON.stringify(id)}:${JSON.stringify(p.changes.get(id))},`)
      if (count > 0 && bytes + entryBytes > MAX_TRIAGE_BODY_BYTES) break
      batch[id] = p.changes.get(id)
      bytes += entryBytes
      count++
      i++
    }
    const status = await pushReportTriage(p.report.id, batch, state.managedSession?.csrfToken, p.teamId)
    if (state.managedSession?.id !== userId) return
    const landed = status >= 200 && status < 300
    if (!landed && !refusedAsSent(status)) {
      // Transient: stop here, this batch and the rest go again next time.
      requeue(p, ids.slice(start))
      return
    }
    // Refused as sent: the baseline absorbs those entries so they aren't sent
    // again until they change.
    if (!landed) {
      console.warn('managed: the server refused a triage batch', p.report.id, status, Object.keys(batch))
      if (status === 403 && state.managedSession?.viewer) viewRefused.add(p.report.id)
    }
    for (const [id, entry] of Object.entries(batch)) {
      const previousFix = baseline.get(id)?.fix ?? ''
      const fix = landed ? entry?.fix ?? '' : previousFix
      if (fix !== previousFix) changedFixTeams.add(p.teamId)
      baseline.set(id, { key: wireKey(entry), fix })
      release(id, entry)
    }
  }
}

function cancelPush() {
  if (pushTimer != null) { clearTimeout(pushTimer); pushTimer = null }
}

function flushPending() {
  cancelPush()
  const batches = [...pending.values()]
  pending.clear()
  if (batches.length === 0) return
  const changedFixTeams = new Set(), viewRefused = new Set()
  const userId = state.managedSession?.id
  for (const p of batches) {
    flushChain = flushChain.then(() => flush(p, changedFixTeams, viewRefused, userId)).catch((err) => { console.warn('managed: triage push failed', err) })
  }
  // One Fix refresh per affected workspace once every batch settles. An admin
  // viewing as another user saved nothing: show the server's entries again.
  flushChain = flushChain.finally(() => {
    for (const teamId of changedFixTeams) invalidateManagedFixes(teamId)
    for (const reportId of viewRefused) void refreshManagedReportTriage(reportId)
  }).catch((err) => { console.warn('managed: Fix cache invalidation failed', err) })
}

// Runs at the tail of every saveTriage; a burst (a kanban drag, typing) is one POST.
function scheduleTriagePush() {
  const active = activeManagedReports()
  if (active.length === 0 || !canPushTriage() || hydratedReports.size === 0) return
  for (const id of loadedFindingIds()) {
    const wire = wireEntryOf(state.triage.get(id))
    const key = wireKey(wire)
    if ((captured.get(id) ?? baseline.get(id)?.key ?? '') === key) continue
    if (!fitsWire(id, wire)) {
      // It would be refused as sent: keep it local, and let the baseline absorb
      // it so it isn't retried until it changes again.
      console.warn('managed: triage entry exceeds the server caps, kept local only', id)
      baseline.set(id, { key, fix: baseline.get(id)?.fix ?? '' })
      continue
    }
    const report = reportForFinding(id)
    if (report == null || !hydratedReports.has(scopeFor(report.id))) continue
    const teamId = state.currentManagedTeam
    capture(queueFor(scopeFor(report.id, teamId), report, teamId), id, wire)
  }
  if (pending.size === 0) return
  if (pushTimer != null) clearTimeout(pushTimer)
  pushTimer = setTimeout(flushPending, PUSH_DEBOUNCE_MS)
}

// Not below 'triage' (whose reads still hydrate), nor outside managed mode,
// where the notifier slot is the e2e sync client's.
let registered = false
export function initManagedTriagePush() {
  if (registered || !canPushTriage()) return
  registered = true
  setManagedTriageChangeNotifier(scheduleTriagePush)
}

// On a managed → local transition, so no old timer writes after the local
// surface takes over.
export function resetManagedTriage() {
  clearManagedWorkspace()
  state.managedComments?.clear()
  state.managedIssues.clear()
  globalThis.document?.dispatchEvent(new Event('managed-comments-reset'))
  cancelPush()
  pending.clear()
  captured.clear()
  hydratedReports.clear()
  baseline.clear()
}

// Client-local ignores are kept unless the server's entry carries a triage
// bucket (the triage⊻ignore mutex). An edit not landed yet is kept whole, as
// the server ends with it. Whether it changed.
function adopt(id, wire) {
  if (captured.has(id)) return false
  baseline.set(id, { key: wireKey(wire), fix: wire?.fix ?? '' })
  const local = state.triage.get(id)
  const ignoredReports = (wire?.triage == null || wire.triage === 'ignored') ? local?.ignoredReports : undefined
  return setEntry(state.triage, id, { ...wire, ignoredReports, scopedIgnoredReports: local?.scopedIgnoredReports })
}

// Each id the server knows is adopted; each it has never seen is kept for the
// follow-up push. True only where adopted and still the active view.
export async function hydrateManagedReportTriage(reportId, { signal, readAnnotations, except } = {}) {
  const reports = state.reports, teamId = state.currentManagedTeam
  const role = state.managedSession?.role, userId = state.managedSession?.id
  const isCurrent = () => !signal?.aborted && state.serverMode === 'managed' && state.localMode !== true
    && state.managedSession != null && state.managedSession.id === userId && state.managedSession.role === role
    && state.reports === reports && state.currentManagedTeam === teamId
    && activeManagedReports().some((report) => report.id === reportId)
  if (!isCurrent()) return false
  hydratedReports.delete(scopeFor(reportId))
  // Pending edits land first, so "server wins" confirms an edit made moments
  // ago rather than reverting it.
  flushPending()
  if (!(await waitForTriageFlush(signal)) || !isCurrent()) return false
  const previousIssues = new Map(state.managedIssues)
  const annotations = readAnnotations ? await readAnnotations(reportId) : null
  const entries = readAnnotations ? annotations?.entries : await fetchReportTriage(reportId, teamId, { signal })
  if (entries == null || !isCurrent()) return false
  let changed = false
  // Those `except` names were read before and kept since.
  const reportFindingIds = [...findingIdsForManagedReport(reportId)].filter(id => !except?.has(id))
  if (annotations) applyManagedIssues(reportFindingIds, annotations.issues, previousIssues)
  for (const id of reportFindingIds) {
    if (!Object.hasOwn(entries, id)) {
      // Never seen by the server: whatever the baseline remembered is stale.
      baseline.delete(id)
      continue
    }
    if (adopt(id, wireEntryOf(entries[id]))) changed = true
  }
  hydratedReports.add(scopeFor(reportId))
  if (annotations) refreshManagedIssueMetadata(teamId, reportFindingIds, previousIssues)
  if (changed) {
    // Its notifier pushes what the server hasn't seen.
    await saveTriage()
    if (!isCurrent()) return false
  }
  // Catch edits made while GET was pending even when no server entries
  // changed. Team loading defers paint until every report has hydrated.
  scheduleTriagePush()
  return true
}

// A feed timeout cancels only its wait. The queued POSTs keep their original
// scope and order, and can still confirm the user's edits after reconnection.
const waitForTriageFlush = signal => unlessAborted(flushChain.then(() => true), signal)

// Live reads preserve edits captured locally or posted while the GET was in
// flight. Flush first so a notification from our own POST cannot roll it back.
export async function refreshManagedReportTriage(reportId, { signal, readAnnotations } = {}) {
  const reports = state.reports, teamId = state.currentManagedTeam
  const role = state.managedSession?.role, userId = state.managedSession?.id
  const current = () => !signal?.aborted && state.serverMode === 'managed' && !state.localMode
    && state.reports === reports && state.currentManagedTeam === teamId
    && state.managedSession?.id === userId && state.managedSession?.role === role
    && hydratedReports.has(scopeFor(reportId, teamId))
  if (!current()) return false
  flushPending()
  if (!(await waitForTriageFlush(signal)) || !current()) return false
  const ids = findingIdsForManagedReport(reportId)
  const before = new Map([...ids].map(id => [id, baseline.get(id)]))
  const previousIssues = new Map(state.managedIssues)
  const annotations = readAnnotations ? await readAnnotations(reportId) : null
  const entries = readAnnotations ? annotations?.entries : await fetchReportTriage(reportId, teamId, { signal })
  if (entries == null || !current()) return false
  const issuesChanged = annotations && applyManagedIssues(ids, annotations.issues, previousIssues)
  let changed = false, fixChanged = false
  for (const id of ids) {
    const known = before.get(id), local = wireEntryOf(state.triage.get(id))
    if (baseline.get(id) !== known || wireKey(local) !== (known?.key ?? '')) continue
    const wire = wireEntryOf(entries[id])
    if ((known?.fix ?? '') !== (wire?.fix ?? '')) fixChanged = true
    if (adopt(id, wire)) changed = true
  }
  if (fixChanged) invalidateManagedFixes(teamId)
  if (annotations) refreshManagedIssueMetadata(teamId, ids, previousIssues)
  if (issuesChanged && !changed) render()
  if (changed) {
    await saveTriage()
    if (!current()) return false
    render()
  }
  return true
}

// A finding of `reportId` previewed in place on another of the team's pages (links-preview.js
// openFindingPreview), its report not loaded: the issues and entries of `ids` read as hydration
// adopts them, but for those edited on the card meanwhile. Nothing is pushed of them, as their report isn't hydrated.
export async function readPreviewAnnotations(teamId, reportId, ids, isCurrent) {
  const previousIssues = new Map(state.managedIssues)
  const localKey = id => wireKey(wireEntryOf(state.triage.get(id)))
  const before = new Map(ids.map(id => [id, localKey(id)]))
  const annotations = (await fetchTeamAnnotations(teamId, { reportId }).catch(() => null))?.(reportId)
  if (!annotations || !isCurrent()) return
  let changed = applyManagedIssues(ids, annotations.issues, previousIssues)
  for (const id of ids) {
    if (!Object.hasOwn(annotations.entries, id) || localKey(id) !== before.get(id)) continue
    if (adopt(id, wireEntryOf(annotations.entries[id]))) changed = true
  }
  refreshManagedIssueMetadata(teamId, ids, previousIssues)
  if (changed) render()
}

// One read per hydration/refresh, shared across reports and both consumers.
// Views focused on a report outside the loaded single one keep their own reads.
export function createManagedAnnotationRead(teamId, signal) {
  if (!teamId) return undefined
  const selectedReportId = state.currentManagedReport
  if (selectedReportId != null && (state.managedReports.length !== 1 || state.managedReports[0].id !== selectedReportId)) return undefined
  let revision = null, snapshotRead
  const snapshot = () => snapshotRead ??= (async () => {
    flushPending()
    if (!(await waitForTriageFlush(signal)) || signal?.aborted) return null
    const answered = await fetchTeamAnnotations(teamId, { signal, reportId: selectedReportId })
    revision = answered?.revision ?? null
    return answered
  })()
  const read = async reportId => (await snapshot())?.(reportId) ?? null
  // `start` reads ahead of the reports loading; a failure is its readers' to see.
  return Object.assign(read, { start: () => { snapshot().catch(() => {}) }, revision: () => revision })
}
