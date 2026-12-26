// The bundle Search tab's scan. Walking every line is the expensive part, so recent
// results are kept: a substring query containing an earlier exhaustive one ("foo" →
// "food") re-checks only its hit lines. Tags are integrities, so cached `lines` never go stale.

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

// Lower case at the text's own offsets: `İ` alone lowers to two units, which would
// shift every match after it.
export const foldCase = (text) => text.replaceAll('İ', 'i').toLowerCase()

// `.ranges(line)` gives the [start, end) spans matching. Zero-width regex matches
// are skipped, so `^`, `$` or `a*` can't spin: past a whole code point, as in
// unicode mode a search from within a surrogate pair starts over at its front.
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
          if (m[0].length === 0) { re.lastIndex += re.unicode && line.codePointAt(re.lastIndex) > 0xFFFF ? 2 : 1; continue }
          out.push([m.index, m.index + m[0].length])
          if (out.length >= SEARCH_MAX_MARKS_PER_LINE) break
        }
        return out
      },
    }
  }
  const needle = caseSensitive ? query : foldCase(query)
  const len = needle.length
  return {
    ranges(line) {
      const hay = caseSensitive ? line : foldCase(line)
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

function fullSearch(sources, matcher, allPaths) {
  const fileResults = []
  let totalHits = 0
  let truncated = false
  for (const path of allPaths) {
    const content = sources.get(path)
    if (typeof content !== 'string') continue
    const lines = content.split('\n')
    const hits = []
    for (let i = 0; i < lines.length; i++) {
      const ranges = matcher.ranges(lines[i])
      if (ranges.length === 0) continue
      hits.push({ ln: i + 1, ranges })
      totalHits++
      if (totalHits >= SEARCH_MAX_TOTAL_HITS) { truncated = true; break }
    }
    if (hits.length > 0) fileResults.push({ path, lines, hits })
    if (truncated) break
    if (fileResults.length >= SEARCH_MAX_FILES) { truncated = true; break }
  }
  return { fileResults, totalHits, truncated }
}

// Exhaustive in turn, as a subset of an exhaustive result under the caps.
function refineSearch(base, matcher) {
  const fileResults = []
  let totalHits = 0
  for (const { path, lines, hits } of base.fileResults) {
    const kept = []
    for (const { ln } of hits) {
      const ranges = matcher.ranges(lines[ln - 1])
      if (ranges.length === 0) continue
      kept.push({ ln, ranges })
      totalHits++
    }
    if (kept.length > 0) fileResults.push({ path, lines, hits: kept })
  }
  return { fileResults, totalHits, truncated: false }
}

// Most recent first, of one tag and modifier set at a time.
const history = { tag: null, useRegex: false, caseSensitive: false, entries: [] }

export function runBundleSearch(tag, sources, query, useRegex, caseSensitive, order = null) {
  // Never kept: every query contains '', so it would base any refinement.
  if (!query) return { fileResults: [], totalHits: 0, truncated: false }
  const matcher = buildSearchMatcher(query, useRegex, caseSensitive)
  // A regex not compiling yet (`foo(`) leaves the history to serve on.
  if (matcher.error) return { error: matcher.error }
  if (history.tag !== tag || history.useRegex !== useRegex || history.caseSensitive !== caseSensitive) {
    history.tag = tag
    history.useRegex = useRegex
    history.caseSensitive = caseSensitive
    history.entries.length = 0
  }
  // Substrings matching case-insensitively are the same search folded;
  // patterns compare verbatim, as `i` doesn't fold pattern text (`\W`).
  const fold = useRegex || caseSensitive ? (q) => q : foldCase
  const key = fold(query)
  let base = null
  let baseLen = -1
  for (let i = 0; i < history.entries.length; i++) {
    const entry = history.entries[i]
    const entryKey = fold(entry.query)
    if (entryKey === key) {
      // Moved to the front, so a query returned to outlives a burst.
      history.entries.splice(i, 1)
      history.entries.unshift(entry)
      return entry.result
    }
    // A truncated base misses matches past its cap; regex containment says nothing (`a|b` contains `a`).
    if (useRegex || entry.result.truncated) continue
    if (entryKey.length <= baseLen || !key.includes(entryKey)) continue
    // The longest contained query leaves the fewest lines to check.
    base = entry.result
    baseLen = entryKey.length
  }
  const result = base ? refineSearch(base, matcher) : fullSearch(sources, matcher, order ?? [...sources.keys()].toSorted())
  history.entries.unshift({ query, result })
  if (history.entries.length > SEARCH_HISTORY_MAX) history.entries.pop()
  return result
}
