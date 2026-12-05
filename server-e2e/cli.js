#!/usr/bin/env node
// `triage-e2e-server` bin. Node won't strip types under node_modules, so the
// strip-types hook loads first and the server via dynamic import (a static one
// would load before the hook). As a non-entry module, index.ts doesn't auto-start.
import '../strip-types-loader.js'
const { HELP } = await import('./config.ts')
if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log(HELP)
} else {
  const { start } = await import('./index.ts')
  start()
}
