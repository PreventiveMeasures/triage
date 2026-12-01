// npm package names, versions and scopes as the managed npm viewer takes
// them, and the pnpm patches its reviews read, shared by its routes, the
// server and the Teams page.

// Upstream's rule (@preventive/upstream src/args.js): a scope, then a name
// starting with none of `.`, `_` and `-`, 214 characters in all.
const PACKAGE_NAME = /^(?=.{1,214}$)(?:@[\w.-]+\/[\w-]|[\dA-Za-z])[\w.-]*$/u
// An exact version or a dist-tag, as the registry resolves `/<name>/<spec>`.
const PACKAGE_SPEC = /^(?=.{1,256}$)[\dA-Za-z][\w.+-]*$/u
// npm's rule for a scope: lowercase, and not starting with `.` or `_`.
const SCOPE = /^@[\da-z~-][\w.~-]*$/u
export const MAX_TEAM_NPM_SCOPES = 100
// A pnpm patch's hash as a lockfile of pnpm 10 or later names it, by which
// its reviews read it: a sha256 in hex. One pnpm 9 names by an md5 is none.
const PATCH_HASH = /^[\da-f]{64}$/u

export function isNpmPackageName(value) {
  return typeof value === 'string' && PACKAGE_NAME.test(value)
}

export function isNpmPackageSpec(value) {
  return typeof value === 'string' && PACKAGE_SPEC.test(value)
}

export function isPatchHash(value) {
  return typeof value === 'string' && PATCH_HASH.test(value)
}

// A path as GitHub's contents take it, as a pnpm patch's file is read
// (server-managed/npm-patch.ts) and a file of the package it changes is
// named: names with no empty, `.` or `..` one among them, nor control
// characters or backslashes.
export function isPatchPath(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024 && !/[\p{Cc}\\]/u.test(value)
    && value.split('/').every(part => part !== '' && part !== '.' && part !== '..')
}

// `@scope` of a scoped name, lowercased as scopes are compared; null for an
// unscoped one.
export function npmPackageScope(name) {
  return name.startsWith('@') && name.includes('/') ? name.slice(0, name.indexOf('/')).toLowerCase() : null
}

// A scope as typed: `scope` or `@scope`, either case, surrounding space
// ignored. Null when it is not one npm could publish under.
export function normalizeNpmScope(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim().toLowerCase()
  const scope = trimmed.startsWith('@') ? trimmed : `@${trimmed}`
  return scope.length <= 214 && SCOPE.test(scope) ? scope : null
}

// The version a pull request's, default branch's or bundle's version wanting
// reviews is reviewed against, `{ name, version }`, null for its whole
// package: the one the host names (`review.reviewedBases`), else one it was,
// a patched one's the version it patches where it was that. Its rows count
// its lines against it (ui/view/npm-delta.js), and the server tells those
// counted already with it (http.ts teamDeltas).
export function reviewBase(pkg, review) {
  if (review?.reviewedBases) return pkg.base ?? null
  const was = pkg.patch && pkg.was?.includes(pkg.version) ? pkg.version : pkg.was?.find(prior => prior !== pkg.version)
  return was ? { name: pkg.name, version: was } : null
}
