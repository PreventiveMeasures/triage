// A file pretty-printed as Compare draws it, with its copy's layout blank lines: the server's
// copies (pretty-print.ts) and a delta's (npm-delta-worker.js) alike.
import { format, layoutBlankLines } from '@preventive/compare/pretty.js'

// Part of every kept copy's name; bumped when what the formatter writes for
// the same file changes, or what its check lets through, so copies written
// before are no longer read.
export const PRETTY_VERSION = 6

export async function prettyFormat(text, extension) {
  const result = await format(text, extension)
  return 'error' in result ? result : { text: result.code, blank: await layoutBlankLines(result.code, extension) }
}
