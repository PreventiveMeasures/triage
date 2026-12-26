// The Risk page (ui/managed/repository-risk.js) without a browser, and the
// lines of a scan it is told. A test mocking modules imports this after.
import './_polyfills.js'
import '../ui/managed/repository-risk.js'
import { scanWorkflow } from '../risk/index.js'
import { templateText } from './_lit.js'

export const newRiskPage = () => new (customElements.get('managed-admin-repo-risk'))()

// The page once told `lines`, its scan done, or as `set` says of it.
export function riskPage(set = {}, lines = []) {
  const page = Object.assign(newRiskPage(), { _state: 'done', ...set })
  for (const line of lines) page._apply(line)
  return page
}

export const drawn = page => templateText(page.render())
export const metricOf = (page, name) => page._metrics().find(({ label }) => label === name)
// The row of an advisory of the package `name` in a drawn page.
export const rowOf = (text, name) => text.split('<tr ').find(each => each.includes(`>${name}</a></span></td>`)) ?? ''

// A scan's lines, of repository 1 unless they say, at a commit of one
// character throughout; each lockfile's format its name's.
const FORMATS = { 'pnpm-lock.yaml': 'pnpm', 'yarn.lock': 'yarn', 'bun.lock': 'bun' }
const formatOf = path => FORMATS[path.split('/').at(-1)] ?? 'npm'
export const reposLine = (...names) => ({ type: 'repos', repos: names.map((fullName, at) => ({ id: at + 1, fullName })) })
export const repoLine = (paths, id = 1, commit = 'a') => ({ type: 'repo', id, commit: commit.repeat(40), lockfiles: paths.map(path => ({ path, format: formatOf(path) })) })
// What was found, or as text why it couldn't be had.
const orError = (name, found) => typeof found === 'string' ? { error: found } : { [name]: found }
export const lockfileLine = (path, packages, repo = 1) => ({ type: 'lockfile', repo, path, format: formatOf(path), ...orError('packages', packages) })
export const advisoriesLine = (path, advisories, repo = 1) => ({ type: 'advisories', repo, path, ...orError('advisories', advisories) })
export const dependabotLine = (alerts, repo = 1) => ({ type: 'dependabot', repo, ...orError('alerts', alerts) })
export const stasisLine = (...configs) => ({ type: 'stasis', repo: 1, configs })
// A workflow read in `repo`, and one using each of `refs`, from line 5 on.
export const workflowLine = (path, text, { repo = 1, ...options } = {}) => ({ type: 'workflow', repo, path, kind: 'workflow', ...scanWorkflow('workflow', text, options) })
export const usesWorkflow = (...refs) => `on: push\njobs:\n  a:\n    steps:\n${refs.map(ref => `      - uses: ${ref}\n`).join('')}`
// A repository's only workflow, listed and read.
export const workflowLines = (text, options) => [{ type: 'workflows', repo: 1, paths: ['.github/workflows/ci.yml'] }, workflowLine('.github/workflows/ci.yml', text, options)]
export const riskLine = (name, version, more = {}) => ({ type: 'risk', name, version,
  ...'error' in more ? {} : { published: null, severity: null, score: 0, findings: [] }, ...more })
export const locked = (name, version, more = {}) => ({ name, version, source: 'registry', ...more })

export const advisoryOf = (name, versions, more = {}) => ({ id: `GHSA-${name}`, name, title: name, severity: 'high', url: null, range: '*', versions, malware: false, ...more })

export const LOCK = 'package-lock.json'
// The lines opening a scan of org/one, whose one lockfile locks `packages`.
export const oneLockfile = (...packages) => [reposLine('org/one'), repoLine([LOCK]), lockfileLine(LOCK, packages)]

export const ndjson = lines => new Response(lines.map(line => `${JSON.stringify(line)}\n`).join(''), { headers: { 'content-type': 'application/x-ndjson' } })
