// A peer's changeset can't reach a prototype. JSON.parse makes `__proto__` a key like any other, but assigning it on a
// plain object would set the prototype, and every id looked up in the state from then on would find what the peer put
// there. `applyChangeset` builds its result without one.

import './_polyfills.js'
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

const { applyChangeset } = await import('../client/sync/triage-sync.ts')

describe('triage-sync — applyChangeset prototype-pollution defense', () => {
  it('a `__proto__` key in the changeset becomes an inert own property, not a prototype mutation', () => {
    const changeset = JSON.parse('{"__proto__": {"hijacked": "gotcha"}}')
    const out = applyChangeset({ realId: { color: 'red' } }, changeset)
    assert.equal(out.hijacked, undefined)
    assert.deepEqual(Object.getOwnPropertyDescriptor(out, '__proto__')?.value, { hijacked: 'gotcha' })
  })

  it('`out` returned by applyChangeset is null-prototyped (no setter on chain)', () => {
    const out = applyChangeset({ existing: { color: 'blue' } }, {})
    assert.equal(Object.getPrototypeOf(out), null)
    assert.deepEqual(out.existing, { color: 'blue' })
  })

  it('a `constructor` key in the changeset is also stored inertly', () => {
    const out = applyChangeset({}, JSON.parse('{"constructor": {"prototype": {"x": 1}}}'))
    assert.deepEqual(out.constructor, { prototype: { x: 1 } })
    assert.equal({}.x, undefined)
  })

  it('legitimate id-keyed entries still apply (functional regression check)', () => {
    const out = applyChangeset({ a: { color: 'red' }, b: { color: 'blue' } }, { a: { color: 'green' }, c: { color: 'gray' } })
    assert.deepEqual({ ...out }, { a: { color: 'green' }, b: { color: 'blue' }, c: { color: 'gray' } })
  })

  it('null entries delete from out (functional regression check)', () => {
    const out = applyChangeset({ a: { color: 'red' }, b: { color: 'blue' } }, { a: null })
    assert.deepEqual({ ...out }, { b: { color: 'blue' } })
  })
})
