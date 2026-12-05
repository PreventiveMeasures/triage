// A bundle's files. A stasis bundle's `Bundle.sources` also holds directory
// captures (`["a.js","b.js"]`) and resources (an image's base64 text), which
// only their recorded format tells apart from source.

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
      // The package's own list, so a format it adds later is excluded too; a
      // v0 bundle records no formats, so every entry is kept.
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

// Details of `entry` in a sourcemap's shape from the managed server's file rows,
// `[path, bytes, text]` or `[path, bytes, null, digest, link?]`: a file that
// isn't text carries its size and digest (`npmBinaries`), which Compare compares by.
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

// Every file the bundle carries: its sources plus resources, a `resource` as
// its text and a `resource:base64` still spelt so, for the terminal to decode
// when read. Directory captures, no file in any encoding, stay out.
export function bundleFilesAsMap(details) {
  const key = details?.bundle ?? details?.json
  if (key && filesCache.has(key)) return filesCache.get(key)
  const files = new Map(bundleSourcesAsMap(details))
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

// The bytes a base64 spelling decodes to, or null where the terminal's strict
// decoder (`@exodus/bytes`) would refuse it, so `wc -c` agrees. Checked without
// decoding: a bundle's images are not worth a buffer each just to be weighed.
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

// The byte size of one entry of `bundleFilesAsMap`, as `wc -c` reports it in
// the terminal; null for no file.
export function bundleFileByteLength(content) {
  if (typeof content === 'string') return utf8ByteLength(content)
  if (content?.format === 'digest') return content.size
  return content?.format === 'base64' ? base64ByteLength(content.data) : null
}

// Every path the bundle records, keyed to its file's byte size (bundleFileByteLength),
// so views add up to what `du` does. Null for a directory capture, an omitted
// sourcemap body, or base64 that doesn't decode. A metadata index supplies it.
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

// The files the terminal mounts that have no size (base64 that doesn't decode),
// which a null size alone cannot tell from an entry that is no file at all.
export function bundleUnsizedFiles(details) {
  if (details?.metadataOnly) return details.unsizedFiles ?? new Set()
  const sizes = bundleFileSizes(details)
  if (unsizedCache.has(sizes)) return unsizedCache.get(sizes)
  const unsized = new Set()
  for (const path of bundleFilesAsMap(details).keys()) if (sizes.get(path) === null) unsized.add(path)
  unsizedCache.set(sizes, unsized)
  return unsized
}

// Each mounted file as 'source' or 'resource' (an asset the source viewer can't
// show), keyed as `bundleFilesAsMap`. Reads sizes and formats, not bodies, so it
// answers for a metadata-only open too.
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

// Each stasis source path's recorded package directory (`.modules`), keyed as
// `bundleSourcesAsMap`, for `bundlePkgOf`'s `packageDir`; null for a bundle
// without parsed modules, which falls back to the path heuristic.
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

// The GitHub repository and full commit each stasis module records, by its
// directory, but for the root module, whose repository is the bundle's. `dirs`,
// when given, limits it to those directories.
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

// The versions present for each `node_modules` package of a stasis bundle (pnpm
// can keep several side by side); workspace modules aren't dependencies.
// `keyOf(dir, info)` names each, the recorded name by default.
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
    if (!versions.has(key)) versions.set(key, new Set())
    versions.get(key).add(info.version)
  }
  return versions
}
