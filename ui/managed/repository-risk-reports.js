// What reports tell of a risk scan's advisories (doc/bundles.md): findings prove one reached;
// `dependencies` verdicts may prove it isn't, for Stasis builds alone, as only their bundles are analyzed.
// Either may stamp it of denial of service alone (`dosOnly`), on every kind. Of npm's at the lockfiles,
// of other ecosystems' at the stasis.config.json, as the scan tells each.
import { advisedFindings, advisedRows, advisoryIds } from '../../common/advisory-links.js'
import { fetchReportTriage } from '../../client/managed/session.js'
import { fetchReports as fetchCatalog } from './admin-api.js'
import { fetchReports } from './report-data.js'

// Per request; a report over BATCH_BYTES goes alone.
const BATCH_REPORTS = 50
const BATCH_BYTES = 64 * 1024 * 1024

// The catalog's reports of `repoIds` (a Set), those visible to teams alone,
// as a hidden one vouches for nothing yet, links files aside; each as the
// reader may see it.
export async function fetchRiskReports(repoIds, signal) {
  const catalog = await fetchCatalog(signal)
  const listed = (catalog.reports ?? []).filter(report => report.visible && repoIds.has(report.repoId) && report.analyzer !== 'links')
  const batches = []
  for (const report of listed) {
    const last = batches.at(-1)
    if (last && last.reports.length < BATCH_REPORTS && last.bytes + report.byteSize <= BATCH_BYTES) {
      last.reports.push(report)
      last.bytes += report.byteSize
    } else batches.push({ reports: [report], bytes: report.byteSize })
  }
  const reports = []
  for (const batch of batches) {
    signal?.throwIfAborted()
    const loaded = await fetchReports(batch.reports.map(report => report.id))
    if (!loaded) throw new Error('The reports couldn’t be had.')
    reports.push(...loaded.map(({ data, repo }, at) => ({ ...batch.reports[at], data, repo })))
  }
  return reports
}

// What a row's verdict proves of its advisory: the first of its code not
// reached, not triggered, or of no consequence; null where none is.
export const VERDICTS = { unreachable: 'Unreachable', untriggerable: 'Untriggerable', insignificant: 'Insignificant' }
const provenNot = row => row.reachable === false ? 'unreachable' : row.triggerable === false ? 'untriggerable' : row.significant === false ? 'insignificant' : null

// The package a finding or row is on: its advisory's, else the finding's own
// npm package's; npm's of no name where neither says (any of npm's).
function packageOf(advised, finding = null) {
  if (advised) return { ecosystem: advised.ecosystem, name: advised.name }
  const name = finding?.package?.npm?.name
  return { ecosystem: 'npm', name: typeof name === 'string' && name !== '' ? name : null }
}

// Each finding on an advisory and each `dependencies` row, with its advisory's
// ids, npm package and place; verdicts in report upload order (`order`).
export function reportProofs(reports) {
  const findings = [], verdicts = []
  for (const report of reports.toSorted((a, b) => a.uploadedAt - b.uploadedAt)) {
    for (const { finding, ids, advised, github, directory } of advisedFindings(report.data, report.repo)) {
      if (github) findings.push({ report, finding, ids, ...packageOf(advised, finding), github, directory })
    }
    for (const { row, ids, advised, github, directory } of advisedRows(report.data, report.repo)) {
      if (github) verdicts.push({ report, order: verdicts.length, row, proven: provenNot(row), ids, ...packageOf(advised), github, directory })
    }
  }
  return { findings, verdicts }
}

// Triaged as done with; In progress, or none, leaves a finding open.
const RESOLVED = new Set(['fixed', 'invalid', 'deleted', 'ignored'])

// `proofs` (reportProofs), each finding marked `resolved` as its report's triage says; open where that can't be read.
export async function readFindingTriage(proofs, signal) {
  await Promise.all([...Map.groupBy(proofs.findings, proof => proof.report.id)].map(async ([id, ofReport]) => {
    const entries = await fetchReportTriage(id, null, { signal }).catch(() => null)
    for (const proof of ofReport) proof.resolved = RESOLVED.has(entries?.[proof.finding.id]?.triage)
  }))
  return proofs
}

// Whether a place's proofs (proofsOf) hold an open finding, which a Dependabot dismissal doesn't cross out.
export const openFindingAt = proof => Boolean(proof?.findings.some(each => !each.resolved))

// A path's directory, '' the repository's root.
export const dirOf = path => path.slice(0, Math.max(path.lastIndexOf('/'), 0))
const within = (dir, parent) => parent === '' || dir === parent || dir.startsWith(`${parent}/`)

// Of a repository's lockfiles (`paths`), those of the nearest directory at or above `directory` with any.
export function nearestLockfiles(paths, directory) {
  const above = paths.filter(path => within(directory, dirOf(path))), nearest = Math.max(...above.map(path => dirOf(path).length))
  return above.filter(path => dirOf(path).length === nearest)
}

// The lockfiles a repository's directory installs from, as `usedIn` names
// them: those a stasis.config.json there names, else the nearest at or above
// it, as a workspace's is its root's; else those under it.
export function lockfilesAt(repo, directory) {
  const paths = [...repo.lockfiles?.keys() ?? []]
  const named = [...repo.stasis?.configs?.values() ?? []].filter(config => config.lockfiles && dirOf(config.path) === directory).flatMap(config => config.lockfiles)
  const nearest = nearestLockfiles(paths, directory)
  const at = named.length > 0 ? named : nearest.length > 0 ? nearest : paths.filter(path => within(dirOf(path), directory))
  return [...new Set(at)].map(path => `${repo.fullName}/${path}`)
}

// The stasis.config.json files of a repository's directory, as `usedIn` names them.
const configsAt = (repo, directory) => [...repo.stasis?.configs?.keys() ?? []].filter(path => dirOf(path) === directory).map(path => `${repo.fullName}/${path}`)

// The proofs by advisory id, then where (`usedIn`): a directory's lockfiles and
// configs, of the repositories scanned (`repos`, as _repos holds them).
export function proofsByPlace({ findings, verdicts }, repos) {
  const byName = new Map([...repos].map(repo => [repo.fullName.toLowerCase(), repo]))
  const index = new Map(), places = new Map()
  const add = (proof, kind) => {
    const repo = byName.get(proof.github.toLowerCase())
    if (!repo) return
    const key = `${repo.id}\0${proof.directory}`
    const at = places.get(key) ?? places.set(key, [...lockfilesAt(repo, proof.directory), ...configsAt(repo, proof.directory)]).get(key)
    for (const id of proof.ids) {
      const byPlace = index.get(id) ?? index.set(id, new Map()).get(id)
      for (const usedIn of at) {
        const told = byPlace.get(usedIn) ?? byPlace.set(usedIn, { findings: [], verdicts: [] }).get(usedIn)
        told[kind].push(proof)
      }
    }
  }
  for (const proof of findings) add(proof, 'findings')
  for (const proof of verdicts) add(proof, 'verdicts')
  return index
}

// What `index` tells of an advisory `row`, by place, of each id it is known by;
// a proof of it where of its ecosystem and package, or of none named; GitHub's names in any letter case.
const toldOf = (index, row) => [...new Set([row.id, row.ghsa, ...row.aliases ?? []].flatMap(id => advisoryIds({ id })))].flatMap(id => index.get(id) ?? [])
const nameKey = (ecosystem, name) => ecosystem === 'github' ? name.toLowerCase() : name
const onPackage = (proof, row) => proof.ecosystem === (row.ecosystem ?? 'npm')
  && (proof.name === null || nameKey(proof.ecosystem, proof.name) === nameKey(proof.ecosystem, row.name))

// What `index` tells of an advisory `row`, by where (`usedIn`): the findings
// on it there, each once, and, with `verdicts`, the latest report's verdict unless
// a finding overrules it; null where it tells nothing of the row anywhere.
export function proofsOf(index, row, verdicts) {
  const told = toldOf(index, row)
  if (told.length === 0) return null
  return usedIn => {
    const findings = new Map()
    let latest = null
    for (const at of told.map(byPlace => byPlace.get(usedIn)).filter(Boolean)) {
      for (const proof of at.findings) if (onPackage(proof, row)) findings.set(`${proof.report.id}\0${proof.finding.id}`, proof)
      if (verdicts) for (const proof of at.verdicts) if (onPackage(proof, row) && (!latest || proof.order > latest.order)) latest = proof
    }
    const verdict = findings.size === 0 && latest?.proven ? latest : null
    return findings.size === 0 && !verdict ? null : { findings: [...findings.values()], verdict }
  }
}

// Whether an advisory `row` is of denial of service alone, and who says so
// (`by`): false where a finding or `dependencies` row on it where it is used
// stamps `dosOnly: false`, else true where one stamps it true (`report`); else
// as its advisory stamps it (`advisory`, upstream's); null where none does.
export function dosOnlyOf(index, row) {
  const stamps = new Set()
  for (const byPlace of index ? toldOf(index, row) : []) {
    for (const usedIn of row.usedIn) {
      const at = byPlace.get(usedIn)
      for (const proof of at?.findings ?? []) if (onPackage(proof, row)) stamps.add(proof.finding.dosOnly)
      for (const proof of at?.verdicts ?? []) if (onPackage(proof, row)) stamps.add(proof.row.dosOnly)
    }
  }
  if (stamps.has(false) || stamps.has(true)) return { dosOnly: !stamps.has(false), by: 'report' }
  return typeof row.dosOnly === 'boolean' ? { dosOnly: row.dosOnly, by: 'advisory' } : null
}
