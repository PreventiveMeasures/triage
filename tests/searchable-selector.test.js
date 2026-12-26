// The pickers' shared menu (ui/view/searchable-selector.js): the one option
// Tab reaches from the search field, as the arrow keys and filtering leave it.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import './_polyfills.js'
import { PartType } from 'lit/directive.js'
import { noChange } from 'lit'
import { templates } from './_lit.js'
import '../ui/view/workspace-selector.js'

const Selector = customElements.get('workspace-selector')

// The menu open, `count` options one under another, their tab stops as first rendered.
function opened(count) {
  const root = { activeElement: null, querySelector: () => input, querySelectorAll: () => options }
  const focusable = more => Object.assign({ focus() { root.activeElement = this } }, more)
  const input = focusable({})
  const options = Array.from({ length: count }, (_, at) => focusable({ tabIndex: at === 0 ? 0 : -1, getBoundingClientRect: () => ({ top: at * 20 }) }))
  const view = Object.assign(new Selector(), { options: options.map((_, at) => ({ value: `${at}`, label: `Team ${at}` })) })
  Object.defineProperty(view, 'renderRoot', { value: root })
  input.focus()
  const press = key => {
    view._keyDown({ key, stopPropagation() {}, preventDefault() {} })
    return [root.activeElement === input ? 'search' : options.indexOf(root.activeElement), options.map(option => option.tabIndex)]
  }
  return { view, press }
}

test('one option stays the list\'s stop for Tab as the arrow keys go back up to the search field', () => {
  const { press } = opened(3)
  assert.deepEqual(press('ArrowUp'), ['search', [0, -1, -1]])
  assert.deepEqual(press('ArrowDown'), [0, [0, -1, -1]])
  assert.deepEqual(press('ArrowDown'), [1, [-1, 0, -1]])
  assert.deepEqual(press('ArrowUp'), [0, [0, -1, -1]])
  assert.deepEqual(press('ArrowUp'), ['search', [0, -1, -1]])
})

test('an option the arrow keys took the stop from is given it again where the list as filtered starts with it', () => {
  const { view } = opened(3)
  view._query = 'team 0'
  const option = templates(view.render()).find(template => template.strings[0].includes('class="option"'))
  const bound = option.values[option.strings.findIndex(part => part.endsWith(' tabindex='))]
  const Directive = bound['_$litDirective$']
  const part = { type: PartType.ATTRIBUTE, name: 'tabindex', element: { getAttribute: () => '-1' } }
  assert.equal(Directive && new Directive(part).update(part, bound.values), 0)
  part.element.getAttribute = () => '0'
  assert.equal(new Directive(part).update(part, bound.values), noChange)
})
