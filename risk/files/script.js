// How a script's text is read, for risk's readers of a file
// (readability.js, runs-code.js, hosts.js): JavaScript's and CSS's strings,
// regular expressions and comments, set apart from their code, what of their
// blanks a minifier drops, which files are scripts node runs, and each
// offset's line.
import { stretched } from './characters.js'

// Code minified into lines shorter than NPM_LONG_LINE: outside its strings and
// comments (`/* @__PURE__ */`), its lines average more than anyone writes and
// next to none of its spaces are ones a minifier drops. Told only in what
// minifiers write, as GitHub Linguist tells minified files only in JavaScript
// and CSS, each by its strings and comments (matched in one pass, so that
// neither starts inside the other, a comment with the spaces around it) and
// the spaces it can do without.
export const MINIFIED_AVERAGE = 110
const MINIFIED_SPACES = .01
// What a regular expression set aside holds.
const REGEX = '\uE000'
// A template's text, after its backtick or a substitution's `}`, to its end
// or the next substitution's `${`.
const TEMPLATE_TEXT = String.raw`${stretched(String.raw`[^\x60\\$]|\\[\s\S]|\$(?!\{)`)}(?:\x60|\$\{|(?![\s\S]))`
// A string, to its quote or its line's end; and a regular expression's part:
// a character, an escape or a class, to its `]` or as far as it goes (its
// line's end), so it ends one way.
const STRING = quote => String.raw`${quote}${stretched(String.raw`[^${quote}\\\n]|\\(?:\r\n|[\s\S])`)}(?:${quote}|$)`
const REGEX_PART = () => String.raw`[^/\\[\n]|\\.|\[${stretched(String.raw`[^\]\\\n]|\\.`)}(?:\]|(?![^\\\n]|\\.))`
// JavaScript's strings, templates (to a substitution's `${`, as jsMatchAll
// reads one) and regular expressions (the first group) and its comments, a
// regular expression read where `context` (a lookbehind) says one starts.
// A hashbang, the file's first line (`#!/usr/bin/env node`), a comment, after
// a byte order mark too, which node's ES module loader drops first. A
// string's or template's escape may be a line continuation (`\` before a line
// break, CRLF's whole in a string, whose LF would end it).
// Linear on any text: a regular expression's context looked back on only
// before a `/`, a comment's leading blanks taken only from where they start,
// and what is left open read to where it would end, a string or a regular
// expression its line's end, a template or a comment the text's, rather than
// tried again from each later quote or slash; each run of their text read a
// stretch at a time (stretched), as one loop over megabytes runs out of stack.
const literalsSource = context => String.raw`((?=\/)${context}\/(?![/*])(?:${REGEX_PART()})${stretched(REGEX_PART)}(?:\/[a-z]*|(?=\\?$))|${STRING('"')}|${STRING("'")}|\x60${TEMPLATE_TEXT})`
  + String.raw`|(?<![ \t])[ \t]*(?:\/\*${stretched(String.raw`[^*]|\*(?!\/)`)}(?:\*\/|(?![\s\S]))|\/\/${stretched('.')}|(?<![\s\S])\uFEFF?#!${stretched('.')})[ \t]*`
// Where a keyword starts as a word of its own: after no character of a name
// (`elif`, `$if`, `#in`), nor a braced Unicode escape, which writes one
// (`a\u{61}if` is the name `aaif`), however many digits it has; looked back
// on only where a keyword is.
const WORD_STARTS = String.raw`(?<![\p{ID_Continue}$#])(?<!\\u\{[\da-fA-F]+\})`
// A regular expression first where a value starts (after `=>`, `...`, an
// operator or a keyword, not a property: `x.default/2`, `this.#in/2`), so a
// quote in it (`/["']/`) starts no string; after a `)` or `}` too where it
// closes a control-flow statement's condition or a block, as jsMatchAll reads
// one. A `++` or `--` is a postfix one, as JavaScript reads them in pairs,
// after which `/` divides (`i++ / 2`); an odd run of them ends in an operator
// (`a + /x/`, `a +++ /x/`).
const VALUE_STARTS = String.raw`(?<=(?:^|\.\.\.|[(,=:[!&|?{;>*/%^<~]|(?<!\+)(?:\+\+)*\+|(?<!-)(?:--)*-|(?<!\.)${WORD_STARTS}(?:await|case|default|delete|do|else|extends|in|instanceof|new|of|return|throw|typeof|void|yield))[ \t]*)`
// JavaScript's strings and regular expressions (the first group) and its
// comments, for a reader that sets them aside (runs-code.js, hosts.js), read
// through jsMatchAll, which tells a regular expression after a `)` or `}`
// from a division.
export const JS_STRING_OR_COMMENT = new RegExp(literalsSource(VALUE_STARTS), 'gmu')
const JS = {
  // Its literals, what one holds aside: a template's substitutions', and
  // what is read both ways past a `}` (jsMatchAll).
  * matchAll(text) {
    let end = 0
    for (const found of jsMatchAll(text)) {
      if (found.index < end) continue
      end = found.index + found[0].length
      yield found
    }
  },
  // Beside punctuation (`a, b`, `x = 1`), not between two words, as
  // JavaScript tells a word's characters (`return a`, `var π`, `var \u03c0`),
  droppable: /(?<![\p{ID_Continue}$\\\u200C\u200D])[ \t]+|[ \t]+(?![\p{ID_Continue}$\\\u200C\u200D])/gu,
  // nor between two `+`, two `-` or two `/` (`a+ +b` is no `a++b`, `a/ /b/`
  // no comment), nor after a regular expression before a word (`/a/ in b`).
  needed: (code, index, run) => ('+-/'.includes(code[index - 1]) && code[index + run.length] === code[index - 1])
    || (code[index - 2] === REGEX && /[\p{ID_Continue}$\\\u200C\u200D]/u.test(code[index + run.length])),
}
// A stylesheet's strings (the first group) and comments: no `//` comments, so
// `url(https://…)` is code. A string's escape may be a line continuation (`\`
// before a line break, CRLF's whole).
const CSS_STRING_OR_COMMENT = /("(?:[^"\\\n]|\\(?:\r\n|[\s\S]))*"|'(?:[^'\\\n]|\\(?:\r\n|[\s\S]))*')|[ \t]*\/\*[\s\S]*?\*\/[ \t]*/gu
const CSS = {
  matchAll: text => text.matchAll(CSS_STRING_OR_COMMENT),
  // Beside braces, `;`, `,`, `>`, parentheses, after `:` (`a { color: red }`)
  // and beside a selector's `+` or `~` (`.a + .b`), not those a selector or a
  // value needs (`.a .b`, `1px solid #fff`, `a :hover`),
  droppable: /(?<=[{};,:>(])[ \t]+|[ \t]+(?=[{};,>)!])|(?<=[+~])[ \t]+|[ \t]+(?=[+~])/gu,
  // nor beside `+` or `~` in parentheses (`calc(1px + var(--x))`) or in a
  // custom property's value, kept for a `calc()` to come (`--gap:1px + 2px`).
  needed: (code, index, run, depth) => /[+~]/u.test(code[index - 1] + code[index + run.length])
    && (depth > 0 || /^\s*--[^:]*:/u.test(code.slice(Math.max(...['{', ';', '}'].map(end => code.lastIndexOf(end, index))) + 1, index))),
}

// A `/` after a `)` or `}`, blanks between or none, that starts no comment: a
// regular expression's where the `)` closes a control-flow statement's
// condition (`if (x) /["]/.test(s)`, `while (i--) /'/.test(s)`) or the `}` a
// block, else a division's (`(a) / b`, `x = {} / 1`), told apart by the
// parentheses and braces before it, which no lookbehind can match.
const AFTER_CLOSE = String.raw`(?=\/)(?<=[)}][ \t]*)(\/)(?![/*])`
// A template's text after a substitution's `}` (the first group).
const TEMPLATE_REST = new RegExp(String.raw`(\}${TEMPLATE_TEXT})`, 'uy')
// What a `{` opens, by the code before it, blanks aside: a BLOCK (after `;`,
// `}`, `=>`, a condition's `)`, `else`, `do`, `try` or `finally`, in a block
// or first in the text), after which `/` starts a regular expression; a
// VALUE, an object literal (after an operator, `...`, a keyword on its line
// taking a value, or first in a substitution), after which it divides; or
// EITHER, as a function's, class's or label's body may be, as only a parse
// tells, TypeScript's after `>` or `void` among them (`(): Promise<void> {`,
// `extends A<B> {`, `(): void {`).
const BLOCK = 'block', EITHER = 'either', VALUE = 'value'
// Its keywords looked back on in the whole text, as WORD_STARTS reads one.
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
// Whether only blanks are before `at` on its line, where a regular
// expression may follow a `}` on a line before.
const LINE_START = /(?<=^[ \t]*)/muy
function startsLine(text, at) {
  LINE_START.lastIndex = at
  return LINE_START.test(text)
}
// Past a `/` after a `}` that is EITHER's, where a string, template or
// regular expression one reading holds the other may read as code: the rest
// read as any reading may, each of a reader's own matches in it (`own`), each
// string and template from each quote or backtick no backslash escapes to the
// next of its kind (ANY_LITERAL, a string to its line's end at most), and
// last the rest whole as a string's, template's or regular expression's
// text, so nothing node runs is hidden whichever way it reads it. Linear, as
// the literals of a kind never overlap.
const ANY_LITERAL = new RegExp(String.raw`(?<!\\)(${STRING('"')}|${STRING("'")}|\u0060${stretched(String.raw`[^\u0060\\]|\\[\s\S]`)}(?:\u0060|(?![\s\S])))`, 'gmu')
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
// A `(` opening a condition: after `if`, `while`, `for` (`for await` too) or
// `with` (its first group, the blanks after it its second), a word of its own
// (WORD_STARTS: not `elif(`, `a\u{61}if(`), not a property's name, blanks
// after its dot or none (`x.if(`, `x. if(`), nor one after a comment there
// (`x./* c */if(`), as jsMatchAll tells by the comment before it.
const CONDITION = new RegExp(String.raw`(?<=${WORD_STARTS}(?<!\.\s*)(if|while|with|for(?:\s+await)?)(\s*))\(`, 'uy')
// What a match that is neither a string nor a reader's own starts with: a
// comment's `//` or `/*`, or a hashbang, blanks before it.
const COMMENT = /^[ \t]*(?:\/[/*]|\uFEFF?#!)/u
// A property's dot before where it is looked back from, blanks between.
const DOT_BEFORE = /(?<=\.\s*)/uy
// The first character that is no blank.
const CODE = /\S/gu
// A template literal read (piece's `template`) as a match: from its start to
// `end`, its first group its pieces' text, each substitution's code left out
// (`/proc/${pid}/mem` read as `/proc/${}/mem`), and where each piece starts,
// there and in the text (`pieces`, as jsOffset reads them).
const templateFound = (text, { index, pieces, text: pieced }, end) => Object.assign([text.slice(index, end), pieced], { index, pieces })
// A template's piece (`found`, to a `${` or from a substitution's `}`, of
// `template` or the first of one): its text added to the template's, and
// where that ends, the template put in its place before what its
// substitutions hold (`templates.held`), all given back once none is open.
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
// What is held for the templates open where the text, or the reading of it,
// ends, each read to there.
function* ended(text, { open, held }) {
  for (const template of open) held[template.slot] = templateFound(text, template, text.length)
  yield* held
}
// Where `within` a literal's text (jsMatchAll's first group) is in the text:
// a template's, its substitutions' code left out, by where its pieces are.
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
// How jsMatchAll reads a text for a reader's alternatives (a pattern's
// source): by JS_STRING_OR_COMMENT's, theirs, AFTER_CLOSE and a brace last
// (`scan`, their groups `slash` and `brace`); at that `/`, by the same with a
// regular expression read wherever one starts (`regex`); and past it, by
// theirs alone (`own`, no first group). Each made once.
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
// Each of JavaScript's strings, regular expressions and comments in a text, as
// JS_STRING_OR_COMMENT matches them (the first group a string's, a
// template's, its substitutions' code left out (templateFound), or a
// regular expression's), and each match of a reader's `alternatives` (a
// pattern's source, read with JS_STRING_OR_COMMENT's flags) in its code, a
// substitution's too, in order, as matchAll finds them, a template before
// what its substitutions hold; but a regular expression after the `)`
// closing a control-flow statement's condition or the `}` closing a block
// read as one, by the parentheses and braces in the code before it
// (AFTER_CLOSE, a regular expression at a line's start too after a `}`), a
// reader's own matches' among them, a string's, a regular expression's or a
// comment's not; and past a `}` that may close either (braceKind's EITHER),
// the rest as readAny reads it, out of order.
// Linear on any text as JS_STRING_OR_COMMENT is: what is matched is never
// matched again, nor the code between read twice, but by readAny, once.
export function* jsMatchAll(text, alternatives = '') {
  const { scan, slash, brace, regex, own } = readerOf(alternatives)
  // Whether each parenthesis open opens a condition and whether the last one
  // closed did; what each brace open opens (braceKind), a substitution's where
  // its code starts; what the last `}` closed and where, while only blanks
  // and comments follow it; and how far the code is read.
  const braces = [], open = []
  let after = null, closed = false, read = 0
  // Each template open, and what is read while one is, held for it to come
  // first.
  const templates = { held: [], open: [] }
  // The last comment read: whether a property's dot is before it, blanks and
  // comments between, and where what follows it starts, blanks aside.
  let comment = { dot: false, next: -1 }
  for (let at = 0; ;) {
    scan.lastIndex = at
    const match = scan.exec(text)
    if (match === null) {
      yield* ended(text, templates)
      return
    }
    // The parentheses in the code before it, a reader's own match's among it.
    const code = text.slice(read, match.index)
    for (let closes = code.indexOf(')'), opens = code.indexOf('('); opens !== -1 || closes !== -1;) {
      if (closes === -1 || (opens !== -1 && opens < closes)) {
        const next = read + opens
        CONDITION.lastIndex = next
        const keyword = CONDITION.exec(text)
        // Not where its keyword starts right after a comment following a
        // property's dot.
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
      // What it closes; a substitution's end, its template's text next.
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
    // A division, its `/` code.
    if (found === null) {
      at = match.index + 1
      continue
    }
    // A string's, a regular expression's or a comment's text no code; a
    // template's to a substitution's `${`, its code next, the template
    // whole where it ends, before what its substitutions hold.
    const end = found.index + found[0].length
    if (found[1] !== undefined) {
      read = at = end
      after = null
      if (template !== null || (found[1][0] === '\u0060' && found[1].endsWith('${'))) {
        yield* piece(text, found, template, templates, braces)
        continue
      }
    } else if (COMMENT.test(found[0])) {
      // As the comment before it says where only blanks are between them.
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
// A stylesheet's by its name, else JavaScript's for a script by its name, or
// for any other where node runs it as one (`script`).
export const minifiable = (path, script = false) => /\.css$/iu.test(path) ? CSS : script || /\.[cm]?js$/iu.test(path) ? JS : null
// How much of a text is read for how its lines are minified: their average
// is told by as much of them, and a text of millions of lines is read no
// further.
const MINIFIED_READ = 4 * 1024 * 1024
// Its code's lines' average length where they are minified into short ones,
// else 0, told by its first MINIFIED_READ characters.
export function minifiedAverage(whole, { matchAll, droppable, needed }) {
  const text = whole.length > MINIFIED_READ ? whole.slice(0, whole.lastIndexOf('\n', MINIFIED_READ) + 1 || MINIFIED_READ) : whole
  // Its lines of code alone, as long as what is on them: a comment set aside
  // leaves nothing but its line breaks, a string or template `""` and its, a
  // regular expression `/REGEX/`, so the code either side stays apart.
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
  let depth = 0, dropped = 0, scanned = 0
  for (const { 0: run, index } of code.matchAll(droppable)) {
    for (; scanned < index; scanned++) depth = Math.max(0, depth + (code[scanned] === '(' ? 1 : code[scanned] === ')' ? -1 : 0))
    if (!needed(code, index, run, depth)) dropped += run.length
  }
  return lines.length > 0 && length > MINIFIED_AVERAGE * lines.length && dropped < MINIFIED_SPACES * length ? Math.round(length / lines.length) : 0
}

// JavaScript or TypeScript (a declaration file too, which node runs as any
// other), or a script run by node by its hashbang (`bin/cli`, with no
// extension), a byte order mark before it or not, as node runs one after it
// as an ES module (in a `"type": "module"` package).
const SCRIPT = /\.[cm]?[jt]sx?$/iu
const NODE_HASHBANG = new RegExp(String.raw`^\uFEFF?#!${stretched('.')}\bnode\b`, 'u')
// Whether a file (its path and text) is a script, as SCRIPT and NODE_HASHBANG
// tell, or as node runs it whatever its name (`script`, npm/files.js
// npmLoadedScripts).
export const npmIsScript = (path, text, script = false) => typeof text === 'string' && (script || SCRIPT.test(path) || NODE_HASHBANG.test(text))
// How many places a file is told doing a thing, the first ones, at most
// (runs-code.js, hosts.js): a file doing it on millions of lines is told by
// its first, and what it holds of them kept to a bound however many there
// are.
export const NPM_MAX_FOUND = 100
// Every how many line breaks one is kept where lineOf counts from.
const LINE_MARK = 1024
// Each offset in a text as its line: one more than the line breaks before it,
// counted on from the nearest of every LINE_MARKth, which alone are kept.
export function lineOf(text) {
  let marks = null
  return offset => {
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
    let breaks = (low - 1) * LINE_MARK + 1
    for (let at = text.indexOf('\n', marks[low - 1] + 1); at !== -1 && at < offset; at = text.indexOf('\n', at + 1)) breaks++
    return breaks + 1
  }
}

