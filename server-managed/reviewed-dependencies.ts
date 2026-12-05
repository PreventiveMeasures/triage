// Reviewed dependencies a host registers before the server is assembled
// (server.ts): `lookup` says whether a locked dependency is reviewed there;
// `base`, `parseComments` and `formatDependencyReviews` are optional extras.
import { isExactVersion } from '@preventive/upstream/semver.js'
import { isNpmPackageName } from '../common/managed/npm-packages.js'
import { type Lru, lru } from './lru.ts'

export type ReviewedLockfile = 'npm' | 'pnpm' | 'yarn1'
// A dependency as a lockfile locks it: its integrity where it has one, Yarn 1's
// shasum (after a tarball's `#`), and pnpm's patch hash where patched.
export interface ReviewedDependency {
  ecosystem: 'npm'
  lockfile: ReviewedLockfile
  name: string
  version: string
  integrity?: string
  shasum?: string
  patchHash?: string
}
export type ReviewVerdict = 'accept' | 'accept-with-nits' | 'request-changes' | 'reject'
// An open pull request's comment: on the pull request (`comment`), a review's
// body in any state (`review`), or on a diff line (`review-comment`).
export interface ReviewComment {
  kind: 'comment' | 'review' | 'review-comment'
  id: string
  author: string | null
  body: string
  state?: string
  createdAt: string
  editedAt?: string
  url: string
}
// `dependencies`: those the pull request adds that `lookup` doesn't pass, and
// the others still wanting reviews.
export interface ParseCommentsInput { repository: string; number: number; comments: ReviewComment[]; dependencies: ReviewedDependency[] }
// A review made in comments by `user` (an author's GitHub login), as of `time`
// (ISO date or milliseconds; that user's latest comment's where absent).
export interface CommentReview {
  user: string
  time?: string | number
  dependencies: { ecosystem?: 'npm'; name: string; version: string; integrity: string; patchHash?: string; status: ReviewVerdict }[]
}
// A reviewed (or compared) version: its tarball's integrity and shasum, and its
// patch's hash where known (pnpm's patched dependencies).
export interface ReviewedVersion { name: string; version: string; integrity: string; shasum?: string; patchHash?: string }
// One of one's own published reviews: `old` is null where the whole package was
// read; `files` holds only files with a verdict or comment; `reviewer` is a GitHub login.
export interface DependencyReviewEntry {
  ecosystem: 'npm'
  old: ReviewedVersion | null
  new: ReviewedVersion
  status: ReviewVerdict
  coverage: 'full' | 'partial'
  comment: string
  files: { path: string; status: ReviewVerdict | null; comment: string }[]
  reviewer: string
  publishedAt: number
}
// Only one's own reviews, never another's.
export interface FormatDependencyReviewsInput { reviews: DependencyReviewEntry[]; pullRequest?: { repository: string; number: number } }
// A version to review a dependency against: of its package or another.
export interface ReviewedBase { name: string; version: string }
export interface ReviewedDependencies {
  lookup(dependency: ReviewedDependency): Promise<boolean>
  // The reviewed version to review it against; none for its whole package.
  base?(dependency: ReviewedDependency): Promise<ReviewedBase | null | undefined>
  parseComments?(input: ParseCommentsInput): Promise<CommentReview[]>
  // The comment to copy, none where it is empty, null or undefined.
  formatDependencyReviews?(input: FormatDependencyReviewsInput): Promise<string | null | undefined>
}

const ASK_AT_ONCE = 16
const KEPT_MS = 60_000

let registered: ReviewedDependencies | null = null
let assembled = false
const answers = new WeakMap<object, Lru<{ at: number; value: unknown }>>()

// Once, before init(): a server already assembled keeps what it was given.
export function registerReviewedDependencies(reviewed: ReviewedDependencies): void {
  const optional = (method: unknown) => method === undefined || typeof method === 'function'
  if (typeof reviewed?.lookup !== 'function' || !optional(reviewed.base) || !optional(reviewed.parseComments) || !optional(reviewed.formatDependencyReviews)) {
    throw new TypeError('registerReviewedDependencies: expected { lookup, base?, parseComments?, formatDependencyReviews? }, async methods')
  }
  if (assembled) throw new Error('registerReviewedDependencies: call it before init(), as the server takes them as it is assembled')
  if (registered) throw new Error('registerReviewedDependencies: reviewed dependencies are registered already')
  registered = { lookup: reviewed.lookup.bind(reviewed), ...reviewed.base ? { base: reviewed.base.bind(reviewed) } : {},
    ...reviewed.parseComments ? { parseComments: reviewed.parseComments.bind(reviewed) } : {},
    ...reviewed.formatDependencyReviews ? { formatDependencyReviews: reviewed.formatDependencyReviews.bind(reviewed) } : {} }
}

export function assembledReviewedDependencies(): ReviewedDependencies | null {
  assembled = true
  return registered
}

// Answers kept per method for KEPT_MS; one it fails to answer is left out (so
// unreviewed and counted `unasked`, or without base) and logged.
async function askEach<T>(method: (dependency: ReviewedDependency) => Promise<T>, dependencies: Map<string, ReviewedDependency>, what: string): Promise<Map<string, T>> {
  const told = new Map<string, T>()
  const pending = [...dependencies]
  const kept = answers.get(method) ?? answers.set(method, lru(100_000)).get(method)!
  await Promise.all(Array.from({ length: Math.min(ASK_AT_ONCE, pending.length) }, async () => {
    for (let next = pending.pop(); next; next = pending.pop()) {
      const [key, dependency] = next
      const known = kept.get(key)
      if (known && Date.now() - known.at < KEPT_MS) { told.set(key, known.value as T); continue }
      try {
        const value = await method({ ...dependency })
        kept.set(key, { at: Date.now(), value })
        told.set(key, value)
      } catch (error) {
        console.warn(`reviewed dependencies: failed to ${what}`, `${dependency.name}@${dependency.version}`, error instanceof Error ? error.message : error)
      }
    }
  }))
  return told
}

export async function askReviewed(lookup: ReviewedDependencies['lookup'], dependencies: Map<string, ReviewedDependency>): Promise<{ passed: Set<string>; unasked: number }> {
  const told = await askEach(lookup, dependencies, 'answer')
  return { passed: new Set([...told].flatMap(([key, reviewed]) => reviewed === true ? [key] : [])), unasked: dependencies.size - told.size }
}

// None where `base` names no exact version of an npm package.
export async function askBases(base: NonNullable<ReviewedDependencies['base']>, dependencies: Map<string, ReviewedDependency>): Promise<Map<string, ReviewedBase>> {
  return new Map([...await askEach(base, dependencies, 'name a base')].flatMap(([key, one]) => isNpmPackageName(one?.name) && typeof one?.version === 'string'
    && isExactVersion(one.version) ? [[key, { name: one.name, version: one.version }] as const] : []))
}
