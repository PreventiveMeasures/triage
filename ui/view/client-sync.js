// Lazy loader for the sync surface (`ui/client-sync.js`), loaded on online intent only,
// never at boot. Boot-time wiring only queues, drained into the real module once it
// loads; until then the UI reads "sync is off".

import { getSecureItem, readCachedServerInfo, state } from '#client/index.js'
import { applyDefaultSyncHost } from '#client/sync-host.js'
import { loadPresenceCache } from '../../client/sync/presence-cache.js'
import { isAppUpdated, lazyEntry } from './lazy-entry.js'

const entry = lazyEntry('./client-sync.js')

let realModule = null
let loadPromise = null

// Before hydration this reads "wants sync": at worst one unwanted chunk load,
// which the sidebar can switch off.
function userWantsSync() {
  try { return getSecureItem('deepview.sync.userEnabled') !== '0' }
  catch { return true }
}

// Only the active e2e surface may load or use e2e sync. In a combined
// deployment the cached advertisement permits both protocols, so the current
// in-memory mode must also gate loadSync and every data-method wrapper.
let syncForceDisabled = false

// Runtime hard-disable used while transitioning away from the e2e surface.
export function setSyncForceDisabled(disabled) { syncForceDisabled = Boolean(disabled) }

function syncBlockedByMode() {
  if (syncForceDisabled || state.serverMode !== 'e2e') return true
  try { return readCachedServerInfo()?.mode === 'managed' }
  catch { return false }
}

export function loadSync() {
  if (loadPromise) return loadPromise
  if (syncBlockedByMode() && !realModule) return Promise.resolve(null)
  loadPromise = (async () => {
    try {
      const mod = await entry.load()
      // From the main bundle: installed from the chunk, its duplicated `client/triage.js`
      // would get the notifier and no change would fan out.
      applyDefaultSyncHost(mod)
      realModule = mod
      drainPending()
      return mod
    } catch (err) {
      // Pinned to a rejection only where the app was updated: a transient failure retries on the next call.
      if (!isAppUpdated(err)) loadPromise = null
      throw err
    }
  })()
  return loadPromise
}

const pendingApplies = []

function deferApply(apply) {
  if (realModule) apply(realModule)
  else pendingApplies.push(apply)
}

function drainPending() {
  const applies = pendingApplies.splice(0)
  for (const apply of applies) {
    try { apply(realModule) } catch (err) { console.warn('client-sync: deferred apply failed:', err) }
  }
}

// Subscriptions queue without loading: no events while sync is off. The
// unsubscriber cancels a queued one, or unsubscribes a live one.
const subscription = (method, of = (mod) => mod) => (cb) => {
  let cancelled = false
  let unsub = null
  deferApply((mod) => { if (!cancelled) unsub = of(mod)[method](cb) })
  return () => {
    cancelled = true
    unsub?.()
  }
}
const triageSubscription = (method) => subscription(method, (mod) => mod.triageSync)
export const onAutoDownloaded = subscription('onAutoDownloaded')
export const onBundleAutoDownloaded = subscription('onBundleAutoDownloaded')
export const onChange = subscription('onChange')

// `none` ("no remote") until the module lands; templates re-check every render.
const remoteRead = (method, none) => (...args) => realModule ? realModule[method](...args) : none
export const isInRemote = remoteRead('isInRemote', false)
export const isBundleInRemote = remoteRead('isBundleInRemote', false)
export const remoteCount = remoteRead('remoteCount', 0)
export const differingReports = remoteRead('differingReports', [])

// Also the persisted presence cache: the live answer is false for a workspace whose
// session isn't open, and leaving it out of a delete's fan-out resurrects the file on
// its next open.
const isCached = (workspaceId, field, value) => Object.values(loadPresenceCache(workspaceId)?.[field] ?? {}).includes(value)
export const isInRemoteOrCached = (workspaceId, fileName) =>
  isInRemote(workspaceId, fileName) || isCached(workspaceId, 'names', fileName)
export const isBundleInRemoteOrCached = (workspaceId, integrity) =>
  isBundleInRemote(workspaceId, integrity) || isCached(workspaceId, 'bundles', integrity)

// The module's single-slot setters, queued without loading; the last call wins.
function deferredSetter(method) {
  let pending = null
  return (fn) => {
    if (realModule) { realModule[method](fn); return }
    pending = fn
    deferApply((m) => { if (pending === fn) m[method](fn) })
  }
}
export const setRedraw = deferredSetter('setRedraw')
export const setAuthenticationResolver = deferredSetter('setAuthenticationResolver')
export const setHydrationConflictResolver = deferredSetter('setHydrationConflictResolver')

async function callIf(allowed, method, args) {
  if (!allowed()) return undefined
  const mod = await loadSync()
  if (!mod || !allowed()) return undefined
  return mod[method](...args)
}

// Explicit remote actions load sync when it's wanted, and no-op when the user opted out.
const callIfWanted = (method, args) => callIf(() => !syncBlockedByMode() && triageSync.isEnabled(), method, args)

// Deletes go through with sync switched off too, once it has loaded: skipped, the
// file would come back when it is switched on. Prompts ask this for what they say.
export const canDeleteFromRemote = () => !syncBlockedByMode() && (realModule !== null || userWantsSync())

export function downloadFileFromRemote(...args) { return callIfWanted('downloadFileFromRemote', args) }
export function fetchBundleFromRemote(...args) { return callIfWanted('fetchBundleFromRemote', args) }
export function putFile(...args) { return callIfWanted('putFile', args) }
// Resolves to the release function (undefined while sync isn't wanted).
export function holdLocalChangeChecks(...args) { return callIfWanted('holdLocalChangeChecks', args) }
export function putBundleToRemote(...args) { return callIfWanted('putBundleToRemote', args) }
export function deleteFromRemote(...args) { return callIf(canDeleteFromRemote, 'deleteFromRemote', args) }
export function deleteBundleFromRemote(...args) { return callIf(canDeleteFromRemote, 'deleteBundleFromRemote', args) }
export function openWorkspace(...args) { return callIfWanted('openWorkspace', args) }
// Teardown must still run after a switch to managed; it never loads sync, and has
// nothing to do where it didn't load.
export async function closeWorkspace(...args) {
  const mod = realModule ?? await loadPromise?.catch(() => null)
  return mod?.closeWorkspace(...args)
}
export function recheckRemoteStorage(...args) { return callIfWanted('recheckRemoteStorage', args) }
export function resolveReportDifference(...args) { return callIfWanted('resolveReportDifference', args) }

// Calls queue without loading: silent no-ops if sync never loads, replayed in order if it does.
function deferCall(method, args) {
  if (realModule) return realModule.triageSync[method](...args)
  deferApply((m) => { m.triageSync[method](...args) })
}

export const triageSync = {
  get status() { return realModule ? realModule.triageSync.status : 'off' },
  get openSessions() { return realModule ? realModule.triageSync.openSessions : [] },
  get persistenceDegraded() { return realModule ? realModule.triageSync.persistenceDegraded : false },
  get proxyAuthRequired() { return realModule ? realModule.triageSync.proxyAuthRequired : false },

  // `false` first closes every presence session so the socket actually drops (ingest.js
  // keeps presence open across workspace switches). Never loaded, it queues, so the
  // persisted flag still flips to '0' on a later load.
  setEnabled(value) {
    if (value === true) {
      if (syncBlockedByMode()) return Promise.resolve(null)
      return loadSync().then((m) => {
        m.triageSync.setEnabled(true)
        // Without a live presence session nothing would refresh `isInRemote` until a
        // navigation: open one for each workspace open by now.
        for (const { workspaceId } of m.triageSync.openSessions) {
          try { m.openWorkspace(workspaceId) } catch (err) {
            console.warn(`client-sync: openWorkspace(${workspaceId}) failed during re-enable:`, err)
          }
        }
        return null
      }).catch((err) => {
        console.warn('client-sync: setEnabled load failed:', err)
        return null
      })
    }
    if (realModule) {
      // `openWorkspaceIds()` is a fresh array; closeWorkspace mutates the map.
      for (const id of realModule.openWorkspaceIds()) {
        try { realModule.closeWorkspace(id) } catch (err) {
          console.warn(`client-sync: closeWorkspace(${id}) failed during disable:`, err)
        }
      }
      realModule.triageSync.setEnabled(false)
      return
    }
    deferCall('setEnabled', [value])
  },
  isEnabled() {
    if (realModule) return realModule.triageSync.isEnabled()
    // The persisted flag, so the chunk isn't loaded for a user who opted out.
    return userWantsSync()
  },

  openSession(id) { deferCall('openSession', [id]) },
  closeSession(id) { deferCall('closeSession', [id]) },
  refreshSession(id) { deferCall('refreshSession', [id]) },
  dismissError(id) { deferCall('dismissError', [id]) },
  setForcedOff(v) { deferCall('setForcedOff', [v]) },
  setProtocolLocked(v) { deferCall('setProtocolLocked', [v]) },
  setServerUrl(url) { deferCall('setServerUrl', [url]) },
  getServerUrl() { return realModule ? realModule.triageSync.getServerUrl() : null },
  notify() { deferCall('notify', []) },

  onStatusChange: triageSubscription('onStatusChange'),
  onServerInfo: triageSubscription('onServerInfo'),
  onPersistenceDegraded: triageSubscription('onPersistenceDegraded'),
  onProxyAuthRequired: triageSubscription('onProxyAuthRequired'),
}
