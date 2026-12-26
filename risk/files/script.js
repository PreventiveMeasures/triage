// Reading scripts for risk's file readers: JavaScript's and CSS's strings,
// regexes and comments set apart from code, minification, which files node
// runs, and offsets' lines.
import { TEXT_ENDS, stretched } from './characters.js'

// Code minified into lines shorter than NPM_LONG_LINE: outside strings and
// comments, lines average more than anyone writes and next to no spaces are
// droppable. JavaScript and CSS only, as GitHub Linguist does.
export const MINIFIED_AVERAGE = 110
const MINIFIED_SPACES = .01
// Stands in for a regex's body once set aside.
const REGEX = '\uE000'
// A template's text up to its end or the next `${`.
const TEMPLATE_TEXT = String.raw`${stretched(String.raw`[^\x60\\$]|\\[\s\S]|\$(?!\{)`)}(?:\x60|\$\{|${TEXT_ENDS})`
// A string to its quote or line end; a regex's character, escape or class,
// which ends only one way.
const STRING = quote => String.raw`${quote}${stretched(String.raw`[^${quote}\\\n]|\\(?:\r\n|[\s\S])`)}(?:${quote}|$|${TEXT_ENDS})`
const REGEX_PART = () => String.raw`[^/\\[\n]|\\.|\[${stretched(String.raw`[^\]\\\n]|\\.`)}(?:\]|(?![^\\\n]|\\.))`
// Strings, templates (to a `${`) and regexes (the first group, where `context`
// says one starts), comments (with the blanks around them, those between two
// the first's) and a hashbang (past a BOM). Linear on any text:
// lookbehinds only at a `/`, and an unclosed literal reads to its line's or the text's end.
const literalsSource = context => String.raw`((?=\/)${context}\/(?![/*])(?:${REGEX_PART()})${stretched(REGEX_PART)}(?:\/[a-z]*|(?=\\?$))|${STRING('"')}|${STRING("'")}|\x60${TEMPLATE_TEXT})`
  + String.raw`|(?:(?<![ \t])[ \t]+)?(?:\/\*${stretched(String.raw`[^*]|\*(?!\/)`)}(?:\*\/|(?![\s\S]))|\/\/${stretched('.')}|(?<![\s\S])\uFEFF?#!${stretched('.')})[ \t]*`
// A keyword as a word of its own: not after a name's character or a braced
// Unicode escape (`a\u{61}if` is the name `aaif`).
const WORD_STARTS = String.raw`(?<![\p{ID_Continue}$#])(?<!\\u\{[\da-fA-F]+\})`
// Where a value starts, so a `/` there begins a regex (not `x.default/2`).
// `++`/`--` pair up as postfix, after which `/` divides; an odd run of `+`
// ends in an operator (`a +++ /x/`). jsMatchAll handles `)` and `}`.
const VALUE_STARTS = String.raw`(?<=(?:^|\.\.\.|[(,=:[!&|?{;>*/%^<~]|(?<!\+)(?:\+\+)*\+|(?<!-)(?:--)*-|(?<!\.)${WORD_STARTS}(?:await|case|default|delete|do|else|extends|in|instanceof|new|of|return|throw|typeof|void|yield))[ \t]*)`
// Read through jsMatchAll, which tells a regex after `)` or `}` from a division.
export const JS_STRING_OR_COMMENT = new RegExp(literalsSource(VALUE_STARTS), 'gmu')
const JS = {
  // Literals not nested in another (substitutions, readAny's overlaps).
  * matchAll(text) {
    let end = 0
    for (const found of jsMatchAll(text)) {
      if (found.index < end) continue
      end = found.index + found[0].length
      yield found
    }
  },
  // Blanks beside punctuation, not between two words,
  droppable: /(?<![\p{ID_Continue}$\\\u200C\u200D])[ \t]+|[ \t]+(?![\p{ID_Continue}$\\\u200C\u200D])/gu,
  // nor between two `+`, `-` or `/` (`a+ +b`), nor between a regex and a word.
  needed: (code, index, run) => ('+-/'.includes(code[index - 1]) && code[index + run.length] === code[index - 1])
    || (code[index - 2] === REGEX && /[\p{ID_Continue}$\\\u200C\u200D]/u.test(code[index + run.length])),
}
// CSS has no `//` comments, so `url(https://…)` is code.
const CSS_STRING_OR_COMMENT = new RegExp(String.raw`(${STRING('"')}|${STRING("'")})|(?:(?<![ \t])[ \t]+)?\/\*[\s\S]*?(?:\*\/|(?![\s\S]))[ \t]*`, 'gmu')
const CSS = {
  matchAll: text => text.matchAll(CSS_STRING_OR_COMMENT),
  // Blanks beside punctuation, not those a selector or value needs (`.a .b`),
  droppable: /(?<=[{};,:>(+~])[ \t]+|(?<![ \t])[ \t]+(?=[{};,>)!+~])/gu,
  // nor `+`/`~` in parentheses (`calc(1px + 2px)`) or a `custom` property's value.
  needed: (code, index, run, depth, custom) => (depth > 0 || custom) && /[+~]/u.test(code[index - 1] + code[index + run.length]),
}

// A `/` after `)` or `}`: a regex after a condition or block (`if (x) /"/`),
// else a division. Only the bracket tracking in jsMatchAll can tell.
const AFTER_CLOSE = String.raw`(?=\/)(?<=[)}][ \t]*)(\/)(?![/*])`
const TEMPLATE_REST = new RegExp(String.raw`(\}${TEMPLATE_TEXT})`, 'uy')
// What a `{` opens, by the code before it: a BLOCK, after which `/` starts a
// regex; a VALUE (object literal), after which it divides; or EITHER, where
// only a parse could tell (function bodies, TypeScript's `(): void {`).
const BLOCK = 'block', EITHER = 'either', VALUE = 'value'
const BLOCK_AFTER = new RegExp(String.raw`(?<=[;}]|=>|${WORD_STARTS}(?:else|do|try|finally))`, 'uy')
const VALUE_AFTER = /(?:[=([,?!~%^&|*/<]|\.\.\.|(?<!\+)(?:\+\+)*\+|(?<!-)(?:--)*-)$/u
const KEYWORD_AFTER = new RegExp(String.raw`(?<=(?<!\.)${WORD_STARTS}(?:typeof|delete|in|instanceof|new|case|return|throw))`, 'uy')
const ends = (pattern, text, at) => {
  pattern.lastIndex = at
  return pattern.test(text)
}
function braceKind(text, at, read, closed, enclosing) {
  let code = at
  while (code > read && /\s/u.test(text[code - 1])) code--
  if (code === read) return read === 0 ? BLOCK : read === enclosing?.code ? VALUE : EITHER
  const before = text.slice(Math.max(read, code - 11), code)
  if (ends(BLOCK_AFTER, text, code) || (closed && before.endsWith(')')) || (enclosing === BLOCK && before.endsWith('{'))) return BLOCK
  return VALUE_AFTER.test(before) || (ends(KEYWORD_AFTER, text, code) && !text.slice(code, at).includes('\n')) ? VALUE : EITHER
}
// A regex may follow a `}` from a previous line.
const LINE_START = /(?<=^[ \t]*)/muy
function startsLine(text, at) {
  LINE_START.lastIndex = at
  return LINE_START.test(text)
}
// Past an ambiguous `/` after an EITHER `}`, each reading may hide code from
// the other: yield every possible literal, the reader's own matches, and the
// rest whole, out of order. Linear, as literals of a kind never overlap.
const ANY_LITERAL = new RegExp(String.raw`(?<!\\)(${STRING('"')}|${STRING("'")}|\u0060${stretched(String.raw`[^\u0060\\]|\\[\s\S]`)}(?:\u0060|${TEXT_ENDS}))`, 'gmu')
const REST = new RegExp(`(${stretched(String.raw`[\s\S]`)})`, 'uy')
function* readAny(text, own, from) {
  const next = (pattern, at) => {
    if (pattern === null) return null
    pattern.lastIndex = at
    return pattern.exec(text)
  }
  for (let literal = next(ANY_LITERAL, from), mine = next(own, from); literal !== null || mine !== null;) {
    if (mine === null || (literal !== null && literal.index <= mine.index)) {
      yield literal
      literal = next(ANY_LITERAL, literal.index + 1)
    } else {
      yield mine
      mine = next(own, mine.index + Math.max(mine[0].length, 1))
    }
  }
  REST.lastIndex = from
  yield REST.exec(text)
}
// A `(` opening a condition (keyword and blanks as groups); not a property
// (`x.if(`, or `x./* c */if(` as jsMatchAll tells).
const CONDITION = new RegExp(String.raw`(?<=${WORD_STARTS}(?<!\.\s*)(if|while|with|for(?:\s+await)?)(\s*))\(`, 'uy')
const COMMENT = /^[ \t]*(?:\/[/*]|\uFEFF?#!)/u
const DOT_BEFORE = /(?<=\.\s*)/uy
const CODE = /\S/gu
// A template as a match, its first group without substitutions' code
// (`/proc/${}/mem`), and `pieces` mapping its offsets for jsOffset.
const templateFound = (text, { index, pieces, text: pieced }, end) => Object.assign([text.slice(index, end), pieced], { index, pieces })
// Adds a piece of template text; when the template ends it takes its slot
// before what its substitutions held, all yielded once none is open.
function* piece(text, found, template, { open, held }, braces) {
  const end = found.index + found[0].length
  if (template === null) {
    template = { index: found.index, text: '', pieces: [], slot: held.length }
    open.push(template)
    held.push(null)
  }
  template.pieces.push([template.text.length, found.index])
  template.text += found[1]
  if (found[1].endsWith('${')) braces.push({ code: end, template })
  else {
    held[template.slot] = templateFound(text, open.pop(), end)
    if (open.length === 0) yield* held.splice(0)
  }
}
function* ended(text, { open, held }) {
  for (const template of open) held[template.slot] = templateFound(text, template, text.length)
  yield* held
}
// The text offset of `within` a literal's first group.
export function jsOffset({ index, pieces }, within) {
  if (pieces === undefined) return index + within
  let high = pieces.length, low = 0
  while (low < high) {
    const middle = (low + high) >> 1
    if (pieces[middle][0] <= within) low = middle + 1
    else high = middle
  }
  return pieces[low - 1][1] + within - pieces[low - 1][0]
}
// Per `alternatives`, cached: `scan` (literals, theirs, AFTER_CLOSE's `slash`,
// then `brace`), `regex` for a regex at any `/`, and `own` for theirs alone.
const READERS = new Map()
function readerOf(alternatives) {
  let reader = READERS.get(alternatives)
  if (!reader) {
    const theirs = alternatives === '' ? '' : `|${alternatives}`
    const scan = new RegExp(`${JS_STRING_OR_COMMENT.source}${theirs}|${AFTER_CLOSE}|([{}])`, 'gmu')
    const groups = new RegExp(`${scan.source}|`, 'u').exec('').length
    reader = { scan, slash: groups - 2, brace: groups - 1, regex: new RegExp(`${literalsSource('')}${theirs}`, 'muy'),
      own: alternatives === '' ? null : new RegExp(`(?!)()${theirs}`, 'gmu') }
    READERS.set(alternatives, reader)
  }
  return reader
}
// Each string, regex and comment (first group: the literal's text), plus
// each match of `alternatives` in code, in order, a template before what its
// substitutions hold. Past an ambiguous `}` it falls back to readAny. Linear.
export function* jsMatchAll(text, alternatives = '') {
  const { scan, slash, brace, regex, own } = readerOf(alternatives)
  // Open parens (whether conditions) and braces (braceKind, or a template's
  // substitution); what the last `}` closed while only blanks follow it.
  const braces = [], open = []
  let after = null, closed = false, read = 0
  // Matches inside an open template wait for the template to be yielded first.
  const templates = { held: [], open: [] }
  // The last comment: whether a property's dot precedes it, and where code resumes.
  let comment = { dot: false, next: -1 }
  for (let at = 0; ;) {
    scan.lastIndex = at
    const match = scan.exec(text)
    if (match === null) {
      yield* ended(text, templates)
      return
    }
    // Track parentheses in the code before this match.
    const code = text.slice(read, match.index)
    for (let closes = code.indexOf(')'), opens = code.indexOf('('); opens !== -1 || closes !== -1;) {
      if (closes === -1 || (opens !== -1 && opens < closes)) {
        const next = read + opens
        CONDITION.lastIndex = next
        const keyword = CONDITION.exec(text)
        // Not a keyword right after a comment following a property's dot.
        open.push(keyword !== null && !(comment.dot && comment.next === next - keyword[2].length - keyword[1].length))
        opens = code.indexOf('(', opens + 1)
      } else {
        closed = open.pop() === true
        closes = code.indexOf(')', closes + 1)
      }
    }
    if (after !== null && /\S/u.test(code.slice(read < after.end ? 1 : 0))) after = null
    const opened = match[brace] === '{' ? braceKind(text, match.index, read, closed, braces.at(-1)) : null
    read = match.index
    let found = match, template = null
    if (opened !== null) {
      braces.push(opened)
      at = match.index + 1
      continue
    }
    if (match[brace] !== undefined) {
      // A substitution's `}` resumes its template's text.
      const kind = braces.pop() ?? EITHER
      at = match.index + 1
      if (typeof kind === 'string') {
        after = { kind, end: at }
        continue
      }
      TEMPLATE_REST.lastIndex = match.index
      found = TEMPLATE_REST.exec(text)
      template = kind.template
    } else if (match[slash] !== undefined || (after !== null && match[1]?.[0] === '/' && startsLine(text, match.index))) {
      // A value's `}` divides on its line alone: past it, it may end a
      // statement, as a type's does in TypeScript (`type T = {}`).
      const kind = match[slash] === undefined && after.kind !== BLOCK ? EITHER : after?.kind ?? (closed ? BLOCK : VALUE)
      if (kind === EITHER) {
        yield* ended(text, templates)
        yield* readAny(text, own, match.index + 1)
        return
      }
      regex.lastIndex = match.index
      found = kind === VALUE ? null : match[slash] === undefined ? match : regex.exec(text)
    }
    // A division.
    if (found === null) {
      at = match.index + 1
      continue
    }
    // A template up to a `${` continues with its substitution's code.
    const end = found.index + found[0].length
    if (found[1] !== undefined) {
      read = at = end
      after = null
      if (template !== null || (found[1][0] === '\u0060' && found[1].endsWith('${'))) {
        yield* piece(text, found, template, templates, braces)
        continue
      }
    } else if (COMMENT.test(found[0])) {
      // Consecutive comments share the first one's dot.
      DOT_BEFORE.lastIndex = found.index
      const dot = comment.next === found.index + found[0].search(/\S/u) ? comment.dot : DOT_BEFORE.test(text)
      CODE.lastIndex = end
      comment = { dot, next: CODE.exec(text)?.index ?? text.length }
      read = end
    } else after = null
    if (templates.open.length > 0) templates.held.push(found)
    else yield found
    at = Math.max(end, found.index + 1)
  }
}
export const minifiable = (path, script = false) => /\.css$/iu.test(path) ? CSS : script || /\.[cm]?js$/iu.test(path) ? JS : null
// Enough to tell the average; a text of millions of lines is read no further.
const MINIFIED_READ = 4 * 1024 * 1024
// The average line length of code minified into short lines, else 0.
export function minifiedAverage(whole, { matchAll, droppable, needed }) {
  const text = whole.length > MINIFIED_READ ? whole.slice(0, whole.lastIndexOf('\n', MINIFIED_READ) + 1 || MINIFIED_READ) : whole
  // Comments keep only their line breaks; literals shrink to `""` or `/REGEX/`
  // so the code either side stays apart.
  const parts = []
  let from = 0
  for (const { 0: match, 1: string, index } of matchAll(text)) {
    parts.push(text.slice(from, index), string === undefined ? '' : string[0] === '/' ? `/${REGEX}/` : '""', match.replaceAll(/[^\n]/gu, ''))
    from = index + match.length
  }
  parts.push(text.slice(from))
  const lines = parts.join('').replaceAll(/^[ \t]+/gmu, '')
    .split('\n').filter(line => line.trim() !== '')
  const code = lines.join('\n'), length = code.length - (lines.length - 1)
  // Counted by character: a run aligning `=` is as many spaces as it is wide.
  // `custom`: whether a custom property's value is read, by what is before a statement's first `:`.
  let custom = null, depth = 0, dropped = 0, scanned = 0, start = 0
  for (const { 0: run, index } of code.matchAll(droppable)) {
    for (; scanned < index; scanned++) {
      depth = Math.max(0, depth + (code[scanned] === '(' ? 1 : code[scanned] === ')' ? -1 : 0))
      if ('{;}'.includes(code[scanned])) [custom, start] = [null, scanned + 1]
      else if (code[scanned] === ':') custom ??= /^\s*--/u.test(code.slice(start, scanned))
    }
    if (!needed(code, index, run, depth, custom)) dropped += run.length
  }
  return lines.length > 0 && length > MINIFIED_AVERAGE * lines.length && dropped < MINIFIED_SPACES * length ? Math.round(length / lines.length) : 0
}

// JavaScript or TypeScript (node runs .d.ts too), or a hashbang of node or of
// another that runs it, which node honours after a BOM in an ES module.
const SCRIPT = /\.[cm]?[jt]sx?$/iu
const NODE_HASHBANG = new RegExp(String.raw`^\uFEFF?#!${stretched('.')}\b(?:node(?:js)?|bun|deno|tsx|ts-node)\b`, 'u')
// `script`: node runs it whatever its name (npm/files.js npmLoadedScripts).
export const npmIsScript = (path, text, script = false) => typeof text === 'string' && (script || SCRIPT.test(path) || NODE_HASHBANG.test(text))
// A shell script by its extension or startup file name.
const SHELL_SCRIPT = /(?:\.(?:sh|bash|zsh|ksh|mksh|dash|ash|csh|tcsh|fish|command|bat|cmd|ps1|psm1)|(?:^|[\\/])\.(?:bashrc|zshrc|zshenv|zlogin|bash_profile|bash_login|zprofile|profile))$/iu
export const npmNamesShell = path => SHELL_SCRIPT.test(path)
// Places reported per finding, keeping memory bounded on huge files.
export const NPM_MAX_FOUND = 100
// lineOf keeps every LINE_MARKth line break and counts on from the nearest, and
// the last line told, as many offsets may be on one of a megabyte.
const LINE_MARK = 1024
export function lineOf(text) {
  let last = { from: 0, to: -1, line: 1 }, marks = null
  return offset => {
    if (offset > last.from && offset <= last.to) return last.line
    if (!marks) {
      marks = []
      for (let at = text.indexOf('\n'), count = 0; at !== -1; at = text.indexOf('\n', at + 1), count++) if (count % LINE_MARK === 0) marks.push(at)
    }
    let high = marks.length, low = 0
    while (low < high) {
      const middle = (low + high) >> 1
      if (marks[middle] < offset) low = middle + 1
      else high = middle
    }
    if (low === 0) return 1
    let breaks = (low - 1) * LINE_MARK + 1, from = marks[low - 1], to = text.indexOf('\n', from + 1)
    for (; to !== -1 && to < offset; to = text.indexOf('\n', to + 1)) {
      breaks++
      from = to
    }
    last = { from, to: to === -1 ? text.length : to, line: breaks + 1 }
    return last.line
  }
}

