// A .stasis.tgz read the same in the browser and on the server, on the
// platform's DecompressionStream and WebCrypto (stasis-files.js tells one).
import { Bundle } from '@exodus/stasis-core/bundle'
import { decompress } from '@preventive/archive/compression.js'
import { unpack } from '@preventive/archive/tar.js'

// Its tar's bytes at most, as a stasis.code.br's decoded JSON is held to.
export const MAX_STASIS_TGZ_BYTES = 512 * 1024 * 1024

const base64 = bytes => btoa(Array.from(bytes, byte => String.fromCodePoint(byte)).join(''))

// The Bundle of a .stasis.tgz's bytes, as Stasis reads one (src/parse.js
// readStasisTgz): its tar gunzipped, nothing past its gzip but zeros, and
// unpacked with @preventive/archive, then Bundle.fromTar's, its
// stasis.lock.json first and every file held to the digest it attests. fromTar asks each file's
// digest as it reads it, so each is worked out first (SHA-512, as Stasis's
// sha512integrity). Throws naming what is wrong, as Stasis does. With the
// bytes its tar takes (`size`), about what holding the bundle takes.
export async function readStasisTgz(bytes, { limit = MAX_STASIS_TGZ_BYTES } = {}) {
  const tar = await decompress(bytes, 'gzip', { limit })
  const entries = unpack(tar)
  const digests = new Map(await Promise.all(entries.filter(entry => entry.type !== 'directory').map(async ({ data }) =>
    [data, `sha512-${base64(new Uint8Array(await crypto.subtle.digest('SHA-512', data)))}`])))
  return { bundle: Bundle.fromTar(entries, { integrityOf: data => digests.get(data) }), size: tar.length }
}

export const parseStasisTgz = async (bytes, options) => (await readStasisTgz(bytes, options)).bundle
