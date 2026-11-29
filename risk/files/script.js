// How a script's text is read, for risk's readers of a file
// (readability.js, runs-code.js, hosts.js): JavaScript's and CSS's strings,
// regular expressions and comments, set apart from their code, what of their
// blanks a minifier drops, which files are scripts node runs, and each
// offset's line.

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
// JavaScript's strings, templates and regular expressions (the first group)
// and its comments, a regular expression read where `context` (a lookbehind)
// says one starts.
// A hashbang, the file's first line (`#!/usr/bin/env node`), a comment, after
// a byte order mark too, which node's ES module loader drops first. A
// string's or template's escape may be a line continuation (`\` before a line
// break, CRLF's whole).
// Linear on any text: a regular expression's context looked back on only
// before a `/`, a comment's leading blanks taken only from where they start,
// and what is left open read to where it would end, a string or a regular
// expression its line's end, a template or a comment the text's, rather than
// tried again from each later quote or slash.
const literalsSource = context => String.raw`((?=\/)${context}\/(?![/*])(?:[^/\\[\n]|\\.|\[(?:[^\]\\\n]|\\.)*(?:\]|(?=\\?$)))+(?:\/[a-z]*|(?=\\?$))|"(?:[^"\\\n]|\\(?:\r\n|[\s\S]))*(?:"|$)|'(?:[^'\\\n]|\\(?:\r\n|[\s\S]))*(?:'|$)|\x60(?:[^\x60\\]|\\(?:\r\n|[\s\S]))*(?:\x60|(?![\s\S])))|(?<![ \t])[ \t]*(?:\/\*[\s\S]*?(?:\*\/|(?![\s\S]))|\/\/.*|(?<![\s\S])\uFEFF?#!.*)[ \t]*`
// A regular expression first where a value starts (after `=>`, `...`, an
// operator or a keyword, not a property: `x.default/2`, `this.#in/2`), so a
// quote in it (`/["']/`) starts no string; after a `)` too where it closes a
// control-flow statement's condition, as jsMatchAll reads one. A `++` or `--`
// is a postfix one, as JavaScript reads them in pairs, after which `/` divides
// (`i++ / 2`); an odd run of them ends in an operator (`a + /x/`, `a +++ /x/`).
const VALUE_STARTS = String.raw`(?<=(?:^|\.\.\.|[(,=:[!&|?{};>*/%^<~]|(?<!\+)(?:\+\+)*\+|(?<!-)(?:--)*-|(?<![\p{ID_Continue}$.#])(?:await|case|default|delete|do|else|extends|in|instanceof|new|of|return|throw|typeof|void|yield))[ \t]*)`
// JavaScript's strings and regular expressions (the first group) and its
// comments, for a reader that sets them aside (runs-code.js, hosts.js), read
// through jsMatchAll, which tells a regular expression after a `)` from a
// division.
export const JS_STRING_OR_COMMENT = new RegExp(literalsSource(VALUE_STARTS), 'gmu')
const JS = {
  matchAll: text => jsMatchAll(text),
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
export const CSS_STRING_OR_COMMENT = /("(?:[^"\\\n]|\\(?:\r\n|[\s\S]))*"|'(?:[^'\\\n]|\\(?:\r\n|[\s\S]))*')|[ \t]*\/\*[\s\S]*?\*\/[ \t]*/gu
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

// A `/` after a `)`, blanks between or none, that starts no comment: a regular
// expression's where the `)` closes a control-flow statement's condition (`if
// (x) /["]/.test(s)`, `while (i--) /'/.test(s)`), else a division's (`(a) /
// b`), told apart by the parentheses before it, which no lookbehind can
// match. Its group the last.
const AFTER_PARENTHESIS = String.raw`(?=\/)(?<=\)[ \t]*)(\/)(?![/*])`
// A `(` opening a condition: after `if`, `while`, `for` (`for await` too) or
// `with` (its first group, the blanks after it its second), a word of its own
// (not `elif(`), not a property's name, blanks after its dot or none (`x.if(`,
// `x. if(`), nor one after a comment there (`x./* c */if(`), as jsMatchAll
// tells by the comment before it.
const CONDITION = /(?<=(?<![\p{ID_Continue}$#])(?<!\.\s*)(if|while|with|for(?:\s+await)?)(\s*))\(/uy
// What a match that is neither a string nor a reader's own starts with: a
// comment's `//` or `/*`, or a hashbang, blanks before it.
const COMMENT = /^[ \t]*(?:\/[/*]|\uFEFF?#!)/u
// A property's dot before where it is looked back from, blanks between.
const DOT_BEFORE = /(?<=\.\s*)/uy
// The first character that is no blank.
const CODE = /\S/gu
// How jsMatchAll reads a text for a reader's alternatives (a pattern's
// source): by JS_STRING_OR_COMMENT's, theirs, and AFTER_PARENTHESIS last
// (`scan`, its group `slash`); and at that `/`, by the same with a regular
// expression read wherever one starts (`regex`). Each made once.
const READERS = new Map()
function readerOf(alternatives) {
  let reader = READERS.get(alternatives)
  if (!reader) {
    const theirs = alternatives === '' ? '' : `|${alternatives}`
    const scan = new RegExp(`${JS_STRING_OR_COMMENT.source}${theirs}|${AFTER_PARENTHESIS}`, 'gmu')
    reader = { scan, slash: new RegExp(`${scan.source}|`, 'u').exec('').length - 1, regex: new RegExp(`${literalsSource('')}${theirs}`, 'muy') }
    READERS.set(alternatives, reader)
  }
  return reader
}
// Each of JavaScript's strings, regular expressions and comments in a text, as
// JS_STRING_OR_COMMENT matches them (the first group a string's, a template's
// or a regular expression's), and each match of a reader's `alternatives` (a
// pattern's source, read with JS_STRING_OR_COMMENT's flags) in its code, in
// order from `from` on, as matchAll finds them; but a regular expression
// after the `)` closing a control-flow statement's condition read as one, by
// the parentheses in the code before it (AFTER_PARENTHESIS), a reader's own
// matches' among them, a string's, a regular expression's or a comment's not.
// Linear on any text as JS_STRING_OR_COMMENT is: what is matched is never
// matched again, nor the code between read twice. A reader that reads on past
// a match itself goes on from there by passing where to next(), what is
// between read as no code: a template's own end, as JS_STRING_OR_COMMENT's
// template ends at its first backtick, a template nested in it unread.
export function* jsMatchAll(text, alternatives = '', from = 0) {
  const { scan, slash, regex } = readerOf(alternatives)
  // Whether each parenthesis open opens a condition and whether the last one
  // closed did; and how far the code is read.
  const open = []
  let closed = false, read = from
  // The last comment read: whether a property's dot is before it, blanks and
  // comments between, and where what follows it starts, blanks aside.
  let comment = { dot: false, next: -1 }
  for (let at = from; ;) {
    scan.lastIndex = at
    const match = scan.exec(text)
    if (match === null) return
    // The parentheses in the code before it, a reader's own match's among it,
    // sought in that code alone, so a reader started anywhere reads no further.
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
    read = match.index
    let found = match
    if (match[slash] !== undefined) {
      regex.lastIndex = match.index
      found = closed ? regex.exec(text) : null
    }
    // A division, its `/` code.
    if (found === null) {
      at = match.index + 1
      continue
    }
    // A string's, a regular expression's or a comment's text no code.
    const end = found.index + found[0].length
    if (found[1] !== undefined) read = end
    else if (COMMENT.test(found[0])) {
      // As the comment before it says where only blanks are between them.
      DOT_BEFORE.lastIndex = found.index
      const dot = comment.next === found.index + found[0].search(/\S/u) ? comment.dot : DOT_BEFORE.test(text)
      CODE.lastIndex = end
      comment = { dot, next: CODE.exec(text)?.index ?? text.length }
      read = end
    }
    const to = yield found
    at = Math.max(end, found.index + 1)
    if (to > at) at = read = to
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
const NODE_HASHBANG = /^\uFEFF?#!.*\bnode\b/u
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

