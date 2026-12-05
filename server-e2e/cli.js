#!/usr/bin/env node
// Executable entry for the `triage-e2e-server` bin. Node refuses to strip
// types under node_modules, so register the strip-types hook first; the
// server must be a dynamic import, since a static one would load before the
// hook exists. As a non-entry module, index.ts doesn't auto-start.
import '../strip-types-loader.js'
const { HELP } = await import('./config.ts')
if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log(HELP)
} else {
  const { start } = await import('./index.ts')
  start()
}
