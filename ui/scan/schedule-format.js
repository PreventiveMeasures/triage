import { effortName, modelName } from '../view/scan-models.js'
import { MAX_SCHEDULE_PROMPT, MAX_SCHEDULE_PROMPTS, MAX_SCHEDULE_REGIMES, MAX_SCHEDULE_SCANS, nextScheduleRun, parseScheduleName } from '../../common/managed/scan-schedule.ts'
import { duplicateRegimes } from './regimes.js'

// Drafts are what the editor holds while a schedule is changed; scheduleInput
// turns one into what the server takes.

export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const ANALYZERS = { generic: 'Generic', security: 'Security', correctness: 'Correctness', advanced: 'Advanced' }
const MODES = { code: 'Code', dependencies: 'Dependency alerts', agentic: 'Agentic' }

const twoDigits = value => String(value).padStart(2, '0')
export const utcHour = hour => `${twoDigits(hour)}:00 UTC`

export function localTime(at, { locale, timeZone } = {}) {
  return new Intl.DateTimeFormat(locale, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', ...timeZone ? { timeZone } : {} }).format(at)
}

export function cadenceLabel(cadence) {
  return cadence.every === 'week' ? `Weekly on ${WEEKDAYS[cadence.weekday]} at ${utcHour(cadence.hour)}` : `Daily at ${utcHour(cadence.hour)}`
}

const modelLabel = ({ model, effort }) => model ? `${modelName(model)} · ${effortName(effort)}` : 'No model chosen'

export function scanLabel(scan) {
  if (scan.mode === 'code' && scan.analyzer === 'advanced') {
    const count = scan.regimes?.length ?? 0
    return `Code · Advanced · ${count} ${count === 1 ? 'regime' : 'regimes'}`
  }
  const head = scan.mode === 'code' ? `Code · ${ANALYZERS[scan.analyzer] ?? scan.analyzer}${scan.isolate ? ' · Isolated' : ''}` : MODES[scan.mode] ?? scan.mode
  const prompts = scan.mode === 'agentic' ? (Array.isArray(scan.prompts) ? scan.prompts.filter(prompt => (typeof prompt === 'string' ? prompt : prompt.text).trim()).length : 0) : null
  return `${head}${prompts == null ? '' : ` · ${prompts} ${prompts === 1 ? 'prompt' : 'prompts'}`} · ${modelLabel(scan)}`
}

let nextDraftId = 0
const draftId = () => ++nextDraftId

// A saved Advanced scan's regimes were validated on save, so they start ready.
const NEW_SCAN = { mode: 'code', analyzer: 'security', isolate: false, model: null, effort: null }

export function scanDraft(scan = NEW_SCAN) {
  const advanced = scan.mode === 'code' && scan.analyzer === 'advanced'
  return {
    id: draftId(), mode: scan.mode, analyzer: scan.mode === 'code' ? scan.analyzer : 'security', isolate: scan.mode === 'code' && !advanced ? scan.isolate : false,
    model: advanced ? null : scan.model, effort: advanced ? null : scan.effort,
    regimes: advanced ? scan.regimes.map(regime => ({ ...regime })) : [], regimesReady: advanced,
    appModel: advanced ? { ...scan.appModel } : null, appModelAutomatic: !advanced,
    prompts: (scan.mode === 'agentic' && scan.prompts.length > 0 ? scan.prompts : ['']).map(promptDraft),
  }
}

export const promptDraft = (text = '') => ({ id: draftId(), text })

const overlong = prompt => prompt.text.trim().length > MAX_SCHEDULE_PROMPT

export function scheduleScan(draft) {
  if (draft.mode === 'code' && draft.analyzer === 'advanced') {
    return draft.regimesReady && draft.regimes.length > 0 && draft.regimes.length <= MAX_SCHEDULE_REGIMES && draft.appModel && !duplicateRegimes(draft.regimes).includes(true)
      ? { mode: 'code', analyzer: 'advanced', regimes: draft.regimes.map(({ mode, model, effort, isolate }) => ({ mode, model, effort, isolate })), appModel: { model: draft.appModel.model, effort: draft.appModel.effort } }
      : null
  }
  if (!draft.model || !draft.effort) return null
  const model = { model: draft.model, effort: draft.effort }
  if (draft.mode === 'code') return { mode: 'code', analyzer: draft.analyzer, isolate: draft.isolate, ...model }
  if (draft.mode === 'dependencies') return { mode: 'dependencies', ...model }
  const prompts = draft.prompts.map(prompt => prompt.text.trim()).filter(Boolean)
  return prompts.length > 0 && !draft.prompts.some(overlong) ? { mode: 'agentic', prompts, ...model } : null
}

export function scheduleDraft(schedule = null) {
  if (!schedule) {
    return { id: null, name: '', enabled: true, cadence: { every: 'day', hour: 6 }, onlyChanged: true, targets: [], hiddenTargets: 0, scans: [scanDraft()] }
  }
  return {
    id: schedule.id, name: schedule.name, enabled: schedule.enabled, cadence: { ...schedule.cadence }, onlyChanged: schedule.onlyChanged,
    targets: schedule.targets.map(({ repoId, path, fullName }) => ({ repoId, path, fullName })), hiddenTargets: schedule.hiddenTargets,
    scans: schedule.scans.map(scan => scanDraft(scan)),
  }
}

// `missing` names the first thing wanting, for the footer.
export function scheduleInput(draft) {
  if (parseScheduleName(draft.name) === null) return { input: null, missing: 'Name the schedule.' }
  if (draft.targets.length === 0) return { input: null, missing: 'Choose a stasis.lock.json to build.' }
  if (draft.scans.length === 0) return { input: null, missing: 'Add a scan.' }
  const scans = draft.scans.map(scheduleScan)
  const unready = scans.indexOf(null)
  if (unready >= 0) return { input: null, missing: `Finish scan ${unready + 1}: ${scanProblem(draft.scans[unready])}` }
  const keys = scans.map(scan => JSON.stringify(scan))
  if (new Set(keys).size !== keys.length) return { input: null, missing: 'Two scans are the same. Change or remove one.' }
  const cadence = draft.cadence.every === 'week' ? { every: 'week', weekday: draft.cadence.weekday ?? 1, hour: draft.cadence.hour } : { every: 'day', hour: draft.cadence.hour }
  return { input: { name: draft.name.trim(), enabled: draft.enabled, cadence, onlyChanged: draft.onlyChanged, targets: draft.targets.map(({ repoId, path }) => ({ repoId, path })), scans }, missing: null }
}

export function scanProblem(draft) {
  if (scheduleScan(draft)) return null
  if (draft.mode === 'code' && draft.analyzer === 'advanced') {
    return draft.regimes.length > MAX_SCHEDULE_REGIMES ? `use at most ${MAX_SCHEDULE_REGIMES} regimes.` : 'its regimes are loading or repeat one another.'
  }
  if (!draft.model) return 'choose a model.'
  const long = draft.prompts.findIndex(overlong)
  if (draft.mode === 'agentic' && long >= 0) return `shorten prompt ${long + 1} to ${MAX_SCHEDULE_PROMPT.toLocaleString()} characters.`
  return 'write at least one prompt.'
}

// Weekly without a weekday yet counts as Monday, as scheduleInput sends it.
export const nextRun = (cadence, now = Date.now()) => nextScheduleRun(cadence.every === 'week' ? { every: 'week', weekday: cadence.weekday ?? 1, hour: cadence.hour } : cadence, now)

export const canAddScan = draft => draft.scans.length < MAX_SCHEDULE_SCANS
export const canAddPrompt = scan => scan.prompts.length < MAX_SCHEDULE_PROMPTS

const SCHEDULE_ERRORS = {
  'bad-name': 'Name the schedule in 100 characters at most.',
  'bad-cadence': 'Choose when the schedule runs.',
  'bad-targets': 'Choose between 1 and 100 stasis.lock.json files.',
  'bad-scans': 'A scan names a model it can’t use, or two scans are the same.',
  'no-repository': 'A chosen repository is no longer connected, or you can no longer read it.',
  'target-scope': 'A chosen stasis.lock.json is outside the directories you can read.',
  'not-owner': 'Only its owner can change this schedule. You can pause or delete it.',
  'no-schedule': 'This schedule no longer exists.',
  'github-token-required': 'Sign in with GitHub again to list this repository’s files.',
  forbidden: 'Only managers and admins can schedule scans.',
}

export const scheduleErrorMessage = (code, status) => SCHEDULE_ERRORS[code] ?? (status ? `HTTP ${status}${code ? `: ${code}` : ''}` : String(code))

// What a run made of a lockfile (server-managed/scan-schedules.ts ScheduleTargetResult).
const RESULT_STATES = { queued: 'Waiting', running: 'Building', built: 'Built', unchanged: 'Unchanged', skipped: 'Skipped', failed: 'Failed' }
const RESULT_ERRORS = {
  'owner-role': 'its owner is no longer a manager or admin',
  'no-repository': 'the repository isn’t connected, or its owner can no longer read it',
  'target-scope': 'it is outside the directories its owner can read',
  'build-scope': 'its entries are outside the directories its owner can read',
  'github-token-required': 'its owner must sign in with GitHub again',
  'repository-changed': 'the repository changed while it was built',
  'no-head': 'the default branch has no commit',
  'no-lockfile': 'the default branch no longer has it',
  'no-entries': 'no stasis.config.json beside it lists entries',
  'too-many-entries': 'its stasis.config.json lists more than 100 entries, or its patterns span more than 20 directories',
  'directory-too-large': 'its directory holds 1,000 items or more, more than GitHub lists at once',
  'config-patterns': 'its stasis.config.json has a pattern a server build doesn’t expand, such as one with ** or braces',
  'bundle-conflict': 'an identical bundle exists that its owner can’t read',
  'gave-up': 'its build was tried 3 times without finishing',
  'run-failed': 'an unexpected error',
}
const SCAN_STATUSES = { unsupported: 'scans not sent: no scan service is connected yet' }
const shortCommit = commit => commit ? ` at ${commit.slice(0, 7)}` : ''

export function resultLabel(result) {
  if (!result) return 'Not run yet'
  const head = `${RESULT_STATES[result.state] ?? result.state}${result.state === 'built' || result.state === 'unchanged' ? shortCommit(result.commit) : ''}`
  if (result.error) return `${head}: ${RESULT_ERRORS[result.error] ?? result.error}`
  return result.scanStatus ? `${head} · ${SCAN_STATUSES[result.scanStatus] ?? `scans ${result.scanStatus}`}` : head
}

// The lockfiles of its latest run, counted by what came of them, in RESULT_STATES' order.
export function lastRunSummary(targets) {
  const counts = new Map()
  for (const { result } of targets) if (result) counts.set(result.state, (counts.get(result.state) ?? 0) + 1)
  return Object.keys(RESULT_STATES).filter(state => counts.has(state)).map(state => `${counts.get(state)} ${RESULT_STATES[state].toLowerCase()}`).join(' · ')
}
