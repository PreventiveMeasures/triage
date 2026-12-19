export function advisoryIds(advisory: unknown): string[]
type ReportRepo = { github?: unknown; directory?: unknown } | null | undefined
export interface AdvisedFinding {
  finding: Record<string, unknown> & { id: string }
  ids: string[]
  advised: { ecosystem: string; name: string } | null
  github: string | null
  directory: string
}
export function advisedFindings(data: unknown, repo: ReportRepo): AdvisedFinding[]
export function advisoryLinker(): { add(data: unknown, repo: ReportRepo): void; links(): string[][] }
export function advisoryLinks(reports: Iterable<{ data: unknown; repo: ReportRepo }>): string[][]
