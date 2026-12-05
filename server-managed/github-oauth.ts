// GitHub App user authorization for managed sign-in. Configure no additional
// account permissions on the App. Repository permissions are granted separately
// at installation; login does not install the App or request OAuth scopes.
import { Buffer } from 'node:buffer'
import type { AvatarStore } from './avatar-store.ts'
import type { ManagedConfig } from './config.ts'
import type { ManagedDb, ManagedSession, ManagedUser, UserTokens } from './db.ts'
import { randomToken, safeEqual } from './crypto.ts'
import { GITHUB_API, githubHeaders } from './github-requests.ts'
import { STATE_COOKIE, buildCookie, clearCookie, cookieName, createSession, parseCookies } from './session.ts'
import { isViewing } from './view-as.ts'

const GITHUB_AUTHORIZE_URL = 'https://github.com/login/oauth/authorize'
const GITHUB_TOKEN_URL = 'https://github.com/login/oauth/access_token'
const GITHUB_USER_URL = `${GITHUB_API}/user`
const STATE_TTL_S = 600

export const LOGIN_PATH = '/api/oauth/github/login'
export const CALLBACK_PATH = '/api/oauth/github/callback'

// A failure with the HTTP status the router should surface.
export class OAuthError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'OAuthError'
    this.status = status
  }
}

export interface CallbackResult { location: string; setCookies: string[] }
export interface CallbackDeps { config: ManagedConfig; db: ManagedDb; avatarStore?: AvatarStore; now?: number; fetchImpl?: typeof fetch }

// GET /api/oauth/github/login — redirect to GitHub, stashing the CSRF state. No
// `scope` is sent: in the GitHub App user-authorization flow, the App's own
// permission set governs access.
export function buildLoginRedirect(config: ManagedConfig): { location: string; setCookie: string } {
  const state = randomToken()
  const setCookie = buildCookie(cookieName(config, STATE_COOKIE), state, {
    maxAgeS: STATE_TTL_S, secure: config.cookieSecure, sameSite: 'Lax',
  })
  return { location: authorizeUrl(config, state).toString(), setCookie }
}

function authorizeUrl(config: ManagedConfig, state: string): URL {
  const u = new URL(GITHUB_AUTHORIZE_URL)
  u.searchParams.set('client_id', config.githubClientId)
  u.searchParams.set('redirect_uri', config.oauthCallbackUrl)
  u.searchParams.set('state', state)
  u.searchParams.set('allow_signup', 'false')
  return u
}

// For a signed-in session: cookie `name` binds the state to it as
// `<state>.<session id>.<when set>`.
export function sessionAuthorization(config: ManagedConfig, name: string, session: ManagedSession, now: number): { url: URL; setCookie: string } {
  const state = randomToken()
  return { url: authorizeUrl(config, state), setCookie: buildCookie(cookieName(config, name), `${state}.${session.id}.${now}`,
    { secure: config.cookieSecure, maxAgeS: STATE_TTL_S, sameSite: 'Lax' }) }
}

// Whether the callback is the authorization whose state cookie `name` keeps.
export function stateCookieMatches(config: ManagedConfig, name: string, query: URLSearchParams, cookie: string | undefined): boolean {
  const expected = parseCookies(cookie).get(cookieName(config, name))?.split('.')[0]
  return !!expected && safeEqual(query.get('state') ?? '', expected)
}

// Also bound to `session` (sessionAuthorization) no longer than STATE_TTL_S ago.
export function sessionStateValid(config: ManagedConfig, name: string, session: ManagedSession, query: URLSearchParams, cookie: string | undefined, now: number): boolean {
  const [expected, sessionId, timestamp] = (parseCookies(cookie).get(cookieName(config, name)) ?? '').split('.')
  const started = Number(timestamp), state = query.get('state')
  return !!state && !!expected && safeEqual(state, expected) && sessionId === session.id
    && !!timestamp && Number.isFinite(started) && now >= started && now - started <= STATE_TTL_S * 1000
}

// GET /api/oauth/github/callback?code&state — the GitHub OAuth hook.
export async function handleCallback(
  query: URLSearchParams, cookieHeader: string | undefined, deps: CallbackDeps,
): Promise<CallbackResult> {
  const { config, db } = deps
  const now = deps.now ?? Date.now()
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch
  const code = query.get('code')
  const state = query.get('state')
  const stateCookie = parseCookies(cookieHeader).get(cookieName(config, STATE_COOKIE))
  // CSRF: the `state` GitHub echoes back must match the one we set at /login.
  if (!code || !state || !stateCookie || !safeEqual(state, stateCookie)) {
    throw new OAuthError(400, 'invalid-oauth-state')
  }
  const tokens = await exchangeCode(config, code, now, fetchImpl)
  const user = await fetchIdentity(tokens.accessToken, fetchImpl)
  const session = await createSession(config, db, user, now)
  // Linked to another user's account on their profile (github-links.ts).
  if (session == null) throw new OAuthError(403, 'github-account-linked')
  const { setCookie, userId } = session
  // Persist the user token so the repositories page can list repos on demand.
  await db.setUserTokens(userId, tokens)
  // Cache the avatar for same-origin serving (the page's CSP forbids loading
  // github's CDN directly). Best-effort: a fetch/store failure must not break
  // login, and the avatar endpoint just 404s until a later login fills it.
  if (deps.avatarStore != null && user.avatarUrl != null) {
    await cacheAvatar(deps.avatarStore, userId, user.avatarUrl, fetchImpl).catch((err) => {
      console.warn('managed: avatar cache failed:', err)
    })
  }
  return {
    location: '/',
    setCookies: [clearCookie(cookieName(config, STATE_COOKIE), config.cookieSecure), setCookie],
  }
}

export function exchangeCode(config: ManagedConfig, code: string, now: number, fetchImpl: typeof fetch): Promise<UserTokens> {
  return postToken({
    client_id: config.githubClientId, client_secret: config.githubClientSecret,
    code, redirect_uri: config.oauthCallbackUrl,
  }, now, fetchImpl)
}

// For GitHub Apps with expiring user tokens enabled; OAuthError(502) on any failure.
export function refreshUserToken(config: ManagedConfig, refreshToken: string, now: number, fetchImpl: typeof fetch = globalThis.fetch): Promise<UserTokens> {
  return postToken({
    client_id: config.githubClientId, client_secret: config.githubClientSecret,
    grant_type: 'refresh_token', refresh_token: refreshToken,
  }, now, fetchImpl)
}

// Resolves `expires_in` to an absolute ms time.
async function postToken(payload: Record<string, string>, now: number, fetchImpl: typeof fetch): Promise<UserTokens> {
  let res: Response
  try {
    res = await fetchImpl(GITHUB_TOKEN_URL, {
      method: 'POST',
      headers: { 'accept': 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
  } catch { throw new OAuthError(502, 'github-token-unreachable') }
  if (!res.ok) throw new OAuthError(502, `github-token-status-${res.status}`)
  let body: unknown
  try { body = await res.json() } catch { throw new OAuthError(502, 'github-token-malformed') }
  const tok = (body as { access_token?: unknown }).access_token
  if (typeof tok !== 'string' || tok === '') throw new OAuthError(502, 'github-token-denied')
  const refresh = (body as { refresh_token?: unknown }).refresh_token
  const expiresIn = (body as { expires_in?: unknown }).expires_in
  return {
    accessToken: tok,
    refreshToken: typeof refresh === 'string' && refresh !== '' ? refresh : null,
    expiresAt: typeof expiresIn === 'number' && expiresIn > 0 ? now + expiresIn * 1000 : null,
  }
}

// The refreshes in flight in this process, by user. GitHub rotates refresh
// tokens and refuses a spent one (bad_refresh_token), so requests that find the
// token expired together share one refresh rather than race on the same token.
const refreshing = new Map<string, Promise<string | null>>()
// After GitHub refuses a refresh token, the waits before each further read for
// the pair another instance got with it: a second in all.
const STORED_PAIR_WAITS_MS = [100, 200, 300, 400]

// The stored token, else a refreshed one; null when expired and unrefreshable
// (the caller prompts re-login). An admin viewing as another user never borrows
// that user's GitHub access.
export async function ensureUserAccessToken(
  config: ManagedConfig, db: ManagedDb, userId: string, now: number, fetchImpl: typeof fetch = globalThis.fetch,
): Promise<string | null> {
  if (isViewing()) return null
  const tokens = await db.getUserTokens(userId)
  if (tokens == null) return null
  if (usableAt(tokens, now)) return tokens.accessToken
  if (tokens.refreshToken == null) return null
  let pending = refreshing.get(userId)
  if (pending == null) {
    pending = refreshStoredToken(config, db, userId, tokens.accessToken, tokens.refreshToken, now, fetchImpl)
      .finally(() => refreshing.delete(userId))
    refreshing.set(userId, pending)
  }
  return pending
}

// A 60s skew margin avoids handing back a token about to expire mid-request.
function usableAt(tokens: UserTokens, now: number): boolean {
  return tokens.expiresAt == null || tokens.expiresAt > now + 60_000
}

async function refreshStoredToken(
  config: ManagedConfig, db: ManagedDb, userId: string, staleToken: string, refreshToken: string, now: number, fetchImpl: typeof fetch,
): Promise<string | null> {
  try {
    const fresh = await refreshUserToken(config, refreshToken, now, fetchImpl)
    await db.setUserTokens(userId, fresh)
    return fresh.accessToken
  } catch (err) {
    // Another request or instance may have spent the refresh token first: use
    // the pair it stored rather than leave this request to ask anonymously.
    // Where GitHub refused the token, that pair may not be stored yet.
    const waits = err instanceof OAuthError && err.message === 'github-token-denied' ? STORED_PAIR_WAITS_MS : []
    for (const wait of [0, ...waits]) {
      if (wait > 0) await new Promise(resolve => { setTimeout(resolve, wait) })
      const stored = await db.getUserTokens(userId).catch(() => null)
      if (stored != null && stored.accessToken !== staleToken && usableAt(stored, now)) return stored.accessToken
    }
    console.warn('managed: token refresh failed:', err)
    return null
  }
}

export async function fetchIdentity(token: string, fetchImpl: typeof fetch): Promise<ManagedUser> {
  let res: Response
  try {
    res = await fetchImpl(GITHUB_USER_URL, { headers: githubHeaders(token) })
  } catch { throw new OAuthError(502, 'github-user-unreachable') }
  if (!res.ok) throw new OAuthError(502, `github-user-status-${res.status}`)
  let body: unknown
  try { body = await res.json() } catch { throw new OAuthError(502, 'github-user-malformed') }
  const user = parseGithubUser(body)
  if (user == null) throw new OAuthError(502, 'github-user-invalid')
  return user
}

function parseGithubUser(body: unknown): ManagedUser | null {
  if (body == null || typeof body !== 'object') return null
  const id = (body as { id?: unknown }).id
  const login = (body as { login?: unknown }).login
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || typeof login !== 'string' || login === '') return null
  const name = (body as { name?: unknown }).name
  const avatar = (body as { avatar_url?: unknown }).avatar_url
  return {
    githubUserId: id, login,
    name: typeof name === 'string' ? name : null,
    avatarUrl: typeof avatar === 'string' ? avatar : null,
  }
}

// The host is validated as SSRF defence-in-depth, even though the URL comes from
// GitHub's own /user response.
export async function cacheAvatar(store: AvatarStore, id: string, avatarUrl: string, fetchImpl: typeof fetch): Promise<void> {
  if (!isGithubAvatarUrl(avatarUrl)) return
  // Not following redirects keeps a 3xx from bouncing the fetch to an internal
  // address; it fails the `res.ok` check below.
  const res = await fetchImpl(avatarUrl, { redirect: 'manual' })
  const contentType = res.headers.get('content-type') ?? ''
  if (!res.ok || !contentType.startsWith('image/')) return
  await store.put(id, contentType, Buffer.from(await res.arrayBuffer()))
}

function isGithubAvatarUrl(raw: string): boolean {
  let url: URL
  try { url = new URL(raw) } catch { return false }
  return url.protocol === 'https:' && url.hostname.endsWith('.githubusercontent.com')
}
