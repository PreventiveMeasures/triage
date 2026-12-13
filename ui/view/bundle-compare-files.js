import { bundleFileByteLength, bundleFilesAsMap } from '../../common/bundle-sources.js'

// The base path a changed file, or its entry, was renamed or copied from, if any.
export const pairedFrom = row => row.renamedFrom ?? row.copiedFrom

// Every differing file, including its original path, rename, copy and metadata
// changes. `modified: false` distinguishes a pure rename, copy or metadata change.
export function fileEntries(files) {
  const entries = new Map()
  if (!files) return entries
  for (const row of files.onlyBase) entries.set(row.path, { kind: 'removed', basePath: row.basePath, baseBytes: row.bytes, otherBytes: null })
  for (const row of files.onlyOther) entries.set(row.path, { kind: 'added', baseBytes: null, otherBytes: row.bytes })
  for (const row of files.changed) {
    const recorded = { ...row.meta ? { meta: row.meta } : {} }
    const sizes = { baseBytes: row.baseBytes, otherBytes: row.otherBytes }
    const from = row.renamedFrom == null ? row.copiedFrom == null ? null : { kind: 'copied', copiedFrom: row.copiedFrom } : { kind: 'renamed', renamedFrom: row.renamedFrom }
    entries.set(row.path, from === null
      ? { kind: 'changed', basePath: row.basePath, ...sizes, ...row.modified === false ? { modified: false } : {}, ...recorded }
      : { ...from, basePath: row.basePath, modified: row.modified, ...sizes, ...recorded })
  }
  return entries
}

// A file's two sides, as `entry` names them, from the two bundles' details.
export function fileContents(base, other, path, { kind, basePath = path }) {
  let before = kind === 'added' ? '' : bundleFilesAsMap(base).get(basePath)
  let after = kind === 'removed' ? '' : bundleFilesAsMap(other).get(path)
  // An importer captured on one side only (or neither) is no change of
  // contents; what there is of it shows as unchanged.
  if (kind === 'repointed') before = after = after ?? before
  return { before, after }
}

// A comparison's differing import resolutions as one list. The same array for the
// same comparison, so a view handed it again draws as it was.
const rowsOf = new WeakMap()
const NO_ROWS = Object.freeze([])
export function resolutionRows(resolutions) {
  if (!resolutions) return NO_ROWS
  let rows = rowsOf.get(resolutions)
  if (!rows) rowsOf.set(resolutions, rows = [...resolutions.onlyBase, ...resolutions.onlyOther, ...resolutions.changed])
  return rows
}

// How a row of resolutionRows differs: recorded by the open one alone
// (`added`), by the one it is compared with alone (`removed`), or `repointed`.
export function resolutionChange(row) {
  return row.baseTarget === null ? 'added' : row.otherTarget === null ? 'removed' : 'repointed'
}

// Include import-only changes in the same file model every viewer consumes.
export function comparisonEntries(base, other, files, resolutions = []) {
  const entries = fileEntries(files)
  if (!files) return entries
  for (const row of resolutions) {
    if (!entries.has(row.parent)) {
      const bytes = bundleFileByteLength(bundleFilesAsMap(other).get(row.parent) ?? bundleFilesAsMap(base).get(row.parent))
      entries.set(row.parent, { kind: 'repointed', baseBytes: bytes, otherBytes: bytes })
    }
    const entry = entries.get(row.parent)
    entry.repointed = [...(entry.repointed ?? []), row]
  }
  return entries
}

export function comparisonFileList(base, other, diff) {
  return [...comparisonEntries(base, other, diff.files, resolutionRows(diff.resolutions))].map(([path, entry]) => ({
    path, ...entry, ...fileContents(base, other, path, entry),
  }))
}

// Optional source-size limits, independent of the rendered-row budget. Binary
// bytes count as well: a large resource must not disappear from this decision.
export function withinComparisonLimits(files, { maxBytes, maxLines }) {
  let bytes = 0, lines = 0
  for (const { before, after } of files) {
    for (const content of [before, after]) {
      bytes += bundleFileByteLength(content) ?? 0
      if (bytes >= maxBytes) return false
      if (typeof content === 'string' && content !== '') lines += (content.match(/\n/gu)?.length ?? 0) + Number(!content.endsWith('\n'))
      if (lines >= maxLines) return false
    }
  }
  return true
}
