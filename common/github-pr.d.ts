export interface PullRequestRef { repo: string; number: number }
export type GithubFixRef = PullRequestRef & { kind: 'pull' | 'issue' }
export type GithubFixStatus = 'open' | 'draft' | 'closed' | 'merged'
export type GithubIssueClosedReason = 'completed' | 'not_planned' | 'duplicate' | 'unknown'
export type GithubFixResult = { url: string } & (
  { title: string; description: string | null; status: GithubFixStatus; stateReason: GithubIssueClosedReason | null } | { error: 'unavailable' }
)
export function githubIssueClosedReason(value: unknown): GithubIssueClosedReason
export function isGithubRepoName(value: string): boolean
export function parseGithubPrUrl(value: unknown): PullRequestRef | null
export function parseGithubIssueUrl(value: unknown): PullRequestRef | null
export function parseGithubFixUrl(value: unknown): GithubFixRef | null
export function githubFixKey(ref: GithubFixRef): string
