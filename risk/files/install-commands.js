// The commands a file holds that an install runs: a package.json's install
// scripts, and what node-gyp runs of a gyp file as npm builds the package. A
// quick read, not a parse: a gyp file is a Python expression, and a command
// built as it is read (`'<' + '!(…)'`) goes unseen.
import { stretched } from './characters.js'

// The scripts npm runs as it installs a package from the registry, in order;
// not `prepare`, which runs only for a local or git install.
export const INSTALL_SCRIPTS = ['preinstall', 'install', 'postinstall']

// A package's own package.json or binding.gyp, by its directory: the
// version's, or a bundled package's under `node_modules/`, nested to any depth,
// whose install scripts npm runs with the version's own. In any case, as macOS
// and Windows name files. One anywhere else (a fixture, a template) no install reads.
const OWN_FILE = /^((?:node_modules\/(?:@[^/]+\/)?[^/@][^/]*\/)*)(package\.json|binding\.gyp)$/iu
// `{ dir, gyp }`: '' for the version's own, `gyp` for a binding.gyp; else null.
export function npmInstalledPackage(path) {
  const [, dir, file] = OWN_FILE.exec(path) ?? []
  return file === undefined ? null : { dir: dir.slice(0, -1), gyp: file.toLowerCase() === 'binding.gyp' }
}
// node-gyp reads binding.gyp and every file it includes.
const GYP = /\.gypi?$/iu
export const npmGypFile = path => GYP.test(path)

// A JSON text's strings and brackets, in order.
const JSON_TOKEN = new RegExp(String.raw`"${stretched(String.raw`[^"\\]|\\.`)}"|[{}[\]]`, 'gu')
const KEY_ENDS = /\s*:/uy
// No hook's name is longer, each character escaped (`\u0070`) too.
const MAX_KEY = 80

// Where each install script's command starts in a package.json that parsed:
// in the last `scripts` of its top level, as JSON keeps the last of a name.
function scriptOffsets(text) {
  const offsets = new Map()
  let depth = 0, hook = null, key = null, scripts = false
  // A key's name (null for one too long to be read), or undefined for a value.
  const keyOf = (token, index) => {
    KEY_ENDS.lastIndex = index + token.length
    return KEY_ENDS.test(text) ? token.length <= MAX_KEY ? JSON.parse(token) : null : undefined
  }
  for (const { 0: token, index } of text.matchAll(JSON_TOKEN)) {
    if (token === '{' || token === '[') {
      if (++depth !== 2) continue
      scripts = token === '{' && key === 'scripts'
      if (scripts) offsets.clear()
    } else if (token === '}' || token === ']') depth--
    else if (depth === 1 || (depth === 2 && scripts)) {
      const named = keyOf(token, index)
      if (depth === 1) key = named === undefined ? key : named
      else if (named === undefined && INSTALL_SCRIPTS.includes(hook)) offsets.set(hook, index)
      else hook = named ?? null
    }
  }
  return offsets
}

// A package.json's install scripts, past a byte order mark as npm reads it;
// one that is no JSON holds none.
function scriptCommands(text) {
  let scripts = null
  try { scripts = JSON.parse(text.replace(/^\uFEFF/u, ''))?.scripts } catch {}
  const hooks = scripts && typeof scripts === 'object' ? INSTALL_SCRIPTS.filter(script => typeof scripts[script] === 'string') : []
  if (hooks.length === 0) return []
  const offsets = scriptOffsets(text)
  return hooks.map(script => ({ command: scripts[script], at: offsets.get(script) ?? 0 }))
}

// A gyp file's strings, as Python writes them, and its comments. Each reads
// to its end, its line's or the text's, so none is read twice.
const TEXT_ENDS = String.raw`\\?(?![\s\S])`
const pythonString = (quote, name) => String.raw`${quote.repeat(3)}(?<${name}s>${stretched(String.raw`[^${quote}\\]|\\[\s\S]|${quote}(?!${quote.repeat(2)})`)})(?:${quote.repeat(3)}|${TEXT_ENDS})`
  + String.raw`|${quote}(?<${name}>${stretched(String.raw`[^${quote}\\\n]|\\[\s\S]`)})(?:${quote}|$|${TEXT_ENDS})`
const GYP_TOKEN = new RegExp(String.raw`${pythonString("'", 'single')}|${pythonString('"', 'double')}|#${stretched('.')}`, 'gmu')
// A string's escapes as Python reads them; one it knows none of is kept whole.
const PYTHON_ESCAPE = /\\(?:x([\dA-Fa-f]{2})|u([\dA-Fa-f]{4})|U([\dA-Fa-f]{8})|([0-7]{1,3})|(\r\n|[\s\S]))/gu
const PYTHON_CHARS = new Map([['\\', '\\'], ["'", "'"], ['"', '"'], ['n', '\n'], ['r', '\r'], ['t', '\t'], ['\n', ''], ['\r\n', '']])
const unescaped = body => body.includes('\\') ? body.replaceAll(PYTHON_ESCAPE, (escape, hex, unit, point, octal, char) => {
  if (char !== undefined) return PYTHON_CHARS.get(char) ?? escape
  const code = octal === undefined ? Number.parseInt(hex ?? unit ?? point, 16) : Number.parseInt(octal, 8)
  return code <= 0x10_FFFF ? String.fromCodePoint(code) : escape
}) : body
// A command expansion: early (`<`), late (`>`) or latest (`^`), a list's
// (`@`) too, and `<!pymod_do_main(…)`, which runs a module of the package's.
const EXPANSION = /[<>^]!@?[-\w.]{0,40}\(/gu
const CLOSES = ')]}', OPENS = '([{'
// A command as a list of words (`<!(["node", "-e", "…"])`), run without a shell.
const LISTED = /^\s*\[/u
const LIST_STRING = new RegExp(String.raw`'(?<single>${stretched(String.raw`[^'\\]|\\[\s\S]`)})(?:'|${TEXT_ENDS})|"(?<double>${stretched(String.raw`[^"\\]|\\[\s\S]`)})(?:"|${TEXT_ENDS})`, 'gu')
// An `action` key's list, and what separates its strings.
const LIST_OPENS = /\s*:\s*\[/uy
const BETWEEN = /^[\s,]*$/u

// Words as a shell's command line, each quoted where a shell would split it.
const PLAIN = /^[\w@%+=:,./-]+$/u
const shellLine = words => words.map(word => PLAIN.test(word) ? word : `'${word.replaceAll("'", String.raw`'\''`)}'`).join(' ')

// The command expansions a string holds, each to the bracket closing it (or
// the string's end), those within it its own text: gyp expands them first.
function* expansions(value, at) {
  if (!value.includes('!')) return
  for (let from = 0; ;) {
    EXPANSION.lastIndex = from
    const found = EXPANSION.exec(value)
    if (found === null) return
    const open = found.index + found[0].length - 1
    let close = open
    for (let depth = 0; close < value.length; close++) {
      if (OPENS.includes(value[close])) depth++
      else if (CLOSES.includes(value[close]) && --depth === 0) break
    }
    const content = value.slice(open + 1, close)
    yield { command: LISTED.test(content) ? shellLine([...content.matchAll(LIST_STRING)].map(({ groups }) => unescaped(groups.single ?? groups.double))) : content, at }
    from = close + 1
  }
}

// What node-gyp runs of a gyp file: each string's command expansions, as it
// configures, and each `action` list (a target's, a rule's), as it builds.
function* gypCommands(text) {
  // The list being read: its key's offset, its words, and where the last ended.
  let list = null
  for (const { 0: token, index, groups } of text.matchAll(GYP_TOKEN)) {
    const body = groups.singles ?? groups.single ?? groups.doubles ?? groups.double
    if (list !== null && !BETWEEN.test(text.slice(list.end, index))) {
      if (list.words.length > 0) yield { command: shellLine(list.words), at: list.at }
      list = null
    }
    // A comment between a list's strings.
    if (body === undefined) {
      if (list !== null) list.end = index + token.length
      continue
    }
    const value = unescaped(body)
    if (list !== null) {
      list.words.push(value)
      list.end = index + token.length
    } else if (value === 'action') {
      LIST_OPENS.lastIndex = index + token.length
      if (LIST_OPENS.test(text)) list = { at: index, words: [], end: LIST_OPENS.lastIndex }
    }
    yield* expansions(value, index)
  }
  if (list !== null && list.words.length > 0) yield { command: shellLine(list.words), at: list.at }
}

// Each command `{ command, at }` an install runs of the file at `path`, `at`
// the offset its line is told by; none for any other file, or one of no text.
export function npmInstallCommands(path, text) {
  if (typeof text !== 'string') return []
  if (GYP.test(path)) return text.includes('!') || text.includes('action') ? [...gypCommands(text)] : []
  return npmInstalledPackage(path)?.gyp === false ? scriptCommands(text) : []
}

// node, or bun, handed code to run: its `-e`, `-p`, `--eval` or `--print`
// past a few other words, up to where the code starts.
const EVALUATES = new RegExp(String.raw`(?<![\w.-])(?:node(?:js)?|bun)(?:\.exe)?(?:[^\S\n]+[^\s"'|;&]{1,200}){0,8}?[^\S\n]+(?:-(?:e|p|pe|ep)|--eval|--print)(?:=|[^\S\n]+)`, 'gu')
// A shell word's pieces: quoted, escaped or bare, a quote left open read to the end.
const WORD_PIECE = new RegExp(String.raw`'(?<single>${stretched(String.raw`[^']`)})(?:'|(?![\s\S]))|"(?<double>${stretched(String.raw`[^"\\]|\\[\s\S]`)})(?:"|${TEXT_ENDS})`
  + String.raw`|\\(?<escaped>[\s\S])|(?<bare>[^\s'"\\;|&]${stretched(String.raw`[^\s'"\\;|&]`)})`, 'uy')
// What a shell takes a `\` off in double quotes.
const QUOTED_ESCAPE = /\\(["\\$\u0060]|\r?\n)/gu

// The shell word at `from`, its quotes and escapes taken off, and where it
// ends; null where none starts there.
function wordAt(command, from) {
  const pieces = []
  for (let end = from; ;) {
    WORD_PIECE.lastIndex = end
    const { groups } = WORD_PIECE.exec(command) ?? {}
    if (groups === undefined) return pieces.length > 0 ? { word: pieces.join(''), end } : null
    pieces.push(groups.double === undefined ? groups.single ?? groups.escaped ?? groups.bare : groups.double.replaceAll(QUOTED_ESCAPE, (_, char) => char.endsWith('\n') ? '' : char))
    end = WORD_PIECE.lastIndex
  }
}

// The JavaScript a command hands node to run, each as the shell passes it.
export function npmCommandEvaluated(command) {
  const codes = []
  for (let from = command.includes('-e') || command.includes('-p') ? 0 : command.length; ;) {
    EVALUATES.lastIndex = from
    if (EVALUATES.exec(command) === null) return codes
    const code = wordAt(command, EVALUATES.lastIndex)
    codes.push(code?.word ?? '')
    from = code?.end ?? EVALUATES.lastIndex
  }
}

// What runs the file named after it: node, as JavaScript, or a shell.
const NODE = /^(?:.*[/\\])?(?:node(?:js)?|bun|tsx|ts-node)(?:\.exe)?$/iu
const SHELL = /^(?:.*[/\\])?(?:ba|z|da|k|a)?sh(?:\.exe)?$/iu
// A shell's own, so by a command's name alone: `.` elsewhere is a directory.
const SOURCE = /^(?:\.|source)$/u
// What a command's name can follow: a shell's keywords, variables set for it,
// and commands that run the one named next, with their options.
const BEFORE_NAME = /^(?:!|\{|if|then|elif|else|do|while|until|time|exec|command|builtin|coproc|eval|env|cross-env(?:-shell)?|nohup|sudo|-[\s\S]*|[a-z_]\w*(?:\[[^\]]*\])?\+?=[\s\S]*)$/iu
// Commands that print the words after them, or take them as text or paths,
// running none. Any other's are read on, as a wrapper runs a command (`xvfb-run node x`).
const PRINTS = /^(?:echo|printf)$/u
const RUNS_NONE = /^(?:cat|cp|mv|rm|mkdir|touch|chmod|ln|ls|grep|test|\[|which|type)$/u
// A pipe, or a file written, which may run what is printed all the same (`| sh`),
// where no quote or `\` has it read as text.
const AS_TEXT = new RegExp(String.raw`'${stretched(String.raw`[^']`)}(?:'|(?![\s\S]))|"${stretched(String.raw`[^"\\]|\\[\s\S]`)}(?:"|${TEXT_ENDS})|\\[\s\S]`, 'gu')
const HANDED_ON = /(?<!\|)\|(?!\|)|(?<!>)>(?!>?\s*(?:&\s*\d|\/dev\/(?:null|stdout|stderr|tty)(?![^\s;|&])|nul(?![^\s;|&])))/iu
const handsOn = command => HANDED_ON.test(command.replaceAll(AS_TEXT, '_'))
// A shell's `-c`, before the command it is handed.
const COMMAND_NEXT = /^-[a-z]*c$/u
const CD = /^cd$/u
// `function f { … }`: its name, before a command.
const FUNCTION = /^function$/u
// Ends a block, whose output is that of the commands in it (`{ cat x; } | sh`).
const BLOCK_END = /^(?:\}|fi|done|esac)$/u

// Named as the script, these have it read from the standard input, as does a
// shell's `-s`, and as node or a shell given none reads it.
const INPUT = /^(?:-|\/dev\/(?:stdin|fd\/0)|\/proc\/self\/fd\/0)$/u
const INPUT_NEXT = /^-[a-z]*s[a-z]*$/u
// node's code, in place of a script; and options whose next word is their value.
const CODE_NEXT = /^(?:-(?:e|p|pe|ep)|--eval|--print)(?:=|$)/u
const VALUE_NEXT = /^(?:-[rCoO]|--(?:require|import|loader|experimental-loader|conditions|input-type|title|unhandled-rejections|stack-trace-limit|disable-warning|rcfile|init-file))$/u
const ASSIGNS = /^[a-z_]\w*\+?=/iu
// An address, which is no file (`curl https://x.example/i.sh | sh`).
const ADDRESS = /^[a-z][a-z\d+.-]*:\/\//iu

// What takes the words after a command's name `word`, neither node nor a shell.
const namedBy = (word, handed) => SOURCE.test(word) ? SHELL : [CD, FUNCTION].find(of => of.test(word)) ?? (RUNS_NONE.test(word) || (PRINTS.test(word) && !handed) ? RUNS_NONE : null)

// A command's next piece, outside double quotes and within them: `opens` starts
// a substitution (`$(…)`, `<(…)`), and `ticked` is one in backticks, which end
// at the next whatever is between. `redirect` is before a file, or another
// output (`2>&1`). None: what ends the command.
const TICKED = String.raw`\u0060(?<ticked>${stretched(String.raw`[^\\\u0060]|\\[\s\S]`)})(?:\u0060|${TEXT_ENDS})`
const UNQUOTED = new RegExp(String.raw`(?<space>[^\S\n]+)|'(?<single>${stretched(String.raw`[^']`)})(?:'|(?![\s\S]))|(?<quote>")|\\(?<escaped>\r?\n|[\s\S])|(?<opens>[$<]\()|${TICKED}`
  + String.raw`|(?<redirect>&>>?|<<<|<<-?|<>|<&?|>[>&|]?)|(?<bare>[^\s'"\\;|&()<>\u0060]${stretched(String.raw`(?!\$\()[^\s'"\\;|&()<>\u0060]`)})`, 'uy')
const QUOTED = new RegExp(String.raw`(?<quote>")|\\(?<escaped>\r?\n|[\s\S])|(?<opens>\$\()|${TICKED}|(?<bare>[^"\\\u0060]${stretched(String.raw`(?!\$\()[^"\\\u0060]`)})`, 'uy')
const ESCAPED_IN_QUOTES = /^["\\$\u0060]$/u

// The text of a piece as the shell passes it: a `\` before a line's end joins
// the lines, and in double quotes one before most characters stays.
const textOf = ({ single, escaped, bare = '' }, quoted) => single ?? (escaped === undefined ? bare : escaped.endsWith('\n') ? '' : quoted && !ESCAPED_IN_QUOTES.test(escaped) ? `\\${escaped}` : escaped)

// What a substitution prints, in a word: a path it is part of isn't followed.
const PRINTED = '\0'

// Both lists' files, in the longer of them, which takes the other's.
function merged(some, others) {
  const [into, from] = some.length < others.length ? [others, some] : [some, others]
  for (const file of from) into.push(file)
  return into
}

// Where a command starts:
// - `before`: the word before
// - `dir`: the directory a `cd` left
// - `frame`: what holds the files printed so far within the same brackets
// - `handed`: whether what it prints is handed on
// - `held`: the files whose contents the word read so far holds (`"$(cat x)"`)
// - `input`: the files whose contents it reads, and may print
// - `naming`: whether its name is yet to come
// - `names`: whether its words may be files it prints, as `cat`'s are
// - `passes`: whether it prints what it reads, as all but node and a shell may
// - `quoted`: whether in double quotes
// - `reader`: NODE or SHELL, where it is to read its script from its input
// - `redirect`: the redirect before the word
// - `runs`: what takes the next words, NODE or SHELL their file
// - `texts`: what `<<<` gives it to read
// - `word`: the word read so far
const started = (dir, handed, frame, input = []) => ({ before: '', dir, frame, handed, held: [], input, names: true, naming: true, passes: true, quoted: false, reader: null, redirect: null, runs: null, texts: [], word: null })

// Reads a command's next word into its `state`, where no node or shell takes it.
function takeWord(word, state, { ran, within }) {
  const { handed, held, naming } = state
  // Quoted, as one printed for a shell is (`echo "node x" | sh`).
  if (handed && /[\s\u0060]|\$\(/u.test(word)) {
    const printed = within(word.replaceAll(String.raw`\n`, '\n'), true)
    if (state.names) state.input = merged(state.input, printed)
  }
  // A file's contents as the command (`eval "$(cat x)"`), or among its words.
  if (naming && state.names && !ASSIGNS.test(word)) ran(held, SHELL)
  else state.input = merged(state.input, held)
  state.handed ||= naming && word === 'eval'
  const runner = [NODE, SHELL].find(of => of.test(word)) ?? null
  state.runs = runner ?? (naming ? namedBy(word, handed) : null)
  if (runner !== null || state.runs === SHELL) [state.names, state.passes, state.reader] = [false, false, runner]
  else if (naming && PRINTS.test(word)) state.names = false
  else if (naming && BLOCK_END.test(word)) {
    state.input = merged(state.input, state.frame.printed)
    state.frame.printed = []
  } else if (!naming) mayPrint(word, state)
  // What is printed to be run starts a command too (`echo . ./env | sh`).
  state.naming = word === '{' || (naming && (BEFORE_NAME.test(word) || PRINTS.test(word)))
}

// A word of a command that may print it as a file, or an option's (`if=x`).
function mayPrint(word, { dir, input, names }) {
  if (!names) return
  const named = word.startsWith('-') ? [] : [word]
  if (word.includes('=')) named.push(word.slice(word.indexOf('=') + 1))
  for (const path of named) if (!ADDRESS.test(path)) input.push(`${dir}${path}`)
}

// Reads a command's next word into its `state`, telling `add` the file it names,
// `ran` those whose contents it runs, and `within` the command.
function take(word, state, tell) {
  const { before, handed, held, runs } = state
  if (runs === RUNS_NONE) {
    mayPrint(word, state)
    state.input = merged(state.input, held)
  } else if (runs === CD) {
    // `cd -P lib`, `cd -- lib`.
    if (word.startsWith('-')) return
    state.dir = `${state.dir}${word}/`
    state.runs = RUNS_NONE
    state.names = false
  } else if (runs === FUNCTION) [state.naming, state.runs] = [true, null]
  else if (runs === null) takeWord(word, state, tell)
  else if (runs === SHELL && COMMAND_NEXT.test(before)) {
    tell.ran(held, SHELL)
    state.input = merged(state.input, tell.within(word, handed || handsOn(word)))
    Object.assign(state, { passes: true, reader: null, runs: null })
  } else if (INPUT.test(word) || (runs === SHELL && INPUT_NEXT.test(word) && !COMMAND_NEXT.test(word))) [state.reader, state.runs] = [runs, null]
  else if (word.startsWith('-')) {
    tell.add(word.includes('=') ? word.slice(word.indexOf('=') + 1) : '', runs === SHELL)
    if (runs === NODE && CODE_NEXT.test(word)) state.reader = null
  } else {
    tell.add(word, runs === SHELL)
    tell.ran(held, runs)
    if (word === 'run') return
    if (!before.startsWith('-') || before.includes('=')) state.runs = null
    // `node --no-warnings x` may be given its script.
    if (!VALUE_NEXT.test(before)) state.reader = null
  }
}

// The files a command runs by path (`node ./lib/data.txt`, `sh setup`), or by
// their contents (`cat lib/data.txt | node`), `{ path, shell }`, past a `cd`.
// The word after an option may be its value or the file to run (`-r ./hook`,
// `-C dev`), so each word is told up to the first that can only be that file.
export const npmCommandFiles = command => readCommand(command, handsOn(command)).files

// Those files, and those whose contents the command may print (`printed`).
// `handed`: what it prints is handed on.
function readCommand(command, handed) {
  // The commands around one in brackets, kept until those close.
  const files = [], outer = []
  let state = started('', handed, { printed: [] })
  const ran = (paths, runs) => { for (const path of paths) if (!path.includes(PRINTED)) files.push({ path, shell: runs === SHELL }) }
  const add = (path, shell) => { if (path !== '') ran([`${state.dir}${path}`], shell ? SHELL : NODE) }
  const within = (code, on) => {
    const { dir } = state, inner = readCommand(code, on)
    for (const { path, shell } of inner.files) add(path, shell)
    return inner.printed.map(path => `${dir}${path}`)
  }
  const endWord = () => {
    const { held, redirect, word } = state
    if (word === null) return
    if (redirect === null) {
      if (word !== '') take(word, state, { add, ran, within })
      state.before = word
    } else if (redirect === '<' || redirect === '<<<') {
      if (redirect === '<') state.input.push(`${state.dir}${word}`)
      else state.texts.push(word)
      state.input = merged(state.input, held)
    }
    Object.assign(state, { held: [], redirect: null, word: null })
  }
  // Ends the command, for the files a pipe hands the next.
  const endCommand = piped => {
    endWord()
    const { frame, handed: on, input, passes, reader, texts } = state
    if (reader !== null) ran(input, reader)
    let printed = passes ? input : []
    // Read by a shell, or passed on to one (`cat <<< "node x" | sh`).
    if (passes ? on : reader === SHELL) for (const text of texts) printed = merged(printed, within(text, true))
    if (piped) return printed
    frame.printed = merged(frame.printed, printed)
    return []
  }
  // At what ends a command: how many characters it takes.
  const breakAt = at => {
    const { dir, frame, handed: on } = state, char = command[at], doubled = char === '|' && /[|&]/u.test(command[at + 1] ?? '')
    if (char === '(') {
      endWord()
      // A subshell leaves the directory as it was, and reads what is piped to it.
      outer.push(started(dir, on, frame))
      state = started(dir, on, { printed: [] }, state.input)
    } else if (char === ')' && outer.length > 0) {
      endCommand(false)
      const { printed } = state.frame, around = outer.pop(), into = around.word === null ? 'input' : 'held'
      around[into] = merged(around[into], printed)
      state = around
    } else if (char !== '\n' || state.before !== '' || state.word !== null) {
      // A line's end after a `|` ends nothing.
      const next = endCommand(char === '|' && command[at + 1] !== '|')
      state = started(state.dir, on, frame, next)
    }
    return doubled ? 2 : 1
  }
  for (let at = 0; at < command.length;) {
    const pieces = state.quoted ? QUOTED : UNQUOTED
    pieces.lastIndex = at
    const piece = pieces.exec(command)?.groups
    if (!piece) {
      at += breakAt(at)
      continue
    }
    at = pieces.lastIndex
    if (piece.space || piece.redirect) {
      // The `2` of `2>` is no word, but which input or output it is.
      const which = piece.redirect && /^\d+$/u.test(state.word ?? '') ? state.word : ''
      if (which !== '') state.word = null
      endWord()
      // The standard input is 0, said or not.
      if (piece.redirect) state.redirect = `${which.replace(/^0+/u, '')}${piece.redirect}`
      continue
    }
    // A substitution is a word, or a part of one, and may be run.
    if (piece.ticked) state.held = merged(state.held, within(piece.ticked.replaceAll(QUOTED_ESCAPE, '$1'), true))
    state.word = `${state.word ?? ''}${piece.opens || piece.ticked !== undefined ? PRINTED : textOf(piece, state.quoted)}`
    if (piece.quote) state.quoted = !state.quoted
    if (piece.opens) {
      outer.push(state)
      state = started(state.dir, true, { printed: [] })
    }
  }
  endCommand(false)
  return { files, printed: state.frame.printed }
}
