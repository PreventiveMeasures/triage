import type { BundleDetails } from './bundle-metadata.js'
export function bundleSourcesAsMap(details: BundleDetails): Map<string, string>
export function bundleSourceLines(content: string): number
export function bundleSourceOrder(sources: Map<string, string>): { paths: string[]; numbers: Map<string, number> }
export function bundleFilesAsMap(details: BundleDetails): Map<string, string | { format: 'base64'; data: string }>
export function bundleFileLink(details: BundleDetails | null | undefined, path: string): string | undefined
export function symlinkTarget(path: string, link: string): string | null
export function bundlePackageDirs(details: BundleDetails): Map<string, string> | null
export function bundlePackageRepos(details: BundleDetails, dirs?: ReadonlySet<string> | null): Map<string, { github: string; directory?: string; commit: string }>
export function bundlePackageVersions(details: BundleDetails, paths?: Iterable<string> | null, keyOf?: (dir: string, info: { name: string; version: string }) => string): Map<string, Set<string>>
