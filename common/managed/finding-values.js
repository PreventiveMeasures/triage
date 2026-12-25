// A team response sends values its reports repeat across findings once: by field
// in `values`, each place one appears sent as its index, and findings' field
// names by shape in `keys`, a finding sent as `[shape index, ...values]`.

// A report's data's fields holding its entries and links, never pooled.
const STRUCTURE = new Set(['findings', 'groups', 'links'])
const NOT_A_FINDING = -1

// As JSON writes one: neither null nor an array.
export const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
// The field a report's data holds its entries in; null for one of none.
export const entriesKey = data => Array.isArray(data?.findings) ? 'findings' : Array.isArray(data?.groups) ? 'groups' : null
const findingsOf = data => { const key = entriesKey(data); return key ? data[key].flat().filter(isObject) : [] }
// A finding's fields as JSON writes them: those holding a value.
const fieldsOf = finding => Object.keys(finding).filter(field => finding[field] !== undefined)

// Values as they are counted, each kept by itself: an object by its JSON, and
// anything else as it is, a string's size the least its JSON takes. The most
// told first, then the first told.
function counter() {
  const objects = new Map(), plain = new Map()
  let seen = 0
  const entryOf = (value, create) => {
    const isPlain = typeof value !== 'object'
    const key = isPlain ? value : JSON.stringify(value), map = isPlain ? plain : objects
    let entry = map.get(key)
    if (!entry && create) map.set(key, entry = { value, count: 0, first: seen++, size: typeof value === 'string' ? value.length + 2 : String(key).length, index: -1 })
    return entry
  }
  return {
    count(value) { entryOf(value, true).count++ },
    index: value => entryOf(value, false).index,
    ranked() {
      const entries = [...plain.values(), ...objects.values()].toSorted((a, b) => b.count - a.count || a.first - b.first)
      for (const [index, entry] of entries.entries()) entry.index = index
      return entries
    },
  }
}

// A field set as JSON.parse sets it: an own field, whatever its name.
function put(record, field, value) {
  if (field === '__proto__') Object.defineProperty(record, field, { value, enumerable: true, writable: true, configurable: true })
  else record[field] = value
}

// Packs a team's reports one at a time, so that a caller can do other work
// between them: `count` each, ask for their `pools` once all are, then `pack` each.
export function teamReportPacker() {
  const fields = new Map(), shapes = counter()
  const count = (field, value) => {
    if (value == null) return
    let values = fields.get(field)
    if (!values) fields.set(field, values = counter())
    values.count(value)
  }
  const sent = (field, value) => value != null && fields.has(field) ? fields.get(field).index(value) : value
  const finding = value => {
    const named = fieldsOf(value)
    return [shapes.index(named), ...named.map(field => sent(field, value[field]))]
  }
  const entry = value => Array.isArray(value) ? value.map(inGroup => isObject(inGroup) ? finding(inGroup) : [NOT_A_FINDING, inGroup])
    : isObject(value) ? finding(value) : value
  return {
    count(report) {
      count('repo', report.repo)
      if (!isObject(report.data)) return
      for (const field in report.data) if (!STRUCTURE.has(field)) count(field, report.data[field])
      for (const each of findingsOf(report.data)) {
        const named = fieldsOf(each)
        shapes.count(named)
        for (const field of named) count(field, each[field])
      }
    },
    // `values` and `keys` are null where nothing is pooled or shaped.
    pools() {
      const values = {}
      for (const [field, counted] of fields) {
        const entries = counted.ranked()
        let inline = 0, pooled = JSON.stringify(field).length + 3 + entries.length
        for (const [index, { count: told, size }] of entries.entries()) { inline += told * size; pooled += size + told * String(index).length }
        if (pooled < inline) put(values, field, entries.map(({ value }) => value))
        else fields.delete(field)
      }
      const keys = shapes.ranked().map(({ value }) => value)
      return { values: fields.size > 0 ? values : null, keys: keys.length > 0 ? keys : null }
    },
    // A copy, the report itself left as it is.
    pack(report) {
      const copy = { ...report }
      if (report.repo != null) copy.repo = sent('repo', report.repo)
      if (!isObject(report.data)) return copy
      copy.data = { ...report.data }
      for (const field in report.data) if (!STRUCTURE.has(field) && fields.has(field)) put(copy.data, field, sent(field, report.data[field]))
      const key = entriesKey(report.data)
      if (key) copy.data[key] = report.data[key].map(entry)
      return copy
    },
  }
}

// Copies of `reports` as a team response sends them, with their pools.
export function packTeamReports(reports) {
  const packer = teamReportPacker()
  for (const report of reports) packer.count(report)
  return { ...packer.pools(), reports: reports.map(packer.pack) }
}

// A report of a team response, as read, given the response's `values` and
// `keys`: its findings objects again, their values in place of their index;
// one sent without either as it is. Null where its findings cannot be read.
export function unpackTeamReport(report, { values = null, keys = null } = {}) {
  if (!isObject(report)) return report
  const pools = new Map(isObject(values) ? Object.entries(values).filter(([, list]) => Array.isArray(list)) : [])
  const shaped = Array.isArray(keys)
  let readable = true
  const value = (field, sent) => Number.isInteger(sent) && pools.has(field) ? pools.get(field)[sent] : sent
  const expanded = record => { for (const [field, list] of pools) if (Number.isInteger(record[field])) put(record, field, list[record[field]]); return record }
  const tuple = sent => {
    const named = keys[sent[0]]
    if (!Array.isArray(named) || named.length !== sent.length - 1) { readable = false; return null }
    const read = {}
    for (const [index, field] of named.entries()) put(read, field, value(field, sent[index + 1]))
    return read
  }
  const isTuple = sent => shaped && Array.isArray(sent) && Number.isInteger(sent[0])
  const inGroup = sent => isTuple(sent) ? sent[0] === NOT_A_FINDING ? sent[1] : tuple(sent) : isObject(sent) ? expanded(sent) : sent
  const entry = sent => Array.isArray(sent) && !isTuple(sent) ? sent.map(inGroup) : inGroup(sent)
  if (report.repo != null) report.repo = value('repo', report.repo)
  if (!isObject(report.data)) return report
  for (const field in report.data) if (!STRUCTURE.has(field) && pools.has(field)) put(report.data, field, value(field, report.data[field]))
  const key = entriesKey(report.data)
  if (key) report.data[key] = report.data[key].map(entry)
  return readable ? report : null
}
