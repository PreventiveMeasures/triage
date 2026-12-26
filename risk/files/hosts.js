// Hosts a version's scripts name, and the commands an install runs of a file
// (install-commands.js), tagging services malware uses (HOST_TAGS). A quick
// read, not a parse: hosts built at runtime (`'https://' + name`) go unseen,
// so no label doesn't mean nothing is sent.
import { stretched } from './characters.js'
import { npmInstallCommands } from './install-commands.js'
import { NPM_PROSE, SOURCE_MAP } from './readability.js'
import { NPM_MAX_FOUND, jsMatchAll, jsOffset, lineOf, npmIsScript } from './script.js'

const NPM_MAX_HOSTS = 1000

// A URL's user, up to its `@`: past a `?`, `#` or `\` (`\\` as a string has it)
// the host was what came before, not after the `@` (`https://a.dev?to=me@b.dev`),
// but for one of code put in it (`https://${opts?.user}@b.dev`), looked back
// from only once read, or any character might be.
const user = () => stretched(String.raw`[^\s/?#\\@'"\x60]|\\(?!\\)|[?#](?<=\$\{[^}\s/]{0,200})`)
// A URL's host after its scheme (a regex's `https?://` too) and any user:
// whole, not the start of one built at runtime (`api.service.com.${tld}`),
// and no longer than DNS takes (`name`).
const LABEL = String.raw`[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?`
const URL_HOST = new RegExp(String.raw`\b(?:https?|wss?|ftp)\??:\/\/(?:${user()}@)?(?<name>${LABEL}(?:\.${LABEL}){1,126})(?![\p{L}\p{N}-]|\.[\p{L}\p{N}_$-])`, 'giu')
const NAMED = /\.(?:\p{L}{2,}|xn--[a-z0-9-]+)$/u
const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/u
// Hosts no code calls out to: this machine, RFC 2606/6761 names, local
// networks, and W3C's (XML namespaces).
const LOCAL = /^(?:localhost|.+\.(?:localhost|local|test|invalid|example|internal)|(?:.+\.)?example\.(?:com|net|org)|127(?:\.\d+){3}|0\.0\.0\.0|(?:.+\.)?w3\.org)$/u

// Escaped slashes and dots, as regexes and JSON write URLs, read unescaped.
const ESCAPED = /\\([/.])/gu

// Repository pages a person reads, past owner and name. Not Actions, whose
// artifacts and logs are downloads.
const GITHUB_PAGES = new Set(['issues', 'pull', 'pulls', 'blob', 'tree', 'wiki', 'discussions', 'commit', 'commits', 'compare', 'blame',
  'security', 'projects', 'labels', 'milestone', 'milestones', 'releases', 'tags', 'graphs', 'network', 'stargazers'])
// Paths that name GitHub's own pages, not a repository.
const GITHUB_OWN = new Set(['sponsors', 'orgs', 'apps', 'marketplace', 'features', 'topics', 'collections', 'settings', 'login', 'search', 'explore', 'about'])
// A github.com URL is `github.com` only for a page a person reads (not release
// assets, `?raw`, `.patch`/`.diff`/`.atom`). Anything else can fetch repository
// content, so it's `github.com/owner/repo`, never compare.js's allowed github.com.
const FILE_PATHS = new Set(['blob', 'tree', 'blame', 'wiki'])
const FORMAT = /\.(?:patch|diff|atom)$/iu
const GIT = /\.git$/iu
// What follows a URL's github.com, read this far, or many run together in a
// string would each be read to its end; one longer may be no page, so only its
// repository is.
const LONGEST_PATH = 4096
const GITHUB_PATH = new RegExp(String.raw`[^\s'"\x60]{0,${LONGEST_PATH}}`, 'uy')
// Escapes of ASCII alone, as the names a path is told by are: at a malformed one
// decodeURIComponent throws, reading none beside it, and slow by the thousand.
const decoded = part => part.includes('%') ? part.replaceAll(/%[2-7][\da-f]/giu, escape => String.fromCodePoint(Number.parseInt(escape.slice(1), 16))) : part
// A name as it was written: a parsed URL has every letter past ASCII escaped.
const legible = name => { try { return decodeURIComponent(name) } catch { return decoded(name) } }
// `url` to its host, whose user may still end the host a request goes to
// (`https://evil.example\\.@github.com`), and the `path` after it.
function githubNamed(url, path) {
  let parsed = null
  const read = path.length < LONGEST_PATH ? path : path.split('/', 3).join('/')
  // A `?` or `#` before the host is of code put in its user, and ends none.
  try { parsed = new URL(`${url.replace(/^(\w+)\?:/u, '$1:').replaceAll(/[?#]/gu, '_')}${read}`.replace(/(?<![)\]}>.,;:!])[)\]}>.,;:!]+$/u, '')) } catch {}
  if (!parsed) return 'github.com/'
  // Decoded as GitHub routes them (`pull/1%2Epatch`).
  const parts = parsed.pathname.split('/').slice(1), segments = parts.map(decoded)
  if (segments.length > 1 && segments.at(-1) === '') segments.pop()
  const [owner, repo = '', section, ...rest] = segments
  const repositoryPage = owner !== '' && repo !== '' && !GIT.test(repo) && GITHUB_PAGES.has(section)
    && !(section === 'releases' && rest.includes('download')) && !(section === 'blob' && parsed.searchParams.has('raw'))
    && !(!FILE_PATHS.has(section) && FORMAT.test(segments.at(-1)))
  const page = parsed.hostname.replace(/\.$/u, '') === 'github.com' && (segments.length === 1 || GITHUB_OWN.has(owner) || repositoryPage)
  return page ? 'github.com' : `github.com/${legible(parts[0])}/${legible(parts[1] ?? '').replace(GIT, '')}`.toLowerCase()
}

// The hosts a script's strings, regexes and templates name, and those the
// `commands` an install runs of the file name, each with the line first named
// on; null for none, as of a file that is no script (npmIsScript) and holds no command.
export function npmHosts(path, text, script = false, commands = npmInstallCommands(path, text)) {
  const scripted = npmIsScript(path, text, script) && (text.includes('://') || text.includes(':\\/\\/'))
  if (!scripted && commands.length === 0) return null
  const hosts = new Map(), line = lineOf(text)
  // Escaped slashes and dots unescaped, those before a host counted back in for its line.
  const read = (body, lineAt) => {
    const string = body.includes('\\') ? body.replaceAll(ESCAPED, '$1') : body
    if (!string.includes('://')) return
    const escapes = body.matchAll(ESCAPED)
    let escape = escapes.next().value, removed = 0
    for (const { 0: url, groups: { name }, index: at } of string.matchAll(URL_HOST)) {
      if (hosts.size >= NPM_MAX_HOSTS) break
      const host = name.toLowerCase()
      GITHUB_PATH.lastIndex = at + url.length
      const named = host === 'github.com' ? githubNamed(url, GITHUB_PATH.exec(string)[0]) : host
      if (hosts.has(named) || !(NAMED.test(host) || IPV4.test(host)) || LOCAL.test(host)) continue
      for (; escape && escape.index - removed < at; escape = escapes.next().value) removed++
      hosts.set(named, lineAt(at + removed))
    }
  }
  if (scripted) {
    for (const found of jsMatchAll(text)) {
      const { 1: token } = found
      if (hosts.size >= NPM_MAX_HOSTS) break
      // A regex's closing slash and flags are dropped, as a string's quote ends its URL.
      if (token !== undefined) read(token.startsWith('/') ? token.replace(/\/[a-z]*$/u, '') : token, at => line(jsOffset(found, at)))
    }
  }
  for (const { command, at } of commands) {
    if (hosts.size >= NPM_MAX_HOSTS) break
    read(command, () => line(at))
  }
  return hosts.size > 0 ? hosts : null
}

// A host (or a subdomain of it), plus the path that makes it the service:
// not part of a longer name (`notwebhook.site`, `webhook.site.evil.example`)
// or path (`/api/webhooks.json`), though a sentence may end after it.
const NAME_CHAR = String.raw`[\p{L}\p{N}_-]`
const host = (name, path = '') => new RegExp(String.raw`(?<!${NAME_CHAR})${name}${path}(?!\.?${NAME_CHAR})`, 'giu')
// Names that look like files or code (`transfer.sh`, `file.io`) count only as
// a URL's host: right after a URL's starting `//` and any user, not in a path
// (`https://example.com/a//transfer.sh`) nor as the user itself. Read on from
// the `//`, on the name's own line, so that no name looks back over those
// before it; no host is longer than DNS takes.
const inUrl = name => new RegExp(String.raw`(?<=(?:^|[\s'"\x60(=,<>])(?:https?|wss?|ftp)\??:|['"\x60(=,])\\?\/\\?\/(?:${user()}@)?(?:${NAME_CHAR}{1,63}\.){0,127}${name}(?!\.?${NAME_CHAR}|(?::${user()})?@)`, 'giu')
// Each tag's severity (stamps.js SEVERITIES): Exfiltration has no use in a
// package but catching what is sent; Remote could be fine; IP lookup usually is.
export const HOST_TAGS = new Map([['Exfiltration', 'critical'], ['Remote', 'high'], ['IP lookup', 'moderate']])
const [CATCHER, REMOTE, IP_LOOKUP] = [...HOST_TAGS.keys()].map(tag => ({ tag }))
// Exfiltration: request catchers and out-of-band testing hosts. Remote: bot
// and webhook APIs, paste sites, file drops, tunnels, Pipedream's API, and
// Bun's install script, which a worm ran its payload with.
export const EXFILTRATION = new Map([
  ['webhook-site', { ...CATCHER, name: 'webhook.site', pattern: host(String.raw`webhook\.site`) }],
  ['pipedream', { ...CATCHER, name: 'Pipedream', pattern: host(String.raw`pipedream\.net`) }],
  ['requestbin', { ...CATCHER, name: 'RequestBin', pattern: host(String.raw`(?:requestbin\.(?:net|com)|requestb\.in)`) }],
  ['requestcatcher', { ...CATCHER, name: 'Request Catcher', pattern: host(String.raw`requestcatcher\.com`) }],
  ['requestrepo', { ...CATCHER, name: 'requestrepo', pattern: host(String.raw`requestrepo\.com`) }],
  ['beeceptor', { ...CATCHER, name: 'Beeceptor', pattern: host(String.raw`beeceptor\.com`) }],
  ['oast', { ...CATCHER, name: 'OAST', pattern: host(String.raw`(?:interact\.sh|interactsh\.com|oast\.(?:pro|live|site|online|fun|me)|oastify\.com|burpcollaborator\.net)`) }],
  ['canarytokens', { ...CATCHER, name: 'Canarytokens', pattern: host(String.raw`canarytokens\.(?:com|org)`) }],
  ['dnslog', { ...CATCHER, name: 'DNSLog', pattern: host(String.raw`dnslog\.cn`) }],
  ['ceye', { ...CATCHER, name: 'CEYE', pattern: host(String.raw`ceye\.io`) }],
  ['telegram', { ...REMOTE, name: 'Telegram', pattern: host(String.raw`api\.telegram\.org`) }],
  ['discord', { ...REMOTE, name: 'Discord webhook', pattern: host(String.raw`discord(?:app)?\.com`, String.raw`/api(?:/v\d+)?/webhooks`) }],
  ['slack', { ...REMOTE, name: 'Slack webhook', pattern: host(String.raw`hooks\.slack\.com`, '/(?:services|workflows|triggers)') }],
  ['pastebin', { ...REMOTE, name: 'Pastebin', pattern: host(String.raw`pastebin\.com`) }],
  ['paste-ee', { ...REMOTE, name: 'paste.ee', pattern: host(String.raw`paste\.ee`) }],
  ['transfer-sh', { ...REMOTE, name: 'transfer.sh', pattern: inUrl(String.raw`transfer\.sh`) }],
  ['file-io', { ...REMOTE, name: 'file.io', pattern: inUrl(String.raw`file\.io`) }],
  ['0x0', { ...REMOTE, name: '0x0.st', pattern: host(String.raw`0x0\.st`) }],
  ['ngrok', { ...REMOTE, name: 'ngrok', pattern: host(String.raw`ngrok(?:-free)?\.(?:io|app|dev)`) }],
  ['localtunnel', { ...REMOTE, name: 'localtunnel', pattern: host(String.raw`loca\.lt`) }],
  ['cloudflare-tunnel', { ...REMOTE, name: 'Cloudflare Tunnel', pattern: host(String.raw`trycloudflare\.com`) }],
  ['serveo', { ...REMOTE, name: 'Serveo', pattern: host(String.raw`serveo\.net`) }],
  ['pipedream-api', { ...REMOTE, name: 'Pipedream API', pattern: host(String.raw`pipedream\.com`) }],
  ['bun', { ...REMOTE, name: 'Bun install', pattern: host(String.raw`bun\.(?:sh|com)`, '/install') }],
  ['ipinfo', { ...IP_LOOKUP, name: 'ipinfo', pattern: host(String.raw`ipinfo\.io`) }],
  ['ipify', { ...IP_LOOKUP, name: 'ipify', pattern: host(String.raw`ipify\.org`) }],
  ['ifconfig-me', { ...IP_LOOKUP, name: 'ifconfig.me', pattern: host(String.raw`ifconfig\.me`) }],
  ['icanhazip', { ...IP_LOOKUP, name: 'icanhazip', pattern: host(String.raw`icanhazip\.com`) }],
  ['ip-api', { ...IP_LOOKUP, name: 'ip-api', pattern: host(String.raw`ip-api\.com`) }],
  ['ipapi', { ...IP_LOOKUP, name: 'ipapi', pattern: host(String.raw`ipapi\.com?`) }],
  ['checkip', { ...IP_LOOKUP, name: 'checkip', pattern: host(String.raw`checkip\.amazonaws\.com`) }],
])
// Most texts name none: one search rules them out.
const SAYS_ANY = new RegExp([...EXFILTRATION.values()].map(({ pattern }) => pattern.source).join('|'), 'iu')

// The services a file names, each with up to NPM_MAX_FOUND lines; null for
// none, or for prose or a source map that node doesn't run (`script`).
export function npmExfiltration(path, text, script = false) {
  if (typeof text !== 'string' || (!script && (NPM_PROSE.test(path) || SOURCE_MAP.test(path))) || !SAYS_ANY.test(text)) return null
  const found = new Map(), line = lineOf(text)
  for (const [service, { pattern }] of EXFILTRATION) {
    const lines = new Set()
    for (const { index } of text.matchAll(pattern)) if (lines.add(line(index)).size >= NPM_MAX_FOUND) break
    if (lines.size > 0) found.set(service, [...lines])
  }
  return found.size > 0 ? found : null
}

export function npmHostsTagged(found, tag) {
  const tagged = found && new Map([...found].filter(([service]) => EXFILTRATION.get(service).tag === tag))
  return tagged?.size > 0 ? tagged : null
}

// `[tag, services]` for each tag with any, in HOST_TAGS' order.
export const npmHostTags = found => [...HOST_TAGS.keys()].map(tag => [tag, npmHostsTagged(found, tag)]).filter(([, services]) => services)

// A tag's severity, one level higher (up to `critical`) when `was` (the
// compared version's services, null for none) lacks one of `services`.
export function npmHostSeverity(tag, services, was) {
  const levels = [...HOST_TAGS.values()]
  const at = levels.indexOf(HOST_TAGS.get(tag))
  return levels[was !== undefined && [...services.keys()].some(service => !was?.has(service)) ? Math.max(0, at - 1) : at]
}
