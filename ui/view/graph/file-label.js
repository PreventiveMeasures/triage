// A DOM-free leaf, so the matrix model (which the Why dialog loads outside the
// graph) can name its rows without the rest of data.js.
import { pkgLabel } from '../../../common/bundle-pkg-of.js'
import { depsDirName } from '../format.js'

// "index.js" for "node_modules/foo/index.js". Both `node_modules/` and
// `dependencies/` anchors are tried, whatever the report's depsDirName, since
// a bundle graph has no report.
export function pkgRelative(file, pkg) {
  if (!pkg || pkg === '/' || pkg === '__own__') return file
  for (const dep of ['node_modules', 'dependencies', depsDirName()]) {
    const anchor = dep + '/' + pkg + '/'
    const idx = file.indexOf(anchor)
    if (idx >= 0) return file.slice(idx + anchor.length)
  }
  if (file.startsWith(pkg + '/')) return file.slice(pkg.length + 1)
  return file
}

// A dependency's file by its package and path in it (`knex/lib/index.js`),
// however deep the install. Anchored in the original path (`origFile`), which
// display stripping may have cut into.
export function fileLabelOf(node) {
  const path = node.origFile ?? node.file
  const relative = pkgRelative(path, node.pkg)
  const label = relative === path ? path : `${pkgLabel(node.pkg)}/${relative}`
  return label === path ? node.file : label
}
