// What a `run:` script fetches and runs past what a lockfile or a digest pins,
// command by command (shell.js), each with its line in the script from 0.
import { NPM_INSTALLS, fetched, npmToolFinds, optionsOf, projectOf, valuesOf } from './packages.js'
import { pathFrom, scriptCommands, scriptLines, uncommented } from './shell.js'
import { SHELLS as SHELL_NAMES } from '../../files/runs-code.js'
import { readImage } from '../uses.js'

// A program's file name, lowercase, past its directory and a Windows extension.
const programOf = word => (word ?? '').split(/[/\\]/u).at(-1).toLowerCase().replace(/\.(?:cmd|exe|bat|ps1)$|@[\w.-]*$/u, '')

const SHELLS = new RegExp(String.raw`^(?:${SHELL_NAMES}|python[\d.]*|node|perl|ruby|php|iex|invoke-expression)$`, 'u')
const FETCHERS = /^(?:curl|wget|irm|iwr|invoke-restmethod|invoke-webrequest)$/u
// A script fetched and run on one line: `<(curl …)`, `-c "$(curl …)"`, `iex (irm …)`.
// Each gap is bounded, as a line may start one of these at every word.
const FETCHED_AND_RUN = [
  /(?:\b(?:(?:ba|z|da|k)?sh|source)|(?:^|[\s;&|(])\.)\s+(?:-\S+\s+){0,20}<\(\s*(?:curl|wget)\b/iu,
  /\b(?:(?:ba|z|da|k)?sh|python[\d.]*|node|perl|ruby)\s+(?:-\S+\s+){0,20}-c\s+["']?\$\(\s*(?:curl|wget)\b/iu,
  /\b(?:iex|invoke-expression)\b[^|;]{0,200}\b(?:irm|iwr|invoke-restmethod|invoke-webrequest|downloadstring)\b/iu,
]

// The file curl or wget saves to (`-o f`, `-of`, `--output f`, curl's `-O`,
// wget's by its URL), or PowerShell's (`-OutFile f`); else null.
function savedTo(program, argv) {
  for (let at = 1; at < argv.length; at++) {
    const outFile = /^-outfile(?::(.+))?$/iu.exec(argv[at]), word = argv[at]
    if (outFile && !/^(?:curl|wget)$/u.test(program)) return outFile[1] ?? argv[at + 1] ?? null
    const attached = { curl: /^-[a-zA-Z]*o(.+)$/u, wget: /^-[a-zA-Z]*O(.+)$/u }[program]?.exec(word)
    if (attached) return attached[1] === '-' ? null : attached[1]
    if (program === 'curl' && (/^-[a-zA-Z]*o$/u.test(word) || word === '--output')) return argv[at + 1] ?? null
    if (program === 'wget' && (/^-[a-zA-Z]*O$/u.test(word) || word === '--output-document')) return argv[at + 1] === '-' ? null : argv[at + 1] ?? null
    const joined = /^(?:--output|--output-document)=(.+)$/u.exec(word)
    if (joined) return joined[1]
  }
  const url = program === 'wget' || (program === 'curl' && argv.some(word => /^-[a-zA-Z]*O[a-zA-Z]*$/u.test(word) || word === '--remote-name')) ? argv.find(word => /^https?:\/\//u.test(word)) : null
  return url ? URL.parse(url)?.pathname.split('/').at(-1) || null : null
}

// A path from the current directory, its `./` (PowerShell's `.\`, its `\`
// read as an escape) taken off, and the `)` PowerShell's `(…)` ends in.
const local = path => path.replaceAll(/^\.\/?|\)$/gu, '')

// node's options that take the next word (`--title x`), listed as nothing in
// their names tells them from the rest.
const NODE_VALUED = new RegExp([String.raw`^(?:-C|--(?:allow-fs-(?:read|write)|build-snapshot-config|conditions|(?:cpu|heap)-prof-(?:dir|interval|name)|debug-port|diagnostic-dir`,
  String.raw`disable-(?:proto|warning)|dns-result-order|env-file(?:-if-exists)?|experimental-(?:config-file|default-type|sea-config|test-isolation)|heapsnapshot-(?:near-heap-limit|signal)`,
  String.raw`icu-data-dir|input-type|inspect-(?:port|publish-uid)|localstorage-file|max-(?:http-header-size|old-space-size-percentage)|network-family-autoselection-attempt-timeout`,
  String.raw`openssl-config|redirect-warnings|report-(?:dir|directory|filename|signal)|secure-heap(?:-min)?|test-(?:concurrency|coverage-[a-z]+|isolation|name-pattern|random-seed)`,
  String.raw`test-(?:reporter-destination|rerun-failures|shard|skip-pattern|timeout)|title|tls-(?:cipher-list|keylog)|trace-(?:event-(?:categories|file-pattern)|require-module)`,
  String.raw`unhandled-rejections|use-largepages|v8-pool-size|watch-(?:kill-signal|path)))$`].join('|'), 'u')

// Each interpreter's options naming the code or the module it runs (`code`) and
// those loading a file besides (`loads`), what is joined to one matched, others
// taking a value, and one by which every word is a script (`all`); a shell's by
// default.
const INTERPRETERS = [
  { program: /^python/u, code: /^-[bBdEiIOPqRsSuvx]*[cm](.+)?$/u, valued: /^(?:-[bBdEiIOPqRsSuvx]*[WX]|--check-hash-based-pycs)$/u, all: /^-[bBdEiIOPqRsSuvx]*m/u },
  { program: /^node$/u, code: /^(?:-e|-pe?|--(?:eval|print|run)(?:=(.*))?)$/u, loads: /^(?:-r|--(?:require|import|loader|experimental-loader|test-reporter|test-global-setup|snapshot-blob)(?:=(.+))?)$/u, valued: NODE_VALUED, all: /^--test$/u },
  { program: /^perl$/u, code: /^-[acilnpswW0-7]*[eE](.+)?$/u, valued: /^-[acnpswW]*I$/u },
  // A name joined to `-r` (`-rjson`) is a library's, a file's a path.
  { program: /^ruby$/u, code: /^-[aclnpsSvwW0-7]*e(.+)?$/u, loads: /^-[aclnpsSvwW0-7]*r([./].*)?$/u, valued: /^(?:-[aclnpsSvwW0-7]*[CEIX]|--(?:(?:(?:ex|in)ternal-)?encoding|enable|disable|dump|parser|backtrace-limit|crash-report))$/u },
  { program: /^php$/u, code: /^(?:-[rR]|--(?:run|process-code)(?:=|$))(.+)?$/u, loads: /^(?:-[dz]|--(?:define|zend-extension)(?:=|$))(.+)?$/u, valued: /^(?:-[BEcSt]|--(?:php-ini|process-begin|process-end|server|docroot))$/u, fed: /^--$/u },
  { program: /^(?:pwsh|powershell)$/u, code: /^-c(?:ommand)?$/iu, valued: /^-(?:ep|ex\w*|\w+format|inp|if|of?|v|version|w|windowstyle|wd|workingdirectory|config\w*|settings\w*|custompipename|psconsolefile)$/iu },
  // Its options are those of any cmdlet, which name no code: what it is fed
  // runs, else its words, a file they read (`(Get-Content x)`) too.
  { program: /^(?:iex|invoke-expression)$/u, code: /(?!)/u, valued: /^-(?:(?:error|warning|information|progress)action|(?:error|warning|information|out|pipeline)variable|outbuffer|ea|wa|infa|proga|ev|wv|iv|ov|pv|ob)$/iu, all: /(?:)/u },
  // A `-` ends its options (`ends`), and a script may follow.
  { program: /(?:)/u, code: /^-[a-zA-Z]*c[a-zA-Z]*$/u, loads: /^--(?:rcfile|init-file)$/u, valued: /^[-+][a-zA-Z]*[oO][efuvxET]*$/u, fed: /^-[a-zA-Z]*s[a-zA-Z]*$/u, ends: /^-$/u },
]
const STDIN = /^(?:-|\/dev\/stdin|\/dev\/fd\/0|\/proc\/self\/fd\/0)$/u

// What a shell or an interpreter runs: the files its options load and its
// script (`files`), or what it is fed (`fed`) where it has no script, nor code
// or a module its options name.
function runBy([program, ...words]) {
  const { code, loads, valued, fed, all, ends } = INTERPRETERS.find(each => each.program.test(programOf(program)))
  const files = []
  let at = 0, coded = false, every = false
  for (; at < words.length; at++) {
    const word = words[at]
    const load = loads?.exec(word), named = code.exec(word)
    if (all?.test(word)) every = true
    if (load) files.push(load[1] ?? words[++at])
    else if (named) {
      coded = true
      if (named[1] === undefined && words[++at] === '-') return { files, fed: true }
    } else if (!coded && (fed?.test(word) || STDIN.test(word))) return { files: ends?.test(word) ? [...files, words[at + 1]] : files, fed: true }
    else if (valued.test(word)) at++
    else if (!/^[-+]/u.test(word)) break
  }
  // A module may run what it is given (`python -m pdb x.py`), else data to it.
  const scripts = every ? words.slice(at).filter(word => !coded || /\.pyw?$/u.test(word)) : words.slice(at, coded ? at : at + 1)
  return { files: [...files, ...scripts], fed: !coded && scripts.length === 0 }
}

// The files a command runs: its program, and those of a shell or an
// interpreter, php's by a setting too (`-d auto_prepend_file=x`).
const filesRun = ({ argv }) => [argv[0], ...SHELLS.test(programOf(argv[0])) ? runBy(argv).files : argv[0] === 'source' || argv[0] === '.' ? [argv[1]] : []]
  .filter(Boolean).map(file => local(file.replace(/^(?:auto_(?:ap|pre)pend_file|(?:zend_)?extension)=/u, '')))

// What pip, pipx and uv read as a path, not a package: the project's own
// (`.`, `.[dev]`), or a file or a directory.
const isPythonPath = text => /^\.{1,2}(?:\[|$)|(?:^|@\s*)file:/iu.test(text) || (!/:\/\/|^\w+\+/u.test(text) && /\/|\.(?:whl|zip|tgz|tar\.\w+)(?:\[|$)/iu.test(text))
const pythonPackage = text => {
  if (isPythonPath(text)) return null
  if (/^(?:git\+|https?:)/iu.test(text)) return { name: text, spec: null, exact: /@[\da-f]{40}(?:#|$)/u.test(text), registry: false }
  const m = /^([\w.-]+)(?:\[[^\]]*\])?\s*(.*)$/u.exec(text)
  return m && { name: m[1], spec: m[2] || null, exact: /^===?\s*[\w.!+-]+$/u.test(m[2]), registry: true }
}

// The packages pip installs by name, not a requirements file's.
const PIP_VALUED = /^(?:-r|--requirement|-c|--constraint|-e|--editable|-i|--index-url|--extra-index-url|-t|--target|--prefix|--root|-f|--find-links)$/u
const pip = (tool, argv, from) => optionsOf(argv, from, PIP_VALUED).operands.flatMap(text => fetched(tool, pythonPackage(text), { ecosystem: 'pypi' }))
// A package named `name@version`, as Go's, crates' and Deno's are.
const atVersion = (text, exact) => {
  const at = text.lastIndexOf('@')
  const spec = at > 0 ? text.slice(at + 1) : null
  return { name: at > 0 ? text.slice(0, at) : text, spec, exact: spec !== null && exact(spec), registry: true }
}
// uv's own way to name a tool's version, `ruff@0.5.0`, else as pip does.
const uvPackage = text => {
  const read = pythonPackage(text), version = /^@(\S.*)$/u.exec(read?.spec ?? '')?.[1]
  return version ? { ...read, spec: version, exact: /^\d/u.test(version) } : read
}

function python(program, argv) {
  if (program === 'pip' || /^pip\d/u.test(program)) return argv[1] === 'install' ? pip(program, argv, 2) : []
  if (/^python[\d.]*$/u.test(program) && argv[1] === '-m' && /^pip\d?$/u.test(argv[2] ?? '') && argv[3] === 'install') return pip(`${program} -m pip`, argv, 4)
  if (program === 'uv' && argv[1] === 'pip' && argv[2] === 'install') return pip('uv pip', argv, 3)
  if (program === 'uvx' || (program === 'uv' && argv[1] === 'tool' && /^(?:run|install)$/u.test(argv[2] ?? ''))) {
    const options = optionsOf(argv, program === 'uvx' ? 1 : 3, /^--(?:from|python|with)$/u), [spec] = [...valuesOf(options, '--from'), ...options.operands]
    return fetched(program === 'uvx' ? 'uvx' : `uv tool ${argv[2]}`, spec && uvPackage(spec), { ecosystem: 'pypi' })
  }
  if (program === 'pipx' && /^(?:run|install)$/u.test(argv[1] ?? '')) {
    const options = optionsOf(argv, 2, /^--(?:spec|python)$/u), [spec] = [...valuesOf(options, '--spec'), ...options.operands]
    return fetched(`pipx ${argv[1]}`, spec && pythonPackage(spec), { ecosystem: 'pypi' })
  }
  return []
}

const EXACT_SEMVER = text => /^=?\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/u.test(text)

// `go install x@v y@v`, `go run x@v`, a version held to Go's checksum database.
function go(argv) {
  const { operands } = optionsOf(argv, 2, /^-(?:o|modfile|tags|ldflags|gcflags|C|exec)$/u)
  return (argv[1] === 'run' ? operands.slice(0, 1) : operands).filter(target => target.includes('@'))
    .flatMap(target => fetched(`go ${argv[1]}`, atVersion(target, spec => /^v\d+\.\d+\.\d+/u.test(spec)), { ecosystem: 'go' }))
}

// `cargo install`: each crate by its version, or a repository by its commit;
// `locked` with `--locked`.
function cargo(argv) {
  if (argv.includes('--path')) return []
  const options = optionsOf(argv, 2, /^--(?:version|git|branch|rev|tag|root|features|registry|index|bin|example|target|profile|jobs)$|^-[jF]$/u)
  const [git = null] = valuesOf(options, '--git'), [version = null] = valuesOf(options, '--version'), [ref = null] = valuesOf(options, '--rev', '--tag', '--branch')
  const locked = argv.includes('--locked'), specs = git ? [{ name: git, spec: ref, exact: /^[\da-f]{40}$/u.test(valuesOf(options, '--rev')[0] ?? ''), registry: false }] : options.operands.map(crate => atVersion(crate, EXACT_SEMVER))
  return specs.flatMap(spec => fetched(`cargo ${argv[1]}`, { ...spec, spec: spec.spec ?? version, exact: spec.exact || (!git && EXACT_SEMVER(version ?? '')), locked }, { ecosystem: 'crates' }))
}

// `gem install x [-v 1.2.3]`, `gem install x:1.2.3`, not a gem's own file.
function gem(argv) {
  const options = optionsOf(argv, 2, /^(?:-v|--version|-i|--install-dir|-s|--source|-n|--bindir)$/u), [version = null] = valuesOf(options, '-v', '--version')
  return options.operands.filter(text => !text.endsWith('.gem')).flatMap(text => {
    const [name, spec = version] = text.split(':')
    return fetched('gem install', { name, spec, exact: /^=?\s*\d+(?:\.\d+)+$/u.test(spec ?? ''), registry: true }, { ecosystem: 'rubygems' })
  })
}

// `deno run|install|x` of a URL or a registry's package.
function deno(argv) {
  const target = argv.slice(2).find(word => /^(?:https?:\/\/|npm:|jsr:)/u.test(word))
  if (!target) return []
  return fetched(`deno ${argv[1]}`, /^(?:npm|jsr):/u.test(target) ? atVersion(target.replace(/^(?:npm|jsr):/u, ''), EXACT_SEMVER)
    : { name: target, spec: null, exact: /@v?\d+\.\d+\.\d+/u.test(target), registry: false }, { ecosystem: 'deno' })
}

function others(program, argv) {
  if (program === 'go' && /^(?:install|run)$/u.test(argv[1] ?? '')) return go(argv)
  if (program === 'cargo' && /^(?:install|binstall)$/u.test(argv[1] ?? '')) return cargo(argv)
  if (program === 'gem' && argv[1] === 'install') return gem(argv)
  return program === 'deno' && /^(?:run|install|x|compile)$/u.test(argv[1] ?? '') ? deno(argv) : []
}

// An option of docker's or podman's that takes the next word: a letter's, others
// before it or not (`-itv`), and any long one but those that take none.
const DOCKER_VALUED = /^(?:-[ditqP]*[cehlmpuvw]|--(?!(?:detach|interactive|tty|init|rm|rmi|privileged|publish-all|read-only|no-healthcheck|oom-kill-disable|sig-proxy|disable-content-trust|quiet|use-api-socket|all-tags|help|replace|tls-verify|http-proxy|env-host|no-hosts|no-hostname|read-only-tmpfs|passwd|unsetenv-all)$)[a-z\d-]+)$/u

// What a command fetches or runs unpinned, but a script fetched and run.
function commandFinds(command) {
  const { argv } = command
  const program = programOf(argv[0])
  if (/^(?:docker|podman)$/u.test(program) && /^(?:run|pull|create)$/u.test(argv[1] ?? '')) {
    const image = argv.slice(2).find((word, at, words) => !word.startsWith('-') && !DOCKER_VALUED.test(words[at - 1] ?? '') && (argv[1] === 'pull' || words[at - 1] !== '-a'))
    return image ? [{ kind: 'image', text: image, read: readImage(image) }] : []
  }
  if (program === 'git' && argv[1] === 'clone') return [{ kind: 'clone', url: argv.slice(2).find(word => /^(?:https?:|git@|git:|ssh:)/u.test(word)) ?? null }]
  return [...npmToolFinds(program, argv), ...python(program, argv), ...others(program, argv)]
}

const INSTALLS = new Map([['npm', new RegExp(`^(?:ci|clean-install|ic|install-clean|${NPM_INSTALLS})$`, 'u')], ['pnpm', /^(?:i|install|add)$/u], ['bun', /^(?:i|install|add)$/u]])
// An install's options that leave the project's node_modules as they are.
const NOT_LOCAL = /^(?:-[ghv]|--location=global|--help|--version|--(?:global|package-lock-only|lockfile-only|dry-run)(?:=true)?)$/u

// A script's installs of a project's packages: each one's `order`, the
// directory it installs into (`into`, from the step's, '' for it), and whether
// it leaves devDependencies out (`prod`), by an option or NODE_ENV.
export function installsOf(script, production = false) {
  const found = []
  let exported = production
  for (const { argv, dir, env, order } of scriptCommands(script)) {
    const program = programOf(argv[0])
    if (program === 'export') for (const word of argv) if (word.startsWith('NODE_ENV=')) exported = word === 'NODE_ENV=production'
    const options = optionsOf(argv, 1), [command] = options.operands
    if (argv.some(word => NOT_LOCAL.test(word)) || !(program === 'yarn' ? command === undefined || command === 'install' : INSTALLS.get(program)?.test(command ?? ''))) continue
    // npm installs what `--include` names whatever leaves it out.
    const prod = !valuesOf(options, '--include').includes('dev') && (valuesOf(options, '--omit').includes('dev') || /^prod(?:uction)?$/u.test(valuesOf(options, '--only')[0] ?? '')
      || argv.some(word => /^--prod(?:uction)?$/u.test(word)) || (env.NODE_ENV ?? (exported ? 'production' : '')) === 'production')
    const project = projectOf(argv)
    found.push({ order, into: project === null ? dir : pathFrom(dir, project), prod })
  }
  return found
}

// A script's line, as a finding names what it runs, cut short.
const excerpt = text => { const trimmed = text.trim().replaceAll(/\s+/gu, ' '); return trimmed.length > 120 ? `${trimmed.slice(0, 119)}…` : trimmed }

// Everything a script fetches and runs past a pin, in its order.
export function scriptFinds(script) {
  const excerpts = new Map(), found = []
  const lines = new Map(scriptLines(script).map(({ text, line }) => [line, text]))
  const excerptOf = line => { if (!excerpts.has(line)) excerpts.set(line, excerpt(lines.get(line) ?? '')); return excerpts.get(line) }
  for (const [line, text] of lines) {
    const { code } = uncommented(text)
    if (FETCHED_AND_RUN.some(pattern => pattern.test(code))) found.push({ kind: 'remote-script', line, command: excerptOf(line) })
  }
  const commands = scriptCommands(script)
  // The line each file was saved on, and the last shell each pipeline feeds.
  const saved = new Map(), shells = new Map(commands.filter(({ argv }) => SHELLS.test(programOf(argv[0])) && runBy(argv).fed).map(({ pipeline, order }) => [pipeline, order]))
  for (const command of commands) {
    const program = programOf(command.argv[0])
    const fetches = FETCHERS.test(program)
    if (fetches && shells.get(command.pipeline) > command.order) found.push({ kind: 'remote-script', line: command.line, command: excerptOf(command.line) })
    const file = fetches ? savedTo(program, command.argv) ?? command.out : null
    if (file) saved.set(local(file), command.line)
    for (const name of fetches ? [] : filesRun(command)) {
      if (!saved.has(name)) continue
      found.push({ kind: 'remote-script', line: command.line, command: excerptOf(saved.get(name)) })
      saved.delete(name)
    }
    for (const each of commandFinds(command)) found.push({ ...each, line: command.line, order: command.order, dir: command.dir })
  }
  const told = new Set()
  return found.filter(({ order: _order, ...each }) => { const key = JSON.stringify(each); return !told.has(key) && told.add(key) }).toSorted((a, b) => a.line - b.line)
}
