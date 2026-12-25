export function isObject(value: unknown): value is Record<string, unknown>
export function entriesKey(data: unknown): 'findings' | 'groups' | null
export function packTeamReports<T extends { repo?: unknown; data: unknown }>(reports: readonly T[]): { reports: T[]; values: Record<string, unknown[]> | null; keys: string[][] | null }
export function unpackTeamReport<T>(report: T, sent?: { values?: unknown; keys?: unknown }): T | null
