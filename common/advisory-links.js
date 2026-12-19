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

// What a report tells is on an advisory: its findings on one (`advisory`),
// and those its `dependencies` rows say reach one (a row's `finding`, an id
// of one of them), each with the advisory's ids, its package (advisedPackage)
// and where it is: by its own `repo` stamp, else its report's (stampedRepo),
// a row's by the row's.
export function advisedFindings(data, repo) {
  const all = (reportEntries(data) ?? []).flat().filter(f => typeof f?.id === 'string' && f.id !== '')
  const findings = new Map(all.map(f => [f.id, f])), told = []
  const tell = (entry, finding) => {
    const ids = advisoryIds(entry?.advisory)
    if (ids.length > 0) told.push({ finding, ids, advised: advisedPackage(entry), ...stampedRepo(entry, repo) })
  }
  for (const finding of all) tell(finding, finding)
  for (const row of Array.isArray(data?.dependencies) ? data.dependencies : []) {
    if (findings.has(row?.finding)) tell(row, findings.get(row.finding))
  }
  return told
}

// Findings on one advisory of one package (of one ecosystem, the legacy
// shape's npm's), on one repository and directory, are one issue found again:
// linked as a links document links duplicates (server-managed/link-reports.ts),
// each group by what they share, so that two sharing only an id with a third
// are linked through it. Each is where advisedFindings says; one on no
// repository links none. Reports are `add`ed one at a time, read as they
// come, and `links()` their groups.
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
