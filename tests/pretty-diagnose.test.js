// The script reaches into @preventive/compare for check steps it doesn't export, which can move between its modules.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const script = fileURLToPath(new URL('../scripts/pretty-diagnose.js', import.meta.url))
const diagnosed = text => spawnSync(process.execPath, [script, '--ext', 'jsx', '--text', text], { encoding: 'utf8' })

test('pretty-diagnose tells which check refuses a script, and where', () => {
  const { status, stdout, stderr } = diagnosed('const e = <p>  a </p>')
  assert.equal(status, 1, stderr)
  assert.doesNotMatch(stdout, /a check threw/u)
  assert.match(stdout, /✓ comments alike/u)
  assert.match(stdout, /✗ syntax trees alike .*\n.*first apart at program\.body\[0\]\.declarations\[0\]\.init\.children\[0\]/u)
})

test('pretty-diagnose holds an empty // to no check, as format() drops it', () => {
  const { stdout } = diagnosed('//\nconst e = <p>  a </p> // b\n')
  assert.match(stdout, /✓ text form alike/u)
  assert.match(stdout, /✓ comments alike, in order \(1\)/u)
})
