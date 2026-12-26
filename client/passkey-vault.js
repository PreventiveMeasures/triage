// Passkey vault: opt-in encryption at rest. Persisted metadata is not secret;
// the session key lives only in memory. AADs bind each ciphertext to its use,
// its slot (filename, bundle) and the vault identity.

import { assertPasskey, deriveContentKey, hasEnvelopeMagic, importContentKey, isPasskeySupported, openEnvelope, probePrfSupport, registerPasskey, sealEnvelope } from './passkey-crypto.ts'
import { encodeUtf8 } from '../common/utf8.js'
// A circular import: secure-storage registers its vault listener in
// `hydrate()`, not at module init, so it never touches this module in TDZ.
import { drainWriteChain as drainSecureStorageWriteChain } from './secure-storage.js'

const VAULT_KEY = 'deepview.passkey.v1'
// Survives disable, so re-registering reuses the authenticator's slot for
// this user instead of stacking a new entry every cycle.
const USER_ID_KEY = 'deepview.passkey.userId'
// Set by a clean disable (everything migrated to plaintext), so
// `hasOrphanedUserId` can tell that apart from metadata wiped out-of-band.
const CLEAN_DISABLE_KEY = 'deepview.passkey.cleanDisable'
export const VAULT_LOCK = 'deepview.passkey.v1.write'
const AAD_TRIAGE_PREFIX = 'deepview.triage.v1|'
const AAD_OPFS_PREFIX = 'deepview.opfs.v1|'
const AAD_BUNDLE_PREFIX = 'deepview.bundle.v1|'

let sessionKey = null
// The metadata's userId, folded into every AAD; null while locked.
let sessionIdentityTag = null
// What the session key derives from. The userId survives a sibling tab's
// disable + re-enable, but the credentialId doesn't, so this detects a re-key.
let sessionCredentialId = null
// In-progress disables / wipes in THIS tab, so the view doesn't alert that
// another tab disabled encryption.
let disablingInThisTab = 0
export function isDisablingInThisTab() {
  return disablingInThisTab > 0
}
// secure-storage refuses writes during a wipe: one queued after the drain
// would otherwise land after the sweep and survive the reload.
let wipingInThisTab = 0
export function isWipingInThisTab() {
  return wipingInThisTab > 0
}

function readMetadata() {
  try {
    const raw = localStorage.getItem(VAULT_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    // An empty userId would yield the same AAD as a locked vault.
    if (parsed && typeof parsed === 'object'
      && parsed.enabled === true
      && typeof parsed.credentialId === 'string' && parsed.credentialId.length > 0
      && typeof parsed.prfSalt === 'string' && parsed.prfSalt.length > 0
      && typeof parsed.userId === 'string' && parsed.userId.length > 0) {
      return parsed
    }
    return null
  } catch { return null }
}

function writeMetadata(meta) {
  localStorage.setItem(VAULT_KEY, JSON.stringify(meta))
}

function clearMetadata() {
  localStorage.removeItem(VAULT_KEY)
}

function readOrCreateUserId() {
  try {
    const stored = localStorage.getItem(USER_ID_KEY)
    if (stored) {
      const bytes = Uint8Array.fromBase64(stored, { alphabet: 'base64url' })
      if (bytes.length === 16) return bytes
    }
  } catch {}
  return crypto.getRandomValues(new Uint8Array(16))
}

// Stored in metadata at registration, so later calls keep the bound RP.
function currentRpId() {
  if (typeof location === 'undefined') return ''
  return location.hostname
}

export function isEncryptionEnabled() {
  return readMetadata() !== null
}

export function isUnlocked() {
  return sessionKey !== null
}

export function isPasskeyEnvironmentSupported() {
  if (!isPasskeySupported()) return false
  // Every vault mutation and vault-aware write takes a Web Lock.
  if (typeof navigator === 'undefined' || !navigator.locks?.request) return false
  // WebAuthn rejects the empty rp.id of `file://`.
  if (!currentRpId()) return false
  return true
}

export function getCurrentIdentityTag() {
  return sessionIdentityTag
}

// Metadata gone without a clean disable: envelopes may be stranded on disk,
// and a new credential could never open them.
export function hasOrphanedUserId() {
  if (readMetadata() !== null) return false
  try {
    if (localStorage.getItem(CLEAN_DISABLE_KEY) === '1') return false
    return localStorage.getItem(USER_ID_KEY) !== null
  } catch { return false }
}

// Null when disabled or not yet unlocked in this tab.
export function getSessionKey() {
  return sessionKey
}

export function getEnvelopeAadForTriage() {
  return encodeUtf8(AAD_TRIAGE_PREFIX + (sessionIdentityTag ?? ''))
}

export function getEnvelopeAadForOpfs(filename) {
  if (typeof filename !== 'string') {
    throw new TypeError('passkey vault: OPFS AAD requires a filename string')
  }
  return encodeUtf8(AAD_OPFS_PREFIX + (sessionIdentityTag ?? '') + '|' + filename)
}

// `slot` is a bundle's SRI integrity, or '__meta__' for the bundle index.
export function getEnvelopeAadForBundle(slot) {
  if (typeof slot !== 'string') {
    throw new TypeError('passkey vault: bundle AAD requires a slot string')
  }
  return encodeUtf8(AAD_BUNDLE_PREFIX + (sessionIdentityTag ?? '') + '|' + slot)
}

// Fired after a vault state change settles.
const listeners = new Set()
export function onVaultStateChange(cb) {
  listeners.add(cb)
  return () => listeners.delete(cb)
}
function fireVaultStateChange() {
  for (const cb of listeners) {
    try { cb() } catch (err) { console.warn('passkey vault listener:', err) }
  }
}

function clearSession() {
  sessionKey = null
  sessionIdentityTag = null
  sessionCredentialId = null
}

// Holds the key for the tab's lifetime; there is no re-lock, as a script
// in this realm could already have read the plaintext. False on cancel or no
// credential; other failures throw.
export async function unlockEncryption({ signal } = {}) {
  // Re-checked inside the lock: another tab may wipe or re-key the vault
  // during the WebAuthn prompt.
  const initialMeta = readMetadata()
  if (!initialMeta) return false
  let prfOutput
  try {
    prfOutput = await assertPasskey({
      credentialId: initialMeta.credentialId,
      prfSalt: initialMeta.prfSalt,
      rpId: initialMeta.rpId ?? currentRpId(),
      ...(signal ? { signal } : {}),
    })
  } catch (err) {
    if (err && /** @type {{ name?: string }} */ (err).name === 'NotAllowedError') return false
    if (err && /** @type {{ name?: string }} */ (err).name === 'AbortError') return false
    if (err && /** @type {{ message?: string }} */ (err).message?.includes('PRF')) {
      throw friendlyPrfUnsupportedError(err)
    }
    throw err
  }
  if (!prfOutput || prfOutput.length < 32) {
    throw friendlyPrfUnsupportedError()
  }
  const raw = await deriveContentKey(prfOutput)
  prfOutput.fill(0)
  return navigator.locks.request(VAULT_LOCK, async () => {
    const currentMeta = readMetadata()
    if (!currentMeta || currentMeta.credentialId !== initialMeta.credentialId) {
      raw.fill(0)
      throw new Error(
        'passkey: vault state changed during unlock (another tab '
        + 'wiped or re-enabled it). Reload this page and try again.',
      )
    }
    sessionKey = await importContentKey(raw)
    raw.fill(0)
    sessionIdentityTag = currentMeta.userId
    sessionCredentialId = currentMeta.credentialId
    fireVaultStateChange()
    return true
  })
}

// Shown verbatim by the unlock / setup dialogs.
function friendlyPrfUnsupportedError(cause) {
  const e = new Error(
    'Your browser or authenticator doesn\'t support passkey-derived '
    + 'encryption keys (the WebAuthn PRF extension). Try Chrome 116+, '
    + 'Safari 18+, or Firefox 130+ on a device with a platform '
    + 'authenticator (TouchID / Windows Hello).',
  )
  if (cause) /** @type {{ cause?: unknown }} */ (e).cause = cause
  return e
}

// Metadata is persisted before `migrate({ seal })` runs, so a failure partway
// leaves an unlockable vault with mixed sealed/plaintext data (both read fine)
// rather than sealed files under a discarded key.
export function enableEncryption({ migrate, userName, rpName, signal, acknowledgeOrphan }) {
  if (!isPasskeySupported()) {
    throw new Error('passkey: WebAuthn unavailable in this environment')
  }
  if (hasOrphanedUserId() && !acknowledgeOrphan) {
    throw new Error(
      'passkey: a previous vault exists on this device with no metadata. '
      + 'Any data encrypted under the old passkey will be unreadable after '
      + 'a new setup. Call enableEncryption({acknowledgeOrphan: true}) to '
      + 'proceed, or wipeAllVaultData() to start clean first.',
    )
  }
  const rpId = currentRpId()
  // Checked inside the lock, or two tabs could both register a passkey.
  return navigator.locks.request(VAULT_LOCK, async () => {
    if (isEncryptionEnabled()) {
      throw new Error('passkey: encryption is already enabled')
    }
    // Where the browser can tell, refuse before registering an orphan credential.
    const prfSupported = await probePrfSupport()
    if (prfSupported === false) {
      throw friendlyPrfUnsupportedError()
    }
    const userId = readOrCreateUserId()
    const userIdB64 = userId.toBase64({ alphabet: 'base64url', omitPadding: true })
    const reg = await registerPasskey({
      userName: userName || 'DeepView user',
      userId,
      rpName: rpName || 'DeepView',
      rpId,
      ...(signal ? { signal } : {}),
    })
    // Without PRF the new credential is useless: ask the OS to drop it
    // (best-effort) and forget the userId, so a retry starts clean.
    const discardCredential = async () => {
      await signalCredentialRemovedFor({ credentialId: reg.credentialId, rpId, userId: userIdB64 }).catch(() => {})
      try { localStorage.removeItem(USER_ID_KEY) } catch {}
    }
    let prfBytes = reg.prfOutput
    if (!prfBytes) {
      // Some browsers only honor PRF on get.
      try {
        prfBytes = await assertPasskey({
          credentialId: reg.credentialId,
          prfSalt: reg.prfSalt,
          rpId,
          ...(signal ? { signal } : {}),
        })
      } catch (err) {
        await discardCredential()
        if (err && /** @type {{ message?: string }} */ (err).message?.includes('PRF')) {
          throw friendlyPrfUnsupportedError(err)
        }
        throw err
      }
    }
    if (!prfBytes || prfBytes.length < 32) {
      await discardCredential()
      throw friendlyPrfUnsupportedError()
    }
    const raw = await deriveContentKey(prfBytes)
    prfBytes.fill(0)
    const key = await importContentKey(raw)
    raw.fill(0)
    const meta = {
      enabled: true,
      credentialId: reg.credentialId,
      prfSalt: reg.prfSalt,
      userId: userIdB64,
      rpId,
      createdAt: Date.now(),
    }
    // Before the session: with a key but no metadata (localStorage full),
    // saves would be sealed so that no later load could open them.
    try { writeMetadata(meta) }
    catch (err) {
      await discardCredential()
      throw err
    }
    // Listeners fire only after migrating: secure-storage re-hydrating from a
    // half-migrated disk could overwrite fresh writes with stale values.
    sessionKey = key
    sessionIdentityTag = userIdB64
    sessionCredentialId = reg.credentialId
    // Not before: left by a cancelled registration, it would read as a lost vault.
    try { localStorage.setItem(USER_ID_KEY, userIdB64) } catch {}
    if (typeof migrate === 'function') {
      const sealForKey = (bytes, aad) => sealEnvelope(key, bytes, aad)
      await migrate({ seal: sealForKey })
    }
    try { localStorage.removeItem(CLEAN_DISABLE_KEY) } catch {}
    fireVaultStateChange()
    return true
  })
}

// Runs `migrate({ open })` to decrypt everything, then hints the
// authenticator that the credential is unused (best-effort).
export async function disableEncryption({ migrate }) {
  if (!isEncryptionEnabled()) return { disabled: false, signalAttempted: false }
  if (!isUnlocked()) throw new Error('passkey: must unlock before disabling encryption')
  disablingInThisTab += 1
  try {
    return await navigator.locks.request(VAULT_LOCK, async () => {
      // Both read inside the lock: a sibling tab may have disabled or re-keyed.
      const meta = readMetadata()
      if (!meta) return { disabled: false, signalAttempted: false }
      const key = sessionKey
      if (!key) return { disabled: false, signalAttempted: false }
      // Torn down first so writes during migration land as plaintext. The
      // identity tag stays until after migrating: the AADs to open need it.
      clearMetadata()
      sessionKey = null
      sessionCredentialId = null
      if (typeof migrate === 'function') {
        const openForKey = (bytes, aad) => openEnvelope(key, bytes, aad)
        try {
          await migrate({ open: openForKey })
        } catch (err) {
          // Restore the vault so the disable can be retried; otherwise what
          // is still sealed could never be opened again.
          writeMetadata(meta)
          sessionKey = key
          sessionCredentialId = meta.credentialId
          fireVaultStateChange()
          throw err
        }
      }
      sessionIdentityTag = null
      try { localStorage.setItem(CLEAN_DISABLE_KEY, '1') } catch {}
      // Only now: the OS may offer to remove the passkey right away.
      const signalAttempted = await signalCredentialRemovedFor(meta).catch(() => false)
      fireVaultStateChange()
      return { disabled: true, signalAttempted }
    })
  } finally {
    disablingInThisTab -= 1
  }
}

// WebAuthn Signal API hints (Chrome 132+; most password managers and
// hardware keys ignore them). True when either method was attempted.
async function signalCredentialRemovedFor({ credentialId, rpId, userId }) {
  if (typeof PublicKeyCredential === 'undefined') return false
  if (!rpId) return false
  const PKC = /** @type {{
    signalUnknownCredential?: (opts: { rpId: string, credentialId: string }) => Promise<void>,
    signalAllAcceptedCredentials?: (opts: { rpId: string, userId: string, allAcceptedCredentialIds: string[] }) => Promise<void>,
  }} */ (/** @type {unknown} */ (PublicKeyCredential))
  let attempted = false
  if (typeof PKC.signalUnknownCredential === 'function') {
    attempted = true
    try { await PKC.signalUnknownCredential({ rpId, credentialId }) } catch {}
  }
  if (typeof PKC.signalAllAcceptedCredentials === 'function' && userId) {
    attempted = true
    try {
      await PKC.signalAllAcceptedCredentials({
        rpId,
        userId,
        allAcceptedCredentialIds: [],
      })
    } catch {}
  }
  return attempted
}

async function removeOpfsDirectory(root, dirName) {
  try {
    await root.removeEntry(dirName, { recursive: true })
    return null
  } catch (err) {
    if (err?.name === 'NotFoundError') return null
    return `${dirName}: ${err?.message ?? String(err)}`
  }
}
async function wipeOpfsDirectories(dirNames) {
  const failures = []
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) return failures
  let root
  try {
    root = await navigator.storage.getDirectory()
  } catch (err) {
    failures.push(`storage root: ${err?.message ?? String(err)}`)
    return failures
  }
  for (const dirName of dirNames) {
    const failure = await removeOpfsDirectory(root, dirName)
    if (failure) failures.push(failure)
  }
  return failures
}

// The lost-passkey escape hatch: erases everything this origin stores, item
// by item (best-effort); the caller reloads afterwards. `refuseIfEnabled`
// guards the orphan path against a sibling tab having just enabled a vault.
export async function wipeAllVaultData({ refuseIfEnabled = false } = {}) {
  disablingInThisTab += 1
  wipingInThisTab += 1
  try {
    return await navigator.locks.request(VAULT_LOCK, async () => {
      if (refuseIfEnabled && isEncryptionEnabled()) {
        throw new Error(
          'passkey: encryption was just enabled in another tab. Reload this '
          + 'page to unlock instead of wiping.',
        )
      }
      // A persist still in flight would otherwise land after the sweep.
      await drainSecureStorageWriteChain()
      const meta = readMetadata()
      if (meta) {
        try {
          await signalCredentialRemovedFor({
            credentialId: meta.credentialId,
            rpId: meta.rpId ?? currentRpId(),
            userId: meta.userId,
          })
        } catch {}
      }
      // Disk first, vault keys leading, so listeners see it already cleared.
      try { localStorage.removeItem(VAULT_KEY) } catch {}
      try { localStorage.removeItem(USER_ID_KEY) } catch {}
      try { localStorage.removeItem(CLEAN_DISABLE_KEY) } catch {}
      for (const k of [
        'deepview.workspaces',
        'deepview.sync.sessions',
        'deepview.sync.userEnabled',
        'deepview.repoUrls',
        'deepview.fileCounts',
        'deepview.workspaceApp',
        'deepview.lastFile',
        'deepview.scan.access',
        'deepview.triage',
        'deepview.triage.pending',
        'deepview.passkey.firstImportPrompted',
        'deepview.viewMode',
      ]) {
        try { localStorage.removeItem(k) } catch {}
      }
      // Reports stored in localStorage where OPFS is unavailable.
      try {
        const keys = []
        for (let i = 0; i < localStorage.length; i += 1) {
          const k = localStorage.key(i)
          if (k && k.startsWith('deepview.report:')) keys.push(k)
        }
        for (const k of keys) {
          try { localStorage.removeItem(k) } catch {}
        }
      } catch {}
      clearSession()
      fireVaultStateChange()
      // Reported, since the app offers no other way to find leftover files.
      const opfsFailures = await wipeOpfsDirectories(['deepview-reports', 'deepview-bundles'])
      if (opfsFailures.length > 0) {
        throw new Error(
          'passkey: wipe partially succeeded — localStorage cleared but the '
          + `following OPFS paths could not be removed: ${opfsFailures.join('; ')}. `
          + 'Open DevTools → Application → Storage → Origin Private File System '
          + 'to inspect, or use the browser\'s site-data clear tool to finish.',
        )
      }
    })
  } finally {
    disablingInThisTab -= 1
    wipingInThisTab -= 1
  }
}

// Always a Promise (rejected while locked), never a synchronous throw.
export function sealForTriage(bytes) {
  if (!sessionKey) return Promise.reject(new Error('passkey: vault locked, cannot seal triage'))
  return sealEnvelope(sessionKey, bytes, getEnvelopeAadForTriage())
}

export function openForTriage(bytes) {
  if (!sessionKey) return Promise.reject(new Error('passkey: vault locked, cannot open triage'))
  return openEnvelope(sessionKey, bytes, getEnvelopeAadForTriage())
}

export function sealForOpfs(bytes, filename) {
  if (!sessionKey) return Promise.reject(new Error('passkey: vault locked, cannot seal OPFS file'))
  return sealEnvelope(sessionKey, bytes, getEnvelopeAadForOpfs(filename))
}

export function openForOpfs(bytes, filename) {
  if (!sessionKey) return Promise.reject(new Error('passkey: vault locked, cannot open OPFS file'))
  return openEnvelope(sessionKey, bytes, getEnvelopeAadForOpfs(filename))
}

export function sealForBundle(bytes, slot) {
  if (!sessionKey) return Promise.reject(new Error('passkey: vault locked, cannot seal bundle'))
  return sealEnvelope(sessionKey, bytes, getEnvelopeAadForBundle(slot))
}

export function openForBundle(bytes, slot) {
  if (!sessionKey) return Promise.reject(new Error('passkey: vault locked, cannot open bundle'))
  return openEnvelope(sessionKey, bytes, getEnvelopeAadForBundle(slot))
}

export { hasEnvelopeMagic }

export const __test__ = {
  reset() {
    clearSession()
    listeners.clear()
    clearMetadata()
    try { localStorage.removeItem(USER_ID_KEY) } catch {}
    try { localStorage.removeItem(CLEAN_DISABLE_KEY) } catch {}
  },
  setSessionKeyForTesting(key, identityTag = 'test-user', credentialId = 'test-cred') {
    sessionKey = key
    sessionIdentityTag = identityTag
    sessionCredentialId = credentialId
  },
}

// A sibling tab disabling or re-keying the vault leaves this tab's key
// useless: drop it, so nothing is sealed that the next load can't open.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key !== VAULT_KEY) return
    const meta = readMetadata()
    if (sessionKey && (!meta || meta.credentialId !== sessionCredentialId)) clearSession()
    fireVaultStateChange()
  })
}
