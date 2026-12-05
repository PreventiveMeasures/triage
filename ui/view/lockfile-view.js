// The Code tab's View lockfile toggle: a lockfile shown in the lockfile viewer
// in its source's place. Its readers load the first time one is viewed.
import { state } from '#client/index.js'
import { touch } from './server-asks.js'

// Lockfile formats by file name; pnpm's of a git branch and named PEP 751
// ones are matched by pattern below.
const LOCKFILES = new Map([
  ['package-lock.json', 'npm'], ['npm-shrinkwrap.json', 'npm'], ['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'],
  ['Gemfile.lock', 'bundler'], ['gems.locked', 'bundler'], ['Cargo.lock', 'cargo'], ['Podfile.lock', 'cocoapods'],
  ['composer.lock', 'composer'], ['poetry.lock', 'poetry'], ['uv.lock', 'uv'], ['pylock.toml', 'pylock'],
  ['soldeer.lock', 'soldeer'], ['foundry.lock', 'foundry'],
])
export function lockfileFormat(path) {
  const name = path.slice(path.lastIndexOf('/') + 1)
  if (LOCKFILES.has(name)) return LOCKFILES.get(name)
  if (/^pnpm-lock\..+\.yaml$/u.test(name)) return 'pnpm'
  if (/^pylock\.[^.]+\.toml$/u.test(name)) return 'pylock'
  return null
}

// The manifest beside a lockfile its reader takes, where the lockfile alone
// doesn't say what the project asks for.
const MANIFESTS = new Map([['npm', 'package.json'], ['yarn', 'package.json'], ['composer', 'composer.json']])
export const lockfileManifest = format => MANIFESTS.get(format) ?? null
// Yarn 4's .yarnrc.yml, whose catalogs its `catalog:` ranges need.
const CONFIGS = new Map([['yarn', '.yarnrc.yml']])
export const lockfileConfig = format => CONFIGS.get(format) ?? null

// Reads by bundle and path; only a few kept, as a large lockfile's graph is large.
const KEPT_READS = 4
const reads = new Map()

// A lockfile's read while the toggle is on, begun the first time it is
// wanted, `notify` called once it ends. `sources` are the bundle's files,
// where a lockfile finds its manifest and config.
export function viewedLockfile(details, path, content, sources, notify) {
  if (!state.bundleSourceLockfile) return null
  const format = lockfileFormat(path)
  if (format === null) return null
  const key = `${details.integrity}\0${path}`
  const read = touch(reads, key, KEPT_READS, () => true, () => ({ status: 'loading' }))
  if (read.status === 'loading' && !read.started) {
    read.started = true
    const beside = name => name === null ? undefined : sources.get(`${path.slice(0, path.lastIndexOf('/') + 1)}${name}`)
    const manifest = beside(lockfileManifest(format)), yarnrc = beside(lockfileConfig(format))
    import('./lockfile-read.js')
      .then(({ readLockfile }) => readLockfile(format, content, { manifest, yarnrc }))
      .then(lockfile => Object.assign(read, { status: 'ready', lockfile: { id: key, ...lockfile } }))
      .catch(err => Object.assign(read, { status: 'error', message: err instanceof Error ? err.message : String(err) }))
      .finally(notify)
  }
  return read
}

// Failed reads are retried on the next toggle: the reader's chunk may not have loaded.
export function toggleLockfileView() {
  state.bundleSourceLockfile = !state.bundleSourceLockfile
  for (const [key, read] of reads) if (read.status === 'error') reads.delete(key)
}

export const lockfileTooltip = read => read?.status === 'loading' ? 'Reading the lockfile…'
  : read?.status === 'error' ? `Couldn't read the lockfile: ${read.message}` : 'View lockfile'
