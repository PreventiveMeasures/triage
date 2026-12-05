// Per-membership visibility opt-ins, both default off:
//   dependencies — scan findings in dependencies' own code; App impact stays visible
//   security     — security findings and published bundle advisories
export type VisibilityPermission = 'dependencies' | 'security'

export const VISIBILITY_PERMISSIONS: readonly VisibilityPermission[] = ['dependencies', 'security']

export const VISIBILITY_PERMISSION_LABELS: Record<VisibilityPermission, string> = {
  dependencies: 'Dependencies',
  security: 'Security',
}

// A membership's resolved permission set; every key present (false = off).
export type TeamUserPermissions = Record<VisibilityPermission, boolean>

// Coerce arbitrary input (a request body) into a full permission set: a key is
// granted only when explicitly `true`; anything else (absent, non-bool) is off.
export function parseTeamUserPermissions(x: unknown): TeamUserPermissions {
  const o = (x == null || typeof x !== 'object') ? {} : x as Record<string, unknown>
  return Object.fromEntries(VISIBILITY_PERMISSIONS.map(p => [p, o[p] === true])) as TeamUserPermissions
}
