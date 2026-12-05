// Wire-field shape gates for `workspace-save`. The critical guarantee is "no
// newlines": canonicalSave newline-joins its fields, so without it
// `nonce = "A\nB"` + `ciphertext = "C"` would hash the same as
// `nonce = "A"` + `ciphertext = "B\nC"`.
//
// workspaceTag / signature / base: base64url without padding only (as
// clients emit them, and as objstore's TAG_RE requires), so one workspace
// can't be split across two encodings. nonce / ciphertext: base64 or
// base64url; they're opaque bytes with no identity bound to the encoding.
const TAG_SIG_BASE_RE = /^[\w-]+$/u
const NONCE_CIPHER_RE = /^[\w+/=-]+$/u
export const MAX_FIELD_LEN = 128
export const MAX_CIPHERTEXT_LEN = 2 * 1024 * 1024

export const validTagSigBase = (s: unknown, max: number): s is string => typeof s === 'string' && s.length > 0 && s.length <= max && TAG_SIG_BASE_RE.test(s)
export const validNonce = (s: unknown, max: number): s is string => typeof s === 'string' && s.length > 0 && s.length <= max && NONCE_CIPHER_RE.test(s)
// No size cap here: MAX_CIPHERTEXT_LEN is checked after the signature so
// unauthenticated probes can't learn it (`maxPayload` still bounds the frame).
export const validCiphertextShape = (s: unknown): s is string => typeof s === 'string' && s.length > 0 && NONCE_CIPHER_RE.test(s)
