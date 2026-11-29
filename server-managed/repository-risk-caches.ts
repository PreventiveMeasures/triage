// What repository risk scans keep between them (repository-risk.ts), in this
// instance's memory.
import { type Lru, lru } from './lru.ts'
import { type ActionAnswers, type ActionLine, type WorkflowsRead, answerWeight } from './repository-actions.ts'
import type { Audit } from './repository-risk-audit.ts'
import type { ListedLockfile, LockfileRead } from './repository-risk-read.ts'
import type { RiskLine } from './repository-risk.ts'

// What scans keep between them, in this instance's memory: a repository's
// lockfiles as listed at a commit, and a lockfile's packages by its blob,
// neither of which changes; a lockfile's advisories, asked again after
// RISK_KEPT_MS, as npm publishes advisories; and a package's risk line,
// told stale after RISK_KEPT_MS and assessed again, as risk tells again what
// of a package changes in time (a deprecation, its age, its downloads). A
// lockfile's, and its packages' lines, are told only once access to its
// repository is checked as when it was read.
export interface RiskCaches {
  listings: Lru<ListedLockfile[]>
  lockfiles: Lru<LockfileRead>
  risks: Lru<{ at: number; line: RiskLine }>
  advisories: Lru<{ at: number; audit: Audit }>
  actionFiles: Lru<WorkflowsRead>
  actions: Lru<{ at: number; line: ActionLine }>
  actionAnswers: ActionAnswers
}
export const riskCaches = (): RiskCaches => ({
  listings: lru(1000),
  // By the packages they hold, a few hundred bytes each.
  lockfiles: lru(200_000, read => 'packages' in read ? read.packages.length + 1 : 1),
  risks: lru(50_000),
  advisories: lru(50_000, kept => Array.isArray(kept.audit) ? kept.audit.length + 1 : 1),
  // By their text, a kilobyte at a time.
  actionFiles: lru(64 * 1024, read => 'files' in read ? read.files.reduce((sum, file) => sum + ('text' in file ? Math.ceil(file.text.length / 1024) : 1), 1) : 1),
  actions: lru(10_000),
  // What GitHub answered of public repositories' actions, by answerWeight.
  actionAnswers: lru(200_000, answerWeight),
})
