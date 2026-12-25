// Managed-mode user roles, a linear privilege ladder, highest first: admin also
// manages users' roles; manage, owned/team content; triage, findings; view is
// read-only; none has no access, regardless of ownership or teams.
export type Role = 'admin' | 'manage' | 'triage' | 'view' | 'none'

export const ROLES: readonly Role[] = ['admin', 'manage', 'triage', 'view', 'none']

export function isRole(x: unknown): x is Role {
  return typeof x === 'string' && (ROLES as readonly string[]).includes(x)
}

// An unknown role (index -1) is never "at least" anything.
export function roleAtLeast(role: Role, min: Role): boolean {
  const r = ROLES.indexOf(role)
  return r !== -1 && r <= ROLES.indexOf(min)
}

type Reader = { role: Role; publicShare?: boolean } | null | undefined

// Whether `session` is signed in with at least `min`: a public link's never is.
const signedInAs = (session: Reader, min: Role): boolean => session != null && !session.publicShare && roleAtLeast(session.role, min)

// Who reads connected repositories' code (the code viewer): a team member,
// view or above, the server reading only what their team grants reach and
// their own GitHub account may read. A public link reads none.
export function canReadRepositoryCode(session: Reader): boolean {
  return signedInAs(session, 'view')
}

// Who scans a team's risk, on its Risk tab (ui/managed/repository-risk.js):
// its managers and admins, signed in. A public link scans none.
export function canScanTeamRisk(session: Reader): boolean {
  return signedInAs(session, 'manage')
}

// Who scans one repository's risk, on its Risk tab: admins alone, as the
// server scans one repository for them alone (server-managed/http.ts
// mayReadRisk), signed in. A public link scans none.
export function canScanRepositoryRisk(session: Reader): boolean {
  return signedInAs(session, 'admin')
}
