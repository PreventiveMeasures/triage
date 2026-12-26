// Who reviews dependencies in the managed server's tests.
import { hashToken } from '../server-managed/crypto.ts'
import { cookieOf } from './_managed-server.js'

// A session's id, as the database keeps it.
export const sidOf = session => hashToken(cookieOf(session).slice('sid='.length))

// A team reviewing dependencies, as `admin` sets it, `members` in it to
// publish theirs to.
export async function reviewTeam(db, admin, id, ...members) {
  await db.createTeam(id, `Team ${id}`, Date.now())
  for (const { userId } of members) await db.setTeamMember(id, userId, { dependencies: true, security: false })
  await db.setTeamDependencyReview(sidOf(admin), id, true)
}
