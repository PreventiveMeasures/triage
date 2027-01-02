// How two versions' files differ, as Compare's diff has them
// (common/bundle-compare-diff.js), with content-hashed and moved files paired.
import { compareTrees } from '@preventive/compare'
import { bundleFilesAsMap } from '../../common/bundle-sources.js'

// git's diff.renameLimit: past it, only identical content pairs files.
const RENAME_LIMIT = 250

const PAIRED = { renamed: 'renamedFrom', copied: 'copiedFrom' }

// As bundle-compare-diff.js sameContent: a non-text file by its digest.
const same = (a, b) => a === b || (a?.format === 'digest' && b?.format === 'digest' && a.digest === b.digest)

// As bundle-compare-diff.js treeData: a file with no content is unique, so
// only its path pairs it.
const treeData = (content, at) => typeof content === 'string' ? `\0text\0${content.toWellFormed()}`
  : content?.format === 'digest' ? `\0digest\0${content.digest}` : `\0none\0${at}`

// `assets/index-CyWAfh-p.js` keyed as `assets/index\0.js`, or null. A hash has a
// letter and a digit or capital, unlike a word or a date; the greedy stem keeps
// `vendor-react-DQ4mN2sx.js` apart from other vendor chunks.
const HASHED_NAME = /^(.+)[-.]([\w-]{8,32})((?:\.[A-Za-z\d]+)+)$/u
function hashedKey(path) {
  const at = path.lastIndexOf('/') + 1
  const [, stem, hash, extension] = HASHED_NAME.exec(path.slice(at)) ?? []
  if (!hash || !/[A-Za-z]/u.test(hash) || !/[\dA-Z]/u.test(hash)) return null
  return `${path.slice(0, at)}${stem}\0${extension}`
}

// `onlyOther`: files `other` adds, `{ path }`; `changed`: files it changes, `{ path, modified }`,
// moves or copies, `{ path, renamedFrom | copiedFrom, modified }`. A path moved away from but still there is added.
export function npmFilesDiff(base, other) {
  const after = bundleFilesAsMap(other), before = bundleFilesAsMap(base)
  const changed = [], onlyBase = [], onlyOther = []
  for (const [path, text] of after) {
    if (!before.has(path)) onlyOther.push(path)
    else if (!same(before.get(path), text)) changed.push({ path, modified: true })
  }
  for (const path of before.keys()) if (!after.has(path)) onlyBase.push(path)
  const edited = changed.map(row => row.path)
  // A hashed file replacing exactly one of the same key is that file changed.
  const hashed = paths => Map.groupBy(paths.filter(hashedKey), hashedKey)
  const moved = new Set(), removed = hashed(onlyBase)
  for (const [key, paths] of hashed(onlyOther)) {
    const was = removed.get(key)
    if (paths.length !== 1 || was?.length !== 1) continue
    changed.push({ path: paths[0], renamedFrom: was[0], modified: !same(before.get(was[0]), after.get(paths[0])) })
    moved.add(paths[0])
  }
  // The rest by content, against every file removed, including those paired
  // by name: a build may copy one elsewhere; and every one rewritten in place.
  const entries = (paths, files, side) => paths.filter(path => path.isWellFormed()).map((path, at) => ({ name: path, data: treeData(files.get(path), `${side}${at}`) }))
  const pairs = compareTrees(entries([...onlyBase, ...edited], before, 'a'), entries([...onlyOther.filter(path => !moved.has(path)), ...edited], after, 'b'),
    { paths: 'keys', renameLimit: RENAME_LIMIT, renamesFromRewrites: true, copies: true, lines: false })
  const rewritten = new Set()
  for (const { status, old, new: fresh } of pairs) {
    const key = PAIRED[status]
    if (!key) continue
    // Not by `similarity`, which is also 100 for the same lines in another order.
    changed.push({ path: fresh.path, [key]: old.path, modified: !same(before.get(old.path), after.get(fresh.path)) })
    moved.add(fresh.path)
    if (status === 'renamed' && after.has(old.path)) rewritten.add(old.path)
  }
  return { onlyOther: [...onlyOther.filter(path => !moved.has(path)), ...rewritten].map(path => ({ path })),
    changed: changed.filter(row => !rewritten.has(row.path)) }
}
