import { entryGlob, hasNodeModulesSegment, isGlobPattern, sortedByPath } from '@exodus/stasis-core/util'

// stasis.config.json's `entries`, read as Stasis reads them (its readConfigEntries
// is not exported): paths relative to the file's directory, or glob patterns
// standing for the files they match.
export const STASIS_CONFIG = 'stasis.config.json'
export const MAX_STASIS_CONFIG_BYTES = 256 * 1024

const plainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

// `entry` as a path from `directory` ('.' for itself); null where it leaves it.
export function configEntryKey(directory: string, entry: string): string | null {
  if (entry.startsWith('/')) return null
  const base = directory ? directory.split('/') : []
  const parts = [...base]
  for (const part of entry.split('/')) {
    if (part === '' || part === '.') continue
    if (part !== '..') parts.push(part)
    else if (parts.pop() === undefined) return null
  }
  if (base.some((part, i) => parts[i] !== part)) return null
  return parts.slice(base.length).join('/') || '.'
}

// Only a `*` within a name is globbed here: other syntax alone (`app/[id].ts`)
// names its literal path, as Stasis takes a pattern matching nothing; a `**`, or
// other syntax beside a `*` (`src/*.{js,ts}`), is skipped, kept in `unexpanded`.
export type ConfigEntry = { entry: string; key: string; pattern: boolean }
export type ConfigEntries = { file: string; entries: ConfigEntry[]; unexpanded: string[] }

// A trailing `/` would match directories alone.
function patternKind(entry: string): 'path' | 'pattern' | 'none' {
  if (!isGlobPattern(entry) || !entry.includes('*')) return 'path'
  return /\*\*|[?[{]|[!+@*]\(/u.test(entry) || entry.endsWith('/') ? 'none' : 'pattern'
}

// Null where the config has no `entries`; throws where Stasis couldn't read them.
export function parseStasisConfig(text: string, directory = ''): ConfigEntries | null {
  const file = directory ? `${directory}/${STASIS_CONFIG}` : STASIS_CONFIG
  let config: unknown
  try { config = JSON.parse(text) } catch (cause) { throw new Error(`${file} is not valid JSON`, { cause }) }
  const entries = plainObject(config) ? config['entries'] : undefined
  if (entries === undefined) return null
  if (!plainObject(entries)) throw new Error(`${file}: entries must be an object of each entry's stasis bundle options`)
  const named = new Map<string, string>()
  const told: ConfigEntry[] = [], unexpanded: string[] = []
  for (const entry of Object.keys(entries)) {
    const what = `${file}: entries ${JSON.stringify(entry)}`
    const key = configEntryKey(directory, entry)
    if (key === null) throw new Error(`${what}: an entry must be a path relative to the directory of ${STASIS_CONFIG}, within it`)
    // Stasis's refusal of a `.` or `..` in a pattern, as it globs one.
    if (isGlobPattern(entry)) entryGlob(what, entry)
    // Two keys of one path name it twice; two of one pattern match the same
    // paths, or both name the path they are, matching none.
    if (named.has(key)) throw new Error(`${what} names the same entry as ${JSON.stringify(named.get(key))}`)
    named.set(key, entry)
    const kind = patternKind(entry)
    if (kind === 'none') unexpanded.push(entry)
    else told.push({ entry, key, pattern: kind === 'pattern' })
  }
  return { file, entries: told, unexpanded }
}

// A name as a pattern's part matches it, as Node's glob does: each `*` any
// run of characters, but a leading one never a leading `.`.
function partMatcher(part: string): (name: string) => boolean {
  if (!part.includes('*')) return name => name === part
  const text = part.split('*').map(literal => literal.replaceAll(/[$()*+./?[\\\]^{|}]/gu, '\\$&')).join('.*')
  const matcher = new RegExp(`^${part.startsWith('*') ? '(?!\\.)' : ''}${text}$`, 'su')
  return name => matcher.test(name)
}

const matchesPath = (pattern: string, path: string) => {
  const parts = path.split('/'), patternParts = pattern.split('/')
  return !hasNodeModulesSegment(path) && parts.length === patternParts.length && patternParts.every((part, i) => partMatcher(part)(parts[i]!))
}

const twice = (file: string, { entry }: ConfigEntry, { entry: first }: ConfigEntry, path: string) =>
  new Error(`${file}: entries ${JSON.stringify(entry)} names the same entry as ${JSON.stringify(first)}: ${path}`)

// Stasis refuses a config naming an entry twice, so a path named by two
// entries throws.
export function namesEntry({ file, entries }: ConfigEntries, path: string): boolean {
  const naming = entries.filter(({ key, pattern }) => pattern ? matchesPath(key, path) : key === path)
  if (naming.length > 1) throw twice(file, naming[1]!, naming[0]!, path)
  return naming.length > 0
}

export type ConfigListing = readonly { name: string; directory: boolean }[]

// Sorted as Stasis sorts them; the last part may match a directory too.
async function globbed(pattern: string, list: (directory: string) => Promise<ConfigListing | null>): Promise<string[]> {
  const parts = pattern.split('/')
  let found = ['']
  for (const [i, part] of parts.entries()) {
    const last = i === parts.length - 1, matches = partMatcher(part)
    const listings = await Promise.all(found.map(list))
    found = found.flatMap((directory, j) => (listings[j] ?? []).filter(({ name, directory: isDirectory }) =>
      name !== 'node_modules' && (last || isDirectory) && matches(name)).map(({ name }) => directory ? `${directory}/${name}` : name))
  }
  return sortedByPath(found)
}

// Patterns expand in place through `list` ('' for the config's own directory,
// null for none); a path named twice throws, as in Stasis.
export async function configEntries({ file, entries }: ConfigEntries, list: (directory: string) => Promise<ConfigListing | null>): Promise<string[]> {
  const named = new Map<string, ConfigEntry>()
  for (const told of entries) {
    for (const path of told.pattern ? await globbed(told.key, list) : [told.key]) {
      const first = named.get(path)
      if (first !== undefined) throw twice(file, told, first, path)
      named.set(path, told)
    }
  }
  return [...named.keys()]
}

// Whether the stasis.config.json whose text is `text` names the lockfiles Stasis
// lays out (`lockfiles`), beside which it takes no package manager; false where
// Stasis can't read it, for the build to say why.
export function namesLockfiles(text: string): boolean {
  let config: unknown
  try { config = JSON.parse(text) } catch { return false }
  return plainObject(config) && config['lockfiles'] !== undefined
}
