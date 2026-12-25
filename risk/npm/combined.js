// A version's findings against the compared one as one list: what it holds
// always (no change hides it), each change to that folded into its held
// finding at the higher severity, its new rows marked; other changes as they are.
import { SEVERITIES } from '../files/stamps.js'
import { HOST_TAGS } from '../files/hosts.js'
import { npmDependencyFindings } from './compare.js'
import { npmHostFinding } from './held.js'

// `held-non-registry-deps` and `held-unused-deps`.
export const npmHeldDependencyFindings = dependencies => npmDependencyFindings(dependencies, null).map(finding => ({ ...finding, id: `held-${finding.id}` }))

const higher = (a, b) => SEVERITIES[Math.min(SEVERITIES.indexOf(a), SEVERITIES.indexOf(b))]

// Per change id: its held finding, and how the change marks that finding's
// rows. `kept-*` changes mark nothing, their files held already.
const byPath = (rows, key) => new Map(rows.map(row => [row.path, row[key]]))
const marked = (held, rows) => ({ ...held, files: held.files.map(row => rows.has(row.path) ? { ...row, added: rows.get(row.path) } : row) })
const markAdded = (held, change) => marked(held, byPath(change.files, 'added'))
const FOLDS = {
  'runs-code': ['held-runs-code', markAdded],
  'kept-runs-code': ['held-runs-code', held => held],
  credentials: ['held-credentials', markAdded],
  'kept-credentials': ['held-credentials', held => held],
  obfuscated: ['held-obfuscated', (held, change) => marked(held, byPath(change.files, 'obfuscation'))],
  // A bundled package's script the change adds or changes takes its row:
  // `added`, and `was`. The commands new to its gyp files are told only so (`gyp`).
  'install-scripts': ['held-install-scripts', (held, change) => {
    const added = new Map((change.bundled ?? []).map(row => [`${row.path}\0${row.script}`, row]))
    const bundled = held.bundled?.map(row => added.has(`${row.path}\0${row.script}`) ? { ...added.get(`${row.path}\0${row.script}`), added: true } : row)
    return { ...held, ...bundled ? { bundled } : {}, ...change.gyp?.length > 0 ? { gyp: change.gyp } : {}, flagged: change.flagged, was: [...change.was], ...change.major ? { major: true } : {} }
  }],
  'non-registry-deps': ['held-non-registry-deps', (held, change) => {
    const was = new Map(change.dependencies.map(row => [row.name, row.was]))
    return { ...held, dependencies: held.dependencies.map(row => was.has(row.name) ? { ...row, was: was.get(row.name), added: true } : row) }
  }],
  'unused-deps': ['held-unused-deps', (held, change) => {
    const added = new Set(change.dependencies.map(row => `${row.kind ?? ''}\0${row.name}`))
    return { ...held, dependencies: held.dependencies.map(row => added.has(`${row.kind ?? ''}\0${row.name}`) ? { ...row, added: true } : row) }
  }],
  ...Object.fromEntries([...HOST_TAGS.keys()].map(npmHostFinding).map(id => [id, [`held-${id}`, markAdded]])),
}

// Read before what the version holds; other changes come after.
const FIRST = new Set(['publisher', 'provenance-lost'])

// A change whose held finding is missing is kept as it is.
export function npmCombinedFindings(held, changed) {
  const combined = new Map(held.map(finding => [finding.id, finding]))
  const rest = []
  for (const change of changed) {
    const [id, fold] = FOLDS[change.id] ?? []
    const into = id && combined.get(id)
    if (into) combined.set(id, { ...fold(into, change), severity: higher(into.severity, change.severity) })
    else rest.push(change)
  }
  return [...rest.filter(({ id }) => FIRST.has(id)), ...combined.values(), ...rest.filter(({ id }) => !FIRST.has(id))]
}
