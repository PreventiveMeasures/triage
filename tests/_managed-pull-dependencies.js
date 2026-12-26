// A pull request's lockfiles, as GitHub's API has a repository's files; and
// its dependencies, as read of them and kept (server-managed/pull-dependencies.ts).
import { createHash } from 'node:crypto'
import { sri, tarballUrl } from './_managed-npm.js'

export const [head, mergeBase] = ['b', 'c'].map(char => char.repeat(40))

// A git object's id, of its bytes; and a file as GitHub's contents API
// answers it, hashed to its blob.
export const objectId = (type, body) => createHash('sha1').update(`${type} ${body.length}\0`).update(body).digest()
export function contents(path, text) {
  const bytes = Buffer.from(text)
  return { type: 'file', path, size: bytes.length, sha: objectId('blob', bytes).toString('hex'), encoding: 'base64', content: bytes.toString('base64') }
}

// A package's entry in npm's lockfile, installed from the registry.
export const registry = (name, version, more = {}) => ({ version, resolved: tarballUrl(name, version), integrity: sri(`${name}@${version}`), ...more })

// Where what is read is kept, in memory.
export const memory = () => {
  const kept = new Map()
  return { kept, read: key => Promise.resolve(kept.get(key) ?? null), write: (key, value) => { kept.set(key, value); return Promise.resolve() } }
}

// A version npm's lockfile locks; a directory's lockfile adding versions, of
// those it locks; and a pull request's dependencies, of its directories.
export const locked = (name, version, more = {}) => ({ name, version, source: 'registry', integrity: sri(`${name}@${version}`), lockfile: 'npm', ...more })
export const lockfile = (path, added, all = added) => ({ paths: [path], more: 0, moreLocked: 0, added, locked: all })
export const dependenciesOf = (...lockfiles) => ({ base: mergeBase, head, cut: false, lockfiles })
