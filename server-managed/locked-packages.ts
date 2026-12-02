// The packages a lockfile of npm's ecosystem locks, as @preventive/lockfile
// reads package-lock.json and npm-shrinkwrap.json of `lockfileVersion: 3`,
// pnpm-lock.yaml of pnpm 9 to 12 and Yarn 1's yarn.lock, each with where it
// is installed from and whether only devDependencies need it
// (repository-risk.ts).
import { LockfileError, parseNpmLockfile } from '@preventive/lockfile/npm.js'
import { parsePnpmLockfile } from '@preventive/lockfile/pnpm.js'
import { parseYarn1Lockfile } from '@preventive/lockfile/yarn1.js'
import type { LockfileFormat } from '@preventive/upstream/github.js'
import { isPatchHash } from '../common/managed/npm-packages.js'
import type { ReviewedLockfile } from './reviewed-dependencies.ts'

export interface LockedPackage {
  name: string
  // None for a git dependency whose package.json has none.
  version: string | null
  // Where it is installed from: npm's registry, another host's tarball with
  // an integrity, such as a company's mirror of npm's, a git repository, a
  // tarball with none, or a file of the project.
  source: 'registry' | 'mirror' | 'git' | 'tarball' | 'file'
  // Where one from elsewhere than npm's registry comes from, without any
  // credentials its URL has.
  from?: string
  // As the lockfile has it: a mirror's tarball's, npm's package of its name
  // and version only where npm's integrity is among it; and, where its
  // reviews ask (`review`), npm's registry's too.
  integrity?: string
  // Where its reviews ask: the sha1 Yarn 1 writes after a tarball's `#`, in
  // hex (`shasum`); the hash of the patch pnpm applies to it
  // (`patchHash`, its patchedDependencies'), and the patch's file, where the
  // lockfile names one (`patchPath`, pnpm 10's): from the lockfile's
  // directory as read, from the repository's root once that is known
  // (patchedIn), with that directory then (`patchDir`, '' the root), whence
  // a patch its lockfile names by its hash alone, as pnpm 11 and later do,
  // is found, its file told as one named is (npm-patch.ts withPatchFiles);
  // and the lockfile's format.
  shasum?: string
  patchHash?: string
  patchPath?: string
  patchDir?: string
  lockfile?: ReviewedLockfile
  // Where only the importers' devDependencies reach it, as npm's `dev` flag
  // says, and an install of no devDependencies leaves it out: in npm's and
  // pnpm's lockfiles. Yarn 1's says nothing of it, which only the
  // package.json files do, and none of its are.
  dev?: true
  // A version a Stasis build holds that no lockfile read locks, which can't
  // be reviewed (`unlocked`); and a lockfile's that the stasis.config.json
  // beside it reaches not (`unreached`, stasis-dependencies.ts withReach).
  unlocked?: true
  unreached?: true
  // Where no host tells its reviews: the files of it a Stasis build reaches,
  // each path's integrity as installed (`reached`, stasis-dependencies.ts);
  // and that one of them differs from the version as its reviews showed it,
  // or isn't in it (`filesDiffer`, pull-dependency-reviews.ts), which then
  // can't be reviewed.
  reached?: Record<string, string>
  filesDiffer?: true
}

// A package as each reader resolves one, its name the one it is published
// under, and a registry tarball's URL held to its name and version.
type Resolution =
  | { type: 'tarball'; tarball: string | undefined; integrity: string | undefined; sha1?: string | undefined; gitHosted?: boolean }
  | { type: 'git'; repo: string }
  | { type: 'directory' }
interface ReadPackage { name: string; version: string | undefined; resolution: Resolution | undefined; dev?: boolean | undefined; patchHash?: string | undefined
  patchPath?: string | undefined }

// The packages of a lockfile of `format`, as its reader resolves them, a
// patched one of pnpm's with its patch's file where the lockfile names it,
// but one pnpm 9 names by an md5, which reviews don't read (isPatchHash).
// Versions go unchecked against ranges, as only what is locked is asked for.
function packagesOf(format: LockfileFormat, text: string, manifests?: YarnManifests | null): ReadPackage[] {
  if (format === 'npm') return Object.values(parseNpmLockfile(text, { checkVersions: false }).packages)
  if (format === 'pnpm') {
    const { lockfile, env } = parsePnpmLockfile(text)
    const files = new Map(Object.values(lockfile?.patchedDependencies ?? {}).flatMap(({ hash, path }) => path && isPatchHash(hash) ? [[hash, path] as const] : []))
    return [...Object.values(env?.packages ?? {}), ...Object.values(lockfile?.packages ?? {})]
      .map(pkg => pkg.patchHash !== undefined && files.has(pkg.patchHash) ? { ...pkg, patchPath: files.get(pkg.patchHash) } : pkg)
  }
  if (format !== 'yarn') throw new TypeError(`lockedPackages: ${format} lockfiles are not read`)
  // Yarn 2 and later write another format, which only the text tells apart.
  if (/^__metadata:/mu.test(text)) throw new LockfileError('a yarn.lock of Yarn 2 or later, which is not read')
  // Yarn 1 names an alias, `my-q@npm:q@^1.5.1`, by its own name, and
  // resolves none of a directory (`file:` or `link:`). What only
  // devDependencies need its manifests alone say: read with them, else, of
  // ones its reader refuses (a workspace of no version, say), without, none
  // told so.
  const read = (withManifests: boolean) => parseYarn1Lockfile(text, { checkVersions: false, ...withManifests && manifests && { manifests } }).packages
  let packages
  try { packages = read(true) } catch (error) {
    if (!manifests || !(error instanceof LockfileError)) throw error
    packages = read(false)
  }
  return Object.values(packages)
    .map(pkg => ({ ...pkg, name: /@npm:((?:@[^/@]+\/)?[^/@]+)/u.exec(pkg.patterns[0] ?? '')?.[1] ?? pkg.name, resolution: pkg.resolution ?? { type: 'directory' as const } }))
}

// npm's registry, by either of its names, and yarn's mirror of it, as
// @preventive/lockfile holds their tarballs to a package's name and version:
// its link to one, as it names it, a hash after it alone (Yarn 1's sha1).
const REGISTRY_HOSTS = new Set(['registry.npmjs.org', 'registry.npmjs.com', 'registry.yarnpkg.com'])
const isRegistry = (url: URL) => url.protocol === 'https:' && !url.port && !url.username && !url.password && !url.search
  && REGISTRY_HOSTS.has(url.hostname.replace(/\.+$/u, ''))
// Where a URL is, as it may be shown: its credentials, query and fragment
// left out.
const shown = (url: URL | null) => url ? { from: `${url.protocol}//${url.host}${url.pathname}` } : {}

// Where a package read comes from (LockedPackage), with npm's registry's
// integrity where `review`; null for one a package bundles, with no
// resolution. One installed from a directory of the project's own (a `file:`
// one, which pnpm and Yarn 1 copy into node_modules) is a file of it, for a
// review alone: a bundle may hold it under node_modules, by the version its
// package.json names, which pnpm's lockfile doesn't (bundle-dependency-reviews.ts).
function located({ name, version, resolution }: ReadPackage, review: boolean): LockedPackage | null {
  const at = { name, version: version ?? null }
  if (resolution === undefined) return null
  if (resolution.type === 'directory') return review ? { ...at, source: 'file' } : null
  if (resolution.type === 'git') return { ...at, source: 'git', ...shown(URL.parse(resolution.repo)) }
  const { tarball, integrity } = resolution
  if (resolution.gitHosted) return { ...at, source: 'git', ...shown(URL.parse(tarball ?? '')) }
  const registry = { ...at, source: 'registry' as const, ...review && integrity ? { integrity } : {} }
  if (tarball === undefined) return registry
  if (tarball.startsWith('file:')) return { ...at, source: 'file' }
  const url = URL.parse(tarball)
  if (url && isRegistry(url)) return registry
  return integrity ? { ...at, ...shown(url), source: 'mirror', integrity } : { ...at, ...shown(url), source: 'tarball' }
}
// As above, and with what its reviews ask (LockedPackage `shasum`,
// `patchHash`, `patchPath`, `lockfile`) where `review`.
function locked(pkg: ReadPackage, format: LockfileFormat, review: boolean): LockedPackage | null {
  const one = located(pkg, review)
  if (!one || !review) return one
  const sha1 = pkg.resolution?.type === 'tarball' ? pkg.resolution.sha1 : undefined
  return { ...one, ...sha1 ? { shasum: sha1 } : {}, ...pkg.patchHash ? { patchHash: pkg.patchHash, ...pkg.patchPath ? { patchPath: pkg.patchPath } : {} } : {},
    lockfile: format === 'yarn' ? 'yarn1' : format as ReviewedLockfile }
}

// The packages a lockfile of `format` (npm, pnpm or yarn, as
// findRepoLockfiles names them) locks, each once, in the lockfile's order:
// `dev` only where it is wherever it is installed, at each path of npm's
// tree, and with each of pnpm's peers; with `review`, each with what its
// reviews hold it to (LockedPackage `integrity`, `shasum`, `patchHash`),
// each patch of it apart. Throws the reader's LockfileError or YamlError for
// one it refuses.
export function lockedPackages(format: LockfileFormat, text: string, { review = false, manifests = null as YarnManifests | null } = {}): LockedPackage[] {
  const found = new Map<string, LockedPackage>()
  for (const pkg of packagesOf(format, text, manifests)) {
    const one = locked(pkg, format, review)
    if (!one) continue
    if (pkg.dev === true) one.dev = true
    const key = `${one.source}\0${one.name}@${one.version ?? ''}\0${one.from ?? ''}\0${one.integrity ?? ''}\0${one.shasum ?? ''}\0${one.patchHash ?? ''}`
    const had = found.get(key)
    if (!had) found.set(key, one)
    else if (had.dev && !one.dev) delete had.dev
  }
  return [...found.values()]
}

// A yarn.lock's package.json files (`manifests`, yarn1.js), by directory
// from it, `.` its own: Yarn 1's lockfile says nothing of what only
// devDependencies need, which they alone do.
export type YarnManifests = Record<string, object>
// How many workspaces' are read at most; past it, none are, nor told dev.
const MAX_YARN_WORKSPACES = 200

// Whether a directory, from the root's, is one a glob of its `workspaces`
// finds, as yarn 1's minimatch reads one (@preventive/lockfile's glob.js): a
// segment at a time, `**` any of them, `*` and `?` within one, none of
// these taking a segment that starts with `.`.
function workspaceGlob(glob: string) {
  const globs = glob.replace(/^(?:\.\/)+/u, '').replace(/\/+$/u, '').split('/')
  const segment = (pattern: string) => new RegExp(`^${pattern.replaceAll(/[.+^${}()|[\]\\]/gu, '\\$&').replaceAll('*', '[^/]*').replaceAll('?', '[^/]')}$`, 'u')
  const tests = globs.map(each => each === '**' ? null : { test: segment(each), wild: /[*?]/u.test(each) && !each.startsWith('.') })
  const matches = (at: number, parts: string[], from: number): boolean => {
    if (at === tests.length) return from === parts.length
    const test = tests[at]!
    if (test === null) return matches(at + 1, parts, from) || (from < parts.length && !parts[from]!.startsWith('.') && matches(at, parts, from + 1))
    return from < parts.length && !(test.wild && parts[from]!.startsWith('.')) && test.test.test(parts[from]!) && matches(at + 1, parts, from + 1)
  }
  return (dir: string) => matches(0, dir.split('/'), 0)
}

// The package.json files a yarn.lock at `path` is read with (YarnManifests):
// the one beside it, and where it names `workspaces`, each of `files` (the
// repository's) its globs find, outside node_modules, MAX_YARN_WORKSPACES at
// most, read by `file`. Null where there is none beside it, one isn't JSON,
// or one couldn't be read.
export async function yarnManifests(path: string, file: (path: string) => Promise<string>, files?: () => Promise<string[]>): Promise<YarnManifests | null> {
  const dir = path.slice(0, Math.max(path.lastIndexOf('/'), 0)), from = (at: string) => dir ? `${dir}/${at}` : at
  const json = (text: string) => { try { const value: unknown = JSON.parse(text); return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null } catch { return null } }
  try {
    const root = json(await file(from('package.json')))
    if (!root) return null
    const listed = Array.isArray(root['workspaces']) ? root['workspaces'] : (root['workspaces'] as { packages?: unknown } | undefined)?.packages
    const globs = Array.isArray(listed) ? listed.filter(each => typeof each === 'string').map(workspaceGlob) : []
    if (globs.length === 0 || !files) return { '.': root }
    const workspaces = (await files()).flatMap(each => {
      const at = each.endsWith('/package.json') && (dir === '' || each.startsWith(`${dir}/`)) ? each.slice(dir ? dir.length + 1 : 0, -'/package.json'.length) : null
      return at && !at.split('/').includes('node_modules') && globs.some(matches => matches(at)) ? [at] : []
    })
    if (workspaces.length > MAX_YARN_WORKSPACES) return null
    const read = await Promise.all(workspaces.map(async at => [at, json(await file(from(`${at}/package.json`)))] as const))
    return read.every(([, manifest]) => manifest) ? Object.fromEntries([['.', root], ...read]) as YarnManifests : null
  } catch { return null }
}

// `path`, from directory `dir` ('' the repository's root), from the root;
// null where it leads outside the repository, or names nothing.
export function pathFrom(dir: string, path: string): string | null {
  const parts = dir === '' ? [] : dir.split('/')
  for (const part of path.split('/')) {
    if (part === '..') { if (parts.pop() === undefined) return null }
    else if (part !== '.' && part !== '') parts.push(part)
  }
  return parts.length > 0 ? parts.join('/') : null
}

// `pkg` as a lockfile at `path` locks it, a patched one with the lockfile's
// directory (LockedPackage `patchDir`); and, read with its patch's file
// from that directory (`patchPath`), with that file from the repository's
// root, none where it names one outside it.
export function patchedIn<T extends LockedPackage>(path: string, pkg: T): T {
  if (pkg.patchHash === undefined) return pkg
  const { patchPath, ...rest } = pkg
  const patchDir = path.slice(0, Math.max(path.lastIndexOf('/'), 0))
  const file = patchPath === undefined ? null : pathFrom(patchDir, patchPath)
  return { ...rest, patchDir, ...file === null ? {} : { patchPath: file } } as T
}

// Whether a lockfile at `path` is a test's fixture or example: under a
// directory of tests (`test`, `tests`, `__tests__` and such), in one of
// fixtures or examples (`fixture`, `fixtures`, `example`, `examples`) inside
// it, as a test may keep one its readers refuse on purpose.
const FIXTURES_DIR = /^(?:fixture|example)s?$/u, TESTS_DIR = /^_*tests?_*$/u
export function isTestFixture(path: string) {
  const dirs = path.split('/').slice(0, -1)
  const tests = dirs.findIndex(dir => TESTS_DIR.test(dir))
  return tests !== -1 && dirs.slice(tests + 1).some(dir => FIXTURES_DIR.test(dir))
}
