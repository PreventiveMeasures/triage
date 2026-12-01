// Managed-mode user roles, shared by the managed server (which stores +
// validates them) and the admin client (the role picker). A linear privilege
// ladder, highest first:
//   admin  — full access incl. managing other users' roles
//   manage — owned/team content management
//   triage — can triage findings
//   view   — read-only
//   none   — no access
// Admins manage workspace access. Managers handle owned uploads and content
// in their teams; repository changes also require repository/path access. View
// is the floor for reading content, triage for annotating accessible reports.
// None cannot read or mutate managed data, regardless of ownership or teams.
export type Role = 'admin' | 'manage' | 'triage' | 'view' | 'none'

export const ROLES: readonly Role[] = ['admin', 'manage', 'triage', 'view', 'none']

export function isRole(x: unknown): x is Role {
  return typeof x === 'string' && (ROLES as readonly string[]).includes(x)
}

// True iff `role` sits at or above `min` in the privilege ladder. ROLES is
// ordered highest-first, so a lower index is more privileged; an unknown role
// (index -1) is never "at least" anything. e.g. roleAtLeast(role, 'view') is
// "has at least read access" (everything except 'none').
export function roleAtLeast(role: Role, min: Role): boolean {
  const r = ROLES.indexOf(role)
  return r !== -1 && r <= ROLES.indexOf(min)
}

// Who reads connected repositories' code (the code viewer): a team member,
// view or above, the server reading only what their team grants reach and
// their own GitHub account may read. A public link reads none.
export function canReadRepositoryCode(session: { role: Role; publicShare?: boolean } | null | undefined): boolean {
  return session != null && !session.publicShare && roleAtLeast(session.role, 'view')
}

// Who scans a team's risk, on its Risk tab (ui/managed/repository-risk.js):
// its managers and admins, signed in. A public link scans none.
export function canScanTeamRisk(session: { role: Role; publicShare?: boolean } | null | undefined): boolean {
  return session != null && !session.publicShare && roleAtLeast(session.role, 'manage')
}

// Who scans one repository's risk, on its Risk tab: admins alone, as the
// server scans one repository for them alone (server-managed/http.ts
// mayReadRisk), signed in. A public link scans none.
export function canScanRepositoryRisk(session: { role: Role; publicShare?: boolean } | null | undefined): boolean {
  return session != null && !session.publicShare && session.role === 'admin'
}
