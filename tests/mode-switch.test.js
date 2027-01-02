import assert from 'node:assert/strict'
import { test } from 'node:test'
import './_polyfills.js'
import '../ui/view/mode-switch.js'
import { liveAt } from './_lit.js'

test('a switch\'s checkbox, which a click ticks by itself, is drawn again as the owner has it', t => {
  const control = new (customElements.get('mode-switch'))()
  assert.equal(liveAt(control.render(), '.checked'), false)
  control.checked = true
  assert.equal(liveAt(control.render(), '.checked'), true)
  const drawn = t.mock.method(control, 'requestUpdate', () => {})
  const click = tagName => {
    let stopped = false
    control._checkboxClick({ target: { tagName }, stopPropagation: () => { stopped = true } })
    return { stopped, drawn: drawn.mock.callCount() }
  }
  assert.deepEqual(click('SPAN'), { stopped: true, drawn: 0 }, 'its label\'s, which clicks the box in turn')
  assert.deepEqual(click('INPUT'), { stopped: false, drawn: 1 }, 'even where the owner then changes nothing')
})
