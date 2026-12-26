import { createHash } from 'node:crypto'

// A package name as a filename base: `@scope/name` as `scope-name`, or as
// `name` alone where it is `scope` or already starts with `scope-`. Null for
// a name npm could not publish by its length or leading dot.
function packageBase(name) {
  const match = name.length <= 214 ? /^(?:@([^/.][^/]*)\/)?([^/.][^/]*)$/u.exec(name) : null
  if (!match) return null
  const base = match[2], scope = match[1]
  return scope === undefined || base === scope || base.startsWith(`${scope}-`) ? base : `${scope}-${base}`
}

// Same portable name and 255-character limit as Stasis's githubBundleFile
// (src/cmd/github-bundle.js, not a public export), except that a usable
// `packageName` replaces both the repo and the directory.
export function githubBundleFilename(github, directory, commit, packageName = null, format = 'br') {
  const portable = value => value.replaceAll(/[^\w.-]/gu, '_')
  const tail = `.${portable(commit.slice(0, 7))}.${format === 'tgz' ? 'stasis.tgz' : 'stasis.code.br'}`
  const named = packageName === null ? null : packageBase(packageName)
  if (named !== null) return `${portable(named)}${tail}`
  const repo = portable(github.replace('/', '-'))
  if (!directory) return `${repo}${tail}`
  const room = 255 - `${repo}.${tail}`.length
  let dir = portable(directory.replaceAll('/', '-'))
  if (dir.length > room) dir = `${dir.slice(0, room - 9)}_${createHash('sha256').update(directory).digest('hex').slice(0, 8)}`
  return `${repo}.${dir}${tail}`
}
