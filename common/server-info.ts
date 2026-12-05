// The sync-protocol mode a server advertises, shared by server and client so a
// shape change is a compile error on both sides. Sent as the first
// `server-info` frame; combined modes put the default protocol first.

export type ServerMode = 'e2e' | 'managed'

// Managed-mode entry points the server advertises; null for an e2e server.
export interface ManagedServerInfo {
  loginPath: string
  cookieName: string
  uploadChunkBytes?: number
  uploadMaxBytes?: { reports: number; bundles: number }
  allowShare?: boolean
}

// GET /api/auth/session's answer. A managed server's GET /api/config also
// carries it as `session`, null when signed out, so a client can skip asking.
export interface ManagedSessionInfo {
  user: { id: string; login: string; name: string | null; role: string }
  csrfToken: string
  viewer?: { id: string; login: string; name: string | null }
  // Where the user publishes dependency reviews to some team: an npm
  // version's Review tab is theirs (server-managed/dependency-reviews.ts).
  dependencyReview?: true
}

// The `type` discriminant is added at the send site.
export interface ServerInfo {
  mode: ServerMode | 'managed+e2e' | 'e2e+managed'
  managed: ManagedServerInfo | null
  deepviewScanServer?: string
  githubNewIssueLabels?: string
}

// The mode-probe route, answering a `ServerInfo`: a managed server has no WS
// plane to carry the connect frame.
export const CONFIG_PATH = '/api/config'
