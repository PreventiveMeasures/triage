// A workflow, or an action's metadata, read for what it runs: its events, its
// jobs' steps (`uses`, `run`) and images, each on its line from 1.
import { YamlError, parseYaml } from '@preventive/lockfile/yaml.js'
import { readImage, readUses } from './uses.js'

const isMap = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const stringOf = value => typeof value === 'string' ? value : null

// The line, from 1, `key` of a mapping or an entry of a sequence is on.
function lineOf(file, container, key, fallback) {
  const at = container !== null && typeof container === 'object' ? file.positions.get(container) : undefined
  const line = at instanceof Map ? at.get(key) : at?.[key]
  return line === undefined ? fallback : line + 1
}

// The comment a line ends with, from 1.
const commentOn = (file, line) => /(?:^|[ \t])(#.*)$/u.exec(file.lines[line - 1] ?? '')?.[1] ?? null

// A step's or a job's `uses`, on its line, with the comment that line ends with.
function usesOf(file, owner, fallback, job = false) {
  if (typeof owner.uses !== 'string') return null
  const line = lineOf(file, owner, 'uses', fallback)
  return { ...readUses(owner.uses, { job, comment: commentOn(file, line) }), line }
}

// A path's parts from the workspace, null for one out of it.
function partsOf(path) {
  const parts = path.split('/').filter(part => part !== '' && part !== '.')
  return parts.includes('..') ? null : parts
}

const hasExpression = text => /\$\{\{/u.test(text)
const OWN_REPOSITORY = /^\$\{\{\s*github\.repository\s*\}\}$/u
const inputText = value => value === undefined || value === null ? '' : String(value).trim()

// A checkout's ref as a reference names it: a commit in either case; HEAD,
// the default branch, for none; `refs/heads/…` and `refs/tags/…`, a branch
// or a tag alone; else one checkout looks for as a branch before a tag
// (`checkout`), not a tag first as a `uses:` is.
function checkoutRef(written) {
  if (written === '') return { ref: 'HEAD' }
  if (/^[\da-f]{40}$/iu.test(written)) return { ref: written.toLowerCase() }
  const qualified = /^refs\/(heads|tags)\/(.+)$/iu.exec(written)
  if (qualified) return { ref: `refs/${qualified[1].toLowerCase()}/${qualified[2]}` }
  return /^refs\//iu.test(written) ? { ref: written } : { ref: written, branchFirst: true }
}

// What a step checks out (actions/checkout) and where (`at`, the path's
// parts): the repository's own (`own`); another's `repository` at its ref
// (checkoutRef), with the comment its ref's line ends with; or, where an
// expression names which, `unknown`. Null for no checkout, or one to a
// path an expression names.
function checkoutOf(file, step, uses) {
  if (uses?.kind !== 'action' || uses.repo.toLowerCase() !== 'actions/checkout') return null
  const inputs = isMap(step.with) ? step.with : {}
  const path = inputText(inputs.path)
  const at = hasExpression(path) ? null : partsOf(path)
  if (!at) return null
  const repository = inputText(inputs.repository), written = inputText(inputs.ref)
  if (repository === '' || OWN_REPOSITORY.test(repository)) return { at, own: true }
  if (hasExpression(repository) || hasExpression(written)) return { at, unknown: true }
  return { at, repository, ...checkoutRef(written), comment: inputs.ref === undefined ? null : commentOn(file, lineOf(file, inputs, 'ref', null)) }
}

// A step's condition: null where it always runs (none, or true), false
// where it never does, else its expression's text.
function conditionOf(step) {
  if (step.if === undefined || step.if === null || step.if === true) return null
  const text = step.if === false ? 'false' : String(step.if).trim().replace(/^\$\{\{([^]*)\}\}$/u, '$1').trim()
  if (text === '' || text === 'true') return null
  return text === 'false' ? false : text
}

// A step's `./` action, where a checkout before it in its job is at its
// path, the latest's that runs whenever the step does (none's condition,
// or the step's own): another repository's, as a `uses:` naming it at its
// ref; the repository's own, from the path it is checked out to; as
// written where an expression names which.
function checkedOut(uses, checkouts, when) {
  if (uses?.kind !== 'local' || uses.self) return uses
  const dir = partsOf(uses.path)
  const checkout = dir && checkouts.findLast(({ at, ...each }) => (each.when === null || each.when === when) && at.every((part, index) => dir[index] === part))
  if (!checkout || checkout.unknown || (checkout.own && checkout.at.length === 0)) return uses
  const rest = dir.slice(checkout.at.length).join('/')
  if (checkout.own) return { ...uses, path: rest }
  const read = readUses(`${checkout.repository}${rest ? `/${rest}` : ''}@${checkout.ref}`, { comment: checkout.comment })
  if (read.kind !== 'action') return uses
  return { ...read, ...checkout.branchFirst && read.pin !== 'sha' && { checkout: true }, line: uses.line }
}

function triggersOf(on) {
  if (typeof on === 'string') return [on]
  if (Array.isArray(on)) return on.filter(event => typeof event === 'string')
  return isMap(on) ? Object.keys(on) : []
}

// The line a `|` block scalar's text starts on, after its key's; else null.
const LITERAL_HEADER = /:[ \t]+(?:&\S+[ \t]+)?\|[1-9+-]{0,2}[ \t]*(?:#.*)?$/u
const literalStart = (file, line) => line !== null && LITERAL_HEADER.test(file.lines[line - 1] ?? '') ? line + 1 : null

// A `run:` step's script, and its directory, else `directory` (defaults.run);
// `production` where its `env`, else the job's or the workflow's (`env`),
// sets NODE_ENV so, as an install then leaves devDependencies out.
const envOf = (owner, outer = {}) => ({ ...outer, ...isMap(owner?.env) ? owner.env : {} })
function runOf(file, step, directory, env) {
  const script = stringOf(step.run)
  if (script === null) return null
  const line = lineOf(file, step, 'run', null)
  return { script, line, start: literalStart(file, line), workingDirectory: stringOf(step['working-directory']) ?? directory,
    production: envOf(step, env).NODE_ENV === 'production' }
}

// A step's or a job's `with`, and the line each input is on.
function inputsOf(file, owner, line) {
  const inputs = isMap(owner.with) ? owner.with : null
  return { with: inputs, withLines: inputs ? Object.fromEntries(Object.keys(inputs).map(key => [key, lineOf(file, inputs, key, line)])) : {} }
}

// A job's steps, each `./` action as the checkouts before it that run have it.
function stepsOf(file, steps, directory, env = {}) {
  if (!Array.isArray(steps)) return []
  const checkouts = []
  return steps.flatMap((step, index) => {
    if (!isMap(step)) return []
    const line = lineOf(file, steps, index, null)
    const uses = usesOf(file, step, line), when = conditionOf(step)
    const checkout = when === false ? null : checkoutOf(file, step, uses)
    if (checkout) checkouts.push({ ...checkout, when })
    return [{ line, uses: checkedOut(uses, checkouts, when), run: runOf(file, step, directory, env), ...inputsOf(file, step, line) }]
  })
}

// The directory a workflow's or a job's `defaults.run` names, else `outer`.
const directoryOf = (owner, outer) => stringOf(isMap(owner?.defaults) && isMap(owner.defaults.run) ? owner.defaults.run['working-directory'] : null) ?? outer

// The images a job runs in: its container's and its services'.
function imagesOf(file, job) {
  const images = []
  const container = isMap(job.container) ? job.container.image : job.container
  if (typeof container === 'string') images.push({ text: container, line: lineOf(file, isMap(job.container) ? job.container : job, isMap(job.container) ? 'image' : 'container', null) })
  if (isMap(job.services)) {
    for (const service of Object.values(job.services)) {
      if (isMap(service) && typeof service.image === 'string') images.push({ text: service.image, line: lineOf(file, service, 'image', null) })
    }
  }
  return images.map(image => ({ ...image, read: readImage(image.text) }))
}

function jobsOf(file, doc) {
  if (!isMap(doc.jobs)) throw new YamlError('a workflow has no jobs')
  const directory = directoryOf(doc, null)
  return Object.values(doc.jobs).filter(isMap).map(job => ({ uses: usesOf(file, job, null, true), secrets: job.secrets ?? null, ...inputsOf(file, job, null),
    steps: stepsOf(file, job.steps, directoryOf(job, directory), envOf(job, envOf(doc))), images: imagesOf(file, job) }))
}

// An action's `runs`: its runtime, a composite one's steps as a job, and a
// Docker one's image or Dockerfile.
function runsOf(file, doc) {
  const runs = isMap(doc.runs) ? doc.runs : null
  if (!runs || typeof runs.using !== 'string') throw new YamlError('an action has no runs.using')
  const using = runs.using.toLowerCase()
  const usingLine = lineOf(file, runs, 'using', null)
  const image = using === 'docker' ? stringOf(runs.image) : null
  const imageLine = lineOf(file, runs, 'image', usingLine)
  const docker = image?.startsWith('docker://') ? { text: image.slice('docker://'.length), line: imageLine, read: readImage(image.slice('docker://'.length)) } : null
  const steps = using === 'composite' ? stepsOf(file, runs.steps, null) : []
  return { using, usingLine, dockerfile: image && !docker ? { path: image.replace(/^\.\//u, ''), line: imageLine } : null, jobs: [{ uses: null, steps, images: docker ? [docker] : [] }] }
}

// A workflow (`kind` 'workflow') or an action's metadata ('action') read, or
// the YamlError of one GitHub can't run.
export function readWorkflow(kind, text) {
  try {
    const file = { lines: text.split('\n'), positions: new WeakMap() }
    const doc = parseYaml(text, { workflow: true, lines: file.positions })
    if (!isMap(doc)) throw new YamlError(`${kind === 'action' ? 'an action' : 'a workflow'} is not a mapping`)
    if (kind === 'action') return { triggers: [], ...runsOf(file, doc) }
    return { triggers: triggersOf(doc.on), using: null, usingLine: null, dockerfile: null, jobs: jobsOf(file, doc) }
  } catch (error) {
    if (error instanceof YamlError) return error
    throw error
  }
}
