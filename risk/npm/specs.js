// Where npm installs a dependency from, read off its spec as npm-package-arg
// does: the registry, a path, a known git host, a git URL or a tarball's.

// hosted-git-info's hosts, by name (`github:owner/repo`) or by domain over the
// protocols each takes; `repo` gives `[user, project, committish]` or null.
const trim = project => project?.replace(/\.git$/u, '')
const GIT_HOSTS = new Map([
  ['github', { label: 'GitHub', domain: 'github.com', protocols: ['git:', 'http:', 'git+ssh:', 'git+https:', 'ssh:', 'https:'], repo({ pathname, hash }) {
    const [, user, project, type, committish] = pathname.split('/', 5)
    return (!type || type === 'tree') && user && trim(project) ? [user, trim(project), type ? committish : hash.slice(1)] : null
  } }],
  ['bitbucket', { label: 'Bitbucket', domain: 'bitbucket.org', protocols: ['git+ssh:', 'git+https:', 'ssh:', 'https:'], repo({ pathname, hash }) {
    const [, user, project, aux] = pathname.split('/', 4)
    return aux !== 'get' && user && trim(project) ? [user, trim(project), hash.slice(1)] : null
  } }],
  ['gitlab', { label: 'GitLab', domain: 'gitlab.com', protocols: ['git+ssh:', 'git+https:', 'ssh:', 'https:'], repo({ pathname, hash }) {
    const path = pathname.slice(1)
    const at = path.lastIndexOf('/')
    if (path.includes('/-/') || path.includes('/archive.tar.gz')) return null
    return path.slice(0, Math.max(at, 0)) && trim(path.slice(at + 1)) ? [path.slice(0, at), trim(path.slice(at + 1)), hash.slice(1)] : null
  } }],
  ['gist', { label: 'Gist', domain: 'gist.github.com', protocols: ['git:', 'git+ssh:', 'git+https:', 'ssh:', 'https:'], repo({ pathname, hash }) {
    const [, user, project, aux] = pathname.split('/', 4)
    return aux !== 'raw' && (user || project) ? [project ? user : null, trim(project || user), hash.slice(1)] : null
  } }],
  ['sourcehut', { label: 'SourceHut', domain: 'git.sr.ht', protocols: ['git+ssh:', 'https:'], repo({ pathname, hash }) {
    const [, user, project, aux] = pathname.split('/', 4)
    return aux !== 'archive' && user && trim(project) ? [user, trim(project), hash.slice(1)] : null
  } }],
])
const BY_DOMAIN = new Map([...GIT_HOSTS.values()].map(host => [host.domain, host]))
// Protocols hosted-git-info reads a URL by as it is.
const PROTOCOLS = new Set(['git+ssh:', 'ssh:', 'git+https:', 'git:', 'http:', 'https:', 'git+http:', ...[...GIT_HOSTS.keys()].map(name => `${name}:`)])

// GitHub's `owner/repo[#ref]` shorthand, as hosted-git-info tells it.
function githubShorthand(spec) {
  const hash = spec.indexOf('#'), slash = spec.indexOf('/')
  const beforeHash = at => at > -1 && !(hash > -1 && at > hash)
  return slash > 0 && !spec.startsWith('.') && (hash > -1 ? spec[hash - 1] !== '/' : !spec.endsWith('/'))
    && ![/\s/u.exec(spec)?.index ?? -1, spec.indexOf('@'), spec.indexOf(':'), spec.indexOf('/', slash + 1)].some(beforeHash)
}

// A URL as hosted-git-info parses one, scp-style `host:path` included.
const safeUrl = text => { try { return new URL(text) } catch { return null } }
function hostedUrl(spec) {
  const at = spec.indexOf('@'), colon = spec.indexOf(':')
  const corrected = PROTOCOLS.has(spec.slice(0, colon + 1)) || at > -1 && at < colon ? spec : at > -1 ? `git+ssh://${spec}`
    : spec.indexOf('//') === colon + 1 ? spec : `${spec.slice(0, colon + 1)}//${spec.slice(colon + 1)}`
  const url = safeUrl(corrected)
  if (url) return url
  const before = char => { const hash = corrected.indexOf('#'); return corrected.lastIndexOf(char, hash > -1 ? hash : Infinity) }
  let scp = before(':') > before('@') ? `${corrected.slice(0, before(':'))}/${corrected.slice(before(':') + 1)}` : corrected
  if (scp.lastIndexOf(':', scp.indexOf('#') > -1 ? scp.indexOf('#') : Infinity) === -1 && !scp.includes('//')) scp = `git+ssh://${scp}`
  return safeUrl(scp)
}

// hosted-git-info's fromUrl: the host, or null, also where a part doesn't decode.
function gitHost(spec) {
  if (!spec) return null
  const url = hostedUrl(githubShorthand(spec) ? `github:${spec}` : spec)
  if (!url) return null
  const named = GIT_HOSTS.get(url.protocol.slice(0, -1))
  const host = named ?? BY_DOMAIN.get(url.hostname.replace(/^www\./u, ''))
  const parts = named ? [url.pathname.replace(/^\/?[^@]*@|^\//u, ''), url.hash.slice(1)] : host?.protocols.includes(url.protocol) && host.repo(url)
  if (!parts) return null
  try {
    for (const part of parts) if (part) decodeURIComponent(part)
  } catch { return null }
  return host
}

// `path`, `registry`, a git host's label, `git`, `URL`, or null for what npm
// doesn't install (`workspace:`), in npm-package-arg's resolve order.
function specFrom(spec) {
  const value = String(spec ?? '').trim()
  if (/^(?:[.]|~\/|\/|[a-z]:|file:)/iu.test(value)) return 'path'
  if (/^npm:/iu.test(value) || !/[/:]|[.](?:tgz|tar\.gz|tar)$/iu.test(value)) return 'registry'
  const host = gitHost(value)
  if (host) return host.label
  if (/^(?:git\+)?[a-z]+:/iu.test(value)) {
    const scp = /^git\+ssh:\/\/([^:#]+:[^#]+(?:\.git)?)(?:#.*)?$/iu.exec(value)
    if (value.startsWith('git+ssh:') && scp && !/:\d+(?:\/|$)/u.test(scp[1])) return 'git'
    const protocol = safeUrl(value)?.protocol
    return /^(?:git|git\+(?:https?|rsync|ftp|file|ssh)):$/u.test(protocol) ? 'git' : /^https?:$/u.test(protocol) ? 'URL' : null
  }
  return /\/|[.](?:tgz|tar\.gz|tar)$/iu.test(value) ? 'path' : 'registry'
}

// A host's name (`GitHub`), `git` or `URL`; null for the registry, a path,
// and what npm doesn't install.
export function npmDependencySource(spec) {
  const from = specFrom(spec)
  return from === 'registry' || from === 'path' ? null : from
}

// `npm:pkg@^1.2.3` as `{ name, spec }`, else null.
export function npmAlias(spec) {
  const [, name, range = ''] = /^npm:((?:@[^/@]+\/)?[^/@]+)(?:@(.*))?$/iu.exec(String(spec ?? '').trim()) ?? []
  return name ? { name, spec: range } : null
}

export const npmRegistrySpec = spec => specFrom(spec) === 'registry'
