// How a file's text reads for a reviewer: its category, odd characters,
// longest lines, obfuscator fingerprint, size, and whether it became
// unreadable between two versions.
import { CONTROLS, INVISIBLE, npmTextEncoding } from './characters.js'
import { MINIFIED_AVERAGE, minifiable, minifiedAverage } from './script.js'

// Lines longer than anyone writes by hand.
export const NPM_LONG_LINE = 1000
// Prose, whose long lines are paragraphs: by extension, or by a name like
// `LICENSE-MIT` or `CHANGES.2.0` (dots only for versions), so code named alike
// (`lib/history.js`) still counts as code.
export const NPM_PROSE = /(?:\.(?:md|markdown|mdown|mkdn|mdx|txt|rst|adoc|asciidoc|asc|textile|rdoc|org|creole|mediawiki|wiki|pod)|(?:^|\/)(?:licen[cs]e|copying|notice|authors|contributors|readme|changelog|changes|history)(?:-[^/.]*)?(?:\.\d[^/.]*)*)$/iu
const SOURCE_MAP_COMMENT = /^\s*(?:\/\/|\/\*)[#@] sourceMappingURL=/u
// A whole line holding a data: URL map, not code that writes one.
const INLINE_SOURCE_MAP = /^\s*(?:\/\/|\/\*)[#@] sourceMappingURL=data:[^\s,]*,[\w+/=%.~-]*\s*(?:\*\/)?\s*$/u
export const SOURCE_MAP = /\.map$/iu
const MINIFIED_NAME = /\.min\.[^/.]+$/iu
// javascript-obfuscator's fingerprints, rare elsewhere: OBFUSCATED_NAMES or
// more `_0x` hex names, or its string-array rotation loop `while(!![])`.
const OBFUSCATED_NAME = /(?<![\p{ID_Continue}$])_0x[0-9a-f]{4,6}(?![\p{ID_Continue}$])/gu
export const OBFUSCATED_NAMES = 20
const OBFUSCATED_LOOP = /while\s*\(\s*!!\[\]\s*\)/u
// A cap on distinct names kept, as a file can hold millions.
export const OBFUSCATED_COUNTED = 1000
// `{ names, loop }`, or null with neither enough names nor the loop.
export function npmObfuscation(text) {
  const names = new Set()
  for (const [name] of text.matchAll(OBFUSCATED_NAME)) {
    names.add(name)
    if (names.size === OBFUSCATED_COUNTED) break
  }
  const loop = OBFUSCATED_LOOP.test(text)
  return names.size >= OBFUSCATED_NAMES || loop ? { names: names.size, loop } : null
}

// A code file this large is mostly a bundle. Declaration files hold no code
// that runs; `script` is any file node runs as one (npm/files.js).
export const NPM_LARGE_CODE = 256 * 1024
const CODE = /\.(?:[cm]?[jt]s|[jt]sx)$/iu
const DECLARATION = /\.d\.[cm]?ts$/iu
export const npmLargeCode = (path, bytes, script = false) => typeof bytes === 'number' && bytes >= NPM_LARGE_CODE && (script || (CODE.test(path) && !DECLARATION.test(path)))

// A code file that isn't text can't be reviewed, yet runs: as UTF-16 by its
// BOM (browsers, Windows Script Host, TypeScript), or as UTF-8 with junk past
// a `//` in node.
export const npmCodePath = path => CODE.test(path)
export const npmBinaryCode = (path, readability, script = false) => readability?.category === 'binary' && (script || npmCodePath(path))

// A text file with a line over UNREADABLE_LINE (inline maps aside), unless
// prose or a source map node doesn't run; and one that had no line over
// SHORT_LINES before.
const SHORT_LINES = 200
const UNREADABLE_LINE = 2000
export const npmUnreadable = (path, now, script = false) => Boolean(now) && now.category !== 'binary' && (script || (!NPM_PROSE.test(path) && !SOURCE_MAP.test(path)))
  && now.longest > UNREADABLE_LINE
export const npmBecameUnreadable = (path, was, now, script = false) => Boolean(was) && was.category !== 'binary' && was.longest <= SHORT_LINES && npmUnreadable(path, now, script)

// `category`: binary, map, long, inline-map, minified, or utf8/ascii. Prose is
// readable whatever its line lengths, inline map lines count for nothing, and a
// file node runs (`script`) is always code.
export function npmFileReadability(path, text, script = false) {
  const encoding = npmTextEncoding(text)
  if (encoding.kind === 'binary') return { ...encoding, category: 'binary', longest: 0, longLines: 0, average: 0, inlineMap: 0, obfuscation: null }
  let inlineMap = 0, longChars = 0, longLines = 0, longest = 0
  for (let at = 0; at <= text.length;) {
    const next = text.indexOf('\n', at)
    const end = next === -1 ? text.length : next
    const length = end - at - (text[end - 1] === '\r' ? 1 : 0)
    if (SOURCE_MAP_COMMENT.test(text.slice(at, at + 64)) && INLINE_SOURCE_MAP.test(text.slice(at, end))) inlineMap += length
    else {
      if (length > NPM_LONG_LINE) {
        longLines++
        longChars += length
      }
      longest = Math.max(longest, length)
    }
    at = end + 1
  }
  // A source map's names and sources and prose's examples don't run.
  const map = !script && SOURCE_MAP.test(path), prose = !script && NPM_PROSE.test(path)
  const obfuscation = prose || map ? null : npmObfuscation(text)
  const read = { ...encoding, longest, longLines, average: 0, inlineMap, obfuscation }
  if (map) return { ...read, category: 'map' }
  if (prose) return { ...read, category: inlineMap > 0 ? 'inline-map' : encoding.kind }
  if (longLines === 0) {
    // With no line longer than MINIFIED_AVERAGE, the code can't average more.
    const language = minifiable(path, script)
    const average = language !== null && longest > MINIFIED_AVERAGE ? minifiedAverage(text, language) : 0
    return { ...read, average, category: inlineMap > 0 ? 'inline-map' : average > 0 ? 'minified' : encoding.kind }
  }
  if (longChars / (text.length - inlineMap) < .5 && !MINIFIED_NAME.test(path)) return { ...read, category: 'long' }
  return { ...read, category: inlineMap > 0 ? 'inline-map' : 'minified' }
}

// A file with long lines is tagged by its encoding.
export const npmTaggedCategory = readability => readability.category === 'long' ? readability.kind : readability.category

// A file's labels: its character labels and long lines, then its category,
// though ASCII/UTF-8 only when nothing else is flagged.
export function npmReadabilityLabels(readability) {
  const flags = [...characterLabels(readability.controls),
    ...readability.longLines > 0 && ['long', 'minified', 'inline-map'].includes(readability.category) ? ['long'] : []]
  const category = npmTaggedCategory(readability)
  return READABILITY.get(category).mark || flags.length === 0 ? [...flags, category] : flags
}

// Long lines warn only where unexpected; in minified code they're a notice.
export const npmLabelMark = (readability, label) => label === 'long' && readability.category !== 'long' ? 'notice' : READABILITY.get(label).mark

// `short` is the file tree's tag; `warn` is for what to look into, `notice`
// for what is hard to review by reading either way.
export const READABILITY = new Map([
  ['binary', { name: 'Binary', tag: 'Binary', mark: 'warn' }],
  ['controls', { name: 'Control chars', tag: 'Controls', mark: 'warn' }],
  ['invisible', { name: 'Invisible chars', tag: 'Invisible', mark: 'warn' }],
  ['mixed-script', { name: 'Mixed scripts', tag: 'Look-alikes', mark: 'warn' }],
  ['long', { name: 'Long lines', tag: 'Long lines', mark: 'warn' }],
  ['minified', { name: 'Minified', tag: 'Minified', short: 'Min', mark: 'notice' }],
  ['map', { name: 'Source maps', tag: 'Map', mark: 'notice' }],
  ['inline-map', { name: 'Inline source maps', tag: 'Inline map', mark: 'notice' }],
  ['utf8', { name: 'UTF-8', tag: 'UTF-8', mark: null }],
  ['ascii', { name: 'ASCII', tag: 'ASCII', mark: null }],
])

// How many invisible characters hide something in a file, 0 for a stray few:
// what hides code or text in them writes each byte, or bit, as one. A list of
// emoji can hold dozens of the two selectors emoji take (VS15, VS16).
const HIDING = 16
const HIDING_SELECTORS = 256
export function npmHiddenCharacters(readability) {
  let all = 0, others = 0
  for (const [point, times] of charactersOf(readability?.controls, 'invisible')) {
    all += times
    if (point !== 0xfe0e && point !== 0xfe0f) others += times
  }
  return others >= HIDING || all >= HIDING_SELECTORS ? all : 0
}

// npmTextEncoding's counts of one label's characters, `[point, times]`, most
// found first, told apart by code point.
const CONTROL = new RegExp(CONTROLS.source, 'u')
const labelOf = char => CONTROL.test(char) ? 'controls' : INVISIBLE.test(char) ? 'invisible' : 'mixed-script'
export const charactersOf = (controls, label) => [...controls ?? []]
  .filter(([point]) => labelOf(String.fromCodePoint(point)) === label).toSorted((a, b) => b[1] - a[1] || a[0] - b[0])
const characterLabels = controls => controls ? ['controls', 'invisible', 'mixed-script'].filter(label => charactersOf(controls, label).length > 0) : []

