// A file pretty-printed as Compare draws it, with its copy's layout blank lines: the server's
// copies (pretty-print.ts) and a delta's (npm-delta-worker.js) alike.
import { format, layoutBlankLines } from '@preventive/compare/pretty.js'
import { runLines } from './type-only-proof.js'

// Part of every kept copy's name; bumped when what the formatter writes for
// the same file changes, or what its check lets through, so copies written
// before are no longer read.
export const PRETTY_VERSION = 8

const DECLARATION = /\.d\.[cm]?ts$/u

// A declaration file's copy keeps its lines that run, as the type-only proof finds a file's, for Compare to fold it by.
export async function prettyFormat(text, extension, path = '') {
  const result = await format(text, extension)
  if ('error' in result) return result
  const copy = { text: result.code, blank: await layoutBlankLines(result.code, extension) }
  if (!DECLARATION.test(path)) return copy
  try {
    return { ...copy, runs: runLines(result.code).lines }
  } catch {
    return copy
  }
}
