import { html } from 'lit'

// A dependency's flags from risk/npm/dependencies.js as tags, each saying why in its tooltip.
export const npmDependencyFlagTags = (flags = []) => flags.map(({ check, label, tooltip }) => html`<span class=${`npm-dependency-flag is-${check}`} data-tooltip=${tooltip}>${label}</span>`)
