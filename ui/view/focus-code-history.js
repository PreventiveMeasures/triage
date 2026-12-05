// The focus view's Code panel history as pure stack algebra, readable during
// render(). A position is `{ integrity, file, range }`; entry 0 is the base,
// the finding's own file, and an empty stack means nothing was followed.

export function samePos(a, b) {
  return Boolean(a) && Boolean(b)
    && a.integrity === b.integrity
    && a.file === b.file
    && (a.range?.start ?? null) === (b.range?.start ?? null)
    && (a.range?.end ?? null) === (b.range?.end ?? null)
}

const NONE = []

// A stack not based on the finding's file is another finding's (a tab switch
// moves the file without clearing it): ignored, not repaired, as a render
// can't write; the next move rewrites it.
export function historyFor(stack, at, base) {
  if (!base) return null
  if (!Array.isArray(stack) || stack.length === 0 || !samePos(stack[0], base)) {
    return { stack: NONE, at: 0, pos: base }
  }
  const clamped = Math.min(Math.max(at, 0), stack.length - 1)
  return { stack, at: clamped, pos: stack[clamped] }
}

// Null where the panel shows `pos` already (most reports' first evidence row
// restates the finding); else forward entries dropped, the base seeded first.
//   [base … here … dropped]  →  [base … here … pos]
export function pushed({ stack, at, base }, pos) {
  const current = stack.length > 0 ? stack[at] : base
  if (samePos(current, pos)) return null
  const kept = stack.length > 0 ? stack.slice(0, at + 1) : [base]
  return { stack: [...kept, pos], at: kept.length }
}

// Back (-1) / forward (+1), clamped, never wrapped.
export function stepped(stack, at, direction) {
  if (!Array.isArray(stack) || stack.length === 0) return 0
  return Math.min(Math.max(at + direction, 0), stack.length - 1)
}
