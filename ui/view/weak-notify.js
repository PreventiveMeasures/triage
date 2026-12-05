// A view's callback held weakly, so a cache kept past the view doesn't keep the
// view alive. One wrapper per callback, so a Set of them tells each once.
const wrappers = new WeakMap()
export function weakNotify(notify) {
  if (typeof notify !== 'function' || typeof WeakRef !== 'function') return notify ?? null
  let wrapper = wrappers.get(notify)
  if (!wrapper) {
    const held = new WeakRef(notify)
    wrapper = () => held.deref()?.()
    wrappers.set(notify, wrapper)
  }
  return wrapper
}
