// npm tokens as @preventive/upstream names them, a scope's own ACME_CORP_NPM_TOKEN
// or NPM_TOKEN_ACME_CORP for @acme-corp/x among them.
const TOKEN_NAME = /^(?:NPM_TOKEN(?:_[A-Z\d_]+)?|[A-Z\d_]+_NPM_TOKEN)$/u
// Read for every package, after a scope's own, and never as one.
const GENERAL = ['PREVENTIVE_MEASURES_NPM_TOKEN', 'STASIS_NPM_TOKEN', 'NPM_TOKEN']

export const isNpmTokenName = name => TOKEN_NAME.test(name)

// The token npm is asked about `name` with, as upstream picks it (not exported there).
export function npmTokenFor(name, env = globalThis.process?.env ?? {}) {
  const scope = /^@([^/]+)\//u.exec(name)?.[1].toUpperCase().replaceAll(/[.-]/gu, '_')
  const own = scope === undefined ? [] : [`${scope}_NPM_TOKEN`, `NPM_TOKEN_${scope}`].filter(key => !GENERAL.includes(key))
  return [...own, ...GENERAL].map(key => env[key]).find(Boolean) ?? null
}
