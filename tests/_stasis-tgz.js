// .stasis.tgz fixtures as Stasis writes them: its own writer (src/parse.js
// writeStasisTgz, which its package exports none of), read by its path, so
// that what Triage reads is what Stasis writes.
import { Bundle } from '@exodus/stasis-core/bundle'

const { readStasisTgz: stasisReads, writeStasisTgz } = await import(new URL('../node_modules/@exodus/stasis/src/parse.js', import.meta.url).href)

export const stasisTgz = bundle => writeStasisTgz(bundle)
// The Bundle Stasis reads of `bytes`, as `name`.
export const stasisRead = (bytes, name = 'bundle.stasis.tgz') => stasisReads(bytes, name).artifact

const REPO = { github: 'org/repo', commit: 'a'.repeat(40), directory: 'app' }

// A bundle with an entry, a dependency, a binary resource, an executable and
// the repository it was built of.
export const sampleBundle = (repo = REPO) => new Bundle({
  entries: new Set(['src/main.js']), executable: new Set(['bin.js']),
  modules: new Map([
    ['.', { name: 'app', version: '1.0.0', files: { 'src/main.js': 'import dep from "dep"\nexport default dep\n', 'bin.js': '#!/usr/bin/env node\n', 'icon.png': 'AP8=' } }],
    ['node_modules/dep', { name: 'dep', version: '2.0.0', files: { 'index.js': 'export default 2\n' } }],
  ]),
  formats: new Map([['src/main.js', 'module'], ['icon.png', 'resource:base64']]),
  imports: new Map([['node,import', new Map([['src/main.js', new Map([['dep', 'node_modules/dep/index.js']])]])]]),
  repo,
})
