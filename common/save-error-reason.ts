// `workspace-save-error` reasons, shared by server and client so a change to
// the closed set is a compile error rather than a silent `'rejected'` coercion.
// Wire: { type: 'workspace-save-error', workspaceTag, base: string | null, reason }
//   too-large  — ciphertext exceeded MAX_CIPHERTEXT_LEN; retry won't help.
//   busy       — per-socket inflight cap dropped the save; the client retries on
//                a timer, or an idle client would strand its last edit.
//   stale-base — a concurrent commit advanced the head. The preceding
//                `workspace-state` catch-up normally clears `pending` first; if
//                not, the client resets once per cycle (`staleResetAttempted`).

export type SaveErrorReason = 'too-large' | 'busy' | 'stale-base'

// Recoverable backpressure rather than hard rejections; `'stale-base'` is
// deliberately absent (see above).
export const RECOVERABLE_SAVE_ERROR_REASONS: ReadonlySet<SaveErrorReason> = new Set<SaveErrorReason>([
  'busy',
])

// Every typed reason the server is allowed to emit.
export const SAVE_ERROR_REASONS: ReadonlySet<SaveErrorReason> = new Set<SaveErrorReason>([
  'too-large',
  'busy',
  'stale-base',
])
