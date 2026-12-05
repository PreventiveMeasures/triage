// Shared by the server and the Schedules tab so both validate the same way.
// Run by server-managed/scan-schedule-runner.ts; see doc/bundles.md#scheduled-scans.

export const SCHEDULE_LOCKFILE = 'stasis.lock.json'
export const MAX_SCHEDULE_NAME = 100
export const MAX_SCHEDULE_TARGETS = 100
export const MAX_SCHEDULE_SCANS = 8
export const MAX_SCHEDULE_REGIMES = 16
export const MAX_SCHEDULE_PROMPTS = 10
export const MAX_SCHEDULE_PROMPT = 4000

// No Reports: it reads saved reports or scan results, not a bundle.
export const SCHEDULE_SCAN_MODES = ['code', 'dependencies', 'agentic'] as const
export const SCHEDULE_ANALYZERS = ['generic', 'security', 'correctness', 'advanced'] as const
export const SCAN_REGIME_MODES = ['security', 'generic', 'correctness'] as const
export type ScheduleScanMode = typeof SCHEDULE_SCAN_MODES[number]
export type ScheduleAnalyzer = typeof SCHEDULE_ANALYZERS[number]
export type ScanRegimeMode = typeof SCAN_REGIME_MODES[number]

// Hours are UTC; weekday 0 is Sunday.
export type ScheduleCadence = { every: 'day'; hour: number } | { every: 'week'; weekday: number; hour: number }
export interface ScheduleTarget { repoId: number; path: string }
export interface ScheduleModel { model: string; effort: string }
export interface ScheduleRegime extends ScheduleModel { mode: ScanRegimeMode; isolate: boolean }
// As Run scan describes one, minus what needs a built bundle (scope, excluded
// files) and Offline, which would never send a request.
export type ScheduleScan =
  | ({ mode: 'code'; analyzer: Exclude<ScheduleAnalyzer, 'advanced'>; isolate: boolean } & ScheduleModel)
  | { mode: 'code'; analyzer: 'advanced'; regimes: ScheduleRegime[]; appModel: ScheduleModel }
  | ({ mode: 'dependencies' } & ScheduleModel)
  | ({ mode: 'agentic'; prompts: string[] } & ScheduleModel)
export interface ScheduleInput {
  name: string
  enabled: boolean
  cadence: ScheduleCadence
  // Skip a lockfile whose default branch head hasn't moved since its last build.
  onlyChanged: boolean
  targets: ScheduleTarget[]
  scans: ScheduleScan[]
}
export type ScheduleModels = readonly { id: string; efforts: readonly string[] }[]
export type ScheduleError = 'bad-schedule' | 'bad-name' | 'bad-cadence' | 'bad-targets' | 'bad-scans'

const plainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const among = <T extends string>(values: readonly T[], value: unknown): value is T => typeof value === 'string' && (values as readonly string[]).includes(value)
const integerIn = (value: unknown, min: number, max: number): value is number => Number.isInteger(value) && (value as number) >= min && (value as number) <= max

// '' for the repository root.
export function lockfileDirectory(path: string): string {
  return path === SCHEDULE_LOCKFILE ? '' : path.slice(0, -SCHEDULE_LOCKFILE.length - 1)
}

// A lockfile inside node_modules belongs to an installed package, not the repository.
export function isScheduleLockfile(path: unknown): path is string {
  if (typeof path !== 'string' || path.length > 1024 || /[\\\p{Cc}]/u.test(path)) return false
  const parts = path.split('/')
  return parts.at(-1) === SCHEDULE_LOCKFILE && parts.every(part => part !== '' && part !== '.' && part !== '..') && !parts.includes('node_modules')
}

export function parseScheduleCadence(value: unknown): ScheduleCadence | null {
  if (!plainObject(value) || !integerIn(value['hour'], 0, 23)) return null
  const hour = value['hour']
  if (value['every'] === 'day') return { every: 'day', hour }
  return value['every'] === 'week' && integerIn(value['weekday'], 0, 6) ? { every: 'week', weekday: value['weekday'], hour } : null
}

// Deduplicated and sorted, so saving the same choice twice stores the same rows.
export function parseScheduleTargets(value: unknown): ScheduleTarget[] | null {
  if (!Array.isArray(value) || value.length === 0) return null
  const targets = new Map<string, ScheduleTarget>()
  for (const target of value) {
    if (!plainObject(target) || !Number.isSafeInteger(target['repoId']) || (target['repoId'] as number) <= 0 || !isScheduleLockfile(target['path'])) return null
    const repoId = target['repoId'] as number
    const path = target['path']
    targets.set(`${repoId}\0${path}`, { repoId, path })
  }
  if (targets.size > MAX_SCHEDULE_TARGETS) return null
  return [...targets.values()].toSorted((a, b) => a.repoId - b.repoId || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

function scheduleModel(value: Record<string, unknown>, models: ScheduleModels): ScheduleModel | null {
  const { model, effort } = value
  const known = typeof model === 'string' ? models.find(candidate => candidate.id === model) : undefined
  return known && typeof effort === 'string' && known.efforts.includes(effort) ? { model: known.id, effort } : null
}

// Repeated Advanced regimes are refused, as Run scan refuses them (duplicateRegimes).
export function parseScheduleScan(value: unknown, models: ScheduleModels): ScheduleScan | null {
  if (!plainObject(value) || !among(SCHEDULE_SCAN_MODES, value['mode'])) return null
  const mode = value['mode']
  if (mode === 'code' && value['analyzer'] === 'advanced') {
    const { regimes } = value
    const appModel = plainObject(value['appModel']) ? scheduleModel(value['appModel'], models) : null
    if (!appModel || !Array.isArray(regimes) || regimes.length === 0 || regimes.length > MAX_SCHEDULE_REGIMES) return null
    const parsed: ScheduleRegime[] = []
    for (const regime of regimes) {
      const model = plainObject(regime) ? scheduleModel(regime, models) : null
      if (!model || !among(SCAN_REGIME_MODES, regime['mode']) || typeof regime['isolate'] !== 'boolean') return null
      parsed.push({ mode: regime['mode'], ...model, isolate: regime['isolate'] })
    }
    const keys = new Set(parsed.map(regime => JSON.stringify([regime.mode, regime.model, regime.effort, regime.isolate])))
    return keys.size === parsed.length ? { mode, analyzer: 'advanced', regimes: parsed, appModel } : null
  }
  const model = scheduleModel(value, models)
  if (!model) return null
  if (mode === 'code') {
    const { analyzer, isolate } = value
    return among(SCHEDULE_ANALYZERS, analyzer) && analyzer !== 'advanced' && typeof isolate === 'boolean' ? { mode, analyzer, isolate, ...model } : null
  }
  if (mode === 'dependencies') return { mode, ...model }
  const { prompts } = value
  if (!Array.isArray(prompts) || prompts.length > MAX_SCHEDULE_PROMPTS || !prompts.every(prompt => typeof prompt === 'string' && prompt.length <= MAX_SCHEDULE_PROMPT)) return null
  const told = (prompts as string[]).map(prompt => prompt.trim()).filter(Boolean)
  return told.length > 0 ? { mode, prompts: told, ...model } : null
}

export function parseScheduleScans(value: unknown, models: ScheduleModels): ScheduleScan[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_SCHEDULE_SCANS) return null
  const scans: ScheduleScan[] = []
  for (const scan of value) {
    const parsed = parseScheduleScan(scan, models)
    if (!parsed) return null
    scans.push(parsed)
  }
  return new Set(scans.map(scan => JSON.stringify(scan))).size === scans.length ? scans : null
}

export function parseScheduleName(value: unknown): string | null {
  const name = typeof value === 'string' ? value.trim() : ''
  return name.length > 0 && name.length <= MAX_SCHEDULE_NAME && !/\p{Cc}/u.test(name) ? name : null
}

// Reports the first wrong part only, in field order.
export function parseScheduleInput(value: unknown, models: ScheduleModels): { ok: true; schedule: ScheduleInput } | { ok: false; error: ScheduleError } {
  if (!plainObject(value) || typeof value['enabled'] !== 'boolean' || typeof value['onlyChanged'] !== 'boolean') return { ok: false, error: 'bad-schedule' }
  const name = parseScheduleName(value['name'])
  if (name === null) return { ok: false, error: 'bad-name' }
  const cadence = parseScheduleCadence(value['cadence'])
  if (!cadence) return { ok: false, error: 'bad-cadence' }
  const targets = parseScheduleTargets(value['targets'])
  if (!targets) return { ok: false, error: 'bad-targets' }
  const scans = parseScheduleScans(value['scans'], models)
  if (!scans) return { ok: false, error: 'bad-scans' }
  return { ok: true, schedule: { name, enabled: value['enabled'], cadence, onlyChanged: value['onlyChanged'], targets, scans } }
}

const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS

// Strictly after `after`, so a run at its slot schedules the next one.
export function nextScheduleRun(cadence: ScheduleCadence, after: number): number {
  const day = Math.floor(after / DAY_MS) * DAY_MS
  let next = day + cadence.hour * HOUR_MS
  if (cadence.every === 'week') {
    // The epoch was a Thursday (4).
    const weekday = (Math.floor(after / DAY_MS) + 4) % 7
    next += ((cadence.weekday - weekday + 7) % 7) * DAY_MS
    return next > after ? next : next + 7 * DAY_MS
  }
  return next > after ? next : next + DAY_MS
}
