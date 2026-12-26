// Tracks which reports and bundles of an open workspace are in the objstore
// remote inventory. Sessions stay open across workspace switches; tags are
// deterministic HMACs, so the render path can answer synchronously.

import { computeBundleResourceTag, computeResourceTag, deriveObjstoreKeys, objstorePayloadWireLength } from './objstore-content-crypto.ts'
import { createObjstoreClient } from './objstore.ts'
import { computeContentHash } from './objstore-crypto.ts'
import { getSharedTransport } from './sync-transport.ts'
import { triageSync } from './triage-sync.ts'
import { decodeUtf8 } from '../../common/utf8.js'
import { computeSha512Integrity } from '../../common/integrity.js'
import { onSyncHostInstalled } from './host.ts'
import { loadPresenceCache, presenceCacheKey } from './presence-cache.js'

// Late-bound host accessors, set by `onSyncHostInstalled` before any entry
// point can fire.
let listWorkspaces
let addReportToWorkspace
let addBundleToWorkspace
let analyzeContent
let setCount
let gunzipBytes
let listBundles
let listFiles
let readBundle
let readFileBytes
let saveBundle
let saveFileBytes

const sessions = new Map()
// workspaceId → when the session closed with a delete still running is gone.
const closing = new Map()
// How long such a delete may still take.
const CLOSING_DELETE_MS = 10_000

// How long after a save of a report to check it for a local change —
// for saves nobody announced (`holdLocalChangeChecks`), so an upload
// that promptly follows one isn't flagged in between.
const LOCAL_CHANGE_SETTLE_MS = 2_000
const localChangeTimer = { setTimeout: (callback, ms) => setTimeout(callback, ms) }

// fileName → number of holds (`holdLocalChangeChecks`). While held, a local
// change isn't flagged: its upload is on the way, which can outlast any
// fixed delay.
const localChangeHolds = new Map()
const listeners = new Set()

// Persisted per-workspace tag→name cache: lets a refresh skip `fetchByTag`,
// which downloads the full blob just to read the embedded name. Holds no
// secrets; cleared when the workspace or its key changes.
function savePresenceCache(workspaceId, entry) {
  try {
    const payload = {
      names: Object.fromEntries(entry.remoteNameByTag),
      bundles: Object.fromEntries(entry.remoteBundleByTag),
      bundleNames: Object.fromEntries(entry.remoteBundleNameByIntegrity),
      baselines: Object.fromEntries(entry.baselines),
      // Still written for older builds, which read only this field.
      localVersions: Object.fromEntries(
        [...entry.baselines].filter(([, b]) => b.synced).map(([tag, b]) => [tag, b.version]),
      ),
    }
    localStorage.setItem(presenceCacheKey(workspaceId), JSON.stringify(payload))
  } catch (err) {
    // The in-memory cache still works; the next refresh just rediscovers.
    console.warn(`objstore-presence: cache persist failed for ${workspaceId}:`, err)
  }
}
function clearPresenceCache(workspaceId) {
  try { localStorage.removeItem(presenceCacheKey(workspaceId)) } catch {}
}
// Our own delete's part of it. A session open for that alone never gets the
// inventory a whole save needs, nor hears of the delete.
function dropFromPresenceCache(workspaceId, tag) {
  try {
    const payload = JSON.parse(localStorage.getItem(presenceCacheKey(workspaceId)))
    if (!payload) return
    for (const field of ['names', 'bundles', 'baselines', 'localVersions']) delete payload[field]?.[tag]
    localStorage.setItem(presenceCacheKey(workspaceId), JSON.stringify(payload))
  } catch (err) {
    console.warn(`objstore-presence: cache update failed for ${workspaceId}:`, err)
  }
}

// One objstore client per page, on the shared transport. The REST origin is
// captured on first use; a console `setServerUrl` to another host would
// leave it stale (unsupported).
let client = null
function ensureClient(httpOrigin) {
  if (!client) {
    client = createObjstoreClient({
      // Only used for a private transport; the shared one carries all WS traffic.
      serverUrl: '',
      httpOrigin,
      transport: getSharedTransport(),
      // No subscribe of our own: triage-sync's subscribe already delivers
      // the objstore broadcasts, and a duplicate would trip its replay.
    })
  }
  return client
}
// Fired after a downloaded report / bundle is saved and attached, so the UI
// can refresh without a manual reload.
const autoDownloadListeners = new Set()
const bundleAutoDownloadListeners = new Set()

// A throwing listener must not break the caller or the other listeners.
function emit(listenerSet, ...args) {
  for (const cb of listenerSet) {
    try { cb(...args) } catch {}
  }
}

function notify() {
  emit(listeners)
}

function findWorkspace(workspaceId) {
  return listWorkspaces().find((w) => w.id === workspaceId)
}

// Stringify `entry.err` for user-facing messages; boot can capture
// non-Error rejections (DOMExceptions), so fall back to `String(err)`.
function formatEntryErr(err) {
  if (err == null) return ''
  if (err instanceof Error && err.message) return `: ${err.message}`
  if (typeof err === 'string' && err) return `: ${err}`
  if (typeof err === 'object' && typeof err.message === 'string' && err.message) return `: ${err.message}`
  try { return `: ${String(err)}` } catch { return '' }
}

// The wire allows a 64 KiB bundle name; a member could ship a huge one to
// bloat OPFS metadata and break the sidebar, so clamp before saving.
const MAX_RECEIVED_BUNDLE_NAME_LEN = 256

function clampBundleName(name) {
  if (typeof name !== 'string') return ''
  return name.slice(0, MAX_RECEIVED_BUNDLE_NAME_LEN)
}

// Synthetic label for a bundle with no known name.
function fallbackBundleName(integrity) {
  return `bundle-${integrity.slice('sha512-'.length, 'sha512-'.length + 8)}`
}

// The REST plane lives on the sync WS URL's origin; null if unparseable.
function httpOriginFromWsUrl(wsUrl) {
  try {
    const u = new URL(wsUrl)
    u.protocol = u.protocol === 'wss:' ? 'https:' : 'http:'
    u.pathname = '/'
    u.search = ''
    u.hash = ''
    return u.origin
  } catch {
    return null
  }
}

// One session per workspaceId; reopening an open workspace is a no-op. One
// that failed to open (no relay in reach) is tried again. None while the user
// has sync switched off: a session holds the socket open.
export function openWorkspace(workspaceId) {
  if (!triageSync.isEnabled()) return
  const existing = sessions.get(workspaceId)
  if (existing && !existing.err) existing.temporary = false
  else openEntry(workspaceId)
}

function openEntry(workspaceId) {
  if (sessions.has(workspaceId)) closeWorkspace(workspaceId)
  const ws = findWorkspace(workspaceId)
  if (!ws) return
  // The objstore client rides triage-sync's subscription and requires its
  // token; a workspace sync can't subscribe gets no presence session.
  let subscription = triageSync.ensureSubscription(workspaceId)
  if (!subscription) return
  // The client takes one session per workspace.
  const leaving = closing.get(workspaceId)
  // `fileTags` / `bundleTags` map local names / integrities to tags;
  // `remoteTags` is the server inventory; the `remote*ByTag` maps are the
  // reverse, filled by discovery and by uploads.
  const entry = {
    workspaceId,
    session: null, keys: null,
    remoteTags: new Set(),
    fileTags: new Map(),
    bundleTags: new Map(),
    remoteNameByTag: new Map(),
    remoteBundleByTag: new Map(),
    remoteBundleNameByIntegrity: new Map(),
    // tag → latest known remote `{ version, incarnation }`, from ordered
    // sources only; drives Replace detection. A re-upload restarts the
    // version under a new incarnation, so both are compared.
    remoteMeta: new Map(),
    // tag → `{ version, incarnation, synced, hash }`: the cloud state the
    // local copy was last reconciled against (`synced: false` = differed,
    // newer side unknown). With no baseline, local bytes are never overwritten.
    baselines: new Map(),
    // Tags whose local copy changed since it was last in sync.
    localChanged: new Set(),
    // fileNames this entry is writing right now; the mutation hook skips them.
    selfWrites: new Map(),
    // Per fileName: other writers' saves announced during our write.
    selfWriteNotices: new Map(),
    // tag → tail of the per-tag write queue (`withTagLock`).
    tagLocks: new Map(),
    inFlight: new Map(),
    // A download failed, and nothing has tried it again.
    interrupted: false,
    // The deletes running over it (`deleteOverSession`), and whether it is open
    // for them alone.
    deletes: new Set(),
    temporary: false,
    // Resolved once `session` is there, before the inventory `ready` waits for.
    connected: Promise.withResolvers(),
    // `disposed` once closed, `released` once its session and keys are gone too.
    err: null, disposed: false, released: false, ready: null,
  }
  sessions.set(workspaceId, entry)
  entry.ready = (async () => {
    entry.keys = await deriveObjstoreKeys(ws.privateKey, ws.id)
    if (entry.released) return
    // Compute tags before opening the session so racing renders resolve;
    // the inverse maps let list() name attached items without `fetchByTag`.
    const attachedTagToName = new Map()
    for (const name of ws.reports ?? []) {
      const tag = await computeResourceTag(entry.keys.tagKey, name)
      entry.fileTags.set(name, tag)
      attachedTagToName.set(tag, name)
    }
    if (entry.released) return
    const attachedTagToIntegrity = new Map()
    for (const integrity of ws.bundles ?? []) {
      const tag = await computeBundleResourceTag(entry.keys.tagKey, integrity)
      entry.bundleTags.set(integrity, tag)
      attachedTagToIntegrity.set(tag, integrity)
    }
    if (entry.released) return
    // Label attached bundles from local metadata, without `fetchByTag`.
    try {
      const localBundles = await listBundles()
      if (entry.released) return
      for (const b of localBundles) {
        if (entry.bundleTags.has(b.integrity)) {
          entry.remoteBundleNameByIntegrity.set(b.integrity, b.name)
        }
      }
    } catch (err) {
      console.warn(`objstore-presence: listBundles failed during ${workspaceId} open:`, err)
    }
    notify()
    const serverUrl = triageSync.getServerUrl()
    if (!serverUrl) return
    const httpOrigin = httpOriginFromWsUrl(serverUrl)
    if (!httpOrigin) return
    try {
      const c = ensureClient(httpOrigin)
      if (leaving) {
        await leaving
        if (entry.released) return
        // For an inventory from after the delete that one was open for.
        subscription = triageSync.ensureSubscription(workspaceId)
        if (!subscription) return
      }
      const session = await c.openWorkspace(entry.keys, subscription)
      if (entry.released) {
        try { session.close() } catch {}
        return
      }
      entry.session = session
      entry.connected.resolve()
      if (entry.disposed) return
      // Register before list(): the client drops broadcasts nobody handles,
      // with no replay.
      registerBroadcastHandlers()
      const items = await session.list()
      if (entry.disposed) return
      for (const item of items) {
        entry.remoteTags.add(item.resourceTag)
        // Max semantics: a broadcast that already landed must win.
        noteRemoteMeta(entry, item.resourceTag, item.version, item.incarnation)
      }
      // Fill the reverse maps from attached items and the persisted cache
      // before falling back to `fetchByTag`; only live tags are taken.
      const cached = loadPresenceCache(workspaceId)
      let cacheMutated = false
      // Keep a baseline while its tag is live or the report is still
      // claimed (so a delete + re-upload reads as new content); prune the rest.
      if (cached) {
        for (const [tag, baseline] of Object.entries(cached.baselines)) {
          if (entry.remoteTags.has(tag) || attachedTagToName.has(tag)) entry.baselines.set(tag, baseline)
        }
      }
      for (const tag of entry.remoteTags) {
        const attachedName = attachedTagToName.get(tag)
        if (attachedName !== undefined && !entry.remoteNameByTag.has(tag)) {
          entry.remoteNameByTag.set(tag, attachedName)
          cacheMutated = true
        }
        const attachedIntegrity = attachedTagToIntegrity.get(tag)
        if (attachedIntegrity !== undefined && !entry.remoteBundleByTag.has(tag)) {
          entry.remoteBundleByTag.set(tag, attachedIntegrity)
          cacheMutated = true
        }
        if (cached) {
          const cachedName = cached.names[tag]
          if (typeof cachedName === 'string' && !entry.remoteNameByTag.has(tag) && !entry.remoteBundleByTag.has(tag)) {
            entry.remoteNameByTag.set(tag, cachedName)
            // As discovery would, so `isInRemote(cachedName)` answers true.
            entry.fileTags.set(cachedName, tag)
            cacheMutated = true
          }
          const cachedIntegrity = cached.bundles[tag]
          if (typeof cachedIntegrity === 'string' && !entry.remoteBundleByTag.has(tag) && !entry.remoteNameByTag.has(tag)) {
            entry.remoteBundleByTag.set(tag, cachedIntegrity)
            entry.bundleTags.set(cachedIntegrity, tag)
            const cachedBundleName = cached.bundleNames[cachedIntegrity]
            if (typeof cachedBundleName === 'string' && !entry.remoteBundleNameByIntegrity.has(cachedIntegrity)) {
              entry.remoteBundleNameByIntegrity.set(cachedIntegrity, cachedBundleName)
            }
            cacheMutated = true
          }
        }
      }
      // Writes back the pruned cache (only live tags were copied above).
      if (cacheMutated || cached) savePresenceCache(workspaceId, entry)
      notify()
      catchUp(entry)
      // Flag local changes made while this session was closed.
      scanLocalCopies(entry).catch(() => {})
    } catch (err) {
      entry.err = err
    }
  })()
  function registerBroadcastHandlers() {
    const session = entry.session
    session.onPut(({ resourceTag, version, incarnation }) => {
      const previous = entry.remoteMeta.get(resourceTag)
      const isReplace = entry.remoteTags.has(resourceTag)
        && previous !== undefined
        && (previous.incarnation !== incarnation || version > previous.version)
      entry.remoteTags.add(resourceTag)
      noteRemoteMeta(entry, resourceTag, version, incarnation)
      notify()
      if (isReplace) {
        // Discovery only downloads new tags, so a replace must re-fetch here.
        maybeApplyRemoteReplace(entry, resourceTag).catch(() => {})
        return
      }
      // New tag (or a delete + re-upload): discovery names and downloads it.
      ensureRemoteNames(entry)
    })
    session.onDeleted(({ resourceTag }) => {
      // Closed before its inventory came, it would save a cache without it.
      if (entry.disposed) return
      entry.remoteTags.delete(resourceTag)
      entry.remoteMeta.delete(resourceTag)
      // The baseline is kept, so a re-upload under the same name (new
      // incarnation) reads as new content rather than "already have it".
      const name = entry.remoteNameByTag.get(resourceTag)
      entry.remoteNameByTag.delete(resourceTag)
      // Re-read membership (not the boot snapshot): items attached since
      // open must keep their tags.
      const live = findWorkspace(workspaceId)
      const liveReports = live?.reports ?? []
      const liveBundles = live?.bundles ?? []
      // Drop tags only for names learned via discovery alone.
      if (name && !liveReports.includes(name)) entry.fileTags.delete(name)
      const integrity = entry.remoteBundleByTag.get(resourceTag)
      entry.remoteBundleByTag.delete(resourceTag)
      if (integrity) {
        entry.remoteBundleNameByIntegrity.delete(integrity)
        if (!liveBundles.includes(integrity)) entry.bundleTags.delete(integrity)
      }
      // So the dropped tag doesn't come back from cache on refresh.
      savePresenceCache(workspaceId, entry)
      notify()
    })
  }
  // Boot failures are reported via `entry.err`.
  entry.ready.catch(() => {})
}

// A delete still running goes through first: the user confirmed it, and the
// file would come back.
export function closeWorkspace(workspaceId) {
  const entry = sessions.get(workspaceId)
  if (!entry) return
  entry.disposed = true
  sessions.delete(workspaceId)
  if (entry.deletes.size === 0) releaseSession(entry)
  else {
    const released = releaseAfterDeletes(entry).finally(() => {
      if (closing.get(workspaceId) === released) closing.delete(workspaceId)
    })
    closing.set(workspaceId, released)
  }
  notify()
}

async function releaseAfterDeletes(entry) {
  try { await withTimeout(Promise.allSettled(entry.deletes), CLOSING_DELETE_MS) } catch {}
  releaseSession(entry)
}

function releaseSession(entry) {
  entry.released = true
  try { entry.session?.close() } catch {}
  // The session wipes only its own copies of the keys.
  if (entry.keys) {
    try { entry.keys.contentKey.fill(0) } catch {}
    try { entry.keys.tagKey.fill(0) } catch {}
    entry.keys = null
  }
}

// Fetches what this browser doesn't have, or has an older copy of.
function catchUp(entry) {
  entry.interrupted = false
  ensureRemoteNames(entry)
  // Replaces made while offline. Tags without a baseline are left to
  // discovery, which compares rather than overwrites.
  for (const tag of entry.remoteTags) {
    if (remoteMovedPast(entry.baselines.get(tag), entry.remoteMeta.get(tag))) {
      maybeApplyRemoteReplace(entry, tag).catch(() => {})
    }
  }
}

// How often sync came online, for a failed download to tell if it did since.
let timesOnline = 0

// It is tried again once sync is next online, or right away if sync came back
// before the failure showed.
function downloadFailed(entry, onlineAt) {
  entry.interrupted = true
  if (timesOnline !== onlineAt && triageSync.status === 'online') catchUp(entry)
}

// The relay is back: reopen what failed to open without it, and go on with
// the downloads its loss interrupted.
triageSync.onStatusChange((status) => {
  if (status !== 'online') return
  timesOnline += 1
  for (const entry of [...sessions.values()]) {
    if (entry.err) openWorkspace(entry.workspaceId)
    else if (entry.interrupted) catchUp(entry)
  }
})

onSyncHostInstalled((host) => {
  listWorkspaces = host.listWorkspaces
  addReportToWorkspace = host.addReportToWorkspace
  addBundleToWorkspace = host.addBundleToWorkspace
  analyzeContent = host.analyzeContent
  setCount = host.setCount
  gunzipBytes = host.gunzipBytes
  listBundles = host.listBundles
  listFiles = host.listFiles
  readBundle = host.readBundle
  readFileBytes = host.readFileBytes
  saveBundle = host.saveBundle
  saveFileBytes = host.saveFileBytes

  // A save may leave a tracked report differing from its last sync (an
  // upload that failed or never ran): re-check once it settles.
  host.onFileMutated?.((name, kind) => {
    for (const entry of sessions.values()) {
      const tag = entry.fileTags.get(name)
      if (tag === undefined) continue
      if (kind === 'delete') {
        if (entry.localChanged.delete(tag)) notify()
        continue
      }
      // During our own write, count saves; `saveOwnBytes` sorts out which
      // were another writer's.
      if (entry.selfWrites.has(name)) {
        entry.selfWriteNotices.set(name, (entry.selfWriteNotices.get(name) ?? 0) + 1)
        continue
      }
      // An announced save: its release checks.
      if (localChangeHolds.has(name)) continue
      scheduleLocalCheck(entry, tag, name)
    }
  })

  // Track newly attached items right away, opening the workspace if it
  // isn't open yet (e.g. a drag into a workspace not being viewed).
  host.onReportMembershipChanged((workspaceId) => {
    if (!sessions.has(workspaceId)) openWorkspace(workspaceId)
    const entry = sessions.get(workspaceId)
    if (!entry) return
    const ws = findWorkspace(workspaceId)
    if (!ws) return
    for (const name of ws.reports ?? []) {
      if (!entry.fileTags.has(name)) trackFile(workspaceId, name).catch(() => {})
    }
  })
  host.onBundleMembershipChanged((workspaceId) => {
    if (!sessions.has(workspaceId)) openWorkspace(workspaceId)
    const entry = sessions.get(workspaceId)
    if (!entry) return
    const ws = findWorkspace(workspaceId)
    if (!ws) return
    for (const integrity of ws.bundles ?? []) {
      if (!entry.bundleTags.has(integrity)) trackBundle(workspaceId, integrity).catch(() => {})
    }
  })

  host.onWorkspaceDeleted((workspaceId) => {
    closeWorkspace(workspaceId)
    clearPresenceCache(workspaceId)
  })

  // Keys (and cached tags) derive from the private key: reopen afresh.
  host.onWorkspacePrivateKeyChanged((workspaceId) => {
    if (!sessions.has(workspaceId)) return
    closeWorkspace(workspaceId)
    clearPresenceCache(workspaceId)
    openWorkspace(workspaceId)
  })
})

export function openWorkspaceIds() {
  return Array.from(sessions.keys())
}

// Synchronous for the render path; false until the tag is known, then
// notify() re-renders.
export function isInRemote(workspaceId, fileName) {
  const entry = sessions.get(workspaceId)
  if (!entry) return false
  const tag = entry.fileTags.get(fileName)
  if (!tag) return false
  return entry.remoteTags.has(tag)
}

// Best-effort tag pre-warm for a newly attached file.
async function trackFile(workspaceId, fileName) {
  const entry = sessions.get(workspaceId)
  if (!entry || entry.fileTags.has(fileName)) return
  if (entry.ready && !entry.keys) await entry.ready
  if (!entry.keys) return
  entry.fileTags.set(fileName, await computeResourceTag(entry.keys.tagKey, fileName))
  if (!entry.disposed) notify()
}

export function isBundleInRemote(workspaceId, integrity) {
  const entry = sessions.get(workspaceId)
  if (!entry) return false
  const tag = entry.bundleTags.get(integrity)
  if (!tag) return false
  return entry.remoteTags.has(tag)
}

async function trackBundle(workspaceId, integrity) {
  const entry = sessions.get(workspaceId)
  if (!entry || entry.bundleTags.has(integrity)) return
  if (entry.ready && !entry.keys) await entry.ready
  if (!entry.keys) return
  entry.bundleTags.set(integrity, await computeBundleResourceTag(entry.keys.tagKey, integrity))
  if (!entry.disposed) notify()
}

export function onChange(cb) {
  listeners.add(cb)
  return () => listeners.delete(cb)
}

// `cb(workspaceId, fileName)` after a report is downloaded and attached.
export function onAutoDownloaded(cb) {
  autoDownloadListeners.add(cb)
  return () => autoDownloadListeners.delete(cb)
}

// `cb(workspaceId, integrity, name)` after a bundle lands locally, whether
// discovered or explicitly fetched.
export function onBundleAutoDownloaded(cb) {
  bundleAutoDownloadListeners.add(cb)
  return () => bundleAutoDownloadListeners.delete(cb)
}

// Announce that `fileName` is about to be saved and uploaded: no local
// change is flagged until the returned (idempotent) release, which then
// re-checks every open workspace. Holds nest.
export function holdLocalChangeChecks(fileName) {
  localChangeHolds.set(fileName, (localChangeHolds.get(fileName) ?? 0) + 1)
  let released = false
  return () => {
    if (released) return
    released = true
    const n = localChangeHolds.get(fileName) - 1
    if (n > 0) { localChangeHolds.set(fileName, n); return }
    localChangeHolds.delete(fileName)
    for (const entry of sessions.values()) {
      const tag = entry.fileTags.get(fileName)
      if (tag !== undefined) checkLocalCopy(entry, tag, fileName).catch(() => {})
    }
  }
}

// Reports whose copies differ in a way only a re-check (the user's choice)
// can settle; for the badge's "N differ".
export function differingReports(workspaceId) {
  const entry = sessions.get(workspaceId)
  if (!entry) return []
  const ws = findWorkspace(workspaceId)
  return (ws?.reports ?? []).filter((name) => {
    const tag = entry.fileTags.get(name)
    return tag !== undefined && needsRecheck(entry, tag)
  })
}

// Known even before discovery has decoded the names.
export function remoteCount(workspaceId) {
  const entry = sessions.get(workspaceId)
  if (!entry) return 0
  return entry.remoteTags.size
}

// Finishes pending discovery and returns the remote report names; tags
// that fail to decrypt are silently left out.
export async function discoverRemoteFileNames(workspaceId) {
  const entry = sessions.get(workspaceId)
  if (!entry) return []
  if (entry.ready && !entry.session) await entry.ready
  if (!entry.session) return []
  await ensureRemoteNames(entry)
  return Array.from(entry.remoteNameByTag.values())
}

export async function discoverRemoteBundleIntegrities(workspaceId) {
  const entry = sessions.get(workspaceId)
  if (!entry) return []
  if (entry.ready && !entry.session) await entry.ready
  if (!entry.session) return []
  await ensureRemoteNames(entry)
  return Array.from(entry.remoteBundleByTag.values())
}

// undefined until discovery has decoded the bundle.
export function remoteBundleName(workspaceId, integrity) {
  const entry = sessions.get(workspaceId)
  if (!entry) return undefined
  return entry.remoteBundleNameByIntegrity.get(integrity)
}

// ── Local-copy reconciliation ──────────────────────────────────────
// Automatic paths take the cloud copy only when it moved past the
// baseline; without one, local bytes are kept for the re-check to settle.

// Keeps the highest version within an incarnation; a new incarnation always
// replaces, which is sound only for in-order sources (never a put result).
function noteRemoteMeta(entry, tag, version, incarnation) {
  const previous = entry.remoteMeta.get(tag)
  if (previous && previous.incarnation === incarnation && previous.version >= version) return
  entry.remoteMeta.set(tag, { version, incarnation })
}

// A new incarnation (delete + re-upload) or a higher version. Legacy
// baselines have no incarnation, so any version change counts.
function remoteMovedPast(baseline, remote) {
  if (!baseline || !remote) return false
  if (baseline.incarnation === null) return remote.version !== baseline.version
  return baseline.incarnation !== remote.incarnation || remote.version > baseline.version
}

// Only a baseline with an incarnation lets discovery skip the fetch.
function hasFullBaseline(entry, tag) {
  const baseline = entry.baselines.get(tag)
  return !!baseline && baseline.incarnation !== null
}

// The local bytes were synced with exactly this cloud state, so a local
// copy that now differs is the newer one.
function baselineIs(baseline, remote) {
  return !!baseline && baseline.synced
    && baseline.incarnation === remote.incarnation && baseline.version === remote.version
}

// `hash` is the SHA-256 of the local bytes (synced baselines only).
// Clears the local-change flag; notifies if the "differ" state flips.
function setBaseline(entry, tag, meta, synced, hash = null) {
  const before = needsRecheck(entry, tag)
  entry.baselines.set(tag, { version: meta.version, incarnation: meta.incarnation, synced, hash: synced ? hash : null })
  entry.localChanged.delete(tag)
  if (!entry.disposed && needsRecheck(entry, tag) !== before) notify()
}

function localChangedSince(baseline, localHash) {
  return !!baseline && baseline.synced && !!baseline.hash && !!localHash && baseline.hash !== localHash
}

// Would taking the cloud copy discard the user's work? It may with no synced
// baseline, which a later cloud Replace doesn't settle: the user resolves it.
function keepsLocalCopy(baseline, localHash) {
  return !baseline?.synced || localChangedSince(baseline, localHash)
}

function needsRecheck(entry, tag) {
  if (!entry.remoteTags.has(tag)) return false
  if (entry.localChanged.has(tag)) return true
  const baseline = entry.baselines.get(tag)
  return !!baseline && !baseline.synced
}

// Save on this entry's behalf; the mutation hook skips it (we set the
// baseline ourselves). Storage announces each save synchronously, so any
// announcements beyond our own were another writer's and get checked.
async function saveOwnBytes(entry, fileName, bytes) {
  entry.selfWrites.set(fileName, (entry.selfWrites.get(fileName) ?? 0) + 1)
  try {
    await saveFileBytes(fileName, bytes)
    entry.selfWriteNotices.set(fileName, (entry.selfWriteNotices.get(fileName) ?? 0) - 1)
  } finally {
    const n = entry.selfWrites.get(fileName) - 1
    if (n > 0) entry.selfWrites.set(fileName, n)
    else {
      entry.selfWrites.delete(fileName)
      const others = entry.selfWriteNotices.get(fileName) ?? 0
      entry.selfWriteNotices.delete(fileName)
      const tag = entry.fileTags.get(fileName)
      if (others > 0 && tag !== undefined && !entry.disposed) scheduleLocalCheck(entry, tag, fileName)
    }
  }
}

// Re-check a report's local copy once a save has settled — long enough
// for the writer (an upload recording its baseline, say) to finish.
function scheduleLocalCheck(entry, tag, fileName) {
  localChangeTimer.setTimeout(() => checkLocalCopy(entry, tag, fileName).catch(() => {}), LOCAL_CHANGE_SETTLE_MS)
}

// Flag / unflag the local copy as changed since its synced baseline. Under
// the tag lock, so it can't hash bytes a writer is about to replace.
function checkLocalCopy(entry, tag, fileName) {
  return withTagLock(entry, tag, async () => {
    // An upload of this file is pending: its release re-checks.
    if (localChangeHolds.has(fileName)) return
    const baseline = entry.baselines.get(tag)
    if (entry.disposed || !baseline?.synced || !baseline.hash) return
    let bytes
    try { bytes = await readFileBytes(fileName) } catch { return }
    const hash = await computeContentHash(bytes)
    if (entry.disposed || entry.baselines.get(tag) !== baseline) return
    const changed = baseline.hash !== hash
    if (changed === entry.localChanged.has(tag)) return
    if (changed) entry.localChanged.add(tag)
    else entry.localChanged.delete(tag)
    notify()
  })
}

// At open, catch local changes made while the session was closed.
// Sequential: one report's bytes in memory at a time.
async function scanLocalCopies(entry) {
  const ws = findWorkspace(entry.workspaceId)
  for (const name of ws?.reports ?? []) {
    if (entry.disposed) return
    const tag = entry.fileTags.get(name)
    if (tag === undefined || !entry.baselines.get(tag)?.hash) continue
    try { await checkLocalCopy(entry, tag, name) } catch {}
  }
}

// Serialize writers of one report's local bytes, so an older fetch can't
// land after a newer one.
function withTagLock(entry, tag, fn) {
  const run = (entry.tagLocks.get(tag) ?? Promise.resolve()).then(() => fn())
  const tail = run.catch(() => {}).finally(() => {
    if (entry.tagLocks.get(tag) === tail) entry.tagLocks.delete(tag)
  })
  entry.tagLocks.set(tag, tail)
  return run
}

function bytesEqual(a, b) {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

// `{ same, hash }`: `same` is null with no readable local copy; falls back
// to comparing decompressed bytes so separately gzipped copies match.
async function compareLocal(fileName, remoteBytes) {
  let local
  try { local = await readFileBytes(fileName) } catch { return { same: null, hash: null } }
  const hash = await computeContentHash(local)
  if (bytesEqual(local, remoteBytes)) return { same: true, hash }
  try {
    const [a, b] = await Promise.all([gunzipBytes(local), gunzipBytes(remoteBytes)])
    return { same: bytesEqual(a, b), hash }
  } catch { return { same: false, hash } }
}

// Overwrite the local copy with cloud copy `got` and pin the baseline.
// Throws on bytes that aren't a recognized report: any member can PUT.
async function writeRemoteBytes(entry, tag, got, stillWanted) {
  let text
  try { text = decodeUtf8(await gunzipBytes(got.content)) }
  catch (err) { throw new Error(`gunzip/decode of "${got.fileName}" failed (likely forged peer payload)`, { cause: err }) }
  if (!stillWanted()) return false
  const result = analyzeContent(text)
  if (!result.recognized) {
    throw new Error(`cloud copy of "${got.fileName}" did not analyze as a recognized report — refusing to overwrite local copy`)
  }
  await saveOwnBytes(entry, got.fileName, got.content)
  if (entry.disposed) return false
  setCount(got.fileName, result.count, result.source)
  setBaseline(entry, tag, got, true, await computeContentHash(got.content))
  savePresenceCache(entry.workspaceId, entry)
  emit(autoDownloadListeners, entry.workspaceId, got.fileName)
  return true
}

// Bring the local copy up to `got`; true when the local bytes changed.
// `keepLocalChanges` records a difference instead of discarding local
// changes the user hasn't resolved.
async function applyRemoteBytes(entry, tag, got, stillWanted, { keepLocalChanges = true } = {}) {
  const { same, hash } = await compareLocal(got.fileName, got.content)
  if (!stillWanted()) return false
  if (same) {
    setBaseline(entry, tag, got, true, hash)
    savePresenceCache(entry.workspaceId, entry)
    return false
  }
  if (keepLocalChanges && same === false && keepsLocalCopy(entry.baselines.get(tag), hash)) {
    setBaseline(entry, tag, got, false)
    savePresenceCache(entry.workspaceId, entry)
    return false
  }
  return await writeRemoteBytes(entry, tag, got, stillWanted)
}

// Discovery: `fetchByTag` each remote tag to learn its name and download
// it. Concurrent calls share in-flight fetches via `entry.inFlight`.
async function ensureRemoteNames(entry) {
  if (!entry.session || entry.disposed) return
  const liveWs = findWorkspace(entry.workspaceId)
  const liveReports = new Set(liveWs?.reports ?? [])
  const liveBundles = new Set(liveWs?.bundles ?? [])
  // So a claimed report whose local bytes vanished is re-downloaded.
  let localReportFiles = new Set()
  try { localReportFiles = new Set(await listFiles()) }
  catch (err) { console.warn(`objstore-presence: listFiles failed during discovery for "${entry.workspaceId}":`, err) }
  if (entry.disposed || !entry.session) return
  const pending = []
  for (const tag of entry.remoteTags) {
    // Skip only items claimed, present locally and (reports) fully
    // baselined; anything else is fetched again so the workspace converges.
    // For bundles, a known local name doubles as the presence check.
    const cachedName = entry.remoteNameByTag.get(tag)
    if (cachedName !== undefined
        && liveReports.has(cachedName)
        && localReportFiles.has(cachedName)
        && hasFullBaseline(entry, tag)) continue
    if (entry.remoteBundleByTag.has(tag)) {
      const integrity = entry.remoteBundleByTag.get(tag)
      if (entry.remoteBundleNameByIntegrity.has(integrity) && liveBundles.has(integrity)) continue
    }
    let p = entry.inFlight.get(tag)
    if (!p) {
      // Broadcasts during the fetch join it, so if it comes back empty or
      // fails while the cloud state moved on (e.g. delete + re-upload),
      // fetch again as part of this chain.
      const startedAt = entry.remoteMeta.get(tag)
      const onlineAt = timesOnline
      const retryIfMoved = () => {
        if (entry.disposed || !entry.remoteTags.has(tag) || entry.remoteMeta.get(tag) === startedAt) return null
        return ensureRemoteNames(entry).then(() => null, () => null)
      }
      p = entry.session.fetchByTag(tag).then(
        async (got) => {
          entry.inFlight.delete(tag)
          if (entry.disposed) return null
          if (!got) return retryIfMoved()
          // A delete during the fetch must not be undone by the download.
          if (!entry.remoteTags.has(tag)) return null
          if (got.kind === 'bundle') {
            entry.remoteBundleByTag.set(tag, got.integrity)
            entry.bundleTags.set(got.integrity, tag)
            if (got.name) entry.remoteBundleNameByIntegrity.set(got.integrity, got.name)
            await maybeAutoDownloadBundle(entry, tag, got.integrity, got.name, got.content)
            return null
          }
          entry.remoteNameByTag.set(tag, got.fileName)
          entry.fileTags.set(got.fileName, tag)
          await maybeAutoDownload(entry, tag, got)
          return null
        },
        () => { entry.inFlight.delete(tag); downloadFailed(entry, onlineAt); return retryIfMoved() },
      )
      entry.inFlight.set(tag, p)
    }
    pending.push(p)
  }
  if (pending.length === 0) return
  await Promise.all(pending)
  if (entry.disposed) return
  savePresenceCache(entry.workspaceId, entry)
  notify()
}

// Land a peer's report: reconcile a claimed copy, attach an unclaimed one
// as is, or download a missing one (only if `analyzeContent` accepts it).
// The tag is re-checked after each await so a racing delete isn't undone.
async function maybeAutoDownload(entry, tag, got) {
  if (entry.disposed || !entry.remoteTags.has(tag)) return
  await withTagLock(entry, tag, async () => {
    await autoDownloadLocked(entry, tag, got)
    // Catch up on a replace whose broadcast was folded into this fetch.
    if (!entry.disposed && entry.remoteTags.has(tag)
        && remoteMovedPast(entry.baselines.get(tag), entry.remoteMeta.get(tag))) {
      maybeApplyRemoteReplace(entry, tag).catch(() => {})
    }
  })
}

async function autoDownloadLocked(entry, tag, got) {
  const fileName = got.fileName
  const bytes = got.content
  if (entry.disposed || !entry.remoteTags.has(tag)) return
  const ws = findWorkspace(entry.workspaceId)
  const claimed = !!(ws && Array.isArray(ws.reports) && ws.reports.includes(fileName))
  let existsLocally
  try {
    const existing = await listFiles()
    if (entry.disposed || !entry.remoteTags.has(tag)) return
    existsLocally = existing.includes(fileName)
  } catch (err) {
    console.warn(`auto-download: listFiles failed before saving "${fileName}":`, err)
    return
  }
  if (existsLocally) {
    if (claimed) {
      await reconcileClaimedCopy(entry, tag, got)
      return
    }
    // Attach (additively) the existing local copy, keeping its bytes.
    if (entry.disposed || !entry.remoteTags.has(tag)) return
    try {
      await addReportToWorkspace(fileName, entry.workspaceId)
    } catch (err) {
      console.warn(`auto-download: attaching local "${fileName}" to workspace "${entry.workspaceId}" failed:`, err)
      return
    }
    if (entry.disposed) return
    // Record how it compares, so the next open needn't fetch it again.
    if (!entry.baselines.has(tag)) {
      const { same, hash } = await compareLocal(fileName, bytes)
      if (entry.disposed) return
      if (same !== null) {
        setBaseline(entry, tag, got, same, hash)
        savePresenceCache(entry.workspaceId, entry)
      }
    }
    emit(autoDownloadListeners, entry.workspaceId, fileName)
    return
  }
  // Not on disk (even if claimed, e.g. evicted): nothing local is
  // clobbered, so download it if it's a recognized report.
  let text
  try { text = decodeUtf8(await gunzipBytes(bytes)) }
  catch (err) {
    console.warn(`auto-download: gunzip/decode of "${fileName}" failed (likely forged peer payload):`, err)
    return
  }
  if (entry.disposed || !entry.remoteTags.has(tag)) return
  const result = analyzeContent(text)
  if (!result.recognized) return
  try {
    await saveOwnBytes(entry, fileName, bytes)
    if (entry.disposed || !entry.remoteTags.has(tag)) return
    setCount(fileName, result.count, result.source)
    // The fetch's own state, not `remoteMeta` (which may have moved on).
    setBaseline(entry, tag, got, true, await computeContentHash(bytes))
    if (!entry.remoteTags.has(tag)) return
    await addReportToWorkspace(fileName, entry.workspaceId)
    savePresenceCache(entry.workspaceId, entry)
  } catch (err) {
    console.warn(`auto-download: persisting "${fileName}" to workspace "${entry.workspaceId}" failed:`, err)
    return
  }
  if (entry.disposed) return
  emit(autoDownloadListeners, entry.workspaceId, fileName)
}

// The workspace claims `got.fileName` and holds it on disk. Not a plain
// skip: a delete + re-upload must still reach existing peers.
async function reconcileClaimedCopy(entry, tag, got) {
  const stillWanted = () => !entry.disposed && entry.remoteTags.has(tag)
  const { same, hash } = await compareLocal(got.fileName, got.content)
  if (!stillWanted() || same === null) return
  const baseline = entry.baselines.get(tag)
  if (same) {
    if (!baselineIs(baseline, got) || baseline.hash !== hash) {
      setBaseline(entry, tag, got, true, hash)
      savePresenceCache(entry.workspaceId, entry)
    }
    return
  }
  if (remoteMovedPast(baseline, got) && !keepsLocalCopy(baseline, hash)) {
    try { await writeRemoteBytes(entry, tag, got, stillWanted) }
    catch (err) { console.warn(`auto-download: ${err.message}`, err) }
    return
  }
  if (!baseline || baseline.incarnation === null || remoteMovedPast(baseline, got)) {
    // No evidence which copy is newer, or both changed: keep local bytes
    // and record the comparison so the user settles it in a re-check.
    setBaseline(entry, tag, got, false)
    savePresenceCache(entry.workspaceId, entry)
    return
  }
  // The baseline is this cloud state and the local copy changed since.
  if (localChangedSince(baseline, hash) && !entry.localChanged.has(tag)) {
    entry.localChanged.add(tag)
    notify()
  }
}

// Apply a replace of a known tag when the cloud moved past the baseline.
// Bundles are content-addressed, so a bundle "replace" is a no-op; this
// never changes workspace membership.
async function maybeApplyRemoteReplace(entry, tag, attempt = 0) {
  if (entry.disposed || !entry.remoteTags.has(tag)) return
  await withTagLock(entry, tag, async () => {
    const stillWanted = () => !entry.disposed && entry.remoteTags.has(tag)
    if (!stillWanted()) return
    const baseline = entry.baselines.get(tag)
    if (baseline?.synced && !remoteMovedPast(baseline, entry.remoteMeta.get(tag))) return
    const onlineAt = timesOnline
    let got
    try { got = await entry.session.fetchByTag(tag) }
    catch (err) {
      downloadFailed(entry, onlineAt)
      console.warn(`replace-refetch: fetchByTag failed for tag in workspace "${entry.workspaceId}":`, err)
      return
    }
    if (!got || !stillWanted()) return
    if (got.kind === 'bundle') return
    entry.remoteNameByTag.set(tag, got.fileName)
    entry.fileTags.set(got.fileName, tag)
    try { await applyRemoteBytes(entry, tag, got, stillWanted) }
    catch (err) {
      console.warn(`replace-refetch: ${err.message}`, err)
      return
    }
    // A newer replace landed meanwhile. Bounded, so a relay advertising a
    // state it never serves can't spin us.
    if (attempt < 2 && stillWanted() && remoteMovedPast(entry.baselines.get(tag), entry.remoteMeta.get(tag))) {
      maybeApplyRemoteReplace(entry, tag, attempt + 1).catch(() => {})
    }
  })
}

// Bundle counterpart of `maybeAutoDownload`. Bundles are content-addressed:
// the sha512 re-hash is the whole trust gate.
async function maybeAutoDownloadBundle(entry, tag, integrity, name, bytes) {
  if (entry.disposed || !entry.remoteTags.has(tag)) return
  let existing
  try { existing = await listBundles() }
  catch (err) {
    console.warn(`auto-download: listBundles failed before saving bundle "${integrity}":`, err)
    return
  }
  if (entry.disposed || !entry.remoteTags.has(tag)) return
  if (existing.some((b) => b.integrity === integrity)) {
    // Already local: attach additively; the local name wins.
    try { await addBundleToWorkspace(integrity, entry.workspaceId) }
    catch (err) {
      console.warn(`auto-download: attach pre-existing bundle failed:`, err)
      return
    }
    if (entry.disposed) return
    const localName = existing.find((b) => b.integrity === integrity)?.name ?? ''
    emit(bundleAutoDownloadListeners, entry.workspaceId, integrity, localName)
    return
  }
  // The name binding doesn't cover the bytes: only the re-hash stops a
  // member uploading bytes under a false integrity.
  const computed = await computeSha512Integrity(bytes)
  if (entry.disposed || !entry.remoteTags.has(tag)) return
  if (computed !== integrity) {
    console.warn(`auto-download: bundle integrity mismatch (claimed ${integrity}, got ${computed}) — refusing to save`)
    return
  }
  const fallbackName = clampBundleName(name || fallbackBundleName(integrity))
  try {
    await saveBundle(fallbackName, bytes)
    if (entry.disposed || !entry.remoteTags.has(tag)) return
    await addBundleToWorkspace(integrity, entry.workspaceId)
  } catch (err) {
    console.warn(`auto-download: persisting bundle "${integrity}" to workspace "${entry.workspaceId}" failed:`, err)
    return
  }
  if (entry.disposed) return
  emit(bundleAutoDownloadListeners, entry.workspaceId, integrity, fallbackName)
}

async function requireConnectedSession(entry) {
  if (entry.ready && !entry.session) await entry.ready
  if (!entry.session) throw new Error(`Objstore session is not connected${formatEntryErr(entry.err)}`)
}

// The open workspace's entry once its session is connected, else throws.
async function connectedEntry(workspaceId) {
  const entry = sessions.get(workspaceId)
  if (!entry) throw new Error(`Workspace ${workspaceId} is not open`)
  await requireConnectedSession(entry)
  return entry
}

function requireKeys(entry) {
  if (!entry.keys) throw new Error('Objstore session keys missing — derivation failed during open')
}

// Try with no precondition, then once more against the conflict's current
// `{ version, incarnation }` (the full token, so a recreated object isn't
// overwritten).
async function retryOnConflict(op) {
  let result = await op(null)
  if (!result.ok && result.reason === 'conflict' && result.current) {
    result = await op(result.current)
  }
  return result
}

// Read-only: `{ content, version, incarnation }` or null. Use
// `downloadFileFromRemote` to land the report with a baseline.
export async function fetchFile(workspaceId, fileName) {
  const entry = await connectedEntry(workspaceId)
  return entry.session.fetch(fileName)
}

// Download, validate, save and attach a report, recording its baseline so
// later replaces are detected. Fires no listener: the caller refreshes.
export async function downloadFileFromRemote(workspaceId, fileName) {
  const entry = await connectedEntry(workspaceId)
  requireKeys(entry)
  const tag = entry.fileTags.get(fileName) ?? await computeResourceTag(entry.keys.tagKey, fileName)
  const outcome = await withTagLock(entry, tag, async () => {
    const got = await entry.session.fetch(fileName)
    if (!got) return { ok: false, reason: 'not found in remote' }
    let text
    try { text = decodeUtf8(await gunzipBytes(got.content)) }
    catch { return { ok: false, reason: 'remote payload is not gzipped UTF-8' } }
    const result = analyzeContent(text)
    if (!result.recognized) return { ok: false, reason: 'remote payload is not a recognized report format' }
    await saveOwnBytes(entry, fileName, got.content)
    setCount(fileName, result.count, result.source)
    if (!entry.disposed) {
      entry.fileTags.set(fileName, tag)
      setBaseline(entry, tag, got, true, await computeContentHash(got.content))
      savePresenceCache(workspaceId, entry)
    }
    return { ok: true }
  })
  if (outcome.ok) await addReportToWorkspace(fileName, workspaceId)
  return outcome
}

// Upload a report (the workspace must be open). Returns the PutResult;
// the server's broadcast then marks it as in remote.
export async function putFile(workspaceId, fileName, content) {
  const entry = await connectedEntry(workspaceId)
  requireKeys(entry)
  const tag = entry.fileTags.get(fileName) ?? await computeResourceTag(entry.keys.tagKey, fileName)
  // Under the tag lock, so a replace-refetch for a peer's concurrent put
  // can't record its baseline before our older one overwrites it.
  return await withTagLock(entry, tag, async () => {
    const result = await retryOnConflict((prev) => entry.session.put({ fileName, content, prev }))
    if (result.ok) {
      try { await recordOwnUpload(entry, fileName, tag, result.meta, content) } catch {}
    }
    return result
  })
}

// Move the baseline to our own put (callers upload the on-disk bytes), so
// our broadcast echo and later reconnects don't re-fetch it. Never writes
// `remoteMeta`: a put result can arrive out of wire order.
async function recordOwnUpload(entry, fileName, tag, meta, content) {
  const hash = await computeContentHash(content)
  if (entry.disposed) return
  entry.fileTags.set(fileName, tag)
  setBaseline(entry, tag, meta, true, hash)
  savePresenceCache(entry.workspaceId, entry)
  // A newer write's broadcast arrived during ours: catch up explicitly.
  if (remoteMovedPast(entry.baselines.get(tag), entry.remoteMeta.get(tag))) {
    maybeApplyRemoteReplace(entry, tag).catch(() => {})
  }
}

// Runs a delete the user confirmed over the workspace's session: one opened for
// it alone if there is none, with sync switched off too. An `openWorkspace`
// meanwhile keeps that open.
async function deleteOverSession(workspaceId, remove) {
  const existing = sessions.get(workspaceId)
  if (!existing || existing.err) openEntry(workspaceId)
  const entry = sessions.get(workspaceId)
  if (!entry) throw new Error(`Workspace ${workspaceId} could not be opened — not in listWorkspaces()?`)
  if (!existing || existing.temporary) entry.temporary = true
  const deletion = (async () => {
    // Not for the inventory: a delete needs none, and none comes with sync off.
    await Promise.race([entry.connected.promise, entry.ready])
    await requireConnectedSession(entry)
    requireKeys(entry)
    return remove(entry)
  })()
  entry.deletes.add(deletion)
  try {
    return await deletion
  } finally {
    entry.deletes.delete(deletion)
    if (entry.temporary && entry.deletes.size === 0 && !entry.disposed) closeWorkspace(workspaceId)
  }
}

// Delete a report's remote copy, opening a temporary session if needed.
// The local cache is dropped before the broadcast arrives, so a racing
// discovery fetch can't restore the file.
export function deleteFromRemote(workspaceId, fileName) {
  return deleteOverSession(workspaceId, async (entry) => {
    if (!entry.fileTags.has(fileName)) {
      entry.fileTags.set(fileName, await computeResourceTag(entry.keys.tagKey, fileName))
    }
    const tag = entry.fileTags.get(fileName)
    // Queue behind any automatic write in progress, so it can't save the
    // report again after the caller's local delete.
    return await withTagLock(entry, tag, async () => {
      const result = await retryOnConflict((prev) => entry.session.delete(fileName, prev))
      if (result.ok) {
        entry.remoteTags.delete(tag)
        entry.remoteNameByTag.delete(tag)
        entry.remoteMeta.delete(tag)
        // Unlike a peer's delete, ours drops the baseline: the report is
        // leaving this workspace.
        entry.baselines.delete(tag)
        dropFromPresenceCache(workspaceId, tag)
        notify()
      }
      return result
    })
  })
}

// Upload a local bundle (the workspace must be open), with its local name
// so peers see the same label.
export async function putBundleToRemote(workspaceId, integrity) {
  const entry = await connectedEntry(workspaceId)
  const content = await readBundle(integrity)
  const meta = await listBundles()
  const found = meta.find((b) => b.integrity === integrity)
  const name = found?.name ?? fallbackBundleName(integrity)
  return await retryOnConflict((prev) => entry.session.putBundle({ integrity, name, content, prev }))
}

// Download and save a bundle. Returns `{ ok: true, integrity, name }` or
// `{ ok: false, reason }`.
export async function fetchBundleFromRemote(workspaceId, integrity) {
  const entry = await connectedEntry(workspaceId)
  const result = await entry.session.fetchBundle(integrity)
  if (!result) return { ok: false, reason: 'not-found' }
  // Decryption binds the name, not the bytes: only this re-hash stops a
  // member serving arbitrary bytes under the requested integrity.
  const computed = await computeSha512Integrity(result.content)
  if (computed !== integrity) {
    return { ok: false, reason: 'integrity-mismatch' }
  }
  const name = clampBundleName(result.name || fallbackBundleName(integrity))
  await saveBundle(name, result.content)
  emit(bundleAutoDownloadListeners, workspaceId, integrity, name)
  return { ok: true, integrity, name }
}

// Bundle counterpart of `deleteFromRemote`. Tags are per workspace, so
// other workspaces' uploads of the same integrity are untouched.
export function deleteBundleFromRemote(workspaceId, integrity) {
  return deleteOverSession(workspaceId, async (entry) => {
    if (!entry.bundleTags.has(integrity)) {
      entry.bundleTags.set(integrity, await computeBundleResourceTag(entry.keys.tagKey, integrity))
    }
    const tag = entry.bundleTags.get(integrity)
    const result = await retryOnConflict((prev) => entry.session.deleteBundle(integrity, prev))
    if (result.ok) {
      entry.remoteTags.delete(tag)
      entry.remoteBundleByTag.delete(tag)
      dropFromPresenceCache(workspaceId, tag)
      notify()
    }
    return result
  })
}

// ── Objstore recovery ──────────────────────────────────────────────
// Re-checks each object in a fresh DB listing: restores lost bytes from a
// matching local copy and reconciles differing reports.
export async function recheckRemoteStorage(workspaceId, { onList, onItem } = {}) {
  const entry = await connectedEntry(workspaceId)
  requireKeys(entry)
  const tagKey = entry.keys.tagKey

  // Observe deletes before re-listing (same ordered socket), so nothing
  // deleted during the recheck is re-uploaded. Not gated on `remoteTags`,
  // which can lag the fresh listing.
  const deletedDuringRecheck = new Set()
  const offDeleted = entry.session.onDeleted((ev) => { deletedDuringRecheck.add(ev.resourceTag) })
  try {
    const remote = await freshRemoteListing(entry, workspaceId)

    // Match rows to local copies by tag: the fetch may be what's failing.
    const localReports = await safeListFiles()
    const localBundles = await safeListBundles()
    const reportTagToName = new Map()
    for (const name of localReports) reportTagToName.set(await computeResourceTag(tagKey, name), name)
    const bundleTagToIntegrity = new Map()
    for (const b of localBundles) bundleTagToIntegrity.set(await computeBundleResourceTag(tagKey, b.integrity), b.integrity)

    const rows = remote.map((r) => {
      const reportName = reportTagToName.get(r.resourceTag)
      const bundleIntegrity = bundleTagToIntegrity.get(r.resourceTag)
      return {
        resourceTag: r.resourceTag,
        kind: classifyKind(entry, r.resourceTag, reportName, bundleIntegrity),
        label: pendingLabel(entry, r.resourceTag, reportName, bundleIntegrity),
        contentLength: r.contentLength,
        reportName,         // defined only when a local report matches
        bundleIntegrity,    // defined only when a local bundle matches
        // Lets the dialog offer to download a healthy remote-only object.
        identifier: reportName ?? bundleIntegrity,
        status: 'checking',
      }
    })
    if (typeof onList === 'function') { try { onList(rows.map(publicRecoveryRow)) } catch {} }

    const counts = { good: 0, updated: 0, uploaded: 0, differs: 0, reuploaded: 0, failed: 0, 'check-failed': 0, missing: 0 }
    for (const row of rows) {
      row.status = await classifyAndRecover(entry, workspaceId, row, deletedDuringRecheck)
      counts[row.status] += 1
      if (typeof onItem === 'function') { try { onItem(publicRecoveryRow(row)) } catch {} }
    }
    return { items: rows.map(publicRecoveryRow), counts }
  } finally {
    offDeleted()
  }
}

// A DB-backed listing from a fresh subscribe ack, falling back to the
// session's cached `list()`. Returns `[{ resourceTag, contentLength }]`.
async function freshRemoteListing(entry, workspaceId) {
  try {
    const sub = triageSync.ensureSubscription(workspaceId)
    if (sub) {
      const raw = await withTimeout(sub.resources, 10_000)
      if (Array.isArray(raw)) return parseRemoteResources(raw)
    }
  } catch (err) {
    console.warn(`objstore-recovery: fresh DB listing for ${workspaceId} failed; using cached inventory:`, err)
  }
  try {
    return (await entry.session.list()).map((i) => ({ resourceTag: i.resourceTag, contentLength: i.contentLength }))
  } catch { return [] }
}

// Keep the fields recovery uses; malformed rows are dropped, not fatal.
function parseRemoteResources(raw) {
  const out = []
  for (const r of raw) {
    if (!r || typeof r !== 'object') continue
    if (typeof r.resourceTag !== 'string') continue
    out.push({
      resourceTag: r.resourceTag,
      contentLength: Number.isSafeInteger(r.contentLength) ? r.contentLength : null,
    })
  }
  return out
}

// Re-fetch one object; repair it from a matching local copy if its bytes
// are gone. Sets `row.detail` on 'failed' / 'check-failed'.
async function classifyAndRecover(entry, workspaceId, row, deletedDuringRecheck) {
  // null means the bytes are authoritatively gone; a throw only means we
  // couldn't verify, which must not trigger a re-upload.
  let got
  try { got = await entry.session.fetchByTag(row.resourceTag) }
  catch (err) {
    row.detail = `verification fetch failed: ${err?.message ?? String(err)}`
    return 'check-failed'
  }
  if (got) {
    if (got.kind === 'report') {
      row.kind = 'report'; row.label = got.fileName; row.identifier = got.fileName
      return await reconcileRecheckedReport(entry, workspaceId, row, got, deletedDuringRecheck)
    }
    row.kind = 'bundle'; row.label = got.name ?? row.label; row.bundleIntegrity = got.integrity; row.identifier = got.integrity
    return 'good'
  }
  if (deletedDuringRecheck.has(row.resourceTag)) return 'missing'
  if (row.reportName !== undefined) return await recoverReport(workspaceId, row, deletedDuringRecheck)
  if (row.bundleIntegrity !== undefined) return await recoverBundle(workspaceId, row, deletedDuringRecheck)
  return 'missing'
}

// A healthy cloud copy of a report the workspace claims: act only on
// evidence of which copy is newer, else report 'differs' for the user.
async function reconcileRecheckedReport(entry, workspaceId, row, fetched, deletedDuringRecheck) {
  const ws = findWorkspace(workspaceId)
  if (!ws || !Array.isArray(ws.reports) || !ws.reports.includes(fetched.fileName)) return 'good'
  const tag = row.resourceTag
  const stillWanted = () => !entry.disposed && !deletedDuringRecheck.has(tag)
  return await withTagLock(entry, tag, async () => {
    // A writer may have moved past our pre-lock fetch; judge the current copy.
    let got = fetched
    if (olderThanKnown(entry, tag, got)) {
      let fresh
      try { fresh = await entry.session.fetchByTag(tag) }
      catch (err) {
        row.detail = `verification fetch failed: ${err?.message ?? String(err)}`
        return 'check-failed'
      }
      if (!fresh || !stillWanted()) return 'missing'
      if (fresh.kind !== 'report') return 'good'
      got = fresh
    }
    const { same, hash } = await compareLocal(got.fileName, got.content)
    if (!stillWanted()) return 'missing'
    const baseline = entry.baselines.get(tag)
    if (same) {
      if (!baselineIs(baseline, got) || baseline.hash !== hash) {
        setBaseline(entry, tag, got, true, hash)
        savePresenceCache(workspaceId, entry)
      }
      return 'good'
    }
    if (same === false && baselineIs(baseline, got)) {
      // Ours changed since the cloud copy we last synced: upload it.
      const r = await uploadLocalCopy(entry, tag, got.fileName, got, stillWanted)
      row.detail = r.detail
      return r.status
    }
    if (same === null || (remoteMovedPast(baseline, got) && !keepsLocalCopy(baseline, hash))) {
      // No local copy, or only the cloud moved on: take the cloud copy.
      try {
        return (await writeRemoteBytes(entry, tag, got, stillWanted)) ? 'updated' : 'missing'
      } catch (err) {
        row.detail = `updating your copy failed: ${err?.message ?? String(err)}`
        console.warn(`objstore-recovery: updating the local copy of "${got.fileName}" failed:`, err)
        return 'failed'
      }
    }
    // No evidence which is newer. "Upload mine" uploads over exactly the
    // compared state.
    setBaseline(entry, tag, got, false)
    savePresenceCache(workspaceId, entry)
    row.compared = { version: got.version, incarnation: got.incarnation }
    return 'differs'
  })
}

// Same incarnation, lower version than the baseline or latest broadcast.
// Across incarnations no check is needed: the delete observer catches it.
function olderThanKnown(entry, tag, got) {
  return [entry.baselines.get(tag), entry.remoteMeta.get(tag)]
    .some((known) => known && known.incarnation === got.incarnation && known.version > got.version)
}

// Upload the local copy conditional on the cloud still being at `prev`.
// Returns `{ status: 'uploaded' | 'failed' | 'missing', detail? }`.
async function uploadLocalCopy(entry, tag, fileName, prev, stillWanted) {
  try {
    const bytes = await readFileBytes(fileName)
    if (!stillWanted()) return { status: 'missing' }
    const r = await entry.session.put({ fileName, content: bytes, prev: { version: prev.version, incarnation: prev.incarnation } })
    if (r.ok) {
      // Baseline only, as in `recordOwnUpload`.
      setBaseline(entry, tag, r.meta, true, await computeContentHash(bytes))
      savePresenceCache(entry.workspaceId, entry)
      return { status: 'uploaded' }
    }
    return {
      status: 'failed',
      detail: r.reason === 'conflict'
        ? 'the cloud copy changed since it was compared — re-check again'
        : `upload rejected: ${r.reason ?? 'unknown'}`,
    }
  } catch (err) {
    console.warn(`objstore-recovery: uploading the local copy of "${fileName}" failed:`, err)
    return { status: 'failed', detail: `upload error: ${err?.message ?? String(err)}` }
  }
}

// Settle a 'differs' row: keep 'cloud' replaces the local copy; keep
// 'local' uploads it conditional on the `compared` cloud state.
export async function resolveReportDifference(workspaceId, fileName, keep, compared) {
  if (keep !== 'cloud' && keep !== 'local') throw new TypeError(`resolveReportDifference: keep must be 'cloud' or 'local', got ${String(keep)}`)
  if (keep === 'local' && (!compared || !Number.isSafeInteger(compared.version) || typeof compared.incarnation !== 'string')) {
    throw new TypeError('resolveReportDifference: keeping the local copy needs the compared cloud state ({ version, incarnation })')
  }
  const entry = await connectedEntry(workspaceId)
  requireKeys(entry)
  const tag = entry.fileTags.get(fileName) ?? await computeResourceTag(entry.keys.tagKey, fileName)
  const stillWanted = () => !entry.disposed
  return await withTagLock(entry, tag, async () => {
    if (keep === 'local') return await uploadLocalCopy(entry, tag, fileName, compared, stillWanted)
    try {
      const got = await entry.session.fetch(fileName)
      if (!got) return { status: 'missing', detail: 'the report is no longer in the cloud' }
      const remote = { fileName, content: got.content, version: got.version, incarnation: got.incarnation }
      return { status: (await applyRemoteBytes(entry, tag, remote, stillWanted, { keepLocalChanges: false })) ? 'updated' : 'good' }
    } catch (err) {
      console.warn(`objstore-recovery: replacing the local copy of "${fileName}" with the cloud copy failed:`, err)
      return { status: 'failed', detail: `updating your copy failed: ${err?.message ?? String(err)}` }
    }
  })
}

// Re-upload a held report whose remote bytes are gone, only if its wire
// length matches the row: with the bytes gone (and a random nonce) that's
// the only same-content signal. Unknown length fails closed.
async function recoverReport(workspaceId, row, deletedDuringRecheck) {
  let bytes
  try { bytes = await readFileBytes(row.reportName) }
  catch { return 'missing' }  // local bytes gone too
  if (row.contentLength == null || objstorePayloadWireLength(row.reportName, bytes.length) !== row.contentLength) {
    return 'missing'
  }
  // A delete may have landed during the awaits above. An upload failure
  // below is a retryable 'failed', not 'missing'.
  if (deletedDuringRecheck.has(row.resourceTag)) return 'missing'
  try {
    const r = await putFile(workspaceId, row.reportName, bytes)
    if (r && r.ok) return 'reuploaded'
    row.detail = `re-upload rejected: ${r?.reason ?? 'unknown'}`
    return 'failed'
  } catch (err) {
    row.detail = `re-upload error: ${err?.message ?? String(err)}`
    console.warn(`objstore-recovery: re-upload of "${row.reportName}" failed:`, err)
    return 'failed'
  }
}

// Bundles are content-addressed, so a local copy with this integrity is
// the match. Probe first so "no local copy" stays 'missing'.
async function recoverBundle(workspaceId, row, deletedDuringRecheck) {
  try { await readBundle(row.bundleIntegrity) }
  catch { return 'missing' }
  if (deletedDuringRecheck.has(row.resourceTag)) return 'missing'
  try {
    const r = await putBundleToRemote(workspaceId, row.bundleIntegrity)
    if (r && r.ok) return 'reuploaded'
    row.detail = `re-upload rejected: ${r?.reason ?? 'unknown'}`
    return 'failed'
  } catch (err) {
    row.detail = `re-upload error: ${err?.message ?? String(err)}`
    console.warn(`objstore-recovery: bundle re-upload of "${row.bundleIntegrity}" failed:`, err)
    return 'failed'
  }
}

// Best-effort until a successful fetch corrects it.
function classifyKind(entry, tag, reportName, bundleIntegrity) {
  if (reportName !== undefined) return 'report'
  if (bundleIntegrity !== undefined) return 'bundle'
  if (entry.remoteBundleByTag.has(tag)) return 'bundle'
  if (entry.remoteNameByTag.has(tag)) return 'report'
  return 'unknown'
}

function pendingLabel(entry, tag, reportName, bundleIntegrity) {
  if (reportName !== undefined) return reportName
  if (bundleIntegrity !== undefined) return entry.remoteBundleNameByIntegrity.get(bundleIntegrity) ?? bundleIntegrity
  const cachedName = entry.remoteNameByTag.get(tag)
  if (cachedName !== undefined) return cachedName
  const cachedIntegrity = entry.remoteBundleByTag.get(tag)
  if (cachedIntegrity !== undefined) return entry.remoteBundleNameByIntegrity.get(cachedIntegrity) ?? cachedIntegrity
  return `${tag.slice(0, 10)}…`
}

// Strip the internal match fields from a row.
function publicRecoveryRow(row) {
  const out = { resourceTag: row.resourceTag, kind: row.kind, label: row.label, status: row.status, identifier: row.identifier, detail: row.detail }
  if (row.compared) out.compared = row.compared
  return out
}

function withTimeout(promise, ms) {
  let timer
  const p = Promise.resolve(promise)
  // A late rejection after the timeout won must not go unhandled.
  p.catch(() => {})
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`objstore-recovery: timed out after ${ms}ms`)), ms)
  })
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer))
}

async function safeListFiles() {
  try { return await listFiles() }
  catch (err) { console.warn('objstore-recovery: listFiles failed; treating as no local reports:', err); return [] }
}
async function safeListBundles() {
  try { return await listBundles() }
  catch (err) { console.warn('objstore-recovery: listBundles failed; treating as no local bundles:', err); return [] }
}

// Test-only access to session state and the local-change debounce clock.
export const __test__ = { getEntry: (workspaceId) => sessions.get(workspaceId), localChangeTimer }
