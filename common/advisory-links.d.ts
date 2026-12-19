export function advisoryIds(advisory: unknown): string[]
type ReportRepo = { github?: unknown; directory?: unknown } | null | undefined
export function advisoryLinker(): { add(data: unknown, repo: ReportRepo): void; links(): string[][] }
export function advisoryLinks(reports: Iterable<{ data: unknown; repo: ReportRepo }>): string[][]
