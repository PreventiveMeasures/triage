// The repository managed-server tests connect: as the server keeps it, as
// GitHub describes it, the tokens of the user who signed in to read it, and
// the settings a request handler needs to know their session.
export const repo = { repoId: 1, fullName: 'org/repo', private: false, installationId: null, defaultBranch: 'main', htmlUrl: '', addedBy: null }
export const publicMetadata = { id: 1, full_name: 'org/repo', private: false, visibility: 'public', default_branch: 'main' }
export const userTokens = { accessToken: 'login-token', refreshToken: null, expiresAt: null }
export const config = { sessionCookieName: 'sid', cookieSecure: false, sessionTtlMs: 3_600_000 }
