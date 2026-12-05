// How a built file names its source map, and what a source map is, shared by
// npm/compare.js and common/pretty-sourcemap.js.

// A `sourceMappingURL` comment and no more, on a file's last line.
const SOURCE_MAP_FILE = /^\s*(?:\/\/[#@] sourceMappingURL=(\S+)|\/\*[#@] sourceMappingURL=(\S+?)\s*\*\/)\s*$/u
// A relative map name a build writes (`a.js.map`, `../maps/a.map`), read alike
// by browsers: no URL, root path, escape or backslash.
const MAP_NAME = /^(?:[\w.~@+-]+\/)*[\w.~@+-]+\.map$/u

// The MAP_NAME a file's last line names, or null.
export function mapNamed(text) {
  if (typeof text !== 'string') return null
  const trimmed = text.trimEnd()
  const directive = SOURCE_MAP_FILE.exec(trimmed.slice(trimmed.lastIndexOf('\n') + 1))
  const name = directive?.[1] ?? directive?.[2]
  return name && MAP_NAME.test(name) ? name : null
}

// The path `name` names from beside `file`, or null for one above the root.
export function besideFile(file, name) {
  const parts = file.split('/').slice(0, -1)
  for (const part of name.split('/')) {
    if (part === '..') {
      if (parts.length === 0) return null
      parts.pop()
    } else if (part !== '.') parts.push(part)
  }
  return parts.join('/')
}

// JSON with `mappings`, or an indexed map whose `sections` each have their own.
export function isSourceMap(text) {
  try {
    const json = JSON.parse(text)
    return typeof json?.mappings === 'string'
      || (Array.isArray(json?.sections) && json.sections.length > 0 && json.sections.every(section => typeof section?.map?.mappings === 'string'))
  } catch { return false }
}
