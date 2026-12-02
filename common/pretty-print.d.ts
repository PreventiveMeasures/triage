// Type declarations for `common/pretty-print.js`, for `.ts` callers.

export const MAX_PRETTY_BYTES: number
export function prettyExtension(path: string): string | null
export function needsPrettyPrint(path: string, text: string, read?: () => { category: string }): boolean
export function layoutBlankList(blank: unknown): number[] | null
export function runRangeList(runs: unknown): [number, number][] | null
