// A lockfile's npm advisories (asked at once, as `npm audit` does), kept by blob,
// plus those its packages' repositories publish as known then; where those weren't
// all fresh, it is had again up to twice (auditAgain), across scan parts if need be.
// A Stasis build's versions of other ecosystems are audited as a bundle's are, kept by what is asked
// once all its repositories' listings are known fresh; till then had again as a lockfile's are.
import { createHash } from 'node:crypto'
import type { Advisory, Package } from '@preventive/upstream/advisories.js'
import { isExactVersion } from '@preventive/upstream/semver.js'
import { isNpmPackageName } from '../common/managed/npm-packages.js'
import { auditedPackages } from './bundle-advisory-inventory.ts'
import type { StasisAdvised } from './bundle-build.ts'
import type { RepositoryRead } from './repository-risk-read.ts'
import type { StasisBuild } from './repository-risk-stasis.ts'
import type { LockedPackage } from './locked-packages.ts'
import type { Lru } from './lru.ts'
import type { KeptStore } from './npm-kept.ts'
import type { StasisRead } from './stasis-dependencies.ts'
import { inTurns } from './queue.ts'
import { RISK_KEPT_MS, type RiskFailure, failureOf } from './repository-risk-assess.ts'

export type AdvisoryRow = Omit<Advisory, 'malware'> & { malware: boolean }
// A lockfile's advisories, or why they couldn't be had.
export type Audit = AdvisoryRow[] | RiskFailure
// `had`: whether its repositories' advisories could be had; `again`: how to have
// it anew where they weren't all known fresh.
export type ToldAudit = { audit: Audit; had: boolean; again: ((signal: AbortSignal) => Promise<ToldAudit | null>) | null }
// One to tell of `path`, kept by `key`: a lockfile's, or a config's of its build at `commit`.
export type PathAudit = ToldAudit & { path: string; key: string; commit?: string }
type AskedVersions = { name: string; versions: string[] }[]

export interface AuditSource {
  advisories(packages: AskedVersions, signal: AbortSignal): Promise<Advisory[]>
  // As known; with `wait`, those not known fresh are waited on until `signal`
  // aborts. `again` where some weren't known fresh (asked behind meanwhile).
  repositories?(packages: AskedVersions, signal: AbortSignal, wait: boolean): Promise<{ advisories: Advisory[]; again: boolean }>
  // Of packages of other ecosystems than npm's, those of a Stasis build (auditAdvised), as
  // `repositories` are: their listings as known, or waited on; `again` where some weren't known fresh.
  advised?(packages: Package[], signal: AbortSignal, wait: boolean): Promise<{ advisories: Advisory[]; again: boolean }>
  // Where audits are kept beyond this instance, by the lockfile's blob.
  audits?: KeptStore<Audit>
}

// A failed audit (as by timing out) is kept this long, so a scan's next parts
// don't wait on it again and again.
const AUDIT_FAILED_KEPT_MS = 10 * 60_000

const isFresh = ({ at, audit }: { at: number; audit: Audit }) => Date.now() - at < (Array.isArray(audit) ? RISK_KEPT_MS : AUDIT_FAILED_KEPT_MS)

// Separate turns, so no repository lookup holds up another lockfile's npm
// audit, nor an npm audit the database reads of repositories.
type Turns = ReturnType<typeof inTurns>
export type AuditTurns = { npm: Turns; repositories: Turns; advised: Turns }
export const auditTurns = (atOnce: number): AuditTurns => ({ npm: inTurns(atOnce), repositories: inTurns(atOnce), advised: inTurns(atOnce) })

// Each null where it has nothing to ask of, or once `signal` aborts; each is the
// caller's to tell once it may.
export function auditLockfiles(source: AuditSource, memory: Lru<{ at: number; audit: Audit }>, signal: AbortSignal,
  lockfiles: { path: string; key: string; packages: readonly LockedPackage[] | null }[], turns: AuditTurns): Promise<PathAudit | null>[] {
  return lockfiles.map(({ path, key, packages }) => {
    const audit = packages ? turns.npm(() => (signal.aborted ? Promise.resolve(null) : npmAudit(source, memory, signal, key, packages)))
      .then(had => had && !signal.aborted ? turns.repositories(() => withRepositories(source, had.audit, had.asked, signal)) : null)
      .then(told => told && { ...told, path, key }) : Promise.resolve(null)
    // One no longer waited on, as the scan stopped, fails alone.
    audit.catch(() => {})
    return audit
  })
}

async function auditLockfile(source: AuditSource, memory: Lru<{ at: number; audit: Audit }>, signal: AbortSignal, key: string,
  packages: readonly LockedPackage[]): Promise<ToldAudit | null> {
  const had = await npmAudit(source, memory, signal, key, packages)
  return had && await withRepositories(source, had.audit, had.asked, signal)
}

// Null where it locks nothing to ask of, or once `signal` aborts.
async function npmAudit(source: AuditSource, memory: Lru<{ at: number; audit: Audit }>, signal: AbortSignal, key: string,
  packages: readonly LockedPackage[]): Promise<{ audit: Audit; asked: AskedVersions } | null> {
  const versions = new Map<string, Set<string>>()
  for (const { name, version, source: from } of packages) {
    if ((from !== 'registry' && from !== 'mirror') || !isNpmPackageName(name) || !isExactVersion(version)) continue
    if (!versions.has(name)) versions.set(name, new Set())
    versions.get(name)!.add(version)
  }
  if (versions.size === 0) return null
  const asked = [...versions].map(([name, each]) => ({ name, versions: [...each] }))
  const had = await keptAudit(source, memory, signal, key, async () => ({ advisories: await source.advisories(asked, signal) }))
  return had && { audit: had.audit, asked }
}

const rowsOf = (advisories: Advisory[]): AdvisoryRow[] => advisories.map(advisory => ({ ...advisory, malware: advisory.malware === true }))

async function keep(source: Pick<AuditSource, 'audits'>, memory: Lru<{ at: number; audit: Audit }>, key: string, audit: Audit) {
  const now = Date.now()
  memory.set(key, { at: now, audit })
  await source.audits?.write(key, audit, now)
}

// As kept by `key` within RISK_KEPT_MS (a failure's within AUDIT_FAILED_KEPT_MS),
// else asked (`ask`) and kept, but where `again` (not all known fresh); null once `signal` aborts.
async function keptAudit(source: Pick<AuditSource, 'audits'>, memory: Lru<{ at: number; audit: Audit }>, signal: AbortSignal, key: string,
  ask: () => Promise<{ advisories: Advisory[]; again?: boolean }>): Promise<{ audit: Audit; again: boolean } | null> {
  let kept = memory.get(key)
  if (!kept || !isFresh(kept)) {
    const stored = await source.audits?.read(key)
    kept = stored ? { at: stored.at, audit: stored.value } : undefined
  }
  if (kept && isFresh(kept)) { memory.set(key, kept); return { audit: kept.audit, again: false } }
  let again = false, audit: Audit
  try {
    const asked = await ask()
    audit = rowsOf(asked.advisories)
    again = asked.again === true
  } catch (error) {
    if (signal.aborted) return null
    audit = failureOf(error)
  }
  if (!again) await keep(source, memory, key, audit)
  return { audit, again }
}

// The advisories of a Stasis build's versions of other ecosystems than npm's
// (StasisAdvised), as a bundle's audit asks of them, kept by what is asked
// (`key`) once its repositories' listings are all known fresh; null where it
// has none, the source asks none, or once `signal` aborts.
export function auditAdvised(source: Pick<AuditSource, 'advised' | 'audits'>, memory: Lru<{ at: number; audit: Audit }>, signal: AbortSignal, advised: readonly StasisAdvised[] | undefined,
  turn: Turns = work => work()): Promise<(ToldAudit & { key: string }) | null> {
  const { advised: ask } = source
  if (!ask || !advised || advised.length === 0) return Promise.resolve(null)
  const packages = auditedPackages(advised)
  const advising = { source, ask, memory, packages, key: `advised\0${createHash('sha256').update(JSON.stringify(packages)).digest('base64url')}` }
  const audit = turn(() => (signal.aborted ? Promise.resolve(null) : advisedAudit(advising, signal))).then(told => told && { ...told, key: advising.key })
  // One no longer waited on, as the scan stopped, fails alone.
  audit.catch(() => {})
  return audit
}

// As kept, else asked; where its listings weren't all known fresh, had again
// waiting on GitHub (`waits`), as withRepositories has a lockfile's, kept once they are.
type Advising = { source: Pick<AuditSource, 'audits'>; ask: NonNullable<AuditSource['advised']>; memory: Lru<{ at: number; audit: Audit }>; packages: Package[]; key: string }
async function advisedAudit(advising: Advising, signal: AbortSignal, waits = 0): Promise<ToldAudit | null> {
  const { source, ask, memory, packages, key } = advising
  const again = (more: boolean) => (more && waits < 2 ? (next: AbortSignal) => advisedAudit(advising, next, waits + 1) : null)
  if (waits === 0) {
    const had = await keptAudit(source, memory, signal, key, () => ask(packages, signal, false))
    return had && { audit: had.audit, had: true, again: again(had.again) }
  }
  // Told only where had; asked again where not.
  const asked = await ask(packages, signal, true).catch(() => null)
  const audit = asked && rowsOf(asked.advisories)
  if (audit && !asked.again) await keep(source, memory, key, audit)
  return { audit: audit ?? [], had: audit !== null, again: again(asked?.again !== false) }
}

// Each config's of a repository's (auditAdvised), asked at once in turn, AUDITS_AT_ONCE across a scan, of its
// build at the commit read, or the last built for one pending; null where it has none.
export const auditConfigs = (source: AuditSource, memory: Lru<{ at: number; audit: Audit }>, signal: AbortSignal,
  { commit, stasis }: Pick<RepositoryRead, 'commit' | 'stasis'>, turns: AuditTurns): Promise<PathAudit | null>[] =>
  stasis && 'configs' in stasis ? stasis.configs.map(config => {
    const told = auditAdvised(source, memory, signal, 'advised' in config ? config.advised : undefined, turns.advised)
      .then(audit => audit && { ...audit, path: config.path, commit: 'lastBuilt' in config ? config.lastBuilt : commit })
    // One no longer waited on, as the scan stopped, fails alone.
    told.catch(() => {})
    return told
  }) : []

const byName = (a: AdvisoryRow, b: AdvisoryRow) => Number(a.name > b.name) - Number(a.name < b.name)

// No audit fails for its repositories' advisories: it is told without them
// where they can't be had. Asked again twice at most.
async function withRepositories(source: AuditSource, audit: Audit, asked: AskedVersions, signal: AbortSignal, waits = 0): Promise<ToldAudit> {
  if (!source.repositories || !Array.isArray(audit)) return { audit, had: true, again: null }
  const found = await source.repositories(asked, signal, waits > 0).catch(() => null)
  const told = found && found.advisories.length > 0 ? [...audit, ...rowsOf(found.advisories)].toSorted(byName) : audit
  return { audit: told, had: found !== null, again: waits >= 2 || (found && !found.again) ? null : next => withRepositories(source, audit, asked, next, waits + 1) }
}

// An audit still to be had again, kept by a scan's progress for its next part
// (repository-risk.ts ScanProgress); `told` digests the audit last told; a
// config's names the commit of its build (`commit`).
export type PendingAudit = { path: string; key: string; told: string; commit?: string }
const digestOf = (audit: Audit) => createHash('sha256').update(JSON.stringify(audit)).digest('base64url')
export function pend(pending: PendingAudit[], { path, key, audit, commit }: PathAudit): PendingAudit {
  const entry = { path, key, told: digestOf(audit), ...commit !== undefined && { commit } }
  pending.push(entry)
  return entry
}

// Tells the audit had again where it changed; answers it where it may change
// once more, else drops `entry` and answers null (kept once `signal` aborts,
// for a next part to have it).
export async function auditAgain(told: ToldAudit, pending: PendingAudit[], entry: PendingAudit, signal: AbortSignal, tell: (audit: Audit) => void): Promise<ToldAudit | null> {
  const now = signal.aborted || !told.again ? null : await told.again(signal).catch(() => null)
  if (signal.aborted) return null
  if (now?.had && digestOf(now.audit) !== entry.told) {
    entry.told = digestOf(now.audit)
    tell(now.audit)
  }
  if (now?.again) return now
  const at = pending.indexOf(entry)
  if (at !== -1) pending.splice(at, 1)
  return null
}

// An audit an earlier part of the scan left pending, for auditAgain to have
// anew: a lockfile's npm advisories as kept, its repositories' as known now; a
// config's of its build as kept (`stasisBuilt`, none without it).
type BuiltSource = AuditSource & { stasisBuilt?(build: StasisBuild): Promise<StasisRead> }
export const resumedAudit = (source: BuiltSource, memory: Lru<{ at: number; audit: Audit }>, repoId: number, entry: PendingAudit, packages: readonly LockedPackage[]): ToldAudit =>
  ({ audit: [], had: false, again: async signal => {
    if (entry.commit === undefined) return await auditLockfile(source, memory, signal, entry.key, packages)
    const built = await source.stasisBuilt?.({ repoId, commit: entry.commit, config: entry.path })
    return await auditAdvised(source, memory, signal, built?.status === 'ready' ? built.advised : undefined)
  } })
