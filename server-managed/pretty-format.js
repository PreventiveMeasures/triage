// A file pretty-printed as Compare draws it, with its copy's layout blank lines.
import { createHash } from 'node:crypto'
import { format, layoutBlankLines } from '@preventive/compare/pretty.js'
// @preventive/compare requires it by a name Vercel can't follow, so named here
// for the function to hold it.
import 'oxc-minify'
import { declarationRuns, runsName } from './type-only-proof.js'

// Part of every kept copy's name: bump it when the formatter's output or what
// its check lets through changes, so older copies are no longer read.
export const PRETTY_VERSION = 8

// A copy's name but for its file's hash. A declaration file's runs depend on its
// name too (runsName), so it is part of the name, hashed: a cache key takes no `_`
// (validateCacheKey) and a file's name is bounded.
export function copyName(path, extension) {
  const name = runsName(path)
  if (name === null) return extension
  return name ? `d.${createHash('sha256').update(name).digest('hex').slice(0, 32)}.${extension}` : `d.${extension}`
}

// A declaration file's copy keeps its lines that run, as the type-only proof finds a file's, for Compare to fold it by.
export async function prettyFormat(text, extension, path = '') {
  const result = await format(text, extension)
  if ('error' in result) return result
  const runs = declarationRuns(path, result.code)
  return { text: result.code, blank: await layoutBlankLines(result.code, extension), ...runs ? { runs } : {} }
}
