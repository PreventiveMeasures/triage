// A risk scan's lines (server-managed/repository-risk-lines.ts) as they are sent. The rows
// lines hold (a lockfile's packages, advisories, what a Stasis build reaches) are mostly the
// same from one repository to the next: each is sent once, in `rows` of the first line
// holding it, and by its number, counted across the scan, wherever a line holds it. A line
// told anew just as it was kept is sent as `{ again }`, the number of that kept line.

// A line with each list of rows it holds as `of` gives it.
function withRows(line, of) {
  if (line.type === 'lockfile' && line.packages) return { ...line, packages: of(line.packages) }
  if (line.type === 'advisories' && line.advisories) return { ...line, advisories: of(line.advisories) }
  if (line.type !== 'stasis' || !line.configs) return line
  return { ...line, configs: line.configs.map(config => ({ ...config, ...config.dependencies && { dependencies: of(config.dependencies) }, ...config.advised && { advised: of(config.advised) } })) }
}

// The lines kept of a repository, and what each tells of: the last told of it stands.
const KEPT_TYPES = new Set(['repo', 'lockfile', 'advisories', 'stasis', 'workflows', 'workflow'])
const placeOf = ({ type, id, repo, path }) => JSON.stringify([type, repo ?? id, path])

// Each line of one response, in order, as it is sent.
export function riskLinePacker() {
  const kept = new Map(), lists = new WeakMap(), numbers = new Map()
  let count = 0
  return line => {
    if (!KEPT_TYPES.has(line.type)) return line
    const { kept: at, ...told } = line, rows = []
    const packed = withRows(told, all => lists.get(all) ?? lists.set(all, all.map(row => {
      const key = JSON.stringify(row), known = numbers.get(key)
      if (known !== undefined) return known
      rows.push(row)
      numbers.set(key, numbers.size)
      return numbers.size - 1
    })).get(all))
    const place = placeOf(line), text = JSON.stringify(packed)
    if (at !== undefined) kept.set(place, { number: count++, text })
    else if (kept.get(place)?.text === text) return { again: kept.get(place).number }
    return { ...packed, ...at !== undefined && { kept: at }, ...rows.length > 0 && { rows } }
  }
}

// The same lines read back, a server's that packs none as they are. Rows alike are one
// object, and a line told `again` holds the very lists its kept one did.
export function riskLineReader() {
  const kept = [], rows = []
  return ({ rows: more = [], ...sent }) => {
    if (sent.again !== undefined) return { ...kept[sent.again] }
    for (const row of more) rows.push(row)
    const line = withRows(sent, all => all.map(row => typeof row === 'number' ? rows[row] : row))
    if (line.kept !== undefined && KEPT_TYPES.has(line.type)) {
      const { kept: _at, ...told } = line
      kept.push(told)
    }
    return line
  }
}
