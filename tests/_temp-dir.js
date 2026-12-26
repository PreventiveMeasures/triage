import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// A directory of the test's own, removed as it ends.
export async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'triage-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}
