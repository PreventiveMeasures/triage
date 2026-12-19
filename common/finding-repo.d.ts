export function advisedPackage(finding: unknown): { ecosystem: string; name: string } | null
export function ignoresOwnRepo(finding: unknown, reportRepo: unknown): boolean
export function stampedRepo(entry: unknown, reportRepo: { github?: unknown; directory?: unknown } | null | undefined): { github: string | null; directory: string }
export function dropForeignRepo<T>(finding: T, reportRepo: unknown): T
export function isStrayRepo(finding: unknown, ours: ReadonlySet<string>): boolean
export function ourRepoSlugs(repos: Iterable<unknown>): Set<string>
export function withoutStrayRepos<T>(data: T, ours: ReadonlySet<string>): T
