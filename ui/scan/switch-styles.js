import { css } from 'lit'

// A label's switch: its check box, hidden under a track, or itself where a theme shows those (--switch-*).
export const SWITCH_STYLES = css`
  .switch { display: inline-flex; align-items: center; gap: .45rem; }
  .switch input { position: var(--switch-input-position, absolute); width: var(--switch-input-size, 1px); height: var(--switch-input-size, 1px); opacity: var(--switch-input-opacity, 0); margin: 0; accent-color: var(--accent); }
  .switch-track { display: var(--switch-track-display, block); position: relative; width: 2rem; height: 1.1rem; border-radius: var(--ui-radius, 999px); background: var(--surface-active); transition: background .12s; }
  .switch-track::after { content: ''; position: absolute; top: .15rem; left: .15rem; width: .8rem; height: .8rem; border-radius: 50%; background: var(--muted); transition: transform .12s, background .12s; }
  .switch input:checked + .switch-track { background: rgb(from var(--accent) r g b / .4); }
  .switch input:checked + .switch-track::after { transform: translateX(.9rem); background: var(--accent); }
  .switch input:focus-visible + .switch-track { outline: 2px solid var(--accent); outline-offset: 2px; }
`
