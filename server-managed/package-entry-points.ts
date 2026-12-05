import { Buffer } from 'node:buffer'
import { BundleBuildError, buildableEntry } from './bundle-build.ts'
import { GithubApiError } from './github-errors.ts'
import { normalizeTeamPath } from './repo-path.ts'
import { type ConfigListing, MAX_STASIS_CONFIG_BYTES, configEntries, parseStasisConfig } from './stasis-config.ts'

export const MAX_PACKAGE_BYTES = 256 * 1024
const MAX_ENTRY_POINTS = 100
// The directories a stasis.config.json's patterns are matched in, at most,
// its own among them: past these, a pattern matches none of what is below.
const MAX_PATTERN_LISTINGS = 20

// Declared paths, not a Node resolver: never guess defaults, expand export
// patterns, or execute package code. Keep every suggestion in its package.
export function packageEntryPoints(manifest: unknown, directory: string): string[] {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return []
  const pkg = manifest as { main?: unknown; exports?: unknown; bin?: unknown }
  const paths = new Set<string>()
  const add = (value: unknown) => {
    if (typeof value !== 'string' || value.startsWith('/') || value.endsWith('/') || /[*?]|^[a-z][a-z\d+.-]*:/iu.test(value)) return
    const normalized = normalizeTeamPath(value)
    if (!normalized.ok || !normalized.path || normalized.path === 'package.json') return
    const path = directory ? `${directory}/${normalized.path}` : normalized.path
    if (path.length <= 500 && paths.size < MAX_ENTRY_POINTS) paths.add(path)
  }
  add(pkg.main)
  const pending = [pkg.exports]
  for (let visited = 0; pending.length > 0 && visited < 4096; visited++) {
    const value = pending.pop()
    if (typeof value === 'string') { if (value.startsWith('./')) add(value); continue }
    if (Array.isArray(value)) pending.push(...value.slice(0, 4096 - visited).toReversed())
    else if (value && typeof value === 'object') {
      const entries = Object.entries(value).filter(([key]) => key !== 'types' && !key.startsWith('types@'))
      pending.push(...entries.slice(0, 4096 - visited).toReversed().map(([, target]) => target))
    }
  }
  if (typeof pkg.bin === 'string') add(pkg.bin)
  else if (pkg.bin && typeof pkg.bin === 'object' && !Array.isArray(pkg.bin)) Object.values(pkg.bin).forEach(add)
  return [...paths]
}

type ListingEntry = { name?: unknown; path?: unknown; type?: unknown; sha?: unknown; submodule_git_url?: unknown }
type ListedName = { name: string; directory: boolean; sha: string | null }

const listingEntries = (listing: unknown): ListingEntry[] =>
  Array.isArray(listing) ? listing.filter((entry): entry is ListingEntry => !!entry && typeof entry === 'object') : []
const listedName = (name: unknown, directory: boolean, sha: unknown): ListedName[] =>
  typeof name !== 'string' || !name || name.includes('/') || name === '.' || name === '..' ? []
    : [{ name, directory, sha: typeof sha === 'string' && /^[a-f\d]{40}$/iu.test(sha) ? sha : null }]

// The names of `directory` as its contents list them: each a directory's,
// with its tree, or a file's (a symlink's too). A submodule's are none.
const contentsNames = (listing: unknown, directory: string) => listingEntries(listing).flatMap(entry =>
  entry.path !== (directory ? `${directory}/${String(entry.name)}` : entry.name) || entry.submodule_git_url ? []
    : entry.type === 'dir' || ['file', 'symlink'].includes(entry.type as string) ? listedName(entry.name, entry.type === 'dir', entry.sha) : [])

// The names a tree lists, as contentsNames gives them.
const treeNames = (tree: unknown) => listingEntries(tree).flatMap(entry =>
  entry.type === 'tree' || entry.type === 'blob' ? listedName(entry.path, entry.type === 'tree', entry.sha) : [])

// The directories a stasis.config.json's patterns are matched in: its own from `listing`, each
// below as the tree its parent names, read once, at most MAX_PATTERN_LISTINGS of them. One past
// those, or whose tree can't be read, lists none; with `strict`, it throws instead.
function patternListings(directory: string, listing: unknown, read: (suffix: string) => Promise<unknown>, strict: boolean): (path: string) => Promise<ConfigListing | null> {
  const listed = new Map<string, Promise<ListedName[] | null>>([['', Promise.resolve(contentsNames(listing, directory))]])
  const list = (path: string): Promise<ListedName[] | null> => {
    const known = listed.get(path)
    if (known) return known
    const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
    const name = path.slice(parent ? parent.length + 1 : 0)
    const reading = listed.size >= MAX_PATTERN_LISTINGS ? (strict ? Promise.reject(tooMany()) : Promise.resolve(null)) : list(parent).then(async names => {
      const tree = names?.find(entry => entry.name === name && entry.directory)?.sha
      return tree ? treeNames((await read(`/git/trees/${tree}`) as { tree?: unknown } | null)?.tree) : null
    }).catch((error: unknown) => { if (strict) throw error; return null })
    listed.set(path, reading)
    return reading
  }
  return list
}

// A config whose entries a build can't take whole, for `strict` reads.
const tooMany = () => new BundleBuildError(422, 'too-many-entries')

// The entries a stasis.config.json in `directory` lists, as repository paths a server build
// takes. A pattern's are the files it matches, as `list` lists the directories below the
// file's ('' for its own). Past MAX_ENTRY_POINTS, the first, and none of a pattern not
// expanded here (`**`); with `strict`, either throws instead.
export async function configEntryPoints(text: string, directory: string, list: (path: string) => Promise<ConfigListing | null> = () => Promise.resolve(null),
  strict = false): Promise<string[]> {
  const config = parseStasisConfig(text, directory)
  if (strict && config && config.unexpanded.length > 0) throw new BundleBuildError(422, 'config-patterns')
  const paths: string[] = []
  for (const key of config ? await configEntries(config, list) : []) {
    const path = directory ? `${directory}/${key}` : key
    if (!buildableEntry(path)) continue
    if (paths.length === MAX_ENTRY_POINTS) { if (strict) throw tooMany(); break }
    paths.push(path)
  }
  return paths
}

// Use the immutable blob from the authorized listing, never download_url or a
// resolved symlink target. A malformed or oversized blob is none (null).
async function readBlobText(sha: string, read: (suffix: string) => Promise<unknown>, maxBytes: number): Promise<string | null> {
  const blob = await read(`/git/blobs/${sha}`) as { encoding?: unknown; content?: unknown; size?: unknown }
  if (blob?.encoding !== 'base64' || typeof blob.content !== 'string' || typeof blob.size !== 'number'
    || blob.size < 0 || blob.size > maxBytes || blob.content.length > maxBytes * 2) return null
  const bytes = Buffer.from(blob.content, 'base64')
  return bytes.length !== blob.size || bytes.length > maxBytes ? null : bytes.toString('utf8')
}

// Manifests are optional: suggestions must not prevent browsing. The handler
// still rechecks GitHub and managed access after these optional upstream reads.
export async function readPackageEntryPoints(sha: string, directory: string, read: (suffix: string) => Promise<unknown>): Promise<string[]> {
  try {
    const text = await readBlobText(sha, read, MAX_PACKAGE_BYTES)
    return text === null ? [] : packageEntryPoints(JSON.parse(text), directory)
  } catch {
    return []
  }
}

// A stasis.config.json whose entries Stasis can't tell lists none here; building them reports
// why (config-invalid). Its patterns are matched in `listing`, its directory's contents, and the
// trees below it. With `strict`, for a build, entries it can't tell all of throw (GitHub's
// failure to read them, too-many-entries or config-patterns) rather than listing some or none.
export async function readConfigEntryPoints(sha: string, directory: string, read: (suffix: string) => Promise<unknown>, listing: unknown = [],
  strict = false): Promise<string[]> {
  try {
    const text = await readBlobText(sha, read, MAX_STASIS_CONFIG_BYTES)
    return text === null ? [] : await configEntryPoints(text, directory, patternListings(directory, listing, read, strict), strict)
  } catch (error) {
    if (strict && (error instanceof GithubApiError || error instanceof BundleBuildError)) throw error
    return []
  }
}
