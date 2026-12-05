// Strips TypeScript with Node's own eraser so this package's `.ts` runs once
// installed: Node refuses to strip under node_modules, and a load hook that
// reads the source itself (not via nextLoad) isn't bound by that rule.
//   node --import @preventive/triage/strip-types-loader <entry>
//
// Strip mode blanks each erased unit in place, so stack traces stay exact.

import { isUtf8 } from 'node:buffer'
import { readFileSync } from 'node:fs'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { fileURLToPath } from 'node:url'

// `.ts` / `.mts` -> ESM, `.cts` -> CommonJS.
const TS_RE = /\.(?<kind>[cm])?ts$/u

// Defence in depth for `erasableSyntaxOnly`: each output unit is unchanged,
// a semicolon (swc's ASI guard, swc-project/swc#9331) or a blank, which older
// amaro writes as a same-byte-length space (U+2014 -> U+2002), so `\s`.
const WHITESPACE = /\s/u

function assertOnlyErased(url, source, stripped) {
  if (source.length !== stripped.length) {
    throw new Error(`strip-types-loader: ${url} changed length ${source.length} -> ${stripped.length}; not a pure type erasure`)
  }
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i]
    if (ch === source[i] || ch === ';' || WHITESPACE.test(ch)) continue
    throw new Error(`strip-types-loader: ${url} char ${i} changed ${JSON.stringify(source[i])} -> ${JSON.stringify(ch)}; not a pure type erasure`)
  }
}

registerHooks({
  load(url, context, nextLoad) {
    const match = TS_RE.exec(new URL(url).pathname)
    if (!match) return nextLoad(url, context)
    const bytes = readFileSync(fileURLToPath(url))
    // A lossy decode would run U+FFFD garbage and defeat the unit-by-unit check.
    if (!isUtf8(bytes)) throw new Error(`strip-types-loader: ${url} is not valid UTF-8`)
    // Stripping drops a byte order mark, which would read as a unit erased.
    const decoded = bytes.toString('utf8')
    const raw = decoded.startsWith('\uFEFF') ? decoded.slice(1) : decoded
    const stripped = stripTypeScriptTypes(raw, { mode: 'strip' })
    assertOnlyErased(url, raw, stripped)
    return { format: match.groups.kind === 'c' ? 'commonjs' : 'module', source: stripped, shortCircuit: true }
  },
})
