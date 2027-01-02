import type { Package } from '@preventive/upstream/advisories.js'

export interface SkippedAdvisoryPackage {
  ecosystem: string
  name: string
  version: string
  because: string
}
export interface BundleModule { ecosystem?: string; name?: string; version?: string; integrity?: string; directory?: string; repo?: { github?: Package['github'] }; files: Record<string, unknown> }
export type AuditedModule = { audited: { ecosystem: Package['ecosystem']; name: string; version: string; github?: Package['github'] } } | { skipped: SkippedAdvisoryPackage } | null
export function auditedModule(dir: string, info: BundleModule, selected?: ReadonlySet<string> | null): AuditedModule
export function auditedKey(audited: { ecosystem: string; name: string }): string
