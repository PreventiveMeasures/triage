// A file pretty-printed as Compare draws it, with its copy's layout blank lines: the server's
// copies (pretty-print.ts) and a delta's (npm-delta-worker.js) alike.
import { createHash } from 'node:crypto'
import { format, layoutBlankLines } from '@preventive/compare/pretty.js'
import { declarationRuns, runsName } from './type-only-proof.js'

// Part of every kept copy's name; bumped when what the formatter writes for
// the same file changes, or what its check lets through, so copies written
// before are no longer read.
export const PRETTY_VERSION = 8

// A copy's name but for its file's hash: a declaration file's kept apart by
// its name, which its lines that run depend on too (runsName), hashed, as a
// cache key takes no `_` (validateCacheKey) and a file's name is bounded.
export function copyName(path, extension) {
  const name = runsName(path)
  if (name === null) return extension
  return name ? `d.${createHash('sha256').update(name).digest('hex').slice(0, 32)}.${extension}` : `d.${extension}`
}

// A declaration file's copy keeps its lines that run, as the type-only proof finds a file's, for Compare to fold it by.
export async function prettyFormat(text, extension, path = '') {
  const result = await format(text, extension)
  if ('error' in result) return result
  const copy = { text: result.code, blank: await layoutBlankLines(result.code, extension) }
  try {
    const runs = declarationRuns(path, result.code)
    return runs ? { ...copy, runs } : copy
  } catch {
    return copy
  }
}
