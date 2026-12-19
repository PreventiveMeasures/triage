import { reportRepoGithub } from '@preventive/report'
import { sameRepoSlug } from './repo-commit.js'

// The package a finding's advisory is on, in either shape a report gives it:
// `{ ghsa, url, package, ... }`, an npm package's, or @preventive/upstream's
// `{ ecosystem, name, source, id, ... }`. Null for a finding on none.
export function advisedPackage(finding) {
  const advisory = finding?.advisory
  if (typeof advisory?.package === 'string' && advisory.package !== '') return { ecosystem: 'npm', name: advisory.package }
  if (typeof advisory?.name === 'string' && advisory.name !== '' && typeof advisory.ecosystem === 'string') return { ecosystem: advisory.ecosystem, name: advisory.name }
  return null
}

// Older dependency scans name the advised package's repository as a finding's
// own `repo` (`expressjs/body-parser` for `body-parser`), a mistake ignored
// everywhere. A `repo` not named as the package, or the report's own, stays.
// A package named by a path is named by its last part (`@babel/core`,
// composer's `laravel/framework`, a `github` package's `actions/checkout`).
export function ignoresOwnRepo(finding, reportRepo) {
  const advised = advisedPackage(finding)?.name
  const github = finding?.repo?.github
  if (typeof advised !== 'string' || typeof github !== 'string' || github === '') return false
  const slug = reportRepoGithub({ repo: { github } })
  const name = slug?.split('/')[1].toLowerCase()
  if (name !== advised.split('/').at(-1).toLowerCase()) return false
  const ours = typeof reportRepo === 'string' && reportRepo !== '' ? reportRepoGithub({ repo: { github: reportRepo } }) ?? reportRepo : ''
  return !sameRepoSlug(slug, ours)
}

// The finding as the app reads it: without that `repo`, marked `_repoIgnored`.
export function dropForeignRepo(finding, reportRepo) {
  if (!ignoresOwnRepo(finding, reportRepo)) return finding
  const { repo: _ignored, ...rest } = finding
  return { ...rest, _repoIgnored: true }
}

// Managed mode is stricter, as a finding's repository decides what a viewer
// without dependency access may see: a finding on an advisory on its own npm
// package keeps its `repo` only when that is one of `ours` (ourRepoSlugs).
export function isStrayRepo(finding, ours) {
  const name = finding?.package?.npm?.name
  const advised = advisedPackage(finding)
  const github = finding?.repo?.github
  if (typeof name !== 'string' || name === '' || advised?.ecosystem !== 'npm' || advised.name !== name || typeof github !== 'string' || github === '') return false
  return !ours.has((reportRepoGithub({ repo: { github } }) ?? github).toLowerCase())
}

// The repositories that are ours, as isStrayRepo reads them.
export function ourRepoSlugs(repos) {
  const ours = new Set()
  for (const github of repos) {
    const slug = typeof github === 'string' && github !== '' ? reportRepoGithub({ repo: { github } }) : null
    if (slug) ours.add(slug.toLowerCase())
  }
  return ours
}

// A report's data without those `repo`s; the same object when it holds none.
export function withoutStrayRepos(data, ours) {
  const key = Array.isArray(data?.findings) ? 'findings' : Array.isArray(data?.groups) ? 'groups' : null
  if (!key) return data
  let changed = false
  const read = (finding) => {
    if (!isStrayRepo(finding, ours)) return finding
    changed = true
    const { repo: _stray, ...rest } = finding
    return rest
  }
  const entries = data[key].map((entry) => (Array.isArray(entry) ? entry.map(read) : read(entry)))
  return changed ? { ...data, [key]: entries } : data
}
