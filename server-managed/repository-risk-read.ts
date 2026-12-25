// A repository as a risk scan reads it at its default branch's head: npm-ecosystem
// lockfiles, Dependabot alerts (never kept), Actions and Stasis reach. Listings,
// Actions' files and what is read beside a lockfile are kept by commit, lockfiles
// by blob, so GitHub is asked little else.
import { createHash } from 'node:crypto'
import type { LockfileFormat, RepoLockfile } from '@preventive/upstream/github.js'
import { GithubApiError } from './github-errors.ts'
import type { AlertsRead } from './dependabot-access.ts'
import { type DependabotAlert, alertVersions } from './dependabot-alerts.ts'
import { npmMalwareAdvisory } from '../risk/index.js'
import { type LockedPackage, type YarnConfig, type YarnManifests, isTestFixture, lockedPackages, yarnConfig, yarnManifests } from './locked-packages.ts'
import type { Lru } from './lru.ts'
import type { KeptStore } from './npm-kept.ts'
import { inTurns } from './queue.ts'
import { type WorkflowsRead, lastingRead, readActions } from './repository-actions.ts'
import { type RiskFailure, failureOf } from './repository-risk-assess.ts'
import type { LockfileLine, RepositoryRiskLine, RepositoryRiskRepo } from './repository-risk-lines.ts'
import type { StasisAdvised, StasisDependency } from './bundle-build.ts'
import { isStasisConfig } from './lockfile-scope.ts'
import type { StasisBuilt, StasisRead } from './stasis-dependencies.ts'

// The formats of npm's ecosystem, as findRepoLockfiles names them, and those
// of them read here.
const NPM_LOCKFILE_FORMATS: ReadonlySet<LockfileFormat> = new Set(['npm', 'pnpm', 'yarn', 'bun', 'deno'])
const READ_FORMATS: ReadonlySet<LockfileFormat> = new Set(['npm', 'pnpm', 'yarn'])

// How long the source's `listings` and `lockfiles` are read for: what
// GitHub has at a commit or a blob doesn't change, how it is read here may.
export const SCAN_READ_KEPT_MS = 24 * 60 * 60_000
// Bump when lockfiles are read otherwise, so earlier reads aren't reused.
const LOCKFILE_READER = 2
const LOCKFILES_AT_ONCE = 4

export type ListedLockfile = Pick<RepoLockfile, 'path' | 'format' | 'sha'>
export type LockfileRead = { packages: LockedPackage[] } | RiskFailure
// `recheck`: access to check again before the alerts are told.
export type DependabotRead = { alerts: DependabotAlert[]; recheck?(): Promise<void> } | RiskFailure
export type RepositoryFailure = Extract<RepositoryRiskLine, { type: 'repo'; error: string }>
// A repository GitHub has archived, which a scan reads no further: its
// history alone, nothing that installs anew.
export type RepositoryArchived = Extract<RepositoryRiskLine, { type: 'repo'; archived: true }>
// What Stasis reaches of a stasis.config.json (stasis-dependencies.ts): its npm
// versions, and those of other ecosystems for their advisories (`advised`, none
// where built before those were kept); `lockfiles` are those it names
// (namedLockfiles). A pending build tells meanwhile what the last built on its
// branch installs (`lastBuilt`, its commit), where one was.
type StasisReached = { dependencies: StasisDependency[]; advised?: StasisAdvised[] }
export type StasisConfigRow = { path: string; lockfiles?: string[] } & (StasisReached | { pending: true }
  | { pending: true; lastBuilt: string } & StasisReached | RiskFailure)
// A repository's stasis.config.json files, those of its `paths` alone, each
// what Stasis reaches of it, or why they couldn't be listed.
export type StasisConfigsRead = { configs: StasisConfigRow[] } | RiskFailure

// A version, as Stasis tells those it installs, whatever its integrity.
export const versionKey = ({ name, version }: { name: string; version: string }) => `${name}@${version}`
// Of builds still pending, which aren't waited for, what the last built on
// their branch installs.
export const stasisVersions = (read: StasisConfigsRead | null): string[] => [...new Set(read && 'configs' in read
  ? read.configs.flatMap(config => 'dependencies' in config ? config.dependencies.map(versionKey) : []) : [])]
export const stasisBuilding = (read: StasisConfigsRead | null): string[] => read && 'configs' in read ? read.configs.flatMap(config => 'pending' in config ? [config.path] : []) : []

// A config's read, a build still to be made with the last built at its branch's head (`last`), where one was.
export type RiskStasisRead = StasisRead | { status: 'pending'; last: StasisBuilt }

// What a config's build reaches of other ecosystems, where it was told.
export const advisedOf = (config: StasisConfigRow) => 'advised' in config ? config.advised : undefined

// A config's row of its read: a failed build told by its code (`detail`).
export function stasisConfigRow(path: string, read: RiskStasisRead): StasisConfigRow {
  const reached = ({ dependencies, advised }: StasisReached) => ({ dependencies, ...advised && { advised } })
  if (read.status === 'ready') return { path, ...reached(read) }
  if (read.status === 'pending') return 'last' in read ? { path, pending: true, ...reached(read.last), lastBuilt: read.last.commit } : { path, pending: true }
  return { path, error: 'stasis-failed', detail: read.error }
}

// A repository opened at its default branch's head (`commit`); `recheck` throws
// where access to it is gone.
export interface OpenedRepository {
  commit: string
  lockfiles(): Promise<ListedLockfile[]>
  file(path: string): Promise<string>
  recheck(): Promise<void>
  dependabot?(): Promise<AlertsRead>
  // Its workflows' paths, none where it has none.
  workflows?(): Promise<string[]>
  // Its files' paths at `commit`, and what Stasis reaches of the config at
  // `config`: a build is asked for where none is kept yet, never waited for.
  files?(): Promise<string[]>
  stasis?(config: string): Promise<RiskStasisRead>
}

// Kept beyond this instance (npm-kept.ts scanReadStore), so a scan answered in
// parts goes on from where the last stopped on whichever instance answers.
export interface ScanReads { listings?: KeptStore<ListedLockfile[]>; lockfiles?: KeptStore<LockfileRead>; lockfileKeys?: KeptStore<string>; actionFiles?: KeptStore<WorkflowsRead>;
  // The lockfiles each stasis.config.json names (namedLockfiles), by its commit and path.
  configLockfiles?: KeptStore<ConfigLockfiles> }
export type ConfigLockfiles = { lockfiles: string[] | null }

interface RepositoryReading<R extends RepositoryRiskRepo> {
  source: ScanReads & { open(repo: R): Promise<OpenedRepository | { archived: true }> }
  caches: { listings: Lru<ListedLockfile[]>; lockfiles: Lru<LockfileRead>; lockfileKeys: Lru<string>; actionFiles: Lru<WorkflowsRead>; configLockfiles: Lru<ConfigLockfiles> }
  signal: AbortSignal
  // Turns to ask repositories' Dependabot alerts in, across the scan.
  alerting: ReturnType<typeof inTurns>
}

// `recheck` just before lines are told, as GitHub may have withdrawn access meanwhile.
export interface RepositoryRead {
  commit: string
  lockfiles: { sha: string; line: LockfileLine }[]
  // Asked meanwhile, for the rest to be told without it.
  dependabot: Promise<DependabotRead | null>
  // Its Actions' files, where it lists its workflows.
  actions: WorkflowsRead | null
  // Its stasis.config.json files, where it has some and the source reads them.
  stasis: StasisConfigsRead | null
  recheck(): Promise<void>
}

// Whether a lockfile at `path` is of `paths` (RepositoryRiskRepo), as a
// stasis.config.json is.
export function lockfileOf(path: string, paths: readonly string[] | undefined) {
  const dir = path.slice(0, Math.max(path.lastIndexOf('/'), 0))
  return !paths || paths.some(scope => dir === '' || dir === scope || dir.startsWith(`${scope}/`) || scope.startsWith(`${dir}/`))
}

// What is kept by `key`: in this instance's memory, else in `store` within
// SCAN_READ_KEPT_MS, else `read` and kept in both, where it is to be.
async function keptRead<T>(memory: Lru<T>, store: KeptStore<T> | undefined, key: string, read: () => Promise<T>, keep = (_value: T) => true) {
  const known = memory.get(key)
  if (known !== undefined) return known
  const kept = await store?.read(key)
  if (kept && Date.now() - kept.at < SCAN_READ_KEPT_MS) { memory.set(key, kept.value); return kept.value }
  const value = await read()
  if (!keep(value)) return value
  memory.set(key, value)
  await store?.write(key, value, Date.now())
  return value
}

// Kept by `sha`, which covers the reader and, for a yarn.lock, the files read
// beside it; that one by commit too, so a commit read again asks GitHub for none
// of those. Neither is kept where GitHub failed to give one of those.
async function readLockfile({ source, caches }: RepositoryReading<RepositoryRiskRepo>, repo: number, opened: OpenedRepository,
  { path, format, sha }: ListedLockfile): Promise<{ sha: string; line: LockfileLine }> {
  const at = { type: 'lockfile', repo, path, format } as const
  if (!READ_FORMATS.has(format)) return { sha, line: { ...at, error: 'unsupported-format' } }
  try {
    let failed = false
    const file = (name: string) => opened.file(name).catch((error: unknown) => { failed ||= !(error instanceof GithubApiError && error.status === 404); throw error })
    const files = opened.files && (() => opened.files!().catch((error: unknown) => { failed = true; throw error }))
    let read: Promise<[YarnManifests | null, YarnConfig | null]> | undefined
    const beside = () => read ??= Promise.all([yarnManifests(path, file, files), yarnConfig(path, file, files)])
    const kept = format === 'yarn' ? await keptRead(caches.lockfileKeys, source.lockfileKeys, `${repo}@${opened.commit}\0${path}\0${LOCKFILE_READER}`, async () => {
      const [manifests, yarnrc] = await beside()
      return `${sha}@${LOCKFILE_READER}${manifests || yarnrc ? `+${createHash('sha256').update(JSON.stringify([manifests, yarnrc])).digest('hex').slice(0, 16)}` : ''}`
    }, () => !failed) : `${sha}@${LOCKFILE_READER}`
    return { sha: kept, line: { ...at, ...await keptRead(caches.lockfiles, source.lockfiles, `${format}\0${kept}`, async (): Promise<LockfileRead> => {
      const [manifests, yarnrc] = format === 'yarn' ? await beside() : [null, null]
      const text = await opened.file(path)
      try { return { packages: lockedPackages(format, text, { manifests, yarnrc }) } } catch (error) {
        return { error: 'lockfile-unreadable', ...error instanceof Error ? { detail: error.message.slice(0, 500) } : {} }
      }
    }, () => !failed) } }
  } catch (error) { return { sha, line: { ...at, ...failureOf(error) } } }
}

// Null where the scan stopped.
async function listLockfiles<R extends RepositoryRiskRepo>(reading: RepositoryReading<R>, repo: R):
  Promise<{ opened: OpenedRepository; lockfiles: ListedLockfile[] } | RepositoryFailure | RepositoryArchived | null> {
  let doing = 'opening it'
  try {
    const opened = await reading.source.open(repo)
    if (reading.signal.aborted) return null
    if ('archived' in opened) return { type: 'repo', id: repo.repoId, archived: true } as const
    doing = 'listing its lockfiles'
    const listed = await keptRead(reading.caches.listings, reading.source.listings, `${repo.repoId}@${opened.commit}`, () => opened.lockfiles())
    const lockfiles = listed.filter(({ path, format }) => NPM_LOCKFILE_FORMATS.has(format) && lockfileOf(path, repo.paths))
    return { opened, lockfiles }
  } catch (error) {
    return reading.signal.aborted ? null : { type: 'repo', id: repo.repoId, ...failureOf(error, doing) } as const
  }
}

async function readDependabot(opened: OpenedRepository, paths: readonly string[] | undefined): Promise<DependabotRead | null> {
  if (!opened.dependabot) return null
  try {
    const { alerts, recheck } = await opened.dependabot()
    return { alerts: alerts.filter(alert => lockfileOf(alert.manifest, paths)), recheck }
  } catch (error) {
    return failureOf(error, 'asking its Dependabot alerts')
  }
}

async function readStasis({ source, caches }: RepositoryReading<RepositoryRiskRepo>, opened: OpenedRepository, { repoId, paths }: RepositoryRiskRepo): Promise<StasisConfigsRead | null> {
  const { files, stasis } = opened
  if (!files || !stasis) return null
  let configs
  try { configs = (await files()).filter(path => isStasisConfig(path) && lockfileOf(path, paths)) } catch (error) {
    return failureOf(error, 'listing its stasis.config.json files')
  }
  if (configs.length === 0) return null
  return { configs: await Promise.all(configs.map(async path => {
    const lockfiles = await keptRead(caches.configLockfiles, source.configLockfiles, `${repoId}@${opened.commit}\0${path}`,
      async () => ({ lockfiles: namedLockfiles(path)(await opened.file(path)) })).then(read => read.lockfiles, () => null)
    try { return { ...stasisConfigRow(path, await stasis(path)), ...lockfiles && { lockfiles } } } catch (error) { return { path, ...failureOf(error) } }
  })) }
}

// The lockfiles a config names, as paths from the repository's root; null where
// it names none, isn't JSON, or one is outside the repository.
export const namedLockfiles = (path: string) => (text: string): string[] | null => {
  let named: unknown
  try { named = (JSON.parse(text) as { lockfiles?: unknown } | null)?.lockfiles } catch { return null }
  if (!Array.isArray(named) || named.length === 0 || !named.every(each => typeof each === 'string' && each !== '')) return null
  const resolved = (named as string[]).map(each => {
    const parts = path.split('/').slice(0, -1)
    for (const part of each.split('/')) {
      if (part === '..') { if (parts.pop() === undefined) return null } else if (part !== '' && part !== '.') parts.push(part)
    }
    return parts.join('/')
  })
  return resolved.every(Boolean) ? resolved as string[] : null
}

// A test fixture its reader refuses (isTestFixture) is left out, as a test may
// keep one so on purpose.
export async function readRepository<R extends RepositoryRiskRepo>(reading: RepositoryReading<R>, repo: R): Promise<RepositoryRead | RepositoryFailure | RepositoryArchived | null> {
  const listed = await listLockfiles(reading, repo)
  if (!listed || 'type' in listed) return listed
  const { opened } = listed
  const dependabot = reading.alerting(() => (reading.signal.aborted ? Promise.resolve(null) : readDependabot(opened, repo.paths)))
  const reaching = readStasis(reading, opened, repo)
  const { workflows } = opened
  const acting = workflows ? keptRead(reading.caches.actionFiles, reading.source.actionFiles, `${repo.repoId}@${opened.commit}`,
    () => readActions({ workflows, file: path => opened.file(path) }), lastingRead) : Promise.resolve(null)
  acting.catch(() => {})
  const inTurn = inTurns(LOCKFILES_AT_ONCE)
  const lines = await Promise.all(listed.lockfiles.map(lockfile => inTurn(() => (reading.signal.aborted ? Promise.resolve(null) : readLockfile(reading, repo.repoId, opened, lockfile)))))
  const lockfiles: RepositoryRead['lockfiles'] = []
  for (const read of lines) {
    if (!read) return null
    if (!('error' in read.line && read.line.error === 'lockfile-unreadable' && isTestFixture(read.line.path))) lockfiles.push(read)
  }
  const actions = await acting
  const stasis = await reaching
  return reading.signal.aborted ? null : { commit: opened.commit, lockfiles, dependabot, actions, stasis, recheck: () => opened.recheck() }
}

// `versions`: those its lockfile locks that it covers, none where that isn't read
// (a package.json, bun's lockfile).
export type DependabotAlertRow = DependabotAlert & { versions: string[]; malware: boolean }

type DependabotLine = Extract<RepositoryRiskLine, { type: 'dependabot' }>

export function dependabotLine(repo: number, read: DependabotRead, lockfiles: RepositoryRead['lockfiles']): DependabotLine {
  if ('error' in read) return { type: 'dependabot', repo, ...read }
  const locked = new Map(lockfiles.flatMap(({ line }) => 'packages' in line ? [[line.path, line.packages] as const] : []))
  return { type: 'dependabot', repo, alerts: read.alerts.map(alert => ({ ...alert, versions: alertVersions(alert, locked.get(alert.manifest)),
    malware: npmMalwareAdvisory({ id: alert.ghsa, aliases: alert.aliases, cwe: alert.cwe, title: alert.title }) })) }
}

// A failure where the user's access to the alerts was withdrawn since they were read.
export async function rechecked(read: DependabotRead): Promise<DependabotRead> {
  if (!('alerts' in read) || !read.recheck) return read
  try { await read.recheck() } catch (error) { return failureOf(error, 'checking access to its Dependabot alerts again') }
  return read
}
