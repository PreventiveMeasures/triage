// Shared helper: given a parsed bundle `details`, return a
// Map<file, content-string> of its source files. Stasis bundles
// expose sources via `@exodus/stasis-core`'s `Bundle.sources` getter
// (flat Map<projectRelPath, content> from `.modules`); sourcemaps list
// their files as bundle-sourcemap.js reads them. Sourcemap sources whose
// `sourcesContent[i]` was omitted are skipped.
//
// What a stasis bundle records is not all source: `Bundle.formats`
// marks each entry, and three of those formats are files only in the
// sense that they occupy a path. `Bundle.sources` hands back the raw
// stored content for every one of them, so the format is what has to
// be asked — the content's JS type cannot tell them apart:
//
//   directory        a readdir capture, content `["a.js","b.js"]`
//   resource:base64  an image or font, content its base64 text
//   resource         raw bytes, the one case not a string already
//
// A directory capture is the one that does real damage, because it
// claims a path a directory also occupies: hand it to the terminal
// and `ls` lists the name twice and stops listing what is under it.
// The base64 resources are quieter but equally wrong — a PNG read as
// a wall of text, counted toward the language shares that
// render-bundle.js says resources are kept out of.
//
// Own module so `render-bundle.js` (Code tab, finding tree, graph
// data) and `terminal-attach.js` (in-shell FS) read one definition —
// a new bundle kind or field handled here is visible to both.

import { Bundle } from '@exodus/stasis-core/bundle'
import { bundleCommitHash } from './bundle-commit.js'
import { sourcemapEntries } from './bundle-sourcemap.js'
import { utf8ByteLength } from './utf8.js'

const sourcesCache = new WeakMap()
const filesCache = new WeakMap()
const sizesCache = new WeakMap()
const sourceSizesCache = new WeakMap()
const kindsCache = new WeakMap()
const unsizedCache = new WeakMap()

export function bundleSourcesAsMap(details) {
  if (details?.metadataOnly) return new Map()
  const key = details?.bundle ?? details?.json
  if (key && sourcesCache.has(key)) return sourcesCache.get(key)
  const result = new Map()
  if (!details) return result
  if (details.kind === 'stasis') {
    if (!details.bundle) return result
    const formats = details.bundle.formats
    for (const [file, content] of details.bundle.sources) {
      if (typeof content !== 'string') continue
      // `isResourceFormat` is the package's own list, so a format it
      // adds later is excluded here without this needing to know. A v0
      // bundle records no formats at all: `get` returns undefined,
      // which is not a resource format, and every entry is kept as
      // before.
      if (Bundle.isResourceFormat(formats?.get(file))) continue
      result.set(file, content)
    }
  } else if (details.kind === 'sourcemap') {
    for (const [path, content] of sourcemapEntries(details)) {
      if (typeof content === 'string') result.set(path, content)
    }
  }
  if (key) sourcesCache.set(key, result)
  return result
}

// A source's lines as the viewer numbers them: one more than its newlines.
export function bundleSourceLines(content) {
  let lines = 1
  for (let at = content.indexOf('\n'); at !== -1; at = content.indexOf('\n', at + 1)) lines++
  return lines
}

// A bundle's sources in path order, and each one's number in it from 1: how a
// managed Code link names a file. The content hash that names a bundle fixes
// its sources, so the numbers stay put.
const sourceOrders = new WeakMap()
export function bundleSourceOrder(sources) {
  let order = sourceOrders.get(sources)
  if (!order) {
    const paths = [...sources.keys()].toSorted()
    order = { paths, numbers: new Map(paths.map((path, index) => [path, index + 1])) }
    sourceOrders.set(sources, order)
  }
  return order
}

// Every file the bundle carries, for a reader that wants the filesystem
// rather than the source: what `bundleSourcesAsMap` returns, plus the
// resources it leaves out, each in the form that is true to it.
//
// The two resource formats are not two encodings of the same thing.
// Stasis picks between them by whether the bytes are valid UTF-8:
// `resource` is that text, stored verbatim, so it stays a string and a
// reader sees the SVG or the licence file it is. `resource:base64` is
// the other case — bytes no string spells — and it is handed over
// still spelt that way, as `{ format: 'base64', data }`. The terminal
// takes that form since 2.0 and decodes it the first time the file is
// read, so a bundle carrying a hundred images costs a hundred strings
// rather than a hundred decoded buffers, and pays for the one that is
// opened. Either way it knows what it is holding: `ls -l` and `wc -c`
// report the real byte count rather than the length of the base64, and
// `cat` declines instead of printing mojibake.
//
// Decoding there also puts the diagnostic where the file is named: a
// spelling that does not decode is reported by the command that read
// it, under the detail `base64 source`. Decoding here could only drop
// the file and say nothing.
//
// Directory captures stay out. They are the one entry that is not a
// file in any encoding, and mounting one puts a second `lib` beside
// the directory it names.
// Files as the managed server reads a tarball's (server-managed/npm-packages.ts
// npmFileRows), `[path, bytes, text]` or `[path, bytes, null, digest]`, as
// details of `entry` in the shape of a sourcemap carrying its sources: one
// source per file, text inline, and every file's size from its bytes, so a
// file that is not text still lists with its size. Those carry a digest of
// their bytes instead (`npmBinaries`), which Compare compares them by, and a
// symlink its target last (`link`). `executable` lists those with an execute
// bit, kept as a set (`npmExecutable`) Compare tells a mode change by
// (bundle-compare-diff.js bundleFileMeta). An npm
// version's files come so (view/npm-package.js), and a repository
// directory's (view/repository-code.js).
export function fileRowDetails(entry, rows, executable) {
  const files = Array.isArray(rows) ? rows : []
  return {
    integrity: entry.integrity, kind: 'sourcemap', size: entry.size,
    ...Array.isArray(executable) ? { npmExecutable: new Set(executable.filter(path => typeof path === 'string')) } : {},
    json: { version: 3, sources: files.map(([path]) => path), sourcesContent: files.map(([, , text]) => typeof text === 'string' ? text : null) },
    fileSizes: new Map(files.map(([path, size]) => [path, size])),
    npmBinaries: new Map(files.filter(([, , text, digest]) => typeof text !== 'string' && typeof digest === 'string')
      .map(([path, size, , digest, link]) => [path, { size, digest, ...typeof link === 'string' ? { link } : {} }])),
  }
}

// The target of the symlink at `path` (fileRowDetails), else undefined.
export const bundleFileLink = (details, path) => details?.npmBinaries?.get(path)?.link

// The package path a symlink at `path` to `link` lands on ('' the package's
// own directory), or null where it points out of the package.
export function symlinkTarget(path, link) {
  if (link.startsWith('/')) return null
  const at = path.split('/').slice(0, -1)
  for (const step of link.split('/')) {
    if (step === '' || step === '.') continue
    if (step !== '..') at.push(step)
    else if (at.pop() === undefined) return null
  }
  return at.join('/')
}

export function bundleFilesAsMap(details) {
  const key = details?.bundle ?? details?.json
  if (key && filesCache.has(key)) return filesCache.get(key)
  const files = new Map(bundleSourcesAsMap(details))
  // An npm package's files that are not text (fileRowDetails) carry
  // their size and digest alone: enough for Compare to tell a changed one
  // from an unchanged one, as `{ format: 'digest', size, digest }`.
  for (const [path, file] of details?.npmBinaries ?? []) files.set(path, { format: 'digest', ...file })
  if (details?.kind === 'stasis' && details.bundle) {
    const formats = details.bundle.formats
    for (const [file, content] of details.bundle.sources) {
      if (typeof content !== 'string') continue
      const format = formats?.get(file)
      if (format === 'resource') files.set(file, content)
      else if (format === 'resource:base64') files.set(file, { format: 'base64', data: content })
    }
  }
  if (key) filesCache.set(key, files)
  return files
}

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

// The length of the bytes a base64 spelling decodes to — three for every
// four characters, less what the padding stands for — or null when it
// decodes to none. The terminal decodes strictly (`@exodus/bytes`): RFC
// 4648's alphabet, no whitespace, padding present or left off but never
// wrong, and no stray bits in the last character. A spelling it refuses is
// a file `wc -c` cannot read, so it gets no size here rather than an
// invented one. Checked without decoding: a bundle's images are not worth
// a buffer each just to be weighed.
function base64ByteLength(text) {
  const padded = text.endsWith('=')
  if (padded ? text.length % 4 !== 0 || text.at(-3) === '=' : text.length % 4 === 1) return null
  const data = padded ? text.slice(0, text.endsWith('==') ? -2 : -1) : text
  if (/[^A-Za-z0-9+/]/u.test(data)) return null
  // A trailing group of 2 or 3 characters spells 1 or 2 bytes; the bits of
  // its last character past those bytes must be zero.
  const tail = data.length % 4
  if (tail > 1 && BASE64_ALPHABET.indexOf(data.at(-1)) & (tail === 2 ? 0x0f : 0x03)) return null
  return Math.floor(data.length * 3 / 4)
}

// The byte size of one entry of `bundleFilesAsMap`, as `wc -c` reports it
// in the terminal: text weighs the UTF-8 it encodes to, and a base64
// declaration the bytes it decodes to — null when it decodes to none.
// Anything else is no file, and null too. The Compare tab sizes both
// bundles' files by this, so its totals are the Overview's.
export function bundleFileByteLength(content) {
  if (typeof content === 'string') return utf8ByteLength(content)
  if (content?.format === 'digest') return content.size
  return content?.format === 'base64' ? base64ByteLength(content.data) : null
}

// Every path the bundle records, keyed to the byte size of the file it
// holds — the size `wc -c` reports for it in the terminal, which is to
// say the size of the entry in `bundleFilesAsMap`: a source or `resource`
// weighs the UTF-8 its text encodes to, a `resource:base64` the bytes its
// base64 decodes to. Null is a path with no size to give: a directory
// capture, which is no file; a sourcemap source whose body was left out;
// or a `resource:base64` whose spelling does not decode.
//
// The Overview and the Treemap weigh a bundle by this, so what they show
// adds up to what `du` does. Neither the source-only view nor the base64
// text will do: the first drops every image and font, the second
// inflates them by a third.
//
// Metadata views need byte sizes and paths, never the bodies. The
// persistent index supplies this map directly; full parses compute it once.
export function bundleFileSizes(details) {
  if (details?.fileSizes) return details.fileSizes
  const key = details?.bundle ?? details?.json
  if (key && sizesCache.has(key)) return sizesCache.get(key)
  const sizes = new Map()
  const files = bundleFilesAsMap(details)
  const paths = details?.kind === 'stasis' ? details.bundle?.sources.keys() : details && sourcemapEntries(details).map(([path]) => path)
  for (const path of paths ?? []) sizes.set(path, bundleFileByteLength(files.get(path)))
  if (key) sizesCache.set(key, sizes)
  return sizes
}

// The files the terminal mounts that have no size: a `resource:base64`
// whose spelling does not decode. The terminal lists such a file, and says
// why it cannot read it when asked, so the views list it too — but a null
// size alone cannot tell it from an entry that is no file at all, so it is
// named here. A metadata-only open reads the set from the index, which is
// the one thing a size and a format cannot say about a path.
export function bundleUnsizedFiles(details) {
  if (details?.metadataOnly) return details.unsizedFiles ?? new Set()
  const sizes = bundleFileSizes(details)
  if (unsizedCache.has(sizes)) return unsizedCache.get(sizes)
  const unsized = new Set()
  for (const path of bundleFilesAsMap(details).keys()) if (sizes.get(path) === null) unsized.add(path)
  unsizedCache.set(sizes, unsized)
  return unsized
}

// What each file the terminal mounts is, for a view that lists files:
// 'source', or 'resource' for an image, font or other asset — a file, sized
// like any other, but none the source viewer can show. Its keys are
// `bundleFilesAsMap`'s, and nothing else: a directory capture, or an entry
// with no body to mount (a sourcemap source whose `sourcesContent` was left
// out, a body that is no string), is no file and is absent. It reads sizes
// and formats, not bodies, so it answers for a metadata-only open as it
// does for a parsed one: a sized path is a mounted file, and so is one
// `bundleUnsizedFiles` names.
export function bundleFileKinds(details) {
  const sizes = bundleFileSizes(details)
  if (kindsCache.has(sizes)) return kindsCache.get(sizes)
  const unsized = bundleUnsizedFiles(details)
  const formats = details?.kind === 'stasis' ? details.bundle?.formats : null
  const kinds = new Map()
  for (const [path, size] of sizes) {
    if (size === null && !unsized.has(path)) continue
    // An npm package's file that is not text is a resource too: no source to view.
    kinds.set(path, Bundle.isResourceFormat(formats?.get(path)) || details?.npmBinaries?.has(path) ? 'resource' : 'source')
  }
  kindsCache.set(sizes, kinds)
  return kinds
}

// Source paths and their recorded byte sizes. Keep null for a source whose
// body is missing, but omit resources and directory captures entirely so
// graph consumers can distinguish unknown source bytes from non-source.
export function bundleSourceSizes(details) {
  const sizes = bundleFileSizes(details)
  const formats = details?.kind === 'stasis' ? details.bundle?.formats : null
  if (!formats || formats.size === 0) return sizes
  if (sourceSizesCache.has(sizes)) return sourceSizesCache.get(sizes)
  const result = new Map()
  for (const [path, size] of sizes) if (!Bundle.isResourceFormat(formats.get(path))) result.set(path, size)
  sourceSizesCache.set(sizes, result)
  return result
}

// Map each stasis bundle source path to the package directory that
// owns it. A stasis `Bundle` already records authoritative package
// boundaries in `.modules` (a `Map<dir, { name, version, files }>`
// covering both `node_modules` deps and workspace packages — the
// PHP `vendor/<vendor>/<pkg>` case, monorepo workspaces, etc.); this
// mirrors the `Bundle.sources` getter's path construction (`dir/rel`,
// or just `rel` for the `.` root) so the returned keys line up exactly
// with `bundleSourcesAsMap`'s.
//
// The package views (overview, treemap, graph) otherwise classify
// paths with `bundlePkgOf`'s string heuristic, which only knows
// `node_modules/`/`dependencies/` and treats everything else as own
// source. Feeding each path's recorded module directory into
// `bundlePkgOf` (`packageDir` option) keeps those packages separate.
//
// Returns null for sourcemap bundles (and anything without parsed
// modules) — they carry no package metadata, so callers fall back to
// the path heuristic alone. Kept by the bundle, as its sources are:
// callers only read it.
const packageDirsCache = new WeakMap()
export function bundlePackageDirs(details) {
  if (details?.kind !== 'stasis' || !details.bundle?.modules) return null
  if (packageDirsCache.has(details.bundle)) return packageDirsCache.get(details.bundle)
  const map = new Map()
  for (const [dir, info] of details.bundle.modules) {
    for (const rel of Object.keys(info.files)) {
      map.set(dir === '.' ? rel : `${dir}/${rel}`, dir)
    }
  }
  packageDirsCache.set(details.bundle, map)
  return map
}

// The repository and commit each package in a (stasis) bundle records
// for itself, by its module directory (bundlePackageDirs's values): what
// Stasis stamps on a module from its package.json `repository`, at its
// `gitHead`. Only modules recording both a GitHub repository and a full
// commit, and never the root module, whose repository is the bundle's.
// `dirs`, when given, limits it to those directories. Empty for anything
// else, sourcemaps and v0 bundles among them.
export function bundlePackageRepos(details, dirs = null) {
  const repos = new Map()
  if (details?.kind !== 'stasis' || !details.bundle?.modules) return repos
  for (const [dir, info] of details.bundle.modules) {
    if (dir === '.' || (dirs && !dirs.has(dir))) continue
    const github = info?.repo?.github
    const commit = bundleCommitHash(info?.repo?.commit)
    if (typeof github !== 'string' || github === '' || !commit) continue
    const directory = typeof info.repo.directory === 'string' ? info.repo.directory : ''
    repos.set(dir, { github, ...(directory ? { directory } : {}), commit })
  }
  return repos
}

// Map each named npm dependency a (stasis) bundle carries to the set of
// concrete versions present for it: `Map<name, Set<version>>`. Only
// `node_modules/...` modules that carry both a name and a non-empty
// version string count — stasis v1 `scope: 'full'` bundles merge
// workspace / own-source entries into the same `Bundle.modules` Map
// (often `version: '0.0.0'` or null), and those aren't upstream
// dependencies, so they're filtered out by the directory key. A package
// can map to more than one version (pnpm keeps duplicate majors side by
// side), hence the Set.
//
// Shared by the Advisories tab (a bulk registry lookup keyed on these
// pairs) and the Compare slide (the dependency version-update diff).
// Returns an empty Map for sourcemaps and v0 stasis bundles — neither
// carries per-module version metadata. `keyOf(dir, info)` names each
// entry, the recorded name by default; Compare keys by install directory,
// as its sizes are, so an npm alias (`node_modules/alias` recording
// `actual-package`) joins its own sizes.
export function bundlePackageVersions(details, paths = null, keyOf = (_dir, info) => info.name) {
  const versions = new Map()
  if (details?.kind !== 'stasis' || !details.bundle?.modules) return versions
  const packageDirs = paths === null ? null : bundlePackageDirs(details)
  const selectedDirs = paths === null ? null : new Set([...paths].map(path => packageDirs?.get(path)))
  for (const [dir, info] of details.bundle.modules) {
    if (selectedDirs && !selectedDirs.has(dir)) continue
    if (!dir.includes('node_modules')) continue
    if (!info?.name || typeof info.version !== 'string' || !info.version) continue
    const key = keyOf(dir, info)
    let set = versions.get(key)
    if (!set) { set = new Set(); versions.set(key, set) }
    set.add(info.version)
  }
  return versions
}
