// Comparisons of two managed bundles or two npm package versions, worked out
// here (prepareComparison) so the viewer does none of the pairing. Answered as
// Brotli-encoded JSON; access is the caller's to check.
import { prepareComparison } from '../common/bundle-comparison.js'
import type { BundleDetails } from '../common/bundle-metadata.js'
import type { OpenedBlob } from './blob-store.ts'
import { encodeJson } from './brotli.ts'
import type { ManagedBundle } from './db.ts'
import { type NpmPackageFile, type NpmVersionDocument, npmExecutablePaths, npmFileRows } from './npm-packages.ts'
import type { NpmPatch } from './npm-patch.ts'
import { type PrettyCache, compared, opened, prettyText } from './pretty-print.ts'
import { renameDiffOf, renameDiffRequest, renamedPairs } from './rename-diff.ts'
import { runsAsked, typeOnlyFiles } from './type-only.ts'

// A side with no files, for a package's first version: a fresh one per
// comparison, as working one out keeps its line counts on it.
export const emptySide = (): BundleDetails => ({ integrity: '(empty)', kind: 'sourcemap', size: 0, json: { version: 3, sources: [], sourcesContent: [] } })

// As the viewer reads them (ui/view/npm-package.js npmPackageDetails): files
// that are not text by their size and digest, a symlink's target too.
export function npmComparedSide(integrity: string, files: NpmPackageFile[]): BundleDetails & { npmBinaries: Map<string, { size: number; digest: string; link?: string }>; npmExecutable: Set<string> } {
  const rows = npmFileRows(files)
  return {
    integrity, kind: 'sourcemap', size: 0, npmExecutable: new Set(npmExecutablePaths(files)),
    json: { version: 3, sources: rows.map(([path]) => path), sourcesContent: rows.map(([, , text]) => text) },
    npmBinaries: new Map(rows.flatMap(([path, size, text, digest, link]) => (text === null ? [[path, { size, digest: digest!, ...link === undefined ? {} : { link } }] as const] : []))),
  }
}

// `files.basePaths` (a Map) is sent as `[path, as laid out]` pairs only where
// the two sides' roots differ, as the viewer reads none otherwise.
export async function comparisonBody(base: BundleDetails, other: BundleDetails, scope = ''): Promise<OpenedBlob> {
  const comparison = prepareComparison(base, other, scope)
  const { files } = comparison
  return opened(await encodeJson({ ...comparison, files: { ...files, basePaths: files.root ? [...files.basePaths] : [] } }))
}

// Shaped as the viewer reads a version (npm-loads.ts loadNpmPackageBody), with the patch.
export async function patchedVersionBody(doc: NpmVersionDocument, patch: NpmPatch, files: NpmPackageFile[]): Promise<OpenedBlob> {
  return opened(await encodeJson({ name: doc.name, version: doc.version, private: doc.private, integrity: doc.dist.integrity, patch, files: npmFileRows(files),
    executable: npmExecutablePaths(files) }))
}

// What a bundle's `part` tells of it and another, as one body: their files paired, or one JavaScript
// file diffed with renamed names hidden; or a line each: the files that changed, those that did in
// types alone, or their rename-diff pairs. Null where `params` name no file to diff.
type BundleComparison = (cache: PrettyCache, base: ManagedBundle, other: ManagedBundle) => Promise<OpenedBlob | AsyncIterable<unknown>>
export function bundlesCompared(part: string | undefined, params: URLSearchParams): BundleComparison | null {
  const scope = params.get('scope') ?? ''
  if (part === 'comparison') return async (cache, base, other) => comparisonBody(await cache.bundleDetails(base), await cache.bundleDetails(other), scope)
  if (part === 'rename-diff' && params.has('path')) {
    const file = renameDiffRequest(params)
    return file && ((cache, base, other) => renameDiffOf(file, async () => [
      await prettyText(await cache.bundle(base, file.base)), await prettyText(await cache.bundle(other, file.other))]))
  }
  if (part === 'pretty') return async (cache, base, other) => compared(await cache.bundleSides(base, other))
  if (part === 'type-only') return async (cache, base, other) => typeOnlyFiles(await cache.bundleSides(base, other, scope), runsAsked(params))
  return async (cache, base, other) => renamedPairs(await cache.bundleSides(base, other, scope))
}
