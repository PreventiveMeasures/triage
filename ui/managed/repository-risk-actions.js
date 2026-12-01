// The Actions tab of repository risk (repository-risk.js): a row per
// reference the workflows make, resolved on GitHub, its advisories among its
// findings, and per thing their steps fetch or run past a pin.
import { html, nothing } from 'lit'
import { SEVERITIES } from '../../risk/files/stamps.js'
import { encodePath } from '../view/bundle-origin-links.js'
import { EXFILTRATION } from '../../risk/files/hosts.js'
import { advisoryId } from './repository-risk-advisory.js'
import { code, findingTip, lines } from './repository-risk-finding.js'

// Each finding's label and what it is, code in backticks.
const ACTION_FINDINGS = {
  'unpinned': ['Unpinned', 'A tag or branch, which can be moved. Pin a full commit SHA.'],
  'short-sha': ['Short SHA', 'A short SHA, which a branch or tag of the same name would shadow.'],
  'unpinned-image': ['Image by tag', 'An image tag, which its publisher can move. Pin a digest (`@sha256:…`).'],
  'fetched-package': ['Fetched package', 'Fetched and run at whatever version resolves now, outside any lockfile.'],
  'unlocked-install': ['Unlocked install', 'Resolves anew where `package.json` and the lockfile disagree; `npm ci` keeps to the lockfile.'],
  'remote-script': ['Remote script', 'A script downloaded and run as is.'],
  'clone': ['Clone', 'A repository cloned at whatever its branch has now.'],
  'hosts': ['Host', 'A service malicious code sends what it takes to, or fetches payloads from.'],
  'script-injection': ['Script injection', 'An expression anyone can set, in a script: its value runs as code.'],
  'pwn-request': ['Runs a fork’s code', 'Checks out a pull request’s code in a workflow with the base repository’s secrets.'],
  'untrusted-artifact': ['Untrusted artifact', 'Downloads another run’s artifacts, which a fork’s pull request can write, in a workflow with secrets.'],
  'secrets-inherited': ['Inherits secrets', 'Passes every secret to another owner’s reusable workflow (`secrets: inherit`).'],
  'invalid-uses': ['Invalid', 'A `uses:` GitHub can’t read.'],
  'deprecated-runtime': ['Old Node.js', 'A Node.js version GitHub no longer runs actions on.'],
  'repo-missing': ['Repository missing', 'No such repository: whoever registers its owner’s name can publish one.'],
  'repo-moved': ['Repository moved', 'Renamed or transferred; GitHub redirects the old name until someone claims it.'],
  'repo-fork': ['Fork', 'A fork of another repository.'],
  'repo-archived': ['Archived', 'Archived by its owner.'],
  'branch-ref': ['Branch', 'A branch, which moves with every push.'],
  'ambiguous-ref': ['Tag and branch', 'A tag and a branch share this name.'],
  'ref-missing': ['Ref missing', 'Neither a tag nor a branch: whichever is pushed first runs.'],
  'not-version': ['Not a version', 'A tag that isn’t a version.'],
  'tag-off-release': ['Tag off release', 'A major or minor tag on a commit no release of its line is on, as a moved tag would be.'],
  'tag-off-branch': ['Tag off branch', 'The tag’s commit is on no branch, as a release’s built files may be.'],
  'outdated': ['Outdated', 'An older major version than the latest release.'],
  'imposter-commit': ['Imposter commit', 'On no branch or release of the repository: GitHub serves a fork’s commit under its parent’s name.'],
  'unverified-commit': ['Unverified commit', 'On none of the branches and releases checked; the repository has more.'],
  'commit-missing': ['Commit missing', 'GitHub has no such commit.'],
  'untagged-commit': ['Untagged commit', 'No tag names this commit: it is no release.'],
  'comment-mismatch': ['Comment mismatch', 'The version or branch its comment names isn’t this commit.'],
  'action-missing': ['No action.yml', 'No `action.yml` where it points, at the commit.'],
  'unreadable': ['Unreadable', 'Its file couldn’t be read as GitHub reads it.'],
  'advisory': ['Advisory'],
  'advisories-unavailable': ['Advisories unavailable', 'Its advisories couldn’t be fetched; the next scan asks again.'],
}
// The Actions tab's rows shown: all, the references resolved, or what steps fetch.
export const ACTION_KINDS = { all: 'All', actions: 'Actions', steps: 'Steps' }

export const severityRank = severity => SEVERITIES.includes(severity) ? SEVERITIES.indexOf(severity) : SEVERITIES.length
const worst = findings => findings.reduce((best, { severity }) => severityRank(severity) < severityRank(best) ? severity : best, null)
// The Node.js version an action runs on (`runs.using`, `node16`), as a
// number; null for another.
const nodeOf = using => /^node(\d+)$/u.exec(using ?? '')?.[1] ?? null
// A host's by its tag, an advisory's by its id (`GHSA-…`), an old Node.js by
// its version (`Old Node.js 16`).
function findingLabel(finding) {
  if (finding.id === 'hosts') return finding.tag === 'IP lookup' ? finding.tag : `${finding.tag ?? ''} host`.trimStart()
  if (finding.id === 'advisory') return finding.advisory
  if (finding.id === 'deprecated-runtime') return nodeOf(finding.using) ? `Old Node.js ${nodeOf(finding.using)}` : ACTION_FINDINGS[finding.id][0]
  return ACTION_FINDINGS[finding.id]?.[0] ?? finding.id
}

// What hosts a script names are, by their tag (risk/files/hosts.js
// HOST_TAGS), as a package's files' are (repository-risk-package-finding.js).
const HOSTS_ABOUT = { 'Exfiltration': 'Names a host that catches whatever is sent to it.', 'IP lookup': 'Looks up the machine’s public IP address.' }

// What a finding found, as rows of its tooltip (repository-risk-finding.js):
// what a step fetches and whether a lockfile here holds it, the services a
// script names, the expression a script takes, where a repository went and
// what it forked, the latest version and release, what a comment names and
// the tags here, an image, and the file and line in a reference's own code.
function findingRows(finding) {
  const rows = []
  if (finding.id === 'fetched-package') {
    rows.push(['Runs', code(stepName(finding))])
    if (finding.localFirst && !(finding.locked && finding.installed)) rows.push(['Lockfile', finding.locked ? 'Locks it, but it runs before any install' : 'None here locks it'])
  }
  if (finding.services) rows.push(['Hosts', lines(finding.services.map(service => code(EXFILTRATION.get(service)?.name ?? service)))])
  if (finding.expression) rows.push(['Expression', code(`\${{ ${finding.expression} }}`)])
  if (finding.to) rows.push(['Now', code(finding.to)])
  if (finding.parent) rows.push(['Fork of', code(finding.parent)])
  if (finding.latest) rows.push(['Latest', code(finding.latest)])
  if (finding.release) rows.push(['Line’s release', code(finding.release)])
  if (finding.comment) {
    rows.push(['Comment', code(`# ${finding.comment}`)])
    if (finding.branch) rows.push(['Branch', [code(finding.branch), ' doesn’t hold it']])
    rows.push(['Tags here', finding.tags?.length ? lines(finding.tags.map(code)) : 'None'])
  }
  if (finding.image) rows.push(['Image', code(finding.image)])
  if (finding.using) rows.push(['Runs on', code(`runs.using: ${finding.using}`)])
  if (finding.file) rows.push(['In', [code(finding.file), finding.line ? `, line ${finding.line}` : '']])
  if (finding.detail) rows.push(['Error', finding.detail])
  return rows
}

// What a step's finding is about, naming its row.
function stepName(finding) {
  if (finding.id === 'fetched-package') return `${finding.tool} ${finding.name}${finding.spec ? `@${finding.spec}` : ''}`
  if (finding.id === 'unlocked-install') return finding.tool
  if (finding.id === 'unpinned-image') return finding.image
  if (finding.id === 'clone') return `git clone ${finding.url ?? ''}`.trim()
  if (finding.id === 'hosts') return finding.services.join(', ')
  if (finding.id === 'script-injection') return `\${{ ${finding.expression} }}`
  if (finding.id === 'secrets-inherited' || finding.id === 'invalid-uses') return finding.uses
  if (finding.id === 'deprecated-runtime') return `runs.using: ${finding.using}`
  if (finding.id === 'remote-script' && finding.command) return finding.command
  if (finding.id === 'pwn-request' && finding.ref) return finding.ref === 'gh pr checkout' ? finding.ref : `actions/checkout ref: ${finding.ref}`
  return findingLabel(finding)
}

// What a scan's lines told: each repository's workflow listing (or why not)
// and files by path, each reference resolved by key, and the rows built
// once from them.
export class ActionsState {
  constructor() {
    this.listed = new Map()
    this.files = new Map()
    this.actions = new Map()
    this.built = null
  }

  apply(line) {
    this.built = null
    if (line.type === 'workflows') { this.forget(line.repo); this.listed.set(line.repo, line) }
    else if (line.type === 'workflow') (this.files.get(line.repo) ?? this.files.set(line.repo, new Map()).get(line.repo)).set(line.path, line)
    else if (line.type === 'action' && (!line.error || !this.actions.has(line.key))) this.actions.set(line.key, line)
  }

  forget(repo) {
    this.listed.delete(repo)
    this.files.delete(repo)
    this.built = null
  }

  filesOf(repo) {
    return [...this.files.get(repo)?.values() ?? []]
  }

  // How much is told, for a scan to see whether a part went further: of what
  // the server kept (`kept`), only what is told anew.
  told() {
    const anew = told => [...told].filter(line => line.kept === undefined).length
    return anew(this.listed.values()) + this.rows('actions').filter(row => row.line).length + [...this.files.values()].reduce((sum, files) => sum + anew(files.values()), 0)
  }

  counts() {
    const named = this.rows('actions')
    return { workflows: [...this.listed.values()].reduce((sum, line) => sum + (line.paths?.length ?? 0), 0),
      // Read this scan: those the server kept (`kept`) not yet.
      workflowsRead: [...this.files.values()].reduce((sum, files) => sum + [...files.values()].filter(file => file.kind === 'workflow' && file.kept === undefined).length, 0),
      actions: named.length, resolved: named.filter(row => row.line).length }
  }

  // The rows, each with `usedIn`, its findings and the worst: the most
  // severe first, then failed, pending, clean.
  #build() {
    const refs = new Map(), steps = new Map()
    const ref = key => refs.get(key) ?? refs.set(key, { key, kind: 'action', usedIn: [], local: [] }).get(key)
    for (const [repo, files] of this.files) {
      for (const file of files.values()) {
        for (const uses of file.uses ?? []) if (uses.key) Object.assign(ref(uses.key), { uses }).usedIn.push({ repo, path: file.path, line: uses.line })
        for (const finding of file.findings ?? []) {
          if (finding.key) { ref(finding.key).local.push(finding); continue }
          const name = stepName(finding)
          const key = `${finding.id}\0${finding.tag ?? ''}\0${name}`
          const at = steps.get(key) ?? steps.set(key, { key, kind: 'step', name, findings: [finding], severity: finding.severity, usedIn: [] }).get(key)
          if (severityRank(finding.severity) < severityRank(at.severity)) Object.assign(at, { severity: finding.severity, findings: [finding] })
          at.usedIn.push({ repo, path: file.path, line: finding.line })
        }
      }
    }
    // What those resolved name in turn; one only a forgotten repository
    // named is no row.
    const named = [...refs.keys()]
    for (let at = 0; at < named.length; at++) {
      for (const key of this.actions.get(named[at])?.uses ?? []) {
        if (!refs.has(key)) named.push(key)
        ref(key).usedIn.push({ via: named[at] })
      }
    }
    for (const at of refs.values()) {
      // A finding each workflow naming the reference repeats, once at its
      // most severe; what it is about tells a line's apart.
      const seen = new Map()
      at.line = this.actions.get(at.key) ?? null
      for (const finding of [...at.local, ...at.line?.findings ?? []]) {
        const key = `${finding.id}\0${stepName(finding)}\0${finding.file ?? ''}\0${finding.file ? finding.line : ''}`
        if (!seen.has(key) || severityRank(finding.severity) < severityRank(seen.get(key).severity)) seen.set(key, finding)
      }
      at.findings = [...seen.values()]
      at.severity = worst(at.findings)
    }
    const standing = row => row.findings.length > 0 ? 0 : row.line?.error ? 1 : row.line || row.kind === 'step' ? 3 : 2
    return [...refs.values(), ...steps.values()].toSorted((a, b) => severityRank(a.severity) - severityRank(b.severity) || standing(a) - standing(b)
      || b.findings.length - a.findings.length || (a.name ?? a.key).localeCompare(b.name ?? b.key))
  }

  rows(kind, query = '') {
    this.built ??= this.#build()
    const text = query.trim().toLowerCase()
    return this.built.filter(row => (kind === 'all' || (kind === 'actions') === (row.kind === 'action')) && (!text || (row.name ?? row.key).toLowerCase().includes(text)))
  }
}

// The commit GitHub resolved a reference to, and its tags; null unresolved.
export function pinnedTo(line) {
  if (!line || line.error || !line.commit) return null
  const short = line.commit.slice(0, 7)
  const tags = line.tags?.length ? ` (${line.tags.join(', ')})` : ''
  return line.at === 'sha' ? `${short}${tags}` : `${line.at} → ${short}${tags}`
}

// Each finding by its severity, its tooltip saying what it found (where in
// a reference's own code); an advisory's by its id, as the Advisories tab
// shows one (advisoryId).
export function findingsCell(findings) {
  return html`<ul class="risk-findings">${findings.map(finding => finding.id === 'advisory'
    ? html`<li class=${`risk-${finding.severity}`}>${advisoryId({ ...finding, id: finding.advisory })}</li>`
    : findingItem(finding))}</ul>`
}

// A finding's tag, its tooltip what it is and what it found (findingRows).
function findingItem(finding) {
  const about = (finding.id === 'hosts' && HOSTS_ABOUT[finding.tag]) || ACTION_FINDINGS[finding.id]?.[1]
  const { text, tip } = findingTip({ label: findingLabel(finding), severity: finding.severity, about, rows: findingRows(finding) })
  return html`<li class=${`risk-${finding.severity}`} data-tooltip=${text} .tooltipContent=${tip}>${findingLabel(finding)}${finding.file
    ? html` <span class="risk-in-code">in code</span>` : nothing}</li>`
}

export function referenceHref({ uses, line }) {
  const ref = line?.commit ?? uses?.ref ?? line?.ref, repo = line?.repository?.fullName ?? uses?.repo ?? line?.repo
  return repo && ref ? githubHref(repo, ref, uses?.path ?? line?.path, line?.kind === 'workflow' || uses?.kind === 'workflow' ? 'blob' : 'tree') : null
}

// A file (`blob`) or a directory (`tree`) on GitHub at a ref.
export const githubHref = (repo, ref, path, view = 'blob') => `https://github.com/${repo}/${view}/${encodeURIComponent(ref)}${path ? `/${encodePath(path)}` : ''}`
