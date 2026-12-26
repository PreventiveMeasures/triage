#!/usr/bin/env node
// Why the server refuses to pretty-print a file, or one side of a comparison,
// and what Compare then draws: each side taken through @preventive/compare's
// format() step by step, as server-managed/pretty-print.ts runs it, each of
// its copy's checks told apart and, where one fails, where; then, for two
// sides, whether Compare draws their diff pretty-printed (bundle-compare-code.js
// _printing). Local only: it reads nothing but the texts given.
//
//   node scripts/pretty-diagnose.js before.jsx after.jsx
//   node scripts/pretty-diagnose.js --ext jsx --text 'const e = <p>  a </p>' 'const e = <p>b</p>'
//   node scripts/pretty-diagnose.js src/app.tsx              (one side alone)
//
// format()'s check steps aren't exported by the package: a load hook exports
// those of them it declares but doesn't export from its own module, so the
// steps run here are the ones the server runs, whichever the installed version has.
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { parseArgs } from 'node:util'

const PRIVATE = ['parsed', 'respelled', 'sameTree', 'chain', 'fields', 'typed', 'asLiterals', 'asWritten', 'breakAfterComments', 'droppedBraces', 'PRETTY_OPTIONS', 'CSS_OPTIONS', 'SCRIPTS']
const prettyEntry = import.meta.resolve('@preventive/compare/pretty.js')
const prettyModule = new URL('./src/pretty.js', prettyEntry).href
registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context)
    if (url !== prettyModule) return loaded
    const source = typeof loaded.source === 'string' ? loaded.source : new TextDecoder().decode(loaded.source)
    const names = PRIVATE.filter(name => new RegExp(`^(?:const|function) ${name}\\b`, 'mu').test(source))
    return { ...loaded, source: `${source}\nexport { ${names.join(', ')} }\n` }
  },
})

const internals = await import(prettyModule)
const { format, parsed, respelled, sameTree, chain, fields, typed, asLiterals, asWritten, breakAfterComments, PRETTY_OPTIONS, CSS_OPTIONS = PRETTY_OPTIONS, SCRIPTS } = internals
// The empty braces after an import's default the file's form sets aside where the copy drops them: none before 1.2.15.
const droppedBraces = internals.droppedBraces ?? (() => [])
const { loadCssTree, loadFormatter } = await import(new URL('./src/peers.js', prettyEntry).href)
const { scriptForm } = await import(new URL('./src/form.js', prettyEntry).href)
const { comments, empty, emptyComments } = await import(new URL('./src/comments.js', prettyEntry).href)
const { getOxc } = await import(new URL('./src/oxc.node.js', prettyEntry).href)
const { MAX_PRETTY_BYTES, prettyExtension, printableSize } = await import('../common/pretty-print.js')
const { npmFileReadability } = await import('../risk/files/readability.js')
const { diffSize, whitespaceInsensitive, withSharedBlankLines } = await import('../ui/view/bundle-compare-code-model.js')
// A copy's blank lines its layout alone holds, as the server tells them (from @preventive/compare 1.2.16): none before.
const { layoutBlankLines = () => Promise.resolve([]) } = await import('@preventive/compare/pretty.js')

const USAGE = `Usage: node scripts/pretty-diagnose.js [options] <before> [<after>]

Each argument is a file to read, or with --text the text itself ('' for a side
with no file: one added or removed).

Options:
  --text          take the arguments as texts, not paths
  --ext <ext>     the extension to parse them as (default: the first path's, else js)
  --path <path>   the path Compare has the file at, to read it as risk does (minified or not)
  --copies        print each side's copy as oxfmt wrote it
  -h, --help      this

Exits 0 where every side pretty-prints, 1 where one is refused, 2 on a usage error.`

let args
try {
  args = parseArgs({ allowPositionals: true, options: {
    text: { type: 'boolean', default: false }, ext: { type: 'string' }, path: { type: 'string' },
    copies: { type: 'boolean', default: false }, help: { type: 'boolean', short: 'h', default: false },
  } })
} catch (err) {
  console.error(`${err.message}\n\n${USAGE}`)
  process.exit(2)
}
const { values: options, positionals } = args
if (options.help || positionals.length === 0 || positionals.length > 2) {
  console.log(USAGE)
  process.exit(options.help ? 0 : 2)
}

const path = options.path ?? (options.text ? null : positionals[0])
const extension = options.ext?.replace(/^\./u, '').toLowerCase() ?? (path && prettyExtension(path)) ?? 'js'
const shownPath = path ?? `file.${extension}`
if (prettyExtension(`file.${extension}`) === null) {
  console.error(`.${extension} isn't a kind the server pretty-prints (common/pretty-print.js PRETTY_EXTENSIONS); JSON and source maps the viewer formats itself.`)
  process.exit(2)
}

const sides = positionals.map((arg, i) => ({
  name: positionals.length === 1 ? 'file' : i === 0 ? 'before' : 'after',
  label: options.text ? 'given as text' : arg,
  text: options.text ? arg : readFileSync(arg, 'utf8'),
}))

// Printing what was found.
const no = '✗', ok = '✓'
const indent = (text, by = '      ') => text.replaceAll(/^(?=.)/gmu, by)
const quoted = (text, max = 160) => JSON.stringify(text.length > max ? `${text.slice(0, max)}…` : text)
const lineCount = text => (text === '' ? 0 : text.split('\n').length - Number(text.endsWith('\n')))
const plural = (count, word) => `${count.toLocaleString()} ${word}${count === 1 ? '' : 's'}`
const lines = text => plural(lineCount(text), 'line')
const listed = code => indent(code.replace(/\n$/u, ''), '    | ')

// Where an offset falls, 1-based, and its line with a caret under it.
function at(text, offset) {
  const lineStart = text.lastIndexOf('\n', offset - 1) + 1
  const lineEnd = text.indexOf('\n', offset) === -1 ? text.length : text.indexOf('\n', offset)
  const line = text.slice(lineStart, lineEnd)
  const column = offset - lineStart
  const from = Math.max(0, column - 60)
  const shown = `${from > 0 ? '…' : ''}${line.slice(from, column + 100)}${line.length > column + 100 ? '…' : ''}`
  const caret = ' '.repeat(column - from + (from > 0 ? 1 : 0))
  return { where: `${text.slice(0, lineStart).split('\n').length}:${column + 1}`, excerpt: `${shown}\n${caret}^` }
}

// Two strings around where they first differ.
function divergence(a, b, reach = 40) {
  let i = 0
  while (i < a.length && i < b.length && a[i] === b[i]) i++
  const cut = text => `${i > reach ? '…' : ''}${text.slice(Math.max(0, i - reach), i)}⟦${text.slice(i, i + reach)}⟧${text.length > i + reach ? '…' : ''}`
  return { index: i, a: cut(a), b: cut(b) }
}

// Where in a text (as respelled, whose lines are the file's) the character
// its form has at `index` comes from: the shortest prefix whose form runs
// past it, found by halves, as a prefix's form grows with it; its end where
// the form is shorter.
function formOffset(spelled, index) {
  let high = spelled.length, low = 0
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    if (scriptForm(spelled.slice(0, middle + 1)).length > index) high = middle
    else low = middle + 1
  }
  return Math.min(low, Math.max(0, spelled.length - 1))
}

// A node's children paired as sameTree pairs them, `[label, x, y]`, or why
// they can't be (`reason`): a list's empty statements left out, a chain of
// one logical operator by its operands, else by the fields it compares.
function children(x, y) {
  if (Array.isArray(x) && Array.isArray(y)) {
    const [xs, ys] = [x, y].map(list => list.filter(node => node?.type !== 'EmptyStatement'))
    if (xs.length !== ys.length) return { reason: `the file has ${xs.length} items here, the copy ${ys.length}` }
    return { pairs: xs.map((node, i) => [`[${i}]`, node, ys[i]]) }
  }
  if (x?.type === 'LogicalExpression' && y?.type === 'LogicalExpression' && x.operator === y.operator) {
    const [xs, ys] = [chain(x, x.operator), chain(y, y.operator)]
    if (xs.length !== ys.length) return { reason: `a ${x.operator} chain of ${xs.length} operands in the file, ${ys.length} in the copy` }
    return { pairs: xs.map((node, i) => [`<${x.operator} operand ${i}>`, node, ys[i]]) }
  }
  if (x?.type !== y?.type) return { reason: `a ${x?.type ?? typeof x} in the file, a ${y?.type ?? typeof y} in the copy` }
  const [keys, others] = [fields(x), fields(y)]
  if (keys.join() !== others.join()) return { reason: `fields ${keys.join(', ')} in the file, ${others.join(', ')} in the copy` }
  if (x.type === 'Literal' && x.regex) return { reason: `regular expression /${x.regex.pattern}/${x.regex.flags} in the file, /${y.regex?.pattern}/${y.regex?.flags} in the copy` }
  const differing = keys.filter(key => (typeof x[key] !== 'object' || x[key] === null) && x[key] !== y[key])
  if (differing.length > 0) return { reason: differing.map(key => `${key}: ${JSON.stringify(x[key])} in the file, ${JSON.stringify(y[key])} in the copy`).join('; ') }
  return { pairs: keys.filter(key => typeof x[key] === 'object' && x[key] !== null).map(key => [`.${key}`, x[key], y[key]]) }
}

// The deepest node of two trees sameTree reads apart, with the path to it:
// down each first child it reads apart, until none is, or they can't pair.
function apart(x, y, reads) {
  let reason = null, trail = 'program'
  for (;;) {
    const found = children(x, y)
    if (found.reason) { reason = found.reason; break }
    const next = found.pairs.find(([, a, b]) => !sameTree(a, b, reads))
    if (!next) { reason = 'its children read alike: it differs as a whole (a template or `!0` read in a context that holds it as written, say)'; break }
    trail += next[0]
    ;[, x, y] = next
  }
  const copyNode = Array.isArray(y) ? y[0] ?? null : y, node = Array.isArray(x) ? x[0] ?? null : x
  return { trail, reason, node, copyNode }
}

const TREE_NOTE = 'oxc-parser parses both; positions, `raw` and parentheses aside, `!0`/`!1` and plain templates read as literals where the file has no types'
const FORM_NOTE = 'the text with blanks, ( ) ;, quotes, numbers\' spelling and a comma before a closing bracket set aside'

// One candidate copy held to each of sameCode's checks, apart: what fails, and where.
function checks(text, tree, code, csstree) {
  if (extension === 'css') return [{ name: 'css-tree reads both sheets alike', pass: internals.sameCode(text, code, extension, csstree, tree) }]
  const copyTree = parsed(code, extension)
  if (tree === null) return [{ name: 'the file parses', pass: false, detail: 'oxc-parser finds errors in it (above)' }]
  if (copyTree === null) {
    const errors = getOxc().parseSync(`file.${extension}`, code, { lang: extension === 'tsx' ? 'tsx' : /^[cm]?ts$/u.test(extension) ? 'ts' : 'jsx', sourceType: 'unambiguous' }).errors
    return [{ name: 'the copy parses', pass: false, detail: errors.map(error => error.codeframe ?? error.message).join('\n') }]
  }
  const types = typed(extension)
  const reads = { booleans: !types && /![01]/u.test(text), templates: !types && text.includes('`') }
  const results = [{ name: 'the copy parses', pass: true }]
  const dropped = [...droppedBraces(text, code, tree.program, copyTree.program), ...emptyComments(text, tree)]
  const [spelledA, spelledB] = [respelled(text, tree.program, types, reads, dropped), respelled(code, copyTree.program, types, reads, emptyComments(code, copyTree))]
  const [formA, formB] = [scriptForm(spelledA), scriptForm(spelledB)]
  if (formA === formB) results.push({ name: `text form alike (${FORM_NOTE})`, pass: true })
  else {
    const { index, a, b } = divergence(formA, formB)
    const near = spelled => {
      const { where, excerpt } = at(spelled, formOffset(spelled, index))
      return `${where}\n${indent(excerpt, '        ')}`
    }
    results.push({ name: `text form alike (${FORM_NOTE})`, pass: false,
      detail: `first apart at character ${index} of the form:\n  file  ${a}\n  copy  ${b}\nnear:\n  file  ${near(spelledA)}\n  copy  ${near(spelledB)}` })
  }
  const [listA, listB] = [comments(tree), comments(copyTree)]
  const firstComment = listA.findIndex((comment, i) => comment !== listB[i])
  const commentsApart = listA.length !== listB.length || firstComment !== -1
  if (commentsApart) {
    const i = firstComment === -1 ? Math.min(listA.length, listB.length) : firstComment
    const [was, now] = [tree, copyTree].map(parsedTree => parsedTree.comments.filter(comment => !empty(comment))[i])
    results.push({ name: `comments alike, in order (${listA.length} in the file, ${listB.length} in the copy)`, pass: false,
      detail: `comment ${i} first apart:\n  file  ${was ? `${at(text, was.start).where} ${quoted(text.slice(was.start, was.end))}` : '(none)'}\n  copy  ${now ? `${at(code, now.start).where} ${quoted(code.slice(now.start, now.end))}` : '(none)'}` })
  } else results.push({ name: `comments alike, in order (${listA.length})`, pass: true })
  if (sameTree(tree.program, copyTree.program, reads)) results.push({ name: `syntax trees alike (${TREE_NOTE})`, pass: true })
  else {
    const { trail: where, reason, node, copyNode } = apart(tree.program, copyTree.program, reads)
    const place = (source, found) => {
      if (!Number.isInteger(found?.start)) return '(no position)'
      const { where: line, excerpt } = at(source, found.start)
      return `${line} ${found.type ?? ''} ${quoted(source.slice(found.start, found.end))}\n${indent(excerpt, '        ')}`
    }
    results.push({ name: `syntax trees alike (${TREE_NOTE})`, pass: false,
      detail: `first apart at ${where}: ${reason}\n  file  ${place(text, node)}\n  copy  ${place(code, copyNode)}` })
  }
  return results
}

// One side through format()'s steps, told as it goes; its copy where it has one.
async function diagnose({ name, label, text }) {
  console.log(`\n== ${name}: ${label} (${Buffer.byteLength(text).toLocaleString()} bytes, ${lines(text)}, read as .${extension}) ==`)
  if (text === '') {
    console.log('  no file on this side: nothing to print, Compare diffs the other side against nothing')
    return { copy: '', verdict: 'empty' }
  }
  const category = npmFileReadability(shownPath, text).category
  console.log(`  risk reads it as: ${category}${category === 'minified' ? ' (minified: Compare prints its diff whatever printing does to it)' : ''}`)
  if (!printableSize(text)) {
    console.log(`  ${no} larger than ${MAX_PRETTY_BYTES / 1024 / 1024} MiB: the viewer doesn't ask for it, the server would answer 413 file-too-large`)
    return { copy: null, verdict: 'file-too-large', category }
  }
  const verdict = await format(text, extension)
  console.log(`  format(): ${'error' in verdict ? `refused, ${verdict.error}` : `${ok} pretty-printed (${lines(verdict.code)})`}`)
  if (!('error' in verdict)) {
    if (options.copies) console.log(`  its copy:\n${listed(verdict.code)}`)
    return { copy: verdict.code, verdict: 'ready', category }
  }
  if (verdict.error === 'unsupported') {
    console.log(`  .${extension} can't be checked once printed${extension === 'css' ? ': css-tree, an optional peer of @preventive/compare, is missing' : ''}`)
    return { copy: null, verdict: verdict.error, category }
  }

  // The steps format() takes, again, each told.
  const csstree = extension === 'css' ? await loadCssTree() : null
  const oxfmt = await loadFormatter()
  let tree = null
  if (SCRIPTS.has(extension)) {
    try {
      tree = parsed(text, extension)
    } catch (err) {
      console.log(`  ${no} parsing the file for the check threw (format() refuses it so): ${err?.message ?? err}`)
      return { copy: null, verdict: verdict.error, category }
    }
    if (tree === null) {
      const { errors } = getOxc().parseSync(`file.${extension}`, text, { lang: extension === 'tsx' ? 'tsx' : /^[cm]?ts$/u.test(extension) ? 'ts' : 'jsx', sourceType: 'unambiguous' })
      console.log(`  ${no} oxc-parser finds errors in the file:\n${indent(errors.map(error => error.codeframe ?? error.message).join('\n'))}`)
    }
  }
  const input = SCRIPTS.has(extension) ? asLiterals(text, typed(extension) ? null : tree, tree === null ? [] : emptyComments(text, tree)) : text
  if (input !== text) console.log('  `!0`/`!1` and plain templates written as the literals they read as, and an empty `//` dropped, before oxfmt (asLiterals)')
  const result = await oxfmt(`pretty.${extension}`, input, extension === 'css' ? CSS_OPTIONS : PRETTY_OPTIONS).catch(err => ({ thrown: err }))
  if (result.thrown || result.errors.length > 0) {
    console.log(`  ${no} oxfmt couldn't format it (unformattable):\n${indent(result.thrown ? String(result.thrown?.stack ?? result.thrown) : result.errors.map(error => error.codeframe ?? error.message).join('\n'))}`)
    return { copy: null, verdict: verdict.error, category }
  }
  console.log(`  ${ok} oxfmt formatted it; format() takes its copy where every check below passes, for either candidate`)
  if (options.copies) console.log(`  oxfmt's copy:\n${listed(result.code)}`)
  const candidates = [['oxfmt\'s copy as it wrote it', breakAfterComments(result.code, extension)]]
  try {
    const written = breakAfterComments(asWritten(text, result.code, extension, tree), extension)
    if (written === candidates[0][1]) console.log('  (asWritten respells nothing here: one candidate)')
    else candidates.push(['the copy given back the file\'s name escapes and comments before operators (asWritten)', written])
  } catch (err) {
    console.log(`  respelling the copy as the file writes it threw: ${err?.message ?? err}`)
  }
  for (const [what, code] of candidates) {
    console.log(`  checks of ${what}:`)
    let results
    try {
      results = checks(text, tree, code, csstree)
    } catch (err) {
      console.log(`    ${no} a check threw (format() refuses the copy so): ${err?.message ?? err}`)
      continue
    }
    for (const { name: check, pass, detail } of results) console.log(`    ${pass ? ok : no} ${check}${detail ? `\n${indent(detail)}` : ''}`)
    if (results.every(({ pass }) => pass)) console.log('    every check passes here, yet format() refused it: this script and @preventive/compare have drifted apart')
  }
  return { copy: null, verdict: verdict.error, category }
}

const found = []
for (const side of sides) found.push(await diagnose(side))

if (found.length === 2) {
  const [before, after] = found
  const [a, b] = sides.map(side => side.text)
  console.log('\n== Compare (bundle-compare-code.js _printing) ==')
  const failed = found.find(side => side.copy === null)
  const minified = found.some(side => side.category === 'minified')
  if (a === b) console.log('  the two sides are the same: no diff to print')
  else if (failed) {
    console.log(`  a side has no copy (${failed.verdict}): the file is drawn as published with the toggle on`)
    console.log(minified ? '  as a side is minified, its toggle is offered and says it couldn\'t pretty-print, and why'
      : '  as neither side is minified, its toggle isn\'t offered at all: nothing says it failed')
  } else {
    // The copies as Compare draws them: without the layout blank lines one side alone has.
    const drawn = withSharedBlankLines(before.copy, after.copy, ...await Promise.all([before.copy, after.copy].map(copy => layoutBlankLines(copy, extension))))
    if (drawn.before !== before.copy || drawn.after !== after.copy) console.log('  drawn without the layout blank lines one side alone has (withSharedBlankLines)')
    // As _smaller tells it: fewer lines changed, else as many with fewer marks; with whitespace counted,
    // and with Hide whitespace on, which sets indentation aside where the file's kind allows (_unlisted).
    const settings = [['whitespace counted', false], ...whitespaceInsensitive(shownPath, a) && whitespaceInsensitive(shownPath, b) ? [['Hide whitespace on', 'leading']] : []]
    for (const [setting, ignoreWhitespace] of settings) {
      const now = diffSize(drawn.before, drawn.after, ignoreWhitespace), was = diffSize(a, b, ignoreWhitespace)
      const smaller = a !== '' && b !== '' && (now.lines < was.lines || (now.lines === was.lines && now.marks < was.marks))
      const why = minified ? 'a side is minified' : smaller ? (now.lines < was.lines ? 'its printed diff changes fewer lines' : 'its printed diff changes as many lines with fewer marks')
        : a === '' || b === '' ? 'a side is empty and neither is minified' : 'its printed diff changes no less'
      console.log(`  ${setting}: as published ${plural(was.lines, 'line')} changed, ${was.marks} marks; printed ${plural(now.lines, 'line')}, ${now.marks} marks`)
      console.log(`    ${minified || smaller ? ok : no} drawn pretty-printed with the toggle on: ${why}`)
    }
    if (drawn.before === drawn.after) console.log('  the copies as drawn are the same: printed, it says no code changed')
    console.log('  (and only between two managed bundles or two versions of an npm package, a diff not too large to draw unasked)')
  }
}

process.exitCode = found.some(side => side.copy === null) ? 1 : 0
