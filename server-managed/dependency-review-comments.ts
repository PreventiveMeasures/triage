// Comments a host formats of one's own dependency reviews, for a copy button
// (reviewed-dependencies.ts `formatDependencyReviews`). The hook is only ever
// given one's own published, unrevoked reviews (formatOwn); failures are logged.
import type { DependencyReview, DependencyReviewStore } from './dependency-reviews.ts'
import type { LockedPackage } from './locked-packages.ts'
import type { PullDependencies } from './pull-dependencies.ts'
import { ACCEPTING, askedOf, basesOf, comparedWith, latestOf, reviewsByVersion, reviewsOf } from './pull-dependency-reviews.ts'
import { eachOf } from './queue.ts'
import type { PublishedReview, RepoReviewState } from './repository-dependency-reviews.ts'
import { type DependencyReviewEntry, type ReviewVerdict, type ReviewedBase, type ReviewedDependencies, askReviewed } from './reviewed-dependencies.ts'

const FORMAT_AT_ONCE = 8
// Longer comments are not told.
const MAX_FORMATTED = 1_000_000
const REVIEWS_AT_ONCE = 200

// Each version with the integrity and shasum of the tarball the review read,
// and its patch where it is a patched one's.
function entryOf(review: DependencyReview): DependencyReviewEntry {
  return { ecosystem: 'npm', old: review.basePackage === null ? null : { name: review.basePackage, version: review.baseVersion ?? '', integrity: review.baseIntegrity ?? '',
      ...review.baseShasum ? { shasum: review.baseShasum } : {}, ...review.basePatchHash ? { patchHash: review.basePatchHash } : {} },
    new: { name: review.package, version: review.version, integrity: review.integrity, ...review.shasum ? { shasum: review.shasum } : {},
      ...review.patchHash ? { patchHash: review.patchHash } : {} },
    status: review.status!, coverage: review.coverage === 'full' ? 'full' : 'partial', comment: review.comment,
    files: review.entries.filter(entry => entry.status !== null || entry.comment.trim() !== '').map(entry => ({ path: entry.file, status: entry.status, comment: entry.comment })),
    reviewer: review.userLogin, publishedAt: review.publishedAt! }
}

const ownPublished = (review: DependencyReview, user: string) => review.user === user && review.publishedAt !== null && review.revokedAt === null && review.status !== null

// Null where the host formats none.
async function formatOwn(reviewed: ReviewedDependencies | null, user: string, reviews: DependencyReview[],
  pullRequest?: { repository: string; number: number }): Promise<string | null> {
  const format = reviewed?.formatDependencyReviews
  const own = reviews.filter(review => ownPublished(review, user))
  if (!format || own.length === 0) return null
  try {
    const text = await format({ reviews: own.map(entryOf), ...pullRequest ? { pullRequest } : {} })
    return typeof text === 'string' && text.trim() !== '' && text.length <= MAX_FORMATTED ? text : null
  } catch (error) {
    console.warn('reviewed dependencies: failed to format dependency reviews', error instanceof Error ? error.message : error)
    return null
  }
}

// Adds `formatted` to `user`'s own reviews where the host formats one.
export function withFormatted<T extends DependencyReview>(reviewed: ReviewedDependencies | null, user: string, reviews: T[]): Promise<(T & { formatted?: string })[]> {
  if (!reviewed?.formatDependencyReviews) return Promise.resolve(reviews)
  return eachOf(reviews, FORMAT_AT_ONCE, async review => {
    const formatted = ownPublished(review, user) ? await formatOwn(reviewed, user, [review]) : null
    return formatted ? { ...review, formatted } : review
  })
}

// By review id, `user`'s review standing for each version `told` adds: their
// latest one compared with what it may be (comparedWith, basesOf; any version
// with `any`), where it is their latest of it, or it and that latest both accept.
interface Own { review: PublishedReview; pkgs: LockedPackage[] }
// As pull-dependency-reviews.ts stancesOf counts a verdict.
const effectOf = (status: ReviewVerdict) => ACCEPTING.has(status) ? 'passes' : status === 'reject' ? 'holds' : 'withholds'
function ownOfPull(told: PullDependencies, reviews: PublishedReview[], user: string, any: boolean, bases: Map<string, ReviewedBase>): Map<string, Own> {
  const theirs = reviewsByVersion(reviews.filter(review => review.id !== undefined && review.reviewer === user))
  const mine = new Map<string, Own>()
  if (theirs.size === 0) return mine
  for (const pkg of told.lockfiles.flatMap(dir => 'added' in dir ? dir.added : [])) {
    const of = reviewsOf(pkg, theirs)
    const against = any ? 'any' : basesOf(pkg, bases.get(askedOf(pkg)[0]) ?? null)
    const compared = of.filter(review => comparedWith(review, pkg, against))
    if (compared.length === 0) continue
    const [latest, review] = [latestOf(of), latestOf(compared)]
    if (review === latest || (ACCEPTING.has(latest.status) && ACCEPTING.has(review.status))) {
      (mine.get(review.id!) ?? mine.set(review.id!, { review, pkgs: [] }).get(review.id!)!).pkgs.push(pkg)
    }
  }
  return mine
}

// The comment of `user`'s reviews standing for the versions the pull request
// adds (ownOfPull), but for versions the host's `lookup` passes or `user`'s own
// comments there (`commented`) already stand on; `versions` lists those copied.
export interface CopiedVersion { name: string; version: string; patch?: { hash: string } }
export async function formattedPull(reviewed: ReviewedDependencies | null, db: Pick<DependencyReviewStore, 'listOwnDependencyReviewsById'>, user: string,
  told: PullDependencies, state: RepoReviewState | null, pullRequest: { repository: string; number: number }, commented: PublishedReview[] = [],
  bases: Map<string, ReviewedBase> = new Map()): Promise<{ text: string; versions: CopiedVersion[] } | null> {
  if (!reviewed?.formatDependencyReviews || !state) return null
  const mine = ownOfPull(told, state.reviews, user, reviewed.parseComments !== undefined, bases)
  if (mine.size === 0) return null
  const { passed } = await askReviewed(reviewed.lookup, new Map([...mine.values()].flatMap(({ pkgs }) => pkgs.map(askedOf))))
  const there = reviewsByVersion(commented.filter(review => review.reviewer === user))
  // Copying would repeat a comment of like effect, or undo a later one not
  // accepting it, unless one as late tells its verdict too.
  const posted = (review: PublishedReview, pkg: LockedPackage) => {
    const made = reviewsOf(pkg, there)
    if (made.length === 0) return false
    const stance = latestOf(made)
    if (effectOf(stance.status) === effectOf(review.status)) return true
    return stance.time > review.time && !ACCEPTING.has(stance.status) && ACCEPTING.has(review.status)
      && !made.some(one => one.time === stance.time && one.status === review.status)
  }
  // The versions wanting a comment, by review id.
  const wanting = new Map([...mine].map(([id, { review, pkgs }]) => [id, pkgs.filter(pkg => !passed.has(askedOf(pkg)[0]) && !posted(review, pkg))] as const)
    .filter(([, pkgs]) => pkgs.length > 0))
  if (wanting.size === 0) return null
  const ids = [...wanting.keys()]
  const reviews: DependencyReview[] = []
  for (let at = 0; at < ids.length; at += REVIEWS_AT_ONCE) reviews.push(...await db.listOwnDependencyReviewsById(user, ids.slice(at, at + REVIEWS_AT_ONCE)))
  const text = await formatOwn(reviewed, user, reviews, pullRequest)
  if (text === null) return null
  const versions = new Map<string, CopiedVersion>()
  for (const review of reviews.filter(one => ownPublished(one, user))) {
    for (const pkg of wanting.get(review.id) ?? []) {
      versions.set(`${pkg.name}@${pkg.version}\0${pkg.patchHash ?? ''}`, { name: pkg.name, version: pkg.version ?? '', ...pkg.patchHash ? { patch: { hash: pkg.patchHash } } : {} })
    }
  }
  return { text, versions: [...versions.values()] }
}
