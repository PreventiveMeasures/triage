// What the reports of the repositories a risk scan lists tell of their
// advisories (doc/bundles.md): a finding on one proves its code reached,
// wherever it is shown; a `dependencies` row's verdict may prove it isn't
// (unreachable, untriggerable or insignificant), of what Stasis builds alone,
// as only their bundles are analyzed.
import { findingTitle } from '@preventive/report'
import { advisedFindings, advisoryIds } from '../../common/advisory-links.js'
import { advisedPackage, stampedRepo } from '../../common/finding-repo.js'
import { fetchReports } from '../../client/managed/session.js'
import { request } from './bundle-data.js'

// Reports asked for at once, and their stored bytes at most, a batch over
// the bytes alone where one report is.
const BATCH_REPORTS = 50
const BATCH_BYTES = 64 * 1024 * 1024

// The catalog's reports of `repoIds` (a Set), those visible to teams alone,
// as a hidden one vouches for nothing yet, links files aside; each as the
// reader may see it.
export async function fetchRiskReports(repoIds, signal) {
  const catalog = await request('/api/admin/reports', {}, response => response.json(), signal)
  const listed = (catalog.reports ?? []).filter(report => report.visible && repoIds.has(report.repoId) && report.analyzer !== 'links')
  const batches = []
  for (const report of listed) {
    const last = batches.at(-1)
    if (last && last.length < BATCH_REPORTS && last.bytes + report.byteSize <= BATCH_BYTES) {
      last.push(report)
      last.bytes += report.byteSize
    } else batches.push(Object.assign([report], { bytes: report.byteSize }))
  }
  const reports = []
  for (const batch of batches) {
    const loaded = await fetchReports(batch.map(report => report.id), { signal })
    signal?.throwIfAborted()
    if (!loaded) throw new Error('The reports couldn’t be had.')
    for (const [at, { data, repo }] of loaded.entries()) {
      const { id, filename, analyzer, uploadedAt } = batch[at]
      reports.push({ id, filename, analyzer: analyzer ?? null, uploadedAt, data, repo })
    }
  }
  return reports
}

// What a row's verdict proves of its advisory: the first of its code not
// reached, not triggered, or of no consequence; null where none is.
export const VERDICTS = { unreachable: 'Unreachable', untriggerable: 'Untriggerable', insignificant: 'Insignificant' }
const provenNot = row => row.reachable === false ? 'unreachable' : row.triggerable === false ? 'untriggerable' : row.significant === false ? 'insignificant' : null

// The npm package a finding or row is on: its advisory's, else the finding's
// own npm package's; null where neither says (any), false where its advisory
// is of another ecosystem.
function npmName(advised, finding) {
  if (advised) return advised.ecosystem === 'npm' && advised.name
  const name = finding?.package?.npm?.name
  return typeof name === 'string' && name !== '' ? name : null
}

// Of `reports` (`{ id, filename, analyzer, uploadedAt, repo, data }`), each finding on
// an advisory (advisedFindings) and each `dependencies` row, where it is
// (stampedRepo), with its advisory's ids and its npm package.
export function reportProofs(reports) {
  const findings = [], verdicts = []
  for (const report of reports) {
    for (const { finding, ids, advised, github, directory } of advisedFindings(report.data, report.repo)) {
      const name = npmName(advised, finding)
      if (github && name !== false) findings.push({ report, finding, ids, name, github, directory })
    }
    for (const [at, row] of (Array.isArray(report.data?.dependencies) ? report.data.dependencies : []).entries()) {
      const ids = advisoryIds(row?.advisory)
      if (ids.length === 0) continue
      const name = npmName(advisedPackage(row), null), { github, directory } = stampedRepo(row, report.repo)
      if (github && name !== false) verdicts.push({ report, at, row, proven: provenNot(row), ids, name, github, directory })
    }
  }
  return { findings, verdicts }
}

const dirOf = path => path.slice(0, Math.max(path.lastIndexOf('/'), 0))
const within = (dir, parent) => parent === '' || dir === parent || dir.startsWith(`${parent}/`)

// The lockfiles a repository's directory installs from, as `usedIn` names
// them: those a stasis.config.json there names, else the nearest at or above
// it, as a workspace's is its root's; else those under it.
export function lockfilesAt(repo, directory) {
  const paths = [...repo.lockfiles?.keys() ?? []]
  const named = [...repo.stasis?.configs?.values() ?? []].filter(config => config.lockfiles && dirOf(config.path) === directory).flatMap(config => config.lockfiles)
  const above = paths.filter(path => within(directory, dirOf(path))), nearest = Math.max(...above.map(path => dirOf(path).length))
  const at = named.length > 0 ? named : above.length > 0 ? above.filter(path => dirOf(path).length === nearest) : paths.filter(path => within(dirOf(path), directory))
  return [...new Set(at)].map(path => `${repo.fullName}/${path}`)
}

// The proofs by where (`usedIn`) and advisory id, of the repositories
// scanned (`repos`, as _repos holds them).
export function proofsByPlace({ findings, verdicts }, repos) {
  const byName = new Map([...repos].map(repo => [repo.fullName.toLowerCase(), repo]))
  const index = new Map(), places = new Map()
  const add = (proof, kind) => {
    const repo = byName.get(proof.github.toLowerCase())
    if (!repo) return
    const key = `${repo.id}\0${proof.directory}`
    const at = places.get(key) ?? places.set(key, lockfilesAt(repo, proof.directory)).get(key)
    for (const usedIn of at) {
      for (const id of proof.ids) {
        const told = index.get(`${usedIn}\0${id}`) ?? index.set(`${usedIn}\0${id}`, { findings: [], verdicts: [] }).get(`${usedIn}\0${id}`)
        told[kind].push(proof)
      }
    }
  }
  for (const proof of findings) add(proof, 'findings')
  for (const proof of verdicts) add(proof, 'verdicts')
  return index
}

// The ids an advisory row of the page is known by: its own, its GHSA and
// its aliases, as advisoryIds writes them.
const rowIds = row => [...new Set([row.id, row.ghsa, ...row.aliases ?? []].flatMap(id => advisoryIds({ id })))]

// What `index` tells of an npm advisory `row` at `usedIn`: the findings on
// it there, each once, and the latest report's verdict (the last row of it
// there), which `verdicts` asks for alone, and which a finding overrules;
// null where neither is told.
export function proofAt(index, row, usedIn, verdicts = false) {
  const findings = new Map(), told = []
  for (const id of rowIds(row)) {
    const at = index.get(`${usedIn}\0${id}`)
    for (const proof of at?.findings ?? []) if (proof.name === null || proof.name === row.name) findings.set(`${proof.report.id}\0${proof.finding.id}`, proof)
    if (verdicts) for (const proof of at?.verdicts ?? []) if (proof.name === null || proof.name === row.name) told.push(proof)
  }
  const latest = told.reduce((last, proof) => !last || proof.report.uploadedAt > last.report.uploadedAt
    || (proof.report.uploadedAt === last.report.uploadedAt && proof.report.id === last.report.id && proof.at > last.at) ? proof : last, null)
  const verdict = findings.size === 0 && latest?.proven ? latest : null
  return findings.size === 0 && !verdict ? null : { findings: [...findings.values()], verdict }
}

// A finding's title, for its chip's tooltip.
export const proofTitle = proof => findingTitle(proof.finding) || proof.finding.id
