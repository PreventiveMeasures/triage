// A finding's confidence as its card and its table row show it.
import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import './_polyfills.js'
import { templateText } from './_lit.js'

mock.module('../ui/view/render.js', { namedExports: { render() {} } })
mock.module('../ui/view/dom.js', { namedExports: { report: null } })
const { state } = await import('../client/state.ts')
const { findingCardInnerTemplate, tableRowInnerTemplate } = await import('../ui/view/render-finding.js')

const finding = extra => ({ id: 'f1', file: 'src/a.js', line: 1, severity: 'high', description: 'Something', ...extra })

test('a card and a row show the score a finding has, and none for one absent or written out as null', () => {
  for (const viewMode of ['cards', 'table']) {
    state.viewMode = viewMode
    for (const draw of [findingCardInnerTemplate, tableRowInnerTemplate]) {
      const text = extra => templateText(draw([finding(extra)]))
      assert.match(text({ confidence: 7 }), /7(?:<\/strong>|<small>)\/10/u)
      assert.match(text({ confidence: 0 }), /0(?:<\/strong>|<small>)\/10/u)
      for (const unscored of [{}, { confidence: null }]) assert.doesNotMatch(text(unscored), /\/10|Confidence/u)
    }
  }
})
