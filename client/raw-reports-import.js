import { MAX_REPORTS_PER_EXPORT } from './workspace-import.js'
import { gunzipToText } from '../common/gzip.js'
import { isEncryptedBundle } from './workspace-bundle-crypto.js'

// A raw reports export, `{ reports: [{ name, content, repo? }] }`, is just
// a drop of those reports. It is told apart from a workspace export by
// lacking `version` / `workspace`; entries are checked by the importer, but
// the count cap applies here.
export function isRawReportsExport(data) {
  return Boolean(data) && typeof data === 'object' && !Array.isArray(data)
    && data.version === undefined && data.workspace === undefined
    && Array.isArray(data.reports) && data.reports.length <= MAX_REPORTS_PER_EXPORT
}

// `{ kind: 'reports', reports }`, `{ kind: 'encrypted' }`, or else
// `{ kind: 'workspace', text }` (so parseWorkspaceJson words any failure).
// Classified once, so the caller decompresses once.
export async function classifyGzipExport(bytes) {
  if (isEncryptedBundle(bytes)) return { kind: 'encrypted' }
  let text
  try {
    text = await gunzipToText(bytes)
  } catch (err) {
    throw new Error(`gzip decompression failed: ${err.message}`, { cause: err })
  }
  let data
  try { data = JSON.parse(text) } catch { return { kind: 'workspace', text } }
  if (isRawReportsExport(data)) return { kind: 'reports', reports: data.reports }
  return { kind: 'workspace', text }
}
