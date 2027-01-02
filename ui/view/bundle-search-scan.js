// The bundle Search tab's scan. Walking every line is the expensive part, so recent
// results are kept: a substring query containing an earlier exhaustive one ("foo" →
// "food") re-checks only its hit lines. Tags are integrities, so cached `lines` never go stale.
import { readKept, trimKept } from './kept-entries.js'

// Caps a keystroke's work and DOM, as a bare `.` matches almost everything.
export const SEARCH_MAX_TOTAL_HITS = 5000
export const SEARCH_MAX_FILES = 500
export const SEARCH_MAX_MARKS_PER_LINE = 50
// What a rail's code search lists, the Code tab's and Compare's: the files, and the lines of each.
export const RAIL_MAX_FILES = 100
export const RAIL_MAX_FILE_HITS = 20

// Enough for a typing burst and a few backspaces.
const SEARCH_HISTORY_MAX = 8

// Unicode mode, else legacy mode for what `u` rejects but a user reasonably types
// (a bare `{` or `}`, a redundant escape), matching those as literals.
function compileSearchRegex(pattern, caseSensitive) {
  const unicodeFlags = caseSensitive ? 'gu' : 'giu'
  const legacyFlags = caseSensitive ? 'g' : 'gi'
  try {
    return { re: new RegExp(pattern, unicodeFlags) }
  } catch {
    try {
      // eslint-disable-next-line require-unicode-regexp
      return { re: new RegExp(pattern, legacyFlags) }
    } catch (err) {
      return { error: err.message }
    }
  }
}

// `.ranges(line)` gives the [start, end) spans matching. Zero-width regex matches
// are skipped, so `^`, `$` or `a*` can't spin.
export function buildSearchMatcher(query, useRegex, caseSensitive) {
  if (useRegex) {
    const compiled = compileSearchRegex(query, caseSensitive)
    if (compiled.error) return { error: compiled.error }
    const { re } = compiled
    return {
      ranges(line) {
        re.lastIndex = 0
        const out = []
        let m
        while ((m = re.exec(line)) !== null) {
          if (m[0].length === 0) { re.lastIndex++; continue }
          out.push([m.index, m.index + m[0].length])
          if (out.length >= SEARCH_MAX_MARKS_PER_LINE) break
        }
        return out
      },
    }
  }
  const needle = caseSensitive ? query : query.toLowerCase()
  const len = needle.length
  return {
    ranges(line) {
      const hay = caseSensitive ? line : line.toLowerCase()
      const out = []
      let from = 0
      let idx
      while ((idx = hay.indexOf(needle, from)) !== -1) {
        out.push([idx, idx + len])
        from = idx + len
        if (out.length >= SEARCH_MAX_MARKS_PER_LINE) break
      }
      return out
    },
  }
}

// The first `limit` of `lines` that match, numbered from zero, of those from `from` up to `to`.
export function matchingLines(lines, matcher, limit = RAIL_MAX_FILE_HITS, from = 0, to = lines.length) {
  const hits = []
  for (let i = from; i < Math.min(to, lines.length) && hits.length < limit; i++) {
    const ranges = matcher.ranges(lines[i])
    if (ranges.length > 0) hits.push({ line: i, text: lines[i], ranges })
  }
  return hits
}

// Every match in `files`, each `{ path, lines, at }` with the line indices to look at, up to the caps.
function searchLines(files, matcher) {
  const fileResults = []
  let totalHits = 0
  for (const { path, lines, at } of files) {
    const hits = []
    for (const i of at) {
      const ranges = matcher.ranges(lines[i])
      if (ranges.length === 0) continue
      hits.push({ ln: i + 1, ranges })
      totalHits++
      if (totalHits >= SEARCH_MAX_TOTAL_HITS) break
    }
    if (hits.length > 0) fileResults.push({ path, lines, hits })
    if (totalHits >= SEARCH_MAX_TOTAL_HITS || fileResults.length >= SEARCH_MAX_FILES) return { fileResults, totalHits, truncated: true }
  }
  return { fileResults, totalHits, truncated: false }
}

// Split a file at a time, as the caps may leave the rest unread.
function* everyLine(sources, paths) {
  for (const path of paths) {
    const content = sources.get(path)
    if (typeof content !== 'string') continue
    const lines = content.split('\n')
    yield { path, lines, at: lines.keys() }
  }
}

// Results by query, the most recent last, of one tag and modifier set at a time.
const history = { of: null, results: new Map() }

export function runBundleSearch(tag, sources, query, useRegex, caseSensitive, order = null) {
  // Never kept: every query contains '', so it would base any refinement.
  if (!query) return { fileResults: [], totalHits: 0, truncated: false }
  const matcher = buildSearchMatcher(query, useRegex, caseSensitive)
  // A regex not compiling yet (`foo(`) leaves the history to serve on.
  if (matcher.error) return { error: matcher.error }
  const of = `${tag}\0${useRegex}\0${caseSensitive}`
  if (history.of !== of) {
    history.of = of
    history.results.clear()
  }
  // Substrings matching case-insensitively are the same search folded;
  // patterns compare verbatim, as `i` doesn't fold pattern text (`\W`).
  const key = useRegex || caseSensitive ? query : query.toLowerCase()
  const kept = readKept(history.results, key)
  if (kept) return kept
  // The longest contained query leaves the fewest lines to check. A truncated one misses
  // matches past its cap; regex containment says nothing (`a|b` contains `a`).
  let base = ''
  for (const [held, { truncated }] of useRegex ? [] : history.results) {
    if (!truncated && held.length > base.length && key.includes(held)) base = held
  }
  // Exhaustive in turn, as a subset of an exhaustive result under the caps.
  const files = base ? history.results.get(base).fileResults.map(({ path, lines, hits }) => ({ path, lines, at: hits.map(({ ln }) => ln - 1) }))
    : everyLine(sources, order ?? [...sources.keys()].toSorted())
  const result = searchLines(files, matcher)
  history.results.set(key, result)
  trimKept(history.results, SEARCH_HISTORY_MAX)
  return result
}
