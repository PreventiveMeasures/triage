// Installed from npm, this thread has no type stripping (the bins' hook is theirs
// alone), so all it loads is .js.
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
import { isDirectoryPackage } from '../common/managed/directory-packages.js'
import { auditedKey, auditedModule } from './audited-module.js'
import { bundleBuildDiagnostic } from './bundle-build-diagnostics.js'
import { githubBundleFilename } from './bundle-filename.js'
import { MAX_STASIS_CONFIG_BYTES, STASIS_CONFIG, namesEntry, namesLockfiles, parseStasisConfig } from './stasis-config.js'

// A bundle's JSON before compression, at most: what a build's heap is sized for
// (bundle-build.ts buildHeapLimitMib).
export const MAX_SERIALIZED_BYTES = 512 * 1024 * 1024

const regularFile = entry => entry.type === 'blob' && ['100644', '100755'].includes(entry.mode)
const parentOf = path => posix.dirname(path).replace(/^\.$/u, '')

// Null where the commit has no such directory, as a node_modules package only a
// lockfile's laid-out tree holds. A failed read of one the listing above shows fails.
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

// By its path, or a pattern matching it. One naming it twice Stasis refuses,
// config-invalid.
function namesSelected(config, directory, entry) {
  try {
    return config !== null && namesEntry(config, posix.relative(`/${directory}`, `/${entry}`))
  } catch (error) {
    throw new Error('config-invalid', { cause: error })
  }
}

// The directory of the nearest stasis.config.json at or above each entry naming
// it, null where none does. Stasis builds only the entries one config lists:
// mixed with others, or with another config's, they are config-mixed.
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

// Each directory's listing read once, and each tree downloaded noted (`download`).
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
  // Without `cacheDir` (Vercel), npm downloads are kept in `instanceDir`. This
  // fresh worker inherits no application credentials but the npm tokens (workerEnv).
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
  // Stasis refuses a package manager given beside lockfiles its config names, so
  // Soldeer is named only where the config names none. Stasis detects the rest.
  const { packageManager, ...options } = input.options
  const named = packageManager !== undefined && !namesLockfiles(await configText(project) ?? '{}')
  note('project', { project, configured: configured !== null, ...(named && { packageManager }) })
  // `format` is the one the config names: a stasis.code.br unless tgz.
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
  // Serialized a module at a time, never one string on the heap; a module too
  // large for V8 to hold is too large. A .stasis.tgz's contents are served as this JSON.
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

// npm versions with evidence files (Stasis's audit rule), each once per integrity
// and patch hash (hex sha256, as pnpm names it), with every copy's reached files.
// Directory installs are the repository's own code (isDirectoryPackage). Of a
// bundle's `reason` (consumer → files), each `reason` counts the evidence files
// each consumer reached, as Stasis's audit takes a package's (reasonIndex).
export function lockfileDependencies(lockfile, reason) {
  const consumers = consumersOf(reason), found = new Map()
  const byPath = ([a], [b]) => a < b ? -1 : 1
  for (const [dir, info] of lockfile.modules) {
    const { name, version } = info
    if (dir === '.' || isDirectoryPackage(info) || dependencyEcosystem(dir, info.ecosystem) !== 'npm' || typeof name !== 'string' || !name || typeof version !== 'string' || !version) continue
    const evidence = Object.keys(info.files).filter(file => isEvidenceFile(name, version, file, 'npm'))
    if (evidence.length === 0) continue
    const patch = typeof info.patch?.integrity === 'string' ? integrityHex(info.patch.integrity) : undefined
    const integrity = typeof info.integrity === 'string' ? info.integrity : undefined
    const key = `${name}\0${version}\0${integrity ?? ''}\0${patch ?? ''}`
    // No prototype: a package's file may be named __proto__.
    if (!found.has(key)) found.set(key, { name, version, ...(integrity && { integrity }), ...(patch && { patch }), files: Object.create(null), reached: new Map() })
    const one = found.get(key)
    Object.assign(one.files, info.files)
    for (const file of evidence) for (const consumer of consumers.get(`${dir}/${file}`) ?? []) (one.reached.get(consumer) ?? one.reached.set(consumer, new Set()).get(consumer)).add(file)
  }
  return [...found].toSorted(byPath).map(([, { reached, ...one }]) => ({ ...one, files: Object.fromEntries(Object.entries(one.files).toSorted(byPath)),
    ...(reached.size > 0 && { reason: Object.fromEntries([...reached].toSorted(byPath).map(([consumer, files]) => [consumer, files.size])) }) }))
}

// Of a bundle's `reason` (consumer → files), the consumers of each file.
function consumersOf(reason) {
  const consumers = new Map()
  for (const [consumer, files] of Object.entries(reason ?? {})) for (const file of files) consumers.set(file, [...consumers.get(file) ?? [], consumer])
  return consumers
}

// The versions of other ecosystems than npm's (Cargo's, Composer's, Soldeer's,
// GitHub's) that a lockfile holds, as a bundle's audit asks upstream of them
// (auditedModule: those with an evidence file, of an ecosystem upstream has
// advisories of), each once, with the repository it names where one does and
// how many of its evidence files each consumer reached (`reason`), as
// lockfileDependencies tells npm's. For their advisories alone: npm's are the
// only packages a review or a scan lists.
export function lockfileAdvised(lockfile, reason) {
  const consumers = consumersOf(reason), found = new Map()
  for (const [dir, info] of lockfile.modules) {
    const told = auditedModule(dir, info)
    if (told === null || 'skipped' in told || told.audited.ecosystem === 'npm') continue
    const { ecosystem, name, version, github } = told.audited
    const key = `${auditedKey(told.audited)}\0${version}`
    if (!found.has(key)) found.set(key, { ecosystem, name, version, ...github !== undefined && { github }, reached: new Map() })
    const one = found.get(key)
    for (const file of Object.keys(info.files).filter(each => isEvidenceFile(info.name, info.version, each, ecosystem))) {
      for (const consumer of consumers.get(`${dir}/${file}`) ?? []) (one.reached.get(consumer) ?? one.reached.set(consumer, new Set()).get(consumer)).add(`${dir}/${file}`)
    }
  }
  const byKey = ([a], [b]) => a < b ? -1 : 1
  return [...found].toSorted(byKey).map(([, { reached, ...one }]) => ({ ...one,
    ...(reached.size > 0 && { reason: Object.fromEntries([...reached].toSorted(byKey).map(([consumer, files]) => [consumer, files.size])) }) }))
}

// npm downloads kept for later builds in this serverless instance. Found past
// `budget`, or with under `spare` bytes free (Vercel's disk holds 500 MB), it is
// emptied. Files are written whole or not at all: a mismatch fails the build.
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

// None where a cache directory is set, which Stasis uses itself.
const cacheOf = async (cacheDir, instanceDir) => cacheDir === null ? { cache: instanceDir === null ? false : await instanceCache(instanceDir) } : {}

// The npm versions the entries of the stasis.config.json at `input.config`
// reach (`dependencies`) and the versions of other ecosystems upstream has
// advisories of (`advised`), of the lockfile Stasis builds of them as `stasis
// github-bundle --lockfile-only` does (of a non-JS build, of its bundle), for a
// repository's dependency review and risk scan; none where the commit has no config there.
export async function buildStasisLockfile({ input, github, token, cacheDir = null, instanceDir = null }, client = createClient({ token }), progress = () => {}, note = () => {}) {
  const buildClient = buildClientOf(client, note)
  setCacheDir(cacheDir ?? false)
  progress('build')
  const directory = parentOf(input.config)
  const configText = configReader(input, github, buildClient)
  if (await configText(directory) === null) return { dependencies: [], advised: [] }
  // One Stasis can't tell the entries of is config-invalid before anything is fetched.
  await directoryConfig(configText, directory)
  note('project', { project: directory, configured: true })
  const { bundle, lockfile } = await buildGitHubBundle({ github, sha: input.commit, ...(input.branch !== undefined && { branch: input.branch }), directory: directory || undefined, lockfile: LOCK_FILE, client: buildClient,
    ...await cacheOf(cacheDir, instanceDir) })
  progress('lockfile')
  if (!lockfile) throw new Error('Stasis built no lockfile of these entries')
  return { dependencies: lockfileDependencies(lockfile, bundle.reason), advised: lockfileAdvised(lockfile, bundle.reason) }
}

// Never upstream bodies or paths outside the caller's grants: those stay in the
// diagnostic. A server build sets scope, lock, bundle, format and fs only through
// stasis.config.json, so Stasis's `Invalid <option>` is the config's.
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

// In MiB; rss is the whole process's, the server's included.
const MEMORY_EVERY_MS = 5000
function memoryOf() {
  const { rss, heapUsed, heapTotal, external, arrayBuffers } = process.memoryUsage()
  const mib = bytes => Math.round(bytes / 1024 ** 2)
  return { rssMib: mib(rss), heapUsedMib: mib(heapUsed), heapTotalMib: mib(heapTotal), externalMib: mib(external), arrayBuffersMib: mib(arrayBuffers) }
}

if (parentPort && workerData?.type === 'managed-bundle-build') {
  // Diagnostics go to the parent thread, as worker stdout can be lost on
  // termination; memory too, so the log tells where a worker killed past its heap grew.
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
    if (workerData.lockfileOnly) send(await buildStasisLockfile(workerData, undefined, progress, note))
    else {
      const built = await buildStasisBundle(workerData, undefined, progress, note)
      // Transferred rather than copied where they alone fill their buffer (a
      // small one may share Node's pool, which can't be moved).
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
