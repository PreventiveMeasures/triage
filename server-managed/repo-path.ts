const MAX_TEAM_PATH = 500

// Paths, names and the like by their UTF-16 code units, as a plain sort orders
// them: a package's files as they are read (npm-packages.ts readNpmTar), and Compare's.
export const byCodeUnit = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0

// The directory a file is in, '' at the root.
export const directoryOf = (path: string) => path.slice(0, Math.max(path.lastIndexOf('/'), 0))

// Canonicalize only equivalent Git paths ('/' separates; empty or '.' components are no-ops)
// and reject ambiguous input rather than alter directory names used for authorization.
// `{ ok:false }` makes the handler 400; `{ path:null }` means the whole repo.
export function normalizeTeamPath(raw: unknown): { ok: true; path: string | null } | { ok: false } {
  if (typeof raw !== 'string') return { ok: true, path: null }
  // Spaces and backslashes can be literal parts of Git directory names.
  // Neither trimming nor treating '\\' as a separator preserves that identity.
  if (/\p{Cc}/u.test(raw) || raw.includes('\\') || raw !== raw.trim()) return { ok: false }
  const segments: string[] = []
  for (const seg of raw.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..' || seg !== seg.trim()) return { ok: false }
    segments.push(seg)
  }
  const path = segments.join('/')
  if (path.length > MAX_TEAM_PATH) return { ok: false }
  return { ok: true, path: path === '' ? null : path }
}
