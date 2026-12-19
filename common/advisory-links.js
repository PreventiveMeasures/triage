import { repoDirectory, reportEntries, reportRepoGithub } from '@preventive/report'
import { advisedPackage } from './finding-repo.js'

// The ids an advisory is known by, its GHSA and the id it is filed by
// (`GHSA-…`, `MAL-…`, `npm:…`), in either shape (advisedPackage): a GHSA or a
// CVE in the case GitHub writes it, matched in any.
const canonical = id => /^ghsa-/iu.test(id) ? `GHSA-${id.slice(5).toLowerCase()}` : /^cve-/iu.test(id) ? id.toUpperCase() : id
export function advisoryIds(advisory) {
  const ids = [advisory?.ghsa, advisory?.id].filter(id => typeof id === 'string' && id.trim() !== '').map(id => canonical(id.trim()))
  return [...new Set(ids)]
}

// Findings on one advisory of one package (of one ecosystem, the legacy
// shape's npm's), in reports on one repository and directory, are one issue
// found again: linked as a links document links duplicates
// (server-managed/link-reports.ts), each group by what they share, so that two
// sharing only an id with a third are linked through it. The repository is
// the report's (`repo`), never a finding's own, which names the upstream of a
// dependency's file; a report on none links none. Reports are `add`ed one at a
// time, read as they come, and `links()` their groups.
export function advisoryLinker() {
  const groups = new Map()
  return {
    add(data, repo) {
      const github = reportRepoGithub({ repo: { github: repo?.github } })
      if (!github) return
      const where = `${github.toLowerCase()}\0${repoDirectory(repo)}`
      for (const finding of (reportEntries(data) ?? []).flat()) {
        const id = finding?.id
        if (typeof id !== 'string' || id === '') continue
        // A package by its ecosystem too: npm's `log` is not cargo's.
        const advised = advisedPackage(finding), pkg = advised ? `${advised.ecosystem}\0${advised.name}` : '\0'
        for (const advisory of advisoryIds(finding.advisory)) {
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
