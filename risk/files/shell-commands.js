// What a shell command an install runs (install-commands.js) runs itself: the
// package's files, and the code it hands node. A quick read, not a parse, and
// one that builds its paths goes unseen.
import { TEXT_ENDS, stretched } from './characters.js'
import { npmCopied, npmPlaced, npmPlain } from './copies.js'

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
const nameOf = runs => runs === SHELL ? 'sh' : 'node'
// A shell's own, so by a command's name alone: `.` elsewhere is a directory.
const SOURCE = /^(?:\.|source)$/u
// What a command's name can follow: a shell's keywords, variables set for it,
// and commands that run the one named next, with their options.
const BEFORE_NAME = /^(?:!|\{|if|then|elif|else|do|while|until|time|exec|command|builtin|coproc|eval|cross-env(?:-shell)?|(?:.*\/)?(?:env|nohup|sudo|doas|timeout|nice|ionice|setsid|stdbuf|xvfb-run|xargs)|\d[\d.]*[smhd]?|-[\s\S]*|[a-z_]\w*(?:\[[^\]]*\])?\+?=[\s\S]*)$/iu
// Such an option's value, before that command (`sudo -u root ./x`).
const VALUE_BEFORE_NAME = /^-[agsuI]$/u
// Commands that print the words after them, or take them as text or paths,
// running none. Any other's are read on, as a wrapper runs a command (`xvfb-run node x`).
const PRINTS = /^(?:echo|printf)$/u
const RUNS_NONE = /^(?:cat|cp|mv|rm|mkdir|touch|chmod|ln|ls|grep|test|\[|which|type)$/u
// A pipe, or a file written, which may run what is printed all the same (`| sh`),
// where no quote or `\` has it read as text.
const AS_TEXT = new RegExp(String.raw`'${stretched(String.raw`[^']`)}(?:'|(?![\s\S]))|"${stretched(String.raw`[^"\\]|\\[\s\S]`)}(?:"|${TEXT_ENDS})|\\[\s\S]`, 'gu')
const HANDED_ON = /(?<!\|)\|(?!\|)|(?<!>)>(?!>?\s*(?:&\s*\d|\/dev\/(?:null|stdout|stderr|tty)(?![^\s;|&])|nul(?![^\s;|&])))/iu
const handsOn = command => HANDED_ON.test(command.replaceAll(AS_TEXT, '_'))
// Commands that put a file they name, or what they read, at another name.
const COPIES = /^(?:.*[/\\])?(?:cp|mv|ln|install|rsync|x?copy|move|ren)(?:\.exe)?$/iu
const TEES = /^(?:.*\/)?(?:tee|sponge)$/u
const LINKS = /(?:^|\/)ln$/u
// `cp -t lib x`.
const TARGET_NEXT = /^-[a-z]*t$/u
const TARGET = '--target-directory='
// Where a command's output goes, not what it reads or its errors.
const WRITES = /^1?(?:&?>>?|>\|)$/u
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

// The directory a `cd` from `dir` leaves. No file is followed in one longer than
// macOS takes, or each would be read by all the `cd`s before it.
const MAX_DIRECTORY = 1024
function entered(dir, word) {
  const path = npmPlaced(dir, word), plain = npmPlain(path)
  if (path.includes(PRINTED) || plain.length > MAX_DIRECTORY) return PRINTED
  return plain === '' || plain === '/' ? plain : `${plain}/`
}

// Both lists' files, in the longer of them, which takes the other's.
function merged(some, others) {
  const [into, from] = some.length < others.length ? [others, some] : [some, others]
  for (const file of from) into.push(file)
  return into
}

// Where a command starts:
// - `before`: the word before
// - `copier`: its name, where it copies files (COPIES, TEES)
// - `dir`: the directory a `cd` left
// - `frame`: what holds the files printed so far within the same brackets
// - `handed`: whether what it prints is handed on
// - `held`: the files whose contents the word read so far holds (`"$(cat x)"`)
// - `input`: the files whose contents it reads, and may print
// - `into`: the files it writes what it prints to
// - `naming`: whether its name is yet to come
// - `names`: whether its words may be files it prints, as `cat`'s are
// - `passes`: whether it prints what it reads, as all but node and a shell may
// - `quoted`: whether in double quotes
// - `reader`: NODE or SHELL, where it is to read its script from its input
// - `redirect`: the redirect before the word
// - `runs`: what takes the next words, NODE or SHELL their file
// - `target`: the directory it is told to copy to
// - `texts`: what `<<<` gives it to read
// - `word`: the word read so far
// - `words`: those a `copier` was given
const started = (dir, handed, frame, input = []) => ({ before: '', copier: null, dir, frame, handed, held: [], input, into: [], names: true, naming: true, passes: true, quoted: false, reader: null, redirect: null, runs: null, target: null, texts: [], word: null, words: [] })

// Reads a command's next word into its `state`, where no node or shell takes it.
function takeWord(word, state, { add, ran, within }) {
  const { before, handed, held, naming } = state
  // Quoted, as one printed for a shell is (`echo "node x" | sh`).
  const code = handed && /[\s\u0060]|\$\(/u.test(word)
  if (code) {
    const printed = within(word.replaceAll(String.raw`\n`, '\n'), true)
    if (state.names) state.input = merged(state.input, printed)
  }
  // A file's contents as the command (`eval "$(cat x)"`), or among its words.
  if (naming && state.names && !ASSIGNS.test(word)) ran(held, 'sh')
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
  // By a wrapper too (`shx cp x y`), but for `npm install x`.
  if (state.names && state.copier === null && (TEES.test(word) || (COPIES.test(word) && (naming || word !== 'install')))) state.copier = word
  // By its path alone (`./setup`), for its first line to tell what reads it.
  const path = word.includes('/')
  if (naming && path && !code && state.runs === null && !BEFORE_NAME.test(word) && !ADDRESS.test(word)) add(word, 'path')
  // What is printed to be run starts a command too (`echo . ./env | sh`).
  state.naming = word === '{' || (naming && (BEFORE_NAME.test(word) || PRINTS.test(word) || (!path && VALUE_BEFORE_NAME.test(before))))
}

// A word of a command that may print it as a file, or an option's (`if=x`).
function mayPrint(word, state) {
  const { before, copier, dir, input, into, names, words } = state
  if (!names) return
  const named = word.startsWith('-') ? [] : [word]
  const value = word.slice(word.indexOf('=') + 1)
  if (word.includes('=')) named.push(value)
  for (const path of named) if (!ADDRESS.test(path)) input.push(npmPlaced(dir, path))
  if (word.startsWith('of=')) into.push(value)
  if (copier === null) return
  if (!word.startsWith('-')) words.push(word)
  if (word.startsWith(TARGET)) state.target = value
  else if (TARGET_NEXT.test(before)) state.target = word
}

// Where a command that ended put files, and what it `printed`.
function copiesOf({ copier, dir, into, target, words }, printed) {
  // `printed` holds paths already, and only grows.
  const put = (from, to, at = null) => ({ count: from.length, dir: at ?? '', from, mixed: at === null, to: npmPlaced(dir, to) })
  const copies = into.map(to => put(printed, to))
  if (copier === null || words.length === 0) return copies
  if (TEES.test(copier)) return [...copies, ...words.map(to => put(printed, to))]
  if (target !== null) copies.push(put(words, target, dir))
  const from = words.slice(0, -1), to = words.at(-1)
  copies.push(put(from, to, dir))
  // A link's target is told from where the link is: at `to`, or in it.
  if (LINKS.test(copier)) {
    copies.push(put(from, to, npmPlaced(dir, to.slice(0, to.lastIndexOf('/') + 1))))
    for (const word of from) copies.push(put([word], `${to}/${word.slice(word.lastIndexOf('/') + 1)}`, npmPlaced(dir, `${to}/`)))
  }
  return copies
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
    state.dir = entered(state.dir, word)
    state.runs = RUNS_NONE
    state.names = false
  } else if (runs === FUNCTION) [state.naming, state.runs] = [true, null]
  else if (runs === null) takeWord(word, state, tell)
  else if (runs === SHELL && COMMAND_NEXT.test(before)) {
    tell.ran(held, 'sh')
    state.input = merged(state.input, tell.within(word, handed || handsOn(word)))
    Object.assign(state, { passes: true, reader: null, runs: null })
  } else if (INPUT.test(word) || (runs === SHELL && INPUT_NEXT.test(word) && !COMMAND_NEXT.test(word))) [state.reader, state.runs] = [runs, null]
  else if (word.startsWith('-')) {
    tell.add(word.includes('=') ? word.slice(word.indexOf('=') + 1) : '', nameOf(runs))
    if (runs === NODE && CODE_NEXT.test(word)) state.reader = null
  } else {
    tell.add(word, nameOf(runs))
    tell.ran(held, nameOf(runs))
    if (word === 'run') return
    if (!before.startsWith('-') || before.includes('=')) state.runs = null
    // `node --no-warnings x` may be given its script.
    if (!VALUE_NEXT.test(before)) state.reader = null
  }
}

// The files the commands run in one directory run by path (`node ./lib/data.txt`,
// `sh setup`, `./setup`), or by their contents (`cat lib/data.txt | node`),
// `{ path, by }`, `by` what runs it: `node`, `sh`, or its `path` alone. Past a `cd`, and those they are copies of, as one may copy what another runs.
// The word after an option may be its value or the file to run (`-r ./hook`,
// `-C dev`), so each word is told up to the first that can only be that file.
export function npmCommandFiles(commands) {
  const read = commands.map(command => readCommand(command, handsOn(command)))
  const files = read.flatMap(each => each.files)
  return [...files, ...npmCopied(files, read.flatMap(each => each.copies))]
}

// Those files of one command, what it copies (npmCopied `copies`), and the
// files whose contents it may print (`printed`). `handed`: what it prints is
// handed on.
function readCommand(command, handed) {
  // The commands around one in brackets, kept until those close.
  const copies = [], files = [], outer = []
  let state = started('', handed, { printed: [] })
  const ran = (paths, by) => { for (const path of paths) if (!path.includes(PRINTED)) files.push({ path, by }) }
  const add = (path, by) => { if (path !== '') ran([npmPlaced(state.dir, path)], by) }
  const within = (code, on) => {
    const { dir } = state, inner = readCommand(code, on)
    for (const { path, by } of inner.files) add(path, by)
    for (const copy of inner.copies) copies.push({ ...copy, dir: npmPlaced(dir, copy.dir), to: npmPlaced(dir, copy.to) })
    return inner.printed.map(path => npmPlaced(dir, path))
  }
  const endWord = () => {
    const { held, redirect, word } = state
    if (word === null) return
    if (redirect === null) {
      if (word !== '') take(word, state, { add, ran, within })
      state.before = word
    } else if (redirect === '<' || redirect === '<<<') {
      if (redirect === '<') state.input.push(npmPlaced(state.dir, word))
      else state.texts.push(word)
      state.input = merged(state.input, held)
    } else if (WRITES.test(redirect)) state.into.push(word)
    Object.assign(state, { held: [], redirect: null, word: null })
  }
  // Ends the command, for the files a pipe hands the next.
  const endCommand = piped => {
    endWord()
    const { frame, handed: on, input, into, passes, reader, texts } = state
    if (reader !== null) ran(input, nameOf(reader))
    let printed = passes ? input : []
    // Read by a shell, or passed on to one (`cat <<< "node x" | sh`).
    if (passes ? on : reader === SHELL) for (const text of texts) printed = merged(printed, within(text, true))
    for (const copy of copiesOf(state, printed)) copies.push(copy)
    if (into.length > 0) return []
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
  return { copies, files, printed: state.frame.printed }
}
