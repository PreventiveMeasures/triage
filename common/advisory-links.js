import { reportEntries } from '@preventive/report'
import { advisedPackage, stampedRepo } from './finding-repo.js'

// The ids an advisory is known by, its GHSA and the id it is filed by
// (`GHSA-…`, `MAL-…`, `npm:…`), in either shape (advisedPackage): a GHSA or a
// CVE in the case GitHub writes it, matched in any.
const canonical = id => /^ghsa-/iu.test(id) ? `GHSA-${id.slice(5).toLowerCase()}` : /^cve-/iu.test(id) ? id.toUpperCase() : id
export function advisoryIds(advisory) {
  const ids = [advisory?.ghsa, advisory?.id].filter(id => typeof id === 'string' && id.trim() !== '').map(id => canonical(id.trim()))
  return [...new Set(ids)]
}

// An entry's advisory ids, package and place (stampedRepo); null on no advisory.
function onAdvisory(entry, repo) {
  const ids = advisoryIds(entry?.advisory)
  return ids.length > 0 ? { ids, advised: advisedPackage(entry), ...stampedRepo(entry, repo) } : null
}

// A report's `dependencies` rows on an advisory.
export function advisedRows(data, repo) {
  return (Array.isArray(data?.dependencies) ? data.dependencies : []).flatMap(row => {
    const on = onAdvisory(row, repo)
    return on ? [{ row, ...on }] : []
  })
}

// Findings on an advisory, by their own `advisory` or a `dependencies` row
// naming them (`finding`), at the row's place.
export function advisedFindings(data, repo) {
  const all = (reportEntries(data) ?? []).flat().filter(f => typeof f?.id === 'string' && f.id !== '')
  const told = all.flatMap(finding => {
    const on = onAdvisory(finding, repo)
    return on ? [{ finding, ...on }] : []
  })
  const naming = advisedRows(data, repo).filter(({ row }) => typeof row?.finding === 'string')
  if (naming.length === 0) return told
  const byId = new Map(all.map(f => [f.id, f]))
  for (const { row, ...on } of naming) if (byId.has(row.finding)) told.push({ finding: byId.get(row.finding), ...on })
  return told
}

// Findings on one advisory of one package, repository and directory are one
// issue found again, grouped by what they share so two sharing only an id with
// a third link through it (as server-managed/link-reports.ts links duplicates).
export function advisoryLinker() {
  const groups = new Map()
  return {
    add(data, repo) {
      for (const { finding: { id }, ids: advisories, advised, github, directory } of advisedFindings(data, repo)) {
        if (!github) continue
        const where = `${github.toLowerCase()}\0${directory}`
        // A package by its ecosystem too: npm's `log` is not cargo's.
        const pkg = advised ? `${advised.ecosystem}\0${advised.name}` : '\0'
        for (const advisory of advisories) {
          const key = `${where}\0${pkg}\0${advisory}`
          const ids = groups.get(key) ?? groups.set(key, new Set()).get(key)
          ids.add(id)
        }
      }
    },
    links: () => [...groups.values()].filter(ids => ids.size >= 2).map(ids => [...ids]),
  }
}

// The same of `reports` (`{ data, repo }`) at once.
export function advisoryLinks(reports) {
  const linker = advisoryLinker()
  for (const { data, repo } of reports) linker.add(data, repo)
  return linker.links()
}
