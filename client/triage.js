import { isManagedUiMode, state } from './state.ts'
import { decodeUtf8, encodeUtf8 } from '../common/utf8.js'
import { migrateIgnoredReports, readIgnoredReportContexts } from './ignored-triage.js'
import { readFileFresh, withStoredItem } from './storage.js'
import { allowsReportIgnores, bucketOf, isReportIgnoreScoped, normalizeEntry, patchEntry, setReportIgnored } from './triage-entry.ts'
import {
  VAULT_LOCK,
  getEnvelopeAadForTriage,
  getSessionKey,
  hasEnvelopeMagic,
  onVaultStateChange,
  openForTriage,
  sealForTriage,
} from './passkey-vault.js'

// Fans saved edits out to sync peers once the sync layer registers; a slot
// rather than an import so `client/sync/*` stays out of the main bundle.
let triageChangeNotifier = () => {}
export function setTriageChangeNotifier(fn) {
  triageChangeNotifier = typeof fn === 'function' ? fn : () => {}
}

// Managed edits belong to the server, never the local triage blob. Keep the
// two callbacks independent so loading either client cannot steal the other's
// notifier when a developer temporarily switches protocols in this tab.
let managedTriageChangeNotifier = () => {}
export function setManagedTriageChangeNotifier(fn) {
  managedTriageChangeNotifier = typeof fn === 'function' ? fn : () => {}
}

// Repaints the imperatively rendered UI (kanban, toolbar counts) after a
// cross-tab reload. Separate from `triageChangeNotifier`: a reload must not
// fan out to peers, as the sibling tab already did.
let triageReloadNotifier = () => {}
export function setTriageReloadNotifier(fn) {
  triageReloadNotifier = typeof fn === 'function' ? fn : () => {}
}

// `{ <id>: entry }` as deflated JSON in base64 (sealed when the vault is
// unlocked). Session-local numeric ids drift across reloads and are never
// persisted; any other id is stable enough to round-trip.
const TRIAGE_KEY = 'deepview.triage'
// Uncompressed, unencrypted JSON written synchronously before the compress
// await so a crash mid-save keeps the edit; cleared once the main key lands,
// and preferred over it on read.
const TRIAGE_PENDING_KEY = 'deepview.triage.pending'
export const SESSION_ID_RE = /^\d+$/u

async function compressDeflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

async function decompressDeflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

// Compression runs outside the commit lock so a stuck CompressionStream
// can't starve later saves; the commit writes only if it is still this
// tab's latest save (`saveGen`).
const TRIAGE_LOCK = 'deepview.triage.save'
let saveGen = 0
let savedEntries = {}

export function migrateLoadedIgnores() {
  return !isManagedUiMode() && migrateIgnoredReports(state.triage, state.reports)
}

// Fresh normalized entries (never aliasing live state), without session ids.
export function buildPersistedTriageEntries() {
  migrateLoadedIgnores()
  const entries = {}
  for (const [id, entry] of state.triage) {
    if (SESSION_ID_RE.test(id)) continue
    const persisted = normalizeEntry(entry)
    if (persisted) entries[id] = persisted
  }
  return entries
}

export function saveTriage() {
  if (isManagedUiMode()) {
    managedTriageChangeNotifier()
    return Promise.resolve()
  }
  const gen = ++saveGen
  const entries = savedEntries = buildPersistedTriageEntries()
  const isEmpty = Object.keys(entries).length === 0
  const json = isEmpty ? null : JSON.stringify(entries)
  // Unencrypted so a locked vault can still recover it on the next load.
  if (json != null) {
    try { localStorage.setItem(TRIAGE_PENDING_KEY, json) } catch {}
  }
  // Shared VAULT_LOCK: a vault enable/disable (exclusive) waits for this save.
  return navigator.locks.request(VAULT_LOCK, { mode: 'shared' }, async () => {
    let b64 = null
    let sealedWithKey = null
    if (json != null) {
      try {
        const bytes = encodeUtf8(json)
        const compressed = await compressDeflate(bytes)
        // A locked vault saves plaintext until the next post-unlock save.
        sealedWithKey = getSessionKey()
        const finalBytes = sealedWithKey ? await sealForTriage(compressed) : compressed
        b64 = finalBytes.toBase64()
      } catch (err) {
        console.warn('Failed to save triage:', err)
        triageChangeNotifier()
        return
      }
    }
    await navigator.locks.request(TRIAGE_LOCK, () => {
      try {
        // A newer save in this tab supersedes this one, pending key included.
        if (gen !== saveGen) return
        // The session key changed mid-compress (a sibling tab's vault
        // disable nulls it without VAULT_LOCK): these bytes no longer
        // match the vault state, so save again instead.
        if (json != null && getSessionKey() !== sealedWithKey) {
          queueMicrotask(() => { saveTriage() })
          return
        }
        if (isEmpty) {
          localStorage.removeItem(TRIAGE_KEY)
          localStorage.removeItem(TRIAGE_PENDING_KEY)
        } else {
          localStorage.setItem(TRIAGE_KEY, b64)
          try { localStorage.removeItem(TRIAGE_PENDING_KEY) } catch {}
        }
      } catch (err) {
        console.warn('Failed to save triage:', err)
      }
    })
    // Also for empty saves, or the sync chain keeps stale state.
    triageChangeNotifier()
  })
}

// `{ id: entry }`, or null when nothing is stored. Throws on a corrupt blob
// or an envelope while the vault is locked.
export async function readTriageBlob() {
  const pending = localStorage.getItem(TRIAGE_PENDING_KEY)
  if (pending) {
    try { return JSON.parse(pending) } catch {}
  }
  const raw = localStorage.getItem(TRIAGE_KEY)
  if (!raw) return null
  let bytes = Uint8Array.fromBase64(raw)
  if (hasEnvelopeMagic(bytes)) {
    if (!getSessionKey()) {
      throw new Error('triage: vault locked, cannot decrypt envelope')
    }
    bytes = await openForTriage(bytes)
  }
  const decompressed = await decompressDeflate(bytes)
  return JSON.parse(decodeUtf8(decompressed))
}

// `replace` (cross-tab reloads) also clears what the blob no longer carries.
// Session-only ids are never in the blob and are left alone.
function applyTriageEntries(entries, { replace = false } = {}) {
  const map = state.triage
  if (replace) {
    // This tab's pending save holds edits the sibling hasn't seen: its
    // commit will still persist them, so state must keep them too.
    let pendingEntries = null
    const pendingRaw = localStorage.getItem(TRIAGE_PENDING_KEY)
    if (pendingRaw) {
      try { pendingEntries = JSON.parse(pendingRaw) } catch {}
    }
    const pendingEntry = (id) => (pendingEntries != null && id in pendingEntries ? pendingEntries[id] : undefined)
    for (const id of [...map.keys()]) {
      if (SESSION_ID_RE.test(id)) continue
      const v = entries?.[id]
      const noBlob = !entries || !(id in entries)
      const pending = pendingEntry(id)
      if (!pending?.color && (noBlob || !v?.color)) {
        patchEntry(map, id, { color: undefined })
      }
      if (!(pending?.triage || pending?.deleted) && !bucketOf(v)) {
        patchEntry(map, id, { triage: undefined })
      }
      if (!pending?.comment && (noBlob || typeof v?.comment !== 'string' || !v.comment)) {
        patchEntry(map, id, { comment: undefined })
      }
      if (!pending?.fix && (noBlob || typeof v?.fix !== 'string' || !v.fix)) {
        patchEntry(map, id, { fix: undefined })
      }
      // Tri-state: `false` is a value, so only a missing flag clears it.
      if (pending?.flagged === undefined && (noBlob || v?.flagged === undefined)) {
        patchEntry(map, id, { flagged: undefined })
      }
    }
    // Drop per-report ignores the blob no longer lists (all of them when its
    // triage state excludes them).
    for (const id of [...map.keys()]) {
      if (SESSION_ID_RE.test(id)) continue
      const reports = map.get(id)?.ignoredReports
      if (!reports || reports.length === 0) continue
      const v = entries?.[id]
      const triageWasSet = !allowsReportIgnores(v)
      const pendingReports = pendingEntry(id)?.ignoredReports
      const blobReports = v?.ignoredReports
      for (const reportName of [...reports]) {
        if (Array.isArray(pendingReports) && pendingReports.includes(reportName)) continue
        if (triageWasSet || !Array.isArray(blobReports) || !blobReports.includes(reportName)) {
          setReportIgnored(map, id, reportName, false)
        }
      }
    }
  }
  if (!entries) return
  for (const [id, v] of Object.entries(entries)) {
    const bucket = bucketOf(v)
    const patch = {}
    if (v?.color) patch.color = v.color
    if (bucket) patch.triage = bucket
    if (typeof v?.comment === 'string' && v.comment) patch.comment = v.comment
    if (typeof v?.fix === 'string' && v.fix) patch.fix = v.fix
    if (typeof v?.flagged === 'boolean') patch.flagged = v.flagged
    if (Object.keys(patch).length > 0) patchEntry(map, id, patch)
    // Shared ignored allows dependency report ignores; merge them additively.
    if (allowsReportIgnores(v) && Array.isArray(v?.ignoredReports)) {
      for (const r of v.ignoredReports) {
        if (typeof r === 'string') setReportIgnored(map, id, r, true, isReportIgnoreScoped(v, r))
      }
    }
  }
}

export async function migrateLocalStoredIgnores() {
  if (isManagedUiMode()) return false
  if (![...state.triage.values()].some(entry => entry.ignoredReports?.length)) return
  const reports = await readIgnoredReportContexts(Object.fromEntries(state.triage),
    name => withStoredItem('report', name, () => readFileFresh(name)))
  if (isManagedUiMode()) return
  // Apply to the current live map after IO; a user edit or peer update wins.
  return migrateIgnoredReports(state.triage, reports)
}

async function loadTriage() {
  if (isManagedUiMode()) return
  try {
    const entries = await readTriageBlob()
    if (isManagedUiMode()) return
    applyTriageEntries(entries)
    if (await migrateLocalStoredIgnores()) await saveTriage()
  } catch (err) {
    console.warn('Failed to load triage:', err)
  }
}

function savedEditsSince(before) {
  const edits = []
  for (const id of new Set([...before.keys(), ...Object.keys(savedEntries)])) {
    if (SESSION_ID_RE.test(id)) continue
    const old = before.get(id) ?? {}
    const now = savedEntries[id] ?? {}
    const patch = {}
    for (const field of new Set([...Object.keys(old), ...Object.keys(now)])) {
      if (JSON.stringify(old[field]) !== JSON.stringify(now[field])) patch[field] = now[field]
    }
    // A bucket and its ignores can exclude each other, so they are patched together.
    if ('triage' in patch || 'ignoredReports' in patch) {
      Object.assign(patch, { triage: now.triage, ignoredReports: now.ignoredReports, scopedIgnoredReports: now.scopedIgnoredReports })
    }
    if (Object.keys(patch).length > 0) edits.push([id, patch, old])
  }
  return edits
}

// An ignore the sibling added or removed stands unless this tab changed that one too.
function applySavedEdit(id, patch, old) {
  const loaded = state.triage.get(id)
  if ('ignoredReports' in patch && allowsReportIgnores(loaded) && allowsReportIgnores(patch)) {
    const merged = (field) => {
      const had = old[field] ?? [], has = patch[field] ?? []
      return [...new Set([...(loaded?.[field] ?? []).filter((r) => has.includes(r) || !had.includes(r)), ...has.filter((r) => !had.includes(r))])]
    }
    patch = { ...patch, ignoredReports: merged('ignoredReports'), scopedIgnoredReports: merged('scopedIgnoredReports') }
  }
  patchEntry(state.triage, id, patch)
}

// One reload at a time, or another's changes would count as this tab's edits.
let reloading = Promise.resolve()
export function reloadTriageFromStorage() {
  reloading = reloading.then(reloadTriage)
  return reloading
}

async function reloadTriage() {
  if (isManagedUiMode()) return
  try {
    const before = new Map(state.triage)
    const gen = saveGen
    const entries = await readTriageBlob()
    if (isManagedUiMode()) return
    // A save made during the read lacks the sibling's changes, so its edits go on top of them.
    const edits = gen === saveGen ? [] : savedEditsSince(before)
    applyTriageEntries(entries, { replace: true })
    for (const edit of edits) applySavedEdit(...edit)
    if (await migrateLocalStoredIgnores() || edits.length > 0) await saveTriage()
    triageReloadNotifier()
  } catch (err) {
    console.warn('Failed to reload triage:', err)
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    // A sibling that crashed mid-compress wrote only the pending key.
    if (e.key !== TRIAGE_KEY && e.key !== TRIAGE_PENDING_KEY) return
    reloadTriageFromStorage()
  })
}

// Local triage starts only when a local surface asks for it. Importing the
// client on an uncached managed visit must not read local annotations before
// the server mode is known. Concurrent local consumers share the first load.
let loadPromise
export function ensureTriageLoaded() {
  if (isManagedUiMode()) return Promise.resolve()
  return loadPromise ??= loadTriage()
}

// Unlocking can read a previously sealed blob; locking drops what it held.
onVaultStateChange(() => { reloadTriageFromStorage() })

// A save that died before its commit leaves the plaintext pending key beside
// a sealed blob; once unlocked, save again to seal and clear it.
onVaultStateChange(() => {
  if (isManagedUiMode()) return
  if (getSessionKey() && localStorage.getItem(TRIAGE_PENDING_KEY)) {
    saveTriage()
  }
})

// For passkey-vault's enable / disable, which must hold VAULT_LOCK
// exclusively so no save lands mid-migration. Both drop the pending key:
// it would be plaintext under the vault, or override the decrypted blob.
export async function migrateTriageToEncrypted({ seal }) {
  try { localStorage.removeItem(TRIAGE_PENDING_KEY) } catch {}
  const raw = localStorage.getItem(TRIAGE_KEY)
  if (!raw) return
  const bytes = Uint8Array.fromBase64(raw)
  if (hasEnvelopeMagic(bytes)) return  // already enveloped
  const sealed = await seal(bytes, getEnvelopeAadForTriage())
  localStorage.setItem(TRIAGE_KEY, sealed.toBase64())
}

export async function migrateTriageToPlaintext({ open }) {
  try { localStorage.removeItem(TRIAGE_PENDING_KEY) } catch {}
  const raw = localStorage.getItem(TRIAGE_KEY)
  if (!raw) return
  const bytes = Uint8Array.fromBase64(raw)
  if (!hasEnvelopeMagic(bytes)) return  // already plaintext
  const plain = await open(bytes, getEnvelopeAadForTriage())
  localStorage.setItem(TRIAGE_KEY, plain.toBase64())
}
