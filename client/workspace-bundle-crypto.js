// Workspace bundle encryption: the plaintext is a gzipped JSON blob shipped as
// raw bytes (not base64url); crypto and wire shape match the share-link side.

import {
  decryptWithPasswordOrThrow,
  encryptWithPassword,
  isEncryptedWire,
} from './password-crypto.js'

export const isEncryptedBundle = isEncryptedWire
export const encryptBundle = encryptWithPassword

export function decryptBundle(encryptedBytes, password) {
  return decryptWithPasswordOrThrow(encryptedBytes, password, {
    malformedMsg: 'malformed encrypted bundle',
    wrongPasswordMsg: 'wrong password or corrupt bundle',
  })
}
