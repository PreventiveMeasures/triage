// Workspace file decoding only: no local storage, reactive state, or import side effects.
import { gunzipToText } from '../common/gzip.js'
import { decryptBundle, isEncryptedBundle } from './workspace-bundle-crypto.js'

const EXPORT_VERSION = 1

// The import runs a locked read-modify-write per identifier, so a crafted
// export with thousands of `bundles` or (tiny) `reports` would freeze the tab
// and strip memberships from other workspaces before failing.
export const MAX_BUNDLES_PER_EXPORT = 1024
export const MAX_REPORTS_PER_EXPORT = 1024
const MAX_BUNDLE_INTEGRITY_LEN = 200
// Bounds import memory per `bundleBlobs.data` (base64, so ~4/3 larger encoded).
export const MAX_BUNDLE_BLOB_BYTES = 100 * 1024 * 1024
const MAX_BUNDLE_BLOB_DATA_LEN = Math.ceil(MAX_BUNDLE_BLOB_BYTES * 4 / 3) + 16
const MAX_BUNDLE_BLOB_NAME_LEN = 512
// Tighter than `bundles`: each blob carries bytes.
export const MAX_BUNDLE_BLOBS_PER_EXPORT = 64

// Returns `null` when acceptable, else the reason.
function validateExportShape(data) {
  if (!data || typeof data !== 'object') return 'payload is not an object'
  if (data.version !== EXPORT_VERSION) return `unsupported export version: ${data.version}`
  if (!data.workspace || typeof data.workspace !== 'object') return 'workspace metadata missing'
  if (typeof data.workspace.id !== 'string') return 'workspace.id must be a string'
  if (typeof data.workspace.name !== 'string') return 'workspace.name must be a string'
  if (typeof data.workspace.privateKey !== 'string') return 'workspace.privateKey must be a string'
  // `createdAt` is persisted as is; missing falls back to `Date.now()`.
  if (data.workspace.createdAt !== undefined && !Number.isFinite(data.workspace.createdAt)) {
    return 'workspace.createdAt must be a finite number or omitted'
  }
  if (!Array.isArray(data.reports)) return 'reports field must be an array'
  if (data.reports.length > MAX_REPORTS_PER_EXPORT) {
    return `reports count (${data.reports.length}) exceeds cap (${MAX_REPORTS_PER_EXPORT})`
  }
  if (data.bundles !== undefined) {
    if (!Array.isArray(data.bundles)) return 'bundles field must be an array when present'
    if (data.bundles.length > MAX_BUNDLES_PER_EXPORT) {
      return `bundles count (${data.bundles.length}) exceeds cap (${MAX_BUNDLES_PER_EXPORT})`
    }
    for (const b of data.bundles) {
      if (typeof b !== 'string') return 'bundles entries must be strings'
      if (b.length > MAX_BUNDLE_INTEGRITY_LEN) {
        return `bundle integrity exceeds per-entry length cap (${MAX_BUNDLE_INTEGRITY_LEN})`
      }
    }
  }
  // Optional bundle bytes (base64).
  if (data.bundleBlobs !== undefined) {
    if (!Array.isArray(data.bundleBlobs)) return 'bundleBlobs field must be an array when present'
    if (data.bundleBlobs.length > MAX_BUNDLE_BLOBS_PER_EXPORT) {
      return `bundleBlobs count (${data.bundleBlobs.length}) exceeds cap (${MAX_BUNDLE_BLOBS_PER_EXPORT})`
    }
    for (const b of data.bundleBlobs) {
      if (!b || typeof b !== 'object' || Array.isArray(b)) return 'bundleBlobs entries must be objects'
      if (typeof b.integrity !== 'string' || b.integrity.length === 0) {
        return 'bundleBlobs.integrity must be a non-empty string'
      }
      if (b.integrity.length > MAX_BUNDLE_INTEGRITY_LEN) {
        return `bundleBlobs.integrity exceeds per-entry length cap (${MAX_BUNDLE_INTEGRITY_LEN})`
      }
      if (typeof b.name !== 'string' || b.name.length === 0) {
        return 'bundleBlobs.name must be a non-empty string'
      }
      if (b.name.length > MAX_BUNDLE_BLOB_NAME_LEN) {
        return `bundleBlobs.name exceeds per-entry length cap (${MAX_BUNDLE_BLOB_NAME_LEN})`
      }
      // NULs break sidebar lookups; `_meta.json` embeds the name verbatim.
      if (b.name.includes('\0')) return 'bundleBlobs.name cannot contain NUL'
      if (typeof b.data !== 'string') return 'bundleBlobs.data must be a base64 string'
      if (b.data.length > MAX_BUNDLE_BLOB_DATA_LEN) {
        return `bundleBlobs.data exceeds per-blob size cap (${MAX_BUNDLE_BLOB_BYTES} bytes raw)`
      }
    }
  }
  return null
}

export function isWorkspaceExport(data) {
  return validateExportShape(data) === null
}

// Read once so the magic-byte sniff and every unlock retry share one buffer.
export async function readBundleBytes(file) {
  return new Uint8Array(await file.arrayBuffer())
}

// Post-decrypt failures (gunzip, JSON shape) report the same error as a
// wrong password: distinct texts would be an oracle for crafted ciphertexts.
export async function parseWorkspaceBundleBytes(bytes, password) {
  if (isEncryptedBundle(bytes)) {
    if (typeof password !== 'string' || !password) {
      throw new TypeError('parseWorkspaceBundleBytes: password required for encrypted bundle')
    }
    const plaintext = await decryptBundle(bytes, password)
    try {
      return parseWorkspaceJson(await gunzipToText(plaintext))
    } catch (err) {
      throw new Error('wrong password or corrupt bundle', { cause: err })
    }
  }
  let text
  try {
    text = await gunzipToText(bytes)
  } catch (err) {
    throw new Error(`gzip decompression failed: ${err.message}`, { cause: err })
  }
  return parseWorkspaceJson(text)
}

export function parseWorkspaceJson(text) {
  let data
  try {
    data = JSON.parse(text)
  } catch (err) {
    throw new Error(`payload is not JSON: ${err.message}`, { cause: err })
  }
  const reason = validateExportShape(data)
  if (reason === null) return data
  // A cap violation is a valid but oversized file: report it unprefixed.
  throw new Error(reason.includes('exceeds cap') ? reason : `not a deepview workspace export: ${reason}`)
}
