// Every connected repository's npm packages, as its lockfiles lock them, each
// assessed by risk (npm-risk.ts), for admins: GET /api/admin/repositories/risk
// answers a line at a time as each is found and assessed, and stops once its
// reader leaves (`signal`).
//
// A repository's lockfiles are listed at its default branch's head by
// @preventive/upstream's findRepoLockfiles; of them, those of npm's ecosystem
// that @preventive/lockfile reads (package-lock.json and npm-shrinkwrap.json
// of `lockfileVersion` 1 to 3, pnpm-lock.yaml of pnpm 9 to 12, and the
// yarn.lock of Yarn 1 and Yarn 4) are read for their packages; Stasis and
// dependency reviews read none of npm 6's or Yarn 4's (locked-packages.ts).
// A package from npm's registry is
// assessed once a scan, however many lockfiles lock it; one from another
// host with an integrity, such as a company's mirror of npm's, as npm's
// package of its name and version where npm's integrity is among it; one
// from elsewhere (git, a tarball with no integrity, a file) is listed, not
// assessed. Repositories are read a few at a time (READ_AHEAD), each told in
// turn, as GitHub's limits are the caller's; packages are assessed meanwhile, as many at a time as npm-risk.ts
// makes spare assessments: those with no risk line kept first, those a
// Stasis build installs before the rest, then those only devDependencies
// need in every lockfile that locks them (LockedPackage `dev`), as an install
// of no devDependencies leaves them out; then those told stale, in the same
// order (LEFT_OVER). A Stasis build still to be made isn't waited for: the
// versions it installs keep their place among the rest till it is made, the
// scan asking again what Stasis made as its page does (repository-risk-stasis.ts),
// and those still to assess then go first. A lockfile's packages of npm's
// registry or a mirror are asked of npm's advisories all at once, as `npm
// audit` asks, each advisory told with whether it is of malware (upstream's
// `malware`), which alone is a supply chain's risk; the rest are
// vulnerabilities, told beside; with those its packages' repositories publish
// as known, none waited on, and where those weren't all known fresh, told
// again as soon as GitHub answers, meanwhile, where they changed, and once
// more once the rest is done where its packages' repositories weren't all
// known then (repository-risk-audit.ts). A repository's Dependabot alerts of npm's, open or dismissed,
// are told once its lockfiles' advisories are, each with the versions its
// lockfile locks that it covers, for the page to blend them into npm's; one
// whose alerts couldn't be had tells why, and the scan goes on. Its GitHub
// Actions are told once its lockfiles are, the references they make
// resolved as the scan goes on (repository-actions.ts). And what Stasis
// reaches of each of its stasis.config.json files, as its dependency review
// has a build tell it (stasis-dependencies.ts), told once its lockfiles are:
// the versions a build installs, or that it is still to be made, which isn't
// waited for, its page asking for it again (GET
// /api/admin/repositories/risk/stasis), or why it failed. A repository GitHub
// has archived is told so as it is opened, and read no further: nothing
// installs from it anew. What a scan told of each repository is kept for its
// reader and, where asked, told first (repository-risk-kept.ts).
import type { LockfileFormat } from '@preventive/upstream/github.js'
import type { ActionsSource, Severity } from '../risk/index.js'
import { isNpmPackageName, isNpmPackageSpec } from '../common/managed/npm-packages.js'
import { type RiskCaches, keptRiskLines, riskCaches } from './repository-risk-caches.ts'
import type { KeptStore } from './npm-kept.ts'
import type { LockedPackage } from './locked-packages.ts'
import { type Queue, inTurns, queue } from './queue.ts'
import type { DownloadsSource } from './scan-downloads.ts'
import { type AssessedPackage, type AssessingSource, RISK_KEPT_MS, type RiskFailure, type ToldFinding, assessPackage, failureOf } from './repository-risk-assess.ts'
import { type AdvisoryRow, type Audit, type AuditSource, type AuditTurns, type PendingAudit, type ToldAudit, auditAgain, auditLockfiles, auditTurns, pend, resumedAudit } from './repository-risk-audit.ts'
import { type DependabotAlertRow, type ListedLockfile, type LockfileRead, type OpenedRepository, type RepositoryArchived, type RepositoryFailure, type RepositoryRead, SCAN_READ_KEPT_MS,
  type StasisConfigsRead, dependabotLine, readRepository, rechecked, stasisBuilding, stasisVersions } from './repository-risk-read.ts'
import { type KeptRepositories, tellKept } from './repository-risk-kept.ts'
import { STASIS_AGAIN_MS, type StasisBuild, type StasisReach, stasisReach } from './repository-risk-stasis.ts'
import { type Turn, assessingTurn } from './repository-risk-turn.ts'
import type { StasisRead } from './stasis-dependencies.ts'
import { type ActionLine, type ActionRef, type WorkflowLine, type WorkflowsLine, type WorkflowsRead, actionsLines,
  lockedNames, resolvingActions } from './repository-actions.ts'

export { RISK_KEPT_MS, highestSeverity } from './repository-risk-assess.ts'
export { riskCaches } from './repository-risk-caches.ts'
export { SCAN_READ_KEPT_MS } from './repository-risk-read.ts'

// A repository to read: where `paths` are given, a team's directories in it,
// only the lockfiles in them or above them, as a workspace's root lockfile
// locks them too.
export interface RepositoryRiskRepo { repoId: number; fullName: string; paths?: readonly string[] }

interface RepositoryRiskSource<R extends RepositoryRiskRepo> extends AuditSource, AssessingSource {
  repos(): Promise<R[]>
  // Opened to read, or `archived` where GitHub has it so, read no further.
  open(repo: R): Promise<OpenedRepository | { archived: true }>
  // Whether a team lists a package's scope, its own packages.
  teamScoped(name: string): Promise<boolean>
  // Where risk lines are kept beyond this instance, as RiskCaches keeps them
  // in it (npm-kept.ts riskLineStore, the database's).
  risks?: KeptStore<RiskLine>
  // Where a repository's lockfiles as listed at a commit, and a lockfile's
  // packages by its blob, are kept beyond this instance, as RiskCaches keeps
  // them in it (npm-kept.ts scanReadStore, the database's), each read for
  // SCAN_READ_KEPT_MS: a scan answered in parts (`partMs`) goes on from
  // where the last stopped on whichever instance answers the next.
  listings?: KeptStore<ListedLockfile[]>
  lockfiles?: KeptStore<LockfileRead>
  // Where a scan answered in parts keeps, from one part to the next, the
  // repositories it told whole (`partMs`): the next tells none of them again,
  // nor asks GitHub of them, but looks up their packages' risks as their
  // lockfiles are kept (`lockfiles`), as the reader has the rest already.
  progress?: { read(): Promise<{ at: number; value: ScanProgress } | null>; write(progress: ScanProgress): Promise<void> } | undefined
  // Readies npm's downloads of packages before they are assessed
  // (scan-downloads.ts); without it, each assessment asks its own.
  downloads?: DownloadsSource
  // GitHub as references are resolved with; none without it.
  actions?: ActionsSource
  // Where Actions' files read and references resolved are kept.
  actionFiles?: KeptStore<WorkflowsRead>
  actionLines?: KeptStore<ActionLine>
  // What Stasis has made of a build still to be made as its repository was
  // read, as known now, asking GitHub nothing, nor for a build, as its page
  // asks for them; none watched without it.
  stasisBuilt?(build: StasisBuild): Promise<StasisRead>
  // What a scan told of each repository, for its reader, told first where
  // asked, of those its reader may read now (`readable`; none without it).
  kept?: KeptRepositories
  readable?(repo: R): Promise<boolean>
}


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

// The repositories a scan answered in parts told whole by a part's end: each
// by its id, its name and a team's directories in it then, and its
// lockfiles' keys (`${format}\0${sha}`) of those read, the references its
// Actions make, to resolve, the versions its Stasis builds made install
// (versionKey), assessed before the rest, its builds still to be made, to
// watch, and its lockfiles' advisories still to be had again (PendingAudit).
export interface ScanProgress { repos: ToldRepository[] }
interface ToldRepository { id: number; name: string; paths: readonly string[] | null; lockfiles: string[]; actions?: ActionRef[]; stasis?: string[]
  building?: { commit: string; configs: string[] }; again?: PendingAudit[] }

export type RiskLine = Extract<RepositoryRiskLine, { type: 'risk' }>

// How many repositories are read at once (repository-risk-read.ts), ahead of
// the one told: each asks GitHub one thing after another (opening it, and
// its head) even where all else is kept.
const READ_AHEAD = 6
// How many lockfiles' advisories are asked of npm at once, those of the
// repositories read ahead as they are read, each told in its turn; as many
// have their repositories' looked up at once, apart (auditTurns). As many
// are had again at once, as GitHub answers for their packages'
// repositories (auditAgain), apart from those.
const AUDITS_AT_ONCE = 4
// How long a part's progress, written as it ends (`progress`), is waited on.
const PROGRESS_WRITE_MS = 5000
const shared = riskCaches()

interface Scan {
  source: RepositoryRiskSource<RepositoryRiskRepo>
  caches: RiskCaches
  signal: AbortSignal
  lines: Queue<RepositoryRiskLine>
  // Each lockfile's packages not yet seen, to look up as kept (lookUp); those
  // already seen, by seenKey, each with whether only devDependencies need it
  // so far; those of them with none kept, put off as long as that holds; and
  // those told stale, to assess again once those with none kept are: each by
  // seenKey till given a turn.
  lookups: Queue<AssessedPackage[]>
  seen: Map<string, boolean>
  dev: Map<string, AssessedPackage>
  stale: Map<string, AssessedPackage>
  // What it knows of Stasis's builds (repository-risk-stasis.ts); and the turn
  // under way (assessing), of those stale or not, to give or hurry those told
  // Stasis's since.
  reach: StasisReach
  turn: { turn: Turn; stale: boolean } | null
  // The repositories told whole, this part or one before (ScanProgress).
  told: Map<number, ToldRepository>
  actions: ReturnType<typeof resolvingActions> | null
  audits: AuditTurns
  // The lockfiles told with their repositories' advisories not all known
  // fresh, had again meanwhile, AUDITS_AT_ONCE (`retells`), each with what to
  // have once the rest is done where it may change once more.
  retells: ReturnType<typeof inTurns>; again: Promise<(() => Promise<unknown>) | null>[]
  // Whether what is kept is told first; its writes under way, waited for as it or its part ends.
  keptFirst: boolean
  keeping: Promise<unknown>[]
}

// A package as a scan meets it: by its name, version and a mirror's integrity.
const seenKey = (pkg: AssessedPackage) => `${pkg.name}@${pkg.version}\0${pkg.integrity ?? ''}`
const isStasis = (scan: Scan, pkg: AssessedPackage) => scan.reach.has(pkg)

// A package's key, as its risk line is kept: its name, version and a
// mirror's integrity, and whether a team lists its scope.
const riskKey = (pkg: AssessedPackage, teamScoped: boolean) => `${seenKey(pkg)}\0${teamScoped}`
// Whether a line kept `at` is told as it is: within RISK_KEPT_MS, and kept
// since risk told a score (assessNpm `score`).
const isFresh = ({ at, line }: { at: number; line: RiskLine }) => Date.now() - at < RISK_KEPT_MS && ('error' in line || typeof line.score === 'number')

// A package assessed (assess), its line told, and kept, in RiskCaches and the
// source's `risks`, where it tells what risk found, or that a mirror's copy
// isn't npm's.
async function assessed(scan: Scan, pkg: AssessedPackage): Promise<void> {
  let teamScoped
  try { teamScoped = await scan.source.teamScoped(pkg.name) } catch (error) { scan.lines.add({ type: 'risk', ...pkg, ...failureOf(error) }); return }
  const key = riskKey(pkg, teamScoped)
  const line = await assessPackage(scan.source, scan.signal, pkg, teamScoped)
  if (line && (!('error' in line) || line.error === 'integrity-mismatch')) {
    const at = Date.now()
    scan.caches.risks.set(key, { at, line })
    await scan.source.risks?.write(key, line, at)
  }
  if (line) scan.lines.add(line)
}

// Each lockfile's packages, as assessLater gives them: their risk lines as
// kept, however old, told at once, a fresh one as it is and an older one as
// stale (`stale`, when it was assessed), its package assessed again once
// those with none kept are (`scan.stale`); those with none given to `assess`,
// but those only devDependencies need so far, and no Stasis build installs,
// put off (`scan.dev`).
async function lookUp(scan: Scan, assess: (packages: AssessedPackage[]) => void) {
  for (let packages = await scan.lookups.take(); packages !== undefined; packages = await scan.lookups.take()) {
    const keyed: { pkg: AssessedPackage; key: string }[] = []
    for (const pkg of packages) {
      try { keyed.push({ pkg, key: riskKey(pkg, await scan.source.teamScoped(pkg.name)) }) } catch (error) { scan.lines.add({ type: 'risk', ...pkg, ...failureOf(error) }) }
    }
    const kept = await keptRiskLines(scan.caches, scan.source.risks, keyed.map(({ key }) => key))
    const missing: AssessedPackage[] = []
    for (const { pkg, key } of keyed) {
      const hit = kept.get(key)
      if (hit && isFresh(hit)) scan.lines.add(hit.line)
      else if (hit) { scan.lines.add({ ...hit.line, stale: { assessedAt: hit.at } }); scan.stale.set(seenKey(pkg), pkg) }
      else if (scan.seen.get(seenKey(pkg)) === true && !isStasis(scan, pkg)) scan.dev.set(seenKey(pkg), pkg)
      else missing.push(pkg)
    }
    if (missing.length > 0) assess(missing)
  }
}

// The packages `feed` gives assessed in a turn (repository-risk-turn.ts), of
// those `stale` or not, Stasis's before the rest: once all given it are told,
// or the scan stops. It is the turn under way till then (reach).
async function assessing(scan: Scan, feed: (assess: (packages: AssessedPackage[]) => void) => Promise<void>, stale = false) {
  await assessingTurn({ signal: scan.signal, downloads: scan.source.downloads, key: seenKey, first: pkg => isStasis(scan, pkg), assess: pkg => assessed(scan, pkg) },
    turn => { scan.turn = { turn, stale }; return feed(packages => { turn.give(packages) }) })
  scan.turn = null
}

// A lockfile's packages of npm's registry or a mirror not yet seen this scan,
// to look up as kept (lookUp), and assess where none is; and one seen as only
// devDependencies need it, and put off, that this lockfile needs otherwise,
// to look up again and assess now.
function assessLater(scan: Scan, packages: LockedPackage[]) {
  const fresh: AssessedPackage[] = []
  for (const { name, version, source, integrity, dev = false } of packages) {
    if ((source !== 'registry' && source !== 'mirror') || version === null || !isNpmPackageName(name) || !isNpmPackageSpec(version)) continue
    const pkg = { name, version, ...integrity === undefined ? {} : { integrity } }
    const key = seenKey(pkg)
    const was = scan.seen.get(key)
    if (was === false || (was && dev)) continue
    scan.seen.set(key, dev)
    if (was === undefined) scan.reach.seen(pkg)
    if (was === undefined || scan.dev.delete(key)) fresh.push(pkg)
  }
  if (fresh.length > 0) scan.lookups.add(fresh)
}

// `versions` told Stasis's (StasisReach), as a repository is told, before its
// lockfiles are given to assessLater, or as a build is made since: those
// seen of each already that wait for a turn of the kind under way (put off as
// only devDependencies need them, or stale) given it now, and those it has
// hurried, where they still wait.
function reach(scan: Scan, versions: readonly string[]) {
  const at = scan.turn, moved = scan.reach.add(versions)
  if (!at || moved.length === 0) return
  const waiting = at.stale ? scan.stale : scan.dev
  const now = moved.filter(pkg => waiting.has(seenKey(pkg)))
  if (now.length > 0 && at.turn.give(now)) for (const pkg of now) waiting.delete(seenKey(pkg))
  at.turn.hurry(moved)
}

// A build watched made (StasisReach `watch`): the versions it installs told
// Stasis's, and kept with its repository told, for a part after.
function madeSince(scan: Scan, build: StasisBuild, versions: string[]) {
  reach(scan, versions)
  const told = scan.told.get(build.repoId)
  if (!told) return
  told.stasis = [...new Set([...told.stasis ?? [], ...versions])]
  if (told.building) told.building = { ...told.building, configs: told.building.configs.filter(config => config !== build.config) }
}

export type LockfileLine = Extract<RepositoryRiskLine, { type: 'lockfile' }>

// A lockfile's advisories line, of its audit (repository-risk-audit.ts auditLockfile).
const advisoriesLine = ({ repo, path }: Pick<LockfileLine, 'repo' | 'path'>, audit: Audit) => ({ type: 'advisories', repo, path, ...Array.isArray(audit) ? { advisories: audit } : audit } as const)

// A lockfile's audit `told` had again, told where it changed, as `entry` of
// its repository's `pending` notes it (auditAgain); then what to have once
// the rest is done, where it may change once more.
const retell = (scan: Scan, repo: number, pending: PendingAudit[], entry: PendingAudit, told: ToldAudit): Promise<(() => Promise<unknown>) | null> => scan.retells(() => auditAgain(told,
  pending, entry, scan.signal, audit => { scan.lines.add(advisoriesLine({ repo, path: entry.path }, audit)) })).then(again => again && (() => retell(scan, repo, pending, entry, again)), () => null)

// A repository read, its lockfiles' audits asked meanwhile, AUDITS_AT_ONCE
// across the scan (auditLockfiles), to tell in turn once access is checked again.
type Audited = (RepositoryRead & { audits: Promise<ToldAudit | null>[] }) | RepositoryFailure | RepositoryArchived
const audited = (scan: Scan, read: RepositoryRead | RepositoryFailure | RepositoryArchived | null): Audited | null => (read === null || 'type' in read ? read : { ...read, audits: auditLockfiles(scan.source, scan.caches.advisories,
  scan.signal, read.lockfiles.map(({ sha, line }) => ({ key: `${line.format}\0${sha}`, packages: 'packages' in line ? line.packages : null })), scan.audits) })

// A repository read (repository-risk-read.ts readRepository) told: its
// line, or why it couldn't be read, then its lockfiles', and their
// advisories, asked as it was read, its packages assessed meanwhile, then
// its Dependabot alerts.
// Access to it is checked again
// just before, however long ago it was read, as GitHub may have withdrawn it.
async function tellRepository(scan: Scan, repo: RepositoryRiskRepo, read: Audited | null) {
  if (!read || scan.signal.aborted) return
  // One failing, or archived, kept no more, lest it be told as it was.
  const keep = (work: Promise<unknown> | undefined) => { if (work) scan.keeping.push(work.catch(() => {})) }
  if ('type' in read) { scan.lines.add(read); keep(scan.source.kept?.remove(repo)); return }
  try { await read.recheck() } catch (error) {
    if (!scan.signal.aborted) scan.lines.add({ type: 'repo', id: repo.repoId, ...failureOf(error, 'checking access to it again') })
    keep(scan.source.kept?.remove(repo))
    return
  }
  if (scan.signal.aborted) return
  // Its lines as told, but its Dependabot alerts', kept once all are.
  const told: RepositoryRiskLine[] = []
  const tell = (line: RepositoryRiskLine) => { told.push(line); scan.lines.add(line) }
  const { commit, lockfiles } = read
  tell({ type: 'repo', id: repo.repoId, commit, lockfiles: lockfiles.map(({ line: { path, format } }) => ({ path, format })) })
  const building = stasisBuilding(read.stasis), pending: PendingAudit[] = [], reached = stasisVersions(read.stasis)
  reach(scan, reached)
  scan.reach.building(building.map(config => ({ repoId: repo.repoId, commit, config })))
  for (const { line } of lockfiles) {
    tell(line)
    if ('packages' in line) assessLater(scan, line.packages)
  }
  if (read.stasis) tell({ type: 'stasis', repo: repo.repoId, ...read.stasis })
  const refs = read.actions ? tellActions(scan, repo, read.actions, lockfiles, tell) : []
  for (const [at, { sha, line }] of lockfiles.entries()) {
    if (scan.signal.aborted) return
    const audit = await read.audits[at]
    if (audit) tell(advisoriesLine(line, audit.audit))
    if (audit?.again) scan.again.push(retell(scan, repo.repoId, pending, pend(pending, line.path, `${line.format}\0${sha}`, audit.audit), audit))
  }
  if (scan.signal.aborted) return
  const dependabot = read.dependabot && await rechecked(read.dependabot)
  if (scan.signal.aborted) return
  if (dependabot) scan.lines.add(dependabotLine(repo.repoId, dependabot, lockfiles))
  scan.told.set(repo.repoId, { id: repo.repoId, name: repo.fullName, paths: repo.paths ?? null,
    lockfiles: lockfiles.flatMap(({ sha, line }) => 'packages' in line ? [`${line.format}\0${sha}`] : []), ...refs.length > 0 ? { actions: refs } : {}, ...reached.length > 0 ? { stasis: reached } : {},
    ...building.length > 0 ? { building: { commit, configs: building } } : {}, ...pending.length > 0 ? { again: pending } : {} })
  keep(scan.source.kept?.write(repo, { name: repo.fullName, lines: told, refs }, Date.now()))
}

// A repository's Actions told (by `tell`), and the references they make to resolve.
function tellActions(scan: Scan, repo: RepositoryRiskRepo, read: WorkflowsRead, lockfiles: RepositoryRead['lockfiles'], tell: (line: RepositoryRiskLine) => void) {
  const locked = lockfiles.flatMap(({ line }) => 'packages' in line ? [lockedNames(line.path, line.packages)] : [])
  const { lines, refs } = actionsLines(repo.repoId, repo.fullName.split('/')[0]!, read, locked)
  for (const line of lines) tell(line)
  scan.actions?.add(refs)
  return refs
}

// A repository told before, as kept or by a part before, given to the scan
// again, GitHub asked nothing: its Stasis versions and builds to watch, its
// packages to assess and its Actions' references to resolve.
function reseed(scan: Scan, { stasis, building = [], packages, refs }: { stasis: readonly string[]; building?: StasisBuild[]; packages: LockedPackage[][]; refs: ActionRef[] }) {
  reach(scan, stasis)
  scan.reach.building(building)
  for (const each of packages) assessLater(scan, each)
  scan.actions?.add(refs)
}

// Whether an earlier part told `repo` whole, by its name and a team's
// directories in it as they are now, its packages then looked up as its
// lockfiles are kept, those its Stasis builds made install before the rest,
// those still to be made watched, GitHub asked nothing of it: not where one
// isn't. It is told as read then, its default branch's head not asked again.
async function toldBefore(scan: Scan, repo: RepositoryRiskRepo) {
  const told = scan.told.get(repo.repoId)
  if (!told || told.name !== repo.fullName || JSON.stringify(told.paths) !== JSON.stringify(repo.paths ?? null)) return false
  const reads: LockedPackage[][] = [], unknown = told.lockfiles.filter(key => !scan.caches.lockfiles.get(key))
  const stored = unknown.length > 0 && scan.source.lockfiles ? await scan.source.lockfiles.readMany(unknown) : null
  for (const key of told.lockfiles) {
    const read = scan.caches.lockfiles.get(key) ?? stored?.get(key)?.value
    if (!read || !('packages' in read)) return false
    reads.push(read.packages)
  }
  const { building } = told
  reseed(scan, { stasis: told.stasis ?? [], building: building?.configs.map(config => ({ repoId: told.id, commit: building.commit, config })) ?? [], packages: reads,
    refs: told.actions ?? [] })
  for (const entry of [...told.again ?? []]) scan.again.push(retell(scan, told.id, told.again!, entry, resumedAudit(scan.source, scan.caches.advisories, entry, reads[told.lockfiles.indexOf(entry.key)] ?? [])))
  return true
}

// Each repository, READ_AHEAD read at a time, each told in turn, but those an
// earlier part told whole (ScanProgress), read of none.
async function readRepositories(scan: Scan) {
  const repos = await scan.source.repos()
  scan.lines.add({ type: 'repos', repos: repos.map(repo => ({ id: repo.repoId, fullName: repo.fullName })) })
  // Those still listed: one no longer is read again should it be once more.
  const listed = new Set(repos.map(repo => repo.repoId))
  // Those within SCAN_READ_KEPT_MS, as their lockfiles are kept that long.
  const kept = await scan.source.progress?.read()
  const progress = kept && Date.now() - kept.at < SCAN_READ_KEPT_MS ? kept.value.repos : []
  for (const told of progress) if (listed.has(told.id)) scan.told.set(told.id, told)
  const reads: Promise<Audited | null>[] = []
  const read = (at: number) => {
    if (reads[at]) return reads[at]
    const repo = repos[at]!
    const started = reads[at] = toldBefore(scan, repo).then(async told => (told ? null : audited(scan, await readRepository(scan, repo))))
    // One read ahead and no longer waited on, as the scan stopped, fails alone.
    started.catch(() => {})
    return started
  }
  // The first read meanwhile, which tells nothing till its turn: what is
  // kept of those not told already, first, where asked.
  for (let ahead = 0; ahead < Math.min(READ_AHEAD, repos.length); ahead++) void read(ahead)
  const { kept: keptRepos, readable } = scan.source
  if (scan.keptFirst && keptRepos && readable) {
    await tellKept(keptRepos, repos.filter(repo => !scan.told.has(repo.repoId)), { signal: scan.signal, readable, tell: line => { scan.lines.add(line) },
      reseed: told => { reseed(scan, told) } })
  }
  for (const [at, repo] of repos.entries()) {
    if (scan.signal.aborted) return
    for (let ahead = at; ahead < Math.min(at + READ_AHEAD, repos.length); ahead++) void read(ahead)
    await tellRepository(scan, repo, await read(at))
  }
}

// What is left to assess once the repositories are read, a turn at a time,
// each taken as it begins, as a build made since may tell more Stasis's:
// those with none kept that only devDependencies need, then the stale ones,
// those a Stasis build installs, those more than devDependencies need, and
// those only devDependencies need.
const isDev = (scan: Scan, pkg: AssessedPackage) => scan.seen.get(seenKey(pkg)) === true
const LEFT_OVER: { stale: boolean; of(scan: Scan, pkg: AssessedPackage): boolean }[] = [{ stale: false, of: () => true }, { stale: true, of: isStasis },
  { stale: true, of: (scan, pkg) => !isDev(scan, pkg) }, { stale: true, of: () => true }]

// The scan's work, behind its lines (repositoryRiskLines), `done` last, its
// lines closed once it ends, its failure given to `fail`; the builds still to
// be made watched meanwhile, every `everyMs`, none waited for.
async function runScan(scan: Scan, fail: (error: unknown) => void, everyMs: number) {
  const watching = new AbortController(), { stasisBuilt } = scan.source
  const watch = stasisBuilt ? scan.reach.watch(build => stasisBuilt(build), (build, versions) => { madeSince(scan, build, versions) },
    AbortSignal.any([scan.signal, watching.signal]), everyMs) : null
  try {
    // Those with no risk line kept assessed first, as their lockfiles are read,
    // those a Stasis build installs before the rest,
    await assessing(scan, async assess => {
      const looking = lookUp(scan, assess)
      // stopped at once where reading fails;
      try { await readRepositories(scan) } catch (error) { fail(error) } finally { scan.lookups.close() }
      await looking
    })
    // then those only devDependencies need, and those told stale, in turn.
    for (const { stale, of } of LEFT_OVER) {
      const from = stale ? scan.stale : scan.dev, left = [...from.values()].filter(pkg => of(scan, pkg))
      for (const pkg of left) from.delete(seenKey(pkg))
      if (!scan.signal.aborted && left.length > 0) await assessing(scan, assess => { assess(left); return Promise.resolve() }, stale)
    }
    // then the advisories of lockfiles had again meanwhile that may change
    // once more, as their packages' repositories are known now.
    await Promise.all((await Promise.all(scan.again.splice(0))).map(again => again?.()))
    await scan.actions?.close()
    await Promise.all(scan.keeping)
    if (!scan.signal.aborted) scan.lines.add({ type: 'done' })
  } catch (error) { fail(error) } finally { watching.abort(); await watch; scan.lines.close() }
}

// The scan's lines, in the order they are found: the repositories first,
// then each repository's lockfiles and their packages once read and access
// is checked again, and each package's risk: as kept, however old, at once
// (lookUp), then those with none kept once assessed, while the repositories
// are still being read, those a Stasis build installs first, then those only
// devDependencies need, then those told stale once assessed again, in the
// same order (LEFT_OVER), a Stasis build made meanwhile asked of every
// `stasisEveryMs` (STASIS_AGAIN_MS); `done` last. Ends at once, the work
// under way given up on, where `signal` aborts or the lines are no longer read. A failure of
// a repository, a lockfile or a package is told in its line; one of the scan
// itself is thrown, the lines before it told. What it reads is kept in
// `caches` (RiskCaches), the instance's own unless given. Given `partMs`, it
// stops once that long, as a function time-limited must (Vercel's), the work
// under way given up on, its last line `continue`, for its reader to ask
// again: those it assessed are kept, and told at once then, and the
// repositories it told whole kept as its source's `progress`. With `kept`,
// what is kept for its reader is told first (tellKept).
export async function* repositoryRiskLines<R extends RepositoryRiskRepo>(source: RepositoryRiskSource<R>, signal: AbortSignal, caches = shared,
  { partMs = null, stasisEveryMs = STASIS_AGAIN_MS, kept = false }: { partMs?: number | null; stasisEveryMs?: number; kept?: boolean } = {}): AsyncGenerator<RepositoryRiskLine> {
  const part = new AbortController(), stopped = new AbortController()
  const parting = partMs === null ? undefined : setTimeout(() => { part.abort() }, partMs)
  const running = AbortSignal.any([signal, stopped.signal, part.signal])
  // The lines told until the part's time is up, those found by then told, and
  // none waited for: the work under way, such as a request to GitHub, which
  // isn't given up on at once, outlasting it.
  const lines = queue<RepositoryRiskLine>(AbortSignal.any([signal, part.signal]), { drain: true })
  const actions = source.actions ? resolvingActions({ source: source.actions, signal: running, tell: line => { lines.add(line) }, memory: caches.actions,
    answers: caches.actionAnswers, store: source.actionLines }) : null
  const scan: Scan = { source, caches, signal: running, lines, lookups: queue(running), seen: new Map(), dev: new Map(), stale: new Map(), reach: stasisReach(),
    turn: null, told: new Map(), actions, audits: auditTurns(AUDITS_AT_ONCE), retells: inTurns(AUDITS_AT_ONCE), again: [], keptFirst: kept, keeping: [] }
  // A failure of the scan itself kept, to throw once the lines before it are
  // told, and the scan stopped.
  const failed: unknown[] = []
  void runScan(scan, error => { failed.push(error); stopped.abort() }, stasisEveryMs)
  try {
    let done = false
    for (let line = await scan.lines.take(); line !== undefined; line = await scan.lines.take()) {
      done ||= line.type === 'done'
      yield line
    }
    if (done || signal.aborted) return
    if (part.signal.aborted) {
      // Not waited on past PROGRESS_WRITE_MS, within what Vercel's limit
      // leaves past the part's: the next part then goes on from less.
      let timer
      await Promise.race([Promise.all([source.progress?.write({ repos: [...scan.told.values()] }), ...scan.keeping]), new Promise(resolve => { timer = setTimeout(resolve, PROGRESS_WRITE_MS) })])
      clearTimeout(timer)
      yield { type: 'continue' }
    }
    else if (failed.length > 0) throw failed[0]
  } finally {
    // A GitHub request under way isn't waited on: it settles on its own.
    clearTimeout(parting)
    stopped.abort()
  }
}
