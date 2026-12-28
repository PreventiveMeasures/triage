// A pnpm patch (patchedDependencies) as a dependency review reads it: found by the sha256 its lockfile
// names it by (pnpm 10 and later; pnpm 9's md5 isn't read), read of GitHub once and kept for good, and
// applied as pnpm applies it (patch-package's applyPatch). One pnpm 10, 11 and 12 read differently isn't read.
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { YamlError, parseYaml } from '@preventive/lockfile/yaml.js'
import { isGithubRepoName } from '../common/github-pr.js'
import { isObject } from '../common/managed/finding-values.js'
import { isPatchHash, isRepositoryPath } from '../common/managed/npm-packages.js'
import { GithubApiError } from './github-errors.ts'
import { isStasisConfig } from '../common/managed/stasis-config.ts'
import { SHA, isId } from './github-values.ts'
import { type LockedPackage, pathFrom } from './locked-packages.ts'
import { type Lru, lru } from './lru.ts'
import type { KeptStore } from './npm-kept.ts'
import { NpmPackageError, type NpmPackageFile, npmFileText } from './npm-packages.ts'
import { byCodeUnit } from './repo-path.ts'
import { gitPath, isPlainPath, namesBoth, pathClaims, sidePath, unquoted, unreadable } from './npm-patch-paths.ts'
import { type GithubAsked, type PullDependencies, lockfileFormat, repositoryFile } from './pull-dependencies.ts'
import { eachOf } from './queue.ts'

// Where a patch is read: its file in a repository (by its id) at a commit. A request may name the
// repository by `owner/name` instead and leave the path out (foundPatch), or name the patch by its
// hash alone, which only a kept one answers (keptPatch).
export interface PatchSource { repoId: number; commit: string; path: string }
export interface NpmPatch extends PatchSource { hash: string }
export type RequestedPatch = (Omit<NpmPatch, 'repoId' | 'path'> & { repoId: number | string; path?: string }) | { hash: string }

// The most a patch's file may hold, and how many lines either side of where a
// hunk says its lines are they are looked for; and how many patches an
// answer looks for, those past them left for the next, and how many at once.
const MAX_PATCH_BYTES = 8 * 1024 * 1024
const FUZZ = 20
const MAX_FOUND = 100
const FIND_AT_ONCE = 4

// The patch a request names, by its hash, its repository's id (a number or its digits) or name, the
// commit and its file's path or none, or by its hash alone; null where it names none, and 'invalid'
// where it names one otherwise.
export function requestedPatch({ hash, repoId, commit, path }: { hash: unknown; repoId?: unknown; commit?: unknown; path?: unknown }): RequestedPatch | null | 'invalid' {
  if ([repoId, commit, path].every(field => field == null)) return hash == null ? null : isPatchHash(hash) ? { hash } : 'invalid'
  const id = typeof repoId === 'string' && /^[1-9]\d{0,15}$/u.test(repoId) ? Number(repoId) : repoId
  if (!isPatchHash(hash) || !(isId(id) || typeof id === 'string' && isGithubRepoName(id)) || typeof commit !== 'string' || !SHA.test(commit)
    || path != null && !isRepositoryPath(path)) return 'invalid'
  return { hash, repoId: id, commit, ...typeof path === 'string' ? { path } : {} }
}

// The hash pnpm names a patch's text by, a sha256 in hex of it with its
// CRLFs as LFs, as pnpm 10 and later read a patch's file (the CRs of lines
// it ends otherwise kept); and whether `text` is the patch `hash` names.
export const hashOfPatch = (text: string) => createHash('sha256').update(text.replaceAll('\r\n', '\n')).digest('hex')
export const isPatchOf = (text: string, hash: string) => hashOfPatch(text) === hash

// The text of a patch's file in repository `fullName` at `commit`, read with
// `token`; null where GitHub has no text of it, or it is past MAX_PATCH_BYTES.
const patchFileAt = (fullName: string, token: string, path: string, commit: string) => repositoryFile(fullName, token, path, commit).then(text => text !== null
  && Buffer.byteLength(text) > MAX_PATCH_BYTES ? null : text, (err: unknown) => { if (err instanceof GithubApiError && err.message === 'github-malformed') return null; throw err })

// A change a patch makes to a file, its hunks as patch-package reads them: `at` the first line's index
// (`-0` read as the first), `length` how many it finds, and its lines without their LFs in runs of a
// kind, `unended` where a side's last has no LF after it in the file.
export interface HunkPart { kind: 'context' | 'deletion' | 'insertion'; lines: string[]; unended?: true }
export interface PatchHunk { at: number; length: number; parts: HunkPart[] }
export interface PatchedFile { path: string; from?: string; deleted?: true; created?: true; executable?: boolean; hunks: PatchHunk[] }

// The hunk whose `@@` line is at `at` of `lines`, those before `end` read,
// and the line after it, as patch-package reads it: a line of its own
// kind, else of those it keeps where it is empty, or a CR alone.
function readHunk(lines: string[], at: number, end: number): { hunk: PatchHunk; next: number } {
  const range = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(lines[at++]!)
  if (!range) throw unreadable()
  let news = Number(range[4] ?? 1), olds = Number(range[2] ?? 1)
  const hunk: PatchHunk = { at: Math.max(Number(range[1]), 1) - 1, length: olds, parts: [] }
  // Lines added with none to find them by, past the file's start (git's -U0): pnpm 10 and 11 add them
  // before the line named, pnpm 12 after it.
  if (olds === 0 && Number(range[1]) > 0) throw unreadable()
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

// A patch's files as git's diff writes them: headers without their CRs, hunks' lines with them, as
// patch-package reads CRLFs. pnpm 10, 11 and 12 read anything else differently, so a line git doesn't
// write, mismatched paths, a rename that also creates or deletes, or a lone `new mode` is refused.
export function parsePatch(patch: string): PatchedFile[] {
  // One whose last line has no LF: pnpm 12 alone adds that line without one.
  if (patch !== '' && !patch.endsWith('\n')) throw unreadable()
  const lines = patch.split('\n')
  // The lines read: those but the empty one past the patch's last ending.
  const end = lines.length - (patch.endsWith('\n') ? 1 : 0)
  // A header's line but its CR.
  const headerAt = (at: number) => lines[at]?.replace(/\r$/u, '') ?? ''
  const files: PatchedFile[] = []
  for (let at = 0; at < lines.length;) {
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
      // A mode it names: `100644`, or `100755` (executable).
      const mode = kind.endsWith('mode ') ? header.slice(kind.length) : undefined
      if (kind.startsWith('copy ') || (mode !== undefined && mode !== '100644' && mode !== '100755')) throw new NpmPackageError(422, 'patch-unsupported')
      if (kind === 'deleted file mode ') deleted = true
      else if (kind === 'new file mode ') { created = true; executable = mode === '100755' }
      else if (kind === 'new mode ') executable = mode === '100755'
      else if (kind === 'rename from ') from = unquoted(header.slice(kind.length))
      else if (kind === 'rename to ') to = unquoted(header.slice(kind.length))
    }
    if (lines[at]?.startsWith('--- ')) {
      if (!lines[at + 1]?.startsWith('+++ ')) throw unreadable()
      sides = [sidePath(headerAt(at).slice(4), 'a/'), sidePath(headerAt(at + 1).slice(4), 'b/')]
      at += 2
    }
    if ((from === null) !== (to === null) || (deleted && created) || (from !== null && (deleted || created)) || seen.has('old mode ') !== seen.has('new mode ')) throw unreadable()
    const rest = head.slice('diff --git '.length)
    const path = sides ? (created ? sides[1] : sides[0]) : gitPath(rest)
    const after = to ?? path, before = from ?? path
    if (before == null || after == null || ![before, after].every(name => isRepositoryPath(name) && isPlainPath(name)) || !namesBoth(rest, before, after)
      || (sides && (sides[0] !== (created ? null : before) || sides[1] !== (deleted ? null : after)))) throw unreadable()
    const hunks: PatchHunk[] = []
    while (lines[at]?.startsWith('@@ ')) {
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

// Whether `hunk`, found at `at`, may mark a side `unended`: pnpm versions apply that alike only where
// the hunk ends where the file does, and the file agrees: no LF at its end for the old side's mark;
// one, or the old side's mark, for the new side's.
function endsAgree(hunk: PatchHunk, lines: string[], at: number): boolean {
  const unended = lines.at(-1) !== ''
  const ending = at + hunk.length === lines.length - (unended ? 0 : 1)
  const pushes = hunk.parts.some(part => part.kind === 'deletion' && part.unended)
  const pops = hunk.parts.some(part => part.kind === 'insertion' && part.unended)
  return (!pushes || (ending && unended)) && (!pops || (ending && (pushes || !unended)))
}

// `text` with `hunks` applied as patch-package applies them: each found in the text as it was, where
// its header says, else up to FUZZ lines either side, nearer (then earlier) first; then their changes
// made in turn, shifted by the lines those before added or removed.
function applied(text: string, hunks: PatchHunk[]): string {
  const lines = text.split('\n')
  const changes = hunks.flatMap(hunk => {
    for (let offset = 0; Math.abs(offset) <= FUZZ; offset = offset < 0 ? -offset : -offset - 1) {
      const found = changesAt(hunk, lines, hunk.at + offset)
      // Where pnpm finds it, whatever its marks say, lest another place be shown changed than it changes.
      if (found && !endsAgree(hunk, lines, hunk.at + offset)) throw doesNotApply()
      if (found) return found
    }
    throw doesNotApply()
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

// A version's `files` with `patch` applied, in its tarball's order. A created file holds its first
// hunk's first lines, as patch-package writes it; a symlink, which pnpm never installs, isn't patched;
// a path created or renamed to must be one macOS and Windows take as written (pathClaims).
export function patchedFiles(files: NpmPackageFile[], patch: PatchedFile[]): NpmPackageFile[] {
  const byPath = new Map(files.map(file => [file.path, file]))
  const encoder = new TextEncoder()
  let claim: ((path: string) => void) | undefined
  for (const file of patch) {
    if (file.created || file.from !== undefined) (claim ??= pathClaims(files.map(each => each.path)))(file.path)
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
  return [...byPath.values()].toSorted((a, b) => byCodeUnit(a.path, b.path))
}

// About the bytes a read patch takes in V8: its paths' and lines' characters, plus LINE_COST a line
// and HUNK_COST a file, hunk and part, so many short lines or tiny hunks weigh many times their size.
const HUNK_COST = 256, LINE_COST = 40
const held = (lines: string[]) => lines.reduce((sum, line) => sum + LINE_COST + line.length, HUNK_COST)
export const patchWeight = (files: PatchedFile[]) => files.reduce((sum, file) => sum + HUNK_COST + file.path.length + (file.from?.length ?? 0)
  + file.hunks.reduce((bytes, hunk) => bytes + HUNK_COST + hunk.parts.reduce((parts, part) => parts + held(part.lines), 0), 0), 1)

// What is kept of a patch, for good, by its repository and hash (patchKey):
// where it was read, and its text, which its hash names wherever it is.
// Kept by its repository too, as only one who reads all of that is given it.
export interface KeptPatch { commit: string; path: string; text: string }
export const patchKey = (repoId: number, hash: string) => `${repoId}\0${hash}`

// Patches read lately, up to MAX_KEPT_PATCHES bytes (patchWeight); and the path each is at (`located`):
// '' by its key and a commit for one not found there, so it isn't looked for again, and '' by its
// repository's key and a commit whose patches were all kept.
const MAX_KEPT_PATCHES = 64 * 1024 * 1024
export interface ReadPatch { source: PatchSource; files: PatchedFile[] }
const patches: Lru<ReadPatch> = lru(MAX_KEPT_PATCHES, read => patchWeight(read.files))
const located: Lru<string> = lru(100_000)

// The patch `patch` names: as kept by its repository and hash (here, else in `kept`, checked against
// its hash again), wherever the request says it is; else read of GitHub at the commit and path it
// names, checked against its hash and kept for good.
export async function readPatch(fullName: string, token: string, patch: NpmPatch, kept: KeptStore<KeptPatch>, asked?: GithubAsked): Promise<ReadPatch> {
  const key = patchKey(patch.repoId, patch.hash)
  const known = patches.get(key)
  if (known) return known
  let stored = (await kept.read(key))?.value
  if (typeof stored?.text !== 'string' || !isPatchOf(stored.text, patch.hash)) {
    if (asked) asked.github = true
    const text = await repositoryFile(fullName, token, patch.path, patch.commit)
    if (text === null) throw new NpmPackageError(404, 'patch-not-found')
    if (Buffer.byteLength(text) > MAX_PATCH_BYTES) throw new NpmPackageError(413, 'patch-too-large')
    if (!isPatchOf(text, patch.hash)) throw new NpmPackageError(409, 'patch-mismatch')
    stored = { commit: patch.commit, path: patch.path, text }
    await kept.write(key, stored, Date.now())
  }
  const read = { source: { repoId: patch.repoId, commit: stored.commit, path: stored.path }, files: parsePatch(stored.text) }
  patches.set(key, read)
  return read
}

// The patch `hash` names as kept, of the first of repositories `repoIds`
// that keeps it, in this instance, else beyond it (`kept`, held to its hash
// again), GitHub asked for none of it; null where none does.
export async function keptPatch(repoIds: number[], hash: string, kept: KeptStore<KeptPatch>): Promise<ReadPatch | null> {
  const keys = repoIds.map(repoId => patchKey(repoId, hash))
  const known = keys.map(key => patches.get(key)).find(Boolean)
  if (known) return known
  const stored = keys.length > 0 ? await kept.readMany(keys) : new Map()
  for (const [at, key] of keys.entries()) {
    const patch = stored.get(key)?.value
    if (typeof patch?.text !== 'string' || !isPatchOf(patch.text, hash)) continue
    const read = { source: { repoId: repoIds[at]!, commit: patch.commit, path: patch.path }, files: parsePatch(patch.text) }
    patches.set(key, read)
    return read
  }
  return null
}

// The patch `patch` names by its hash at a commit, its file unnamed: as kept (keptPatch), else among
// the `.patch` files in a `patches` directory beside a pnpm lockfile or stasis.config.json (where pnpm
// patch-commit writes them), up to MAX_FOUND, each kept for good by its hash so a commit is looked in once.
export async function foundPatch(fullName: string, token: string, patch: Omit<NpmPatch, 'path'>, kept: KeptStore<KeptPatch>,
  listed: () => Promise<{ files: string[]; sizes: number[] } | null>, asked?: GithubAsked): Promise<ReadPatch> {
  const searched = `${patchKey(patch.repoId, '')}\0${patch.commit}`
  let found = await keptPatch([patch.repoId], patch.hash, kept)
  const tree = found || located.get(searched) !== undefined ? null : await listed()
  if (tree) {
    if (asked) asked.github = true
    const dirOf = (path: string) => path.slice(0, path.lastIndexOf('/') + 1)
    const beside = new Set(tree.files.filter(path => lockfileFormat(path) === 'pnpm' || isStasisConfig(path)).map(path => `${dirOf(path)}patches/`))
    const paths = tree.files.filter((path, at) => path.endsWith('.patch') && beside.has(dirOf(path)) && (tree.sizes[at] ?? 0) <= MAX_PATCH_BYTES)
    const read: KeptPatch[] = []
    const all = await eachOf(paths.slice(0, MAX_FOUND), FIND_AT_ONCE, async path => {
      const text = await patchFileAt(fullName, token, path, patch.commit)
      if (text === null) return true
      const hash = hashOfPatch(text), key = patchKey(patch.repoId, hash), value = { commit: patch.commit, path, text }
      if (hash === patch.hash) read.push(value)
      await kept.write(key, value, Date.now())
      // A failed write doesn't throw, so read it back. If it failed, the commit is looked in again.
      return await kept.read(key) !== null
    })
    if (all.every(Boolean)) located.set(searched, '')
    if (read[0]) {
      found = { source: { repoId: patch.repoId, commit: read[0].commit, path: read[0].path }, files: parsePatch(read[0].text) }
      patches.set(patchKey(patch.repoId, patch.hash), found)
    }
  }
  if (!found) throw new NpmPackageError(404, 'patch-not-found')
  return found
}

// The files a pnpm-workspace.yaml (`workspace`, its text, null for none)
// names its patches by, as pnpm 11 and later read their patchedDependencies
// there alone, by a version or a package; none where its reader refuses it.
function patchedBy(workspace: string | null): Record<string, unknown> {
  let settings: unknown
  try { settings = workspace === null ? null : parseYaml(workspace, { workflow: true }) } catch (err) {
    if (!(err instanceof YamlError)) throw err
  }
  const patched = isObject(settings) ? settings['patchedDependencies'] : null
  return isObject(patched) ? patched : {}
}

// A version pnpm patches by a patch named by a sha256, with its lockfile's
// directory: one its lockfile names by its hash alone (pnpm 11's and later),
// which wants its file found; and, `keepNamed`, one whose file it names.
type Patched = LockedPackage & { patchHash: string; patchDir: string; version: string }
const patchedBy256 = (pkg: LockedPackage, keepNamed = false): pkg is Patched => (pkg.patchPath === undefined || keepNamed) && pkg.patchDir !== undefined
  && pkg.version !== null && isPatchHash(pkg.patchHash)

// `told` with a `patchPath` for each version its lockfile patches by hash alone: as kept, else the file
// the pnpm-workspace.yaml beside it names at `told.head`, checked and kept for good, up to MAX_FOUND.
// With `keepNamed` (a default branch), each patch a lockfile names is kept too, for keptPatch.
export async function withPatchFiles<T extends PullDependencies>(told: T, repoId: number, fullName: string, token: string, kept: KeptStore<KeptPatch>,
  asked?: GithubAsked, { keepNamed = false } = {}): Promise<T> {
  const wanted = new Map<string, Patched>()
  for (const dir of told.lockfiles) {
    for (const pkg of 'error' in dir ? [] : [...dir.added, ...dir.locked]) if (patchedBy256(pkg, keepNamed)) wanted.set(patchKey(repoId, pkg.patchHash), pkg)
  }
  if (wanted.size === 0) return told
  const at = (key: string) => located.get(key) ?? located.get(`${key}\0${told.head}`)
  const unknown = [...wanted.keys()].filter(key => at(key) === undefined)
  for (const [key, { value }] of unknown.length > 0 ? await kept.readMany(unknown) : []) if (typeof value?.path === 'string') located.set(key, value.path)
  const files = new Map<string, Promise<string | null>>(), read = (path: string) => files.get(path) ?? files.set(path, patchFileAt(fullName, token, path, told.head)).get(path)!
  const workspaces = new Map<string, Promise<Record<string, unknown>>>()
  const namedIn = (dir: string) => workspaces.get(dir) ?? workspaces.set(dir, read(pathFrom(dir, 'pnpm-workspace.yaml')!).then(patchedBy)).get(dir)!
  await eachOf(unknown.filter(key => at(key) === undefined).slice(0, MAX_FOUND), FIND_AT_ONCE, async key => {
    const pkg = wanted.get(key)!
    if (asked) asked.github = true
    const patched = pkg.patchPath === undefined ? await namedIn(pkg.patchDir) : {}
    const file = pkg.patchPath ?? patched[`${pkg.name}@${pkg.version}`] ?? patched[pkg.name]
    const path = typeof file === 'string' ? pkg.patchPath ?? pathFrom(pkg.patchDir, file) : null
    const text = path === null ? null : await read(path)
    if (path === null || text === null || !isPatchOf(text, pkg.patchHash)) { located.set(`${key}\0${told.head}`, ''); return }
    await kept.write(key, { commit: told.head, path, text }, Date.now())
    located.set(key, path)
  })
  const named = <P extends LockedPackage>(pkg: P): P => {
    const patchPath = patchedBy256(pkg) && at(patchKey(repoId, pkg.patchHash))
    return patchPath ? { ...pkg, patchPath } : pkg
  }
  return { ...told, lockfiles: told.lockfiles.map(dir => 'error' in dir ? dir : { ...dir, added: dir.added.map(named), locked: dir.locked.map(named) }) }
}
