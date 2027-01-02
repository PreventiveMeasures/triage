// Shape gates for `workspace-save` fields. Critically, no newlines: canonicalSave
// newline-joins its fields, so `nonce "A\nB"` + `ciphertext "C"` would otherwise
// sign the same as `nonce "A"` + `ciphertext "B\nC"`.

// Tag / signature / base: unpadded base64url only (as clients emit and objstore's
// TAG_RE requires), so one workspace can't be split across two encodings. Nonce /
// ciphertext are opaque bytes with no identity, so base64 or base64url.
const TAG_SIG_BASE_RE = /^[\w-]+$/u
const NONCE_CIPHER_RE = /^[\w+/=-]+$/u
export const MAX_FIELD_LEN = 128
export { MAX_CIPHERTEXT_LEN } from '../common/save-error-reason.ts'

export const validTagSigBase = (s: unknown, max: number): s is string => typeof s === 'string' && s.length > 0 && s.length <= max && TAG_SIG_BASE_RE.test(s)
export const validNonce = (s: unknown, max: number): s is string => typeof s === 'string' && s.length > 0 && s.length <= max && NONCE_CIPHER_RE.test(s)
// No size cap here: MAX_CIPHERTEXT_LEN is checked after the signature so
// unauthenticated probes can't learn it (`maxPayload` still bounds the frame).
export const validCiphertextShape = (s: unknown): s is string => typeof s === 'string' && s.length > 0 && NONCE_CIPHER_RE.test(s)
