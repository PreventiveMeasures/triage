import { decodeUtf8, encodeUtf8 } from '../common/utf8.js'
import { gunzipBytes, gzipBytes } from '../common/gzip.js'
import { computeSha512Integrity } from '../common/integrity.js'
import { isGzip } from '../common/stasis-files.js'
import {
  VAULT_LOCK,
  getEnvelopeAadForBundle,
  getEnvelopeAadForOpfs,
  getSessionKey,
  hasEnvelopeMagic,
  isEncryptionEnabled,
  onVaultStateChange,
  openForBundle,
  openForOpfs,
  sealForBundle,
  sealForOpfs,
} from './passkey-vault.js'

const BUNDLE_META_SLOT = '__meta__'

// Reports live in OPFS, falling back to gzipped base64 localStorage where it
// is unavailable. That can be transient, so reads and listings consult both
// (OPFS wins) and move stranded localStorage entries back into OPFS.
const OPFS_DIR = 'deepview-reports'
const OPFS_BUNDLES_DIR = 'deepview-bundles'
const LS_REPORT_PREFIX = 'deepview.report:'

function lockStoredItem(kind, value, mode, work) {
  return navigator.locks.request(`deepview-storage/${kind}/${value}`, { mode }, work)
}

// Keep import snapshots stable across documents through synchronous upload
// handoff. Writers take the same per-item lock before VAULT_LOCK; unrelated
// items remain independent. The callback must not await the network upload.
export function withStoredItem(kind, value, work) {
  return lockStoredItem(kind, value, 'shared', work)
}

// Shared VAULT_LOCK: vault enable/disable/wipe waits for in-flight writes.
function mutateStoredItem(kind, value, work) {
  return lockStoredItem(kind, value, 'exclusive', () => navigator.locks.request(VAULT_LOCK, { mode: 'shared' }, work))
}

let opfsWarned = false
// An OPFS directory handle, or null when OPFS is unavailable (file://, older
// browsers). `warnOnce` logs the fallback once, for the reports dir.
async function openOpfsDir(name, { create, warnOnce = false } = {}) {
  try {
    const root = await navigator.storage.getDirectory()
    return await root.getDirectoryHandle(name, { create })
  } catch (err) {
    if (warnOnce && !opfsWarned) {
      opfsWarned = true
      console.warn('OPFS unavailable, falling back to gzipped localStorage (limited quota).', err)
    }
    return null
  }
}

// Aborts on failure so the handle is released now rather than at GC, where a
// concurrent createWritable for the same name could race it.
async function writeOpfsFile(fh, bytes) {
  const writable = await fh.createWritable()
  try {
    await writable.write(bytes)
    await writable.close()
  } catch (err) {
    try { await writable.abort(err) } catch {}
    throw err
  }
}

// Decrypts a passkey envelope when present, throwing on a locked vault rather
// than returning ciphertext.
async function peelOpfsEnvelope(bytes, name) {
  if (!hasEnvelopeMagic(bytes)) return bytes
  if (!getSessionKey()) {
    throw new Error(`storage: vault locked, cannot decrypt "${name}"`)
  }
  return await openForOpfs(bytes, name)
}

// Reports are never empty, so a zero-length entry (a truncated write) or
// gzip('') (zero ISIZE trailer, which only empty input gives) is corruption.
// Reads treat it as missing, so presence can restore a synced copy.
function isEmptyPayload(bytes) {
  if (bytes.length === 0) return true
  return bytes.length >= 18 && bytes[0] === 0x1f && bytes[1] === 0x8b
    && bytes.at(-4) === 0 && bytes.at(-3) === 0
    && bytes.at(-2) === 0 && bytes.at(-1) === 0
}

// Whether stored bytes are an empty report. Bytes that can't be told are kept.
async function isEmptyStored(bytes, name) {
  try { return isEmptyPayload(await peelOpfsEnvelope(bytes, name)) } catch { return false }
}

// Removes a corrupt entry so every probe agrees it is gone, and tells whether
// the name is worth another read: a save not yet committed reads as empty too.
// This tab's write-gen (`observedAtGen`) tells of its own saves only, so the
// entry is looked at again under the lock, and each backend on its own.
async function quarantineEmptyEntry(name, observedAtGen) {
  if (currentWriteGen(name) !== observedAtGen) return true
  return await navigator.locks.request(VAULT_LOCK, { mode: 'exclusive' }, async () => {
    if (currentWriteGen(name) !== observedAtGen) return true
    let kept = false
    const dir = await getOpfsDir()
    if (dir) {
      try {
        const file = await (await dir.getFileHandle(name)).getFile()
        kept = !await isEmptyStored(new Uint8Array(await file.arrayBuffer()), name)
        if (!kept) await dir.removeEntry(name)
      } catch (err) {
        // Still there, it would be read again, ahead of any localStorage copy.
        if (!(err instanceof DOMException) || err.name !== 'NotFoundError') return false
      }
    }
    const stored = readLsRaw(name)
    if (stored !== null) {
      if (await isEmptyStored(Uint8Array.fromBase64(stored), name)) removeLsShadow(name)
      else kept = true
    }
    if (kept) return true
    console.warn(`storage: report "${name}" was an empty/corrupt on-disk entry — quarantined, reads as missing`)
    bumpWriteGen(name)
    forgetText(name)
    notifyFileMutated(name, 'delete')
    return false
  })
}

// After a failed OPFS write, a zero-length leftover is removed so the name
// reads as missing (recoverable) rather than empty; kept bytes stay.
async function removeIfTruncated(dir, fh, name) {
  try {
    if ((await fh.getFile()).size === 0) await dir.removeEntry(name)
  } catch {}
}

// Seals when the vault is unlocked. Throws (after `onAbort`) when it is
// locked, so nothing lands plaintext, or when the key changed mid-seal:
// another tab's disable nulls it without taking VAULT_LOCK.
async function sealForStorage(bytes, sealFn, slot, label, onAbort = () => {}) {
  if (isEncryptionEnabled() && !getSessionKey()) {
    onAbort()
    throw new Error(`storage: vault locked, cannot save ${label}`)
  }
  const sealedWithKey = getSessionKey()
  const out = sealedWithKey ? await sealFn(bytes, slot) : bytes
  if (getSessionKey() !== sealedWithKey) {
    onAbort()
    throw new Error(`storage: vault state changed mid-save for ${label}; retry`)
  }
  return out
}

function getOpfsDir() {
  return openOpfsDir(OPFS_DIR, { create: true, warnOnce: true })
}

// A transient OPFS failure routes saves to localStorage, so both can hold
// entries. Single-entry helpers swallow errors; `listLsNames` must throw, so
// triage GC never mistakes a failed enumeration for no files.
function readLsRaw(name) {
  try { return localStorage.getItem(LS_REPORT_PREFIX + name) } catch { return null }
}
function removeLsShadow(name) {
  try { localStorage.removeItem(LS_REPORT_PREFIX + name) } catch {}
}
function listLsNames() {
  const names = []
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i)
    if (key && key.startsWith(LS_REPORT_PREFIX)) names.push(key.slice(LS_REPORT_PREFIX.length))
  }
  return names
}

// Re-exported for the UI and sync-host.
export { gunzipBytes }

// Report texts, held to `maxKeptChars` with the least recently read evicted
// first. Index walks read with `keep: false` so they don't evict what views
// opened. `inFlight` shares one read between concurrent callers.
let maxKeptChars = 64 * 1024 * 1024
const cache = new Map()
let keptChars = 0
const inFlight = new Map()
function keepText(name, content) {
  forgetText(name)
  if (content.length > maxKeptChars) return
  cache.set(name, content)
  keptChars += content.length
  for (const old of cache.keys()) {
    if (keptChars <= maxKeptChars) break
    forgetText(old)
  }
}
function forgetText(name) {
  const content = cache.get(name)
  if (content === undefined) return
  cache.delete(name)
  keptChars -= content.length
}
// Bumped before and after every write's I/O. A read keeps its text only if
// the gen is unchanged, so neither a read that began before a write nor one
// that saw its pre-commit snapshot caches stale text; nor is one shared with
// readers that come after. Never pruned.
const writeGen = new Map()
function bumpWriteGen(name) {
  writeGen.set(name, (writeGen.get(name) ?? 0) + 1)
  inFlight.delete(name)
}
function currentWriteGen(name) {
  return writeGen.get(name) ?? 0
}

// Fired after a write commits (failures don't notify), so caches such as the
// bundle-finding index can prune without polling.
const fileChangeListeners = new Set()
export function onFileMutated(cb) {
  fileChangeListeners.add(cb)
  return () => fileChangeListeners.delete(cb)
}
function notifyFileMutated(name, kind) {
  for (const cb of fileChangeListeners) {
    try { cb(name, kind) } catch (err) { console.warn('storage file-change listener:', err) }
  }
}

// Both backends, so a report saved to localStorage during an OPFS outage
// stays visible once OPFS recovers.
export async function listFiles() {
  const names = new Set(listLsNames())
  const dir = await getOpfsDir()
  if (dir) {
    for await (const [name] of dir.entries()) names.add(name)
  }
  return [...names].toSorted()
}

// Async so a sync validation throw surfaces as a rejected promise.
// eslint-disable-next-line require-await
export async function saveFile(name, content) {
  // NUL separates report names from ids in ignore keys.
  if (typeof name !== 'string' || name.includes('\0')) {
    throw new Error(`Invalid report name: contains NUL byte or is not a string`)
  }
  // Empty entries read as corruption (isEmptyPayload), so none may be written.
  if (content === '') {
    throw new Error(`Refusing to save empty report "${name}"`)
  }
  bumpWriteGen(name)
  return mutateStoredItem('report', name, async () => {
    const dir = await getOpfsDir()
    if (dir) {
      // No removeEntry first: createWritable truncates on close anyway, and
      // removing would let a concurrent listFiles miss the file.
      let bytes = await gzipBytes(encodeUtf8(content))
      bytes = await sealForStorage(bytes, sealForOpfs, name, `"${name}"`, () => bumpWriteGen(name))
      const fh = await dir.getFileHandle(name, { create: true })
      const writable = await fh.createWritable()
      try {
        await writable.write(bytes)
        await writable.close()
      } catch (err) {
        // The old content may already be truncated, so the cached text is stale.
        forgetText(name)
        bumpWriteGen(name)
        try { await writable.abort(err) } catch {}
        await removeIfTruncated(dir, fh, name)
        throw err
      }
      keepText(name, content)
      bumpWriteGen(name)
      // Only after the commit, so a failed write never orphans the sole copy.
      removeLsShadow(name)
      notifyFileMutated(name, 'save')
      return
    }
    let lsBytes = await gzipBytes(encodeUtf8(content))
    lsBytes = await sealForStorage(lsBytes, sealForOpfs, name, `"${name}"`, () => bumpWriteGen(name))
    const stored = lsBytes.toBase64()
    try {
      localStorage.setItem(LS_REPORT_PREFIX + name, stored)
      keepText(name, content)
      bumpWriteGen(name)
      notifyFileMutated(name, 'save')
    } catch (err) {
      bumpWriteGen(name)
      throw new Error(`localStorage write failed for ${name}: ${err.message}`, { cause: err })
    }
  })
}

// One localStorage entry as text, or null when there is none. Shared by both
// of readFile's localStorage paths so they can't drift.
async function readLsEntryText(name, startedAtGen) {
  const stored = readLsRaw(name)
  if (stored === null) return null
  let lsBytes = Uint8Array.fromBase64(stored)
  lsBytes = await peelOpfsEnvelope(lsBytes, name)
  // Before gunzip: gzip('') decompresses cleanly to ''.
  if (isEmptyPayload(lsBytes)) {
    await quarantineEmptyEntry(name, startedAtGen)
    throw new Error(`File not found: ${name}`)
  }
  return decodeUtf8(await gunzipBytes(lsBytes))
}

// `keep: false` reads without keeping what it read (a walk over every
// report), though a text already kept, or a read already under way, is
// shared all the same.
export async function readFile(name, { keep = true } = {}) {
  const kept = cache.get(name)
  if (kept !== undefined) {
    // Read lately again: the last to go.
    if (keep) { cache.delete(name); cache.set(name, kept) }
    return kept
  }
  const pending = inFlight.get(name)
  if (pending) {
    if (keep) pending.keep = true
    return pending.promise
  }
  const startedAtGen = currentWriteGen(name)
  const promise = (async () => {
    const dir = await getOpfsDir()
    if (dir) {
      let fh
      try {
        fh = await dir.getFileHandle(name)
      } catch (err) {
        // The entry may be stranded in localStorage: serve it and move it
        // back (saveFile clears the LS copy only once OPFS commits).
        if (err instanceof DOMException && err.name === 'NotFoundError') {
          const text = await readLsEntryText(name, startedAtGen)
          if (text !== null) {
            saveFile(name, text).catch((migrateErr) => {
              console.warn(`storage: stranded-localStorage migration of "${name}" failed:`, migrateErr)
            })
            return text
          }
        }
        throw err
      }
      const file = await fh.getFile()
      let bytes = new Uint8Array(await file.arrayBuffer())
      bytes = await peelOpfsEnvelope(bytes, name)
      // Before the legacy branch, which once rewrote a zero-length entry as
      // gzip(''), making the truncation permanent.
      if (isEmptyPayload(bytes)) {
        if (await quarantineEmptyEntry(name, startedAtGen)) return await readFileFresh(name)
        throw new Error(`File not found: ${name}`)
      }
      if (isGzip(bytes)) return decodeUtf8(await gunzipBytes(bytes))
      // A legacy uncompressed entry: rewrite it gzipped, fire-and-forget (a
      // failure means the next read retries).
      const text = decodeUtf8(bytes)
      saveFile(name, text).catch((err) => {
        console.warn(`storage: legacy-uncompressed migration of "${name}" failed:`, err)
      })
      return text
    }
    const text = await readLsEntryText(name, startedAtGen)
    if (text === null) throw new Error(`File not found: ${name}`)
    return text
  })()
  const read = { promise, keep }
  inFlight.set(name, read)
  try {
    const content = await promise
    if (read.keep && currentWriteGen(name) === startedAtGen) keepText(name, content)
    return content
  } finally {
    if (inFlight.get(name) === read) inFlight.delete(name)
  }
}

// The stored gzipped bytes with any passkey envelope peeled: uploads are
// encrypted on the wire instead, and peers lack this device's passkey.
export async function readFileBytes(name) {
  const startedAtGen = currentWriteGen(name)
  const dir = await getOpfsDir()
  let bytes
  if (dir) {
    let fh = null
    // readFile's stranded-localStorage fallback, without moving it back.
    try { fh = await dir.getFileHandle(name) }
    catch (err) {
      if (!(err instanceof DOMException) || err.name !== 'NotFoundError') throw err
      const stored = readLsRaw(name)
      if (stored === null) throw err
      bytes = Uint8Array.fromBase64(stored)
    }
    if (fh) {
      const file = await fh.getFile()
      bytes = new Uint8Array(await file.arrayBuffer())
    }
  } else {
    const stored = readLsRaw(name)
    if (stored === null) throw new Error(`File not found: ${name}`)
    bytes = Uint8Array.fromBase64(stored)
  }
  bytes = await peelOpfsEnvelope(bytes, name)
  // An upload of corrupt bytes would replace the healthy cloud copy.
  if (isEmptyPayload(bytes)) {
    if (await quarantineEmptyEntry(name, startedAtGen)) return await readFileBytes(name)
    throw new Error(`File not found: ${name}`)
  }
  return bytes
}

// Imports need the current stored document even after a sibling tab changed it.
// The byte reader bypasses both cached text and in-flight text snapshots, and
// already handles OPFS, the localStorage fallback, and passkey envelopes.
export async function readFileFresh(name) {
  const bytes = await readFileBytes(name)
  const plain = isGzip(bytes) ? await gunzipBytes(bytes) : bytes
  return decodeUtf8(plain)
}

// The inverse of `readFileBytes`, for downloads: the bytes land as given,
// with no text round-trip. Async like saveFile.
// eslint-disable-next-line require-await
export async function saveFileBytes(name, bytes) {
  if (typeof name !== 'string' || name.includes('\0')) {
    throw new Error(`Invalid report name: contains NUL byte or is not a string`)
  }
  if (isEmptyPayload(bytes)) {
    throw new Error(`Refusing to save empty report bytes for "${name}"`)
  }
  bumpWriteGen(name)
  forgetText(name)
  return mutateStoredItem('report', name, async () => {
    const onDisk = await sealForStorage(bytes, sealForOpfs, name, `"${name}"`, () => bumpWriteGen(name))
    const dir = await getOpfsDir()
    if (dir) {
      const fh = await dir.getFileHandle(name, { create: true })
      const writable = await fh.createWritable()
      try {
        await writable.write(onDisk)
        await writable.close()
      } catch (err) {
        bumpWriteGen(name)
        try { await writable.abort(err) } catch {}
        await removeIfTruncated(dir, fh, name)
        throw err
      }
      bumpWriteGen(name)
      removeLsShadow(name)
      notifyFileMutated(name, 'save')
      return
    }
    try {
      localStorage.setItem(LS_REPORT_PREFIX + name, onDisk.toBase64())
      bumpWriteGen(name)
      notifyFileMutated(name, 'save')
    } catch (err) {
      bumpWriteGen(name)
      throw new Error(`localStorage write failed for ${name}: ${err.message}`, { cause: err })
    }
  })
}

// eslint-disable-next-line require-await
export async function deleteFile(name) {
  bumpWriteGen(name)
  forgetText(name)
  // Without the vault lock, a migration's write-back could resurrect the
  // deleted file (as plaintext, on disable).
  return mutateStoredItem('report', name, async () => {
    const dir = await getOpfsDir()
    if (dir) {
      // Only "already gone" is swallowed: listeners must not hear of a delete
      // that didn't happen.
      try { await dir.removeEntry(name) }
      catch (err) {
        if (!(err instanceof DOMException) || err.name !== 'NotFoundError') {
          bumpWriteGen(name)
          throw err
        }
      }
      // A stranded localStorage copy would resurrect the name.
      removeLsShadow(name)
      bumpWriteGen(name)
      notifyFileMutated(name, 'delete')
      return
    }
    localStorage.removeItem(LS_REPORT_PREFIX + name)
    bumpWriteGen(name)
    notifyFileMutated(name, 'delete')
  })
}

// Bundles (sourcemaps and stasis blobs) live in their own OPFS dir, keyed by
// integrity so same-name drops don't collide; `_meta.json` keeps the display
// names. No localStorage fallback: bundles are large and non-essential.
const BUNDLE_META_FILE = '_meta.json'
const BUNDLE_INDEX_SUFFIX = '.index-v1'

// Keyed by integrity. A delete notifies once the bytes are gone, then again when
// metadata settles: readers must drop snapshots before a slow index write ends,
// while pickers need the final list even if index cleanup fails.
const bundleChangeListeners = new Set()
export function onBundleMutated(cb) {
  bundleChangeListeners.add(cb)
  return () => bundleChangeListeners.delete(cb)
}
function notifyBundleMutated(integrity, kind) {
  for (const cb of bundleChangeListeners) {
    try { cb(integrity, kind) } catch (err) { console.warn('storage bundle-change listener:', err) }
  }
}

function getOpfsBundlesDir() {
  return openOpfsDir(OPFS_BUNDLES_DIR, { create: true })
}

// OPFS rejects `/` in names, so the on-disk key swaps SRI base64's `/` for `_`.
function integrityToOpfsKey(integrity) {
  return integrity.replaceAll('/', '_')
}

// Bundle names are sensitive, so `_meta.json` is sealed when the vault is
// unlocked. Every failure reads as [], all but a missing file with a warning
// so a corrupt index isn't mistaken for no bundles.
async function readBundleMeta(dir) {
  let raw
  try {
    const fh = await dir.getFileHandle(BUNDLE_META_FILE)
    const file = await fh.getFile()
    raw = new Uint8Array(await file.arrayBuffer())
  } catch (err) {
    if (err instanceof DOMException && err.name === 'NotFoundError') return []
    console.warn('readBundleMeta: failed to read _meta.json:', err)
    return []
  }
  let plain = raw
  if (hasEnvelopeMagic(raw)) {
    const sessionKey = getSessionKey()
    if (!sessionKey) {
      console.warn('readBundleMeta: vault locked, returning empty bundle list')
      return []
    }
    try {
      plain = await openForBundle(raw, BUNDLE_META_SLOT)
    } catch (err) {
      console.warn('readBundleMeta: decrypt failed (tampering, key mismatch, or vault identity drift):', err)
      return []
    }
  }
  try {
    const data = JSON.parse(decodeUtf8(plain))
    return Array.isArray(data) ? data : []
  } catch (err) {
    console.warn('readBundleMeta: JSON.parse failed:', err)
    return []
  }
}

async function writeBundleMeta(dir, meta) {
  let bytes = encodeUtf8(JSON.stringify(meta))
  bytes = await sealForStorage(bytes, sealForBundle, BUNDLE_META_SLOT, 'bundle metadata')
  await replaceBundleFile(dir, BUNDLE_META_FILE, bytes)
}

// No removeEntry first: the old bytes stay until the new ones commit, so a
// failed write loses neither the index nor a bundle stored before.
async function replaceBundleFile(dir, name, bytes) {
  const fh = await dir.getFileHandle(name, { create: true })
  try {
    await writeOpfsFile(fh, bytes)
  } catch (err) {
    await removeIfTruncated(dir, fh, name)
    throw err
  }
}

// Serializes `_meta.json` read-modify-writes, so concurrent saves and
// deletes don't clobber each other's entries.
const BUNDLE_META_LOCK = `${OPFS_BUNDLES_DIR}/${BUNDLE_META_FILE}`
function lockBundleMeta(work) {
  return navigator.locks.request(BUNDLE_META_LOCK, work)
}

export async function listBundles() {
  const dir = await getOpfsBundlesDir()
  if (!dir) return []
  // The first write of _meta.json has it empty until it commits, so a reader
  // shares the writers' lock rather than see an empty collection.
  const meta = await navigator.locks.request(BUNDLE_META_LOCK, { mode: 'shared' }, () => readBundleMeta(dir))
  return meta.toSorted((a, b) => a.name.localeCompare(b.name))
}

// Existence only, readable under a locked vault: the origin-migration check
// runs before unlock. `_meta.json` alone counts as bundle activity.
export function hasAnyBundles() {
  return hasBundleStorageEntry(() => true)
}

// Bundle files only, not the metadata/index files the migration probe counts.
export function hasStoredBundleBytes() {
  return hasBundleStorageEntry((name, handle) => handle.kind === 'file' && /^sha512-[A-Za-z0-9+_]{86}==$/u.test(name))
}

async function hasBundleStorageEntry(matches) {
  // `create: false`: asking mustn't create the bundles directory.
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) return false
  const dir = await openOpfsDir(OPFS_BUNDLES_DIR, { create: false })
  if (!dir) return false
  try {
    for await (const [name, handle] of dir.entries()) if (matches(name, handle)) return true
  } catch {}
  return false
}

// Stored under the integrity of the original bytes, with the dropped name in
// `_meta.json`. `.map` files are gzipped; stasis files are already compressed
// and stored as dropped.
export async function saveBundle(name, content) {
  const dir = await getOpfsBundlesDir()
  if (!dir) throw new Error(`Cannot save bundle ${name}: OPFS unavailable`)
  const bytes = content instanceof Uint8Array
    ? content
    : encodeUtf8(content)
  const integrity = await computeSha512Integrity(bytes)
  const opfsKey = integrityToOpfsKey(integrity)
  let storeBytes = name.toLowerCase().endsWith('.map')
    ? await gzipBytes(bytes)
    : bytes
  return mutateStoredItem('bundle', integrity, async () => {
    storeBytes = await sealForStorage(storeBytes, sealForBundle, integrity, `bundle "${name}"`)
    await replaceBundleFile(dir, opfsKey, storeBytes)
    // On a metadata failure the bytes are removed, as nothing could list them,
    // unless they were listed already.
    let listed = false
    try {
      await lockBundleMeta(async () => {
        const meta = await readBundleMeta(dir)
        const idx = meta.findIndex((e) => e.integrity === integrity)
        listed = idx >= 0
        if (listed) meta[idx] = { integrity, name }
        else meta.push({ integrity, name })
        await writeBundleMeta(dir, meta)
      })
    } catch (err) {
      if (!listed) {
        try { await dir.removeEntry(opfsKey); notifyBundleMutated(integrity, 'delete') } catch {}
      }
      throw err
    }
    notifyBundleMutated(integrity, 'save')
    return { integrity, name }
  })
}

export async function deleteBundle(integrity) {
  const dir = await getOpfsBundlesDir()
  if (!dir) return
  return mutateStoredItem('bundle', integrity, async () => {
    // Only "already gone" is swallowed: dropping the metadata entry of bytes
    // still on disk would leave them unlisted.
    try { await dir.removeEntry(integrityToOpfsKey(integrity)) }
    catch (err) {
      if (!(err instanceof DOMException) || err.name !== 'NotFoundError') throw err
    }
    notifyBundleMutated(integrity, 'delete')
    try {
      await lockBundleMeta(async () => {
        try { await dir.removeEntry(integrityToOpfsKey(integrity) + BUNDLE_INDEX_SUFFIX) }
        catch (err) { if (!(err instanceof DOMException) || err.name !== 'NotFoundError') throw err }
        const meta = await readBundleMeta(dir)
        const filtered = meta.filter((e) => e.integrity !== integrity)
        // An unchanged write could create `_meta.json`, which hasAnyBundles counts.
        if (filtered.length === meta.length) return
        await writeBundleMeta(dir, filtered)
      })
    } finally { notifyBundleMutated(integrity, 'delete') }
  })
}

export async function readBundle(integrity) {
  const dir = await getOpfsBundlesDir()
  if (!dir) throw new Error('OPFS unavailable')
  const fh = await dir.getFileHandle(integrityToOpfsKey(integrity))
  const file = await fh.getFile()
  let bytes = new Uint8Array(await file.arrayBuffer())
  if (hasEnvelopeMagic(bytes)) {
    if (!getSessionKey()) {
      throw new Error(`storage: vault locked, cannot read bundle "${integrity}"`)
    }
    bytes = await openForBundle(bytes, integrity)
  }
  // A gzipped .map is decompressed. A .stasis.tgz is gzip as dropped, so it
  // is told apart by hashing to `integrity`.
  if (isGzip(bytes) && await computeSha512Integrity(bytes) !== integrity) {
    return await gunzipBytes(bytes)
  }
  return bytes
}

// Read only on demand. This derived index uses a distinct bundle AAD slot;
// the ordinary bundle migration sweep also encrypts/decrypts it, since its
// filename reverses to that exact slot. No source bytes or global RAM cache.
export async function readBundleIndex(integrity) {
  const dir = await getOpfsBundlesDir()
  if (!dir || (isEncryptionEnabled() && !getSessionKey())) return null
  try {
    const fh = await dir.getFileHandle(integrityToOpfsKey(integrity) + BUNDLE_INDEX_SUFFIX)
    let bytes = new Uint8Array(await (await fh.getFile()).arrayBuffer())
    if (hasEnvelopeMagic(bytes)) bytes = await openForBundle(bytes, integrity + BUNDLE_INDEX_SUFFIX)
    return JSON.parse(decodeUtf8(await gunzipBytes(bytes)))
  } catch { return null } // Absent, old, or corrupt cache: rebuild from the bundle.
}

export async function saveBundleIndex(integrity, index) {
  const bytes = await gzipBytes(encodeUtf8(JSON.stringify(index)))
  return navigator.locks.request(VAULT_LOCK, { mode: 'shared' }, () => lockBundleMeta(async () => {
    const dir = await getOpfsBundlesDir()
    if (!dir) return
    // Don't resurrect an index after a concurrent bundle deletion.
    await dir.getFileHandle(integrityToOpfsKey(integrity))
    const slot = integrity + BUNDLE_INDEX_SUFFIX
    const sealed = await sealForStorage(bytes, sealForBundle, slot, 'bundle index')
    const fh = await dir.getFileHandle(integrityToOpfsKey(slot), { create: true })
    await writeOpfsFile(fh, sealed)
  }))
}

// Vault migrations rewrite raw on-disk bytes through `transform`. A failure
// aborts the sweep half-done, which is fine: readers sniff each file's
// envelope, and the vault rolls back its own state.
async function rawReadAndWrite(name, transform) {
  const dir = await getOpfsDir()
  if (dir) {
    // An OPFS miss falls through to localStorage, so stranded entries are
    // migrated too; a name in neither (deleted mid-sweep) is skipped.
    let fh = null
    try { fh = await dir.getFileHandle(name) }
    catch (err) {
      if (!(err instanceof DOMException) || err.name !== 'NotFoundError') throw err
    }
    if (fh) {
      const file = await fh.getFile()
      const bytes = new Uint8Array(await file.arrayBuffer())
      const next = await transform(bytes)
      if (next === null) return
      forgetText(name)
      bumpWriteGen(name)
      const writeFh = await dir.getFileHandle(name, { create: true })
      try {
        await writeOpfsFile(writeFh, next)
      } catch (err) {
        await removeIfTruncated(dir, writeFh, name)
        throw err
      }
      bumpWriteGen(name)
      return
    }
  }
  const stored = readLsRaw(name)
  if (stored === null) return
  const bytes = Uint8Array.fromBase64(stored)
  const next = await transform(bytes)
  if (next === null) return
  forgetText(name)
  bumpWriteGen(name)
  localStorage.setItem(LS_REPORT_PREFIX + name, next.toBase64())
  bumpWriteGen(name)
}

// Seals plaintext (given `seal`) or opens envelopes (given `open`); null
// means the entry is already in the target state.
function migrationTransform(crypto, aad) {
  return crypto.seal
    ? (bytes) => (hasEnvelopeMagic(bytes) ? null : crypto.seal(bytes, aad))
    : (bytes) => (hasEnvelopeMagic(bytes) ? crypto.open(bytes, aad) : null)
}

// Callers must hold VAULT_LOCK exclusively, so no save lands after the
// `listFiles` snapshot. A file deleted mid-sweep is skipped.
async function migrateOpfsFiles(crypto) {
  const names = await listFiles()
  for (const name of names) {
    try {
      await rawReadAndWrite(name, migrationTransform(crypto, getEnvelopeAadForOpfs(name)))
    } catch (err) {
      if (err instanceof DOMException && err.name === 'NotFoundError') continue
      throw err
    }
  }
}
export const migrateOpfsFilesEncrypt = ({ seal }) => migrateOpfsFiles({ seal })
export const migrateOpfsFilesDecrypt = ({ open }) => migrateOpfsFiles({ open })

async function listBundleStorageKeys() {
  const dir = await getOpfsBundlesDir()
  if (!dir) return { dir: null, keys: [] }
  const keys = []
  for await (const [k] of dir.entries()) keys.push(k)
  return { dir, keys }
}

// Reverses integrityToOpfsKey to the AAD slot (base64 never contains `_`).
// Keys without the `sha512-` prefix give null, so stray files aren't
// resealed under a wrong slot.
function bundleAadSlotForOpfsKey(opfsKey) {
  if (opfsKey === BUNDLE_META_FILE) return BUNDLE_META_SLOT
  if (!opfsKey.startsWith('sha512-')) return null
  return opfsKey.replaceAll('_', '/')
}

async function rawReadAndWriteBundle(dir, opfsKey, transform) {
  const fh = await dir.getFileHandle(opfsKey)
  const file = await fh.getFile()
  const bytes = new Uint8Array(await file.arrayBuffer())
  const next = await transform(bytes)
  if (next === null) return
  const writeFh = await dir.getFileHandle(opfsKey, { create: true })
  await writeOpfsFile(writeFh, next)
}

// Same exclusive VAULT_LOCK contract as migrateOpfsFiles.
async function migrateOpfsBundles(crypto) {
  const { dir, keys } = await listBundleStorageKeys()
  if (!dir) return
  for (const k of keys) {
    const slot = bundleAadSlotForOpfsKey(k)
    if (slot === null) continue
    try {
      await rawReadAndWriteBundle(dir, k, migrationTransform(crypto, getEnvelopeAadForBundle(slot)))
    } catch (err) {
      if (err instanceof DOMException && err.name === 'NotFoundError') continue
      throw err
    }
  }
}
export const migrateOpfsBundlesEncrypt = ({ seal }) => migrateOpfsBundles({ seal })
export const migrateOpfsBundlesDecrypt = ({ open }) => migrateOpfsBundles({ open })

// Texts read under the previous vault state are stale.
onVaultStateChange(() => {
  forgetAllText()
  inFlight.clear()
})
function forgetAllText() {
  cache.clear()
  keptChars = 0
}

// Test-only: the read cache's bound and what it holds. Not for app code.
export const __test__ = {
  setMaxKeptChars(chars) { maxKeptChars = chars },
  keptChars: () => keptChars,
  forgetAll: forgetAllText,
}

// Re-exported so the UI needn't import the vault module.
export { isEncryptionEnabled }
