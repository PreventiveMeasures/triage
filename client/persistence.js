// Storage persistence and quota probes. A best-effort bucket can be evicted
// whole under disk pressure (or by Safari's 7-day ITP cleanup); persist()
// exempts it. Chromium grants silently by engagement, Firefox prompts, Safari
// ties it to install state. When to ask is the UI's call.

// Each method is still feature-checked: engines expose different subsets.
function isStorageManagerSupported() {
  return typeof navigator !== 'undefined' && typeof navigator.storage === 'object' && navigator.storage !== null
}

// True only on a confirmed grant. Safe to repeat: a later Chromium grant is
// picked up by asking again.
export async function requestPersistentStorage() {
  if (!isStorageManagerSupported() || typeof navigator.storage.persist !== 'function') return false
  try {
    return await navigator.storage.persist() === true
  } catch {
    return false
  }
}

// `{ supported, persisted, usage, quota }`; null means unknown, not no / zero.
// Usage and quota are estimates in bytes.
export async function getStorageInfo() {
  const info = { supported: isStorageManagerSupported(), persisted: null, usage: null, quota: null }
  if (!info.supported) return info
  if (typeof navigator.storage.persisted === 'function') {
    try { info.persisted = await navigator.storage.persisted() } catch {}
  }
  if (typeof navigator.storage.estimate === 'function') {
    try {
      const est = await navigator.storage.estimate()
      if (typeof est?.usage === 'number') info.usage = est.usage
      if (typeof est?.quota === 'number') info.quota = est.quota
    } catch {}
  }
  return info
}
