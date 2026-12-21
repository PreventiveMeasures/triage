import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { SEVERITIES } from '../risk/files/stamps.js'

const css = await readFile(new URL('../ui/managed/styles/repository-risk.css', import.meta.url), 'utf8')

// A chip, an advisory's link and its findings take their color from `--sev` (`risk-<severity>`).
test('each severity Risk tells, Info\'s too, has a color of its own', () => {
  for (const severity of [...SEVERITIES, 'info']) assert.match(css, new RegExp(`\\.risk-${severity}\\b[^{}]*\\{ --sev: var\\(--[a-z]+\\); \\}`, 'u'), severity)
})
