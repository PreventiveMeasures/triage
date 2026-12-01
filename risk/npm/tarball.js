// A package's files from its tarball, as it holds them, whatever installs it
// (npm renames a .gitignore .npmignore, pnpm and yarn keep it): gunzipped and
// read as a tar archive by @preventive/archive, which refuses one malformed, a
// name that would climb out of it, an absolute symlink, and a name repeated as another
// entry; each file at the path installers put it (npmTarLayout); a text
// where it is UTF-8 with no NUL, else null. Held to the npm viewer's bounds
// (server-managed/npm-packages.ts readNpmTar).
import { CompressionError, decompress } from '@preventive/archive/compression.js'
import { ArchiveError, unpack } from '@preventive/archive/tar.js'

const MAX_PACKAGE_FILES = 20_000
export const MAX_PACKAGE_BYTES = 64 * 1024 * 1024
// The entries its tar stream may hold, a directory's too, read before any is
// counted as a file, as npm-packages.ts bounds them (MAX_NPM_TAR_ENTRIES).
export const MAX_TAR_ENTRIES = 2 * MAX_PACKAGE_FILES
// What its tar stream may unpack to, its headers and padding beside its
// files, as npm-loads.ts bounds it (MAX_TAR_BYTES).
export const MAX_TAR_BYTES = 96 * 1024 * 1024

// A symlink is read for where it points, never followed, so it may point any number of levels up.
export const NPM_SYMLINKS_ABOVE = Number.MAX_SAFE_INTEGER

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

// Where npm and pnpm install a tar entry's file in its package: its name as
// stored past its first component, whatever that is (`package/`, a release's
// own `ejs-v3.1.10/`, `.` where it was packed from within the package), its
// `.` segments dropped, as each drops one component of the name it reads; a
// file under no directory at that name, as pnpm installs it (npm leaves it
// out, and fails on a tarball of such files alone, its package.json gone).
// '' where no name is left, the package's own place.
export function npmTarPath(storedName) {
  const segments = storedName.split('/')
  return segments.length === 1 ? storedName : segments.slice(1).filter(segment => segment !== '.').join('/')
}

const sameBytes = (a, b) => a.length === b.length && a.every((byte, at) => byte === b[at])
const sameFile = (a, b) => a.link === b.link && a.executable === b.executable && sameBytes(a.bytes, b.bytes)
const encoder = new TextEncoder()

// Two paths macOS or Windows may take as one, as they compare names in
// either case and macOS normalized too, are one under some fold: NFC, lower,
// upper, or lower then upper case, as JavaScript has no full case folding
// (`ß` upper is `SS`, and `ẞ` lower is `ß`), then NFC again.
export const NPM_PATH_FOLDS = [path => path.normalize().toLowerCase().normalize(), path => path.normalize().toUpperCase().normalize(),
  path => path.normalize().toLowerCase().toUpperCase().normalize()]

// Lays `file` at `path` in `tree`, each name a file or a directory's Map, so
// each path is walked once to find a file and a directory at one place, and
// gives the file already there, if any. `tarball-conflict` where it lies past
// a file, or a directory or a file that differs (sameFile) is there.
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

// Every file a tar archive holds, by package path (npmTarPath): `{ bytes }`,
// whether or not an installer installs it, `executable` where its mode has an
// execute bit; a symlink `{ bytes, link }`, its target as stored and that
// target's UTF-8 (Yarn installs it; npm, pnpm and bun skip it). A hard link is the file it names again, as tar has it (npm and pnpm 12 skip it, pnpm 10 and 11
// write it empty); a file at the package's own place (`package/.`) sits at
// its name in the archive. Where the archive's own files conflict, it is
// refused as `tarball-conflict`, rather than read as one installer does: two
// files at one path, unless their bytes are the same (npm and pnpm install the
// last, so a file under another top directory, or at the top, replaces one
// under `package/` there); and a file where another lies within it, as in a
// directory (npm keeps the file, pnpm the directory). Unless `foldPaths` is
// false, as for a repository's directory, so too where paths are one on macOS
// or Windows (NPM_PATH_FOLDS), as `a.js` and `A.js` are; the same file at both is read
// at both. Directories and devices hold no bytes of their own.
// Past `maxFiles` files or `maxBytes` bytes, `package-too-large`.
// `refuse(code)` throws.
export function npmTarLayout(entries, { maxFiles, maxBytes, foldPaths = true }, refuse) {
  const files = new Map()
  // The paths laid out as a tree (laidAt), and again as folded (NPM_PATH_FOLDS).
  const root = new Map()
  const folded = new Map()
  // Each file by its name in the archive, which a hard link names.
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

// The files of a tar archive, by path: their bytes, as installers lay them
// out (npmTarLayout). Past MAX_TAR_ENTRIES it is given up on as
// `package-too-large`, before any more of it is read.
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

// A file's text: UTF-8 with no NUL, else null.
export function npmFileText(bytes) {
  if (bytes.includes(0)) return null
  try { return utf8.decode(bytes) } catch { return null }
}

// A gzipped tarball's tar stream, through @preventive/archive's gzip, given up
// on as `package-too-large` once it unpacks past MAX_TAR_BYTES, before any
// more of it is held.
async function gunzip(gzipped) {
  try {
    return await decompress(gzipped, 'gzip', { limit: MAX_TAR_BYTES })
  } catch (error) {
    if (error instanceof CompressionError && error.limited) throw new Error('package-too-large', { cause: error })
    throw error
  }
}

// Whether a file that isn't text may run as JavaScript all the same, as node
// decodes it as UTF-8 (npm/files.js npmLoadedScripts): only where its first
// character no UTF-8 encodes, or its first NUL, which JavaScript holds only
// in a string, a template, a regular expression or a comment, may sit in
// one, after a quote, a backtick, a slash, a `<` or `-` (an HTML-like
// comment, `<!--`, `-->`) or on a hashbang's line. An image's, a font's or
// WebAssembly's is in its first bytes, before any.
const OPENS = [0x27, 0x22, 0x60, 0x2F, 0x3C, 0x2D]
function npmRunnable(bytes) {
  const start = bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF ? 3 : 0
  if (bytes[start] === 0x23 && bytes[start + 1] === 0x21) return true
  const opens = Math.min(...OPENS.map(byte => bytes.indexOf(byte, start)).filter(at => at !== -1))
  return Number.isFinite(opens) && npmFileText(bytes.subarray(0, opens)) !== null
}

// A file's bytes' digest, as the managed server gives one of a file that
// isn't text (server-managed/npm-packages.ts).
const sha256 = async bytes => `sha256-${btoa(String.fromCodePoint(...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))))}`

// A gzipped tarball's files as a version holds them for risk, as the npm
// viewer holds a version (ui/view/npm-package.js npmPackageDetails), a source
// map listing them (`kind: 'sourcemap'`): `json.sources` their paths, sorted,
// `json.sourcesContent` their texts, `fileSizes` by path, and `npmBinaries`,
// those that aren't text, `{ size, digest, runnable }` by path (npmRunnable),
// a symlink's with its `link`, which compare.js and
// diff.js tell them by.
export async function npmTarballVersion(gzipped) {
  const files = [...npmTarFiles(await gunzip(gzipped))].toSorted(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  const texts = files.map(([, { bytes, link }]) => link === undefined ? npmFileText(bytes) : null)
  const binaries = await Promise.all(files.filter((_, at) => texts[at] === null).map(async ([path, { bytes, link }]) => [path, { size: bytes.length, digest: await sha256(bytes), runnable: link === undefined && npmRunnable(bytes), ...link === undefined ? {} : { link } }]))
  return { kind: 'sourcemap', json: { version: 3, sources: files.map(([path]) => path), sourcesContent: texts }, fileSizes: new Map(files.map(([path, { bytes }]) => [path, bytes.length])), npmBinaries: new Map(binaries) }
}
