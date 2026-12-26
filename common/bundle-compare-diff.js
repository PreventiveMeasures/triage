// A structural diff of two bundles' file maps (`bundleFilesAsMap`), with no Lit
// or DOM. `base` is the open bundle, `other` the one compared against; sides are
// `onlyBase` / `onlyOther`, as "added" is ambiguous without knowing which is newer.

import { compareTrees, treeLayout } from '@preventive/compare'
import { bundleFileByteLength } from './bundle-sources.js'
import { resolutionKey } from './bundle-compare-inputs.js'

// Resolutions compare apart from bytes: identical files can be wired differently.
// A one-sided one counts only where its importer is `identical` (changed code gains
// and drops imports anyway). `renames`, `basePaths`, `root` map to `other`'s paths.
export function computeResolutionDiff(base, other, renames = new Map(), basePaths = new Map(), root = null, identical = () => false) {
  const laidOut = path => {
    const known = basePaths.get(path)
    return known === undefined ? [...new Set([path, through(root, path) ?? path])] : [known]
  }
  const names = path => renames.has(path) ? [renames.get(path)] : laidOut(path)
  // A target renamed away from still resolves at its path, an alias left there.
  const targets = path => renames.has(path) ? [renames.get(path), ...laidOut(path)] : laidOut(path)
  const changed = [], onlyBase = [], onlyOther = []
  const paired = new Set()
  for (const before of base.values()) {
    const after = names(before.parent).map(parent => other.get(resolutionKey(parent, before.specifier, before.conditions, before.platform))).find(Boolean)
    const baseTarget = basePaths.get(before.target) ?? before.target
    if (after) {
      paired.add(after.key)
      if (!targets(before.target).includes(after.target)) {
        const { target: otherTarget, ...identity } = after
        changed.push({ ...identity, baseTarget, otherTarget })
      }
      continue
    }
    const parent = names(before.parent).find(identical)
    if (parent === undefined) continue
    const { specifier, conditions, platform } = before
    onlyBase.push({ key: resolutionKey(parent, specifier, conditions, platform), parent, specifier, conditions, platform, baseTarget, otherTarget: null })
  }
  for (const after of other.values()) {
    if (paired.has(after.key) || !identical(after.parent)) continue
    const { target: otherTarget, ...identity } = after
    onlyOther.push({ ...identity, baseTarget: null, otherTarget })
  }
  for (const rows of [changed, onlyBase, onlyOther]) rows.sort((a, b) => a.key.localeCompare(b.key))
  return { changed, onlyBase, onlyOther, totalChanges: changed.length + onlyBase.length + onlyOther.length }
}

// A file with no size to give (base64 that doesn't decode) counts as zero
// bytes, but is still compared.
function byteLen(content) {
  return bundleFileByteLength(content) ?? 0
}

// A base64 resource is a fresh object on each side, so it compares by its
// spelling; an npm package's binary file by its digest.
function sameContent(a, b) {
  return a === b || (a?.format === 'base64' && b?.format === 'base64' && a.data === b.data)
    || (a?.format === 'digest' && b?.format === 'digest' && a.digest === b.digest)
}

// What a bundle records of a file beside its bytes, by path: a stasis bundle
// its format, execute bit and entry point; an npm version its execute bit alone.
// Null for a bundle that records none of it.
export function bundleFileMeta(details) {
  if (details?.npmExecutable instanceof Set) return path => ({ executable: details.npmExecutable.has(path) })
  if (details?.kind !== 'stasis' || !details.bundle) return null
  const { formats, executable, entries } = details.bundle
  return path => ({ format: formats?.get(path), executable: executable?.has(path) ?? false, entry: entries?.has(path) ?? false })
}

// `{ field, from, to }` for each bundleFileMeta field that changed; none where
// either side records nothing. A dropped format counts, as stasis runs such a file.
function metaChanges(before, after) {
  if (!before || !after) return []
  return ['format', 'executable', 'entry'].filter(field => before[field] !== after[field]).map(field => ({ field, from: before[field], to: after[field] }))
}

const byAbsDeltaThenKey = key => (a, b) => Math.abs(b.delta) - Math.abs(a.delta) || a[key].localeCompare(b[key])
const byBytesThenKey = key => (a, b) => b.bytes - a.bytes || a[key].localeCompare(b[key])

// Rename-matching content for compareTrees, tagged by kind. Lone surrogates
// become U+FFFD (no UTF-8 holds one); a file with no content keys on its list
// position, so only its path can pair it.
function treeData(content, at) {
  if (typeof content === 'string') return `\0text\0${content.toWellFormed()}`
  if (content?.format === 'base64') return `\0base64\0${content.data}`
  return content?.format === 'digest' ? `\0digest\0${content.digest}` : `\0none\0${at}`
}

// git's diff.renameLimit for a package's renames: past this many removed files
// by added ones, squared, no pair is scored, as that would hold the page for
// seconds, and only identical content and paths pair them.
const RENAME_LIMIT = 250

// Pairs within a package as compareTrees finds them (git diff -B -M -C, and a script's form):
// `renames` base path → other path, `copies` other path → base path. A path no UTF-8 holds is left out.
function renamesOf(onlyBase, onlyOther, changed, base, other, pkgOf) {
  if (onlyOther.length === 0) return { renames: new Map(), copies: new Map() }
  const entries = (rows, files, side) => rows.filter(({ path }) => path !== '' && path.isWellFormed())
    .map(({ path }, at) => ({ name: path, data: treeData(files.get(path), `${side}${at}`) }))
  const options = { paths: 'keys', renameGroup: pkgOf, renameLimit: RENAME_LIMIT, renamesByForm: true, renamesFromRewrites: true, copies: true, lines: false }
  const edited = changed.filter(row => row.modified !== false)
  const changes = compareTrees(entries([...onlyBase, ...edited], base, 'a'), entries([...onlyOther, ...edited], other, 'b'), options)
  const pairs = status => changes.filter(change => change.status === status).map(change => [change.old.path, change.new.path])
  return { renames: new Map(pairs('renamed')), copies: new Map(pairs('copied').map(([from, to]) => [to, from])) }
}

// A base path through `root` as treeLayout reads it, or null for one outside
// a base root.
function through(root, path) {
  if (!root) return path
  if (root.base === '') return `${root.other}${path}`
  return path.startsWith(root.base) ? path.slice(root.base.length) : null
}

// Every `delta` is `other − base`. A renamed or copied file (renamesOf) is changed, from
// `renamedFrom` or `copiedFrom`; a path renamed away from but still there is added. Base
// paths read as the other bundle lays them out (`layout`), `basePath` naming the original.
export function computeBundleDiff(base, other, pkgOf, layout = treeLayout(base.keys(), other.keys()), meta = []) {
  const { root, paths: basePaths } = layout
  // The base's files as the other lays them out, and back.
  const baseFile = new Map([...basePaths].map(([from, to]) => [to, from]))
  base = new Map([...base].map(([path, content]) => [basePaths.get(path), content]))
  const atBase = path => baseFile.get(path) === path ? {} : { basePath: baseFile.get(path) }
  // How a file's record changed, by its base path and its path, as a row's fields.
  const recorded = (from, to) => {
    const changes = metaChanges(meta[0]?.(from), meta[1]?.(to))
    return changes.length > 0 ? { meta: changes } : {}
  }
  let onlyBase = []
  let onlyOther = []
  let changed = []
  let baseBytes = 0
  let otherBytes = 0
  let unchangedFiles = 0
  // File counts as well as bytes, so a package whose files moved is changed
  // even where its total lands on the same size.
  const pkgs = new Map()
  const pkgAcc = (path) => {
    const key = pkgOf(path)
    if (!pkgs.has(key)) pkgs.set(key, { baseBytes: 0, otherBytes: 0, onlyBaseFiles: 0, onlyOtherFiles: 0, changedFiles: 0, sharedFiles: 0 })
    return pkgs.get(key)
  }

  const allPaths = new Set([...base.keys(), ...other.keys()])
  for (const path of allPaths) {
    const inBase = base.has(path)
    const inOther = other.has(path)
    const acc = pkgAcc(path)
    if (inBase && inOther) {
      acc.sharedFiles++
      const bC = base.get(path)
      const oC = other.get(path)
      const same = sameContent(bC, oC)
      const record = recorded(baseFile.get(path), path)
      const bB = byteLen(bC)
      const oB = same ? bB : byteLen(oC)
      baseBytes += bB
      otherBytes += oB
      acc.baseBytes += bB
      acc.otherBytes += oB
      if (same && !record.meta) unchangedFiles++
      else changed.push({ path, ...atBase(path), baseBytes: bB, otherBytes: oB, delta: oB - bB, ...record, ...same ? { modified: false } : {} })
    } else if (inBase) {
      const bB = byteLen(base.get(path))
      baseBytes += bB
      acc.baseBytes += bB
      onlyBase.push({ path, ...atBase(path), bytes: bB })
    } else {
      const oB = byteLen(other.get(path))
      otherBytes += oB
      acc.otherBytes += oB
      onlyOther.push({ path, bytes: oB })
    }
  }

  const { renames, copies } = renamesOf(onlyBase, onlyOther, changed, base, other, pkgOf)
  const paired = (from, to, key) => {
    const bC = base.get(from), oC = other.get(to)
    const same = sameContent(bC, oC)
    const bB = byteLen(bC), oB = same ? bB : byteLen(oC)
    changed.push({ path: to, [key]: from, basePath: baseFile.get(from), baseBytes: bB, otherBytes: oB, delta: oB - bB, modified: !same, ...recorded(baseFile.get(from), to) })
  }
  for (const [from, to] of renames) {
    if (other.has(from)) onlyOther.push({ path: from, bytes: byteLen(other.get(from)) })
    paired(from, to, 'renamedFrom')
  }
  for (const [to, from] of copies) paired(from, to, 'copiedFrom')
  const pairedTo = new Set([...renames.values(), ...copies.keys()])
  onlyBase = onlyBase.filter(row => !renames.has(row.path))
  onlyOther = onlyOther.filter(row => !pairedTo.has(row.path))
  changed = changed.filter(row => !renames.has(row.path))
  // A rename's or copy's package is its source's (renameGroup).
  for (const [rows, key] of [[onlyBase, 'onlyBaseFiles'], [onlyOther, 'onlyOtherFiles'], [changed, 'changedFiles']]) {
    for (const row of rows) pkgAcc(row.path)[key]++
  }
  const sum = (rows, key) => rows.reduce((total, row) => total + row[key], 0)

  const pkgOnlyBase = []
  const pkgOnlyOther = []
  const pkgChanged = []
  const pkgUnchanged = []
  for (const [pkg, acc] of pkgs) {
    // A file both sides hold, an empty one too, alone makes a package present on both.
    const onBoth = acc.sharedFiles > 0 || acc.changedFiles > 0
    const onBase = onBoth || acc.baseBytes > 0 || acc.onlyBaseFiles > 0
    const onOther = onBoth || acc.otherBytes > 0 || acc.onlyOtherFiles > 0
    const movedFiles = acc.onlyBaseFiles + acc.onlyOtherFiles + acc.changedFiles
    if (onBase && !onOther) {
      pkgOnlyBase.push({ pkg, bytes: acc.baseBytes })
    } else if (onOther && !onBase) {
      pkgOnlyOther.push({ pkg, bytes: acc.otherBytes })
    } else if (movedFiles > 0 || acc.baseBytes !== acc.otherBytes) {
      pkgChanged.push({
        pkg,
        baseBytes: acc.baseBytes,
        otherBytes: acc.otherBytes,
        delta: acc.otherBytes - acc.baseBytes,
      })
    } else {
      pkgUnchanged.push({ pkg, bytes: acc.baseBytes })
    }
  }

  onlyBase.sort(byBytesThenKey('path'))
  onlyOther.sort(byBytesThenKey('path'))
  changed.sort(byAbsDeltaThenKey('path'))
  pkgOnlyBase.sort(byBytesThenKey('pkg'))
  pkgOnlyOther.sort(byBytesThenKey('pkg'))
  pkgChanged.sort(byAbsDeltaThenKey('pkg'))

  return {
    totals: {
      baseFiles: base.size,
      baseBytes,
      otherFiles: other.size,
      otherBytes,
      onlyBaseFiles: onlyBase.length,
      onlyBaseBytes: sum(onlyBase, 'bytes'),
      onlyOtherFiles: onlyOther.length,
      onlyOtherBytes: sum(onlyOther, 'bytes'),
      changedFiles: changed.length,
      renamedFiles: renames.size,
      copiedFiles: copies.size,
      changedDelta: sum(changed, 'delta'),
      unchangedFiles,
      fileDelta: other.size - base.size,
      byteDelta: otherBytes - baseBytes,
      identical: onlyBase.length === 0 && onlyOther.length === 0 && changed.length === 0,
    },
    files: { onlyBase, onlyOther, changed, root, basePaths },
    // `unchanged` lends a version-only change its (equal) sizes.
    packages: { onlyBase: pkgOnlyBase, onlyOther: pkgOnlyOther, changed: pkgChanged, unchanged: pkgUnchanged },
  }
}

// The versions' part (bundle-compare-versions.js), as one comparison reads it.
export { comparePackages, compareSemver, computeVersionUpdates, versionDirection } from './bundle-compare-versions.js'
