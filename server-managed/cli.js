#!/usr/bin/env node
// Node won't strip types under node_modules, so register the type-stripping hook
// first and load the server by dynamic import (a static one would load before the
// hook). Importing index.ts, not running it, keeps its `import.meta.main` start off.
import '../strip-types-loader.js'
const command = process.argv[2]
if (command === '--storage-encryption-status') {
  const { storageCommand } = await import('./storage-command.ts')
  await storageCommand(process.argv[3])
} else if (command) {
  throw new Error(`Unknown command: ${command}`)
} else {
  const { start } = await import('./index.ts')
  await start()
}
