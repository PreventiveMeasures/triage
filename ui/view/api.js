import { TRIAGE_LABELS } from '@preventive/report'
import { patchEntry, saveTriage, state } from '#client/index.js'
import { triageSync } from './client-sync.js'
import { render } from './render.js'
import { forceManagedMode } from './sidebar.js'
import { openReportCompareDialog, openTriageExportDialog } from './lazy-dialogs.js'
import { getMergedGroups, triageReadOnly } from './group.js'
import { getTheme, setTheme } from './theme.js'

// `window.DeepView`: a read-mostly façade over the in-memory state for the browser
// console and external scripts; `triage.set` is the one write. IDs are the renderer's
// (`f.id ?? String(f._id)`): uuid-shaped ones persist, numeric session-local ones don't.

const TRIAGE_BUCKETS = new Set(Object.keys(TRIAGE_LABELS))

// Falsy values (the `false` flag tombstone among them) are left out.
function projectField(field) {
  const m = new Map()
  for (const [id, e] of state.triage) {
    if (e[field]) m.set(id, e[field])
  }
  return m
}

const triage = {
  get markers() { return projectField('color') },
  get triageState() { return projectField('triage') },
  get comments() { return projectField('comment') },
  get fixes() { return projectField('fix') },
  get flags() { return projectField('flagged') },

  // The persisted shape: absent fields omitted, but the flag's explicit `false` kept.
  get(id) {
    const e = state.triage.get(id)
    const out = {}
    for (const field of ['color', 'triage', 'comment', 'fix']) if (e?.[field]) out[field] = e[field]
    if (e?.flagged !== undefined) out.flagged = e.flagged
    return out
  },

  // A partial update: `null` / `''` clears a field, `undefined` leaves it.
  // Resolves to whether anything changed, after persisting.
  async set(id, { color, triage: triageVal, comment, fix, flagged } = {}) {
    if (triageReadOnly()) throw new Error('DeepView.triage.set: triage is read-only on this page')
    // Checked before any field is applied: a rejected call changes nothing.
    const clearsTriage = triageVal === null || triageVal === '' || triageVal === false
    if (triageVal !== undefined && !clearsTriage && !TRIAGE_BUCKETS.has(triageVal)) {
      throw new TypeError(
        `DeepView.triage.set: unknown triage value ${JSON.stringify(triageVal)} ` +
        "(expected 'inprogress' | 'fixed' | 'invalid' | 'deleted' | 'ignored' | null)",
      )
    }
    let changed = false
    // Without a value, the field is cleared.
    const put = (field, value) => {
      if (state.triage.get(id)?.[field] === value) return
      patchEntry(state.triage, id, { [field]: value })
      changed = true
    }
    if (color !== undefined) put('color', color === null || color === '' ? undefined : color)
    if (clearsTriage) put('triage')
    else if (triageVal !== undefined) put('triage', triageVal)
    for (const [field, value] of [['comment', comment], ['fix', fix]]) {
      if (value !== undefined) put(field, (value && String(value)) || undefined)
    }
    // `true` flags, `false` keeps an explicit "unflagged" tombstone (so the
    // removal syncs), `null` / `''` unsets; other values coerce.
    if (flagged !== undefined) put('flagged', flagged === null || flagged === '' ? undefined : Boolean(flagged))
    if (changed) {
      await saveTriage()
      render()
    }
    return changed
  },
}

window.DeepView = {
  // Live snapshots of the active load; the returned arrays are copies.
  get reports() { return state.reports.slice() },
  get groups() { return getMergedGroups() },
  get findings() { return getMergedGroups().flat() },

  // The active load; both null on the empty drop-zone screen.
  get currentFile() { return state.currentFile },
  get currentWorkspace() { return state.currentWorkspace },

  triage,

  // Temporary managed surface on any server. Pass 'admin', 'manage', 'triage',
  // 'view', or 'none' for a fake @role / Role account without a backend.
  // Clicking managed restores the previous mode; refresh resets the override.
  forceManagedMode,

  // Persists the theme and updates the browser's theme-color tag.
  setTheme,
  get theme() { return getTheme() },

  // WebSocket sync for triage data, off until a server URL is set
  // (`DeepView.triageSync.setServerUrl('wss://your-host')`).
  triageSync,

  // Re-render after external code mutates other state (filters, sort, …).
  refresh() { render() },

  // The full-triage backup dialog (export + import); resolves on close.
  export() { return openTriageExportDialog() },

  // Hidden comparison tool for two local/E2E reports. Resolves on close.
  compareReports() { return openReportCompareDialog() },
}
