// What an open pull request's lockfiles' versions want of review, in a
// repository that reviews dependencies (repository-dependency-reviews.ts), as
// its tile and popup show it: each version it adds, whether it passes, by as
// many reviewers' reviews as the repository requires (`reviews`) or by the
// reviewed dependencies the host registers (`reviewed`,
// reviewed-dependencies.ts), or needs none, being among those the
// repository's lockfiles locked at the commit it is reviewed since
// (`baseline`); apart from them, the other versions its lockfiles lock that
// neither passes nor needs none (`unreviewed`); and those that can't be
// reviewed (`unsupported`), which fail its review, as a lockfile it changes
// that isn't read does. Without that commit, every version wants its
// reviews; registered reviewed dependencies replace it.
//
// A version is reviewed as npm's registry has it, by its name, version and
// integrity: one locked of npm's registry, by its name or its link to its
// tarball (locked-packages.ts), with an integrity. One from git, another
// tarball (a mirror's too), or with no integrity can't be; a file of the
// project's isn't. Its reviews are those of it, of an integrity it is locked
// with, either whole, compared with any version of another package, or
// compared with a version of its own: for a version the pull request adds,
// one it was, or the one the host names (`base`, withBases); for another, any. A patched
// one's (`patch`) are of it as patched, by its patch's hash, its patch read
// of the repository at its file, which its lockfile names, or which is found
// where it names it by its hash alone (npm-patch.ts withPatchFiles):
// compared with the version it patches, where that is one it was, they
// review the patch alone. Locked so at that commit, its patch too, it needs
// none.
// Which versions the repository's lockfiles locked at that commit never
// changes: it is read once, every lockfile there of those read here
// (pull-dependencies.ts), and kept by the commit (`baselines` in this
// instance, `kept` beyond it), never stored as reviews.
import { lockedAt, lockedIn } from './commit-lockfiles.ts'
import { GithubApiError } from './github-errors.ts'
import type { LockedPackage } from './locked-packages.ts'
import { EVERY_LOCKFILE, type LockfileScope, heldTo, isEvery, reviewedIn } from './lockfile-scope.ts'
import { type Lru, lru } from './lru.ts'
import { type AddedPackage, type DirectoryDependencies, type GithubAsked, type LockfileStore, MAX_ADDED, type PullDependencies, lockedAs, lockedWith } from './pull-dependencies.ts'
import type { PublishedReview, RepoReviewState } from './repository-dependency-reviews.ts'
import { type ReviewedBase, type ReviewedDependencies, type ReviewedDependency, askBases, askReviewed } from './reviewed-dependencies.ts'
import { ACCEPTING } from '../common/dependency-reviews.js'

// The other versions told unreviewed, and those told unsupported, of each
// directory, those past them counted.
export const MAX_UNREVIEWED = 200

// The versions a commit's lockfiles lock, and the lockfiles there that
// couldn't be read (`unread`), whose versions want reviews all the same.
export interface Baseline { versions: Set<string>; unread: string[] }
export interface ReviewBaselineStore {
  read(key: string): Promise<{ versions: string[]; unread: string[] } | null>
  write(key: string, value: { versions: string[]; unread: string[] }): Promise<void>
}
const baselines: Lru<Baseline> = lru(500_000, baseline => baseline.versions.size + baseline.unread.length + 1)

// Why a version can't be reviewed: from git, of a tarball not npm's
// registry's of its version, locked with no integrity, or, a Stasis build's
// (stasis-dependencies.ts), locked by no lockfile read (`unlocked`), or
// installed with files its reviews didn't show (`files`, reachedChecked).
export type Unsupported = 'git' | 'tarball' | 'integrity' | 'unlocked' | 'files'
// How a version is reviewed: by its name, version and integrity
// (`version`), not at all (`skip`), or why it can't be.
function reviewedAs(pkg: LockedPackage): 'version' | 'skip' | Unsupported {
  if (pkg.unlocked) return 'unlocked'
  if (pkg.source === 'file') return 'skip'
  if (pkg.source === 'git') return 'git'
  if (pkg.source !== 'registry' || pkg.version === null) return 'tarball'
  if (!pkg.integrity) return 'integrity'
  return pkg.filesDiffer ? 'files' : 'version'
}
// The hashes an integrity names, each of which is npm's of it.
export const hashesOf = (pkg: LockedPackage) => (pkg.integrity ?? '').split(/\s+/u).filter(Boolean)
// A version as a baseline holds it: its name and version with each hash,
// and its patch.
const baselineKeys = (pkg: LockedPackage) => hashesOf(pkg).map(hash => `${pkg.name}@${pkg.version ?? ''}\0${hash}\0${pkg.patchHash ?? ''}`)

// The versions the repository's lockfiles locked at commit `since` that are
// reviewed (reviewedAs), as kept, else read of GitHub (commit-lockfiles.ts,
// its lockfiles as `reads` keeps them) and kept; with the lockfiles there its
// reader refuses, isn't one of, or past those read (`unread`). GitHub having
// none of a lockfile it lists there is a failure of the whole, as of any
// file, never kept.
export async function reviewBaseline(fullName: string, token: string, repoId: number, since: string, kept: ReviewBaselineStore, reads: LockfileStore | null = null,
  asked?: GithubAsked): Promise<Baseline> {
  const key = `${repoId}\0${since}`
  const known = baselines.get(key)
  if (known) return known
  const stored = await kept.read(key)
  if (stored) { const baseline = { versions: new Set(stored.versions), unread: stored.unread }; baselines.set(key, baseline); return baseline }
  const read = await lockedAt(fullName, token, since, reads, () => true, asked)
  const versions = new Set(lockedIn(read).packages.filter(pkg => reviewedAs(pkg) === 'version').flatMap(pkg => baselineKeys(pkg)))
  const baseline = { versions, unread: read.unread }
  baselines.set(key, baseline)
  await kept.write(key, { versions: [...versions], unread: read.unread })
  return baseline
}

// Passing reviews by the version they are of, its name and version.
type ReviewsOf = Map<string, PublishedReview[]>
export const reviewsByVersion = (reviews: PublishedReview[]): ReviewsOf => Map.groupBy(reviews, review => `${review.package}@${review.version}`)
// Of those, `pkg`'s: of its version, of an integrity it is locked with, and
// of its patch.
export function reviewsOf(pkg: LockedPackage, reviews: ReviewsOf): PublishedReview[] {
  const hashes = hashesOf(pkg)
  return (reviews.get(`${pkg.name}@${pkg.version}`) ?? []).filter(review => hashes.includes(review.integrity) && (review.patchHash ?? '') === (pkg.patchHash ?? ''))
}
// Whether `review` is of `pkg` whole, compared with a version of another
// package (any), or compared with one of `bases` of its own package (any,
// for `any`).
export const comparedWith = (review: PublishedReview, pkg: LockedPackage, bases: string[] | 'any') => review.basePackage === null
  || review.basePackage !== pkg.name || bases === 'any' || bases.includes(review.baseVersion ?? '')

// Where a version's files are kept as a review published of it showed them
// (npm-kept.ts reviewedFileStore): by its name, version, integrity and patch.
export const reviewedFilesKey = (of: { package: string; version: string; integrity: string; patchHash?: string | null }) =>
  `${of.package}@${of.version}\0${of.integrity}\0${of.patchHash ?? ''}`
export type ReviewedFiles = (keys: string[]) => Promise<Map<string, Record<string, string>>>
// Each version of `dirs` a Stasis build reaches (`reached`) held to its
// files as a review published of it showed them, where kept (`read`, by
// reviewedFilesKey, of any review since they were, in any repository): one
// installed with a file that differs from them, or that they lack, marked so
// (`filesDiffer`), which can't be reviewed; those whose files all match told
// (`checked`, by lockedWith).
async function reachedChecked(dirs: DirectoryDependencies[], read: ReviewedFiles) {
  const reached = dirs.flatMap(dir => 'error' in dir ? [] : [...dir.added, ...dir.locked]).filter(pkg => pkg.reached && reviewedAs(pkg) === 'version')
  const keysOf = (pkg: LockedPackage) => hashesOf(pkg).map(integrity => reviewedFilesKey({ package: pkg.name, version: pkg.version!, integrity, patchHash: pkg.patchHash ?? null }))
  const keys = [...new Set(reached.flatMap(keysOf))]
  const showing = keys.length > 0 ? await read(keys) : new Map<string, Record<string, string>>()
  const checked = new Set<string>(), differ = new Set<string>()
  for (const pkg of reached) {
    const kept = keysOf(pkg).flatMap(key => { const files = showing.get(key); return files ? [files] : [] })
    if (kept.length === 0) continue
    const same = kept.every(files => Object.entries(pkg.reached!).every(([path, integrity]) => Object.hasOwn(files, path) && files[path] === integrity))
    ;(same ? checked : differ).add(lockedWith(pkg))
  }
  const marked = <P extends LockedPackage>(pkg: P): P => pkg.reached && differ.has(lockedWith(pkg)) ? { ...pkg, filesDiffer: true } : pkg
  return { checked, dirs: differ.size === 0 ? dirs : dirs.map(dir => 'error' in dir ? dir : { ...dir, added: dir.added.map(marked), locked: dir.locked.map(marked) }) }
}
// The files of `pkg` a partial review must accept to pass it, where it
// changes them, past its package.json: none of one its package manager alone
// asks for beside a stasis.config.json (`unreached`); those a Stasis build
// reaches of one whose files its reviews were checked to show
// (reachedChecked); null where a full review alone passes it.
const involvedOf = (pkg: LockedPackage, checked: Set<string>) => pkg.unreached ? [] : pkg.reached && checked.has(lockedWith(pkg)) ? Object.keys(pkg.reached) : null

// The latest of `reviews`, some, the first of those as late.
export const latestOf = (reviews: PublishedReview[]) => reviews.reduce((one, other) => other.time > one.time ? other : one)
// What a review compares its version with, as one continued from it in a new
// review does too: none (whole), or a package's version; one a pull
// request's comments make, which revises no review here, of its comments.
const comparisonOf = (review: PublishedReview) => review.comment ? '\0comment' : review.basePackage === null ? '' : `${review.basePackage}@${review.baseVersion ?? ''}`

export { ACCEPTING }
// Where `pkg`'s reviewers stand on it among `reviews`, those of its version,
// of an integrity it is locked with, and of its patch: each one's latest
// telling it, whatever it was compared with, any rejecting it holding it
// unreviewed (`rejected`), any not accepting it holding each of theirs
// before it; those accepting it passing it (`passing`), each once, by a
// full, accepting review of theirs, the latest of its comparison, which
// revises those of it before, whole, compared with another package's
// version, or compared with one of `bases` of its own (any, for `any`); or,
// where `involved` names the files a partial one must accept (involvedOf),
// their latest alone, partial, accepting each of those it changes and
// package.json, as it decides where they stand then by itself; and
// how many review it in its pull request's comments alone (`commented`),
// which count for it alone: whose reviews passing it, else whose latest, are
// its comments'. Each reviewer too (`reviewers`), by their login, their
// latest verdict, whether they pass it, and whether that verdict is its
// comments' (`comment`), which counts for it alone.
function stancesOf(pkg: LockedPackage, reviews: ReviewsOf, bases: string[] | 'any', involved: string[] | null = null) {
  const by = Map.groupBy(reviewsOf(pkg, reviews), review => review.reviewer)
  const needs = involved && [...involved, 'package.json']
  const covers = ({ changed, accepted }: PublishedReview) => {
    if (!needs || !changed || !accepted) return false
    const [changing, accepting] = [new Set(changed), new Set(accepted)]
    return needs.every(file => !changing.has(file) || accepting.has(file))
  }
  let commented = 0, passing = 0, rejected = false
  const reviewers: Reviewer[] = []
  for (const theirs of by.values()) {
    const latest = latestOf(theirs)
    const qualifies = (review: PublishedReview) => ACCEPTING.has(review.status) && comparedWith(review, pkg, bases) && (review.full || (review === latest && covers(review)))
    const current = [...Map.groupBy(theirs, comparisonOf).values()].map(latestOf).filter(qualifies)
    const passes = ACCEPTING.has(latest.status) && (latest.full || !needs ? current.length > 0 : current.includes(latest))
    // In its comments alone where those telling where they stand are: those
    // passing it, where they pass it, else their latest.
    const comment = (passes ? current : [latest]).every(review => review.comment)
    if (comment) commented++
    if (latest.status === 'reject') rejected = true
    else if (passes) passing++
    reviewers.push({ login: latest.login, status: latest.status, ...passes ? { passes: true as const } : {}, ...latest.comment ? { comment: true as const } : {} })
  }
  return { passing, rejected, commented, reviewers }
}
type Reviewer = { login: string; status: PublishedReview['status']; passes?: true; comment?: true }

// A version as the client is told it: what its reviews are held to left
// out, but its patch, where it is patched (`patch`): its hash, which its
// reviews are held to, and its file, where its lockfile names one or it
// was found, from the repository's root, whence its reviews read it.
type Patch = { hash: string; path?: string }
function shown<T extends LockedPackage>(pkg: T): Omit<T, 'integrity' | 'shasum' | 'patchHash' | 'patchPath' | 'patchDir' | 'lockfile' | 'unlocked' | 'reached' | 'filesDiffer'>
  & { patch?: Patch } {
  const copy = { ...pkg }
  for (const field of ['integrity', 'shasum', 'patchHash', 'patchPath', 'patchDir', 'lockfile', 'unlocked', 'reached', 'filesDiffer'] as const) delete copy[field]
  return { ...copy, ...pkg.patchHash ? { patch: { hash: pkg.patchHash, ...pkg.patchPath ? { path: pkg.patchPath } : {} } } : {} }
}

// A version as the registered reviewed dependencies are asked of it, by
// what it is asked.
export function askedOf(pkg: LockedPackage): [string, ReviewedDependency] {
  const dependency: ReviewedDependency = { ecosystem: 'npm', lockfile: pkg.lockfile ?? 'npm', name: pkg.name, version: pkg.version ?? '', ...pkg.integrity ? { integrity: pkg.integrity } : {},
    ...pkg.shasum ? { shasum: pkg.shasum } : {}, ...pkg.patchHash ? { patchHash: pkg.patchHash } : {} }
  return [JSON.stringify(dependency), dependency]
}

// A version's review, and whether it wants one (`wants`), neither passing
// nor needing none, as only one that can be reviewed may.
type Review = { unsupported: Unsupported } | { baseline: true } | { reviewed: true } | { reviews: number; rejected?: true; commented?: number; reviewers?: Reviewer[] }
  | Record<string, never>
// The reader's own latest published review of a version, whether or not it
// counts (`yours`): its verdict, and whether it is partial.
type Yours = { status: PublishedReview['status']; partial?: true }
interface Judged { review: Review; wants: boolean; yours?: Yours }
type Judge = (pkg: LockedPackage, bases: string[] | 'any') => Judged
// One of npm's registry locked with no integrity passes where the host's
// `lookup` passed it as it is (`vouched`, by what it was asked).
// Where no host tells reviews, the files a partial review must accept to
// pass each version (`involved`, involvedOf).
interface Context { state: RepoReviewState; reviews: ReviewsOf; baseline: Set<string> | null; vouched?: Set<string>; involved?: (pkg: LockedPackage) => string[] | null }
function judge(pkg: LockedPackage, bases: string[] | 'any', { state, reviews, baseline, vouched, involved }: Context): Judged {
  const as = reviewedAs(pkg)
  if (as === 'skip') return { review: {}, wants: false }
  if (as === 'integrity' && vouched?.has(askedOf(pkg)[0])) return { review: { reviewed: true }, wants: false }
  if (as !== 'version') return { review: { unsupported: as }, wants: false }
  if (baselineKeys(pkg).some(key => baseline?.has(key))) return { review: { baseline: true }, wants: false }
  const { passing, rejected, commented, reviewers } = stancesOf(pkg, reviews, bases, involved?.(pkg) ?? null)
  const told = { reviews: passing, ...commented > 0 ? { commented } : {}, ...reviewers.length > 0 ? { reviewers } : {} }
  if (rejected) return { review: { ...told, rejected: true }, wants: true }
  return { review: told, wants: passing < state.required }
}

// A directory as the client is told it: what it adds, as many as MAX_ADDED,
// each version with its review (`review`, as judged), those past them judged
// as they are, against the versions they were, as is every one its lockfiles
// lock of them (another integrity of it, say), each told by the least passing
// of them, and those of all that want one (`toReview`); the others its lockfiles lock that want reviews, and every one
// that can't be reviewed (as many of each as MAX_UNREVIEWED, how many more,
// once `capped`); and how many it locks past those read (`moreLocked`), which
// aren't checked; without `review`, what it adds alone. Read without its
// base (`baseless`), it tells only those it adds that pass none, or pass by
// its comments alone, which the host doesn't take in till it is merged.
function reviewedDirectory(dir: DirectoryDependencies, review: Judge | null, baseless = false, vouched: Set<string> = new Set()) {
  if ('error' in dir) return dir
  const { locked, moreLocked, added, ...told } = dir
  if (!review) return { ...told, added: baseless ? [] : added.slice(0, MAX_ADDED).map(shown), ...baseless ? { more: 0 } : {} }
  const adds = new Map(added.map(pkg => [lockedAs(pkg), { pkg, variants: [pkg] }]))
  for (const pkg of locked) {
    const of = adds.get(lockedAs(pkg))
    if (of && lockedWith(pkg) !== lockedWith(of.pkg)) of.variants.push(pkg)
  }
  const own = [...adds.values()].map(({ pkg, variants }) => {
    const judged = variants.map(variant => ({ variant, ...review(variant, basesOf(pkg, (variant as AddedPackage).base ?? null)) }))
    const least = judged.find(one => 'unsupported' in one.review) ?? judged.find(one => one.wants) ?? judged[0]!
    return { pkg, judged: least, wanting: judged.filter(one => one.wants).map(({ variant }) => variant) }
  })
  const others = locked.filter(pkg => !adds.has(lockedAs(pkg))).map(pkg => ({ pkg, judged: review(pkg, 'any') }))
  const unsupported = locked.flatMap(pkg => {
    const as = reviewedAs(pkg)
    return as === 'version' || as === 'skip' || (as === 'integrity' && vouched.has(askedOf(pkg)[0])) ? [] : [{ ...shown(pkg), unsupported: as }]
  })
  const listed = baseless ? own.filter(({ judged }) => judged.wants || 'unsupported' in judged.review || 'commented' in judged.review) : own
  // Each row against the base of the way it is locked that it is told by.
  const row = ({ pkg, judged }: (typeof own)[number]) => {
    const { base: _base, ...rest } = shown(pkg as AddedPackage), { base } = judged.variant as AddedPackage
    return { ...rest, ...base ? { base } : {}, ...judged.review, ...judged.yours ? { yours: judged.yours } : {} }
  }
  return { ...told, ...baseless ? { more: Math.max(0, listed.length - MAX_ADDED) } : {}, added: listed.slice(0, MAX_ADDED).map(row),
    toReview: own.flatMap(({ wanting }) => wanting.map(shown)),
    unreviewed: others.filter(({ judged }) => judged.wants).map(({ pkg, judged }) => ({ ...shown(pkg), ...judged.review, ...judged.yours ? { yours: judged.yours } : {} })),
    unsupported, moreLocked }
}
function capped<T extends { toReview: unknown[]; unreviewed: unknown[]; unsupported: unknown[] }>({ toReview: _toReview, ...dir }: T) {
  return { ...dir, unreviewed: dir.unreviewed.slice(0, MAX_UNREVIEWED), moreUnreviewed: Math.max(0, dir.unreviewed.length - MAX_UNREVIEWED),
    unsupported: dir.unsupported.slice(0, MAX_UNREVIEWED), moreUnsupported: Math.max(0, dir.unsupported.length - MAX_UNREVIEWED) }
}
// How many versions of `lists` there are, each once across them, by `key`,
// as the client tells them once: one wanting reviews by its name and
// version, and its patch's hash, as each patch of it is reviewed apart; one
// that can't be reviewed by where it is from too.
type Shown = Pick<LockedPackage, 'name' | 'version' | 'source' | 'from'> & { patch?: Patch }
const distinct = (lists: Shown[][], key: (pkg: Shown) => string) => new Set(lists.flat().map(key)).size
const versionKey = (pkg: Shown) => `${pkg.name}@${pkg.version ?? ''}\0${pkg.patch?.hash ?? ''}`
const sourceKey = (pkg: Shown) => `${pkg.source}\0${pkg.name}@${pkg.version ?? ''}\0${pkg.from ?? ''}`

// The versions of its package an added version's reviews may be compared
// with: those it was, and the base the host names it (null for none).
export const basesOf = (pkg: AddedPackage, base: ReviewedBase | null | undefined = pkg.base) => [...pkg.was ?? [], ...base?.name === pkg.name ? [base.version] : []]
// `dirs`, each version of `asking` as it is locked with the version `base`
// names to review it against (`base`, of its package or another), its row's
// link and line count then against that one, and its reviews against it
// passing it; each named onto `named` too, by what it is asked.
async function withBases(dirs: DirectoryDependencies[], base: NonNullable<ReviewedDependencies['base']>, asking: Map<string, ReviewedDependency>,
  named: Map<string, ReviewedBase>): Promise<DirectoryDependencies[]> {
  for (const [key, one] of asking.size > 0 ? await askBases(base, asking) : []) named.set(key, one)
  const based = <P extends LockedPackage>(pkg: P) => { const one = named.get(askedOf(pkg)[0]); return one ? { ...pkg, base: one } : pkg }
  return dirs.map(dir => 'error' in dir ? dir : { ...dir, added: dir.added.map(based), locked: dir.locked.map(based) })
}

// The reviews an open pull request's comments make of `wanting`, the
// versions still wanting one (pull-comment-reviews.ts): those that count,
// and whether they couldn't be read.
export type CommentReviews = (wanting: ReviewedDependency[]) => Promise<{ reviews: PublishedReview[]; failed: boolean }>

// What a pull request's lockfiles lock, but in directories none of whose
// lockfiles `scope` holds to, as they aren't reviewed: left out, as lockfiles
// left unread are where it holds to none of them (`omitted`, told to none).
export function heldDependencies<T extends PullDependencies>(told: T, scope: LockfileScope): Omit<T, 'omitted'> {
  const { omitted, ...answered } = told
  if (isEvery(scope)) return answered
  return { ...answered, cut: told.cut && !(omitted && !omitted.some(path => heldTo(scope, path))), lockfiles: told.lockfiles.filter(dir => reviewedIn(scope, dir.paths)) }
}

// A pull request's dependencies as the client is told them: without the
// versions its directories lock; with `state`, a repository's review in
// effect, each version's review (reviewedDirectory), with `user`'s own
// latest published review of it, whether it counts or not (`yours`), those wanting one asked
// of the registered reviewed dependencies (`reviewed`), those they don't pass
// of their `base` (onto `namedBases`), and those still
// wanting one of the reviews its comments make (`commentReviews`, where the
// host reads them), and the review's terms (`review`), with how many
// reviewers' its comments count (`commentReviews`), or that they couldn't be
// read (`commentsFailed`), and that reviews count by comments alone, those
// published here not (`byComments`, where the host reads them), and that
// they name bases (`reviewedBases`), and how many versions across its directories want
// reviews, of those it adds (`toReview`, and onto `wantedIn`, each
// directory's by its paths, all of them, not those told alone) and the rest
// (`unreviewed`), and can't be reviewed (`unsupported`), each once; how many the reviewed dependencies failed to
// answer (`unasked`), and whether they are registered (`reviewedDependencies`,
// the commit reviewed since then none); and where the baseline couldn't be
// read, why (`baselineError`), every version then wanting its reviews, or
// the lockfiles there left unread (`baselineUnread`), whose versions do. It
// fails where a version can't be reviewed, a directory's lockfiles couldn't
// be read or lock more than are checked, or the pull request changes more
// lockfiles than are read (`cut`). Those of directories none of whose
// lockfiles the review holds to (`lockfiles`, lockfile-scope.ts, told in its
// terms where not every one) are left out (heldDependencies). Where no host
// tells reviews, each version a Stasis build reaches is held to the files
// its reviews showed (`reviewedFiles`, reachedChecked), and a partial review
// passes one where it accepts the files involved (involvedOf).
export async function reviewedDependencies(told: PullDependencies, state: RepoReviewState | null,
  { baseline = null, baselineUnread = [], baselineError = null, reviewed = null, commentReviews = null, namedBases = new Map(), wantedIn = new Map(), user = null,
    reviewedFiles = null }: {
    baseline?: Set<string> | null; baselineUnread?: string[]; baselineError?: string | null; reviewed?: ReviewedDependencies | null; commentReviews?: CommentReviews | null
    namedBases?: Map<string, ReviewedBase>; wantedIn?: Map<string[], number>; user?: string | null; reviewedFiles?: ReviewedFiles | null } = {}) {
  const scope = state?.lockfiles ?? EVERY_LOCKFILE
  const answered = heldDependencies(told, scope)
  const baseless = told.baseless === true
  if (!state) return { ...answered, lockfiles: answered.lockfiles.map(dir => reviewedDirectory(dir, null, baseless)) }
  const { cut } = answered
  let held = answered.lockfiles
  // Reviews published here count but where the host reads those pull
  // requests' comments make (`parseComments`): what is reviewed is then the
  // host's to tell, by those and its `lookup`, and one published here counts
  // for nothing, whatever it was compared with: of a pull request's versions,
  // a default branch's or a bundle's. Its author still copies it as a comment.
  const published = reviewed?.parseComments ? [] : state.reviews
  // Each of npm's registry locked with no integrity, which can't be reviewed
  // here, asked of `lookup` as it is, which may pass it all the same.
  const integrityless = new Map(reviewed ? held.flatMap(dir => 'error' in dir ? [] : [...dir.added, ...dir.locked]).filter(pkg => reviewedAs(pkg) === 'integrity').map(askedOf) : [])
  const vouching = integrityless.size > 0 && reviewed ? await askReviewed(reviewed.lookup, integrityless) : { passed: new Set<string>(), unasked: 0 }
  let context: Context = { state, reviews: reviewsByVersion(published), baseline: reviewed ? null : baseline, vouched: vouching.passed }
  if (!reviewed) {
    const files = reviewedFiles ? await reachedChecked(held, reviewedFiles) : { dirs: held, checked: new Set<string>() }
    held = files.dirs
    context = { ...context, involved: pkg => involvedOf(pkg, files.checked) }
  }
  // What wants a review, as `lookup` is asked of, each once.
  const wanting = () => {
    const asked = new Map<string, ReviewedDependency>()
    const asking: Judge = (pkg, bases) => {
      const judged = judge(pkg, bases, context)
      if (judged.wants) asked.set(...askedOf(pkg))
      return judged
    }
    for (const dir of held) reviewedDirectory(dir, asking)
    return asked
  }
  const passed = new Set<string>()
  let unasked = vouching.unasked
  const ask = async (asked: Map<string, ReviewedDependency>) => {
    const answer = asked.size > 0 && reviewed ? await askReviewed(reviewed.lookup, asked) : { passed: new Set<string>(), unasked: 0 }
    for (const key of answer.passed) passed.add(key)
    unasked += answer.unasked
  }
  const asked = wanting()
  await ask(asked)
  const parsing = new Map([...asked].filter(([key]) => !passed.has(key)))
  // Those `lookup` doesn't pass against the bases the host names them.
  if (reviewed?.base) held = await withBases(held, reviewed.base, parsing, namedBases)
  // Of those still wanting one, and every other one the lockfiles it holds
  // to add that its teams' reviews pass, telling other pull requests those
  // it reviews (`commented`), but those `lookup` passes, reviewed, the
  // reviews its comments make, an open one's alone (pull-comment-reviews.ts),
  // which count as its teams' do; those their rejects hold asked of `lookup`
  // too.
  if (commentReviews) {
    const others = new Map<string, ReviewedDependency>()
    for (const pkg of held.flatMap(dir => 'added' in dir ? dir.added : [])) {
      const [key, dependency] = askedOf(pkg)
      if (!asked.has(key) && 'reviews' in judge(pkg, basesOf(pkg), context).review) others.set(key, dependency)
    }
    const vouched = others.size > 0 && reviewed ? (await askReviewed(reviewed.lookup, others)).passed : new Set<string>()
    for (const [key, dependency] of others) if (!vouched.has(key)) parsing.set(key, dependency)
  }
  const comments = parsing.size > 0 && commentReviews ? await commentReviews([...parsing.values()]) : { reviews: [], failed: false }
  if (comments.reviews.length > 0) {
    context = { ...context, reviews: reviewsByVersion([...published, ...comments.reviews.map(review => ({ ...review, comment: true as const }))]) }
    await ask(new Map([...wanting()].filter(([key]) => !asked.has(key))))
  }
  // `user`'s own published reviews, each version told its latest of them
  // whatever it was compared with, and whether or not it counts: one they
  // reviewed that wants reviews still, others' or the host's, is labelled
  // theirs.
  const mine = reviewsByVersion(user ? state.reviews.filter(review => review.id !== undefined && review.reviewer === user) : [])
  const yours = (pkg: LockedPackage) => {
    const latest = reviewsOf(pkg, mine).reduce<PublishedReview | null>((one, other) => one && one.time >= other.time ? one : other, null)
    return latest ? { yours: { status: latest.status, ...latest.full ? {} : { partial: true as const } } } : {}
  }
  const dirs = held.map(dir => reviewedDirectory(dir, (pkg, bases) => {
    const judged = judge(pkg, bases, context)
    return { ...judged.wants && passed.has(askedOf(pkg)[0]) ? { review: { reviewed: true as const }, wants: false } : judged, ...yours(pkg) }
  }, baseless, vouching.passed))
  const unread = baselineUnread.filter(path => heldTo(scope, path))
  const listed = dirs.filter(dir => 'unreviewed' in dir)
  for (const dir of listed) wantedIn.set(dir.paths, distinct([dir.toReview], versionKey))
  return { ...answered, cut, lockfiles: dirs.map(dir => 'unreviewed' in dir ? capped(dir) : dir), review: { required: state.required,
    since: reviewed ? null : state.since, canReview: state.canReview, ...reviewed ? { reviewedDependencies: true } : {}, ...reviewed?.base ? { reviewedBases: true } : {},
    ...reviewed?.parseComments ? { byComments: true } : {},
    toReview: distinct(listed.map(dir => dir.toReview), versionKey), unreviewed: distinct(listed.map(dir => dir.unreviewed), versionKey),
    unsupported: distinct(listed.map(dir => dir.unsupported), sourceKey),
    ...unasked > 0 ? { unasked } : {}, ...baselineError && !reviewed ? { baselineError } : {},
    ...comments.reviews.length > 0 ? { commentReviews: new Set(comments.reviews.map(review => review.reviewer)).size } : {}, ...comments.failed ? { commentsFailed: true } : {},
    ...unread.length > 0 && !reviewed ? { baselineUnread: unread.slice(0, MAX_UNREVIEWED) } : {}, ...isEvery(scope) ? {} : { lockfiles: scope } } }
}

// The package versions a pull request's lockfiles lock that its reviews here
// may pass, whose reviews are asked: those that can be reviewed.
export const reviewedPackages = (told: PullDependencies) => told.lockfiles
  .flatMap(dir => 'error' in dir ? [] : dir.locked.filter(pkg => reviewedAs(pkg) === 'version').map(pkg => ({ name: pkg.name, version: pkg.version! })))

// A repository's baseline as read for a pull request: its versions and the
// lockfiles there left unread; none where it reviews since no commit; and
// where GitHub doesn't read it, none and why.
export async function baselineFor(fullName: string, token: string, repoId: number, state: RepoReviewState, kept: ReviewBaselineStore, reads: LockfileStore | null,
  asked?: GithubAsked) {
  if (!state.since) return { baseline: null, unread: [], error: null }
  try {
    const { versions, unread } = await reviewBaseline(fullName, token, repoId, state.since, kept, reads, asked)
    return { baseline: versions, unread, error: null }
  } catch (err) {
    if (err instanceof GithubApiError && err.status !== 429 && err.status !== 401) return { baseline: null, unread: [], error: err.message }
    throw err
  }
}
