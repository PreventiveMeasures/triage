// A pnpm patch's text read as git writes a diff (parsePatch), and applied to
// a version's files as pnpm applies it as it installs it (patchedFiles:
// patch-package's applyPatch, which pnpm 10 bundles): each file it deletes,
// creates, renames or changes, a change's hunks each found in the file as it
// was, where its header says, else as many as FUZZ lines either side, its
// lines the same but for the space they end in, and those it keeps kept as
// the file has them. pnpm 10, 11 and 12 each read a patch their own way, so
// one is read only where none installs other than it shows: a line outside
// what git writes, paths that disagree, a rename that also creates or
// deletes, or a hunk whose missing final newline the file doesn't bear out,
// isn't read. A file it makes executable, or no longer, is so, as every pnpm
// makes it. Nor is a patch of a file's bytes (git's binary patch) or of any
// mode but 644 and 755, or of a file outside the package, read; and one that
// doesn't apply fails as a whole.
import { Buffer } from 'node:buffer'
import { isPatchPath } from '../common/managed/npm-packages.js'
import { NpmPackageError, type NpmPackageFile, npmFileText, pathOrder } from './npm-packages.ts'

// How many lines either side of where a hunk says its lines are they are looked for.
const FUZZ = 20

// A change a patch makes to a file at `path` of the package: deleting it,
// creating it, renaming it from another (`from`), and its hunks, as
// patch-package reads them: where its header says its lines are (`at`, the
// first's index, as it reads `-0`, the first line), how many it finds
// (`length`), and its lines, each without its LF, in runs of a kind
// (`parts`): those it keeps, removes or adds, the last of a side told where
// the file has no LF after it (`unended`); and whether it makes the file
// executable, or no longer (`executable`), where it says.
export interface HunkPart { kind: 'context' | 'deletion' | 'insertion'; lines: string[]; unended?: true }
export interface PatchHunk { at: number; length: number; parts: HunkPart[] }
export interface PatchedFile { path: string; from?: string; deleted?: true; created?: true; executable?: boolean; hunks: PatchHunk[] }

// A mode git writes of a file, `100644` or `100755` (executable); none other, as a symlink's, is read.
function executableMode(mode: string): boolean {
  if (mode !== '100644' && mode !== '100755') throw new NpmPackageError(422, 'patch-unsupported')
  return mode === '100755'
}

const unreadable = () => new NpmPackageError(422, 'patch-unreadable')

// A path as git writes it, unquoted where quoted (as C writes a string, its
// bytes past ASCII in octal); null where it is quoted otherwise.
const ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 }
function unquoted(path: string): string | null {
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
function sidePath(named: string, prefix: string): string | null {
  const path = unquoted(named.endsWith('\t') ? named.slice(0, -1) : named)
  if (path === '/dev/null') return null
  if (path === null || !path.startsWith(prefix)) throw unreadable()
  return path.slice(prefix.length)
}

// The paths a `diff --git` line names, where they are the same, as git
// writes them for a file neither renamed nor copied: `a/<path> b/<path>`.
function gitPath(named: string): string | null {
  if (named.startsWith('"')) {
    const quoted = /^("(?:[^"\\]|\\.)*") ("(?:[^"\\]|\\.)*")$/u.exec(named)
    const [a, b] = quoted ? [unquoted(quoted[1]!), unquoted(quoted[2]!)] : []
    return a?.startsWith('a/') && b?.startsWith('b/') && a.slice(2) === b.slice(2) ? a.slice(2) : null
  }
  const length = (named.length - 5) / 2
  const path = named.slice(2, 2 + length)
  return Number.isInteger(length) && named.startsWith('a/') && named.slice(2 + length) === ` b/${path}` ? path : null
}

// The hunk whose `@@` line is at `at` of `lines`, those before `end` read,
// and the line after it, as patch-package reads it: a line of its own
// kind, else of those it keeps where it is empty, or a CR alone.
function readHunk(lines: string[], at: number, end: number): { hunk: PatchHunk; next: number } {
  const range = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(lines[at++]!)
  if (!range) throw unreadable()
  let news = Number(range[4] ?? 1), olds = Number(range[2] ?? 1)
  const hunk: PatchHunk = { at: Math.max(Number(range[1]), 1) - 1, length: olds, parts: [] }
  while (olds > 0 || news > 0) {
    // A line its count reads past those read isn't one.
    if (at >= end) throw unreadable()
    const line = lines[at++]!
    const kind = line === '' || line === '\r' || line[0] === ' ' ? 'context' : line[0] === '-' ? 'deletion' : line[0] === '+' ? 'insertion' : null
    if (!kind) throw unreadable()
    const last = hunk.parts.at(-1)
    const part = last?.kind === kind ? last : hunk.parts[hunk.parts.push({ kind, lines: [] }) - 1]!
    part.lines.push(line.slice(1))
    if (kind !== 'insertion') olds--
    if (kind !== 'deletion') news--
    if (olds < 0 || news < 0) throw unreadable()
    // The line before it the last of its side, with no LF after it.
    if (lines[at]?.startsWith('\\')) {
      if (!lines[at++]!.startsWith('\\ No newline at end of file')) throw unreadable()
      part.unended = true
    }
  }
  return { hunk, next: at }
}

// A patch's files as git's diff writes them, as pnpm writes a patch: a file's
// `diff --git` line, its headers, the paths its sides have, and its hunks.
// One whose own lines end in CRLFs, as an editor or git's autocrlf leaves
// one, is read as patch-package reads it: its headers but their CRs, its
// hunks' lines with them. pnpm 10 and 11 also read hunks where git puts none
// (with no `diff --git` line, past a blank or `index` line, after another
// file's hunks) and pnpm 12 doesn't, so a line git doesn't write is refused,
// but blank lines at the end. So are a `diff --git` line naming other paths
// than its sides (pnpm 10 and 11 take one, pnpm 12 the other), a rename that
// also creates or deletes, and a `new mode` line without its `old mode`
// (pnpm 12 alone reads one). Throws for one it can't read, or of bytes.
export function parsePatch(patch: string): PatchedFile[] {
  const lines = patch.split('\n')
  // The lines read: those but the empty one past the patch's last ending.
  const end = lines.length - (patch.endsWith('\n') ? 1 : 0)
  // A header's line but its CR.
  const headerAt = (at: number) => lines[at]?.replace(/\r$/u, '') ?? ''
  const files: PatchedFile[] = []
  for (let at = 0; at < end;) {
    const head = headerAt(at++)
    if (head === '' && lines.slice(at, end).every((_, i) => headerAt(at + i) === '')) break
    if (!head.startsWith('diff --git ')) throw unreadable()
    let created = false, deleted = false, executable: boolean | undefined, from: string | null = null, to: string | null = null
    let sides: [string | null, string | null] | null = null
    const seen = new Set<string>()
    for (; at < end && !/^(?:diff --git |@@ |--- )/u.test(lines[at]!); at++) {
      const header = headerAt(at)
      if (header === 'GIT binary patch' || header.startsWith('Binary files ')) throw new NpmPackageError(422, 'patch-unsupported')
      const kind = /^(?:index|similarity index|dissimilarity index|deleted file mode|new file mode|rename from|rename to|old mode|new mode|copy from|copy to) /u.exec(header)?.[0]
      if (kind === undefined || seen.has(kind)) throw unreadable()
      seen.add(kind)
      if (kind === 'copy from ' || kind === 'copy to ') throw new NpmPackageError(422, 'patch-unsupported')
      const mode = header.slice(kind.length)
      if (kind === 'deleted file mode ') { executableMode(mode); deleted = true }
      else if (kind === 'new file mode ') { created = true; executable = executableMode(mode) }
      else if (kind === 'old mode ') executableMode(mode)
      else if (kind === 'new mode ') executable = executableMode(mode)
      else if (kind === 'rename from ') from = unquoted(header.slice(kind.length))
      else if (kind === 'rename to ') to = unquoted(header.slice(kind.length))
    }
    if (lines[at]?.startsWith('--- ')) {
      if (!lines[at + 1]?.startsWith('+++ ')) throw unreadable()
      sides = [sidePath(headerAt(at).slice(4), 'a/'), sidePath(headerAt(at + 1).slice(4), 'b/')]
      at += 2
    }
    if ((from === null) !== (to === null) || (deleted && created) || (from !== null && (deleted || created)) || seen.has('old mode ') !== seen.has('new mode ')
      || ((deleted || created) && seen.has('new mode '))) throw unreadable()
    const rest = head.slice('diff --git '.length)
    const path = sides ? (created ? sides[1] : sides[0]) : gitPath(rest)
    const after = to ?? path, before = from ?? path
    if (before == null || after == null || ![before, after].every(isPatchPath) || !namesBoth(rest, before, after)
      || (sides && (sides[0] !== (created ? null : before) || sides[1] !== (deleted ? null : after)))) throw unreadable()
    const hunks: PatchHunk[] = []
    while (at < end && lines[at]!.startsWith('@@ ')) {
      const { hunk, next } = readHunk(lines, at, end)
      hunks.push(hunk)
      at = next
    }
    // A file created is its one hunk's lines, as git writes it, which pnpm 10 alone writes of a hunk otherwise.
    if (created && (hunks.length > 1 || hunks.some(hunk => hunk.parts.some(part => part.kind !== 'insertion')))) throw unreadable()
    files.push({ path: deleted ? before : after, ...from === null ? {} : { from: before }, ...deleted ? { deleted: true as const } : {},
      ...created ? { created: true as const } : {}, ...executable === undefined || deleted ? {} : { executable }, hunks: deleted ? [] : hunks })
  }
  return files
}

// Whether a `diff --git` line's paths (`rest`, past `diff --git `) are
// `before` and `after`, as git writes them, either quoted or not.
function namesBoth(rest: string, before: string, after: string): boolean {
  const first = rest.startsWith('"') ? /^"(?:[^"\\]|\\.)*"/u.exec(rest)?.[0] : `a/${before}`
  if (first === undefined || !rest.startsWith(`${first} `)) return false
  const second = rest.slice(first.length + 1)
  return unquoted(first) === `a/${before}` && unquoted(second) === `b/${after}`
}

const doesNotApply = () => new NpmPackageError(422, 'patch-does-not-apply')

// A change a hunk makes to a file's lines (`lines`, split at its LFs): those
// at `splice` that it removes (`remove`) and adds in their place (`insert`),
// or an empty last line it adds or removes, its LF after the last.
type LineChange = { splice: number; remove: number; insert: string[] } | 'push' | 'pop'

// The changes `hunk` makes where its lines are at `at` of `lines`, as
// patch-package works them out (evaluateHunk): those it finds the same but
// for the space they end in, as it compares them; else null.
function changesAt(hunk: PatchHunk, lines: string[], at: number): LineChange[] | null {
  if (at < 0 || lines.length - at < hunk.length) return null
  const changes: LineChange[] = []
  for (const part of hunk.parts) {
    if (part.kind === 'insertion') {
      changes.push({ splice: at, remove: 0, insert: part.lines })
      if (part.unended) changes.push('pop')
      continue
    }
    for (const line of part.lines) if (lines[at++]!.trimEnd() !== line.trimEnd()) return null
    if (part.kind === 'deletion') {
      changes.push({ splice: at - part.lines.length, remove: part.lines.length, insert: [] })
      if (part.unended) changes.push('push')
    }
  }
  return changes
}

// Whether `hunk`, found at `at` of `lines`, may say a side ends with no LF
// (`unended`): pnpm versions apply that mark alike only where the hunk ends
// where the file does, and the file agrees: no LF at its end for the old
// side's mark; one, or the old side's mark, for the new side's.
function endsAgree(hunk: PatchHunk, lines: string[], at: number): boolean {
  const unended = lines.at(-1) !== ''
  const ending = at + hunk.length === lines.length - (unended ? 0 : 1)
  const pushes = hunk.parts.some(part => part.kind === 'deletion' && part.unended)
  const pops = hunk.parts.some(part => part.kind === 'insertion' && part.unended)
  return !(pushes && !(ending && unended)) && !(pops && !(ending && (pushes || !unended)))
}
const doesNot = (): never => { throw doesNotApply() }

// `text` with `hunks` applied as patch-package applies them (applyPatch):
// each one's lines found in the text as it was, where its header says, else
// as near as FUZZ lines either side, the nearer first, and the earlier of
// two as near; then its changes made in turn, past the lines those before
// added or removed.
function applied(text: string, hunks: PatchHunk[]): string {
  const lines = text.split('\n')
  const changes = hunks.flatMap(hunk => {
    for (let offset = 0; Math.abs(offset) <= FUZZ; offset = offset < 0 ? -offset : -offset - 1) {
      const found = changesAt(hunk, lines, hunk.at + offset)
      // Where pnpm finds it, whatever its marks say, lest another place be shown changed than it changes.
      if (found) return endsAgree(hunk, lines, hunk.at + offset) ? found : doesNot()
    }
    return doesNot()
  })
  let shift = 0
  for (const change of changes) {
    if (change === 'push') lines.push('')
    else if (change === 'pop') lines.pop()
    else {
      lines.splice(change.splice + shift, change.remove, ...change.insert)
      shift += change.insert.length - change.remove
    }
  }
  return lines.join('\n')
}

// A version's `files` with `patch` applied, in the order of their paths, as
// its tarball's are read; a file it changes the text of must be text. One it
// creates holds its first hunk's first lines, in place of any there, as
// patch-package writes it. A file keeps its mode but where the patch says
// otherwise. A symlink, which pnpm never installs, is none to patch.
export function patchedFiles(files: NpmPackageFile[], patch: PatchedFile[]): NpmPackageFile[] {
  const byPath = new Map(files.map(file => [file.path, file]))
  const encoder = new TextEncoder()
  for (const file of patch) {
    if (file.created) {
      const first = file.hunks[0]?.parts[0]
      byPath.set(file.path, { path: file.path, bytes: encoder.encode(first ? `${first.lines.join('\n')}${first.unended ? '' : '\n'}` : ''),
        ...file.executable ? { executable: true as const } : {} })
      continue
    }
    const source = file.from ?? file.path
    const was = byPath.get(source)
    if (!was || was.link !== undefined) throw doesNotApply()
    if (file.deleted) { byPath.delete(source); continue }
    let next = was.bytes
    if (file.hunks.length > 0) {
      const text = npmFileText(was.bytes)
      if (text === null) throw doesNotApply()
      next = encoder.encode(applied(text, file.hunks))
    }
    if (file.from !== undefined) {
      if (byPath.has(file.path)) throw doesNotApply()
      byPath.delete(source)
    }
    byPath.set(file.path, { path: file.path, bytes: next, ...(file.executable ?? was.executable) ? { executable: true as const } : {} })
  }
  return [...byPath.values()].toSorted((a, b) => pathOrder(a.path, b.path))
}

