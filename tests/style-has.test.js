// A `:has()` on an element that holds the whole page, in a selector going on to
// a descendant, restyles all of it as any node comes or goes: some 400 ms for a
// tooltip over a few thousand rows. One for what stands right under it is spared.
import assert from 'node:assert/strict'
import { globSync, readFileSync } from 'node:fs'
import { test } from 'node:test'

const SPARED = ':has(> body.theme-w95)'
const HAS = /:has\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)/gu
const PAGE_HAS = /(?:^|[\s>+~])(?:html|body|main|:root|#main-content)(?![\w-])[^\s>+~]*:has\b[^\s>+~]*[\s>+~]+[^\s>+~]/u

// Each rule's selectors, nested ones whole, what is in their parentheses left out.
function selectors(css) {
  let plain = css.replaceAll(/\/\*[^]*?\*\//gu, '').replaceAll(HAS, has => has === SPARED ? '' : ':has')
  while (/\([^()]*\)/u.test(plain)) plain = plain.replaceAll(/\([^()]*\)/gu, '')
  const found = [], within = [[]]
  for (const [, text, mark] of plain.matchAll(/([^{};]*)([{};])/gu)) {
    if (mark === '}') within.pop()
    if (mark !== '{') continue
    const parents = within.at(-1)
    const own = text.trim().startsWith('@') ? parents : text.split(',').map(one => one.trim())
      .flatMap(one => parents.length === 0 ? [one] : parents.map(parent => one.includes('&') ? one.replaceAll('&', parent) : `${parent} ${one}`))
    within.push(own)
    found.push(...own)
  }
  return found
}
const offending = css => selectors(css).filter(selector => PAGE_HAS.test(selector))

test('no style restyles the whole page as a node of it comes or goes', () => {
  assert.deepEqual(offending(`body:has(.a, .b:not(.c)) x-y { top: 0 } @media print { main { &:has(.a) { & > .b { top: 0 } } } }
    :root:has(> body.theme-w95) .a { top: 0 } body:has(.a) { top: 0 } .main:has(.a) .b { top: 0 } x-y:has(~ main .a) { top: 0 }`),
  ['body:has x-y', 'main:has > .b'])
  for (const path of globSync('ui/**/*.css')) assert.deepEqual(offending(readFileSync(path, 'utf8')), [], path)
})
