// Lit templates as tests read them.
import { guard } from 'lit/directives/guard.js'
import { keyed } from 'lit/directives/keyed.js'
import { live } from 'lit/directives/live.js'
import { repeat } from 'lit/directives/repeat.js'
import { styleMap } from '../ui/view/style-map.js'

// `styleMap`'s and `guard`'s directives, to know their results by.
const STYLE_MAP = styleMap({})['_$litDirective$']
const GUARD = guard([], () => null)['_$litDirective$']
const LIVE = live(null)['_$litDirective$']
const KEYED = keyed(null, null)['_$litDirective$']
const REPEAT = repeat([], () => null)['_$litDirective$']

// What a `keyed` draws, its key aside; null for any other value.
export const keyedValue = value => value?.['_$litDirective$'] === KEYED ? value.values[1] : null

// Whether a value is a `guard`'s result, and what it draws: its function's.
export const isGuard = value => value?.['_$litDirective$'] === GUARD
export const guarded = value => value.values[1]()

// What a template binds `live` at `name` (`.checked`), as a control's must be
// for a render to put back what the user changed; undefined where it doesn't.
export function liveAt(template, name) {
  const value = template.values[template.strings.findIndex(part => part.endsWith(`${name}=`))]
  return value?.['_$litDirective$'] === LIVE ? value.values[0] : undefined
}

// The items `repeat` draws, each through its template: a directive's result
// of an iterable and a template (after a key, where given); null for any
// other, a `guard`'s too.
function repeated(value) {
  const [items, key, template = key] = value?.['_$litDirective$'] && !isGuard(value) ? value.values : []
  return items && typeof items !== 'string' && typeof items[Symbol.iterator] === 'function' && typeof template === 'function'
    ? [...items].map((item, i) => template(item, i)) : null
}

// What `repeat` tells its items apart by; null for any other value, and one
// that tells them apart by their place alone.
export const repeatKeys = value => value?.['_$litDirective$'] === REPEAT && value.values.length === 3 ? [...value.values[0]].map(value.values[1]) : null

// A template's text, its values spelled out in place: arrays joined, and
// `repeat`'s items, a `guard`'s, a `keyed`'s; a `styleMap`'s declarations as `name: value; …`;
// `nothing` and other symbols, null and undefined as none, anything else
// as String() gives it.
export const templateText = value => Array.isArray(value) ? value.map(templateText).join('')
  : value?.strings ? value.strings.map((part, i) => part + templateText(value.values[i])).join('')
  : value?.['_$litDirective$'] === STYLE_MAP ? Object.entries(value.values[0]).filter(([, set]) => set != null && set !== '').map(([name, set]) => `${name}: ${set}`).join('; ')
  : isGuard(value) ? templateText(guarded(value))
  : keyedValue(value) ? templateText(keyedValue(value))
  : value?.['_$litDirective$'] === LIVE ? templateText(value.values[0])
  : repeated(value) ? templateText(repeated(value))
  : typeof value === 'symbol' ? '' : String(value ?? '')

// The keys of every `repeat` a value draws, one after another.
export const drawnKeys = value => templates(value).flatMap(template => template.values).flatMap(drawn => repeatKeys(drawn) ?? [])

// Every template in a value, depth first: those it holds in arrays and
// values too, and a `guard`, `keyed` or `repeat` draws.
export function templates(value) {
  if (Array.isArray(value)) return value.flatMap(templates)
  if (isGuard(value)) return templates(guarded(value))
  if (keyedValue(value)) return templates(keyedValue(value))
  if (repeated(value)) return templates(repeated(value))
  return value?.strings ? [value, ...value.values.flatMap(templates)] : []
}
