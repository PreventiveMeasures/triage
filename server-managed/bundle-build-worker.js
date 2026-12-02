import { parentPort, workerData } from 'node:worker_threads'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, stat, statfs, writeFile } from 'node:fs/promises'
import { join, posix } from 'node:path'
import { brotliCompressSync } from 'node:zlib'
import { isEvidenceFile } from '@exodus/stasis/audit-corrections'
import { buildGitHubBundle, bundleFileBytes, setCacheDir } from '@exodus/stasis/vfs-bundle'
import { brotliOptions } from '@exodus/stasis-core/brotli'
import { LOCK_FILE, dependencyEcosystem, integrityHex } from '@exodus/stasis-core/util'
import { HttpError, createClient } from '@preventive/upstream/github.js'
import { githubBundleFilename } from './bundle-build.ts'
import { isDirectoryPackage } from '../common/managed/directory-packages.ts'
import { bundleBuildDiagnostic } from './bundle-build-diagnostics.js'
import { MAX_STASIS_CONFIG_BYTES, STASIS_CONFIG, namesEntry, namesLockfiles, parseStasisConfig } from './stasis-config.ts'

// A bundle's JSON, before compression, at most: a project producing it is
// what a build's heap is sized for (bundle-build.ts buildHeapLimitMib).
export const MAX_SERIALIZED_BYTES = 512 * 1024 * 1024

const regularFile = entry => entry.type === 'blob' && ['100644', '100755'].includes(entry.mode)
const parentOf = path => posix.dirname(path).replace(/^\.$/u, '')

// The listing of `directory` at the commit, null where the commit has no
// directory there: one only the tree a lockfile lays out holds, as a package in
// node_modules a stasis.config.json lists entries of. A read that fails of one
// it has, as the listing above it tells, fails.
async function directoryListing(input, github, client, directory) {
  try {
    return await client.listRepoDir({ repo: github, sha: input.commit, directory: directory || undefined })
  } catch (error) {
    const above = directory ? await directoryListing(input, github, client, parentOf(directory)) : undefined
    if (above === null || above?.some(entry => entry.path === posix.basename(directory) && entry.type === 'tree') === false) return null
    throw error
  }
}

// The text of the stasis.config.json in a directory, null where there is none,
// each read once a build.
function configReader(input, github, client) {
  const read = new Map()
  const configText = async directory => {
    const listing = await directoryListing(input, github, client, directory)
    if (!listing?.some(entry => entry.path === STASIS_CONFIG && regularFile(entry))) return null
    return await client.getRepoFile({ repo: github, path: posix.join(directory, STASIS_CONFIG), ref: input.commit })
  }
  return directory => {
    if (!read.has(directory)) read.set(directory, configText(directory))
    return read.get(directory)
  }
}

// The entries the stasis.config.json in `directory` names (parseStasisConfig's),
// null where it has none. One whose entries Stasis can't tell is config-invalid.
async function directoryConfig(configText, directory) {
  const text = await configText(directory)
  if (text === null) return null
  const path = posix.join(directory, STASIS_CONFIG)
  try {
    if (Buffer.byteLength(text) > MAX_STASIS_CONFIG_BYTES) throw new Error(`${path} is larger than ${MAX_STASIS_CONFIG_BYTES} bytes`)
    return parseStasisConfig(text, directory)
  } catch (error) {
    throw new Error('config-invalid', { cause: error })
  }
}

// Whether the stasis.config.json in `directory`, whose entries are `config`,
// names `entry`: by its path, or by a pattern matching it. One naming it twice
// Stasis refuses, config-invalid.
function namesSelected(config, directory, entry) {
  try {
    return config !== null && namesEntry(config, posix.relative(`/${directory}`, `/${entry}`))
  } catch (error) {
    throw new Error('config-invalid', { cause: error })
  }
}

// The directory of the stasis.config.json listing the selected entries: for
// each entry, the nearest one at or above it whose `entries` names it. null
// where none lists any. Stasis reads the one in the directory it builds from
// alone, and builds the entries it lists alone: with others, or with another
// file's, they are config-mixed.
async function listingConfig(input, configText) {
  const found = await Promise.all(input.entries.map(async entry => {
    for (let directory = parentOf(entry); ; directory = parentOf(directory)) {
      if (namesSelected(await directoryConfig(configText, directory), directory, entry)) return { entry, directory }
      if (!directory) return { entry, directory: null }
    }
  }))
  const listed = found.find(at => at.directory !== null)
  if (!listed) return null
  const other = found.find(at => at.directory !== listed.directory)
  if (other) {
    const where = at => at.directory === null ? 'none' : posix.join(at.directory, STASIS_CONFIG)
    throw new Error('config-mixed', { cause: new Error(`${listed.entry} is listed in ${where(listed)}, ${other.entry} in ${where(other)}`) })
  }
  return listed.directory
}

async function projectDirectory(input, github, client) {
  // Input validation permits either JS/TS entries or Solidity entries, never a mix.
  const manifests = input.entries[0].endsWith('.sol') ? ['foundry.toml', 'soldeer.toml', 'soldeer.lock'] : ['package.json']
  if (!input.directory) return ''
  for (let directory = input.directory; ; directory = parentOf(directory)) {
    const entries = await directoryListing(input, github, client, directory)
    if (entries?.some(entry => manifests.includes(entry.path) && regularFile(entry))) return directory
    if (!directory) return input.directory
  }
}

// The name Stasis read from the package.json in the project directory we
// provide, where its module holds bundled files. JS builds only: a Solidity
// build records `solidity-bundle` for a package.json without name and version.
async function packageName(input, github, project, bundle, client) {
  if (!project || input.entries[0].endsWith('.sol')) return null
  const entries = await client.listRepoDir({ repo: github, sha: input.commit, directory: project })
  if (!entries.some(entry => entry.path === 'package.json' && regularFile(entry))) return null
  const name = bundle.modules.get(posix.relative(bundle.repo?.directory ?? '', project) || '.')?.name
  return typeof name === 'string' ? name : null
}

// `client` as a build reads the repo with it: each directory's listing read
// once, and each tree it downloads of the repo noted (`download`), the whole
// repo's or a directory's, and its bytes.
function buildClientOf(client, note) {
  // Reuse these immutable listings when Stasis discovers the lockfile root.
  const listings = new Map()
  const downloaded = (tree, read) => async options => {
    const bytes = await read(options)
    note('download', { tree, bytes: bytes.length })
    return bytes
  }
  return { ...client, listRepoDir(options) {
    const key = JSON.stringify([options.repo, options.sha, options.directory ?? ''])
    if (!listings.has(key)) listings.set(key, client.listRepoDir(options))
    return listings.get(key)
  }, getRepoTarball: downloaded('repo', options => client.getRepoTarball(options)),
  getRepoTreeTarball: downloaded('directory', options => client.getRepoTreeTarball(options)) }
}

// `note` is told what the build log keeps of a build beside its stages: the
// directory Stasis builds from (`project`), and each tree it downloads of the
// repo (`download`, buildClientOf).
export async function buildStasisBundle({ input, github, token, maxBytes, scopes, cacheDir = null, instanceDir = null }, client = createClient({ token }), progress = () => {}, note = () => {}) {
  const allowed = path => scopes.some(scope => !scope || path === scope || path.startsWith(scope + '/'))
  const buildClient = buildClientOf(client, note)
  // Upstream's disk cache keeps the npm tarballs and version documents, and
  // the repo's tree, in `cacheDir`; without one (Vercel), what it downloads
  // of npm is kept in `instanceDir` (cacheOf), where one is given. This fresh
  // worker inherits no application credentials but the npm tokens (workerEnv).
  setCacheDir(cacheDir ?? false)
  progress('build')
  // Entries stasis.config.json lists are built from its directory, where
  // Stasis builds each with its options there, taking no conditions; others,
  // from their project with the conditions chosen.
  const configText = configReader(input, github, buildClient)
  const configured = await listingConfig(input, configText)
  if (configured !== null && input.conditions !== null) throw new Error('config-conditions')
  if (configured === null && input.conditions === null && !input.entries[0].endsWith('.sol')) throw new Error('bad-conditions')
  const project = configured ?? await projectDirectory(input, github, buildClient)
  if (!allowed(project)) throw new Error('build-scope')
  // Stasis lays out the lockfiles the stasis.config.json it builds from names,
  // refusing a package manager given beside them: Soldeer is named only for a
  // Solidity build of a project whose config names none. Stasis detects the
  // rest itself: TypeScript, and the Prisma Clients the entries reach, as the
  // config's generatePrisma leaves it.
  const { packageManager, ...options } = input.options
  const named = packageManager !== undefined && !namesLockfiles(await configText(project) ?? '{}')
  note('project', { project, configured: configured !== null, ...(named && { packageManager }) })
  // The branch the commit was picked by, where it was, Stasis asks first of
  // whether the commit is the repo's own (bundle-build.ts). It tells the
  // format `stasis github-bundle` writes the bundle in, by the
  // stasis.config.json it builds from: a stasis.code.br but where that names
  // tgz, a .stasis.tgz.
  const { bundle, format } = await buildGitHubBundle({
    github, sha: input.commit, ...(input.branch !== undefined && { branch: input.branch }), directory: project || undefined,
    entries: input.entries.map(entry => posix.relative(project || '.', entry)),
    ...options, ...(named && { packageManager }), client: buildClient, ...await cacheOf(cacheDir, instanceDir),
  })
  const directory = bundle.repo?.directory ?? ''
  progress('scope')
  // Imports outside the selected package may widen the root. Never publish it under a
  // narrower team grant: the storage location must cover the actual bundle.
  if (!allowed(directory)) throw new Error('build-scope')
  progress('serialize')
  // Its JSON as bytes, a module at a time, never one string on the heap; a
  // module too large for V8 to hold as one is too large too. A .stasis.tgz's
  // too: its contents are served as this JSON (bundle-cache.ts).
  let serialized
  try { serialized = bundle.serializedBytes() } catch (error) {
    // A failure's code, as buildErrorCode reads it, not a value of the wrong type.
    // oxlint-disable-next-line unicorn/prefer-type-error
    if (error instanceof RangeError) throw new Error('too-large', { cause: error })
    throw error
  }
  if (serialized.length > MAX_SERIALIZED_BYTES) throw new Error('too-large')
  progress('compress')
  // As Stasis writes the bundle's file in its format (bundleFileBytes).
  const bytes = format === 'tgz' ? await bundleFileBytes(bundle, format) : brotliCompressSync(serialized, brotliOptions())
  if (bytes.length > maxBytes) throw new Error('too-large')
  const name = await packageName(input, github, project, bundle, buildClient)
  return { bytes, directory, filename: githubBundleFilename(github, project, input.commit, name, format) }
}

// The npm package versions a Stasis lockfile holds code of (an evidence
// file, by Stasis's audit rule), each once as it was installed: with its
// tarball's integrity and, patched, pnpm's hash of its patch (a sha256 in
// hex, as pnpm's lockfile names it), where the lockfile attests them; and
// the `files` of it the build reaches, by their paths in the package, each
// with the integrity the lockfile gives it, those of every copy installed
// together. One installed from a directory, the repository's own code, is
// none of them; one whose record tells it malformed fails the build
// (isDirectoryPackage).
export function lockfileDependencies(lockfile) {
  const found = new Map()
  const byPath = ([a], [b]) => a < b ? -1 : 1
  for (const [dir, info] of lockfile.modules) {
    const { name, version } = info
    if (dir === '.' || isDirectoryPackage(info) || dependencyEcosystem(dir, info.ecosystem) !== 'npm' || typeof name !== 'string' || !name || typeof version !== 'string' || !version) continue
    if (!Object.keys(info.files).some(file => isEvidenceFile(name, version, file, 'npm'))) continue
    const patch = typeof info.patch?.integrity === 'string' ? integrityHex(info.patch.integrity) : undefined
    const integrity = typeof info.integrity === 'string' ? info.integrity : undefined
    const key = `${name}\0${version}\0${integrity ?? ''}\0${patch ?? ''}`
    // No prototype: a package's file may be named __proto__.
    if (!found.has(key)) found.set(key, { name, version, ...(integrity && { integrity }), ...(patch && { patch }), files: Object.create(null) })
    Object.assign(found.get(key).files, info.files)
  }
  return [...found].toSorted(byPath).map(([, one]) => ({ ...one, files: Object.fromEntries(Object.entries(one.files).toSorted(byPath)) }))
}

// The npm tarballs and version documents a build downloads, kept as files in
// `dir` for the builds after it in this instance, where no cache directory
// is set (serverless, whose temporary directory lasts as long as its
// instance): a store Stasis reads and writes in place of its cache, so a
// bundle's build, a pull request's head and merge base, and the commits
// after them download each version once. As much as `budget` bytes: found
// past it, or with less than `spare` bytes left on its disk (Vercel's holds
// 500 MB), the directory is emptied, and nothing is written past it. A file
// is written whole or not at all, as what is read is held to its integrity,
// a mismatch failing the build; one a stopped build left half-written is
// removed.
const INSTANCE_KEPT = new Set(['npm/tarballs', 'npm/versions'])
const INSTANCE_BUDGET = 512 * 1024 * 1024
const INSTANCE_SPARE = 64 * 1024 * 1024
export async function instanceCache(dir, budget = INSTANCE_BUDGET, spare = INSTANCE_SPARE) {
  let used = 0, written = 0
  for (const name of await readdir(dir).catch(() => [])) {
    if (name.endsWith('.tmp')) await rm(join(dir, name), { force: true }).catch(() => {})
    else used += (await stat(join(dir, name)).catch(() => null))?.size ?? 0
  }
  const free = await statfs(dir).then(disk => disk.bavail * disk.bsize, () => Infinity)
  if (used > budget || (used > 0 && free < spare)) {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
    used = 0
  }
  await mkdir(dir, { recursive: true }).catch(() => {})
  const pathOf = (kind, name) => join(dir, createHash('sha256').update(`${kind}\0${name}`).digest('hex'))
  return {
    async read(kind, name) {
      const bytes = INSTANCE_KEPT.has(kind) ? await readFile(pathOf(kind, name)).catch(() => null) : null
      if (bytes === null || kind === 'npm/tarballs') return bytes
      try { return JSON.parse(bytes.toString()) } catch { return null }
    },
    async write(kind, name, value) {
      if (!INSTANCE_KEPT.has(kind)) return
      const bytes = value instanceof Uint8Array ? value : Buffer.from(JSON.stringify(value))
      if (used + bytes.length > budget) return
      used += bytes.length
      const path = pathOf(kind, name), tmp = `${path}.${++written}.tmp`
      await writeFile(tmp, bytes).then(() => rename(tmp, path)).catch(() => rm(tmp, { force: true }).catch(() => {}))
    },
  }
}

// Stasis's `cache` option for a build: none with a cache directory set,
// which it reads and writes; else the instance's own (instanceCache), where
// it has a directory, and nothing kept where it has none.
const cacheOf = async (cacheDir, instanceDir) => cacheDir === null ? { cache: instanceDir === null ? false : await instanceCache(instanceDir) } : {}

// What the stasis.config.json at `input.config` has Stasis reach at
// `input.commit`, for the repository's dependency review
// (stasis-dependencies.ts): the npm versions of the lockfile it builds in
// its directory, as `stasis github-bundle --lockfile-only` does, no bundle
// serialized; none of a commit with no file there.
export async function buildStasisLockfile({ input, github, token, cacheDir = null, instanceDir = null }, client = createClient({ token }), progress = () => {}, note = () => {}) {
  const buildClient = buildClientOf(client, note)
  setCacheDir(cacheDir ?? false)
  progress('build')
  const directory = parentOf(input.config)
  const configText = configReader(input, github, buildClient)
  if (await configText(directory) === null) return []
  // One Stasis can't tell the entries of is config-invalid before anything is fetched.
  await directoryConfig(configText, directory)
  note('project', { project: directory, configured: true })
  const { lockfile } = await buildGitHubBundle({ github, sha: input.commit, ...(input.branch !== undefined && { branch: input.branch }), directory: directory || undefined, lockfile: LOCK_FILE, client: buildClient,
    ...await cacheOf(cacheDir, instanceDir) })
  progress('lockfile')
  if (!lockfile) throw new Error('Stasis built no lockfile of these entries')
  return lockfileDependencies(lockfile)
}

// The code a failed build answers with. Never upstream bodies or paths outside
// the caller's grants: those stay in the diagnostic. A missing or ambiguous
// lockfile, or the named one missing, is the lockfile's. Stasis refuses a
// stasis.config.json entry setting an option that runs a program, whatever
// is given (nothing of the repo runs); a bundle holding a path or package its
// allowedPaths, disallowedPaths, allowedModules or disallowedModules refuses,
// or its excludeModules excludes (an entry in such a package among them), the
// config's or an entry's, is the policy's, as is one broken at load by
// imports excludeModules excludes alone; one it can't read, build with
// its options, or lay out the lockfiles it names of, is the config's, as is
// one whose scope, lock, bundle, format or fs Stasis's config refuses (its
// `Invalid <option>: <value>`, naming no file: a server build sets none of
// them but by its stasis.config.json). A build
// the repository's stasis.lock.json disagrees with, or that its lock mode
// holds to one that isn't there, is the stasis.lock.json's. A commit Stasis
// finds in the history of none of the repo's branches or tags (a fork's,
// which GitHub serves through the repo's name too), or can't tell of past its
// branches compared, isn't the repo's own.
export function buildErrorCode(error, message) {
  if (['build-scope', 'too-large', 'bad-conditions', 'config-invalid', 'config-mixed', 'config-conditions'].includes(message)) return message
  if (error instanceof HttpError) return error.status === 429 ? 'github-rate-limited' : 'github-build-failed'
  if (/, which runs .+, and nothing of the project runs here$/u.test(message)) return 'config-runs-code'
  if (message.endsWith(': bundle either the entries it names or others, not both')) return 'config-mixed'
  if (/\bstasis\.config\.json(?:: entries .*?)?: (?:(?:allowed|disallowed)(?:Paths|Modules) (?:refuses|does not allow|allows none of)|excludeModules excludes) /u.test(message)) return 'config-policy'
  if (brokenByExclusion(message)) return 'config-policy'
  if (/\bstasis\.config\.json(?: is not valid JSON|: |'s lockfiles )|^Invalid (?:scope|lock|bundle|format|fs): /u.test(message)) return 'config-invalid'
  if (/\bstasis\.lock\.json(?::| isn't there,| \(lock = )/u.test(message)) return 'stasis-lock'
  if (/ is in the history of no branch or tag of | is at no tag or branch head of .+ nor in its default branch's history/u.test(message)) return 'commit-not-own'
  return /no packageManager given|lockfile installs|no (?:pnpm-lock\.yaml|yarn\.lock|package-lock\.json|soldeer\.lock) found in /u.test(message) ? 'build-lockfile' : 'build-failed'
}

// Whether Stasis finds a JS bundle broken at load by what excludeModules
// leaves out alone: each of what it lists (ten at most, none cut short past
// them) an import unresolved for that reason, which it gives first.
function brokenByExclusion(message) {
  const [head, ...lines] = message.split('\n')
  return /JS bundle would be broken at load time(?: \(.*\))?:$/u.test(head) && lines.length > 0
    && lines.every(line => /^ {2}unresolved .* \(excluded by excludeModules[;)]/u.test(line))
}

// The status a failed build answers with, by its code: 422 for any other.
const FAILED_STATUS = new Map([['too-large', 413], ['build-scope', 403], ['bad-conditions', 400]])

// The worker's memory as the build log keeps it, in MiB: the process's
// resident set (the server's with it), and this worker's own heap, used (what
// is garbage not yet collected among it) and held, what is bound to its
// objects outside it, and its ArrayBuffers.
const MEMORY_EVERY_MS = 5000
function memoryOf() {
  const { rss, heapUsed, heapTotal, external, arrayBuffers } = process.memoryUsage()
  const mib = bytes => Math.round(bytes / 1024 ** 2)
  return { rssMib: mib(rss), heapUsedMib: mib(heapUsed), heapTotalMib: mib(heapTotal), externalMib: mib(external), arrayBuffersMib: mib(arrayBuffers) }
}

if (parentPort && workerData?.type === 'managed-bundle-build') {
  // Send diagnostics to the request's parent thread, which writes them before
  // returning the HTTP response. Worker stdout can be lost on termination.
  // Its memory too, at each stage and every MEMORY_EVERY_MS, so that the log
  // tells where it grew of a worker terminated past its heap.
  const send = (message, transfer = []) => {
    // Node worker messages have no browser target origin.
    // oxlint-disable-next-line unicorn/require-post-message-target-origin
    parentPort.postMessage(message, transfer)
  }
  const reporting = setInterval(() => send({ type: 'memory', memory: memoryOf() }), MEMORY_EVERY_MS)
  reporting.unref()
  const progress = stage => send({ type: 'progress', stage, memory: memoryOf() })
  const note = (event, details) => send({ type: 'note', event, details })
  try {
    // A lockfile's dependencies in place of a bundle, where they are asked for (`lockfileOnly`).
    if (workerData.lockfileOnly) send({ dependencies: await buildStasisLockfile(workerData, undefined, progress, note) })
    else {
      const built = await buildStasisBundle(workerData, undefined, progress, note)
      // The bytes handed over rather than copied, where they alone fill their
      // buffer (a small one may share Node's pool, which can't be moved).
      const { bytes } = built
      send(built, bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? [bytes.buffer] : [])
    }
  } catch (error) {
    const diagnostic = bundleBuildDiagnostic(error, workerData.token)
    const code = buildErrorCode(error, diagnostic.message)
    send({ error: code, status: FAILED_STATUS.get(code) ?? 422, diagnostic, memory: memoryOf() })
  } finally {
    clearInterval(reporting)
  }
}
