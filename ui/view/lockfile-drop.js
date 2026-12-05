// A lockfile dropped in local or e2e mode is shown, never saved: it is kept in
// memory only while its view is up, and the next drop or Home replaces it.
import { lockfileConfig, lockfileFormat, lockfileManifest } from './lockfile-view.js'
import { beginViewNavigation, currentViewGeneration } from './view-navigation.js'

// Each drop gets a bundle of its own, so lockfile-view.js's reads, keyed by
// bundle and path, never mistake an earlier drop's for this one's.
let drops = 0

// The last lockfile among a drop's files, with the manifest and config dropped
// beside it, or null. `nameOf` names a file as saved (a download's ` (1)` left
// out); `taken` holds every file this answers for.
export function droppedLockfile(files, nameOf) {
  const lockfiles = files.filter(file => lockfileFormat(nameOf(file)) !== null)
  const lockfile = lockfiles.at(-1)
  if (!lockfile) return null
  const format = lockfileFormat(nameOf(lockfile))
  const beside = name => name === null ? null : files.findLast(file => nameOf(file) === name) ?? null
  const config = beside(lockfileConfig(format)), manifest = beside(lockfileManifest(format))
  return { lockfile, manifest, ...config && { config }, taken: new Set([...lockfiles, ...manifest ? [manifest] : [], ...config ? [config] : []]) }
}

// The drop is a navigation: wherever the page goes while it is read keeps the
// screen, and `fail` reports a failed read only while the drop is still the latest.
export async function openDroppedLockfile(dropped, nameOf, show, fail) {
  const navigation = beginViewNavigation()
  const latest = () => navigation === currentViewGeneration()
  let lockfile
  try {
    lockfile = await readDroppedLockfile(dropped, nameOf)
  } catch (err) {
    if (latest()) fail(err)
    return false
  }
  if (!latest()) return false
  await show(lockfile)
  return true
}

// A bundle of the dropped lockfile alone, with the manifest and config its reader takes.
export async function readDroppedLockfile({ lockfile, manifest, config }, nameOf) {
  const name = nameOf(lockfile)
  const format = lockfileFormat(name)
  const sources = [[name, await lockfile.text()]]
  if (manifest) sources.push([lockfileManifest(format), await manifest.text()])
  if (config) sources.push([lockfileConfig(format), await config.text()])
  return {
    name,
    details: {
      kind: 'sourcemap', integrity: `dropped-lockfile:${++drops}`, size: lockfile.size,
      json: { version: 3, sources: sources.map(([path]) => path), sourcesContent: sources.map(([, text]) => text) },
    },
  }
}
