#!/usr/bin/env node
// Node won't strip types under node_modules, so register the type-stripping hook
// first and load the server by dynamic import (a static one would load before the
// hook). Importing index.ts, not running it, keeps its `import.meta.main` start off.
import '../strip-types-loader.js'
const command = process.argv[2]
if (command === '--storage-encryption-status') {
  const { storageCommand } = await import('./storage-command.ts')
  await storageCommand(process.argv[3])
} else if (command === '--help' || command === '-h') {
  console.log(`Usage: triage-managed-server [--storage-encryption-status <managed|managed-e2e|e2e-managed>]
Starts the managed server, or tells how far its storage is encrypted.
Requires GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET and OAUTH_CALLBACK_URL.
Storage: SQLite at MANAGED_DB_PATH, or the Neon DB at DATABASE_URL or
MANAGED_DATABASE_URL, which also needs BLOB_READ_WRITE_TOKEN.`)
} else if (command) {
  throw new Error(`Unknown command: ${command}`)
} else {
  const { start } = await import('./index.ts')
  await start()
}
