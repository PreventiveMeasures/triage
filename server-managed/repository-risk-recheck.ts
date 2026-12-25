// The risk lines a repository risk scan keeps of packages, each fresh for RISK_KEPT_MS, and those told
// as stale had again of what is kept wherever npm says their package is unchanged (`asKept`): each a
// small question of npm, so many are asked at once, as they are looked up, none waiting on an assessor.
import type { KeptStore } from './npm-kept.ts'
import { type Queue, queue } from './queue.ts'
import { type AssessedPackage, type AssessingSource, RISK_KEPT_MS, riskLine } from './repository-risk-assess.ts'
import type { RiskCaches } from './repository-risk-caches.ts'
import type { RepositoryRiskLine, RiskLine } from './repository-risk-lines.ts'
import type { StasisReach } from './repository-risk-stasis.ts'
import type { DownloadsSource } from './scan-downloads.ts'

const RECHECKED_AT_ONCE = 48
// None is asked of once npm has failed to answer this many times: those left are then
// assessed at an assessor's pace, waiting where npm asks.
const MOST_FAILED = 5

// A package as a scan meets it: by its name, version and a mirror's integrity.
export const seenKey = (pkg: AssessedPackage) => `${pkg.name}@${pkg.version}\0${pkg.integrity ?? ''}`
export const riskKey = (pkg: AssessedPackage, teamScoped: boolean) => `${seenKey(pkg)}\0${teamScoped}`
// Lines kept before risk told a score (assessNpm `score`) are stale too.
export const isFresh = ({ at, line }: { at: number; line: RiskLine }) => Date.now() - at < RISK_KEPT_MS && ('error' in line || typeof line.score === 'number')

interface Keeping { source: AssessingSource & { teamScoped(name: string): Promise<boolean>; risks?: KeptStore<RiskLine>; downloads?: DownloadsSource }; caches: Pick<RiskCaches, 'risks'> }
export async function keepRisk({ source, caches }: Keeping, key: string, line: RiskLine) {
  const at = Date.now()
  caches.risks.set(key, { at, line })
  await source.risks?.write(key, line, at)
}

type Rechecking = Keeping & { signal: AbortSignal; lines: Queue<RepositoryRiskLine>; stale: Map<string, AssessedPackage>; rechecks: Queue<AssessedPackage[]>; reach: Pick<StasisReach, 'has'> }
// Those of `rechecks` whose downloads are kept, or had now many at once: the rest, asked
// of npm one by one, are left to be assessed.
async function readyRechecks({ source, signal, rechecks, reach }: Rechecking, ready: Queue<AssessedPackage>) {
  for (let some = await rechecks.take(); some !== undefined; some = await rechecks.take()) {
    const named = Map.groupBy(some, ({ name }) => name)
    const give = (name: string) => { for (const pkg of named.get(name) ?? []) ready.add(pkg, reach.has(pkg)) }
    if (source.downloads) try { await source.downloads.atOnce([...named.keys()], give, signal) } catch {}
    else for (const name of named.keys()) give(name)
  }
  ready.close()
}

// Settles once `rechecks` is closed and all of it had, or left in `stale` to be assessed.
export async function recheck(scan: Rechecking) {
  const { source, signal, stale } = scan
  if (!source.asKept) return
  const ready = queue<AssessedPackage>(signal)
  let failed = 0
  const had = async (pkg: AssessedPackage) => {
    const teamScoped = await source.teamScoped(pkg.name)
    const again = await source.asKept!(pkg, teamScoped, signal)
    if (!again || signal.aborted) return
    const line = riskLine(pkg, again)
    stale.delete(seenKey(pkg))
    await keepRisk(scan, riskKey(pkg, teamScoped), line)
    scan.lines.add(line)
  }
  await Promise.all([readyRechecks(scan, ready), ...Array.from({ length: RECHECKED_AT_ONCE }, async () => {
    for (let pkg = await ready.take(); pkg !== undefined; pkg = await ready.take()) {
      if (failed < MOST_FAILED) try { await had(pkg) } catch { failed++ }
    }
  })])
}
