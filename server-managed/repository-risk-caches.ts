// What repository risk scans keep between them (repository-risk.ts), in this
// instance's memory.
import { type Lru, lru } from './lru.ts'
import type { KeptStore } from './npm-kept.ts'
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

// How many kept risk lines are read of a source's `risks` at once.
const KEPT_READ = 500

// Risk lines kept of `keys`, by key: in this instance's memory (`caches`),
// else a source's `risks`, KEPT_READ at a time, held in memory then.
export async function keptRiskLines(caches: RiskCaches, risks: KeptStore<RiskLine> | undefined, keys: string[]) {
  const kept = new Map<string, { at: number; line: RiskLine }>()
  const left = keys.filter(key => { const hit = caches.risks.get(key); if (hit) kept.set(key, hit); return !hit })
  if (!risks) return kept
  for (let from = 0; from < left.length; from += KEPT_READ) {
    for (const [key, { at, value }] of await risks.readMany(left.slice(from, from + KEPT_READ))) {
      caches.risks.set(key, { at, line: value })
      kept.set(key, { at, line: value })
    }
  }
  return kept
}
