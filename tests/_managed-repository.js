// The repository managed-server tests connect: as the server keeps it, as
// GitHub describes it, and the tokens of the user who signed in to read it.
export const repo = { repoId: 1, fullName: 'org/repo', private: false, installationId: null, defaultBranch: 'main', htmlUrl: '', addedBy: null }
export const publicMetadata = { id: 1, full_name: 'org/repo', private: false, visibility: 'public', default_branch: 'main' }
export const userTokens = { accessToken: 'login-token', refreshToken: null, expiresAt: null }

// The settings a request handler needs to know a session, and all of those
// a server starts with.
export const config = { sessionCookieName: 'sid', cookieSecure: false, sessionTtlMs: 3_600_000 }
export const serverConfig = { ...config, port: 0, host: '127.0.0.1', dbPath: ':memory:', debug: false,
  githubClientId: 'cid', githubClientSecret: 'secret', oauthCallbackUrl: 'http://localhost/api/oauth/github/callback',
  maxReportBytes: 10_485_760, maxBundleBytes: 104_857_600 }

// GitHub, answering a request to `url` with what `route` makes of it, its
// options and any JSON it was sent: a Response as it is, anything else as
// JSON, nothing as not found. The repository itself is `publicMetadata`.
export function mockGithub(t, route) {
  t.mock.method(globalThis, 'fetch', async (input, options = {}) => {
    const url = new URL(input.url ?? input)
    const answer = await route(url, options, options.body ? JSON.parse(options.body) : null)
      ?? (url.pathname === '/repos/org/repo' ? publicMetadata : Response.json({ message: 'Not Found' }, { status: 404 }))
    return answer instanceof Response ? answer : Response.json(answer)
  })
}
