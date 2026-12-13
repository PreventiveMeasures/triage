export type BundleFileMeta = (path: string) => { format?: string; executable: boolean; entry?: boolean }
export function bundleFileMeta(details: unknown): BundleFileMeta | null
export function computeBundleDiff(base: Map<string, unknown>, other: Map<string, unknown>, pkgOf: (path: string) => string, layout?: import('@preventive/compare').Layout,
  meta?: (BundleFileMeta | null)[]): {
  files: { onlyBase: { path: string; basePath?: string }[]; onlyOther: { path: string }[]; changed: { path: string; basePath?: string; renamedFrom?: string; copiedFrom?: string }[] }
}
