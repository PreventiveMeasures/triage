// A package's files from its tarball, as it holds them (npm renames a
// .gitignore, pnpm and yarn don't), at the paths installers use, within the
// npm viewer's bounds (server-managed/npm-packages.ts readNpmTar).
import { CompressionError, decompress } from '@preventive/archive/compression.js'
import { ArchiveError, unpack } from '@preventive/archive/tar.js'

const MAX_PACKAGE_FILES = 20_000
export const MAX_PACKAGE_BYTES = 64 * 1024 * 1024
// Directories included, as npm-packages.ts bounds them (MAX_NPM_TAR_ENTRIES).
export const MAX_TAR_ENTRIES = 2 * MAX_PACKAGE_FILES
// Headers and padding included, as npm-loads.ts bounds it.
export const MAX_TAR_BYTES = 96 * 1024 * 1024

// A symlink is read for where it points, never followed, so it may point any number of levels up.
export const NPM_SYMLINKS_ABOVE = Number.MAX_SAFE_INTEGER

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

// Where npm and pnpm install an entry: past its first component, whatever it
// is (`package/`, `ejs-v3.1.10/`, `.`), `.` segments dropped; a top-level file
// stays as named, as pnpm installs it. '' for the package's own place.
export function npmTarPath(storedName) {
  const segments = storedName.split('/')
  return segments.length === 1 ? storedName : segments.slice(1).filter(segment => segment !== '.').join('/')
}

const sameBytes = (a, b) => a.length === b.length && a.every((byte, at) => byte === b[at])
const sameFile = (a, b) => a.link === b.link && a.executable === b.executable && sameBytes(a.bytes, b.bytes)
const encoder = new TextEncoder()

// Paths macOS or Windows may take as one are equal under some fold; three,
// as JavaScript has no full case folding (`ß` upper is `SS`).
export const NPM_PATH_FOLDS = [path => path.normalize().toLowerCase().normalize(), path => path.normalize().toUpperCase().normalize(),
  path => path.normalize().toLowerCase().toUpperCase().normalize()]

// Lays `file` at `path` in a tree of Maps and returns any file already there;
// `tarball-conflict` past a file, or onto a directory or a different file.
function laidAt(tree, path, file, refuse) {
  const segments = path.split('/')
  let at = tree
  for (let i = 0; i < segments.length - 1; i++) {
    let next = at.get(segments[i])
    if (next === undefined) at.set(segments[i], next = new Map())
    else if (!(next instanceof Map)) refuse('tarball-conflict')
    at = next
  }
  const seen = at.get(segments.at(-1))
  if (seen === undefined) at.set(segments.at(-1), file)
  else if (seen instanceof Map || seen !== file && !sameFile(seen, file)) refuse('tarball-conflict')
  return seen
}

// Every file by package path: `{ bytes, executable? }`, a symlink `{ bytes,
// link }` (only Yarn installs those), a hard link the file it names again.
// Conflicts installers resolve differently are refused as `tarball-conflict`:
// differing files at one path, a file inside a file, and (unless `foldPaths`
// is false) paths one on macOS or Windows. `refuse(code)` throws.
export function npmTarLayout(entries, { maxFiles, maxBytes, foldPaths = true }, refuse) {
  const files = new Map()
  const root = new Map()
  const folded = new Map()
  // By archive name, for hard links.
  const named = new Map()
  let total = 0
  for (const { name, storedName, type, data, linkname, mode } of entries) {
    const file = type === 'hardlink' ? named.get(linkname) : type === 'file' || type === 'contiguous-file' ? { bytes: data, ...mode & 0o111 ? { executable: true } : {} }
      : type === 'symlink' ? { bytes: encoder.encode(linkname), link: linkname } : undefined
    if (file === undefined) continue
    named.set(name, file)
    const path = npmTarPath(storedName) || name
    if (laidAt(root, path, file, refuse) !== undefined) continue
    if (foldPaths) for (const fold of NPM_PATH_FOLDS) laidAt(folded, fold(path), file, refuse)
    files.set(path, file)
    total += file.bytes.length
    if (files.size > maxFiles || total > maxBytes) refuse('package-too-large')
  }
  return files
}

function npmTarFiles(tar) {
  let entries
  try {
    entries = unpack(tar, { maxEntries: MAX_TAR_ENTRIES, symlinksAbove: NPM_SYMLINKS_ABOVE })
  } catch (error) {
    if (error instanceof ArchiveError && error.limited) throw new Error('package-too-large', { cause: error })
    throw error
  }
  return npmTarLayout(entries, { maxFiles: MAX_PACKAGE_FILES, maxBytes: MAX_PACKAGE_BYTES }, code => { throw new Error(code) })
}

export function npmFileText(bytes) {
  if (bytes.includes(0)) return null
  try { return utf8.decode(bytes) } catch { return null }
}

async function gunzip(gzipped) {
  try {
    return await decompress(gzipped, 'gzip', { limit: MAX_TAR_BYTES })
  } catch (error) {
    if (error instanceof CompressionError && error.limited) throw new Error('package-too-large', { cause: error })
    throw error
  }
}

// Whether a non-text file could still parse as JavaScript: its first bad byte
// must come after something opening a string, regex or comment (`'"\x60/<-`),
// or a hashbang. Images, fonts and WebAssembly fail in their first bytes.
const OPENS = [0x27, 0x22, 0x60, 0x2F, 0x3C, 0x2D]
function npmRunnable(bytes) {
  const start = bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF ? 3 : 0
  if (bytes[start] === 0x23 && bytes[start + 1] === 0x21) return true
  const opens = Math.min(...OPENS.map(byte => bytes.indexOf(byte, start)).filter(at => at !== -1))
  return Number.isFinite(opens) && npmFileText(bytes.subarray(0, opens)) !== null
}

// As server-managed/npm-packages.ts digests a non-text file.
const sha256 = async bytes => `sha256-${btoa(String.fromCodePoint(...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))))}`

// A version as the npm viewer holds one (ui/view/npm-package.js): a source map
// listing its sorted files, `fileSizes`, and `npmBinaries` for non-text files.
export async function npmTarballVersion(gzipped) {
  const files = [...npmTarFiles(await gunzip(gzipped))].toSorted(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  const texts = files.map(([, { bytes, link }]) => link === undefined ? npmFileText(bytes) : null)
  const binaries = await Promise.all(files.filter((_, at) => texts[at] === null).map(async ([path, { bytes, link }]) => [path, { size: bytes.length, digest: await sha256(bytes), runnable: link === undefined && npmRunnable(bytes), ...link === undefined ? {} : { link } }]))
  return { kind: 'sourcemap', json: { version: 3, sources: files.map(([path]) => path), sourcesContent: texts }, fileSizes: new Map(files.map(([path, { bytes }]) => [path, bytes.length])), npmBinaries: new Map(binaries) }
}
