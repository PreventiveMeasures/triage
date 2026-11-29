// Type declarations for `common/stasis-tgz.js`, for its `.ts` callers
// without `allowJs`.
export const MAX_STASIS_TGZ_BYTES: number
// An @exodus/stasis-core Bundle, which stasis-core ships no types for.
export function readStasisTgz(bytes: Uint8Array, options?: { limit?: number }): Promise<{ bundle: unknown; size: number }>
export function parseStasisTgz(bytes: Uint8Array, options?: { limit?: number }): Promise<unknown>
