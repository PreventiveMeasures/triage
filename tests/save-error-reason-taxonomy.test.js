// The `workspace-save-error` reasons: those the server sends are all declared,
// and the client retries only those a retry helps.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { RECOVERABLE_SAVE_ERROR_REASONS, SAVE_ERROR_REASONS } from '../common/save-error-reason.ts'

describe('workspace-save-error.reason taxonomy', () => {
  it('every server-emitted reason literal is a declared SAVE_ERROR_REASONS member', () => {
    const src = ['app', 'sync-handlers', 'ws-server']
      .map((name) => readFileSync(new URL(`../server-e2e/${name}.ts`, import.meta.url), 'utf8')).join('\n')
    // The last argument of each call, whose others can span lines and hold
    // parentheses. Without the lookbehind a match starts at the function's
    // definition and runs on through its first call, missing that.
    const emitted = [...src.matchAll(/(?<!function\s)sendSaveError\(\s*[\s\S]+?,\s*'([\w-]+)'\s*,?\s*\)/gu)].map((m) => m[1])
    assert.ok(emitted.length >= 3, `expected at least 3 sendSaveError call sites, got ${emitted.length}`)
    for (const reason of emitted) {
      assert.ok(SAVE_ERROR_REASONS.has(reason), `server emits reason '${reason}' which is NOT declared in common/save-error-reason.ts SAVE_ERROR_REASONS — taxonomy drift`)
    }
    for (const reason of ['too-large', 'busy', 'stale-base']) {
      assert.ok(emitted.includes(reason), `expected canonical reason '${reason}' to appear in server emit sites — removed from protocol?`)
    }
  })

  it('RECOVERABLE_SAVE_ERROR_REASONS ⊆ SAVE_ERROR_REASONS', () => {
    for (const reason of RECOVERABLE_SAVE_ERROR_REASONS) {
      assert.ok(SAVE_ERROR_REASONS.has(reason), `recoverable reason '${reason}' missing from full taxonomy`)
    }
  })

  for (const [name, reason, recoverable, why] of [
    ["`'too-large'` is in the taxonomy and is NOT recoverable", 'too-large', false, 'the payload won\'t shrink on retry'],
    ["`'busy'` is recoverable", 'busy', true, 'transient backpressure'],
    ["`'stale-base'` is in the taxonomy and is NOT recoverable (deliberate — wire-order clears pending first)", 'stale-base', false,
      'the catch-up sent before it clears `session.pending`, and handleSaveError returns early'],
  ]) {
    it(name, () => {
      assert.ok(SAVE_ERROR_REASONS.has(reason))
      assert.equal(RECOVERABLE_SAVE_ERROR_REASONS.has(reason), recoverable, why)
    })
  }
})
