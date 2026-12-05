// How a review lays out a comparison (npm-review.js, and a pull request's
// changes, repository-pull.js): its files in the tree's order; the whole
// diff's sections, where it is of text alone (bundle-compare-unified.js), as
// the Files rail copies it; and every file's diff in one scroll (`diff`),
// within these limits of its source, else a file at a time (`code`).
import { comparisonFileList, withinComparisonLimits } from './bundle-compare-files.js'
import { unifiedSections } from './bundle-compare-unified.js'
import { buildBundleSourceTree, orderedComparisonFiles } from './bundle-source-tree.js'

export const REVIEW_DISPLAY_LIMITS = { maxLines: 50_000, maxBytes: 2 * 1024 * 1024 }

export function reviewLayout(base, other, diff) {
  const files = comparisonFileList(base, other, diff)
  const order = orderedComparisonFiles(buildBundleSourceTree(files.map(file => file.path)))
  const byPath = new Map(files.map(file => [file.path, file]))
  return { files, order, sections: unifiedSections(order.map(path => byPath.get(path))),
    mode: withinComparisonLimits(files, REVIEW_DISPLAY_LIMITS) ? 'diff' : 'code' }
}
