// What risk reads of npm's version document (server-managed/npm-packages.ts
// npmManifest), and whether a package's scope is a known one.
import publishers from '@preventive/publishers/npm.js'
import scopes from '@preventive/publishers/npm-scopes.js'
import { INSTALL_SCRIPTS } from './install-scripts.js'

const NPM_ACCOUNT = /^[\w.-]{1,214}$/u
// npm's address for a CI it trusts to publish, whose name may be one an
// account could have (`CircleCI`).
const TRUSTED_EMAIL = 'npm-oidc-no-reply@github.com'
// Accounts with standing on one of npm's most downloaded packages.
const KNOWN_PUBLISHERS = new Set(publishers.map(name => name.toLowerCase()))
// The most downloaded packages' scopes, and known publishers' own: accounts
// and organizations share one namespace, so `@name` is account `name`'s.
const KNOWN_SCOPES = new Set(scopes)
const PUBLISHER_SCOPES = new Map(publishers.map(name => [`@${name.toLowerCase()}`, name]))

// `{ scope }` (`@babel`), `{ scope, account }` (`@sindresorhus`), or null.
export function npmKnownScope(name) {
  const scope = name.startsWith('@') ? name.slice(0, name.indexOf('/')) : null
  if (!scope) return null
  if (KNOWN_SCOPES.has(scope)) return { scope }
  const account = PUBLISHER_SCOPES.get(scope)
  return account ? { scope, account } : null
}
const plainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const stringRecord = value => plainObject(value) ? Object.fromEntries(Object.entries(value).filter(([, item]) => typeof item === 'string')) : undefined

// A package.json person: `{ name }` or `Name <email> (url)`.
function personName(value) {
  const text = part => typeof part === 'string' && part.trim() !== '' ? part.trim() : null
  if (plainObject(value)) return text(value.name)
  return typeof value === 'string' ? text(/^([^<(]*)/u.exec(value)?.[1]) : null
}

// Each field only where the document has it.
export function npmVersionManifest(json) {
  const pick = {}
  if (typeof json?.deprecated === 'string') pick.deprecated = json.deprecated
  const publisher = personName(json?._npmUser)
  const trusted = publisher !== null && plainObject(json._npmUser.trustedPublisher) && (json._npmUser.email === TRUSTED_EMAIL || !NPM_ACCOUNT.test(publisher))
  if (trusted && publisher.length <= 64) pick.trustedPublisher = publisher
  else if (publisher && !trusted && NPM_ACCOUNT.test(publisher)) pick.publisher = publisher
  if (pick.publisher && KNOWN_PUBLISHERS.has(pick.publisher.toLowerCase())) pick.knownAccounts = [pick.publisher]
  for (const key of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
    const record = stringRecord(json?.[key])
    if (record && Object.keys(record).length > 0) pick[key] = record
  }
  if (plainObject(json?.dist?.attestations?.provenance)) pick.provenance = true
  const scripts = stringRecord(json?.scripts)
  const install = scripts ? INSTALL_SCRIPTS.filter(script => script in scripts) : []
  if (install.length > 0) pick.installScripts = Object.fromEntries(install.map(script => [script, scripts[script]]))
  return pick
}
