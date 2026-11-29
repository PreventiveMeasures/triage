// What a repository risk scan knows of Stasis's builds (repository-risk.ts):
// the versions those made install (versionKey), Stasis's wherever they are
// locked, as the page tells them apart (repository-risk.js stasisReach),
// assessed before the rest; the packages seen of each version, to move up
// once it is told Stasis's; and the builds still to be made as their
// repositories were read, watched: asked again every STASIS_AGAIN_MS what
// Stasis has made of them, as their page asks, none ever waited for.
import { setTimeout as delay } from 'node:timers/promises'
import type { AssessedPackage } from './repository-risk-assess.ts'
import { versionKey } from './repository-risk-read.ts'
import type { StasisRead } from './stasis-dependencies.ts'

// As often as a page asks again of the builds it shows still to be made
// (repository-risk.js STASIS_POLL_MS).
export const STASIS_AGAIN_MS = 30_000

// A build still to be made: of the stasis.config.json at `config` of
// repository `repoId` at `commit`.
export interface StasisBuild { repoId: number; commit: string; config: string }

export interface StasisReach {
  // Whether a Stasis build made installs its version.
  has(pkg: AssessedPackage): boolean
  // A package the scan sees, the first time.
  seen(pkg: AssessedPackage): void
  // `versions` told Stasis's: the packages seen of those new to it.
  add(versions: readonly string[]): AssessedPackage[]
  // Builds still to be made, to watch.
  building(builds: StasisBuild[]): void
  // Those watched asked of `built` every `everyMs`, till `signal` aborts:
  // each made since given to `made` with the versions it installs, once; one
  // failed let go, one still to be made asked again.
  watch(built: (build: StasisBuild) => Promise<StasisRead>, made: (build: StasisBuild, versions: string[]) => void, signal: AbortSignal, everyMs: number): Promise<void>
}

export function stasisReach(): StasisReach {
  const builds = new Map<string, StasisBuild>(), reached = new Set<string>(), seen = new Map<string, AssessedPackage[]>()
  return {
    has: pkg => reached.has(versionKey(pkg)),
    seen(pkg) { seen.set(versionKey(pkg), [...seen.get(versionKey(pkg)) ?? [], pkg]) },
    add(versions) {
      const fresh = [...new Set(versions)].filter(version => !reached.has(version))
      for (const version of fresh) reached.add(version)
      return fresh.flatMap(version => seen.get(version) ?? [])
    },
    building(told) { for (const build of told) builds.set(`${build.repoId}\0${build.commit}\0${build.config}`, build) },
    async watch(built, made, signal, everyMs) {
      for (;;) {
        try { await delay(everyMs, undefined, { signal }) } catch { return }
        for (const [key, build] of builds) {
          let read: StasisRead
          try { read = await built(build) } catch { continue }
          if (signal.aborted) return
          if (read.status === 'pending') continue
          builds.delete(key)
          if (read.status === 'ready') made(build, [...new Set(read.dependencies.map(versionKey))])
        }
      }
    },
  }
}
