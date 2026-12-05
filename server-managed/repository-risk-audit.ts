// A lockfile's advisories, as a repository risk scan asks them
// (repository-risk.ts): npm's registry's of its packages of the registry or
// a mirror, asked at once, as `npm audit` asks, each told with whether it is
// of malware, as upstream tells (`malware`); kept by the lockfile's blob, in
// the instance's memory and the source's `audits`, for RISK_KEPT_MS, as npm
// publishes advisories, or why they couldn't be had for AUDIT_FAILED_KEPT_MS.
// Told with those its packages' repositories publish (the source's
// `repositories`) as known then, never waited on; where those weren't all
// known fresh, again with their listings waited on, and where packages'
// repositories still weren't known, once more (ToldAudit `again`, auditAgain).
import type { Advisory } from '@preventive/upstream/advisories.js'
import { isExactVersion } from '@preventive/upstream/semver.js'
import { isNpmPackageName } from '../common/managed/npm-packages.js'
import type { LockedPackage } from './locked-packages.ts'
import type { Lru } from './lru.ts'
import type { KeptStore } from './npm-kept.ts'
import { RISK_KEPT_MS, type RiskFailure, failureOf } from './repository-risk-assess.ts'

export type AdvisoryRow = Omit<Advisory, 'malware'> & { malware: boolean }
// A lockfile's advisories, or why they couldn't be had.
export type Audit = AdvisoryRow[] | RiskFailure
// A lockfile's audit as told, and where its repositories' advisories weren't
// all known fresh, how to have it with them as they are then.
export type ToldAudit = { audit: Audit; again: ((signal: AbortSignal) => Promise<ToldAudit>) | null }
type AskedVersions = { name: string; versions: string[] }[]

export interface AuditSource {
  // npm's registry's advisories of these packages' versions, asked at once.
  advisories(packages: AskedVersions, signal: AbortSignal): Promise<Advisory[]>
  // Those their repositories publish of them, as known: none waited on, but
  // with `wait`, those not known fresh, until `signal` aborts. `again` where
  // some weren't known fresh (a package's repository or its listing, asked
  // behind meanwhile).
  repositories?(packages: AskedVersions, signal: AbortSignal, wait: boolean): Promise<{ advisories: Advisory[]; again: boolean }>
  // Where audits are kept beyond this instance, by the lockfile's blob.
  audits?: KeptStore<Audit>
}

// How long a lockfile's advisories that couldn't be had are told so, rather
// than asked again: a scan's next parts don't wait on an audit that failed,
// as by timing out, again and again.
const AUDIT_FAILED_KEPT_MS = 10 * 60_000

// Whether an audit kept `at` is told as it is: its advisories within
// RISK_KEPT_MS, why they couldn't be had within AUDIT_FAILED_KEPT_MS.
const isFresh = ({ at, audit }: { at: number; audit: Audit }) => Date.now() - at < (Array.isArray(audit) ? RISK_KEPT_MS : AUDIT_FAILED_KEPT_MS)

// The audits of lockfiles, each of its `packages` by its `key` (auditLockfile),
// `inTurn` with others, asked at once: each null where it has none to ask
// of, or once `signal` aborts. Each is the caller's to tell once it may.
export function auditLockfiles(source: AuditSource, memory: Lru<{ at: number; audit: Audit }>, signal: AbortSignal,
  lockfiles: { key: string; packages: readonly LockedPackage[] | null }[], inTurn: <T>(work: () => Promise<T>) => Promise<T>): Promise<ToldAudit | null>[] {
  return lockfiles.map(({ key, packages }) => {
    const audit = packages ? inTurn(() => (signal.aborted ? Promise.resolve(null) : auditLockfile(source, memory, signal, key, packages))) : Promise.resolve(null)
    // One no longer waited on, as the scan stopped, fails alone.
    audit.catch(() => {})
    return audit
  })
}

// The audit of a lockfile's `packages`, by its `key` as kept (`memory`, then
// the source's), else asked and kept, told with its repositories'; null
// where it locks none to ask of, or once `signal` aborts.
async function auditLockfile(source: AuditSource, memory: Lru<{ at: number; audit: Audit }>, signal: AbortSignal, key: string,
  packages: readonly LockedPackage[]): Promise<ToldAudit | null> {
  const versions = new Map<string, Set<string>>()
  for (const { name, version, source: from } of packages) {
    if ((from !== 'registry' && from !== 'mirror') || !isNpmPackageName(name) || !isExactVersion(version)) continue
    if (!versions.has(name)) versions.set(name, new Set())
    versions.get(name)!.add(version)
  }
  if (versions.size === 0) return null
  const asked = [...versions].map(([name, each]) => ({ name, versions: [...each] }))
  let kept = memory.get(key)
  if (!kept || !isFresh(kept)) {
    const stored = await source.audits?.read(key)
    kept = stored ? { at: stored.at, audit: stored.value } : undefined
  }
  if (kept && isFresh(kept)) { memory.set(key, kept); return await withRepositories(source, kept.audit, asked, signal) }
  let audit: Audit
  try {
    audit = (await source.advisories(asked, signal)).map(advisory => ({ ...advisory, malware: advisory.malware === true }))
  } catch (error) {
    if (signal.aborted) return null
    audit = failureOf(error)
  }
  const now = Date.now()
  memory.set(key, { at: now, audit })
  await source.audits?.write(key, audit, now)
  return await withRepositories(source, audit, asked, signal)
}

const byName = (a: AdvisoryRow, b: AdvisoryRow) => Number(a.name > b.name) - Number(a.name < b.name)

// `audit`, where it has advisories, with those its packages' repositories
// publish, as known (or `waits` times on, as had by the time `signal`
// aborts): where they can't be had, as `last` told it, without them at
// first, as no audit fails for them. Asked again twice at most.
async function withRepositories(source: AuditSource, audit: Audit, asked: AskedVersions, signal: AbortSignal, waits = 0, last = audit): Promise<ToldAudit> {
  if (!source.repositories || !Array.isArray(audit)) return { audit, again: null }
  const found = await source.repositories(asked, signal, waits > 0).catch(() => null)
  const told = found === null ? last : found.advisories.length > 0 ? [...audit, ...found.advisories.map(advisory => ({ ...advisory, malware: advisory.malware === true }))].toSorted(byName) : audit
  return { audit: told, again: waits >= 2 || (found && !found.again) ? null : next => withRepositories(source, audit, asked, next, waits + 1, told) }
}

// A lockfile's audit `told` had again (its `again`), told by `tell` where it
// changed; that one where it may change once more, else null.
export async function auditAgain(told: ToldAudit, signal: AbortSignal, tell: (audit: Audit) => void): Promise<ToldAudit | null> {
  const now = signal.aborted || !told.again ? null : await told.again(signal).catch(() => null)
  if (!now || signal.aborted) return null
  if (JSON.stringify(now.audit) !== JSON.stringify(told.audit)) tell(now.audit)
  return now.again ? now : null
}
