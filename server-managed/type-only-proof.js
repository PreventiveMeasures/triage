// Whether a pair of compared files (`{ path, text }`, null for a side not there)
// changed in types alone: typeOnlyStamped as compareTrees stamps `typeOnly`, and
// typeOnlyRuns for declaration files whose runtime lines changed, telling those
// lines as `[from, to)` ranges counted from zero. A file's own source map comment
// (as tsc writes with a declaration map) counts as types (withoutOwnMap).
import { stripTypeScriptTypes } from 'node:module'
import { compareTrees, proveTypeOnly } from '@preventive/compare'
import { parseSync } from 'oxc-parser'

// A declaration file as compareTrees takes one: `.d.ts`, `.d.mts`, `.d.cts`,
// and `.d.css.ts` for a `.css` file's.
const DECLARATION = /\.d\.(?:[^./]+\.)?[cm]?ts$/u
// A comment that may be a directive (`/// <reference .../>`) or a pragma
// (`//# sourceMappingURL=`, and its legacy `//@` and block forms).
const STEERING = /^\/(?:\/\/|[/*][#@])/u
const BLANK = /^\s*$/u

const tree = file => (file ? [{ name: file.path, data: file.text }] : [])

// Drops a last line of exactly `//# sourceMappingURL=<own name>.map`. Only plain
// names count: one holding a line terminator would end the comment within it,
// and what follows would run.
const PLAIN_NAME = /^[A-Za-z0-9._-]+$/u
const plainName = path => {
  const name = path.slice(path.lastIndexOf('/') + 1)
  return PLAIN_NAME.test(name) ? name : null
}
function withoutOwnMap(file) {
  if (file === null) return null
  const name = plainName(file.path)
  if (name === null) return file
  const comment = `//# sourceMappingURL=${name}.map`
  for (const last of [comment, `${comment}\n`]) {
    const before = file.text.endsWith(last) ? file.text.slice(0, -last.length) : null
    if (before !== null && (before === '' || before === '\uFEFF' || before.endsWith('\n'))) return { ...file, text: before }
  }
  return file
}

// Two the same but for their own source map comments changed nothing else:
// in types alone, where each is a declaration file proven to hold types alone.
export function typeOnlyStamped(from, to) {
  const [base, other] = [from, to].map(withoutOwnMap)
  const changes = compareTrees(tree(base), tree(other), { paths: 'keys', lines: false, renames: Number.MIN_VALUE })
  if (changes.length > 0) return changes.every(change => change.typeOnly === true)
  return [base, other].every(file => file !== null && DECLARATION.test(file.path) && proveTypeOnly(file.text).proven)
}

// Every enum, also within namespaces or `declare global`: stripping erases one
// whole, yet tsc inlines const enum members where they are read (and they may be
// computed from any enum's), so a change to one changes what runs elsewhere.
function enumsOf(program) {
  const found = [], lists = [program.body]
  while (lists.length > 0) {
    for (const statement of lists.pop()) {
      let node = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement
      if (node?.type === 'TSEnumDeclaration') found.push(node)
      while (node?.type === 'TSModuleDeclaration') node = node.body
      if (node?.type === 'TSModuleBlock') lists.push(node.body)
    }
  }
  return found
}

// Merged line ranges holding what runs (statements stripping leaves non-blank,
// steering comments, enums), and triple-slash comments by whether they lead.
// Stripping blanks in place, so parser offsets hold; both start past a BOM.
function runLines(text) {
  const shift = text.startsWith('\uFEFF') ? 1 : 0
  const body = text.slice(shift)
  const code = stripTypeScriptTypes(body, { mode: 'strip' })
  const { program, comments } = parseSync('file.ts', body, { lang: 'ts', sourceType: 'module' })
  const kept = ({ start, end }) => code.slice(start, end)
  const steering = comments.filter(comment => STEERING.test(kept(comment)))
  const spans = [...program.hashbang ? [program.hashbang] : [], ...program.body.filter(statement => !BLANK.test(kept(statement))), ...steering, ...enumsOf(program)]
  const starts = [0]
  for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) starts.push(at + 1)
  const lineAt = offset => {
    let high = starts.length - 1, low = 0
    while (low < high) {
      const mid = Math.ceil((low + high) / 2)
      if (starts[mid] <= offset) low = mid
      else high = mid - 1
    }
    return low
  }
  const ranges = []
  for (const { start, end } of spans.toSorted((a, b) => a.start - b.start)) {
    const from = lineAt(shift + start), to = lineAt(shift + Math.max(start, end - 1)) + 1
    const last = ranges.at(-1)
    if (last && from <= last[1]) last[1] = Math.max(last[1], to)
    else ranges.push([from, to])
  }
  // A triple-slash directive steers only before the first statement.
  const first = program.body[0]?.start ?? Infinity
  const slashed = leads => new Set(steering.filter(comment => (comment.start < first) === leads).map(kept).filter(comment => comment.startsWith('///')))
  return { lines: ranges, leading: slashed(true), below: slashed(false) }
}

// A triple-slash comment leading `one` side but below a statement on the `other`
// steers on one alone, though a diff of its line shows no change.
const moved = (one, other) => [...one.leading].some(comment => !other.leading.has(comment) && other.below.has(comment))

// A declaration file's lines that run, as the proof tells them, but for its own
// map comment; null for any other file, or where they can't be told.
export function declarationRuns(path, text) {
  if (!DECLARATION.test(path)) return null
  try {
    return runLines(withoutOwnMap({ path, text }).text).lines
  } catch {
    return null
  }
}

// What a file's lines that run depend on besides its text: a declaration
// file's name, which its own map comment names, or '' where it is no plain
// name (withoutOwnMap); null for any other file.
export const runsName = path => (DECLARATION.test(path) ? plainName(path) ?? '' : null)

// `{ runs, otherRuns }` where each side there is a declaration file proven to
// hold types alone but for what runs, and no directive moved; else false.
export function typeOnlyRuns(...pair) {
  const [from, to] = pair.map(withoutOwnMap)
  const sides = [from, to].filter(file => file !== null)
  if (sides.length === 0 || !sides.every(file => DECLARATION.test(file.path))) return false
  try {
    if (!sides.every(file => proveTypeOnly(file.text).proven)) return false
    const [base, other] = [from, to].map(file => (file ? runLines(file.text) : null))
    if (base && other && (moved(base, other) || moved(other, base))) return false
    return { runs: base?.lines ?? [], otherRuns: other?.lines ?? [] }
  } catch {
    return false
  }
}
