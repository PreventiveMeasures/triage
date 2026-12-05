import { createHash } from 'node:crypto'
import { BundleBuildError } from './bundle-build.ts'
import type { ManagedConfig } from './config.ts'
import type { SelectedRepo } from './db.ts'
import { type GithubIdentity, READ_PERMISSIONS, githubRepoPermission, githubUserIdentity, publicRepositoryName, repoAccessToken } from './github-app.ts'
import { GithubApiError, isGithubMoved } from './github-errors.ts'
import { GITHUB_API, encodedPath, githubJson, onTokenRejected, repoApi } from './github-requests.ts'
import { SHA } from './github-values.ts'
import { MAX_PACKAGE_BYTES, readConfigEntryPoints, readPackageEntryPoints } from './package-entry-points.ts'
import { MAX_STASIS_CONFIG_BYTES, STASIS_CONFIG } from './stasis-config.ts'
import { readSolidityEntryPoints } from './solidity-entry-points.ts'
import { parseGithubCommit } from './bundle-commits.ts'
import { appDependabotAlerts } from './dependabot-access.ts'

const REFS_PAGE = 100

// Each branch or tag GitHub lists, by its name and commit, those it names
// one for.
const refCommits = (items: { name?: unknown; commit?: { sha?: unknown } }[]) => items.flatMap(item => typeof item?.name === 'string' && item.name
  && typeof item.commit?.sha === 'string' && SHA.test(item.commit.sha) ? [{ name: item.name, sha: item.commit.sha }] : [])

// Each branch GitHub lists, by its name and commit. Branches are listed by
// name, a full page of them leaving the default branch out where many come
// before it: its commit is read apart then, by its ref, none where that fails.
async function branchCommits(read: (suffix: string) => Promise<unknown>, branches: { name?: unknown; commit?: { sha?: unknown } }[], defaultBranch: string) {
  const listed = refCommits(branches)
  if (!defaultBranch || branches.length < REFS_PAGE || listed.some(item => item.name === defaultBranch)) return listed
  const ref = await read(`/git/ref/heads/${encodedPath(defaultBranch)}`).catch(() => null) as { object?: { sha?: unknown } } | null
  return typeof ref?.object?.sha === 'string' && SHA.test(ref.object.sha) ? [...listed, { name: defaultBranch, sha: ref.object.sha }] : listed
}

export interface RepositoryEntry { name: string; path: string; type: 'dir' | 'file' | 'symlink' | 'submodule' }

// A directory's entries at a commit and what they suggest building (directory()).
interface DirectoryListing {
  entries: RepositoryEntry[]; limited: boolean
  configEntryPoints?: string[]; packageEntryPoints?: string[]; solidityEntryPoints?: string[]; soliditySuggestionsLimited?: boolean
  degraded?: true
}

// `read`, telling `failed` of each read GitHub failed (a GithubApiError).
const telling = (read: (suffix: string) => Promise<unknown>, failed: () => void) => (suffix: string) => read(suffix).catch((error: unknown) => {
  if (error instanceof GithubApiError) failed()
  throw error
})

// Restricted managers can walk the ancestors of their grants, without seeing
// sibling names or files outside those grants. null means the entire repo.
export function scopedDirectory(path: string, scopes: (string | null)[]): RepositoryEntry[] | null {
  if (scopes.some(scope => !scope || path === scope || path.startsWith(scope + '/'))) return null
  const prefix = path ? path + '/' : ''
  const names = new Set(scopes.filter((scope): scope is string => !!scope && scope.startsWith(prefix)).map(scope => scope.slice(prefix.length).split('/')[0]!))
  return [...names].toSorted().map(name => ({ name, path: prefix + name, type: 'dir' }))
}

interface RepositoryBrowserUser { githubUserId: number | null; token: string | null }

// Told of a repository GitHub renamed or transferred since it was connected, once a reader names it
// as GitHub does now: its name before (`from`), and whether GitHub still redirects that name to it
// (`redirected`), as it does unless another repository has taken the name since.
export type RepositoryRenamed = (repo: SelectedRepo, from: string, redirected: boolean) => Promise<void>

// A repository's page on GitHub, by its name.
export const githubRepositoryUrl = (fullName: string) => `https://github.com/${fullName}`

function credentialFailure(err: unknown): err is GithubApiError {
  return err instanceof GithubApiError && ([401, 404].includes(err.status) || err.message === 'github-status-403')
}

// GitHub's answer on a user's access to a repository: its metadata, which credential reads it, and
// the permission level told. Kept per user and token and per repository for repositoryAccessCacheMs,
// only where granted, and dropped once GitHub rejects the user's token, as access was granted on it.
type RepoMetadata = { id?: unknown; full_name?: unknown; private?: unknown; visibility?: unknown; default_branch?: unknown; archived?: unknown; owner?: unknown }
type AccessVerdict = { until: number; data: RepoMetadata; credential: 'user' | 'app' | 'none'; level: string | null; userToken: string | null }
type VerdictCache = { get(): AccessVerdict | undefined; set(verdict: Omit<AccessVerdict, 'until' | 'userToken'>): void }
const MAX_ACCESS_VERDICTS = 1000
// By the fetch reading GitHub, as installation tokens are: a test's own.
const accessVerdicts = new WeakMap<typeof fetch, Map<string, AccessVerdict>>()
const hashed = (token: string) => createHash('sha256').update(token).digest('hex')
onTokenRejected((token, fetchImpl) => {
  const kept = accessVerdicts.get(fetchImpl)
  if (!kept) return
  const rejected = hashed(token)
  for (const [key, verdict] of kept) if (verdict.userToken === rejected) kept.delete(key)
})

function verdictCache(config: ManagedConfig, user: RepositoryBrowserUser, repo: SelectedRepo, fetchImpl: typeof fetch): VerdictCache | null {
  const keepMs = config.repositoryAccessCacheMs
  if (!(keepMs > 0)) return null
  const kept = accessVerdicts.get(fetchImpl) ?? new Map<string, AccessVerdict>()
  accessVerdicts.set(fetchImpl, kept)
  // The token hashed with the rest, never kept as it is; the repository by
  // its name as the reader names it now (currentMetadata).
  const keyed = () => createHash('sha256').update(JSON.stringify([user.githubUserId, user.token, repo.repoId, repo.fullName.toLowerCase(), repo.installationId,
    config.githubAppId])).digest('hex')
  return {
    get() {
      const key = keyed()
      const verdict = kept.get(key)
      if (verdict && verdict.until > Date.now()) return verdict
      kept.delete(key)
      return undefined
    },
    set(verdict) {
      const key = keyed()
      kept.delete(key)
      kept.set(key, { ...verdict, until: Date.now() + keepMs, userToken: user.token ? hashed(user.token) : null })
      while (kept.size > MAX_ACCESS_VERDICTS) kept.delete(kept.keys().next().value!)
    },
  }
}

// Create once per HTTP request. Coalesce concurrent credential lookups, and keep GitHub's answer on
// each user's access a while (verdictCache), never sharing credentials or answers across users. A
// repository GitHub renamed or transferred is read by its current name, `renamed` told.
export function createRepositoryBrowser(config: ManagedConfig, user: RepositoryBrowserUser, fetchImpl: typeof fetch = globalThis.fetch,
  renamed?: RepositoryRenamed) {
  const tokens = new Map<number, Promise<string | null>>()
  let identity: Promise<GithubIdentity> | undefined
  // The user as GitHub tells them, asked once a request.
  const getIdentity = (): Promise<GithubIdentity> => {
    if (!user.token || user.githubUserId == null) return Promise.reject(new GithubApiError(404, 'no-repository'))
    if (!identity) {
      identity = githubUserIdentity(user.token, fetchImpl).then(value => {
        if (value.id !== user.githubUserId) throw new GithubApiError(404, 'no-repository')
        return value
      })
    }
    return identity
  }
  return {
    // A reader of `repo`, which, where GitHub renamed or transferred it,
    // names `repo` as GitHub does now (its `fullName` and `htmlUrl`), for the
    // reads a request makes of it beside the reader's.
    reader(repo: SelectedRepo) {
      const installationToken = () => {
        if (repo.installationId == null) return Promise.resolve(null)
        const cached = tokens.get(repo.installationId)
        const token = cached ?? repoAccessToken(config, repo.installationId, fetchImpl).catch((err: unknown) => {
          if (!credentialFailure(err)) throw err
          // Stale installations cannot prevent verified public access.
          return null
        })
        if (!cached) tokens.set(repo.installationId, token)
        return token
      }
      // Its Dependabot alerts, read with the installation's token where the user's own access lets
      // them see them.
      return repositoryReader(repo, user.token, installationToken, getIdentity, fetchImpl, verdictCache(config, user, repo, fetchImpl), renamed).then(reader => ({ ...reader,
        dependabotAlerts: () => appDependabotAlerts(config, repo, { identity: getIdentity, permission: reader.permission, userToken: () => user.token }, fetchImpl) }))
    },
  }
}

// How many files the tree `tree` and every tree under it hold, and their bytes, as GitHub lists them
// at once with a reader's `token`; null where GitHub cuts the listing short (past 100,000 entries).
export async function repositoryTreeFiles(fullName: string, token: string | null, tree: string, fetchImpl: typeof fetch = globalThis.fetch) {
  if (!SHA.test(tree)) throw new GithubApiError(400, 'bad-tree')
  const url = `${repoApi(fullName)}/git/trees/${tree}?recursive=1`
  const data = await githubJson(url, token, fetchImpl) as { tree?: unknown; truncated?: unknown }
  if (!Array.isArray(data?.tree)) throw new GithubApiError(502, 'github-malformed')
  if (data.truncated === true) return null
  let bytes = 0, files = 0
  for (const item of data.tree as { type?: unknown; size?: unknown }[]) {
    if (item?.type !== 'blob') continue
    files++
    if (typeof item.size === 'number' && item.size > 0) bytes += item.size
  }
  return { files, bytes }
}

type Access = { data: RepoMetadata; token: string | null; level: string | null }

// The metadata of `repo` as GitHub has it now: asked by its name, else, where GitHub moved that name
// or names another repository by it, by its id, which never changes. Where GitHub names it otherwise
// now, `repo` is renamed so and `renamed` told. Throws where GitHub has no repository of its id.
export async function currentMetadata(repo: SelectedRepo, metadata: (url: string) => Promise<unknown>, renamed: RepositoryRenamed | undefined): Promise<RepoMetadata> {
  let movedTo: number | null = null, named: RepoMetadata | null = null
  try { named = await metadata(repoApi(repo.fullName)) as RepoMetadata } catch (err) {
    if (!isGithubMoved(err)) throw err
    movedTo = err.movedTo
  }
  const data = named?.id === repo.repoId ? named : await metadata(`${GITHUB_API}/repositories/${repo.repoId}`) as RepoMetadata
  if (data?.id !== repo.repoId || typeof data.full_name !== 'string') throw new GithubApiError(404, 'no-repository')
  if (data.full_name !== repo.fullName) {
    // Only a name of GitHub's form is ever read by, or kept.
    if (publicRepositoryName(data.full_name) !== data.full_name) throw new GithubApiError(502, 'github-malformed')
    const from = repo.fullName
    repo.fullName = data.full_name
    repo.htmlUrl = githubRepositoryUrl(data.full_name)
    await renamed?.(repo, from, movedTo === repo.repoId || named?.id === repo.repoId)
  }
  return data
}

// GitHub asked whether the user may read `repo`: its metadata, read with the reader's credential so
// far, else the installation's, else none; and of one not public, the user's permission, read with
// the installation's. What it told, the token reading it, and the level asked.
async function askAccess(repo: SelectedRepo, start: string | null, userToken: string | null, installationToken: () => Promise<string | null>,
  getIdentity: () => Promise<GithubIdentity>, fetchImpl: typeof fetch, renamed: RepositoryRenamed | undefined): Promise<Access> {
  let token = start
  const metadata = async (url: string) => {
    try { return await githubJson(url, token, fetchImpl) }
    catch (err) {
      if (!token || !credentialFailure(err)) throw err
      const fallback = await installationToken()
      if (fallback && fallback !== token) {
        token = fallback
        try { return await githubJson(url, token, fetchImpl) } catch (fallbackError) { if (!credentialFailure(fallbackError)) throw fallbackError }
      }
      // Anonymous fallback is only for unavailable credentials, never rate
      // limits, network errors, or GitHub outages.
      token = null
      return githubJson(url, token, fetchImpl)
    }
  }
  // A repository last known private asks who the user is and mints its installation token alongside
  // its metadata, not after. Each is asked once a request, so a failure is answered where awaited;
  // one made public since mints a token it never waits for, kept for later requests.
  if (repo.private && userToken) {
    getIdentity().catch(() => {})
    if (repo.installationId != null) installationToken().catch(() => {})
  }
  // Stored visibility can be stale (or internal with private=false). Require
  // current, explicit public visibility or the caller's effective permission.
  const data = await currentMetadata(repo, metadata, renamed)
  if (data.private === false && data.visibility === 'public') return { data, token, level: null }
  if (!token) throw new GithubApiError(404, 'no-repository')
  const appToken = await installationToken()
  if (!appToken) throw new GithubApiError(404, 'no-repository')
  const level = await githubRepoPermission(repo.fullName, appToken, await getIdentity(), fetchImpl)
  if (!READ_PERMISSIONS.has(level)) throw new GithubApiError(404, 'no-repository')
  return { data, token: appToken, level }
}

// GitHub's answer as kept (verdictCache), with the credential it chose,
// where that credential is still had, and not asked afresh (`fresh`); else
// asked (`ask`), and kept where it grants access.
async function keptAccess(verdicts: VerdictCache | null, userToken: string | null, installationToken: () => Promise<string | null>,
  ask: () => Promise<Access>, fresh = false): Promise<Access> {
  const kept = fresh ? undefined : verdicts?.get()
  if (kept) {
    const credential = kept.credential === 'user' ? userToken : kept.credential === 'app' ? await installationToken() : null
    if (kept.credential === 'none' || credential) return { data: kept.data, token: credential, level: kept.level }
  }
  const asked = await ask()
  const { id, full_name, private: hidden, visibility, default_branch, archived } = asked.data
  const data = { id, full_name, private: hidden, visibility, default_branch, archived }
  verdicts?.set({ data, credential: asked.token === null ? 'none' : asked.token === userToken ? 'user' : 'app', level: asked.level })
  return { ...asked, data }
}

async function repositoryReader(repo: SelectedRepo, userToken: string | null, installationToken: () => Promise<string | null>, getIdentity: () => Promise<GithubIdentity>, fetchImpl: typeof fetch,
  verdicts: VerdictCache | null, renamed: RepositoryRenamed | undefined) {
  // Public reads can use the signed-in user's quota without repository grants.
  // Nonpublic reads still require the repository App and the effective-user gate,
  // whose permission level is kept (`level`).
  let level: string | null = null, token = userToken ?? await installationToken()
  const checkAccess = async (fresh = false): Promise<RepoMetadata> => {
    const access = await keptAccess(verdicts, userToken, installationToken, () => askAccess(repo, token, userToken, installationToken, getIdentity, fetchImpl, renamed),
      fresh)
    token = access.token
    level = access.level
    return access.data
  }
  // Each read by the name GitHub gives the repository now: where a read finds it moved, access is
  // asked again (once a reader), finding its current name, and the read is made again by that name.
  let asking: Promise<unknown> | undefined
  const read = async (suffix: string) => {
    const name = repo.fullName
    try { return await githubJson(repoApi(name) + suffix, token, fetchImpl) } catch (err) {
      if (!isGithubMoved(err)) throw err
      await (asking ??= checkAccess(true))
      if (repo.fullName === name) throw err
      return githubJson(repoApi(repo.fullName) + suffix, token, fetchImpl)
    }
  }
  const current = await checkAccess()
  const defaultBranch = typeof current.default_branch === 'string' ? current.default_branch : ''
  return {
    // Its visibility and the user's permission asked again, the user as
    // GitHub told them earlier in the request, not asked again.
    recheckAccess: () => checkAccess(),
    // Server-only credential, selected by the same live visibility/permission
    // gate as directory browsing. Never included in an HTTP response.
    readToken: () => token,
    // The user's permission level on it where the gate asked GitHub of it, as
    // for a private repository; null for a public one.
    permission: () => level,
    // Its default branch as GitHub named it when access was first checked,
    // `''` where it named none: the one whose head `commit('')` reads.
    defaultBranch,
    // Whether GitHub had it archived then, read-only, as a risk scan leaves
    // one out (http.ts handleRepositoryRisk).
    archived: current.archived === true,
    async refs() {
      // Suggestions are bounded; the input also accepts any branch or tag name.
      const list = async (kind: string) => {
        const data = await read(`/${kind}?per_page=${REFS_PAGE}`)
        if (!Array.isArray(data)) throw new GithubApiError(502, 'github-malformed')
        return data
      }
      const [branches, tags] = await Promise.all([list('branches'), list('tags')])
      const names = (items: { name?: unknown }[]) => items.flatMap(item => typeof item?.name === 'string' ? [item.name] : [])
      // Each branch's and tag's commit, for the code viewer's header to name a
      // commit by, and each tag's for the tag cache. A full page may leave
      // tags out; only a shorter one lists every tag.
      return { defaultBranch, branches: names(branches), tags: names(tags), branchCommits: await branchCommits(read, branches, defaultBranch),
        tagCommits: refCommits(tags), tagsComplete: tags.length < REFS_PAGE }
    },
    async commit(ref: string) {
      if (/^[a-f\d]{40}$/iu.test(ref)) return ref
      const data = await read(`/commits/${encodeURIComponent(ref || (defaultBranch ? `heads/${defaultBranch}` : 'HEAD'))}`) as { sha?: unknown }
      if (typeof data?.sha !== 'string' || !/^[a-f\d]{40}$/iu.test(data.sha)) throw new GithubApiError(502, 'github-malformed')
      return data.sha
    },
    // The first commit a listing from `sha` returns is that commit, without
    // the files GET /commits/:sha adds.
    async commitDetails(sha: string) {
      return SHA.test(sha) ? parseGithubCommit(sha, await read(`/commits?sha=${sha}&per_page=1`)) : null
    },
    // `strict`, for a build: only stasis.config.json's entries are read, all of
    // them or the listing fails (readConfigEntryPoints), as does one GitHub
    // may have cut short, at its first 1,000 items. Otherwise its suggestions
    // are optional, each listing none where its reads fail; `degraded` where
    // GitHub failed one (a rate limit, a timeout, a 5xx), as a read again may
    // not, so the listing isn't kept as though the commit had none.
    async directory(path: string, commit: string, strict = false): Promise<DirectoryListing> {
      const data = await read(`/contents/${encodedPath(path)}?ref=${encodeURIComponent(commit)}`)
      if (!Array.isArray(data)) throw new GithubApiError(400, 'not-a-directory')
      const limited = data.length >= 1000
      if (strict && limited) throw new BundleBuildError(422, 'directory-too-large')
      const entries: RepositoryEntry[] = []
      for (const item of data) {
        if (typeof item?.name !== 'string' || item.name.includes('/') || item.name === '.' || item.name === '..') continue
        const expectedPath = path ? `${path}/${item.name}` : item.name
        if (item.path !== expectedPath) continue
        const type = item.submodule_git_url ? 'submodule' : item.type
        if (['dir', 'file', 'symlink', 'submodule'].includes(type)) entries.push({ name: item.name, path: expectedPath, type })
      }
      const listed = (name: string, maxBytes: number) => data.find(item => item?.path === (path ? `${path}/${name}` : name) && item.name === name
        && item.type === 'file' && !item.submodule_git_url && typeof item.size === 'number' && item.size >= 0 && item.size <= maxBytes
        && typeof item.sha === 'string' && /^[a-f\d]{40}$/iu.test(item.sha))
      // The suggestions' reads, each GitHub failed telling the listing
      // degraded, whether or not its reader then lists none for it. A blob
      // malformed or too large, or text that isn't JSON, is no read failed.
      let degraded = false
      const optional = telling(read, () => { degraded = true })
      const told = () => (degraded ? { degraded: true as const } : {})
      // The entries stasis.config.json lists are suggested before any guess:
      // a build takes them alone, with their options there. Its patterns
      // are matched in this listing, and the trees it names.
      const config = listed(STASIS_CONFIG, MAX_STASIS_CONFIG_BYTES)
      const configEntryPoints = config ? await readConfigEntryPoints(config.sha, path, optional, data, strict) : []
      if (configEntryPoints.length > 0 || strict) return { entries, limited, configEntryPoints, ...told() }
      const manifest = listed('package.json', MAX_PACKAGE_BYTES)
      // Both optional suggestions, read together: neither fails, each
      // answering none where its reads do.
      const [packageEntryPoints, solidity] = await Promise.all([manifest ? readPackageEntryPoints(manifest.sha, path, optional) : undefined,
        readSolidityEntryPoints(path, data, optional)])
      return { entries, limited, ...(packageEntryPoints ? { packageEntryPoints } : {}),
        ...(solidity.paths.length > 0 || solidity.limited ? { solidityEntryPoints: solidity.paths, soliditySuggestionsLimited: solidity.limited } : {}),
        ...told(),
      }
    },
  }
}
