export const MAX_PUBLISHED_REVIEWS: number
export type ReviewVerdict = 'accept' | 'accept-with-nits' | 'request-changes' | 'reject'
export interface ReviewSummary {
  coverage: 'full' | 'partial' | null
  checkedFiles: number | null
  totalFiles: number | null
  verdictLimit: ReviewVerdict
}
export const REVIEW_VERDICTS: Record<ReviewVerdict, string>
export const ACCEPTING: ReadonlySet<string>
export function isReviewableFile(before: unknown, after: unknown): boolean
export function summarizeReview(entries: { file: string; status: ReviewVerdict | null }[], files: string[] | null, nonTextFiles?: string[] | null): ReviewSummary
export function allowedReviewVerdicts(entries: { file: string; status: ReviewVerdict | null }[], limit?: ReviewVerdict): ReviewVerdict[]
interface ReviewNpmVersion { version: string; private?: boolean; manifest?: Record<string, unknown> }
export function npmTakenDown(entry: { npm: ReviewNpmVersion }): boolean
export function npmReviewVerdictLimit(npm: ReviewNpmVersion | null | undefined,
  advisoryList?: { versions: string[]; advisories: { id?: string; title?: string; severity?: string; cwe?: string[]; malware?: boolean; affected: number[] }[] } | null,
  socket?: { alerts: { type: string }[] } | null, risk?: { findings: { id: string }[] } | null): ReviewVerdict
export function needsPackageJsonReview(entries: { file: string; status: ReviewVerdict | null }[], files: string[], nonTextFiles?: string[] | null): boolean
export function parseReviewNotes(comment: string): { text: string; bullet: boolean }[]
