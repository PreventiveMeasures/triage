import { loadRepoUrlFor, state } from './state.ts'
import { normalizeEntry } from './triage-entry.ts'
import { listBundles, readBundle, readFile } from './storage.js'
import { setReportWorkspace } from './workspaces.js'
import { loadFindings } from '@preventive/report'
import { gzipText } from '../common/gzip.js'
import { encryptBundle } from './workspace-bundle-crypto.js'
import { MAX_BUNDLES_PER_EXPORT, MAX_BUNDLE_BLOBS_PER_EXPORT, MAX_BUNDLE_BLOB_BYTES, MAX_REPORTS_PER_EXPORT } from './workspace-format.js'

// Workspace export payloads: a self-contained slice holding only the triage
// of findings in the workspace's own reports.

const EXPORT_VERSION = 1

// An unreadable report contributes nothing rather than failing the export.
async function reportFindingIds(content) {
  const ids = new Set()
  const report = await loadFindings(content)
  for (const f of report?.findings ?? []) if (f.id) ids.add(f.id)
  return ids
}

// The importer refuses a whole file past one of its caps, so none is written.
function checkCap(count, cap, what) {
  if (count > cap) throw new Error(`An export file holds at most ${cap} ${what}, and this workspace has ${count}.`)
}

function safeFilename(name) {
  const cleaned = (name ?? '').replaceAll(/[^a-zA-Z0-9._-]+/gu, '_').replaceAll(/^_+|_+$/gu, '')
  return cleaned || 'workspace'
}

// Best effort: bundles this device can't read are skipped, their pointers
// still listed in `bundles`. The bytes are uncompressed, so the recipient
// recomputes the same integrity.
async function readBundleBlobs(integrities) {
  if (!Array.isArray(integrities) || integrities.length === 0) return []
  const meta = await listBundles()
  const nameByIntegrity = new Map(meta.map((b) => [b.integrity, b.name]))
  const held = integrities.filter((integrity) => nameByIntegrity.get(integrity))
  checkCap(held.length, MAX_BUNDLE_BLOBS_PER_EXPORT, 'bundles with their bytes')
  const blobs = []
  for (const integrity of held) {
    const name = nameByIntegrity.get(integrity)
    let bytes
    try {
      bytes = await readBundle(integrity)
    } catch (err) {
      console.warn(`Workspace export: failed to read bundle ${integrity}: ${err?.message ?? err}`)
      continue
    }
    if (bytes.length > MAX_BUNDLE_BLOB_BYTES) {
      throw new Error(`${name} is over ${MAX_BUNDLE_BLOB_BYTES / 1024 / 1024} MiB, the most an export file holds of one bundle. Export without bundle bytes.`)
    }
    blobs.push({ integrity, name, data: bytes.toBase64() })
  }
  return blobs
}

// Only the repo the user named in the header chip, as typed: a repo the
// report declares already travels inside `content`.
function manualRepo(name) {
  const github = loadRepoUrlFor(name)
  return github ? { github } : null
}

// `[{ name, content, repo? }]`, unreadable reports skipped. Detaches
// references whose stored file is gone.
async function readWorkspaceReports(workspace) {
  const reports = []
  for (const name of workspace.reports ?? []) {
    let content
    try {
      content = await readFile(name)
    } catch (err) {
      console.warn(`Workspace export: skipping ${name}: ${err?.message ?? err}`)
      // Only a definite "file gone" (OPFS NotFoundError or the localStorage
      // fallback's message) detaches; other errors may be transient.
      const isNotFound = (err instanceof DOMException && err.name === 'NotFoundError') ||
        (typeof err?.message === 'string' && err.message.startsWith('File not found:'))
      if (isNotFound) await setReportWorkspace(name, null)
      continue
    }
    const repo = manualRepo(name)
    reports.push(repo ? { name, content, repo } : { name, content })
  }
  checkCap(reports.length, MAX_REPORTS_PER_EXPORT, 'reports')
  return reports
}

// `includeBundleBytes` adds `bundleBlobs: [{ integrity, name, data }]` (data
// base64); the integrities stay in `bundles` for older importers.
export async function buildWorkspaceExportPayload(workspace, { includeBundleBytes = false } = {}) {
  const reports = await readWorkspaceReports(workspace)
  const claimedIds = new Set()
  for (const r of reports) {
    for (const id of await reportFindingIds(r.content)) claimedIds.add(id)
  }

  // Per-report ignores may name reports outside this workspace.
  const workspaceReportSet = new Set(workspace.reports ?? [])
  const triage = {}
  for (const [id, entry] of state.triage) {
    if (!claimedIds.has(id)) continue
    const scopedIgnored = (entry.ignoredReports ?? []).filter((r) => workspaceReportSet.has(r))
    const out = normalizeEntry({ ...entry, ignoredReports: scopedIgnored })
    if (out) triage[id] = out
  }

  // The importer reads this map; it is built from the entries' `repo` (not
  // read again) so a sibling tab's concurrent rewrite can't make them differ.
  const repoUrls = {}
  for (const r of reports) {
    if (r.repo?.github) repoUrls[r.name] = r.repo.github
  }

  // Integrity pointers only by default: bundles can be tens of MB, and a
  // recipient that already has one claims it by its content address.
  const bundles = (workspace.bundles ?? []).filter((b) => typeof b === 'string' && b.length > 0)
  checkCap(bundles.length, MAX_BUNDLES_PER_EXPORT, 'bundles')

  const payload = {
    version: EXPORT_VERSION,
    exportedAt: new Date().toISOString(),
    workspace: {
      id: workspace.id,
      name: workspace.name,
      privateKey: workspace.privateKey,
      createdAt: workspace.createdAt,
    },
    reports,
    bundles,
    repoUrls,
    triage,
  }

  // Omitted rather than empty when nothing resolves locally.
  if (includeBundleBytes) {
    const blobs = await readBundleBlobs(bundles)
    if (blobs.length > 0) payload.bundleBlobs = blobs
  }

  return payload
}

export async function buildWorkspaceExportGzip(workspace, { includeBundleBytes = false } = {}) {
  const payload = await buildWorkspaceExportPayload(workspace, { includeBundleBytes })
  const blob = new Blob([await gzipText(JSON.stringify(payload))])
  return { blob, filename: `${safeFilename(workspace.name)}.deepview-workspace.json.gz` }
}

export async function buildWorkspaceExportEncrypted(workspace, password, { includeBundleBytes = false } = {}) {
  if (typeof password !== 'string' || !password) {
    throw new TypeError('buildWorkspaceExportEncrypted: password required')
  }
  const { blob: gzipBlob } = await buildWorkspaceExportGzip(workspace, { includeBundleBytes })
  const plaintext = new Uint8Array(await gzipBlob.arrayBuffer())
  const encrypted = await encryptBundle(plaintext, password)
  const blob = new Blob([encrypted], { type: 'application/octet-stream' })
  return { blob, filename: `${safeFilename(workspace.name)}.deepview-workspace.enc` }
}

// Encrypted when `password` is set, else plaintext gzip.
export async function buildWorkspaceExportBundle(workspace, { password, includeBundleBytes = false } = {}) {
  if (typeof password === 'string' && password) {
    return await buildWorkspaceExportEncrypted(workspace, password, { includeBundleBytes })
  }
  return await buildWorkspaceExportGzip(workspace, { includeBundleBytes })
}

// The report documents only: no workspace record, key, triage or bundles.
// Without `version` / `workspace`, `parseWorkspaceJson` rejects it, so a
// re-drop imports the reports one by one instead of a workspace.
export async function buildRawReportsExportPayload(workspace) {
  return { reports: await readWorkspaceReports(workspace) }
}

// Always plaintext: no key material or triage to protect.
export async function buildRawReportsExportGzip(workspace) {
  const payload = await buildRawReportsExportPayload(workspace)
  const blob = new Blob([await gzipText(JSON.stringify(payload))])
  return { blob, filename: `${safeFilename(workspace.name)}.deepview-reports.json.gz` }
}
