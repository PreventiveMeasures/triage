// What risk reads of each file of a version (stamps.js npmFileRisk), cached
// per version, and which files node runs as scripts whatever their names.
import { bundleFileSizes, bundleFilesAsMap } from '../../common/bundle-sources.js'
import { npmCommandEvaluated, npmCommandFiles } from '../files/shell-commands.js'
import { npmGypFile, npmInstallCommands } from '../files/install-commands.js'
import { NPM_PROSE } from '../files/readability.js'
import { npmIsScript } from '../files/script.js'
import { npmFileRisk } from '../files/stamps.js'
import { npmRunsInstall, npmUnlistedScripts } from './install-scripts.js'

const keyOf = version => version.bundle ?? version.json ?? version

// A string's escapes as sloppy-mode JavaScript reads them; `\X2E` is just `X2E`.
const ESCAPE = /\\(?:x([\dA-Fa-f]{2})|u([\dA-Fa-f]{4})|u\{([\dA-Fa-f]{1,6})\}|([0-3][0-7]{0,2}|[4-7][0-7]?)|(\r\n|[\s\S]))/gu
const CONTROLS = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' }
const unescaped = body => body.replaceAll(ESCAPE, (escape, x, u, braced, octal, other) => {
  if (octal !== undefined) return String.fromCodePoint(Number.parseInt(octal, 8))
  if (other !== undefined) return /^(?:\r\n|[\n\r\u2028\u2029])$/u.test(other) ? '' : CONTROLS[other] ?? other
  const code = Number.parseInt(x ?? u ?? braced, 16)
  return code <= 0x10FFFF ? String.fromCodePoint(code) : escape
})

// What a case-folding filesystem takes for an ASCII name character, Unicode
// ones that fold into it (`ı`, `ſ`, the Kelvin sign) included.
const FOLDING_INTO = { i: '\u0131', k: '\u212A', s: '\u017F' }
const foldsInto = char => new Set([char, char.toLowerCase(), char.toUpperCase(), ...FOLDING_INTO[char.toLowerCase()] ?? ''])

// Strings that may name a package file: starting `.`, an escape, or one of
// `firsts`. Tried from every unescaped quote, not just where tokens say a
// string starts, since code can be written to be misread. Linear.
function quoted(firsts) {
  const starts = String.raw`(?=[.\\${[...firsts].map(char => String.raw`\u{${char.codePointAt(0).toString(16)}}`).join('')}])`
  const line = quote => String.raw`${quote}(?=${starts}((?:[^${quote}\\\n]|\\(?:\r\n|[\s\S]))*)${quote})`
  return new RegExp(String.raw`(?<=(?:^|[^\\])(?:\\\\)*)(?:${line('"')}|${line("'")}|\x60(?=${starts}((?:[^\x60\\]|\\[\s\S])*)\x60))`, 'gu')
}

// Unescaped, and a template raw too (as `String.raw` reads it); none for a
// template with a substitution.
function valuesOf(quote, body) {
  if (!body.includes('\\')) return quote === '`' && body.includes('${') ? [] : [body]
  if (quote !== '`') return [unescaped(body)]
  return body.replaceAll(/\\[\s\S]/gu, '').includes('${') ? [] : [unescaped(body), body]
}

// A string `import` takes rather than `require`: after `import`/`from` on the
// same line (not a template, a tag call there), or the whole `import(…)` argument.
const DECLARED = /(?<=(?<![\p{ID_Continue}$.#])(?:import|from)[ \t]*)/uy
const CALLED = /(?<=(?<![\p{ID_Continue}$.#])import[ \t]*\([ \t]*)/uy
const ARGUMENT_END = /[ \t]*[,)]/uy
const matchesAt = (regex, text, index) => {
  regex.lastIndex = index
  return regex.test(text)
}
const imported = (text, quote, start, end) => (quote !== '`' && matchesAt(DECLARED, text, start)) || (matchesAt(CALLED, text, start) && matchesAt(ARGUMENT_END, text, end))

const RELATIVE = /^\.\.?(?:\/|$)/u
// `require` runs everything else as JavaScript, `.JSON` included.
const NOT_RUN = /\.(?:json|node)$/u
const TRIED = ['.js', '.json', '.node']
// What `require` takes only as a directory, by `/` alone, on Windows too.
const DIRECTORY = /(?:^|\/)\.{0,2}$/u
// `import` runs a name with an extension only where it knows it.
const EXTENSION = /[^/.][^/]*\.[^/]*$/u

// `spec` resolved against `parts`; null past the top.
export function resolved(parts, spec) {
  const all = [...parts]
  for (const part of spec.split('/')) {
    if (part === '..' && all.pop() === undefined) return null
    if (part !== '..' && part !== '.' && part !== '') all.push(part)
  }
  return all
}
// Parts as a path in the package installed at `root`, compared folded
// (`../LOADS/x` for `loads`); null outside it.
const within = (root, parts) => parts !== null && root.every((part, index) => index < parts.length && (parts[index] === part || folded(parts[index]) === part)) ? parts.slice(root.length).join('/') : null
// `spec` from `dir` ('' for the top) as a package path, `../<name>/x` too.
const joined = (root, dir, spec) => within(root, resolved([...root, ...dir === '' ? [] : dir.split('/')], spec))
// `\` separates on Windows only, so read both ways.
const separated = spec => new Set([spec, spec.replaceAll('\\', '/')])
const requiredPaths = (root, dir, spec) => [...separated(spec)].filter(path => RELATIVE.test(path)).map(path => joined(root, dir, path))
// What a URL reads otherwise than a path.
const URL_READ = /[%?#\\\t\n\r]|[\0- ]$/u
// A relative path read as a URL, as `import`, `exports` and `imports` take it;
// null for an escaped separator (`%2F`), which node refuses, or outside.
function urlJoined(root, dir, spec) {
  if (!RELATIVE.test(spec)) return null
  if (!URL_READ.test(spec)) return joined(root, dir, spec)
  try {
    const base = [...root, ...dir === '' ? [] : dir.split('/')].map(part => `${encodeURIComponent(part)}/`).join('')
    const { pathname } = new URL(spec, `file:///${base}`)
    return /%(?:2f|5c)/iu.test(pathname) ? null : within(root, resolved([], decodeURIComponent(pathname)))
  } catch {
    return null
  }
}

// `node_modules/<name>` as folded parts; none for no valid name.
const NAME = /^(?:@[^/]+\/)?[^/@.][^/]*$/u
const rootOf = name => typeof name === 'string' && NAME.test(name) && name.split('/').every(part => part !== '.' && part !== '..') ? ['node_modules', ...name.split('/')].map(folded) : []

// A path as Windows' and macOS's default filesystems compare it, ignoring case
// and normalization; a lone surrogate as the U+FFFD node writes for it.
const folded = path => path.toWellFormed().normalize('NFC').toUpperCase().toLowerCase()
// The files a path names once installed (npm installs .gitignore as
// .npmignore), and lookups for a `cased` (Linux) and a `folding` filesystem.
function installedOf(files) {
  const exact = new Map(), index = new Map()
  const put = (map, key, path) => map.has(key) ? map.get(key).push(path) : map.set(key, [path])
  for (const path of files.keys()) {
    const aliases = /(?:^|\/)\.gitignore$/u.test(path) ? [path, path.replace(/\.gitignore$/u, '.npmignore')] : [path]
    for (const alias of aliases) {
      put(index, folded(alias), path)
      put(exact, alias, path)
    }
  }
  const keyed = key => index.get(key) ?? []
  return { installed: path => path === null ? [] : keyed(folded(path)), cased: { named: key => exact.get(key) ?? [], fold: path => path }, folding: { named: keyed, fold: folded } }
}

// Every string a JSON value holds, without recursing, as nesting can be deep.
function leaves(value) {
  const found = [], pending = [value]
  while (pending.length > 0) {
    const item = pending.pop()
    if (typeof item === 'string') found.push(item)
    else if (item && typeof item === 'object') for (const each of Object.values(item)) pending.push(each)
  }
  return found
}

// An `exports` or `imports` map's targets by key; a map with no subpath keys
// is the `.` entry's whole (`"exports": "./x"`, or conditions alone).
function mapped(map, subpaths) {
  const keyed = map && typeof map === 'object' && !Array.isArray(map) && Object.keys(map).some(subpaths) ? Object.entries(map) : [['.', map]]
  return keyed.flatMap(([key, value]) => leaves(value).map(target => ({ key, pattern: key.includes('*'), target })))
}

// A package.json's `name`, `main`, `exports` and `imports`, past a BOM as
// node reads it; none where it is no JSON object.
function entriesOf(text) {
  const none = { name: null, main: null, targets: [], exports: [], hasExports: false, imports: [] }
  if (typeof text !== 'string') return none
  try {
    const { name, main, exports, imports } = JSON.parse(text.replace(/^\uFEFF/u, ''))
    const subpaths = mapped(exports, key => key.startsWith('.')).filter(({ key, target }) => key.startsWith('.') && target.startsWith('./'))
    const own = mapped(imports, key => key.startsWith('#')).filter(({ key }) => key.startsWith('#'))
    const targets = [...subpaths, ...own.filter(({ target }) => target.startsWith('./'))]
    return { name, main: typeof main === 'string' && main !== '' ? main : null, targets, exports: subpaths, hasExports: exports !== undefined && exports !== null, imports: own }
  } catch {
    return none
  }
}

const collapsed = path => path.replaceAll(/\/+/gu, '/').replace(/^\//u, '')

// Files an `exports`/`imports` pattern names: the same text at every `*` (for a
// bare `./*`, only extensionless non-prose names), which can fold into the
// pattern's own slashes (`pkg//` reaching `lib/.txt` via `./lib/*.txt`).
function exported(names, root, dir, target, pattern) {
  const path = urlJoined(root, dir, target)
  if (path === null || !pattern || !path.includes('*')) return [path]
  const parts = folded(path).split('*'), stars = parts.length - 1
  const head = parts[0].replace(/\/+$/u, ''), slashes = collapsed(parts.join('/')), tail = parts.at(-1).replace(/^\/+/u, '')
  const both = sides => sides.includes(true) && sides.includes(false) ? ['', '/'] : ['']
  const afters = both(parts.slice(1).map(part => part.startsWith('/'))), befores = both(parts.slice(0, -1).map((part, index) => part.endsWith('/') || (index === 0 && part === '')))
  const shapes = befores.flatMap(before => afters.map(after => ({ after, at: collapsed(`${parts[0]}${before}x`).length - 1, before, length: collapsed(parts.join(`${before}x${after}`)).length })))
  return names.filter(([name, file]) => {
    if (!file.startsWith(head) || !file.endsWith(tail) || (parts.at(-1) === '' && (EXTENSION.test(name) || NPM_PROSE.test(name)))) return false
    return file === slashes || shapes.some(({ after, at, before, length }) => {
      const core = (file.length - length) / stars + 1
      if (!Number.isInteger(core) || core <= 0) return false
      const built = parts.join(`${before}${file.slice(at, at + core)}${after}`)
      return built === file || ((built.includes('//') || built.startsWith('/')) && collapsed(built) === file)
    })
  }).map(([name]) => name)
}

// Where node maps a specifier through `exports` or `imports` entries. EVERY
// stands for an expansion past MAX_EXPANSION, which only a package built to
// stall the reading has; URL reading could shorten its path again.
const MAX_EXPANSION = 64 * 1024
const EVERY = Symbol('every file')
const mappedTo = (entries, value) => entries.flatMap(({ dir, key, target }) => {
  const star = key.indexOf('*')
  if (star === -1 ? key !== value : star !== key.lastIndexOf('*') || value.length < key.length || !value.startsWith(key.slice(0, star)) || !value.endsWith(key.slice(star + 1))) return []
  if (star === -1) return [{ dir, target }]
  const sub = value.slice(star, value.length - (key.length - star - 1))
  return [{ dir, target: (target.split('*').length - 1) * sub.length > MAX_EXPANSION ? EVERY : target.replaceAll('*', sub) }]
})

// A self-reference's subpath (`<name>/x` as `./x`) through `exports`, or as
// is without them.
const selfResolved = (root, { exports, hasExports }, spec) => hasExports
  ? mappedTo(exports.map(entry => ({ ...entry, dir: '' })), spec).map(({ target }) => target === EVERY ? EVERY : urlJoined(root, '', target))
  : [urlJoined(root, '', spec)]

// The first of `extensions` that names a file on `system`; the top is no file.
function firstNamed({ named, fold }, path, extensions) {
  const key = path === '' ? null : fold(path)
  const extension = key === null ? undefined : extensions.find(each => named(`${key}${each}`).length > 0)
  return extension === undefined ? null : `${path}${extension}`
}
const indexFile = (system, path) => firstNamed(system, path === '' ? 'index' : `${path}/index`, TRIED)

// What `require(path)` finds on `system`: the file or path+extension (unless
// a `directory`), else each package.json `main` (or its index), else the index.
function requiredFiles(files, system, root, path, directory) {
  if (path === null) return []
  const file = directory ? null : firstNamed(system, path, ['', ...TRIED])
  if (file !== null) return [file]
  const mains = system.named(path === '' ? 'package.json' : `${system.fold(path)}/package.json`).map(manifest => entriesOf(files.get(manifest)).main).filter(main => main !== null)
    .flatMap(main => [...separated(main)].map(spec => joined(root, path, spec))).filter(at => at !== null)
    .map(at => firstNamed(system, at, ['', ...TRIED]) ?? indexFile(system, at)).filter(found => found !== null)
  return mains.length > 0 ? mains : [indexFile(system, path)].filter(found => found !== null)
}

// Each package.json's directory and entries.
const manifestsOf = files => [...files].filter(([path]) => /(?:^|\/)package\.json$/iu.test(path))
  .map(([path, text]) => ({ dir: path.slice(0, -'package.json'.length - 1), entries: entriesOf(text) }))

// Popular packages have 4 patterns at most; past this, every file counts as loaded.
const MAX_PATTERNS = 64

const dirOf = path => path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''

// Each command an install runs of a version's files, by the directory it runs
// in: a gyp file's only where an install script, its tarball's too, may build it.
function installRuns(version) {
  const builds = npmRunsInstall(version) || npmUnlistedScripts(version) !== null
  return [...bundleFilesAsMap(version)].filter(([path]) => builds || !npmGypFile(path))
    .flatMap(([path, text]) => npmInstallCommands(path, text).map(({ command }) => ({ dir: dirOf(path), command })))
}

// The files those commands run, `{ dir, path, by }`.
function installFiles(version) {
  const commands = new Map()
  for (const { dir, command } of installRuns(version)) {
    if (commands.has(dir)) commands.get(dir).push(command)
    else commands.set(dir, [command])
  }
  return [...commands].flatMap(([dir, all]) => npmCommandFiles(all).map(file => ({ dir, ...file })))
}

// The values of the strings `strings` (quoted) finds in a text, each with
// whether `import` takes it.
function* stringsIn(text, strings) {
  for (const { 1: double, 2: single, 3: template, index: start } of text.matchAll(strings)) {
    const body = double ?? single ?? template, quote = text[start]
    for (const value of valuesOf(quote, body)) yield { value, importing: () => imported(text, quote, start, start + body.length + 2) }
  }
}

// Files node runs as JavaScript whatever their names: reached from entry points,
// an install's commands (`node lib/data.txt`) or a whole-string path a script
// writes, as `require` (all but JSON and addons) or `import` (extensionless)
// would, case-folded too; built paths aren't followed.
const loadedByVersion = new WeakMap()
export function npmLoadedScripts(version) {
  let loaded = loadedByVersion.get(keyOf(version))
  if (loaded) return loaded
  loaded = new Set()
  const files = bundleFilesAsMap(version), { installed, cased, folding } = installedOf(files), queue = []
  const top = entriesOf(files.get(files.has('package.json') ? 'package.json' : installed('package.json')[0]))
  const root = rootOf(top.name)
  const runs = (path, by) => !(by === 'require' ? NOT_RUN : EXTENSION).test(path)
  // Each folded path once per loader and whether it runs.
  const tried = new Set()
  const add = (path, by) => {
    const key = path === null ? null : `${by}\0${runs(path, by)}\0${folded(path)}`
    if (key === null || tried.has(key)) return
    tried.add(key)
    for (const file of installed(path)) {
      const text = files.get(file)
      if (loaded.has(file) || npmIsScript(file, text) || text?.runnable === false || (!runs(path, by) && !runs(file, by))) continue
      loaded.add(file)
      if (typeof text === 'string') queue.push(file)
    }
  }
  // A cased filesystem finds a subset of what a folding one finds.
  const requires = (path, directory) => {
    const found = requiredFiles(files, folding, root, path, directory)
    if (found.length > 0) for (const file of [...found, ...requiredFiles(files, cased, root, path, directory)]) add(file, 'require')
  }
  requires('', true)
  const manifests = manifestsOf(files)
  const targets = manifests.flatMap(({ dir, entries }) => entries.targets.map(({ pattern, target }) => [dir, target, pattern && target.includes('*')]))
  if (targets.filter(([, , pattern]) => pattern).length > MAX_PATTERNS) for (const path of files.keys()) add(path, 'require')
  else {
    const names = targets.some(([, , pattern]) => pattern) ? [...files.keys()].map(name => [name, folded(name)]) : []
    for (const [dir, target, pattern] of targets) for (const file of exported(names, root, dir, target, pattern)) add(file, 'require')
  }
  for (const [path, text] of files) if (npmIsScript(path, text)) queue.push(path)
  const specifiers = manifests.flatMap(({ dir, entries }) => entries.imports.map(({ key, target }) => ({ dir, key, target })))
  // A path from the package's own name, after `/` or Windows' `\\`.
  const named = value => root.length > 0 && value.length > top.name.length && '/\\'.includes(value[top.name.length])
    && folded(value.slice(0, top.name.length)) === root.slice(1).join('/')
  const seen = new Set(), strings = quoted([...root.length > 0 ? foldsInto(top.name[0]) : [], ...specifiers.length > 0 ? ['#'] : []])
  const subpathsOf = spec => selfResolved(root, top, spec)
  let every = false
  const reach = (path, by) => {
    if (path !== EVERY) return add(path, by)
    if (!every) for (const file of files.keys()) add(file, 'require')
    every = true
  }
  // A `#` specifier through `imports`, to a path or the package's own name.
  const own = (value, by) => {
    if (seen.has(`${by}\0#\0${value}`)) return
    seen.add(`${by}\0#\0${value}`)
    for (const { dir, target } of mappedTo(specifiers, value)) {
      const paths = target === EVERY ? [EVERY] : target.startsWith('./') ? [urlJoined(root, dir, target)] : named(target) ? subpathsOf(`./${target.slice(top.name.length + 1)}`)
        : root.length > 0 && target === top.name ? subpathsOf('.') : []
      for (const path of paths) reach(path, by)
    }
  }
  const follow = (value, dir, importing) => {
    if (value.startsWith('#')) return own(value, importing() ? 'import' : 'require')
    const selfNamed = named(value)
    const [from, spec] = selfNamed ? ['', `./${value.slice(top.name.length + 1)}`] : [dir, value]
    if (!RELATIVE.test(spec.replaceAll('\\', '/'))) return
    const by = importing() ? 'import' : 'require', key = `${by}\0${from}\0${spec}`
    if (seen.has(key)) return
    seen.add(key)
    if (selfNamed) {
      for (const path of subpathsOf(spec)) reach(path, by)
      if (top.hasExports) return
    }
    if (by === 'require') for (const required of requiredPaths(root, from, spec)) requires(required, DIRECTORY.test(spec))
    add(urlJoined(root, from, spec), 'import')
  }
  const read = (text, dir) => { for (const { value, importing } of stringsIn(text, strings)) follow(value, dir, importing) }
  for (const { dir, path, by } of installFiles(version)) if (by === 'node') for (const required of requiredPaths(root, dir, `./${path}`)) requires(required, DIRECTORY.test(path))
  for (const { dir, command } of installRuns(version)) for (const code of npmCommandEvaluated(command)) read(code, dir)
  for (let index = 0; index < queue.length; index++) read(files.get(queue[index]), dirOf(queue[index]))
  loadedByVersion.set(keyOf(version), loaded)
  return loaded
}

// Files an install's commands hand a shell by path, whatever their names (`sh
// setup`), or run by it alone (`./setup`) with no hashbang to say what reads
// them, as then a shell does.
const shelledByVersion = new WeakMap()
export function npmShelledScripts(version) {
  let shelled = shelledByVersion.get(keyOf(version))
  if (!shelled) {
    const files = bundleFilesAsMap(version), named = installFiles(version).filter(({ by }) => by !== 'node')
    const { installed } = named.length > 0 ? installedOf(files) : {}
    shelled = new Set(named.flatMap(({ dir, path, by }) => installed(joined([], dir, path)).filter(file => by === 'sh' || !String(files.get(file)).startsWith('#!'))))
    shelledByVersion.set(keyOf(version), shelled)
  }
  return shelled
}

// Read as a script too where node or a shell runs it as one (npmLoadedScripts, npmShelledScripts).
const reads = new WeakMap()
export function npmVersionFileRisk(version, path) {
  let files = reads.get(keyOf(version))
  if (!files) reads.set(keyOf(version), files = new Map())
  if (!files.has(path)) {
    const text = bundleFilesAsMap(version).get(path)
    files.set(path, npmFileRisk(path, typeof text === 'string' ? text : null, bundleFileSizes(version).get(path), npmLoadedScripts(version).has(path), npmShelledScripts(version).has(path)))
  }
  return files.get(path)
}

const versionHosts = new WeakMap()
export function npmVersionHosts(version) {
  let hosts = versionHosts.get(keyOf(version))
  if (!hosts) {
    hosts = new Set()
    for (const path of bundleFilesAsMap(version).keys()) for (const host of npmVersionFileRisk(version, path).hosts?.keys() ?? []) hosts.add(host)
    versionHosts.set(keyOf(version), hosts)
  }
  return hosts
}
