export function isObject(value: unknown): value is Record<string, unknown>
export function entriesKey(data: unknown): 'findings' | 'groups' | null
type Pools = { values: Record<string, unknown[]> | null; keys: string[][] | null }
export function teamReportPacker<T extends { repo?: unknown; data: unknown }>(): { count(report: T): void; pools(): Pools; pack(report: T): T }
export function packTeamReports<T extends { repo?: unknown; data: unknown }>(reports: readonly T[]): Pools & { reports: T[] }
export function unpackTeamReport<T>(report: T, sent?: { values?: unknown; keys?: unknown }): T | null
