// A lockfile's npm advisories (asked at once, as `npm audit` does), kept by blob,
// plus those its packages' repositories publish as known then; where those weren't
// all fresh, it is had again up to twice (auditAgain), across scan parts if need be.
import { createHash } from 'node:crypto'
import type { Advisory } from '@preventive/upstream/advisories.js'
import { isExactVersion } from '@preventive/upstream/semver.js'
import { isNpmPackageName } from '../common/managed/npm-packages.js'
import type { LockedPackage } from './locked-packages.ts'
import type { Lru } from './lru.ts'
import type { KeptStore } from './npm-kept.ts'
import { inTurns } from './queue.ts'
import { RISK_KEPT_MS, type RiskFailure, failureOf } from './repository-risk-assess.ts'

export type AdvisoryRow = Omit<Advisory, 'malware'> & { malware: boolean }
// A lockfile's advisories, or why they couldn't be had.
export type Audit = AdvisoryRow[] | RiskFailure
// `had`: whether its repositories' advisories could be had; `again`: how to have
// it anew where they weren't all known fresh.
export type ToldAudit = { audit: Audit; had: boolean; again: ((signal: AbortSignal) => Promise<ToldAudit | null>) | null }
type AskedVersions = { name: string; versions: string[] }[]

export interface AuditSource {
  advisories(packages: AskedVersions, signal: AbortSignal): Promise<Advisory[]>
  // As known; with `wait`, those not known fresh are waited on until `signal`
  // aborts. `again` where some weren't known fresh (asked behind meanwhile).
  repositories?(packages: AskedVersions, signal: AbortSignal, wait: boolean): Promise<{ advisories: Advisory[]; again: boolean }>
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
export type AuditTurns = { npm: Turns; repositories: Turns }
export const auditTurns = (atOnce: number): AuditTurns => ({ npm: inTurns(atOnce), repositories: inTurns(atOnce) })

// Each null where it has nothing to ask of, or once `signal` aborts; each is the
// caller's to tell once it may.
export function auditLockfiles(source: AuditSource, memory: Lru<{ at: number; audit: Audit }>, signal: AbortSignal,
  lockfiles: { key: string; packages: readonly LockedPackage[] | null }[], turns: AuditTurns): Promise<ToldAudit | null>[] {
  return lockfiles.map(({ key, packages }) => {
    const audit = packages ? turns.npm(() => (signal.aborted ? Promise.resolve(null) : npmAudit(source, memory, signal, key, packages)))
      .then(had => had && !signal.aborted ? turns.repositories(() => withRepositories(source, had.audit, had.asked, signal)) : null) : Promise.resolve(null)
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
  let kept = memory.get(key)
  if (!kept || !isFresh(kept)) {
    const stored = await source.audits?.read(key)
    kept = stored ? { at: stored.at, audit: stored.value } : undefined
  }
  if (kept && isFresh(kept)) { memory.set(key, kept); return { audit: kept.audit, asked } }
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
  return { audit, asked }
}

const byName = (a: AdvisoryRow, b: AdvisoryRow) => Number(a.name > b.name) - Number(a.name < b.name)

// No audit fails for its repositories' advisories: it is told without them
// where they can't be had. Asked again twice at most.
async function withRepositories(source: AuditSource, audit: Audit, asked: AskedVersions, signal: AbortSignal, waits = 0): Promise<ToldAudit> {
  if (!source.repositories || !Array.isArray(audit)) return { audit, had: true, again: null }
  const found = await source.repositories(asked, signal, waits > 0).catch(() => null)
  const told = found && found.advisories.length > 0 ? [...audit, ...found.advisories.map(advisory => ({ ...advisory, malware: advisory.malware === true }))].toSorted(byName) : audit
  return { audit: told, had: found !== null, again: waits >= 2 || (found && !found.again) ? null : next => withRepositories(source, audit, asked, next, waits + 1) }
}

// An audit still to be had again, kept by a scan's progress for its next part
// (repository-risk.ts ScanProgress); `told` digests the audit last told.
export type PendingAudit = { path: string; key: string; told: string }
const digestOf = (audit: Audit) => createHash('sha256').update(JSON.stringify(audit)).digest('base64url')
export function pend(pending: PendingAudit[], path: string, key: string, audit: Audit): PendingAudit {
  const entry = { path, key, told: digestOf(audit) }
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
// anew: npm advisories as kept, its repositories' as known now.
export const resumedAudit = (source: AuditSource, memory: Lru<{ at: number; audit: Audit }>, entry: PendingAudit, packages: readonly LockedPackage[]): ToldAudit =>
  ({ audit: [], had: false, again: signal => auditLockfile(source, memory, signal, entry.key, packages) })
