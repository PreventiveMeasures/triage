import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isNpmTokenName, npmTokenFor } from '../common/npm-token.js'

test('a scoped package takes its scope\'s own token, else the general ones in upstream\'s order', () => {
  const general = { PREVENTIVE_MEASURES_NPM_TOKEN: 'pm', STASIS_NPM_TOKEN: 'stasis', NPM_TOKEN: 'plain' }
  assert.equal(npmTokenFor('@acme-corp/x', { ...general, ACME_CORP_NPM_TOKEN: 'acme', NPM_TOKEN_ACME_CORP: 'acme-later' }), 'acme')
  assert.equal(npmTokenFor('@acme.corp/x', { ...general, NPM_TOKEN_ACME_CORP: 'acme-later' }), 'acme-later', '`.` read as `_`')
  assert.equal(npmTokenFor('@acme-corp/x', { ...general, ACME_CORP_NPM_TOKEN: '' }), 'pm', 'an empty one is none')
  assert.equal(npmTokenFor('@acme-corp/x', general), 'pm')
  assert.equal(npmTokenFor('@acme-corp/x', { STASIS_NPM_TOKEN: 'stasis', NPM_TOKEN: 'plain' }), 'stasis')
  assert.equal(npmTokenFor('@acme-corp/x', { NPM_TOKEN: 'plain' }), 'plain')
  assert.equal(npmTokenFor('@acme-corp/x', {}), null)
  assert.equal(npmTokenFor('unscoped', { ...general, UNSCOPED_NPM_TOKEN: 'own' }), 'pm', 'no scope, no scope token')
})

test('STASIS_NPM_TOKEN and PREVENTIVE_MEASURES_NPM_TOKEN are never a scope\'s own: PREVENTIVE_MEASURES_NPM_TOKEN comes first for every package', () => {
  const env = { PREVENTIVE_MEASURES_NPM_TOKEN: 'pm', STASIS_NPM_TOKEN: 'stasis', NPM_TOKEN_STASIS: 'stasis-own' }
  assert.equal(npmTokenFor('@stasis/x', env), 'stasis-own')
  assert.equal(npmTokenFor('@stasis/x', { PREVENTIVE_MEASURES_NPM_TOKEN: 'pm', STASIS_NPM_TOKEN: 'stasis' }), 'pm')
  assert.equal(npmTokenFor('@preventive-measures/x', { STASIS_NPM_TOKEN: 'stasis', PREVENTIVE_MEASURES_NPM_TOKEN: 'pm' }), 'pm')
})

test('npm token names: NPM_TOKEN, *_NPM_TOKEN and NPM_TOKEN_*, uppercase', () => {
  for (const name of ['NPM_TOKEN', 'ACME_CORP_NPM_TOKEN', 'NPM_TOKEN_ACME_CORP', 'PREVENTIVE_MEASURES_NPM_TOKEN', 'STASIS_NPM_TOKEN', 'A1_NPM_TOKEN']) {
    assert.equal(isNpmTokenName(name), true, name)
  }
  for (const name of ['acme_npm_token', 'npm_token_acme', 'NPM_TOKENS', 'MY_NPM_TOKENS', 'A_NPM_TOKEN_B', 'NPM_TOKEN_', '_NPM_TOKEN', 'GITHUB_TOKEN', 'NPM-TOKEN']) {
    assert.equal(isNpmTokenName(name), false, name)
  }
})
