// Dependencies worth a look: ones npm fetches from outside its registry, and
// ones nothing imports, which npm installs anyway, running their install
// scripts, as a dependency added only to run them would be.
import { isNpmPackageName } from '../../common/managed/npm-packages.js'
import { NPM_PROSE } from '../files/readability.js'
import { npmAlias, npmDependencySource, npmRegistrySpec } from './specs.js'
import { npmInstallScripts } from './install-scripts.js'

const NPM_DEPENDENCY_KINDS = [['dependencies', null], ['peerDependencies', 'peer'], ['optionalDependencies', 'optional']]

// The registry package npm installs for a spec (an alias's target), or null
// where it installs none from the registry.
function opensOf(name, range) {
  const opens = npmAlias(range)?.name ?? name
  return isNpmPackageName(opens) && npmRegistrySpec(range) ? opens : null
}

// By name, then kind, as npmDependencies lists them.
export const npmDependencyOrder = (a, b) => a.name.localeCompare(b.name) || (a.kind ?? '').localeCompare(b.kind ?? '')

// `{ name, range, kind, opens }` in name order: `kind` null, 'peer' or
// 'optional'; `opens` the registry package the viewer opens (opensOf).
export function npmDependencies(manifest) {
  const rows = []
  for (const [field, kind] of NPM_DEPENDENCY_KINDS) {
    for (const [name, range] of Object.entries(manifest?.[field] ?? {})) rows.push({ name, range, kind, opens: opensOf(name, range) })
  }
  return rows.toSorted(npmDependencyOrder)
}

// By name and kind.
export function npmDependencyChanges(base, other) {
  const index = manifest => new Map(npmDependencies(manifest).map(row => [`${row.kind ?? ''}\0${row.name}`, row]))
  const after = index(other), before = index(base)
  const added = [], changed = [], removed = []
  for (const [key, { name, kind, range, opens }] of before) {
    const next = after.get(key)
    if (!next) removed.push({ key, name, kind, range, opens })
    else if (next.range !== range) changed.push({ key, name, kind, from: range, to: next.range, opens: next.opens })
  }
  for (const [key, { name, kind, range, opens }] of after) if (!before.has(key)) added.push({ key, name, kind, range, opens })
  return { removed, added, changed }
}

// Whether a changed row's spec now installs another registry package than it
// did: an alias re-pointed (`crypto-js` to `npm:plain-crypto-js@…`), or one
// npm fetched from elsewhere before. Code names it as it did, so only its
// spec tells.
export const npmDependencyRepointed = ({ name, from, opens }) => opens !== null && opens !== opensOf(name, from)

// Files no import is read from: prose but MDX (which imports what it
// renders), source maps and lockfiles (which name everything), and package.json.
const MDX = /\.mdx$/iu
const NO_IMPORTS = /(?:\.map|(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml))$/iu
// A quoted name or path (webpack's `~` aside), ended by a quote (escaped too,
// as in binding.gyp's `require(\'nan\')`) or a template's `${`.
const QUOTED = /["'`]~?([\w@./-]+)(\\?["'`]|\$\{)?/gu

// One cached pass per version: `whole` names (`'name'`, `"name/sub"`), `parts`
// ending in `-` or `/` that a package builds a platform's name from
// (`` `@rollup/rollup-${platform}` ``), and the install script `commands`.
const importsByVersion = new WeakMap()
function importsOf({ json, npm }) {
  let found = importsByVersion.get(json)
  if (found) return found
  const sources = json.sources ?? [], texts = json.sourcesContent ?? []
  found = { whole: new Set(), parts: new Set(), commands: npmInstallScripts(npm?.manifest, sources).map(([, command]) => command) }
  for (const [i, path] of sources.entries()) {
    if (typeof texts[i] !== 'string' || path === 'package.json' || (NPM_PROSE.test(path) && !MDX.test(path)) || NO_IMPORTS.test(path)) continue
    for (const [, run, end] of texts[i].matchAll(QUOTED)) {
      if (end && '-/'.includes(run.at(-1))) found.parts.add(run)
      if (end && end !== '${') found.whole.add(run)
      for (let at = run.indexOf('/'); at !== -1; at = run.indexOf('/', at + 1)) found.whole.add(run.slice(0, at))
    }
  }
  importsByVersion.set(json, found)
  return found
}

// As a word, or as the package a `node_modules/` path leads into; not as part
// of another path (`node scripts/name.js`, `node_modules/@scope/name`).
function commandNames(command, name) {
  for (let at = command.indexOf(name); at !== -1; at = command.indexOf(name, at + 1)) {
    const before = command.slice(0, at)
    if ((!/[\w@./-]$/u.test(before) || /node_modules\/(?:\.bin\/)?$/u.test(before)) && !/^[\w.-]/u.test(command.slice(at + name.length))) return true
  }
  return false
}

// The registry package npm installs for a spec, or null for none.
const installsAs = (name, spec) => npmRegistrySpec(spec) ? npmAlias(spec)?.name ?? name : null

// A deprecated DefinitelyTyped stub (`@types/mkdirp` 2.0.0): depends on the
// package it types, with only prose beside its package.json.
const typesOf = name => `@types/${name.startsWith('@') ? name.slice(1).replace('/', '__') : name}`
const typesStubOf = ({ json, npm }, name, spec) => npm?.name === typesOf(name) && installsAs(name, spec) === name
  && (json.sources ?? []).every(path => path === 'package.json' || (NPM_PROSE.test(path) && !MDX.test(path)))

// Whether no code file or install script imports a dependency; never where
// files weren't read. Exempt: peers, `@types/`, tslib (a third of popular
// packages name it with helpers inlined), and a types stub's package.
export function npmDependencyUnimported(details, { name, kind, range, to }) {
  const installs = installsAs(name, to ?? range)
  if (!details?.json || kind === 'peer' || (name.startsWith('@types/') && installs?.startsWith('@types/')) || (name === 'tslib' && installs === 'tslib')
    || typesStubOf(details, name, to ?? range)) return false
  const { whole, parts, commands } = importsOf(details)
  return !whole.has(name) && ![...name.slice(1).matchAll(/[-/]/gu)].some(({ index }) => parts.has(name.slice(0, index + 2)))
    && !commands.some(command => commandNames(command, name))
}

// Whether an unimported dependency counts toward risk: not lodash, kept long
// after code stops importing it, nor Babel presets, which configs name by string.
export function npmUnusedDependencyCounted({ name, range }) {
  const installs = installsAs(name, range)
  return !(name === 'lodash' && installs === 'lodash') && !(name.startsWith('@babel/preset-') && installs?.startsWith('@babel/preset-'))
}

const SOURCE_NAMES = new Map([['URL', 'a URL'], ['git', 'a git repository']])

// `{ check, label, tooltip }` tags: `source` and `unimported`. Against `was`
// (npmDependencySpecs), only for a new spec or a new dependency.
export function npmDependencyFlags(details, row, was = null) {
  const spec = row.to ?? row.range
  const source = npmDependencySource(spec)
  return [
    ...source && was?.get(row.name) !== spec ? [{ check: 'source', label: 'non-registry', tooltip: `From ${SOURCE_NAMES.get(source) ?? source}, not npm's registry: ${spec}` }] : [],
    ...!was?.has(row.name) && npmDependencyUnimported(details, row) ? [{ check: 'unimported', label: 'unimported',
      tooltip: `${was ? `New in ${details.npm?.version}, and nothing of it` : `Nothing of ${details.npm?.version}`} imports it: no code file names it as an import would, nor does an install script` }] : [],
  ]
}

export const npmDependencySpecs = manifest => new Map(NPM_DEPENDENCY_KINDS.flatMap(([field]) => Object.entries(manifest?.[field] ?? {})))

// npmDependencyChanges' added and changed rows with their `flags`; `base`
// null for none.
export function npmFlagDependencyChanges({ removed, added, changed }, base, other) {
  const was = base ? npmDependencySpecs(base.npm?.manifest) : null
  const flag = row => ({ ...row, flags: npmDependencyFlags(other, row, was) })
  return { removed, added: added.map(flag), changed: changed.map(flag) }
}
