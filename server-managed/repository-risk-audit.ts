// A lockfile's advisories, as a repository risk scan asks them
// (repository-risk.ts): npm's registry's of its packages of the registry or
// a mirror, asked at once, as `npm audit` asks, each told with whether it is
// of malware, as upstream tells (`malware`); kept by the lockfile's blob, in
// the instance's memory and the source's `audits`, for RISK_KEPT_MS, as npm
// publishes advisories, or why they couldn't be had for AUDIT_FAILED_KEPT_MS.
// Told with those its packages' repositories publish (the source's
// `repositories`) as known then, never waited on; where those weren't all
// known fresh, again with their listings waited on, and where packages'
// repositories still weren't known, once more (ToldAudit `again`, auditAgain),
// those still to be had as a scan's part ends had by its next (PendingAudit).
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
// A lockfile's audit as told, and whether its repositories' advisories were
// had (`had`: without them where they couldn't be), and where they weren't
// all known fresh, how to have it with them as they are then.
export type ToldAudit = { audit: Audit; had: boolean; again: ((signal: AbortSignal) => Promise<ToldAudit | null>) | null }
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

// The turns a scan's lockfiles' audits take, `atOnce` of each at once:
// npm's (`npm`), and once each is had, its repositories' looked up in turns
// of their own (`repositories`), so that none holds up another lockfile's
// npm audit, nor the database reads of its repositories' an npm audit.
type Turns = ReturnType<typeof inTurns>
export type AuditTurns = { npm: Turns; repositories: Turns }
export const auditTurns = (atOnce: number): AuditTurns => ({ npm: inTurns(atOnce), repositories: inTurns(atOnce) })

// The audits of lockfiles, each of its `packages` by its `key` (npmAudit),
// in `turns` with others, asked at once, told with their repositories'
// (withRepositories): each null where it has none to ask of, or once
// `signal` aborts. Each is the caller's to tell once it may.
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

// The audit of a lockfile's `packages` (npmAudit), told with its repositories'.
async function auditLockfile(source: AuditSource, memory: Lru<{ at: number; audit: Audit }>, signal: AbortSignal, key: string,
  packages: readonly LockedPackage[]): Promise<ToldAudit | null> {
  const had = await npmAudit(source, memory, signal, key, packages)
  return had && await withRepositories(source, had.audit, had.asked, signal)
}

// The npm audit of a lockfile's `packages`, by its `key` as kept (`memory`,
// then the source's), else asked and kept, with the versions it asked of;
// null where it locks none to ask of, or once `signal` aborts.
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

// `audit`, where it has advisories, with those its packages' repositories
// publish, as known (or `waits` times on, as had by the time `signal`
// aborts): without them where they can't be had, as no audit fails for
// them. Asked again twice at most.
async function withRepositories(source: AuditSource, audit: Audit, asked: AskedVersions, signal: AbortSignal, waits = 0): Promise<ToldAudit> {
  if (!source.repositories || !Array.isArray(audit)) return { audit, had: true, again: null }
  const found = await source.repositories(asked, signal, waits > 0).catch(() => null)
  const told = found && found.advisories.length > 0 ? [...audit, ...found.advisories.map(advisory => ({ ...advisory, malware: advisory.malware === true }))].toSorted(byName) : audit
  return { audit: told, had: found !== null, again: waits >= 2 || (found && !found.again) ? null : next => withRepositories(source, audit, asked, next, waits + 1) }
}

// A lockfile's advisories still to be had again, of a repository a scan told
// whole, as its progress keeps them for its next part (repository-risk.ts
// ScanProgress): the lockfile's path and key, and a digest of the audit last
// told of it.
export type PendingAudit = { path: string; key: string; told: string }
const digestOf = (audit: Audit) => createHash('sha256').update(JSON.stringify(audit)).digest('base64url')
// `audit`, told of the lockfile at `path` by its `key`, noted among `pending`.
export function pend(pending: PendingAudit[], path: string, key: string, audit: Audit): PendingAudit {
  const entry = { path, key, told: digestOf(audit) }
  pending.push(entry)
  return entry
}

// A lockfile's audit `told` had again (its `again`), as `entry` of `pending`
// notes it was last told: told by `tell` where it changed, with its
// repositories' had, and so noted; that one where it may change once more,
// else null, `entry` let go of: but not once `signal` aborts, for a next
// part to have it.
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

// A lockfile's audit an earlier part of the scan was still to have again
// (`entry`), its `packages` as kept, to have as auditAgain has it: audited
// as at first (auditLockfile), its npm advisories as kept, its repositories'
// as known now.
export const resumedAudit = (source: AuditSource, memory: Lru<{ at: number; audit: Audit }>, entry: PendingAudit, packages: readonly LockedPackage[]): ToldAudit =>
  ({ audit: [], had: false, again: signal => auditLockfile(source, memory, signal, entry.key, packages) })
