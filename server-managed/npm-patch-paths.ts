// Paths as git writes them in a diff's headers (npm-patch.ts parsePatch):
// quoted as C writes a string where they need it, prefixed `a/` and `b/`.
import { Buffer } from 'node:buffer'
import { NPM_PATH_FOLDS } from '../risk/index.js'
import { NpmPackageError } from './npm-packages.ts'

const unreadable = () => new NpmPackageError(422, 'patch-unreadable')

// A path as git writes it, unquoted where quoted (as C writes a string, its
// bytes past ASCII in octal); null where it is quoted otherwise.
const ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 }
export function unquoted(path: string): string | null {
  if (!path.startsWith('"')) return path
  const bytes: number[] = []
  for (let at = 1; at < path.length; at++) {
    const char = path[at]!
    if (char === '"') return at === path.length - 1 ? new TextDecoder().decode(Uint8Array.from(bytes)) : null
    if (char !== '\\') { bytes.push(...Buffer.from(char)); continue }
    const next = path[++at] ?? ''
    const octal = /^[0-3][0-7]{2}/u.exec(path.slice(at))?.[0]
    if (octal) { bytes.push(Number.parseInt(octal, 8)); at += 2 }
    else if (next in ESCAPES) bytes.push(ESCAPES[next]!)
    else return null
  }
  return null
}

// A side's path in the package, as a `---` or `+++` line names it after its
// prefix (`a/` or `b/`), git's tab after one with a space in it left out;
// null for none (`/dev/null`).
export function sidePath(named: string, prefix: string): string | null {
  const path = unquoted(named.endsWith('\t') ? named.slice(0, -1) : named)
  if (path === '/dev/null') return null
  if (path === null || !path.startsWith(prefix)) throw unreadable()
  return path.slice(prefix.length)
}

// The paths a `diff --git` line names, where they are the same, as git
// writes them for a file neither renamed nor copied: `a/<path> b/<path>`.
export function gitPath(named: string): string | null {
  if (named.startsWith('"')) {
    const quoted = /^("(?:[^"\\]|\\.)*") ("(?:[^"\\]|\\.)*")$/u.exec(named)
    const [a, b] = quoted ? [unquoted(quoted[1]!), unquoted(quoted[2]!)] : []
    return a?.startsWith('a/') && b?.startsWith('b/') && a.slice(2) === b.slice(2) ? a.slice(2) : null
  }
  const length = (named.length - 5) / 2
  const path = named.slice(2, 2 + length)
  return Number.isInteger(length) && named.startsWith('a/') && named.slice(2 + length) === ` b/${path}` ? path : null
}

// Whether a `diff --git` line's paths (`rest`, past `diff --git `) are
// `before` and `after`, as git writes them, either quoted or not.
export function namesBoth(rest: string, before: string, after: string): boolean {
  const first = rest.startsWith('"') ? /^"(?:[^"\\]|\\.)*"/u.exec(rest)?.[0] : `a/${before}`
  if (first === undefined || !rest.startsWith(`${first} `)) return false
  const second = rest.slice(first.length + 1)
  return unquoted(first) === `a/${before}` && unquoted(second) === `b/${after}`
}

// A path every pnpm takes as written: none of its names starts or ends in
// whitespace, which pnpm 10 and 11 trim off a path, or is `node_modules`, in
// which pnpm 12 may leave out a file a patch creates.
export const isPlainPath = (path: string) => path.split('/').every(name => name === name.trim() && name.toLowerCase() !== 'node_modules')

// Takes each path a patch creates or renames a file to, refusing one macOS or
// Windows may take for another spelled otherwise (NPM_PATH_FOLDS): one of the
// package's `paths`, a directory of one, or one taken before. So `License`
// beside `LICENSE`, or `Lib/a.js` beside `lib/`, which pnpm versions may
// write over the other, or into it.
export function pathClaims(paths: Iterable<string>): (path: string) => void {
  // By each fold, the spelling of each path and directory; '' for several.
  const spelled = NPM_PATH_FOLDS.map(() => new Map<string, string>())
  const take = (path: string, claim: boolean) => {
    for (let at = path.indexOf('/'); ; at = path.indexOf('/', at + 1)) {
      const name = at === -1 ? path : path.slice(0, at)
      for (const [i, fold] of NPM_PATH_FOLDS.entries()) {
        const key = fold(name), was = spelled[i]!.get(key)
        if (claim && was !== undefined && was !== name) throw unreadable()
        spelled[i]!.set(key, was === undefined || was === name ? name : '')
      }
      if (at === -1) return
    }
  }
  for (const path of paths) take(path, false)
  return path => take(path, true)
}
