// The scripts npm runs as it installs a package: those npm's document lists
// of a version, those its tarball holds (its own package.json's, and each
// bundled package's), and which of them only build a native addon.
import { bundleFilesAsMap } from '../../common/bundle-sources.js'
import { INSTALL_SCRIPTS, npmGypFile, npmInstallCommands, npmInstalledPackage } from '../files/install-commands.js'
import { NPM_MAX_FOUND } from '../files/script.js'

export { INSTALL_SCRIPTS }

// `[script, command]` pairs, plus the `node-gyp rebuild` npm runs for a
// `binding.gyp` beside it when there is no preinstall or install script.
export function installScripts(scripts, bindingGyp = false) {
  const named = { ...scripts }
  if (!named.preinstall && !named.install && bindingGyp) named.install = 'node-gyp rebuild'
  return INSTALL_SCRIPTS.filter(script => typeof named[script] === 'string').map(script => [script, named[script]])
}

// `paths`: the version's files, a list or a set.
export function npmInstallScripts(manifest, paths = []) {
  return installScripts(manifest?.installScripts, Boolean(paths && (paths instanceof Set ? paths.has('binding.gyp') : paths.includes('binding.gyp'))))
}

// npm drops a leading byte order mark; invalid JSON names none. `gypfile`
// false says its binding.gyp is not npm's to build.
export function packageJsonInstallScripts(text, bindingGyp = false) {
  let json = null
  try { json = typeof text === 'string' ? JSON.parse(text.replace(/^\uFEFF/u, '')) : null } catch {}
  return installScripts(json?.scripts, bindingGyp && json?.gypfile !== false)
}

// The install scripts of the packages a version bundles, `{ path, script,
// command }` by each's directory: npm runs them with the version's own, read
// from the package.json it unpacks, never from its registry. Whatever is under
// `node_modules/` counts, as only bundling puts it in a tarball.
export function npmBundledInstallScripts(version) {
  const files = bundleFilesAsMap(version), packages = new Map()
  for (const path of version.json?.sources ?? []) {
    const own = npmInstalledPackage(path)
    if (!own || own.dir === '') continue
    if (!packages.has(own.dir)) packages.set(own.dir, {})
    packages.get(own.dir)[own.gyp ? 'gyp' : 'manifest'] = path
  }
  return [...packages].toSorted(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .flatMap(([path, { gyp, manifest }]) => packageJsonInstallScripts(files.get(manifest), gyp !== undefined).map(([script, command]) => ({ path, script, command })))
}

// npm drops this from a command as it publishes it.
const BIN = /^(?:\.[/\\])?node_modules[/\\]\.bin[/\\]/u
// The install scripts a version's own package.json holds that npm's document
// lists otherwise, or not at all (`scripts`), and what it lists for the same
// hooks (`listed`); null for none, or no package.json read. An install from a
// lockfile, pnpm and Yarn run the tarball's, whatever the document says. Both
// take the `node-gyp rebuild` for a binding.gyp, which npm lists as it
// publishes; one that runs nothing is no difference.
export function npmUnlistedScripts(version) {
  const paths = version.json?.sources ?? [], text = bundleFilesAsMap(version).get('package.json')
  if (typeof text !== 'string') return null
  const listed = new Map(npmInstallScripts(version.npm?.manifest, paths))
  const scripts = packageJsonInstallScripts(text, paths.includes('binding.gyp'))
    .filter(([script, command]) => command.trim() !== '' && command.replace(BIN, '') !== listed.get(script)?.replace(BIN, ''))
  return scripts.length === 0 ? null : { scripts, listed: scripts.filter(([script]) => listed.has(script)).map(([script]) => [script, listed.get(script)]) }
}

// What builds a package's own native addon, or fetches its prebuilt one, and
// runs nothing else.
const NATIVE_BUILDS = ['node-gyp-build', 'node-gyp-build-optional-packages', 'prebuild-install', 'node-pre-gyp install',
  'cmake-js', 'cmake-js compile', 'cmake-js build', 'cmake-js rebuild']
// These run each argument as a command.
const NO_OPTIONS = new Set(['node-gyp-build', 'node-gyp-build-optional-packages'])
// Ordinary options: a value is one plain word, not a path or a URL, which
// could name something else to run or fetch (`--python=./x`, `--download <url>`).
const OPTIONS = String.raw`(?:\s+--?[A-Za-z][\w-]*(?:(?:=|\s+)[\w.@+][\w.@+-]*)?)*`
// node-gyp's own steps, in any order (`node-gyp configure build`), its options before them too.
const NODE_GYP = String.raw`node-gyp${OPTIONS}(?:\s+(?:configure|build|rebuild|clean))+${OPTIONS}`
// What a build falls back to that runs nothing (`|| exit 0`, `|| true`).
const NOTHING = String.raw`true|exit(?:\s+\d{1,3})?`
const NATIVE_BUILD = new RegExp(`^(?:${NODE_GYP}|${NOTHING}|${NATIVE_BUILDS.map(build => `${build.replaceAll(' ', String.raw`\s+`)}${NO_OPTIONS.has(build) ? '' : OPTIONS}`).join('|')})$`, 'u')
// No build's command is longer.
const MAX_NATIVE_BUILD = 500

// Whether a command is known native builds alone, chained by `||` or `&&`.
export const npmNativeBuild = command => command.length <= MAX_NATIVE_BUILD && command.split(/\|\||&&/u).every(part => NATIVE_BUILD.test(part.trim()))

// What an addon's gyp file asks node of a dependency, which runs none of the
// package's own code: where its headers are (`node -p "require('node-addon-api').include"`),
// or that it is there (`node -e "require('nan')"`). Its name's parts start with
// no `.`, so it names no file of the package's (`x/../../steal.js`). And
// pkg-config asked of a library, by plain words.
const PACKAGE_PATH = String.raw`(?:@[a-z\d][\w.-]{0,213}\/)?[a-z\d][\w.-]{0,213}(?:\/[\w-][\w.-]{0,100}){0,4}`
const GYP_ASKS = new RegExp(String.raw`^(?:node(?:\.exe)?\s+-[ep]\s+(["'])require\((["'])${PACKAGE_PATH}\2\)(?:\.[\w$]{1,40}){0,3};?\1|pkg-config(?:\s+[\w=.+:-]{1,100}){1,20})$`, 'u')
const MAX_GYP_ASK = 500

// Whether an install of a version runs any script npm lists, or a bundled
// package's. Without one, nothing reads its gyp files.
export const npmRunsInstall = version => npmInstallScripts(version.npm?.manifest, version.json?.sources ?? []).length > 0 || npmBundledInstallScripts(version).length > 0

// The commands node-gyp runs of a version's gyp files (files/install-commands.js)
// past what every addon asks, `{ path, command }`, where an install of it builds
// anything: a command there runs as an install script does, so one new to a
// version is one (release.js npmInstallScriptsChange). None where it runs no
// install script, its own or a bundled package's: nothing reads its gyp files.
export function npmGypCommands(version) {
  if (!npmRunsInstall(version)) return []
  const commands = [], files = bundleFilesAsMap(version)
  for (const path of version.json?.sources ?? []) {
    if (!npmGypFile(path)) continue
    for (const { command } of npmInstallCommands(path, files.get(path))) {
      const run = command.trim()
      if (run !== '' && !(run.length <= MAX_GYP_ASK && GYP_ASKS.test(run))) commands.push({ path, command })
      if (commands.length >= NPM_MAX_FOUND) return commands
    }
  }
  return commands
}
