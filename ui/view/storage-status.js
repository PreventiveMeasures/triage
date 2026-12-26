// The sidebar's storage-at-risk warning, only with local data in a bucket
// confirmed best-effort. Persistence is asked once a session once there is data
// (Firefox prompts); a click asks again under a gesture, which Chromium may grant.
import { getStorageInfo, hasAnyBundles, isManagedUiMode, listFiles, onBundleMutated, onFileMutated, requestPersistentStorage } from '#client/index.js'
import { ensureClientMode } from './sidebar.js'
import { openStoragePersistDialog } from './lazy-dialogs.js'

let button = null
// The getStorageInfo snapshot painted; null until the first refresh.
let info = null
// False until the first refresh, so the banner can't flash on an empty profile.
let hasLocalData = false
let autoRequested = false
// A trailing debounce: renderSidebar fires on every mutation burst.
let refreshTimer = 0

// Which grant model this browser follows: "AppleWebKit and not Blink" is every
// iOS browser and Safari (ITP); Blink tokens are slash-anchored where a WebKit
// sibling shares the prefix (EdgiOS vs Edg/). Only desktop Firefox prompts.
export function persistGrantFlavor() {
  const ua = navigator.userAgent
  if (/AppleWebKit/u.test(ua) && !/Chrome\/|Chromium|Edg\/|OPR\/|Android/u.test(ua)) return 'webkit'
  if (/Firefox\//u.test(ua)) return 'firefox'
  return 'chromium'
}

function isItpGoverned() {
  return persistGrantFlavor() === 'webkit'
}

// navigator.storage.estimate() is fuzzed already: one decimal is plenty.
function formatStorageSize(n) {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)} kB`
  return `${n} B`
}

function paint() {
  if (!button) return
  if (isManagedUiMode() || !info || info.persisted !== false || !hasLocalData) {
    button.hidden = true
    return
  }
  button.hidden = false
  const usageDetail = info.usage === null || info.quota === null
    ? ''
    : ` Using ${formatStorageSize(info.usage)} of ${formatStorageSize(info.quota)}.`
  button.querySelector('.storage-label').textContent = 'Storage at risk'
  button.dataset.tooltip = 'Reports, bundles and triage are in best-effort storage — the browser may delete them all under disk pressure or after long inactivity. '
    + (isItpGoverned()
      ? 'Click for how to protect them (on Safari and iOS browsers this needs the app installed to the Home Screen or Dock).'
      : 'Click to request persistent storage — if the browser declines, instructions for enabling it follow.')
    + usageDetail
}

// Chromium's denial is silent, so the log says why. It ranks site importance by
// registerable domain or IP literal, so persist() is never granted on plain
// `localhost` (127.0.0.1 can pass).
function logRequestOutcome(granted, viaGesture) {
  const suffix = viaGesture ? ' (user gesture)' : ''
  if (granted) {
    console.info(`storage: persistent-storage request granted${suffix}`)
    return
  }
  const localhostNote = !isItpGoverned() && location.hostname === 'localhost'
    ? ' Note: plain localhost can NEVER pass — Chromium keys site importance by registerable domain (IP literals excepted) and localhost has none; for local testing use 127.0.0.1 instead.'
    : ''
  console.info(
    `storage: persistent-storage request not granted${suffix} — `
    + (isItpGoverned()
      ? 'Safari ties persistence to install state; add the app to the Home Screen / Dock.'
      : 'Chromium-based browsers never prompt and silently deny origins they don\'t consider important; installing the app, bookmarking it, allowing notifications, or regular use flips the heuristic (re-evaluated on every request). Firefox shows a prompt instead.')
    + localhostNote,
  )
}

async function refreshStorageStatus() {
  await ensureClientMode()
  if (!button || isManagedUiMode()) { paint(); return }
  // Both halves together, so the banner can't pair stale ones. A failed
  // enumeration reads as no data: a warning-only surface fails quiet.
  const [nextInfo, nextHasData] = await Promise.all([
    getStorageInfo(),
    (async () => {
      try { return (await listFiles()).length > 0 || await hasAnyBundles() } catch { return false }
    })(),
  ])
  info = nextInfo
  hasLocalData = nextHasData
  paint()
}

export function scheduleStorageStatusRefresh() {
  if (!button || refreshTimer) return
  refreshTimer = setTimeout(() => {
    refreshTimer = 0
    void refreshStorageStatus()
  }, 1000)
}

// Re-checked after the await, so a save burst can't ask twice; a failed
// enumeration (no data) doesn't burn the one auto-request.
async function maybeAutoRequest() {
  if (autoRequested) return
  await refreshStorageStatus()
  if (isManagedUiMode() || info?.persisted !== false || !hasLocalData || autoRequested) return
  autoRequested = true
  const granted = await requestPersistentStorage()
  // Logged either way, for debugging "reports vanished".
  logRequestOutcome(granted, false)
  await refreshStorageStatus()
}

async function onClick() {
  if (info?.persisted === false) {
    autoRequested = true // a manual ask supersedes the auto one
    const granted = await requestPersistentStorage()
    logRequestOutcome(granted, true)
    // A click that visibly does nothing reads as a bug: show the instructions.
    if (!granted) await openStoragePersistDialog()
  }
  await refreshStorageStatus()
}

export function initStorageStatus(el) {
  button = el
  if (!button) return
  button.addEventListener('click', () => { void onClick() })
  // A save may be the first data, so the moment for the auto-request.
  const onMutated = (_id, kind) => {
    scheduleStorageStatusRefresh()
    if (kind === 'save') void maybeAutoRequest()
  }
  onFileMutated(onMutated)
  onBundleMutated(onMutated)
  void maybeAutoRequest()
}
