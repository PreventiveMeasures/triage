// A whole comparison as one unified diff, what `diff -ruN` prints, which `git apply`
// and `patch -p1` both take. No rename headers (they need file modes): a moved file is
// removed and added, a copied one added, and a path moved away from but still there changed.
import { diff } from '@preventive/diff'
import { hasShownControls } from './control-chars.js'

const CONTROL = /\p{Cc}/u

// A tab ends a path with a space in it, as git ends one, for patch to read it whole.
const named = (prefix, path) => (path === null ? '/dev/null' : `${prefix}/${path}${path.includes(' ') ? '\t' : ''}`)

// `from` or `to` is null where the file is not on that side.
function sectionsOf({ path, kind, basePath = path, modified, before, after }) {
  const added = { from: null, to: path, before: '', after }, removed = { from: basePath, to: null, before, after: '' }
  if (kind === 'added' || kind === 'copied') return [added]
  if (kind === 'removed') return [removed]
  if (basePath !== path) return [removed, added]
  return kind === 'repointed' || modified === false || before === after ? [] : [{ from: path, to: path, before, after }]
}

const textual = text => typeof text === 'string' && !hasShownControls(text)
const headed = path => path === null || (!CONTROL.test(path) && !hasShownControls(path))

// Null unless every side and path is text the page shows (no binary or boxed
// characters), as the copy must not carry what the page never shows.
export function unifiedSections(rows) {
  const all = rows.flatMap(sectionsOf)
  // A path is changed when its file moved away and another was added there.
  const removed = new Map(all.filter(({ to }) => to === null).map(section => [section.from, section.before]))
  const added = new Set(all.filter(({ from }) => from === null).map(({ to }) => to))
  const sections = all.flatMap(section => {
    const { from, to, after } = section
    if (to === null) return added.has(from) ? [] : [section]
    if (from !== null || !removed.has(to)) return [section]
    const before = removed.get(to)
    return before === after ? [] : [{ from: to, to, before, after }]
  })
  return sections.every(({ from, to, before, after }) => headed(from) && headed(to) && textual(before) && textual(after)) ? sections : null
}

export function unifiedDiff(sections) {
  return sections.map(({ from, to, before, after }) => `--- ${named('a', from)}\n+++ ${named('b', to)}\n${diff(before, after)}`).join('')
}
