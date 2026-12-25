export const MAX_TEAM_NPM_SCOPES: number
export function isNpmPackageName(value: unknown): value is string
export function isNpmPackageSpec(value: unknown): value is string
export function isPatchHash(value: unknown): value is string
export function isRepositoryPath(value: unknown): value is string
export function npmPackageScope(name: string): string | null
export function normalizeNpmScope(value: unknown): string | null
export function reviewBase(pkg: { name: string; version?: string | null | undefined; was?: string[] | undefined; patch?: unknown; base?: { name: string; version: string } | null | undefined },
  review: { reviewedBases?: boolean | undefined } | null | undefined): { name: string; version: string } | null
