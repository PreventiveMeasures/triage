// Files an install's commands run under another name than the package holds
// them by (`cp lib/data.txt run.js && node run.js`), told by their own.
import { npmIsScript, npmNamesShell } from './script.js'

// A path no `cd` moves; and a word of a command run in `dir`, as a path.
const ABSOLUTE = /^(?:[/~$]|[a-z]:[/\\])/iu
export const npmPlaced = (dir, word) => ABSOLUTE.test(word) ? word : `${dir}${word}`

// No system takes a longer path.
const MAX_PATH = 4096
// `a/./b//../c` as `a/c`, and the directory the commands run in as ''.
export function npmPlain(path) {
  const parts = []
  for (const part of path.split('/')) {
    if (part === '..' && parts.length > 0 && parts.at(-1) !== '..') parts.pop()
    else if (part !== '' && part !== '.') parts.push(part)
  }
  return `${path.startsWith('/') ? '/' : ''}${parts.join('/')}`
}

// A path and each directory it is in, with what is left of it (`/x`).
function* splits(path) {
  for (let end = path.length; end > 0; end = path.lastIndexOf('/', end - 1)) yield [path.slice(0, end), path.slice(end)]
  if (!path.startsWith('/')) yield ['', path === '' ? '' : `/${path}`]
}

// What a copy of `source` holds at `rest` of where it was put: the source, a
// file in it, or either by its own name (`cp x lib`, `lib/x`). Those a pattern
// names (`cp lib/* out`) are taken for any of its directory's.
function originals(source, rest) {
  const under = dir => dir === '' ? rest.slice(1) : `${dir}${rest}`
  const own = `/${source.slice(source.lastIndexOf('/') + 1)}`, pattern = source.search(/[*?[]/u)
  if (pattern !== -1) return [under(source.slice(0, Math.max(source.lastIndexOf('/', pattern), 0)))]
  return rest === own || rest.startsWith(`${own}/`) ? [under(source), `${source}${rest.slice(own.length)}`] : [under(source)]
}

// What looking a path up takes besides reading it, in characters.
const LOOKUP = 100
// What `path` was copied from, by the first `limit` copies: the `paths` it may
// be, none where only looked for, with the characters `read` for them.
function* sourcesOf(path, limit, at) {
  for (const [place, rest] of splits(path)) {
    yield { limit, paths: [], read: path.length + LOOKUP }
    for (const { count, dir, from, index, mixed } of at.get(place.toLowerCase()) ?? []) {
      if (index >= limit) break
      for (let word = 0; word < count; word++) {
        const source = npmPlaced(dir, from[word])
        yield { limit: index, mixed, paths: source.length > MAX_PATH ? [] : originals(npmPlain(source), rest), read: Math.min(source.length, MAX_PATH) + LOOKUP }
      }
    }
  }
}

// Every file copied, for either to run; each list once, as copies share them.
function everyCopied(copies) {
  const lists = new Map()
  for (const { dir, from } of copies) lists.set(from, (lists.get(from) ?? new Set()).add(dir))
  const paths = new Set([...lists].flatMap(([from, dirs]) => [...dirs].flatMap(dir => from.map(path => npmPlaced(dir, path)).filter(path => path.length <= MAX_PATH))))
  return [...paths].flatMap(path => ['node', 'sh'].map(by => ({ path, by })))
}

// The files that `files`, `{ path, by }` each (shell-commands.js), are copies of,
// and those copied to a script's name (`index.js`, `~/.bashrc`), which something
// may run later. Each of `copies` puts the first `count` of `from`, paths from
// `dir`, at `to`, `mixed` where with whatever else a command printed: that may
// be a first line that has node read a file run by its path. A file may be run before its copy is read, as in a function, but a
// copy holds only what earlier ones put there, so none is followed in a circle.
// Past MAX_READ characters of paths, which only commands built to stall the
// reading have, every file copied counts as run.
const MAX_READ = 2 ** 21
export function npmCopied(files, copies) {
  if (copies.length === 0) return []
  // As a filesystem that folds case finds them.
  const at = new Map(), found = [], pending = [], seen = new Map()
  let read = 0
  for (const [index, copy] of copies.entries()) {
    read += Math.min(copy.to.length, MAX_PATH) + 1
    if (read > MAX_READ) return everyCopied(copies)
    const place = copy.to.length > MAX_PATH ? null : npmPlain(copy.to).toLowerCase()
    if (place !== null) at.set(place, at.get(place) ?? []).get(place).push({ ...copy, index })
  }
  // Whether it is new; again where more copies may have put it there.
  const reach = (path, by, limit) => {
    const key = `${by}\0${path}`
    const before = seen.get(key)
    if (path.length > MAX_PATH || before >= limit) return false
    seen.set(key, limit)
    pending.push({ by, limit, path })
    return before === undefined
  }
  for (const { path, by } of files) if (path.length <= MAX_PATH) reach(npmPlain(path), by, copies.length)
  for (const place of at.keys()) {
    if (npmIsScript(place, '')) reach(place, 'node', copies.length)
    if (npmNamesShell(place)) reach(place, 'sh', copies.length)
  }
  for (const { by, limit, path } of pending) {
    for (const source of sourcesOf(path, limit, at)) {
      read += source.read
      if (read > MAX_READ) return everyCopied(copies)
      const readers = by === 'path' && source.mixed ? [by, 'node'] : [by]
      const originalsRun = source.paths.flatMap(original => readers.map(reader => ({ path: original, by: reader })))
      for (const file of originalsRun) if (reach(file.path, file.by, source.limit)) found.push(file)
    }
  }
  return found
}
