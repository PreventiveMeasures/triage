// Template literals for Prism's JavaScript family, found by scanning: Prism's regex nests
// `${…}` two deep at most, so a lit template ending at the wrong brace inverts the highlighting
// to the end of the file. Where the scan leaves one open, Prism's own pattern takes over.

// Stack entries: a template, or a `${…}` counting its braces not closed yet.
const TEMPLATE = -1

// What ends a line comment and a regex literal; a string stops at the first two only.
const LINE_END = /[\n\r\u2028\u2029]/gu

function isLineEnd(c) {
  return c === '\n' || c === '\r' || c === '\u2028' || c === '\u2029'
}

// A quoted string stops at a line end too, so a stray quote costs a line at most.
function quotedEnd(text, at) {
  const quote = text[at]
  for (let i = at + 1; i < text.length; i++) {
    const c = text[i]
    if (c === quote) return i + 1
    if (c === '\n' || c === '\r') return i
    if (c === '\\') i += text.startsWith('\r\n', i + 1) ? 2 : 1
  }
  return text.length
}

// Whether a `/` may start a regex rather than divide: Prism's rule, or after a keyword leaving
// an operand to come; never after a postfix `++` / `--`. In JSX and TSX not at a closing tag's
// `</`, which in JavaScript is a comparison with a regex (`i</x/.exec(s).index`).
const DIVIDES_AFTER = /[$\w\u00A0-\uFFFF.'"`)\]]/u
const KEYWORD_BEFORE = /(?:^|[^$\w\u00A0-\uFFFF.])(?:await|case|delete|do|else|in|instanceof|new|of|return|throw|typeof|void|yield)$/u
const JSX_CLOSE_REST = /\s*(?:[\p{ID_Start}$_][\p{ID_Continue}$.:-]*\s*)?>/uy

// Whether the grammar being scanned is JSX or TSX: set by each scan.
let jsx = false

function regexMayStart(text, at) {
  JSX_CLOSE_REST.lastIndex = at + 1
  if (jsx && text[at - 1] === '<' && JSX_CLOSE_REST.test(text)) return false
  let i = at - 1
  while (i >= 0 && /\s/u.test(text[i])) i--
  if (i < 0) return true
  if ((text[i] === '+' || text[i] === '-') && text[i - 1] === text[i]) return false
  if (!DIVIDES_AFTER.test(text[i])) return true
  return KEYWORD_BEFORE.test(text.slice(Math.max(0, i - 10), i + 1))
}

// What may follow a regex literal past its flags; anything else makes it a division with a
// slash further on: `${/a/ / 2}/${n}`.
const REGEX_FOLLOWED = /[a-z]*[^\S\n\r\u2028\u2029]*(?:$|[\n\r\u2028\u2029,.;:})\]?&|+\-*%=!^<>]|\/[/*]|in(?:stanceof)?(?![$\w]))/uy

// Where the last would-be regex that wasn't one stopped: a `/` before that divides, so a long
// line of `(/[` isn't rescanned from every slash.
let regexFailedAt = -1

// Past the comment or regex literal a `/` starts, or past the `/` alone when it divides.
function slashEnd(text, at) {
  const next = text[at + 1]
  if (next === '/') {
    LINE_END.lastIndex = at
    return LINE_END.exec(text)?.index ?? text.length
  }
  if (next === '*') {
    const end = text.indexOf('*/', at + 2)
    return end === -1 ? text.length : end + 2
  }
  if (at < regexFailedAt || !regexMayStart(text, at)) return at + 1
  let i = at + 1
  for (let inClass = false; i < text.length; i++) {
    const c = text[i]
    if (isLineEnd(c) || (c === '\\' && isLineEnd(text[i + 1]))) break
    if (c === '\\') i++
    else if (inClass) inClass = c !== ']'
    else if (c === '[') inClass = true
    else if (c === '/') {
      REGEX_FOLLOWED.lastIndex = i + 1
      if (REGEX_FOLLOWED.test(text)) return i + 1
      break
    }
  }
  regexFailedAt = i
  return at + 1
}

// Past a string, comment or regex at `at`, which can hide a backtick or a brace; else one character.
function codeStep(text, at) {
  const c = text[at]
  if (c === '"' || c === "'") return quotedEnd(text, at)
  if (c === '/') return slashEnd(text, at)
  return at + 1
}

// Past the backtick or brace closing what `stack` holds open, or -1 when the text ends first.
function closeEnd(text, at, stack) {
  while (stack.length > 0 && at < text.length) {
    const top = stack.length - 1
    const c = text[at]
    if (stack[top] === TEMPLATE) {
      if (c === '\\') at += 2
      else if (c === '`') { stack.pop(); at++ }
      else if (c === '$' && text[at + 1] === '{') { stack.push(0); at += 2 }
      else at++
    } else if (c === '`') { stack.push(TEMPLATE); at++ }
    else if (c === '{') { stack[top]++; at++ }
    else if (c === '}') {
      if (stack[top] === 0) stack.pop()
      else stack[top]--
      at++
    } else at = codeStep(text, at)
  }
  return stack.length > 0 ? -1 : at
}

// The first template in the code from `from`, `[start, end or -1]`.
function nextTemplate(text, from) {
  for (let at = from; at < text.length;) {
    if (text[at] === '`') return [at, closeEnd(text, at + 1, [TEMPLATE])]
    at = codeStep(text, at)
  }
  return null
}

// The first `${…}` in a template's text from `from`, `[start, end or -1]`.
function nextInterpolation(text, from) {
  for (let at = from; at < text.length - 1; at++) {
    if (text[at] === '\\') at++
    else if (text[at] === '$' && text[at + 1] === '{') return [at, closeEnd(text, at + 2, [0])]
  }
  return null
}

// Texts the scan left open, and how often: past a few, Prism's pattern takes every match, so a
// text isn't rescanned to its end each time. Cleared around each tokenizing.
const unclosed = new Map()
const UNCLOSED_MAX = 4

// A rule's matcher, an object standing in for the regex Prism `exec`s; `global` keeps a greedy
// rule from being rebuilt. A `${…}`'s stock pattern searches from where Prism asked, so its
// lookbehind group can read the escapes before the `$`.
function scanner(find, stock, lookbehind, inJsx) {
  return {
    global: true,
    lastIndex: 0,
    exec(text) {
      regexFailedAt = -1
      jsx = inJsx
      stock.lastIndex = this.lastIndex
      if (unclosed.size === 0 || (unclosed.get(text) ?? 0) < UNCLOSED_MAX) {
        const found = find(text, this.lastIndex)
        if (!found) return null
        const [start, end] = found
        if (end !== -1) return Object.assign([text.slice(start, end)], { index: start })
        unclosed.set(text, (unclosed.get(text) ?? 0) + 1)
        if (!lookbehind) stock.lastIndex = start
      }
      const match = stock.exec(text)
      if (match && lookbehind && match[1]) {
        match.index += match[1].length
        match[0] = match[0].slice(match[1].length)
      }
      return match
    },
  }
}

function globalCopy(pattern) {
  return new RegExp(pattern.source, pattern.global ? pattern.flags : `${pattern.flags}g`)
}

// Prism's `extend` clones the rule into every JavaScript-family grammar and those embedding
// one, so all are walked and each copy rewired once. JSX's and TSX's read `</` as a closing tag.
export function scanTemplateLiterals({ languages, hooks }) {
  const seen = new Set()
  const visit = (grammar, inJsx) => {
    if (!grammar || typeof grammar !== 'object' || grammar instanceof RegExp || seen.has(grammar)) return
    seen.add(grammar)
    for (const [key, rule] of Object.entries(grammar)) {
      if (key === 'template-string' && rule?.pattern instanceof RegExp && rule.inside?.interpolation) {
        const { interpolation } = rule.inside
        rule.pattern = scanner(nextTemplate, globalCopy(rule.pattern), false, inJsx)
        interpolation.pattern = scanner(nextInterpolation, globalCopy(interpolation.pattern), Boolean(interpolation.lookbehind), inJsx)
        // The scanner cuts the lookbehind group itself.
        delete interpolation.lookbehind
      }
      visit(rule, inJsx)
    }
  }
  for (const [name, grammar] of Object.entries(languages)) visit(grammar, name === 'jsx' || name === 'tsx')
  const forget = () => unclosed.clear()
  hooks.add('before-tokenize', forget)
  hooks.add('after-tokenize', forget)
}
