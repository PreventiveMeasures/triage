// The `unsupported` gaps whose message the command line discarded (`2>/dev/null`),
// which would leave the run looking like one that found nothing. Substring match:
// streams carry a trailing newline, and shell-level gaps an `error: ` prefix.
export function silencedGaps({ stdout, stderr, unsupported }) {
  return unsupported
    .filter((gap) => !stderr.includes(gap.message) && !stdout.includes(gap.message))
    .map((gap) => gap.message)
}
