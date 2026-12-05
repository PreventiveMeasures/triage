// `@exodus/stasis` ships no types: deliberately partial, only the surface a
// TS file here imports.

declare module '@exodus/stasis/audit-corrections' {
  // Is `rel` (relative to the module dir) evidence that `name@version`'s real
  // code is present? Manifests never are, nor verified stubs within their range.
  export function isEvidenceFile(name: string, version: string, rel: string, ecosystem?: string): boolean
}
