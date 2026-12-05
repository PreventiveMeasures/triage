// The packages a lockfile of npm's ecosystem locks, as @preventive/lockfile
// reads package-lock.json and npm-shrinkwrap.json of `lockfileVersion: 3`
// and 2, pnpm-lock.yaml of pnpm 9 to 12 and Yarn 1's yarn.lock, each with
// where it is installed from and whether only devDependencies need it
// (repository-risk.ts); and, for their packages alone (not reviews, which
// hold each to what its lockfile says of it), of `lockfileVersion: 1`, as npm
// 6 writes it, and Yarn 4's yarn.lock.
import { LockfileError, parseNpmLockfile } from '@preventive/lockfile/npm.js'
import { parsePnpmLockfile } from '@preventive/lockfile/pnpm.js'
import { parseYarn1Lockfile } from '@preventive/lockfile/yarn1.js'
import { type Yarn4Lockfile, type Yarn4Package, type Yarn4Source, parseYarn4Lockfile } from '@preventive/lockfile/yarn4.js'
import { parseYaml } from '@preventive/lockfile/yaml.js'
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
  // pnpm's lockfiles. Yarn's say nothing of it, which only the package.json
  // files do (YarnManifests), and none of theirs are without them.
  dev?: true
  // A version a Stasis build holds that no lockfile read locks, which can't
  // be reviewed (`unlocked`); and a lockfile's that the stasis.config.json
  // beside it reaches not (`unreached`, stasis-dependencies.ts withReach).
  unlocked?: true
  unreached?: true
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
// A lockfile of npm 6 and one of Yarn 4 are read but for a review.
function packagesOf(format: LockfileFormat, text: string, { manifests = null, yarnrc = null, review = false }: { manifests?: YarnManifests | null; yarnrc?: YarnConfig | null; review?: boolean }): ReadPackage[] {
  if (format === 'npm') {
    const lockfile = parseNpmLockfile(text, { checkVersions: false })
    if (lockfile.lockfileVersion !== 1) return Object.values(lockfile.packages)
    if (review) throw new LockfileError('a package-lock.json of lockfileVersion 1, which is not reviewed')
    // npm 6 names neither a tarball's package nor a repository's: each by its folder.
    return Object.entries(lockfile.packages).map(([at, pkg]) => ({ ...pkg, name: pkg.name ?? at.slice(at.lastIndexOf('node_modules/') + 'node_modules/'.length) }))
  }
  if (format === 'pnpm') {
    const { lockfile, env } = parsePnpmLockfile(text)
    const files = new Map(Object.values(lockfile?.patchedDependencies ?? {}).flatMap(({ hash, path }) => path && isPatchHash(hash) ? [[hash, path] as const] : []))
    return [...Object.values(env?.packages ?? {}), ...Object.values(lockfile?.packages ?? {})]
      .map(pkg => pkg.patchHash !== undefined && files.has(pkg.patchHash) ? { ...pkg, patchPath: files.get(pkg.patchHash) } : pkg)
  }
  if (format !== 'yarn') throw new TypeError(`lockedPackages: ${format} lockfiles are not read`)
  if (isYarnBerry(text)) {
    if (review) throw new LockfileError('a yarn.lock of Yarn 2 or later, which is not reviewed')
    return yarn4Packages(text, manifests, yarnrc)
  }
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

// Yarn 2 and later write another format than Yarn 1's, which only the text
// tells apart; @preventive/lockfile reads Yarn 4's (`__metadata.version` 8
// to 10), and refuses the rest.
export const isYarnBerry = (text: string) => /^__metadata:/mu.test(text)

// Whether a package-lock.json is npm 6's (`lockfileVersion: 1`), which says
// nothing of what the project asks for, as its text tells it before it's read.
export const isNpmLegacy = (text: string) => /"lockfileVersion"\s*:\s*1\s*[,}]/u.test(text)

// What of a yarn.lock's `.yarnrc.yml` Yarn 4's is read with: its catalogs,
// for `catalog:` ranges.
export type YarnConfig = { catalog?: Record<string, string>; catalogs?: Record<string, Record<string, string>> }
const strings = (value: unknown): value is Record<string, string> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
  && Object.values(value as object).every(each => typeof each === 'string')
// The `.yarnrc.yml` beside a yarn.lock at `path`, read by `file`: null where
// there is none, as the repository's `files` list them where they're had (a
// listing of none read past), or it isn't YAML it reads.
export async function yarnConfig(path: string, file: (path: string) => Promise<string>, files?: () => Promise<string[]>): Promise<YarnConfig | null> {
  const dir = path.slice(0, Math.max(path.lastIndexOf('/'), 0))
  const at = dir ? `${dir}/.yarnrc.yml` : '.yarnrc.yml'
  try {
    const listed = files ? await files() : []
    if (listed.length > 0 && !listed.includes(at)) return null
    const read = parseYaml(await file(at)) as Record<string, unknown>
    const { catalog, catalogs } = read
    return { ...strings(catalog) && { catalog }, ...catalogs && typeof catalogs === 'object' && Object.values(catalogs).every(strings)
      ? { catalogs: catalogs as Record<string, Record<string, string>> } : {} }
  } catch { return null }
}

// Yarn 4's packages, each as its source resolves it (yarnResolution), the
// root package.json's `resolutions` and `.yarnrc.yml`'s catalogs read
// beside, those only devDependencies need (yarn4Dev) told so; each once,
// as an entry's descriptors share it.
function yarn4Packages(text: string, manifests: YarnManifests | null, yarnrc: YarnConfig | null): ReadPackage[] {
  const resolutions = (manifests?.['.'] as { resolutions?: unknown } | undefined)?.resolutions
  const lockfile = parseYarn4Lockfile(text, { checkVersions: false, ...strings(resolutions) && { resolutions }, ...yarnrc })
  const dev = yarn4Dev(lockfile, manifests)
  return [...new Set(Object.values(lockfile.packages))].map(pkg => ({ name: pkg.name, version: pkg.version, resolution: yarnResolution(pkg.source), ...dev.has(pkg) && { dev: true } }))
}

// A Yarn 4 source as the readers resolve a package: npm's registry's but
// where yarn locks its tarball elsewhere; a patch as what it patches; a
// workspace, link or portal a directory, as a `file:` folder and an `exec:`
// one's output are.
function yarnResolution(source: Yarn4Source): Resolution {
  if (source.type === 'npm') return { type: 'tarball', tarball: source.archiveUrl, integrity: undefined }
  if (source.type === 'patch') return yarnResolution(source.inner)
  if (source.type === 'tarball') return { type: 'tarball', tarball: source.url, integrity: undefined }
  if (source.type === 'git') return { type: 'git', repo: source.repo }
  if (source.type === 'file' && /\.(?:tgz|tar\.gz|tar)$/u.test(source.path)) return { type: 'tarball', tarball: `file:${source.path}`, integrity: undefined }
  return { type: 'directory' }
}

// Of Yarn 4's packages, those only the workspaces' devDependencies reach,
// as their package.json files (`manifests`) alone say: one each names in
// its devDependencies alone, and what that depends on, but for what any
// other reaches; a patch reaching what it patches. None where a
// workspace's isn't had.
function yarn4Dev(lockfile: Yarn4Lockfile, manifests: YarnManifests | null): Set<Yarn4Package> {
  const devOnly: string[] = [], needed: string[] = []
  for (const [dir, key] of Object.entries(lockfile.workspaces)) {
    const manifest = manifests?.[dir] as Record<string, unknown> | undefined
    if (!manifest) return new Set()
    const lists = (field: string) => (manifest[field] && typeof manifest[field] === 'object' ? manifest[field] : {}) as object
    const [dependencies, devDependencies, optionalDependencies] = ['dependencies', 'devDependencies', 'optionalDependencies'].map(lists)
    for (const [name, target] of Object.entries(lockfile.packages[key]?.dependencies ?? {})) {
      const isDev = Object.hasOwn(devDependencies!, name) && !Object.hasOwn(dependencies!, name) && !Object.hasOwn(optionalDependencies!, name)
      ;(isDev ? devOnly : needed).push(target)
    }
  }
  // Those `from` reaches, short of a workspace, which is reached from itself.
  const reach = (from: string[]) => {
    const left = [...from], seen = new Set<Yarn4Package>()
    for (let key = left.pop(); key !== undefined; key = left.pop()) {
      const pkg = lockfile.packages[key]
      if (!pkg || seen.has(pkg) || pkg.source.type === 'workspace') continue
      seen.add(pkg)
      left.push(...Object.values(pkg.dependencies), ...pkg.source.type === 'patch' ? [pkg.source.source] : [])
    }
    return seen
  }
  const reached = reach(needed)
  return new Set([...reach(devOnly)].filter(pkg => !reached.has(pkg)))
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
// each patch of it apart. A yarn.lock is read with its package.json files
// (`manifests`, yarnManifests) and, of Yarn 4, its `.yarnrc.yml` (`yarnrc`,
// yarnConfig). Throws the reader's LockfileError or YamlError for one it
// refuses.
export function lockedPackages(format: LockfileFormat, text: string,
  { review = false, manifests = null as YarnManifests | null, yarnrc = null as YarnConfig | null } = {}): LockedPackage[] {
  const found = new Map<string, LockedPackage>()
  for (const pkg of packagesOf(format, text, { manifests, yarnrc, review })) {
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
