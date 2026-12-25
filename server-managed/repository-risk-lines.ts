// A risk scan's lines, as it tells them (repository-risk.ts), what it is of, and what its parts keep.
import type { LockfileFormat } from '@preventive/upstream/github.js'
import type { Severity } from '../risk/index.js'
import type { LockedPackage } from './locked-packages.ts'
import type { ActionLine, ActionRef, WorkflowLine, WorkflowsLine } from './repository-actions.ts'
import type { RiskFailure, ToldFinding } from './repository-risk-assess.ts'
import type { AdvisoryRow, PendingAudit } from './repository-risk-audit.ts'
import type { DependabotAlertRow, StasisConfigsRead } from './repository-risk-read.ts'

// A repository to read: where `paths` are given, a team's directories in it,
// only the lockfiles in them or above them, as a workspace's root lockfile
// locks them too.
export interface RepositoryRiskRepo { repoId: number; fullName: string; paths?: readonly string[] }

// A risk line is of npm's package of its name and version, or, with an
// `integrity`, of a mirror's that its lockfiles hold to it; its `score` risk's
// of it, out of 100 (assessNpm `score`, risk/npm/score.js).
export type RepositoryRiskLine =
  | { type: 'repos'; repos: { id: number; fullName: string }[] }
  | ({ type: 'repo'; id: number } & ({ commit: string; lockfiles: { path: string; format: LockfileFormat }[] } | RiskFailure | { archived: true }))
  | ({ type: 'lockfile'; repo: number; path: string; format: LockfileFormat } & ({ packages: LockedPackage[] } | RiskFailure))
  | ({ type: 'risk'; name: string; version: string; integrity?: string; stale?: { assessedAt: number } }
    & ({ published: string | null; severity: Severity | null; score: number; findings: ToldFinding[] } | RiskFailure))
  | ({ type: 'advisories'; repo: number; path: string } & ({ advisories: AdvisoryRow[] } | RiskFailure))
  | ({ type: 'dependabot'; repo: number } & ({ alerts: DependabotAlertRow[] } | RiskFailure))
  | ({ type: 'stasis'; repo: number } & StasisConfigsRead)
  | WorkflowsLine | WorkflowLine | ActionLine
  | { type: 'done' }
  // The scan stopped for its part's time (repositoryRiskLines `partMs`), what
  // it told kept: to be asked again, from where it stopped.
  | { type: 'continue' }

// The repositories told whole by a part's end, with what the next part needs to
// go on without GitHub: lockfile keys (`${format}\0${sha}`), Actions' references,
// Stasis versions and pending builds, and advisories still to be had again.
export interface ScanProgress { repos: ToldRepository[] }
export interface ToldRepository { id: number; name: string; paths: readonly string[] | null; lockfiles: string[]; actions?: ActionRef[]; stasis?: string[]
  building?: { commit: string; configs: string[] }; again?: PendingAudit[] }

export type RiskLine = Extract<RepositoryRiskLine, { type: 'risk' }>
export type LockfileLine = Extract<RepositoryRiskLine, { type: 'lockfile' }>
