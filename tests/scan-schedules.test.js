// Scans' Schedules tab (ui/scan/schedules.js): its drafts as the server takes
// them, its lockfile picker, its list, and the page's tab for it.
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import './_polyfills.js'
import { liveAt, templateText, templates } from './_lit.js'
import { parseScheduleInput } from '../common/managed/scan-schedule.ts'
import { cadenceLabel, lastRunSummary, localTime, nextRun, resultLabel, scanDraft, scanLabel, scanProblem, scheduleDraft, scheduleErrorMessage, scheduleInput, scheduleScan }
  from '../ui/scan/schedule-format.js'
import { ScheduleLockfiles } from '../ui/scan/schedule-lockfiles.js'
import { ScanSchedules } from '../ui/scan/schedules.js'
import { ScanPage } from '../ui/scan/page.js'
import { ScanModeSelector } from '../ui/scan/mode-selector.js'

const MODELS = [{ id: 'anthropic/claude-opus-5.5', efforts: ['low', 'high', 'max'] }, { id: 'openai/gpt-6', efforts: ['medium'] }]
const opus = { model: 'anthropic/claude-opus-5.5', effort: 'max' }
const SCANS = [
  { mode: 'code', analyzer: 'security', isolate: true, ...opus },
  { mode: 'code', analyzer: 'advanced', regimes: [{ mode: 'generic', ...opus, isolate: false }, { mode: 'security', model: 'openai/gpt-6', effort: 'medium', isolate: true }], appModel: opus },
  { mode: 'dependencies', model: 'openai/gpt-6', effort: 'medium' },
  { mode: 'agentic', prompts: ['Auth', 'Payments'], ...opus },
]
const listed = (more = {}) => ({ id: 's1', name: 'Nightly', enabled: true, cadence: { every: 'day', hour: 6 }, onlyChanged: true,
  targets: [{ repoId: 1, path: 'stasis.lock.json', fullName: 'org/one' }], hiddenTargets: 0, scans: [SCANS[0]], owner: { id: 'u1', login: 'ada' }, mine: true,
  nextRunAt: Date.parse('2026-12-06T06:00:00Z'), lastRunAt: null, createdAt: 0, updatedAt: 0, ...more })

describe('Schedule drafts', () => {
  test('each scan a schedule keeps comes back from its draft as it was, and the server takes it', () => {
    for (const scan of SCANS) assert.deepEqual(scheduleScan(scanDraft(scan)), scan, scan.mode)
    const draft = scheduleDraft(listed({ scans: SCANS, cadence: { every: 'week', weekday: 3, hour: 22 } }))
    const { input, missing } = scheduleInput(draft)
    assert.equal(missing, null)
    assert.deepEqual(input, { name: 'Nightly', enabled: true, cadence: { every: 'week', weekday: 3, hour: 22 }, onlyChanged: true, targets: [{ repoId: 1, path: 'stasis.lock.json' }], scans: SCANS })
    assert.deepEqual(parseScheduleInput(input, MODELS), { ok: true, schedule: input }, 'as the server parses it')
  })

  test('a draft tells what it wants before it can be saved', () => {
    const draft = scheduleDraft()
    assert.deepEqual([draft.cadence, draft.enabled, draft.onlyChanged, draft.scans.length], [{ every: 'day', hour: 6 }, true, true, 1])
    assert.equal(scheduleInput(draft).missing, 'Name the schedule.')
    const named = { ...draft, name: '  Nightly  ' }
    assert.equal(scheduleInput(named).missing, 'Choose a stasis.lock.json to build.')
    const targeted = { ...named, targets: [{ repoId: 2, path: 'web/stasis.lock.json', fullName: 'org/two' }] }
    assert.equal(scheduleInput(targeted).missing, 'Finish scan 1: choose a model.', 'a new scan has no model till its picker loads')
    const modelled = { ...targeted, scans: [{ ...targeted.scans[0], ...opus }] }
    assert.deepEqual(scheduleInput(modelled).input, { name: 'Nightly', enabled: true, cadence: { every: 'day', hour: 6 }, onlyChanged: true,
      targets: [{ repoId: 2, path: 'web/stasis.lock.json' }], scans: [{ mode: 'code', analyzer: 'security', isolate: false, ...opus }] })
    assert.equal(scheduleInput({ ...modelled, scans: [] }).missing, 'Add a scan.')
    assert.equal(scheduleInput({ ...modelled, scans: [modelled.scans[0], scanDraft(scheduleScan(modelled.scans[0]))] }).missing, 'Two scans are the same. Change or remove one.')
    const agentic = { ...scanDraft(SCANS[3]), prompts: [{ id: 1, text: '  ' }] }
    assert.equal(scanProblem(agentic), 'write at least one prompt.')
    assert.deepEqual(scheduleScan({ ...agentic, prompts: [{ id: 1, text: ' Auth ' }, { id: 2, text: '' }] }).prompts, ['Auth'], 'trimmed, blanks dropped')
    const advanced = { ...scanDraft(SCANS[1]), regimesReady: false }
    assert.equal(scanProblem(advanced), 'its regimes are loading or repeat one another.')
    assert.equal(scanProblem({ ...advanced, regimesReady: true, regimes: [SCANS[1].regimes[0], SCANS[1].regimes[0]] }), 'its regimes are loading or repeat one another.', 'a regime twice')
    // Weekly from Daily takes Monday till a weekday is chosen.
    assert.deepEqual(scheduleInput({ ...modelled, cadence: { every: 'week', hour: 6 } }).input.cadence, { every: 'week', weekday: 1, hour: 6 })
    assert.deepEqual(scheduleInput({ ...modelled, cadence: { every: 'day', weekday: 4, hour: 6 } }).input.cadence, { every: 'day', hour: 6 }, 'Daily drops its weekday')
  })

  test('a prompt or regimes over what the server takes are told by their limit, before saving', () => {
    const drafted = scan => scheduleInput(scheduleDraft(listed({ scans: [scan] })))
    const efforts = ['low', 'high', 'max']
    const regimes = ['security', 'generic', 'correctness'].flatMap(mode => efforts.flatMap(effort => [true, false].map(isolate => ({ mode, model: opus.model, effort, isolate }))))
    const advanced = count => drafted({ ...SCANS[1], regimes: regimes.slice(0, count) })
    const agentic = length => drafted({ ...SCANS[3], prompts: ['Auth', ` ${'x'.repeat(length)} `] })
    for (const { input } of [advanced(16), agentic(4000)]) assert.equal(parseScheduleInput(input, MODELS).ok, true)
    assert.deepEqual(advanced(17), { input: null, missing: 'Finish scan 1: use at most 16 regimes.' })
    assert.deepEqual(agentic(4001), { input: null, missing: `Finish scan 1: shorten prompt 2 to ${(4000).toLocaleString()} characters.` })
  })

  test('labels: cadence, scans, next run, errors', () => {
    assert.equal(cadenceLabel({ every: 'day', hour: 6 }), 'Daily at 06:00 UTC')
    assert.equal(cadenceLabel({ every: 'week', weekday: 0, hour: 23 }), 'Weekly on Sunday at 23:00 UTC')
    assert.deepEqual(SCANS.map(scanLabel), ['Code · Security · Isolated · Claude Opus 5.5 · Max', 'Code · Advanced · 2 regimes', 'Dependency alerts · GPT-6 · Medium', 'Agentic · 2 prompts · Claude Opus 5.5 · Max'])
    assert.equal(scanLabel(scanDraft()), 'Code · Security · No model chosen')
    assert.equal(nextRun({ every: 'week', hour: 3 }, Date.parse('2026-12-05T11:30:00Z')), Date.parse('2026-12-07T03:00:00Z'), 'Monday where none is chosen')
    assert.equal(localTime(Date.parse('2026-12-06T06:00:00Z'), { locale: 'en-US', timeZone: 'UTC' }), 'Sun, Dec 6, 6:00 AM')
    assert.equal(scheduleErrorMessage('target-scope', 403), 'A chosen stasis.lock.json is outside the directories you can read.')
    assert.equal(scheduleErrorMessage('surprise', 500), 'HTTP 500: surprise')
  })

  test('labels: what a run made of each lockfile, and of them all', () => {
    const result = (state, more = {}) => ({ state, runAt: 0, at: 0, commit: 'abcdef0123'.padEnd(40, '0'), error: null, scanStatus: null, ...more })
    assert.equal(resultLabel(result('built', { scanStatus: 'unsupported' })), 'Built at abcdef0 · scans not sent: no scan service is connected yet')
    assert.equal(resultLabel(result('unchanged')), 'Unchanged at abcdef0')
    assert.equal(resultLabel(result('skipped', { error: 'no-entries' })), 'Skipped: no stasis.config.json beside it lists entries')
    assert.equal(resultLabel(result('failed', { error: 'build-timeout' })), 'Failed: build-timeout', 'a build\'s own code as it is')
    assert.equal(resultLabel(result('queued', { commit: null })), 'Waiting')
    assert.equal(resultLabel(null), 'Not run yet')
    assert.equal(lastRunSummary([{ result: result('failed') }, { result: null }, { result: result('built') }, { result: result('built') }, { result: result('running') }]),
      '1 building · 2 built · 1 failed')
    assert.equal(lastRunSummary([{ result: null }]), '')
  })
})

describe('Schedule lockfiles', () => {
  test('lists each repository, at most four at a time, and keeps each answer to its own', async () => {
    const picker = new ScheduleLockfiles()
    picker.repositories = Array.from({ length: 6 }, (_, i) => ({ id: i + 1, label: `org/r${i + 1}` }))
    let most = 0
    let running = 0
    const releases = []
    picker.load = async repoId => {
      running++
      most = Math.max(most, running)
      await new Promise(resolve => { releases.push(resolve) })
      running--
      if (repoId === 3) throw new Error('HTTP 502')
      return { lockfiles: repoId === 1 ? [{ path: 'b/stasis.lock.json', configured: false }, { path: 'stasis.lock.json', configured: true }] : [], cut: repoId === 2 }
    }
    picker._listMissing()
    assert.equal(most, 4)
    while (releases.length > 0) { releases.shift()(); await new Promise(resolve => { setImmediate(resolve) }) }
    assert.equal(most, 4)
    assert.deepEqual([...picker._found].map(([id, found]) => [id, found.status, found.lockfiles.map(lockfile => lockfile.path), found.cut]),
      [[1, 'ready', ['b/stasis.lock.json', 'stasis.lock.json'], false], [2, 'ready', [], true], [3, 'error', [], false], [4, 'ready', [], false], [5, 'ready', [], false], [6, 'ready', [], false]])
    const text = templateText(picker.render())
    assert.match(text, /org\/r1/u)
    assert.doesNotMatch(text, /org\/r4/u, 'a repository without one is counted, not shown')
    assert.match(text, /4 repositories have no stasis\.lock\.json/u)
    assert.match(text, /Couldn’t list org\/r3: HTTP 502/u)
    assert.equal(text.match(/>No stasis\.config\.json</gu)?.length, 1)
    assert.match(text, /lists entries to build: each run skips it/u, 'as the runner does')
  })

  test('chooses lockfiles one at a time or a repository’s all, keeping one no longer listed', () => {
    const picker = new ScheduleLockfiles()
    const repo = { id: 1, label: 'org/one' }
    picker.repositories = [repo]
    picker._found = new Map([[1, { status: 'ready', lockfiles: [{ path: 'a/stasis.lock.json', configured: true }, { path: 'stasis.lock.json', configured: true }], cut: false, error: null }]])
    picker.value = [{ repoId: 1, path: 'gone/stasis.lock.json', fullName: 'org/one' }]
    const told = []
    picker.addEventListener('targets-change', event => told.push(event.detail.value))
    assert.match(templateText(picker.render()), /gone\/stasis\.lock\.json.*Not at the default branch head/su)
    picker._toggle(repo, ['a/stasis.lock.json'], true)
    assert.deepEqual(told.at(-1).map(target => target.path), ['gone/stasis.lock.json', 'a/stasis.lock.json'])
    picker._toggle(repo, ['a/stasis.lock.json', 'gone/stasis.lock.json', 'stasis.lock.json'], false)
    assert.deepEqual(told.at(-1), [])
    picker._query = 'a/'
    picker.value = []
    assert.doesNotMatch(templateText(picker.render()), /"stasis\.lock\.json"|>stasis\.lock\.json</u, 'filtered')
  })

  test('a lockfile chosen stays ticked, its repository too, as one no longer listed before it is cleared, and gone', () => {
    const picker = new ScheduleLockfiles()
    picker.repositories = [{ id: 1, label: 'org/one' }, { id: 2, label: 'org/two' }]
    const target = (repoId, path) => ({ repoId, path, fullName: `org/${repoId}` })
    const boxes = () => templates(picker.render()).map(template => liveAt(template, '.checked')).filter(checked => checked !== undefined)
    picker.value = [target(1, 'gone/stasis.lock.json'), target(1, 'old/stasis.lock.json'), target(2, 'stasis.lock.json')]
    assert.deepEqual(boxes(), [true, true, true, true, true])
    picker._toggle(picker.repositories[0], ['gone/stasis.lock.json'], false)
    assert.deepEqual(boxes(), [true, true, true, true], 'put back in the box just cleared')
    picker._toggle(picker.repositories[0], ['old/stasis.lock.json'], false)
    assert.deepEqual(boxes(), [true, true])
  })
})

describe('Schedules tab', () => {
  // A server keeping `schedules`, each call told to `calls`.
  const host = (schedules, calls = []) => {
    let kept = [...schedules]
    const keep = schedule => { kept = [...kept.filter(item => item.id !== schedule.id), schedule]; return schedule }
    return {
      list: () => Promise.resolve([...kept]),
      lockfiles: () => Promise.resolve({ lockfiles: [], cut: false }),
      save: (input, id) => { calls.push(['save', input, id]); return Promise.resolve(keep({ ...listed(), ...input, id: id ?? 'new', targets: input.targets.map(target => ({ ...target, fullName: 'org/two' })) })) },
      setEnabled: (id, enabled) => { calls.push(['enabled', id, enabled]); return Promise.resolve(keep({ ...kept.find(item => item.id === id), enabled, nextRunAt: enabled ? 1 : null })) },
      remove: id => { calls.push(['remove', id]); kept = kept.filter(item => item.id !== id); return Promise.resolve() },
    }
  }

  test('lists each schedule: its cadence, targets, scans, owner, and what its reader may do', async () => {
    const element = new ScanSchedules()
    element.host = host([listed(), listed({ id: 's2', name: 'Weekly', enabled: false, nextRunAt: null, mine: false, owner: { id: 'u2', login: 'bob' }, hiddenTargets: 2 })])
    await element._load()
    const text = templateText(element.render())
    assert.match(text, /Nightly.*Active.*Daily at 06:00 UTC · when changed · 1 lockfile · 1 scan · Next run/su)
    assert.match(text, /org\/one\/stasis\.lock\.json/u)
    assert.match(text, /Weekly.*Paused.*Paused · Owner bob/su)
    assert.match(text, /2 lockfiles are in a repository or directory you can no longer read/u)
    assert.equal(text.match(/>Edit</gu)?.length, 1, 'only its owner edits one')
    assert.equal(text.match(/>Delete</gu)?.length, 2)
    assert.doesNotMatch(text, /Last run/u, 'none run yet')
  })

  test('tells a schedule\'s last run: each lockfile\'s result in its tooltip', async () => {
    const element = new ScanSchedules()
    const ran = Date.parse('2026-12-05T06:00:00Z')
    element.host = host([listed({ lastRunAt: ran, targets: [
      { repoId: 1, path: 'stasis.lock.json', fullName: 'org/one', result: { state: 'built', runAt: ran, at: ran, commit: 'a'.repeat(40), error: null, scanStatus: 'unsupported' } },
      { repoId: 1, path: 'cli/stasis.lock.json', fullName: 'org/one', result: { state: 'skipped', runAt: ran, at: ran, commit: null, error: 'no-entries', scanStatus: null } },
    ] })])
    await element._load()
    const text = templateText(element.render())
    assert.match(text, new RegExp(`Last run ${localTime(ran)}: 1 built · 1 skipped`, 'u'))
    assert.match(text, /org\/one\/stasis\.lock\.json: Built at aaaaaaa · scans not sent[^\n]*\norg\/one\/cli\/stasis\.lock\.json: Skipped: no stasis\.config\.json/u)
  })

  test('creates, pauses and deletes, telling the server’s refusals', async () => {
    const calls = []
    const element = new ScanSchedules()
    element.host = host([], calls)
    await element._load()
    assert.match(templateText(element.render()), /No schedules yet/u)
    element._edit(null)
    assert.equal(element._expanded, element._draft.scans[0].id, 'a new schedule opens its scan')
    let text = templateText(element.render())
    assert.match(text, /New schedule.*Create schedule.*Name the schedule\./su)
    assert.match(text, /scan-mode-selector/u)
    element._change({ name: 'Nightly', targets: [{ repoId: 2, path: 'stasis.lock.json', fullName: 'org/two' }] })
    element._updateScan(element._draft.scans[0].id, opus)
    text = templateText(element.render())
    assert.match(text, /1 lockfile × 1 scan: 1 scan a run/u)
    await element._save(scheduleInput(element._draft).input)
    assert.equal(calls[0][0], 'save')
    assert.equal(calls[0][2], null)
    assert.equal(element._draft, null)
    assert.match(element._notice, /Schedule “Nightly” saved\. Next run/u)
    await element._load()
    assert.deepEqual(element._schedules.map(schedule => [schedule.id, schedule.targets]), [['new', [{ repoId: 2, path: 'stasis.lock.json', fullName: 'org/two' }]]])

    await element._setEnabled(element._schedules[0], false)
    assert.deepEqual(calls.at(-1), ['enabled', 'new', false])
    globalThis.confirm = () => true
    try { await element._remove(element._schedules[0]) } finally { delete globalThis.confirm }
    assert.deepEqual(calls.at(-1), ['remove', 'new'])
    assert.deepEqual(element._schedules, [])

    element.host = { ...host([]), save: () => Promise.reject(Object.assign(new Error('HTTP 403'), { status: 403, code: 'target-scope' })) }
    element._edit(listed())
    await element._save(scheduleInput(element._draft).input)
    assert.equal(element._saveError, 'A chosen stasis.lock.json is outside the directories you can read.')
    assert.notEqual(element._draft, null, 'kept to be corrected')
  })

  test('Advanced starts from its scan’s own analyzer, and a new scan takes the last one’s model', () => {
    const element = new ScanSchedules()
    element.host = host([])
    element._edit(null)
    const [first] = element._draft.scans
    element._updateScan(first.id, { analyzer: 'correctness', isolate: true, ...opus })
    element._setAnalyzer(element._draft.scans[0], 'advanced')
    assert.deepEqual(element._draft.scans[0].regimes, [{ mode: 'correctness', ...opus, isolate: true }])
    assert.equal(element._draft.scans[0].regimesReady, false)
    element._setAnalyzer(element._draft.scans[0], 'security')
    element._addScan()
    assert.deepEqual([element._draft.scans[1].model, element._draft.scans[1].effort, element._expanded], [opus.model, opus.effort, element._draft.scans[1].id])
    element._removeScan(element._draft.scans[1].id)
    assert.equal(element._draft.scans.length, 1)
    element._removeScan(element._draft.scans[0].id)
    assert.equal(element._draft.scans.length, 1, 'one scan at least')
  })

  test('the Scans page shows the tab where its host keeps schedules, and the mode selector only the modes a schedule takes', () => {
    const page = new ScanPage()
    page.source = { repositories: [{ id: 1, label: 'org/one' }, { id: 'unattached', label: 'Unattached' }], bundles: [], scans: [] }
    assert.doesNotMatch(templateText(page.render()), />Schedules</u)
    page.schedules = host([])
    assert.match(templateText(page.render()), />Schedules</u)
    page._tab = 'schedules'
    assert.match(templateText(page.render()), /<scan-schedules/u)
    assert.deepEqual(page._scheduleRepositories, [{ id: 1, label: 'org/one' }], 'none for Unattached')
    assert.equal(page._scheduleRepositories, page._scheduleRepositories, 'the same while the source is')
    page.schedules = null
    page.updated(new Map([['schedules', host([])]]))
    assert.equal(page._tab, 'new')

    const selector = new ScanModeSelector()
    selector.modes = ['code', 'dependencies', 'agentic']
    const text = templateText(selector.render())
    assert.match(text, /--mode-count: 3/u)
    assert.doesNotMatch(text, /value="report"|Reports?</u)
  })
})
