// A `run:` script read into the commands it runs, as a shell would split
// them, for commands.js. A quick read, not a shell's parse: a command built
// as the script runs goes unseen.
import { SHELLS } from '../../files/runs-code.js'
import { resolved } from '../../npm/files.js'

// A shell, by its program, wherever it is, Windows' `.exe` too (risk's
// runs-code.js SHELLS).
const SHELL = new RegExp(String.raw`^(?:.*[\/\\])?${SHELLS}(?:\.exe)?$`, 'iu')

// An expression GitHub substitutes, by what it holds and its `}}`: one in a
// string isn't its end. One never closed goes on to the text's end, so that
// its text isn't read again from each `${{` in it.
export const EXPRESSION = /\$\{\{((?:[^'}]|'[^']*(?:'|$)|\}(?!\}))*)(\}\}|$)/gu

// A line's text to its comment, a `#` out of quotes that starts a word, and
// the quote left open, as `quote` was before it. A `$(…)` in one has quotes of
// its own, which don't end it.
export function uncommented(text, quote = null) {
  for (let at = 0; at < text.length; at++) {
    const char = text[at]
    if (quote === "'") { if (char === "'") quote = null }
    else if (char === '\\') at++
    else if (quote) { if (char === quote) quote = null; else if (char === '$' && text[at + 1] === '(') at = closing(text, at + 1) }
    else if (char === '"' || char === "'") quote = char
    else if (char === '#' && (at === 0 || /\s/u.test(text[at - 1]))) return { code: text.slice(0, at), quote }
  }
  return { code: text, quote }
}

// A line's end escaped, by a `\`, or by PowerShell's or cmd's after a blank:
// a backtick elsewhere closes a substitution, a `^` names a commit's parent.
const ESCAPED = /(?:(?:^|[^\\])(?:\\\\)*\\|(?:^|\s)[`^])$/u

// A line of a script, its continuations joined (an escaped line's end, or a
// pipe, `&&` or `||` the next line goes on from), and the line it starts
// on, counting from 0.
export function scriptLines(script) {
  // GitHub substitutes `${{ … }}` before the shell reads the script: read it
  // as a variable, its lines continuing its first.
  const lines = script.replaceAll(EXPRESSION, (expression, _inner, end) => end ? `$EXPRESSION${' \\\n'.repeat(expression.split('\n').length - 1)}` : expression).split('\n')
  const joined = []
  for (let at = 0; at < lines.length; at++) {
    const parts = [], start = at
    // Each line is looked at alone, as the lines joined may be many.
    for (let piped = false, quote = null; ; at++) {
      const last = at + 1 === lines.length, line = lines[at].replace(/\r$/u, '')
      const read = uncommented(line, quote)
      const commented = read.code !== line
      const escaped = !last && !commented && ESCAPED.test(line)
      const text = escaped ? line.slice(0, -1) : line
      parts.push(text)
      quote = read.quote
      // A blank line leaves a pipe before it open.
      if (/\S/u.test(text)) piped = /(?:\||&&)\s*$/u.test(text)
      if (last || commented || !(escaped || piped)) break
    }
    joined.push({ text: parts.join(' '), line: start })
  }
  return joined
}

const WRAPPERS = new Set(['sudo', 'env', 'time', 'nohup', 'exec', 'command', 'nice', 'stdbuf', 'xvfb-run', 'timeout', 'corepack'])
// A wrapper's options taking a value, as `sudo -u user`, `timeout 10m` do.
const WRAPPER_VALUES = new Map([['sudo', /^-[ugCDhpRrTU]$/u], ['env', /^-[uC]$/u], ['nice', /^-n$/u], ['timeout', /^-[sk]$/u]])

// A shell's words before a command, or in place of one, and a function's name.
const KEYWORDS = String.raw`(?:if|then|elif|else|fi|while|until|do|done|esac|!|\{|\}|[\w-]+\(\))`
const KEYWORD = new RegExp(`^${KEYWORDS}$`, 'u')
const KEYWORDS_ALONE = new RegExp(String.raw`^\s*(?:${KEYWORDS}\s+)*$`, 'u')

// What a command runs (`argv`): its words past keywords, settings, kept
// (`env`), and wrappers, a wrapper's options and their values, and
// `timeout`'s duration; none for `command -v`, which only looks one up.
function argvOf(words) {
  const env = {}
  let at = 0
  while (KEYWORD.test(words[at] ?? '')) at++
  // PowerShell's block ends with no `;` before its `}`.
  while (words.at(-1) === '}' && words.length > at) words.pop()
  for (;;) {
    for (; at < words.length && /^[A-Za-z_]\w*=/u.test(words[at]); at++) env[words[at].slice(0, words[at].indexOf('='))] = words[at].slice(words[at].indexOf('=') + 1)
    const wrapper = words[at]?.replace(/^.*\//u, '')
    if (!WRAPPERS.has(wrapper)) return { argv: words.slice(at), env }
    at++
    if (wrapper === 'command' && /^-p?[vV]/u.test(words[at] ?? '')) return { argv: [], env }
    while (at < words.length && words[at].startsWith('-')) at += WRAPPER_VALUES.get(wrapper)?.test(words[at]) ? 2 : 1
    if (wrapper === 'timeout' && /^\d/u.test(words[at] ?? '')) at++
  }
}

// A command's words, quotes taken off, a `$(…)` kept whole, redirections
// dropped, and the file its output is written to (`> file`, `>> file`), or null.
function wordsOf(text) {
  const words = []
  let quote = null, word = null
  for (let at = 0; at <= text.length; at++) {
    const char = text[at]
    if (char === '$' && text[at + 1] === '(' && quote !== "'") {
      const close = Math.min(closing(text, at + 1), text.length - 1)
      word = (word ?? '') + text.slice(at, close + 1)
      at = close
    } else if (quote) {
      if (char === quote) quote = null
      else if (char === undefined) break
      else word += quote === '"' && char === '\\' && /["\\$`]/u.test(text[at + 1] ?? '') ? text[++at] : char
    } else if (char === undefined || /\s/u.test(char)) {
      if (word !== null) words.push(word)
      word = null
    } else if (char === '"' || char === "'") { quote = char; word ??= '' }
    // A redirection joined to a word before it (`url>file`) starts its own.
    else if ((char === '>' || char === '<') && word !== null && !/[<>]/u.test(text[at - 1]) && !/^\d*&?$/u.test(word)) { words.push(word); word = char }
    else word = (word ?? '') + (char === '\\' && at + 1 < text.length ? text[++at] : char)
  }
  const kept = []
  let out = null
  for (let at = 0; at < words.length; at++) {
    const redirect = /^(\d*)(>>?|<<?|&>>?)(.*)$/u.exec(words[at])
    if (!redirect) { kept.push(words[at]); continue }
    const target = redirect[3] === '' ? words[++at] : redirect[3]
    if (redirect[2].includes('>') && (redirect[1] === '' || redirect[1] === '1') && target && !target.startsWith('&')) out = target
  }
  return { words: kept, out }
}

// Where a `$(…)` starting at `from` (its `(`) closes, or the line's end.
function closing(text, from) {
  let depth = 0, quote = null
  for (let at = from; at < text.length; at++) {
    const char = text[at]
    if (quote) { if (char === quote) quote = null; else if (char === '\\') at++ }
    else if (char === "'" || char === '"') quote = char
    else if (char === '(') depth++
    else if (char === ')' && --depth === 0) return at
  }
  return text.length
}

// A line's commands, each `{ argv, env, piped, out, nested }`: `piped` where a
// pipe feeds it, `out` the file it writes to, `nested` its command substitutions'
// text to read as lines of their own; and those of no command (`nested`). A
// subshell's `(` and `)`, whose `cd`s are its own, are among them (`subshell`).
function commandsOf(text) {
  const brackets = [], commands = []
  // `worded`: the start of a command known to have words before a bracket.
  let nested = [], piped = false, quote = null, start = 0, worded = -1
  const end = (at, next) => {
    const { words, out } = wordsOf(text.slice(start, at))
    const { argv, env } = argvOf(words)
    if (argv.length > 0) { commands.push({ argv, env, piped, out, nested }); nested = [] }
    piped = next
  }
  for (let at = 0; at < text.length; at++) {
    const char = text[at]
    if (quote === "'") { if (char === "'") quote = null; continue }
    if (char === '\\') { at++; continue }
    if (char === '$' && text[at + 1] === '(') {
      const close = closing(text, at + 1)
      nested.push(text.slice(at + 2, close))
      at = close
    } else if (quote === '"') { if (char === '"') quote = null }
    else if (char === '"' || char === "'") quote = char
    else if (char === '(') {
      if (worded !== start && !KEYWORDS_ALONE.test(text.slice(start, at))) worded = start
      brackets.push(worded !== start)
      if (worded !== start) { commands.push({ subshell: true }); start = at + 1 }
    // One no `(` of its line opens ends a `case`'s pattern, or a subshell of lines.
    } else if (char === ')') { if (brackets.pop() ?? true) { end(at, false); commands.push({ subshell: false }); start = at + 1 } }
    else if (char === '#' && (at === 0 || /\s/u.test(text[at - 1]))) { end(at, false); start = text.length; break }
    else if ((char === '&' || char === '|') && text[at + 1] === char) { end(at, false); start = ++at + 1 }
    else if (char === ';' || (char === '&' && !/[<>]/u.test(text[at - 1] ?? '') && text[at + 1] !== '>')) { end(at, false); start = at + 1 }
    else if (char === '|') { end(at, true); start = at + (text[at + 1] === '&' ? 2 : 1); if (text[at + 1] === '&') at++ }
  }
  if (start < text.length) end(text.length, false)
  return { commands, nested }
}

// The command line a shell is given to run (`bash -euc '…'`, `pwsh
// -Command '…'`), else null.
function shellLine([program, ...words]) {
  if (!SHELL.test(program)) return null
  const option = /(?:pwsh|powershell)(?:\.exe)?$/iu.test(program) ? /^-(?:c|command)$/iu : /^-[a-z]*c[a-z]*$/u
  const at = words.findIndex(word => option.test(word))
  return at === -1 ? null : words[at + 1] ?? null
}

// A path `to` from `dir`, both from the step's directory ('' for it); as
// written where a variable, `~`, `-` or an absolute path names it.
export const pathFrom = (dir, to) => /^[$~/-]/u.test(to) ? to : resolved(dir ? dir.split('/') : [], to)?.join('/') ?? [dir, to].filter(Boolean).join('/')

// A directory of a longer path isn't followed, as each `cd` may add to it.
const MAX_PATH = 500

// Each command of a script in the order they run (`order`), with its `line`,
// the directory earlier `cd`s moved to (`dir`), and the order of its pipeline's
// first (`pipeline`). A substitution's commands come before its command's, a
// shell's command line's (`sh -c`) after.
export function scriptCommands(script) {
  const dirs = [], found = []
  let dir = '', read = 0
  // A substitution's or a shell's command line (`apart`) moves no `cd` of its caller's.
  const readLine = (text, line, apart = false) => {
    if (read++ >= 64) return
    const outer = dir, { commands, nested } = commandsOf(text)
    let pipeline = null
    for (const { nested: substituted, subshell, ...command } of commands) {
      if (subshell !== undefined) {
        if (subshell) dirs.push(dir)
        else dir = dirs.pop() ?? dir
        continue
      }
      for (const each of substituted) readLine(each, line, true)
      if (!command.piped) pipeline = found.length
      found.push({ ...command, line, dir, order: found.length, pipeline })
      if (command.argv[0] === 'cd') {
        const to = pathFrom(dir, command.argv.slice(1).find(word => !/^-[LPe@]+$/u.test(word)) ?? '~')
        if (to.length <= MAX_PATH) dir = to
      }
      const shell = shellLine(command.argv)
      if (shell) readLine(shell, line, true)
    }
    for (const each of nested) readLine(each, line, true)
    if (apart) dir = outer
  }
  for (const { text, line } of scriptLines(script)) {
    read = 0
    readLine(text, line)
  }
  return found
}
