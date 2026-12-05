// A whole comparison as one unified diff, what `diff -ruN` prints, which `git apply`
// and `patch -p1` both take. No renames: git's rename headers need file modes these
// files don't carry, so a moved file is removed at one path and added at the other.
import { diff } from '@preventive/diff'
import { hasShownControls } from './control-chars.js'

const CONTROL = /\p{Cc}/u

// A tab ends a path with a space in it, as git ends one, for patch to read it whole.
const named = (prefix, path) => (path === null ? '/dev/null' : `${prefix}/${path}${path.includes(' ') ? '\t' : ''}`)

// `from` or `to` is null where the file is not on that side.
function sectionsOf({ path, kind, basePath = path, modified, before, after }) {
  const added = { from: null, to: path, before: '', after }, removed = { from: basePath, to: null, before, after: '' }
  if (kind === 'added') return [added]
  if (kind === 'removed') return [removed]
  if (basePath !== path) return [removed, added]
  return kind === 'repointed' || modified === false || before === after ? [] : [{ from: path, to: path, before, after }]
}

const textual = text => typeof text === 'string' && !hasShownControls(text)
const headed = path => path === null || (!CONTROL.test(path) && !hasShownControls(path))

// Null unless every side and path is text the page shows (no binary or boxed
// characters), as the copy must not carry what the page never shows.
export function unifiedSections(rows) {
  const sections = rows.flatMap(sectionsOf)
  return sections.every(({ from, to, before, after }) => headed(from) && headed(to) && textual(before) && textual(after)) ? sections : null
}

export function unifiedDiff(sections) {
  return sections.map(({ from, to, before, after }) => `--- ${named('a', from)}\n+++ ${named('b', to)}\n${diff(before, after)}`).join('')
}
