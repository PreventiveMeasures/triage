// A repository as a repository risk scan reads it of GitHub
// (repository-risk.ts): opened at its default branch's head, its lockfiles
// of npm's ecosystem listed (findRepoLockfiles), those of its `paths` alone,
// each read for its packages (@preventive/lockfile), and access to it checked
// again before they are told (`recheck`); and its Dependabot alerts, open or dismissed, of
// npm's, where the source asks them (dependabot-alerts.ts), asked meanwhile
// and never kept, a failure to have them its own, its GitHub Actions
// (repository-actions.ts), and what Stasis reaches of each of its
// stasis.config.json files, where the source reads them
// (StasisConfigsRead). A listing is kept by the commit it was listed at,
// its Actions' files too, and a lockfile's packages by its blob: in the
// instance's memory, and the source's `listings`, `actionFiles` and
// `lockfiles` for SCAN_READ_KEPT_MS, so that only opening a repository and
// checking access to it again ask GitHub where all else is kept.
import { createHash } from 'node:crypto'
import type { LockfileFormat, RepoLockfile } from '@preventive/upstream/github.js'
import type { AlertsRead } from './dependabot-access.ts'
import { type DependabotAlert, alertVersions } from './dependabot-alerts.ts'
import { npmMalwareAdvisory } from '../risk/index.js'
import { type LockedPackage, isTestFixture, lockedPackages, yarnConfig, yarnManifests } from './locked-packages.ts'
import type { Lru } from './lru.ts'
import type { KeptStore } from './npm-kept.ts'
import { inTurns } from './queue.ts'
import { type WorkflowsRead, lastingRead, readActions } from './repository-actions.ts'
import { type RiskFailure, failureOf } from './repository-risk-assess.ts'
import type { LockfileLine, RepositoryRiskLine, RepositoryRiskRepo } from './repository-risk.ts'
import type { StasisDependency } from './bundle-build.ts'
import { isStasisConfig } from './lockfile-scope.ts'
import type { StasisBuilt, StasisRead } from './stasis-dependencies.ts'

// The formats of npm's ecosystem, as findRepoLockfiles names them, and those
// of them read here.
const NPM_LOCKFILE_FORMATS: ReadonlySet<LockfileFormat> = new Set(['npm', 'pnpm', 'yarn', 'bun', 'deno'])
const READ_FORMATS: ReadonlySet<LockfileFormat> = new Set(['npm', 'pnpm', 'yarn'])

// How long the source's `listings` and `lockfiles` are read for: what
// GitHub has at a commit or a blob doesn't change, how it is read here may.
export const SCAN_READ_KEPT_MS = 24 * 60 * 60_000
// The lockfiles' reader, in the `sha` its reads are kept by: one kept by an
// earlier reader, which refused npm 6's and Yarn 4's, is read again.
const LOCKFILE_READER = 2
// How many of a repository's lockfiles are read at once: each one GitHub is
// asked for where it isn't kept, then parsed.
const LOCKFILES_AT_ONCE = 4

export type ListedLockfile = Pick<RepoLockfile, 'path' | 'format' | 'sha'>
export type LockfileRead = { packages: LockedPackage[] } | RiskFailure
// A repository's Dependabot alerts, those of its `paths` alone, with access to
// them to check again before they are told (`recheck`), or why they couldn't
// be had.
export type DependabotRead = { alerts: DependabotAlert[]; recheck?(): Promise<void> } | RiskFailure
export type RepositoryFailure = Extract<RepositoryRiskLine, { type: 'repo'; error: string }>
// A repository GitHub has archived, which a scan reads no further: its
// history alone, nothing that installs anew.
export type RepositoryArchived = Extract<RepositoryRiskLine, { type: 'repo'; archived: true }>
// What Stasis reaches of a stasis.config.json, as a dependency review's
// build of it tells (stasis-dependencies.ts): the versions it installs
// (`dependencies`), that its build is still to be made (`pending`), or why it
// failed.
// `lockfiles`, those its `lockfiles` names, from the repository's root,
// where it names some: those its builds install from (namedLockfiles). One
// still to be made with what the last built of it on its branch installs
// meanwhile (`dependencies`, of `lastBuilt`, its commit), where one was.
export type StasisConfigRow = { path: string; lockfiles?: string[] } & ({ dependencies: StasisDependency[] } | { pending: true }
  | { pending: true; dependencies: StasisDependency[]; lastBuilt: string } | RiskFailure)
// A repository's stasis.config.json files, those of its `paths` alone, each
// what Stasis reaches of it, or why they couldn't be listed.
export type StasisConfigsRead = { configs: StasisConfigRow[] } | RiskFailure

// A version, as Stasis tells those it installs, whatever its integrity.
export const versionKey = ({ name, version }: { name: string; version: string }) => `${name}@${version}`
// The versions a repository's Stasis builds made install (versionKey): of
// those still to be made, which aren't waited for, what the last built on
// its branch installs, where one was.
export const stasisVersions = (read: StasisConfigsRead | null): string[] => [...new Set(read && 'configs' in read
  ? read.configs.flatMap(config => 'dependencies' in config ? config.dependencies.map(versionKey) : []) : [])]
// The paths of a repository's stasis.config.json files whose builds are still
// to be made.
export const stasisBuilding = (read: StasisConfigsRead | null): string[] => read && 'configs' in read ? read.configs.flatMap(config => 'pending' in config ? [config.path] : []) : []

// A config's read, a build still to be made with the last built at its branch's head (`last`), where one was.
export type RiskStasisRead = StasisRead | { status: 'pending'; last: StasisBuilt }

// A config's row of its read: a failed build told by its code (`detail`).
export function stasisConfigRow(path: string, read: RiskStasisRead): StasisConfigRow {
  if (read.status === 'ready') return { path, dependencies: read.dependencies }
  if (read.status === 'pending') return 'last' in read ? { path, pending: true, dependencies: read.last.dependencies, lastBuilt: read.last.commit } : { path, pending: true }
  return { path, error: 'stasis-failed', detail: read.error }
}

// A repository opened at its default branch's head (`commit`): its lockfiles,
// as findRepoLockfiles lists them, each with its blob's id, and a file's
// text; `recheck` checks access to it again, throwing where it is gone; and
// `dependabot`, where asked, its Dependabot alerts of npm's, open or dismissed, as GitHub
// has them now, with access to them to check again before they are told.
export interface OpenedRepository {
  commit: string
  lockfiles(): Promise<ListedLockfile[]>
  file(path: string): Promise<string>
  recheck(): Promise<void>
  dependabot?(): Promise<AlertsRead>
  // Its workflows' paths, none where it has none.
  workflows?(): Promise<string[]>
  // Its files' paths at `commit`, of which its stasis.config.json files are
  // told (isStasisConfig); and what Stasis reaches of the one at `config`,
  // as a dependency review's reader has it (stasis-dependencies.ts), its
  // build asked for where none is kept yet, never waited for.
  files?(): Promise<string[]>
  stasis?(config: string): Promise<RiskStasisRead>
}

// What a repository is read with: the scan's source and caches, and its
// signal.
interface RepositoryReading<R extends RepositoryRiskRepo> {
  source: { open(repo: R): Promise<OpenedRepository | { archived: true }>; listings?: KeptStore<ListedLockfile[]>; lockfiles?: KeptStore<LockfileRead>;
    actionFiles?: KeptStore<WorkflowsRead> }
  caches: { listings: Lru<ListedLockfile[]>; lockfiles: Lru<LockfileRead>; actionFiles: Lru<WorkflowsRead> }
  signal: AbortSignal
}

// A repository read: its commit, its lockfiles' lines, each with its blob's
// id, its Dependabot alerts where asked, and access to it to check again just
// before they are told (OpenedRepository `recheck`), as GitHub may have
// withdrawn it meanwhile.
export interface RepositoryRead {
  commit: string
  lockfiles: { sha: string; line: LockfileLine }[]
  dependabot: DependabotRead | null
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

// A lockfile's line, its packages or why they couldn't be had: as kept by its
// blob, else read from GitHub and kept; with the `sha` it is kept by, its
// blob's and the reader's (LOCKFILE_READER), a yarn.lock's with its
// package.json files' too (yarnManifests), which alone say what only
// devDependencies need, and its `.yarnrc.yml`'s catalogs (yarnConfig), which
// Yarn 4's `catalog:` ranges are read by: each of which changes while it may
// not.
async function readLockfile({ source, caches }: RepositoryReading<RepositoryRiskRepo>, repo: number, opened: OpenedRepository,
  { path, format, sha }: ListedLockfile): Promise<{ sha: string; line: LockfileLine }> {
  const at = { type: 'lockfile', repo, path, format } as const
  if (!READ_FORMATS.has(format)) return { sha, line: { ...at, error: 'unsupported-format' } }
  try {
    const [manifests, yarnrc] = format === 'yarn'
      ? await Promise.all([yarnManifests(path, file => opened.file(file), opened.files), yarnConfig(path, file => opened.file(file), opened.files)]) : [null, null]
    const beside = manifests || yarnrc ? `+${createHash('sha256').update(JSON.stringify([manifests, yarnrc])).digest('hex').slice(0, 16)}` : ''
    const kept = `${sha}@${LOCKFILE_READER}${beside}`
    return { sha: kept, line: { ...at, ...await keptRead(caches.lockfiles, source.lockfiles, `${format}\0${kept}`, async (): Promise<LockfileRead> => {
      const text = await opened.file(path)
      try { return { packages: lockedPackages(format, text, { manifests, yarnrc }) } } catch (error) {
        return { error: 'lockfile-unreadable', ...error instanceof Error ? { detail: error.message.slice(0, 500) } : {} }
      }
    }) } }
  } catch (error) { return { sha, line: { ...at, ...failureOf(error) } } }
}

// A repository opened and its lockfiles of npm's ecosystem listed, as kept
// for its commit or else from GitHub, those of its `paths` alone; its line
// telling why where either failed, or that GitHub has it archived, read no
// further; null where the scan stopped.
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

// A repository's Dependabot alerts of its `paths` (RepositoryRiskRepo), as
// its lockfiles are, or why they couldn't be had; null where they aren't
// asked.
async function readDependabot(opened: OpenedRepository, paths: readonly string[] | undefined): Promise<DependabotRead | null> {
  if (!opened.dependabot) return null
  try {
    const { alerts, recheck } = await opened.dependabot()
    return { alerts: alerts.filter(alert => lockfileOf(alert.manifest, paths)), recheck }
  } catch (error) {
    return failureOf(error, 'asking its Dependabot alerts')
  }
}

// A repository's stasis.config.json files of its `paths` (RepositoryRiskRepo),
// as its lockfiles are, each what Stasis reaches of it; or why they couldn't
// be listed; null where it has none, or the source reads none.
async function readStasis(opened: OpenedRepository, paths: readonly string[] | undefined): Promise<StasisConfigsRead | null> {
  const { files, stasis } = opened
  if (!files || !stasis) return null
  let configs
  try { configs = (await files()).filter(path => isStasisConfig(path) && lockfileOf(path, paths)) } catch (error) {
    return failureOf(error, 'listing its stasis.config.json files')
  }
  if (configs.length === 0) return null
  return { configs: await Promise.all(configs.map(async path => {
    const lockfiles = await opened.file(path).then(namedLockfiles(path), () => null)
    try { return { ...stasisConfigRow(path, await stasis(path)), ...lockfiles && { lockfiles } } } catch (error) { return { path, ...failureOf(error) } }
  })) }
}

// The lockfiles a stasis.config.json at `path` names (`lockfiles`), from its
// directory, as Stasis installs from those alone, each from the repository's
// root; null where it names none, or isn't JSON, or one is out of the
// repository.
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

// A repository read: its lockfiles listed and read, a few at once, its
// Dependabot alerts asked, its Actions read and its stasis.config.json files
// asked meanwhile; its line telling why where listing
// failed, or that it is archived; null where the scan stopped. A test's
// fixture or example its reader refuses (isTestFixture) is left out, as a
// test may keep one so on purpose.
export async function readRepository<R extends RepositoryRiskRepo>(reading: RepositoryReading<R>, repo: R): Promise<RepositoryRead | RepositoryFailure | RepositoryArchived | null> {
  const listed = await listLockfiles(reading, repo)
  if (!listed || 'type' in listed) return listed
  const { opened } = listed
  const alerting = readDependabot(opened, repo.paths)
  const reaching = readStasis(opened, repo.paths)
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
  const dependabot = await alerting
  const actions = await acting
  const stasis = await reaching
  return reading.signal.aborted ? null : { commit: opened.commit, lockfiles, dependabot, actions, stasis, recheck: () => opened.recheck() }
}

// A Dependabot alert as a scan tells it: with the versions of its package
// the lockfile it is of locks that it covers, none where it is of none read
// (a package.json, bun's lockfile), and whether it is of malware, by the rule
// upstream tells an advisory's by (risk's npmMalwareAdvisory).
export type DependabotAlertRow = DependabotAlert & { versions: string[]; malware: boolean }

type DependabotLine = Extract<RepositoryRiskLine, { type: 'dependabot' }>

// A repository's Dependabot alerts' line, each alert with the versions the
// lockfile it is of locks that it covers (`lockfiles`, a repository read's),
// or why they couldn't be had.
export function dependabotLine(repo: number, read: DependabotRead, lockfiles: RepositoryRead['lockfiles']): DependabotLine {
  if ('error' in read) return { type: 'dependabot', repo, ...read }
  const locked = new Map(lockfiles.flatMap(({ line }) => 'packages' in line ? [[line.path, line.packages] as const] : []))
  return { type: 'dependabot', repo, alerts: read.alerts.map(alert => ({ ...alert, versions: alertVersions(alert, locked.get(alert.manifest)),
    malware: npmMalwareAdvisory({ id: alert.ghsa, aliases: alert.aliases, cwe: alert.cwe, title: alert.title }) })) }
}

// A repository's alerts checked again just before they are told, as access to
// the repository is (DependabotRead `recheck`): why not, where the user's
// access to them is withdrawn since they were read.
export async function rechecked(read: DependabotRead): Promise<DependabotRead> {
  if (!('alerts' in read) || !read.recheck) return read
  try { await read.recheck() } catch (error) { return failureOf(error, 'checking access to its Dependabot alerts again') }
  return read
}
