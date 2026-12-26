// `workspace-save-error` reasons (`{ type, workspaceTag, base, reason }`), shared
// by server and client so a change to the closed set is a compile error rather
// than a silent `'rejected'` coercion.

// In base64 characters. The client checks it too: a frame past the server's own
// limit closes the socket before any reason is sent.
export const MAX_CIPHERTEXT_LEN = 2 * 1024 * 1024

// too-large: ciphertext over MAX_CIPHERTEXT_LEN, retry won't help. busy: the
// per-socket inflight cap dropped it, or the server failed handling it (its
// database, say). stale-base: a concurrent commit moved the head.
export type SaveErrorReason = 'too-large' | 'busy' | 'stale-base'

// Retried on a timer, or an idle client would strand its last edit. Not
// `'stale-base'`: its catch-up normally clears `pending`, else the client
// resets once per cycle (`staleResetAttempted`).
export const RECOVERABLE_SAVE_ERROR_REASONS: ReadonlySet<SaveErrorReason> = new Set<SaveErrorReason>([
  'busy',
])

// Every typed reason the server is allowed to emit.
export const SAVE_ERROR_REASONS: ReadonlySet<SaveErrorReason> = new Set<SaveErrorReason>([
  'too-large',
  'busy',
  'stale-base',
])
