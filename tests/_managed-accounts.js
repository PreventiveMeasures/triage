// The accounts of a managed server's tests: as GitHub names them, signed in,
// and GitHub signing them in.
import { signIn } from './_managed-server.js'

// A GitHub account as the database is told of it.
export const identity = (githubUserId, login, name = null) => ({ githubUserId, login, name, avatarUrl: null })

// The sessions of `roles`' logins, each the next GitHub user and of its role.
export async function signInAs(db, roles, options) {
  const sessions = {}
  for (const [index, [login, role]] of Object.entries(roles).entries()) sessions[login] = await signIn(db, login, { ...options, githubUserId: index + 1, role })
  return sessions
}

// GitHub as a sign-in reads it: `token` for any code, then whose it is and
// their avatar.
export function signInGithub({ token = { access_token: 'token' }, user = {}, avatar = 'avatar' } = {}) {
  return input => {
    const url = String(input)
    return Promise.resolve(url.startsWith('https://github.com/login/oauth/access_token') ? Response.json(token)
      : url === 'https://api.github.com/user' ? Response.json(user)
      : url.startsWith('https://avatars.githubusercontent.com/') ? new Response(avatar, { headers: { 'content-type': 'image/png' } })
      : Response.json({}, { status: 404 }))
  }
}
