// Stasis bundles as files: a stasis.code.br (brotli'd JSON) or a .stasis.tgz
// (a gzipped tar of a stasis.lock.json and the files it attests), each
// named so alone or after `<name>.` (stasis-core's BUNDLE_FILE and TGZ_FILE).
// Told apart by their names, as Stasis tells them (stasis-core's isTgzName);
// stasis-tgz.js reads a .stasis.tgz.
const BUNDLE_FILES = ['stasis.code.br', 'stasis.tgz']
const named = (name, file) => name === file || name.endsWith(`.${file}`)

// Whether `name` (lowercased, as bundleKind compares it) names a Stasis bundle.
export const isStasisBundleName = name => BUNDLE_FILES.some(file => named(name, file))

// Whether a bundle's file name is a .stasis.tgz's, as bundleKind reads it:
// its case aside, and a browser's duplicate-download counter before its last
// extension (`app.stasis (1).tgz`).
export const isStasisTgzName = name => named(name.toLowerCase().replace(/ \(\d+\)(?=\.[^.]*$)/u, ''), 'stasis.tgz')

// gzip's magic: a .stasis.tgz's bytes start so, a stasis.code.br's never
// (stasis-core's isGzip: brotli so would ask for a window Stasis never writes),
// as a store that gzips what it keeps tells what to gunzip again.
export const isGzip = bytes => bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b
