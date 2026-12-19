export function advisoryIds(advisory: unknown): string[]
type ReportRepo = { github?: unknown; directory?: unknown } | null | undefined
interface OnAdvisory {
  ids: string[]
  advised: { ecosystem: string; name: string } | null
  github: string | null
  directory: string
}
export interface AdvisedFinding extends OnAdvisory { finding: Record<string, unknown> & { id: string } }
export interface AdvisedRow extends OnAdvisory { row: Record<string, unknown> }
export function advisedFindings(data: unknown, repo: ReportRepo): AdvisedFinding[]
export function advisedRows(data: unknown, repo: ReportRepo): AdvisedRow[]
export function advisoryLinker(): { add(data: unknown, repo: ReportRepo): void; links(): string[][] }
export function advisoryLinks(reports: Iterable<{ data: unknown; repo: ReportRepo }>): string[][]
