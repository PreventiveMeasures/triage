// localStorage keys holding user metadata or secrets, sealed under the passkey
// vault when enabled. Reads are synchronous from a cache hydrated after unlock;
// writes update the cache, then persist asynchronously.

import { decodeUtf8, encodeUtf8 } from '../common/utf8.js'
import { hasEnvelopeMagic, openEnvelope, sealEnvelope } from './passkey-crypto.ts'
import { getCurrentIdentityTag, getSessionKey, isEncryptionEnabled, isWipingInThisTab, onVaultStateChange } from './passkey-vault.js'

export const SECURE_KEYS = Object.freeze([
  'deepview.workspaces',
  'deepview.sync.sessions',
  'deepview.sync.userEnabled',
  'deepview.sync.password',
  'deepview.repoUrls',
  'deepview.fileCounts',
  'deepview.workspaceApp',
  'deepview.lastFile',
  'deepview.scan.access',
])

const cache = new Map()
let hydratedOnce = false
// Per-key FIFO of persists, so seals finishing out of order can't leave an
// older value on disk than the last write.
const writeChain = new Map()

// Values of in-flight writes: a hydrate must not replace them with the
// still-stale disk value.
const pendingValues = new Map()

// Fired after `hydrate()` has refreshed the cache, unlike a raw `storage`
// event (hydrate is async).
const afterHydrateListeners = new Set()
// A subscriber arriving after a hydrate gets a one-shot catch-up call, on a
// microtask so an immediate unsubscribe still prevents it.
export function onAfterHydrate(cb) {
  // Wrapped, so subscribing one `cb` twice yields two independent subscriptions.
  const wrapped = () => cb()
  afterHydrateListeners.add(wrapped)
  if (hydratedOnce) {
    queueMicrotask(() => {
      if (!afterHydrateListeners.has(wrapped)) return
      try { wrapped() } catch (err) { console.warn('secure-storage after-hydrate listener:', err) }
    })
  }
  return () => afterHydrateListeners.delete(wrapped)
}
function fireAfterHydrate() {
  for (const cb of afterHydrateListeners) {
    try { cb() } catch (err) { console.warn('secure-storage after-hydrate listener:', err) }
  }
}

// Binds an envelope to its key and to the vault identity, so it can't be
// swapped between keys or restored into another vault sharing the content key.
function aadFor(key) {
  const tag = getCurrentIdentityTag() ?? ''
  return encodeUtf8(`deepview.secure.v1|${tag}|${key}`)
}

// The envelope bytes, or null for plaintext (anything that isn't base64
// decoding to the envelope magic).
function tryDecodeEnvelope(raw) {
  try {
    const bytes = Uint8Array.fromBase64(raw)
    if (hasEnvelopeMagic(bytes)) return bytes
  } catch {}
  return null
}

// Only meaningful once `hydrate()` has run.
export function getItem(key) {
  return cache.get(key) ?? null
}

// Never writes plaintext under an enabled vault. A failed persist rolls the
// cache back, unless a later write has replaced the value since.
export async function setItem(key, value) {
  if (typeof value !== 'string') throw new TypeError('secure-storage: value must be a string')
  if (isEncryptionEnabled() && !getSessionKey()) {
    throw new Error(`secure-storage: vault locked, cannot save "${key}"`)
  }
  if (isWipingInThisTab()) {
    // It could land after the wipe's sweep; the page reloads anyway.
    throw new Error(`secure-storage: wipe in progress, cannot save "${key}"`)
  }
  const hadPrevious = cache.has(key)
  const previousValue = cache.get(key)
  cache.set(key, value)
  pendingValues.set(key, value)
  const prev = writeChain.get(key) ?? Promise.resolve()
  // A later write's pin must survive.
  const clearPendingIfMine = () => {
    if (pendingValues.get(key) === value) pendingValues.delete(key)
  }
  // A prior failure mustn't break the queue.
  const next = prev
    .catch(() => {})
    .then(() => persist(key, value))
    .then(
      () => clearPendingIfMine(),
      (err) => {
        clearPendingIfMine()
        if (cache.get(key) === value) {
          if (hadPrevious) cache.set(key, previousValue)
          else cache.delete(key)
        }
        throw err
      },
    )
  writeChain.set(key, next.catch(() => {}))
  await next
}

// Queued behind pending persists (which would resurrect the value), with a
// tombstone pinned so a hydrate meanwhile skips the key.
export async function removeItem(key) {
  const tombstone = Symbol('secure-storage:removed')
  cache.delete(key)
  pendingValues.set(key, tombstone)
  const prev = writeChain.get(key) ?? Promise.resolve()
  const finishRemoval = () => {
    try { localStorage.removeItem(key) } catch {}
    // A later writer owns the key now.
    if (pendingValues.get(key) === tombstone) {
      pendingValues.delete(key)
      cache.delete(key)
    }
  }
  const next = prev.catch(() => {}).then(() => finishRemoval())
  writeChain.set(key, next.catch(() => {}))
  await next
}

async function persist(key, value) {
  const sessionKey = getSessionKey()
  if (sessionKey) {
    const sealed = await sealEnvelope(sessionKey, encodeUtf8(value), aadFor(key))
    localStorage.setItem(key, sealed.toBase64())
  } else {
    localStorage.setItem(key, value)
  }
}

// Re-runs on every vault state change. Plaintext found under an unlocked
// vault (an interrupted enable migration) is re-sealed.
export async function hydrate() {
  if (!hydratedOnce) {
    // Not at module init: passkey-vault imports this module, so its
    // listeners would still be in TDZ.
    onVaultStateChange(() => {
      hydrate().catch((err) => console.warn('secure-storage rehydrate:', err))
    })
  }
  hydratedOnce = true
  for (const k of [...cache.keys()]) {
    if (!pendingValues.has(k) && !SECURE_KEYS.includes(k)) cache.delete(k)
  }
  await hydrateKeys(SECURE_KEYS, true)
}

// Lazy consumers can load one metadata key without booting local workspaces,
// sync sessions, or their full-cache hydration listeners in managed mode.
// The cached value stays readable until the fresh one is in.
export async function hydrateKey(key) {
  if (!SECURE_KEYS.includes(key)) throw new Error(`secure-storage: unknown secure key "${key}"`)
  const values = await hydrateKeys([key], false)
  if (!values.has(key) && !pendingValues.has(key)) cache.delete(key)
  return values.get(key) ?? null
}

// A cached value stays readable until its key is read again: a reader in
// between would see no data, and could write that back over what is stored.
async function hydrateKeys(keys, notify) {
  const sessionKey = getSessionKey()
  const needsSelfHeal = []
  const values = new Map()
  const queue = [...keys]
  for (const key of queue) {
    if (pendingValues.has(key)) { values.set(key, getItem(key)); continue } // optimistic write protected
    const raw = localStorage.getItem(key)
    if (raw === null) { cache.delete(key); continue }
    const envelopeBytes = tryDecodeEnvelope(raw)
    if (envelopeBytes) {
      if (!sessionKey) {
        // Locked: no data. With the vault off, a disable is still rewriting
        // these values as plaintext, and what was read of them holds.
        if (isEncryptionEnabled()) cache.delete(key)
        else if (cache.has(key)) values.set(key, getItem(key))
        continue
      }
      try {
        const plain = await openEnvelope(sessionKey, envelopeBytes, aadFor(key))
        // A write may have been pinned during the await.
        if (pendingValues.has(key)) { values.set(key, getItem(key)); continue }
        // Rewritten during the await: read what is stored now instead.
        if (localStorage.getItem(key) !== raw) { queue.push(key); continue }
        const value = decodeUtf8(plain)
        cache.set(key, value)
        values.set(key, value)
      } catch (err) {
        // Uncached, so consumers see no data.
        console.warn(`secure-storage: decrypt failed for "${key}":`, err)
        if (!pendingValues.has(key) && localStorage.getItem(key) === raw) cache.delete(key)
      }
    } else {
      cache.set(key, raw)
      values.set(key, raw)
      if (sessionKey && isEncryptionEnabled()) needsSelfHeal.push([key, raw])
    }
  }
  if (notify) fireAfterHydrate()
  if (needsSelfHeal.length > 0) {
    queueMicrotask(() => {
      for (const [key, value] of needsSelfHeal) {
        // A newer write is sealed by its own setItem; re-sealing the old
        // value would land after it.
        if (cache.get(key) !== value) continue
        setItem(key, value).catch((err) => {
          console.warn(`secure-storage: self-heal failed for "${key}":`, err)
        })
      }
    })
  }
  return values
}

// For the vault's enable / disable migrations, under VAULT_LOCK. Read,
// transform and write share one write-chain slot, and a pending user write
// (which persists in the new vault state anyway) wins.
async function migrateKeyAtomic(key, transform) {
  const prev = writeChain.get(key) ?? Promise.resolve()
  const runner = async () => {
    if (pendingValues.has(key)) return
    const raw = localStorage.getItem(key)
    if (raw === null) return
    const result = await transform(raw)
    if (result === null) return
    if (pendingValues.has(key)) return
    localStorage.setItem(key, result.storageValue)
    cache.set(key, result.cacheValue)
  }
  const next = prev.catch(() => {}).then(runner)
  writeChain.set(key, next.catch(() => {}))
  await next
}

export async function migrateToEncrypted({ seal: _seal }) {
  for (const key of SECURE_KEYS) {
    await migrateKeyAtomic(key, async (raw) => {
      if (tryDecodeEnvelope(raw)) return null  // already enveloped
      const sessionKey = getSessionKey()
      if (!sessionKey) return null  // vault state mutated mid-migrate
      const sealed = await sealEnvelope(sessionKey, encodeUtf8(raw), aadFor(key))
      return { storageValue: sealed.toBase64(), cacheValue: raw }
    })
  }
}

export async function migrateToPlaintext({ open }) {
  for (const key of SECURE_KEYS) {
    await migrateKeyAtomic(key, async (raw) => {
      const envelopeBytes = tryDecodeEnvelope(raw)
      if (!envelopeBytes) return null  // already plaintext
      const plain = await open(envelopeBytes, aadFor(key))
      const text = decodeUtf8(plain)
      return { storageValue: text, cacheValue: text }
    })
  }
}

// A read-modify-write serialised across tabs by a per-key Web Lock, over a
// fresh hydrate, so a sibling tab's write isn't lost. The updater returns
// null / undefined / the current value to skip.
const MUTATE_LOCK_PREFIX = 'deepview.secure.v1.mutate:'
export function mutate(key, updater) {
  if (!SECURE_KEYS.includes(key)) {
    return Promise.reject(new Error(`secure-storage: mutate() called with non-secure key "${key}"`))
  }
  return navigator.locks.request(MUTATE_LOCK_PREFIX + key, async () => {
    // Drained first, or this tab's own pending pin would make hydrate skip the key.
    const pending = writeChain.get(key)
    if (pending) await pending.catch(() => {})
    await hydrate()
    const current = getItem(key)
    const next = await updater(current)
    if (next === null || next === undefined || next === current) return
    if (typeof next !== 'string') {
      throw new TypeError(`secure-storage: mutate updater for "${key}" must return a string`)
    }
    await setItem(key, next)
  })
}

// So no persist lands after a wipe's sweep.
export async function drainWriteChain() {
  await Promise.allSettled([...writeChain.values()])
  pendingValues.clear()
  writeChain.clear()
}

// Picks up a sibling tab's writes.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (!hydratedOnce || !e.key || !SECURE_KEYS.includes(e.key)) return
    hydrate().catch(() => {})
  })
}

export const __test__ = {
  reset() {
    cache.clear()
    pendingValues.clear()
    writeChain.clear()
    hydratedOnce = false
  },
}
