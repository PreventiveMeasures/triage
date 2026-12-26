// What a file's code can do beyond itself (RUNS_CODE). A quick read, not a parse,
// to make plain cases harder to miss: code built at runtime (`window['ev' + 'al']`)
// goes unseen, so no label doesn't mean none. Shell scripts are read whole, as
// are the commands an install runs of a file (install-commands.js).
import { NPM_MAX_FOUND, jsMatchAll, jsOffset, lineOf, npmIsScript, npmNamesShell } from './script.js'
import { stretched } from './characters.js'
import { npmCommandEvaluated } from './shell-commands.js'
import { npmInstallCommands } from './install-commands.js'

// Blanks and comments between a call's parts (`Function/* note */(…)`), a
// comment of 100 characters and 20 of them at most: many run together, each
// naming a part (`//Function`), would each be read on to the last's end.
const COMMENT = String.raw`/\*(?:[^*]|\*(?!/)){0,100}\*/|//[^\n]{0,100}\n`
const GAP = String.raw`\s*(?:(?:${COMMENT})\s*){0,20}`
// Called directly, optionally, or via call/apply.
const FUNCTION_CALLED = String.raw`(?:${GAP}\??\.${GAP}(?:call|apply))?${GAP}(?:\?\.${GAP})?\(`
// Not `Function('return this')`: how older code (lodash, core-js) finds the
// global object.
const GLOBAL_FOUND = String.raw`(?!${GAP}(?<quote>["'\u0060])\s*return\s+this\s*;?\s*\k<quote>${GAP}\))`
// The environment, whole: not one variable of it (`process.env.HOME`).
const ENV = String.raw`process${GAP}\.${GAP}env(?![\p{ID_Continue}$])(?!${GAP}(?:\??\.|\[))`
// Its values read out whole, not entries picked among (`.filter(…)`, as npm's
// agent finds its proxy). Matched only to its `(`, so jsMatchAll still reads a
// copy's `{`.
const PICKED = String.raw`${GAP}\)${GAP}\??\.${GAP}(?:filter|find|findLast|some|every|reduce)(?![\p{ID_Continue}$])`
const COPY = String.raw`(?:\{${GAP}\.\.\.${GAP})?`
const ENV_WHOLE = String.raw`(?=JSON|Object|URLSearchParams)(?<![\p{ID_Continue}$.])(?:JSON${GAP}\.${GAP}stringify|URLSearchParams)${GAP}\((?=${GAP}${COPY}${ENV})`
  + String.raw`|(?=Object)(?<![\p{ID_Continue}$.])Object${GAP}\.${GAP}(?:values|entries)${GAP}\((?=${GAP}${COPY}${ENV}(?!${PICKED}))`
// A shell, as a hashbang or a pipe names it; SHELL_PATH also takes a path or
// env with its options and settings (`| /usr/bin/env -S MODE=x bash`).
// SHELL_OR_PLACE prefilters SHELL, PERSISTENCE and case-insensitive credentials.
export const SHELLS = String.raw`(?:(?:ba|z|da|k|mk|c|tc|fi|a)?sh|pwsh|powershell)`
const SHELL_PATH = String.raw`(?:(?:\/[\w.-]{1,40}){0,8}\/)?(?:env(?:[^\S\n]+(?:-[\w-]{1,20}(?:=\S{0,100}|[^\S\n]+(?!-)[^\s=]{1,100})?|\w{1,40}=\S{0,100})){0,6}[^\S\n]+)?`
const SHELL_OR_PLACE = String.raw`curl|wget|\|\s*(?:sudo|${SHELL_PATH}${SHELLS})|powershell|pwsh|rundll32|osascript|mshta|certutil|bitsadmin|\/dev\/(?:tcp|udp)|iex|invoke-expression`
  + String.raw`|\$profile|profile\.ps1|config\.fish|conf\.d|bashrc|zshrc|zshenv|zlogin|bash_profile|bash_login|zprofile|\.profile|Launch(?:Agents|Daemons)|systemd|systemctl|\.claude|\.vscode|trufflehog|metadata\.google\.internal|["'\x60\/\\]gh(?:\.exe)?["'\x60]`
// Prefilters for the case-sensitive credential kinds of HOLDS.
const SAYS_CREDENTIALS = String.raw`auth(?:[^\S\n]|[\\^\x60]\r?\n)+token|169\.254\.169\.254|Runner\.Worker|\/proc\/`
// Most code says none of RUNS_CODE, ruled out at once. Shell commands and
// places are case-insensitive, as Windows writes them.
const SAYS_SHELL_OR_PLACE = new RegExp(SHELL_OR_PLACE, 'iu')
const SAYS_CODE = new RegExp(String.raw`eval|Function${FUNCTION_CALLED}|vm["'\x60]|_compile|child_process|\.(?:npmrc|ssh|aws)|_TOKEN|${SAYS_CREDENTIALS}|(?:stringify|values|entries|URLSearchParams)${GAP}\(${GAP}(?:\{${GAP}\.\.\.${GAP})?process${GAP}\.${GAP}env|publish|whoami|registry\.(?:npmjs\.org|yarnpkg\.com)`, 'u')
const SAYS_ANY = { test: text => SAYS_CODE.test(text) || SAYS_SHELL_OR_PLACE.test(text) }

// A global name (or `window.eval`), not a property (`vm.eval`) or part of
// another (`evaluate`). The lookbehinds run only where a name starts.
const GLOBAL = 'globalThis|window|global|self'
const named = name => String.raw`(?=${GLOBAL}|${name})(?<![\p{ID_Continue}$#])(?<!(?<!\.)\.${GAP})(?<!\bfunction${GAP})(?:(?:${GLOBAL})${GAP}\??\.${GAP})?${name}`
// A token's name where its value is read: not tested for absence
// (`!process.env.GITHUB_TOKEN`), deleted, only set (but a destructuring
// default is a read), declared, or typed.
const TOKEN_VAR = '(?:NPM|GITHUB)_TOKEN'
const SET = String.raw`\s{0,4}=(?![=>])`
// Typed, not read: `?:` or a primitive type, which no destructuring target
// is; not `undefined`, which may be a ternary's choice.
const TYPED = String.raw`\s{0,4}(?:\?:|:\s{0,4}(?:string|number|boolean|unknown|any)(?![\p{ID_Continue}$]))`
// What follows a token negated or deleted whole (not `!token.trim()`): closing
// parentheses not then read from, or what ends an operand.
const ABSENT_ENDS = String.raw`\s{0,4}(?:(?:\)\s{0,4}){1,4}(?![\s)]{0,8}(?:[.[(]|\?\.))|&&|\|\||\?\?|\?(?!\.)|[;,:}\]]|$)`
const TOKEN_NAME = String.raw`(?=NPM|GITHUB)(?<![\p{ID_Continue}$])(?<!\b(?:const|let|var)\s{1,4})`
  + String.raw`(?:(?<!(?:!|\bdelete\s)[\s(]{0,4}(?:[\p{ID_Continue}$]{1,64}\s{0,4}\??\.\s{0,4}){0,4})|(?!${TOKEN_VAR}${ABSENT_ENDS}))`
  + String.raw`${TOKEN_VAR}(?![\p{ID_Continue}$])(?!${TYPED})(?:(?!${SET})|(?<=[{,]\s{0,64}${TOKEN_VAR}))`
// eval as a key (`{ eval: x }`, WebAuthn's prf), not a ternary's choice
// (`c ? eval : f`), `new Worker(code, { eval: true })`, or eval destructured
// from the global object.
const KEYED = String.raw`(?<=[{,;]${GAP}eval)\s*:(?!${GAP}(?:true|!0)(?![\p{ID_Continue}$]))`
  + String.raw`(?![^{};]{0,200}\}${GAP}=${GAP}(?:${GLOBAL})(?![\p{ID_Continue}$]))`
// What code outside strings and comments does: eval (not `eval?: T` nor a
// key), Function called, Module's _compile called or hooked, a token read,
// the environment read out whole, and a `.put(` call.
const READS = String.raw`(?<eval>${named('eval')}(?![\p{ID_Continue}$])(?!\s*\?:)(?!${KEYED}))|(?<function>${named('Function')}${FUNCTION_CALLED}${GLOBAL_FOUND})`
  + String.raw`|(?<compile>\.${GAP}_compile(?:${FUNCTION_CALLED}|${GAP}=(?![=>])))|(?<tokens>${TOKEN_NAME})|(?<env>${ENV_WHOLE})|(?<put>\.${GAP}put${GAP}\()`
// Prefilters for what a string can hold of HOLDS.
const HOLDS_CODE = new RegExp(String.raw`\.(?:npmrc|ssh|aws)|_TOKEN|${SAYS_CREDENTIALS}|publish|whoami|registry\.`, 'u')
const HOLDS_ANY = { test: text => HOLDS_CODE.test(text) || SAYS_SHELL_OR_PLACE.test(text) }
// TOKEN_NAME's exclusions for a token as a key (`!process.env['GITHUB_TOKEN']`,
// `delete …`, `… = token`).
const KEY_SET = new RegExp(String.raw`^\s{0,4}\]${SET}`, 'u')
const KEY_ENDS = new RegExp(String.raw`^\s{0,4}\]${ABSENT_ENDS}`, 'mu')
const KEY_ABSENT = /(?:!|\bdelete\s)[\s(]{0,4}(?:[\p{ID_Continue}$]{1,64}\s{0,4}\??\.\s{0,4}){0,4}[\p{ID_Continue}$]{1,64}\s{0,4}(?:\?\.\s{0,4})?\[\s{0,4}$/u
// A string's escapes decoded and line continuations joined, so a URL reads as
// it runs however its separators are escaped.
const ESCAPE = /\\(?:x([\da-f]{2})|u([\da-f]{4})|u\{([\da-f]{1,6})\}|([0-3][0-7]{0,2}|[4-7][0-7]?)|(\r\n|[^]))/giu
const CONTROLS = new Map([['n', '\n'], ['r', '\r'], ['t', '\t'], ['b', '\b'], ['f', '\f'], ['v', '\v']])
const LINE_ENDS = new Set(['\n', '\r', '\r\n', '\u2028', '\u2029'])
const unescaped = text => text.replaceAll(ESCAPE, (escape, hex, unit, point, octal, char) => {
  if (char !== undefined) return LINE_ENDS.has(char) ? '' : CONTROLS.get(char) ?? char
  const code = octal === undefined ? Number.parseInt(hex ?? unit ?? point, 16) : Number.parseInt(octal, 8)
  return code <= 0x10_FFFF ? String.fromCodePoint(code) : escape
})
// The registry as a URL's host, parsed as URLs are (backslashes, optional
// slashes, userinfo up to 256 chars for bounded time), or starting a string
// (`'registry.npmjs.org'`); not in prose.
const REGISTRY_HOST = String.raw`registry\.(?:npmjs\.org|yarnpkg\.com)`
const REGISTRY_URL = new RegExp(String.raw`(?:[/\\]{2}|\bhttps?:[/\\]?)(?:[^/\\?#]{0,256}@)?${REGISTRY_HOST}|^(["'\u0060])${REGISTRY_HOST}(?=\1$|[/:?#])`, 'iu')
const URL_STRIPPED = /[\t\n\r]/gu
// A shell command fetching or handing off code. curl/wget count only with a URL
// in the same command (continuations and quoted `;|&` included); a pipe to a
// shell, not `bash|zsh|sh` alternatives, `||` or `\|`.
const CONTINUED = String.raw`[\\^\u0060]\r?\n`
const ON_ITS_LINE = String.raw`(?:[^\n;|&]|${CONTINUED})`
// PowerShell continues lines with a backtick only.
const POWERSHELL_CONTINUED = String.raw`\u0060\r?\n`
// A command's text up to its end; an unclosed quote (`it's`) is plain text.
const ARGUMENTS = String.raw`(?:[^\n;|&"']|${CONTINUED}|"[^"\n]*"|'[^'\n]*'|"(?![^"\n]*")|'(?![^'\n]*'))`
const APART = String.raw`(?:[^\S\n]|${CONTINUED})`
// A few options and their values (`-E`, `-u root`, `--now`).
const OPTIONS = String.raw`(?:${APART}+--?\w[\w-]*(?:=\S*|${APART}+(?!-)\S+)?){0,6}?`
const SHELL = String.raw`(?<![\w.-])(?:curl|wget)(?:\.exe)?${APART}(?:(?!(?:curl|wget)(?![\w-]))${ARGUMENTS}){0,2000}?["']?(?:https?|s?ftps?|scp):\\?\/\\?\/|(?<![|\\]|(?<![\w.\/-])${SHELLS}\s*)\|\s*(?:sudo${OPTIONS}(?:${APART}+--)?${APART}+)?${SHELL_PATH}${SHELLS}(?![\w)|$-])`
  + String.raw`|(?<![\w.-])(?:powershell|pwsh)(?:\.exe)?[^\S\n]+-\w|(?<![\w.-])(?:rundll32|osascript|mshta)(?:\.exe)?(?![\w-])`
  + String.raw`|(?<![\w.-])certutil(?:\.exe)?${APART}${ON_ITS_LINE}{0,100}?-urlcache|(?<![\w.-])bitsadmin(?:\.exe)?${APART}${ON_ITS_LINE}{0,100}?\/transfer|\/dev\/(?:tcp|udp)\/`
  + String.raw`|(?<![\w$.-])(?:iex|invoke-expression)(?![\w-])(?:[^\n;|&]|${POWERSHELL_CONTINUED}){0,200}?(?:(?<![\w$.-])(?:iwr|irm|invoke-webrequest|invoke-restmethod)(?![\w-])|\.downloadstring\s*\()`
  + String.raw`|(?<![\w$.-])(?:iwr|irm|invoke-webrequest|invoke-restmethod)(?![\w-])(?:(?!(?:iwr|irm|invoke-webrequest|invoke-restmethod)(?![\w-]))(?:[^\n;|&]|${POWERSHELL_CONTINUED})){0,2000}\|\s*(?:iex|invoke-expression)(?![\w-])`
// A place code runs from again later: shell rc files (`.profile` only in a
// path, not a CSS class), PowerShell profiles, LaunchAgents, fish config,
// systemd user units (enabled, not `start`ed once), and agent/editor settings.
const SEPARATOR = String.raw`(?:\\?\/|\\{1,2})`
const PERSISTENCE = String.raw`(?<![\w.-])\.(?:bashrc|zshrc|zshenv|zlogin|bash_profile|bash_login|zprofile)(?![\w-])|(?<=[\/\\])(?<!\.[\w-]*[\/\\])\.profile(?![\w-])|(?<![\w-])Launch(?:Agents|Daemons)(?![\w-])|systemd${SEPARATOR}user(?![\w-])|fish${SEPARATOR}(?:config\.fish|conf\.d)(?![\w-])`
  + String.raw`|(?<![\w$])\$profile(?![\w-])|(?<![\w.-])Microsoft\.\w+_profile\.ps1(?![\w-])|(?:PowerShell|\$pshome)${SEPARATOR}profile\.ps1(?![\w-])|systemctl${OPTIONS}${APART}+--user${OPTIONS}${APART}+enable(?![\w-])|systemctl${OPTIONS}${APART}+enable(?:${APART}+[^\s;|&]+){0,6}?${APART}+--user(?![\w-])|(?<![\w.-])\.claude${SEPARATOR}settings(?:\.local)?\.json|(?<![\w.-])\.vscode${SEPARATOR}tasks\.json`
// Credentials recent npm malware reached for: `gh auth token`, the cloud
// metadata host (not Azure's `/metadata/instance`, only region and size), the
// Actions runner's memory, another process's `/proc/<pid>/mem`, trufflehog.
const GH_TOKEN = String.raw`(?<![\w.-])[gG][hH](?:\.[eE][xX][eE])?${APART}+auth${APART}+token(?![\w-])`
const PID = String.raw`[\d*?[\]-]{1,20}|\$\{[^}\n]{0,100}\}|\$\([^)\n]{0,200}\)|\u0060[^\u0060\n]{0,200}\u0060|\$\w{1,64}|\{\w{0,64}\}|%d`
// A host whole: not part of a longer name, in a URL's path, or its userinfo
// (`https://169.254.169.254@example.com`).
const HOST_START = String.raw`(?<![\w.-]|(?<![\/\\])\/|[\w.~%-](?:\\?\/){2})`
const HOST_END = String.raw`(?![\w-]|\.[\w-]|(?::[^\s\/@'"\x60]{0,64})?@)`
const TRUFFLEHOG = String.raw`(?<![\p{ID_Continue}$-])trufflehog(?![\p{ID_Continue}$-])`
const HOLDS = [
  ['credential-files', /(?<![\w$.-])\.(?:npmrc|ssh|aws)(?![\w-])/gu],
  ['tokens', new RegExp(String.raw`^["'\u0060]${TOKEN_VAR}["'\u0060]$|(?:\$\{?|%)${TOKEN_VAR}(?![\p{ID_Continue}$])`, 'gu')],
  ['gh-token', new RegExp(GH_TOKEN, 'gu')],
  ['cloud-metadata', new RegExp(String.raw`${HOST_START}169\.254\.169\.254${HOST_END}(?!(?::\d{1,5})?\\?\/metadata\\?\/instance(?![\w-]))|${HOST_START}metadata\.google\.internal${HOST_END}`, 'giu')],
  ['runner-worker', /(?<![\w$-])Runner\.Worker(?![\w$-])/gu],
  ['process-memory', new RegExp(String.raw`\/proc\/(?:${PID})\/mem(?![\w-])`, 'gu')],
  ['trufflehog', new RegExp(TRUFFLEHOG, 'giu')],
  ['publish', /(?<![\w-])(?:npm|pnpm|yarn)(?:\s+-{1,2}\w[\w-]*(?:=\S*|\s+(?!-)\S+)?){0,8}?\s+publish(?![\w-])|\/-\/whoami(?![\w-])/gu],
  ['shell', new RegExp(SHELL, 'giu')],
  ['persistence', new RegExp(PERSISTENCE, 'giu')],
]
// Not cloud metadata (provisioning scripts ask it; fetching it is a shell
// command already), credential files or tokens (publish scripts name them).
const SHELL_KINDS = new Set(['gh-token', 'runner-worker', 'process-memory', 'trufflehog', 'shell', 'persistence'])
const SHELL_HOLDS = HOLDS.filter(([kind]) => SHELL_KINDS.has(kind))
// Comments, the first group the command before one: `#` outside quotes (and
// PowerShell's `<# … #>` blocks), or a batch file's `::` and `REM`. A line is
// read from where it starts to no further than another can: `^` takes a CR for
// a line's end, as PowerShell does and neither a shell nor cmd does.
const SHELL_COMMENT = new RegExp(String.raw`(?<![^\n])(?:[ \t]*|(${stretched(() => String.raw`[^'"\n#\\]|\\.|'${stretched(String.raw`[^'\n]`)}'|"${stretched(String.raw`[^"\n\\]|\\.`)}"`)}[ \t;&|]))#${stretched(String.raw`[^\n]`)}`, 'gu')
const POWERSHELL = /\.psm?1$/iu
// A hashbang up to its shell, via a path or env with options, past a BOM.
const HASHBANG = String.raw`^\uFEFF?#!\s*${stretched(String.raw`\S`)}\/(?:env\s+(?:(?:-\S${stretched(String.raw`\S`)}|\w+=${stretched(String.raw`\S`)})\s+)*)?`
const POWERSHELL_HASHBANG = new RegExp(String.raw`${HASHBANG}pwsh(?![\w-])`, 'u')
const POWERSHELL_COMMENT = new RegExp(String.raw`^(${stretched(() => String.raw`(?!['"#\u0060]).|\u0060.|'${stretched(String.raw`(?!').`)}'|"${stretched(String.raw`(?!["\u0060]).|\u0060.`)}"`)})`
  + String.raw`(?:(?<=^|[\s;({=,])<#${stretched(String.raw`[^#]|#(?!>)`)}(?:#>|(?![\s\S]))|(?<=^|[ \t;&|])#${stretched('.')}$)`, 'gmu')
const BATCH = /\.(?:bat|cmd)$/iu
const BATCH_COMMENT = new RegExp(String.raw`()(?:(?<![^\n])[ \t]*@?(?:::|rem(?![\w-]))|(?<=&|\|\|)[ \t]*@?rem(?![\w-]))${stretched(String.raw`[^\n]`)}`, 'giu')
const SHELL_HASHBANG = new RegExp(String.raw`${HASHBANG}${SHELLS}(?![\w-])`, 'u')
// By its name, or by its hashbang.
export const npmIsShell = (path, text) => npmNamesShell(path) || SHELL_HASHBANG.test(text)
// A persistence place named in parts (`join(home, '.claude', 'settings.json')`).
const PARTS = [
  ['claude', /^(["'\u0060])\.claude\1$/iu, /^(["'\u0060])settings(?:\.local)?\.json\1$/iu],
  ['vscode', /^(["'\u0060])\.vscode\1$/iu, /^(["'\u0060])tasks\.json\1$/iu],
]
// `.profile` after the home directory (`join(os.homedir(), '.profile')`).
const PROFILE = /^(["'\u0060])\.profile\1$/iu
const HOME_BEFORE = /(?:homedir\s*\(\s*\)|\b(?:HOME|USERPROFILE)|(["'\u0060])~\1)\s*,\s*$/u
// libnpmpublish is npm's own publishing.
const MODULES = [
  ['vm', /^(["'\u0060])(?:node:)?vm\1$/u],
  ['child-process', /^(["'\u0060])(?:node:)?child_process\1$/u],
  ['publish', /^(["'\u0060])libnpmpublish\1$/u],
]
// `spawn('npm', ['--tag', 'next', 'publish'])`, and `{ method: 'PUT' }`.
const PROGRAM = /^(["'\u0060])(?:npm|pnpm|yarn)\1$/u
const PUBLISH = /^(["'\u0060])publish\1$/u
const OPTION = /^(["'\u0060])-/u
const ARGUMENTS_BETWEEN = new RegExp(String.raw`^(?:[\s,[]|${COMMENT})*$`, 'u')
const PUT = /^(["'\u0060])put\1$/iu
const METHOD = new RegExp(String.raw`\bmethod["']?${GAP}[:=]${GAP}$`, 'u')
// A program run with its arguments apart (`spawn('curl', ['-fsSL', url])`),
// by path too: its first 20 string arguments are joined into a command line
// and read as a shell command.
const COMMAND = new RegExp(String.raw`^(["'\u0060])(?:${stretched(String.raw`\S`)}[\\/]|[a-z]:[\\/]${stretched(String.raw`[^\n]`)}[\\/])?(?:curl|wget|certutil|bitsadmin|powershell|pwsh|systemctl|gh)(?:\.exe)?\1$`, 'iu')
// Arguments a shell would need quoted (`'Cookie: a=b; c=d'`).
const SEPARATES = /[;|&]/u
const VALUES_BETWEEN = new RegExp(String.raw`^(?:[\s,[\]\w$.?]|${COMMENT})*$`, 'u')
// A place named by consecutive parts (`join(home, '.config', 'systemd', 'user')`).
const PLACE = new RegExp(PERSISTENCE, 'iu')
// What precedes a loaded module's name (`require(`, bundlers' requires,
// `import(`, `from`); not type-only imports, which TypeScript erases
// (`import type from` and `import type = require(` aren't type-only).
const LOADS = new RegExp(String.raw`(?:(?:require[\w$]*${GAP}(?:\?\.${GAP})?|\bimport${GAP})\(|\b(?:from|import))${GAP}$`, 'u')
const TYPE_ONLY = new RegExp(String.raw`\b(?:import|export)${GAP}type\b(?!${GAP}(?:from\b|=))[^;'"\x60]*(?:\bfrom|=${GAP}require${GAP}\()${GAP}$`, 'u')

// Each kind in tag order: its tag (shared by some kinds), note, tooltip name,
// and `critical` for those worse than a warning.
const AS_CODE = { tag: 'eval', note: 'Runs a string as code' }
const CREDENTIALS = { tag: 'credentials', note: 'Reaches for credentials' }
export const RUNS_CODE = new Map([
  ['eval', { ...AS_CODE, name: 'eval' }],
  ['function', { ...AS_CODE, name: 'Function' }],
  ['vm', { ...AS_CODE, name: 'vm' }],
  ['compile', { ...AS_CODE, name: 'Module._compile' }],
  ['child-process', { tag: 'child_process', note: 'Runs other programs', name: 'child_process' }],
  ['credential-files', { ...CREDENTIALS, name: '.npmrc, .ssh or .aws' }],
  ['tokens', { ...CREDENTIALS, name: 'NPM_TOKEN or GITHUB_TOKEN' }],
  ['gh-token', { ...CREDENTIALS, name: 'gh auth token' }],
  ['cloud-metadata', { ...CREDENTIALS, name: '169.254.169.254 or metadata.google.internal' }],
  ['runner-worker', { ...CREDENTIALS, name: 'Runner.Worker' }],
  ['process-memory', { ...CREDENTIALS, name: '/proc/<pid>/mem' }],
  ['trufflehog', { ...CREDENTIALS, name: 'trufflehog' }],
  ['env', { tag: 'whole env', note: 'Reads out the whole environment', name: 'process.env, by JSON.stringify, Object.entries or values, URLSearchParams', mark: 'critical' }],
  ['publish', { tag: 'publish', note: 'Publishes to npm', name: 'npm publish, /-/whoami or a registry PUT', mark: 'critical' }],
  ['shell', { tag: 'shell', note: 'Runs shell commands fetching or handing off code', name: 'curl or wget a URL, | sh, powershell -…, iex, rundll32, osascript, /dev/tcp' }],
  ['persistence', { tag: 'persistence', note: 'Names a place code runs from again later', name: '.bashrc, .zshrc, $PROFILE, LaunchAgents, systemd user units, .claude/settings.json, .vscode/tasks.json', mark: 'critical' }],
])

// Each kind's lines (of its first NPM_MAX_FOUND places), or null. A file can
// be both a shell script and JavaScript, as a `#!/bin/sh` launcher is. `commands`
// are those an install runs of it (a package.json's install scripts, a gyp file's);
// `shellRuns` where one hands it to a shell, whatever its name.
export function npmRunsCode(path, text, nodeRuns = false, commands = npmInstallCommands(path, text), shellRuns = false) {
  const script = npmIsScript(path, text, nodeRuns)
  const shell = typeof text === 'string' && (shellRuns || npmIsShell(path, text))
  if (!script && !shell && commands.length === 0) return null
  const found = new Map()
  const at = (kind, offset) => {
    const offsets = found.get(kind)
    if (!offsets) found.set(kind, [offset])
    else if (offsets.length < NPM_MAX_FOUND) offsets.push(offset)
  }
  if (script) read(text, at)
  if (shell && SAYS_ANY.test(text)) {
    // Comments blanked unit for unit, so offsets stay put.
    const comments = BATCH.test(path) ? BATCH_COMMENT : POWERSHELL.test(path) || POWERSHELL_HASHBANG.test(text) ? POWERSHELL_COMMENT : SHELL_COMMENT
    const lines = text.replace(comments, (comment, command = '') => command + comment.slice(command.length).replaceAll(/[^\n]/gu, char => ' '.repeat(char.length)))
    for (const [kind, holds] of SHELL_HOLDS) for (const { index } of lines.matchAll(holds)) at(kind, index)
  }
  // A command read as a shell script's line is, and the code it hands node as
  // JavaScript, all by the command's own line.
  for (const { command, at: offset } of commands) {
    if (SAYS_ANY.test(command)) for (const [kind, holds] of SHELL_HOLDS) if (command.search(holds) !== -1) at(kind, offset)
    for (const code of npmCommandEvaluated(command)) read(code, kind => at(kind, offset))
  }
  // A PUT publishes where the file names the registry; a place can be named
  // by its directory and file apart.
  if (found.has('registry')) for (const offset of found.get('put') ?? []) at('publish', offset)
  for (const [part] of PARTS) if (found.has(`${part}-file`)) for (const offset of found.get(`${part}-dir`) ?? []) at('persistence', offset)
  const kinds = [...RUNS_CODE.keys()].filter(kind => found.has(kind))
  if (kinds.length === 0) return null
  const line = lineOf(text)
  return new Map(kinds.map(kind => [kind, [...new Set(found.get(kind).map(line))].toSorted((a, b) => a - b)]))
}

// Calls at(kind, offset) for each kind in code, substitutions and strings,
// plus `put`, `registry` and place parts for npmRunsCode to pair.
function read(code, at) {
  if (!SAYS_ANY.test(code)) return
  // The previous string (a place's part maybe), a program's command line so
  // far, where the previous string ends, and whether strings since an npm-like
  // program's name are its arguments, the last an option.
  let before = null, command = null, end = 0, option = false, program = false
  // State of the code around a template, while its substitutions (which
  // jsMatchAll yields after it) are read as code of their own.
  const around = []
  for (const match of jsMatchAll(code, READS)) {
    const { 0: token, 1: text, groups, index } = match
    while (around.length > 0 && index >= around.at(-1).end) ({ before, command, end, option, program } = around.pop())
    if (index < end) {
      around.push({ before, command, end, option, program })
      before = command = null
      option = program = false
      end = index
    }
    if (text === undefined) {
      for (const kind of CODE_KINDS) if (groups[kind]) at(kind, index)
      continue
    }
    if (text[0] === '/') continue
    // A token's name as the whole string is a key: skip absence tests and sets.
    const keyed = () => {
      const after = code.slice(index + token.length, index + token.length + 20)
      return !KEY_SET.test(after) && (!KEY_ENDS.test(after) || !KEY_ABSENT.test(code.slice(Math.max(0, index - 300), index)))
    }
    // search() first, as matchAll copies its regex each time.
    const held = HOLDS_ANY.test(text) ? HOLDS.flatMap(([kind, holds]) => text.search(holds) === -1 ? [] : [...text.matchAll(holds)].map(({ index: within }) => [kind, within])) : []
    for (const [kind, within] of held) if (kind !== 'tokens' || within > 0 || keyed()) at(kind, jsOffset(match, within))
    if (text.includes('registry.') && REGISTRY_URL.test(unescaped(text).replaceAll(URL_STRIPPED, ''))) at('registry', index)
    for (const [kind, name] of MODULES) if (name.test(text) && loaded(code, index)) at(kind, index)
    if (PROFILE.test(text) && HOME_BEFORE.test(code.slice(Math.max(0, index - 100), index))) at('persistence', index)
    for (const [part, dir, file] of PARTS) {
      if (dir.test(text)) at(`${part}-dir`, index)
      if (file.test(text)) at(`${part}-file`, index)
    }
    if (program && ARGUMENTS_BETWEEN.test(code.slice(end, index))) {
      if (PUBLISH.test(text)) at('publish', index)
      program = OPTION.test(text) || option
      option = OPTION.test(text)
    } else program = false
    if (PROGRAM.test(text)) [program, option] = [true, false]
    if (command && command.arguments < 20 && VALUES_BETWEEN.test(code.slice(end, index))) {
      const argument = text.slice(1, -1)
      command.line += ` ${SEPARATES.test(argument) ? `"${argument.replaceAll('"', "'")}"` : argument}`
      command.arguments++
      const { line } = command
      const hit = SHELL_HOLDS.find(([, holds]) => line.search(holds) !== -1)
      if (hit) {
        at(hit[0], command.at)
        command = null
      }
    } else command = null
    if (COMMAND.test(text)) command = { arguments: 0, at: index, line: text.slice(1, -1) }
    if (before && before.text.length + text.length < 200 && ARGUMENTS_BETWEEN.test(code.slice(end, index))) {
      const [first, second] = [before.text.slice(1, -1), text.slice(1, -1)]
      if (!PLACE.test(first) && !PLACE.test(second) && PLACE.test(`${first}/${second}`)) at('persistence', before.at)
    }
    before = { text, at: index }
    if (PUT.test(text) && METHOD.test(code.slice(Math.max(0, index - 300), index))) at('put', index)
    end = Math.max(end, index + token.length)
  }
}

// READS' groups.
const CODE_KINDS = ['eval', 'function', 'compile', 'tokens', 'env', 'put']

function loaded(code, index) {
  const before = code.slice(Math.max(0, index - 300), index)
  return LOADS.test(before) && !TYPE_ONLY.test(before)
}

// What `found` (npmRunsCode's kinds or hosts.js's services) holds that `was`
// (null for none) didn't, or null.
export function npmFoundAdded(found, was) {
  if (!found) return null
  const added = new Map([...found].filter(([kind]) => !was?.has(kind)))
  return added.size > 0 ? added : null
}

// The tags any of `founds` holds, each once: `eval, child_process`.
export const npmRunsCodeKinds = founds => [...new Set([...RUNS_CODE].filter(([kind]) => founds.some(found => found.has(kind))).map(([, { tag }]) => tag))].join(', ')

// `found` with only the kinds whose tag is in `tags`; null for none.
export function npmRunsCodeTagged(found, tags) {
  const of = new Map([...found ?? []].filter(([kind]) => tags.has(RUNS_CODE.get(kind).tag)))
  return of.size > 0 ? of : null
}

// The version finding each tag is told by (risk/npm/held.js): what runs other
// code or programs as one, as most of it is ordinary, and each other tag as
// its own, as an attack that does several is worse than one that does one.
export const CODE_FINDINGS = new Map([['runs-code', new Set([AS_CODE.tag, 'child_process'])],
  ...['credentials', 'whole env', 'publish', 'shell', 'persistence'].map(tag => [tag.replace(' ', '-'), new Set([tag])])])

// Its tags as a file's flags (file-flags.js), each once, `high` or `critical`.
export const npmRunsCodeFlags = found => [...new Map([...found?.keys() ?? []].map(kind => RUNS_CODE.get(kind))
  .map(({ tag, mark }) => [tag, { name: tag, severity: mark ?? 'high' }])).values()]

