// The packages an npm-ecosystem lockfile locks (@preventive/lockfile): npm's
// lockfileVersion 2 and 3, pnpm 9 to 12 and Yarn 1, each with its source and
// whether only devDependencies need it (repository-risk.ts). npm 6's and
// Yarn 4's are read too, but not for reviews.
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
  // `mirror`: another host's tarball with an integrity, such as a company's
  // mirror of npm's; `tarball`: one without.
  source: 'registry' | 'mirror' | 'git' | 'tarball' | 'file'
  // Without the URL's credentials.
  from?: string
  // A mirror's counts as npm's package only where npm's integrity is among it.
  // The registry's is kept only with `review`.
  integrity?: string
  // With `review`: Yarn 1's hex sha1 after a tarball's `#`, and pnpm's patch
  // hash and file (pnpm 10's). patchedIn makes the file repository-relative and
  // sets `patchDir`, where a patch named by hash alone (pnpm 11+) is found.
  shasum?: string
  patchHash?: string
  patchPath?: string
  patchDir?: string
  lockfile?: ReviewedLockfile
  // Only importers' devDependencies reach it. Yarn's lockfiles don't say; only
  // the package.json files do (YarnManifests).
  dev?: true
  // `unlocked`: a Stasis build's version no lockfile locks, so unreviewable;
  // `unreached`: one its stasis.config.json doesn't reach (stasis-dependencies.ts).
  unlocked?: true
  unreached?: true
}

// Named as published; a registry tarball's URL is held to its name and version.
type Resolution =
  | { type: 'tarball'; tarball: string | undefined; integrity: string | undefined; sha1?: string | undefined; gitHosted?: boolean }
  | { type: 'git'; repo: string }
  | { type: 'directory' }
interface ReadPackage { name: string; version: string | undefined; resolution: Resolution | undefined; dev?: boolean | undefined; patchHash?: string | undefined
  patchPath?: string | undefined }

// pnpm 9 names patches by an md5, which reviews don't read (isPatchHash).
// Versions go unchecked against ranges: only what is locked is asked for.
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
  // Yarn 1 names an alias (`my-q@npm:q@^1.5.1`) by its own name and resolves no
  // directory (`file:`, `link:`). Only manifests tell dev-only packages; where the
  // reader refuses them (a workspace of no version, say), none is told dev.
  const read = (withManifests: boolean) => parseYarn1Lockfile(text, { checkVersions: false, ...withManifests && manifests && { manifests } }).packages
  let packages
  try { packages = read(true) } catch (error) {
    if (!manifests || !(error instanceof LockfileError)) throw error
    packages = read(false)
  }
  return Object.values(packages)
    .map(pkg => ({ ...pkg, name: /@npm:((?:@[^/@]+\/)?[^/@]+)/u.exec(pkg.patterns[0] ?? '')?.[1] ?? pkg.name, resolution: pkg.resolution ?? { type: 'directory' as const } }))
}

// A yarn.lock of Yarn 2 or later, which only its text tells from Yarn 1's.
export const isYarnBerry = (text: string) => /^__metadata:/mu.test(text)

// npm 6's package-lock.json, told by its text before it's parsed.
export const isNpmLegacy = (text: string) => /"lockfileVersion"\s*:\s*1\s*[,}]/u.test(text)

// A `.yarnrc.yml`'s catalogs, which Yarn 4's `catalog:` ranges need.
export type YarnConfig = { catalog?: Record<string, string>; catalogs?: Record<string, Record<string, string>> }
const strings = (value: unknown): value is Record<string, string> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
  && Object.values(value as object).every(each => typeof each === 'string')
// Null where missing or unparsable; not asked for where a non-empty `files` lacks it.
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

// Each entry once: its descriptors share one object.
function yarn4Packages(text: string, manifests: YarnManifests | null, yarnrc: YarnConfig | null): ReadPackage[] {
  const resolutions = (manifests?.['.'] as { resolutions?: unknown } | undefined)?.resolutions
  const lockfile = parseYarn4Lockfile(text, { checkVersions: false, ...strings(resolutions) && { resolutions }, ...yarnrc })
  const dev = yarn4Dev(lockfile, manifests)
  return [...new Set(Object.values(lockfile.packages))].map(pkg => ({ name: pkg.name, version: pkg.version, resolution: yarnResolution(pkg.source), ...dev.has(pkg) && { dev: true } }))
}

// As the other readers resolve: a patch as what it patches, a `file:` tarball
// as a tarball, any other path as a directory.
function yarnResolution(source: Yarn4Source): Resolution {
  if (source.type === 'npm') return { type: 'tarball', tarball: source.archiveUrl, integrity: undefined }
  if (source.type === 'patch') return yarnResolution(source.inner)
  if (source.type === 'tarball') return { type: 'tarball', tarball: source.url, integrity: undefined }
  if (source.type === 'git') return { type: 'git', repo: source.repo }
  if (source.type === 'file' && /\.(?:tgz|tar\.gz|tar)$/u.test(source.path)) return { type: 'tarball', tarball: `file:${source.path}`, integrity: undefined }
  return { type: 'directory' }
}

// What only the workspaces' devDependencies reach, as only their package.json
// files say; none where one isn't had. A patch reaches what it patches.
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

// @preventive/lockfile holds these hosts' tarballs to a package's name and
// version; a link carries nothing but a hash fragment (Yarn 1's sha1).
const REGISTRY_HOSTS = new Set(['registry.npmjs.org', 'registry.npmjs.com', 'registry.yarnpkg.com'])
const isRegistry = (url: URL) => url.protocol === 'https:' && !url.port && !url.username && !url.password && !url.search
  && REGISTRY_HOSTS.has(url.hostname.replace(/\.+$/u, ''))
// Without credentials, query and fragment.
const shown = (url: URL | null) => url ? { from: `${url.protocol}//${url.host}${url.pathname}` } : {}

// Null for a bundled package (no resolution). A project directory (`file:`,
// copied into node_modules by pnpm and Yarn 1) counts only for reviews: a bundle
// may hold it by its package.json's version (bundle-dependency-reviews.ts).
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
function locked(pkg: ReadPackage, format: LockfileFormat, review: boolean): LockedPackage | null {
  const one = located(pkg, review)
  if (!one || !review) return one
  const sha1 = pkg.resolution?.type === 'tarball' ? pkg.resolution.sha1 : undefined
  return { ...one, ...sha1 ? { shasum: sha1 } : {}, ...pkg.patchHash ? { patchHash: pkg.patchHash, ...pkg.patchPath ? { patchPath: pkg.patchPath } : {} } : {},
    lockfile: format === 'yarn' ? 'yarn1' : format as ReviewedLockfile }
}

// Each once, in lockfile order, `dev` only where dev wherever installed; with
// `review`, ones differing in integrity, shasum or patch kept apart. Throws the
// reader's LockfileError or YamlError for a lockfile it refuses.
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

// By directory from the yarn.lock, `.` its own: only these tell dev-only packages.
export type YarnManifests = Record<string, object>
// Past this, none are read, nor any package told dev.
const MAX_YARN_WORKSPACES = 200

// As Yarn 1's minimatch reads `workspaces` (@preventive/lockfile's glob.js): `**`
// any segments, `*` and `?` within one, none matching a segment starting with `.`.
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

// The package.json beside it plus the workspaces its globs find among `files`,
// outside node_modules. Null where any is missing, not JSON or unreadable.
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

// Repository-relative (`dir` '' is the root); null where it leads outside or names nothing.
export function pathFrom(dir: string, path: string): string | null {
  const parts = dir === '' ? [] : dir.split('/')
  for (const part of path.split('/')) {
    if (part === '..') { if (parts.pop() === undefined) return null }
    else if (part !== '.' && part !== '') parts.push(part)
  }
  return parts.length > 0 ? parts.join('/') : null
}

// Sets `patchDir` and makes `patchPath` repository-relative, dropping one outside it.
export function patchedIn<T extends LockedPackage>(path: string, pkg: T): T {
  if (pkg.patchHash === undefined) return pkg
  const { patchPath, ...rest } = pkg
  const patchDir = path.slice(0, Math.max(path.lastIndexOf('/'), 0))
  const file = patchPath === undefined ? null : pathFrom(patchDir, patchPath)
  return { ...rest, patchDir, ...file === null ? {} : { patchPath: file } } as T
}

// A fixtures or examples directory under a tests one: a test may keep lockfiles
// its readers refuse on purpose.
const FIXTURES_DIR = /^(?:fixture|example)s?$/u, TESTS_DIR = /^_*tests?_*$/u
export function isTestFixture(path: string) {
  const dirs = path.split('/').slice(0, -1)
  const tests = dirs.findIndex(dir => TESTS_DIR.test(dir))
  return tests !== -1 && dirs.slice(tests + 1).some(dir => FIXTURES_DIR.test(dir))
}
