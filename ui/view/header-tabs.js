import { html, nothing } from 'lit'

// A `role="tablist"` header strip (dialogs/dialog-tabs.css): arrows walk it,
// wrapping, with selection following focus. Tab ids are `${prefix}-tab-${id}`,
// panels `${prefix}-panel-${id}`; `disabled` locks the tabs not open.
export function dialogTabs({ tabs, current, prefix, select, disabled = false }) {
  const onKeydown = (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
    e.preventDefault()
    const at = tabs.findIndex((t) => t.id === current)
    const step = e.key === 'ArrowRight' ? 1 : -1
    const next = tabs[(at + step + tabs.length) % tabs.length]
    if (!next || next.id === current) return
    const list = e.currentTarget
    select(next.id)
    // The host re-renders on `select`: wait a frame for the roving tabindex.
    requestAnimationFrame(() => list.querySelector(`#${prefix}-tab-${next.id}`)?.focus())
  }
  return html`
    <div class="dlg-tabs" role="tablist" @keydown=${onKeydown}>
      ${tabs.map((t) => html`<button
        type="button"
        role="tab"
        class="dlg-tab"
        id=${`${prefix}-tab-${t.id}`}
        aria-controls=${`${prefix}-panel-${t.id}`}
        aria-selected=${String(current === t.id)}
        tabindex=${current === t.id ? 0 : -1}
        ?disabled=${disabled && current !== t.id}
        @click=${() => select(t.id)}
      >${t.icon ?? nothing}${t.label}</button>`)}
    </div>
  `
}

// The open tab's panel, `current` its id.
export const tabPanel = (prefix, current, content, className = nothing) =>
  html`<div class=${className} role="tabpanel" id=${`${prefix}-panel-${current}`} aria-labelledby=${`${prefix}-tab-${current}`}>${content}</div>`
