// What a workflow, or an action's metadata, calls for by its own text (README.md).
import { YamlError } from '@preventive/lockfile/yaml.js'
import { readWorkflow } from './workflow.js'
import { installsOf } from './scripts/commands.js'
import { dotted, imageFinding, lockedName, namesPullHead, scriptFindings, scriptInjections, within } from './scripts/grade.js'
import { EXPRESSION } from './scripts/shell.js'
import { ownerKind, usesKey } from './uses.js'
import { resolved } from '../npm/files.js'

// What a `uses:` calls for by its pin, a reference's with its `key`.
function usesFinding(uses, owner) {
  if (uses.kind === 'invalid') return { id: 'invalid-uses', severity: 'low', uses: uses.uses }
  if (uses.kind === 'docker') return uses.digest ? null : imageFinding(uses.uses, uses)
  if ((uses.kind !== 'action' && uses.kind !== 'workflow') || uses.pin === 'sha') return null
  const at = { uses: uses.uses, key: usesKey(uses) }
  return uses.pin === 'short-sha' ? { id: 'short-sha', severity: 'high', ...at } : { id: 'unpinned', severity: ownerKind(uses.repo, owner) === 'third-party' ? 'high' : 'moderate', ...at, ref: uses.ref }
}

// An action that installs a project's npm packages, by its name: npm's,
// Yarn's, pnpm's or Bun's install of dependencies (`bahmutov/npm-install`),
// not another tool's (`cachix/install-nix-action`).
const INSTALLER = /(?:npm|yarn|pnpm|bun|node[-_]?modules)[-_]?(?:ci|install)|install[-_]?(?:npm|yarn|pnpm|bun|node[-_]?modules|dep(?:endencie)?s|packages)/iu

// Where a step installs a project's packages, each `{ at, prod }` (`at` null
// for anywhere, `prod` leaving devDependencies out): by its script, by the
// repository's own action's metadata, or anywhere for an installing action.
const ANYWHERE = [{ at: null, prod: false }]
function installs(step, own) {
  if (step.uses?.kind === 'local') return own ? ownInstalls(own, step.uses) : ANYWHERE
  const repo = step.uses?.repo?.toLowerCase()
  if (repo && (INSTALLER.test(repo) || (repo === 'cypress-io/github-action' && String(step.with?.install) !== 'false'))) return ANYWHERE
  if (repo === 'pnpm/action-setup' && /^(?:true|\[|\{|-)/u.test(String(step.with?.run_install ?? '').trim())) return ANYWHERE
  return step.run ? installsOf(step.run.script, step.run.production).map(({ into, prod }) => ({ at: directoryOf(step.run.workingDirectory, into), prod })) : []
}

// The repository's own action or reusable workflow a `uses:` names, read once
// for a scan, with what is found of it kept (`installs`, `inputs`): one that
// uses itself, by others too, finds none there. Null for none.
function ownActions(actions) {
  const kept = new Map()
  return ({ kind, path, job = false }) => {
    if (kind !== 'local' || !actions.has(path)) return null
    const key = `${job} ${path}`
    if (!kept.has(key)) {
      const read = readWorkflow(job ? 'workflow' : 'action', actions.get(path))
      kept.set(key, { jobs: read instanceof YamlError ? [] : read.jobs, installs: null, inputs: null })
    }
    return kept.get(key)
  }
}

// Where the repository's own action `uses` names installs, by its steps.
function ownInstalls(own, uses) {
  const action = own(uses)
  if (!action) return []
  if (!action.installs) {
    action.installs = []
    action.installs = [...new Set(action.jobs.flatMap(job => job.steps.flatMap(step => installs(step, own))))]
  }
  return action.installs
}

// A step's directory, and a path from it (`into`), from the repository's
// root, '' for it; as written where an expression or a variable names it, or
// it is out of the repository, so that it is within the same alone.
function directoryOf(workingDirectory, into = null) {
  const path = into?.startsWith('/') ? into : [workingDirectory, into].filter(Boolean).join('/')
  return /\$|^\//u.test(path) ? path : resolved([], path)?.join('/') ?? path
}

// Whether the nearest lockfiles at or above `directory`, its project's, lock
// what npx runs by `name`: `dev` where only devDependencies need it in each
// that does.
const lockDir = path => path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
function lockedIn(lockfiles, directory, name) {
  const above = lockfiles.filter(({ path }) => within(lockDir(path), directory))
  const nearest = Math.max(...above.map(({ path }) => lockDir(path).length))
  const locking = above.filter(({ path, names }) => lockDir(path).length === nearest && lockedName(names, name))
  return locking.length > 0 && (locking.every(({ dev }) => dev && lockedName(dev, name)) ? 'dev' : true)
}

// The inputs a text's expressions name (`${{ inputs.title }}`).
const inputsIn = text => typeof text === 'string' ? [...text.matchAll(EXPRESSION)].flatMap(({ 1: inner }) => [...dotted(inner).matchAll(/\binputs\s*\.\s*([\w-]+)/gu)].map(match => match[1])) : []

// The inputs a step's action, or a job's reusable workflow, writes into a
// script: github-script's `script`; those the repository's own names in its
// scripts or images, or hands on; and every input of one whose text is unknown.
function scriptInputs(step, own) {
  if (step.uses?.repo?.toLowerCase() === 'actions/github-script') return ['script']
  const action = step.uses && own ? own(step.uses) : null
  if (step.uses?.kind === 'workflow' || (step.uses?.job && !action)) return Object.keys(step.with ?? {})
  if (!action) return []
  if (!action.inputs) {
    action.inputs = []
    const handed = each => scriptInputs(each, own).flatMap(input => inputsIn(each.with?.[input]))
    action.inputs = [...new Set(action.jobs.flatMap(job => [...job.uses ? handed(job) : [], ...job.images.flatMap(image => inputsIn(image.text)),
      ...job.steps.flatMap(each => [...inputsIn(each.run?.script), ...handed(each)])]))]
  }
  return action.inputs
}

// Injections through the inputs an action writes into its scripts, and a
// fork's code or artifacts taken where the workflow runs with its secrets.
function stepFindings(step, triggers, own) {
  const repo = step.uses?.repo?.toLowerCase()
  const found = scriptInputs(step, own).flatMap(input => scriptInjections(step.with?.[input], triggers).map(({ index: _index, ...finding }) => ({ ...finding, line: step.withLines[input] })))
  const forks = ['pull_request_target', 'workflow_run', 'issue_comment'].some(event => triggers.includes(event))
  if (forks && repo === 'actions/checkout' && (namesPullHead(step.with?.ref) || namesPullHead(step.with?.repository))) {
    found.push({ id: 'pwn-request', severity: 'critical', ref: String(step.with.ref ?? step.with.repository), line: step.withLines.ref ?? step.withLines.repository ?? step.line })
  }
  if (forks && step.run && /\bgh\s+pr\s+checkout\b/u.test(step.run.script)) found.push({ id: 'pwn-request', severity: 'critical', ref: 'gh pr checkout', line: step.run.line })
  if (triggers.includes('workflow_run') && ((repo === 'actions/download-artifact' && (step.with?.['run-id'] !== undefined || step.with?.['github-token'] !== undefined))
    || repo === 'dawidd6/action-download-artifact' || /\bgh\s+run\s+download\b/u.test(step.run?.script ?? ''))) found.push({ id: 'untrusted-artifact', severity: 'high', line: step.uses?.line ?? step.run.line })
  return found
}

// A job's findings, each script graded by the installs before it and its lockfiles.
function jobFindings(job, triggers, { owner, lockfiles, external, own }) {
  const found = []
  if (job.uses) {
    const finding = usesFinding(job.uses, owner)
    if (finding) found.push({ ...finding, line: job.uses.line })
    if (job.secrets === 'inherit' && job.uses.repo && ownerKind(job.uses.repo, owner) === 'third-party') found.push({ id: 'secrets-inherited', severity: 'high', uses: job.uses.uses, key: usesKey(job.uses), line: job.uses.line })
    // An input a reusable workflow writes into its scripts.
    for (const input of scriptInputs(job, own)) for (const { index: _index, ...injected } of scriptInjections(job.with?.[input], triggers)) found.push({ ...injected, line: job.withLines[input] })
  }
  for (const image of job.images) {
    if (!image.read?.digest && !image.text.includes('${{')) found.push({ ...imageFinding(image.text, image.read), line: image.line })
    for (const { index: _index, ...injected } of scriptInjections(image.text, triggers)) found.push({ ...injected, line: image.line })
  }
  // Each step's installs, an action's own once.
  const installed = new Set()
  for (const step of job.steps) {
    const finding = step.uses && usesFinding(step.uses, owner)
    if (finding) found.push({ ...finding, line: step.uses.line })
    if (step.run) {
      const directory = dir => directoryOf(step.run.workingDirectory, dir)
      const locked = (name, dir) => !external && lockedIn(lockfiles, directory(dir), name)
      const before = (dev, dir) => { const from = directory(dir); return [...installed].some(each => each.some(({ at, prod }) => within(at, from) && !(prod && dev))) }
      // Not spread, as a call takes only so many arguments.
      for (const each of scriptFindings(step.run, { locked, installed: before, external, triggers })) found.push(each)
    }
    for (const each of stepFindings(step, triggers, own)) found.push(each)
    installed.add(installs(step, own))
  }
  return found
}

// Every finding of a workflow read (readWorkflow), in its lines' order, by
// index.d.ts ScanOptions.
export function workflowFindings(read, { owner = null, lockfiles = [], external = false, actions = null } = {}) {
  const own = actions && ownActions(actions)
  const found = read.jobs.flatMap(job => jobFindings(job, read.triggers, { owner, lockfiles, external, own }))
  if (/^node(?:12|16)$/u.test(read.using ?? '')) found.push({ id: 'deprecated-runtime', severity: 'low', using: read.using, line: read.usingLine })
  return found.toSorted((a, b) => (a.line ?? 0) - (b.line ?? 0))
}

// The references a workflow read makes: of GitHub's, each with its `key`, and
// of its own (`local`).
export function workflowUses(read) {
  return read.jobs.flatMap(job => [job.uses, ...job.steps.map(step => step.uses)]).flatMap(uses => {
    if (uses?.kind === 'local') return [uses]
    return uses?.kind === 'action' || uses?.kind === 'workflow' ? [{ ...uses, key: usesKey(uses) }] : []
  })
}

// The actions of the repository's own a workflow or an action uses, by
// their directories, and a Docker action's Dockerfile; none for one GitHub
// can't run.
export function ownFilesOf(kind, text) {
  const read = readWorkflow(kind, text)
  if (read instanceof YamlError) return { actions: [], dockerfile: null }
  return { actions: workflowUses(read).flatMap(uses => uses.kind === 'local' && !uses.job ? [uses.path] : []), dockerfile: read.dockerfile?.path ?? null }
}

// A workflow's or an action's metadata's (`kind`) references and findings;
// why not (`workflow-unreadable`) for one GitHub can't run.
export function scanWorkflow(kind, text, options = {}) {
  const read = readWorkflow(kind, text)
  if (read instanceof YamlError) return { error: 'workflow-unreadable', detail: read.message.slice(0, 500) }
  return { uses: workflowUses(read), findings: workflowFindings(read, options) }
}
