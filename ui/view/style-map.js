// `styleMap` under `style-src 'self'`: Lit's sets the first styles as a `style`
// attribute string, which the CSP refuses; this one always writes through the
// CSSOM. Null removes a property; a value ending in `!important` sets it so.
import { noChange } from 'lit'
import { Directive, PartType, directive } from 'lit/directive.js'

const IMPORTANT = '!important'

class CSSOMStyleMap extends Directive {
  constructor(partInfo) {
    super(partInfo)
    // Nothing beside it in the attribute, not even the `/` of a `/>` it
    // runs into unquoted, which would be set as the attribute's text.
    if (partInfo.type !== PartType.ATTRIBUTE || partInfo.name !== 'style' || partInfo.strings?.length > 2 || partInfo.strings?.some(text => text !== '')) {
      throw new Error('`styleMap` must be the whole of a `style` attribute.')
    }
    this.shown = new Set()
  }

  render() {
    return noChange
  }

  update(part, [styles]) {
    const { style } = part.element
    for (const name of this.shown) {
      if (styles[name] != null) continue
      this.shown.delete(name)
      if (name.includes('-')) style.removeProperty(name)
      else style[name] = null
    }
    for (const [name, value] of Object.entries(styles)) {
      if (value == null) continue
      this.shown.add(name)
      const important = typeof value === 'string' && value.endsWith(IMPORTANT)
      if (name.includes('-') || important) style.setProperty(name, important ? value.slice(0, -IMPORTANT.length) : value, important ? 'important' : '')
      else style[name] = value
    }
    return noChange
  }
}

export const styleMap = directive(CSSOMStyleMap)
