// A team's reports tell the same few values over and over across their many
// findings: their severity, model, type and effort, the files they are in,
// their packages, repositories and bundles; and each finding tells the same
// few field names. A team response (server-managed/team-reports.ts) sends
// each once, read back as it is read (client/managed/session.js):
//
// - `values`: by field, the values told of it, the most told first, so that
//   the commonest are a single digit, and each place one is told as its index
//   there. A field is pooled where that sends fewer characters than its
//   values in place, and then every value it is told but null is an index: a
//   report's own `repo`, its data's own fields (but its entries and links)
//   and its findings'.
// - `keys`: the field names of its findings, by shape, the most told first,
//   and each finding as an array, its shape's index there and then its
//   values in that shape's order. An entry of a report's data that is an
//   array is a group of them; anything in a group that is not a finding is
//   sent as `[-1, it]`.

// A report's data's fields holding its entries and links, never pooled.
const STRUCTURE = new Set(['findings', 'groups', 'links'])
const NOT_A_FINDING = -1

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const entriesKey = data => Array.isArray(data?.findings) ? 'findings' : Array.isArray(data?.groups) ? 'groups' : null
const findingsOf = data => { const key = entriesKey(data); return key ? data[key].flat().filter(isObject) : [] }
// A finding's fields as JSON writes them: those holding a value.
const fieldsOf = finding => Object.keys(finding).filter(field => finding[field] !== undefined)

// Values as they are counted, each kept by itself: a string as it is, and
// anything else by its JSON. The most told first, then the first told.
function counter() {
  const others = new Map(), strings = new Map()
  let seen = 0
  const entryOf = (value, create) => {
    const map = typeof value === 'string' ? strings : others
    const key = typeof value === 'string' ? value : JSON.stringify(value)
    let entry = map.get(key)
    if (!entry && create) map.set(key, entry = { value, count: 0, first: seen++, size: typeof value === 'string' ? JSON.stringify(value).length : key.length, index: -1 })
    return entry
  }
  return {
    count(value) { entryOf(value, true).count++ },
    index: value => entryOf(value, false).index,
    ranked() {
      const entries = [...strings.values(), ...others.values()].toSorted((a, b) => b.count - a.count || a.first - b.first)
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

// `reports` as a team response sends them, `{ id, filename, repo, data, ... }`
// each: copies, their values pooled in `values` (null where none is) and their
// findings shaped by `keys` (null where there are none), the reports
// themselves left as they are.
export function packTeamReports(reports) {
  const fields = new Map(), shapes = counter()
  const count = (field, value) => {
    if (value == null) return
    let values = fields.get(field)
    if (!values) fields.set(field, values = counter())
    values.count(value)
  }
  for (const report of reports) {
    count('repo', report.repo)
    if (!isObject(report.data)) continue
    for (const field in report.data) if (!STRUCTURE.has(field)) count(field, report.data[field])
    for (const finding of findingsOf(report.data)) {
      const named = fieldsOf(finding)
      shapes.count(named)
      for (const field of named) count(field, finding[field])
    }
  }
  const values = {}
  for (const [field, counted] of fields) {
    const entries = counted.ranked()
    let inline = 0, pooled = JSON.stringify(field).length + 3 + entries.length
    for (const [index, entry] of entries.entries()) { inline += entry.count * entry.size; pooled += entry.size + entry.count * String(index).length }
    if (pooled < inline) put(values, field, entries.map(entry => entry.value))
    else fields.delete(field)
  }
  const keys = shapes.ranked().map(entry => entry.value)
  const sent = (field, value) => value != null && fields.has(field) ? fields.get(field).index(value) : value
  const finding = value => {
    const named = fieldsOf(value)
    return [shapes.index(named), ...named.map(field => sent(field, value[field]))]
  }
  const entry = value => Array.isArray(value) ? value.map(inGroup => isObject(inGroup) ? finding(inGroup) : [NOT_A_FINDING, inGroup])
    : isObject(value) ? finding(value) : value
  return {
    values: fields.size > 0 ? values : null,
    keys: keys.length > 0 ? keys : null,
    reports: reports.map(report => {
      const copy = { ...report }
      if (report.repo != null) copy.repo = sent('repo', report.repo)
      if (!isObject(report.data)) return copy
      copy.data = { ...report.data }
      for (const field in report.data) if (!STRUCTURE.has(field) && fields.has(field)) put(copy.data, field, sent(field, report.data[field]))
      const key = entriesKey(report.data)
      if (key) copy.data[key] = report.data[key].map(entry)
      return copy
    }),
  }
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
