import { type GithubFixResult, githubIssueClosedReason, isGithubRepoName, parseGithubFixUrl, parseGithubIssueUrl } from '../common/github-pr.ts'
import type { ManagedConfig } from './config.ts'
import type { ManagedDb, TeamReportAccessSnapshot } from './db.ts'
import type { IssueTracking, ManagedIssue } from './managed-issues.ts'
import { ensureUserAccessToken } from './github-oauth.ts'
import { GITHUB_API, USER_AGENT } from './github-requests.ts'
import { githubFixKey as jobKey } from './github-metadata.ts'
import { deadlineFetch, lookupFixes } from './github-pulls.ts'
import { workspaceRepositories } from './workspace-repositories.ts'
import { isId } from './github-values.ts'

export type IssueFixUpdate = { findingId: string; issueUrl: string; previous: IssueTracking; next: IssueTracking; checkedAt: number }
type Pull = { number: number; title: string; body: string | null; state: string; isDraft: boolean; createdAt: string;
  repository: { databaseId: number; nameWithOwner: string } }
type Connection = { nodes: Pull[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } }
type RepositoryReference = { databaseId?: unknown; nameWithOwner?: unknown } | null | undefined
type IssueReference = { number?: unknown; repository?: RepositoryReference }
type Issue = { number: number; title: string; body: string | null; state: string; stateReason: string | null; closedByPullRequestsReferences?: Connection
  duplicateOf?: IssueReference | null }
type Repository = TeamReportAccessSnapshot['repositories'][number]
// The issue a linked one was closed as a duplicate of, in a workspace
// repository: null for none (or one outside them, never followed or
// disclosed, as a pull request outside them isn't).
type Duplicate = { repo: Repository; number: number } | null
// `duplicateOf` is a linked issue's, from its last page read: undefined while
// none is, or where GitHub refused the reference.
type Job = { repo: Repository; kind: 'pull' | 'issue'; number: number; aliases: string[];
  linked: boolean; cursor: string | null; pulls: Pull[]; complete: boolean; duplicateOf?: Duplicate | undefined }
type Metadata = Exclude<GithubFixResult, { error: string }>
// A batch's answer: each job's repository by its alias (metadataQuery).
type Page = Record<string, { databaseId: number; nameWithOwner: string; visibility?: unknown; item: Issue | Pull } | null>
const pullFields = 'number title body state isDraft createdAt repository { databaseId nameWithOwner }'
// A linked issue's: the issue it was closed as a duplicate of, and a page of
// the pull requests linked to it.
const linkedFields = (cursor: string | null) => 'duplicateOf { number repository { databaseId nameWithOwner } } '
  + `closedByPullRequestsReferences(first: 100, includeClosedPrs: true, after: ${JSON.stringify(cursor)}) { nodes { ${pullFields} } pageInfo { hasNextPage endCursor } }`
// How many issues a saved one is followed through, each closed as a
// duplicate of the next: each is another request after the last.
const MAX_DUPLICATE_HOPS = 5
const issueUrlOf = (repo: Repository, number: number) => `https://github.com/${repo.github}/issues/${number}`
// Whether GitHub named a repository as one is: by its stable ID and a name.
const isRepositoryReference = (ref: RepositoryReference): ref is { databaseId: number; nameWithOwner: string } =>
  Number.isSafeInteger(ref?.databaseId) && typeof ref?.nameWithOwner === 'string' && isGithubRepoName(ref.nameWithOwner)
// The workspace repository GitHub named, matching its name and stable ID
// both; none for one outside the workspace repository grants.
const workspaceRepository = (ref: { databaseId: number; nameWithOwner: string }, allowed: Map<string, Repository>) => {
  const repo = allowed.get(ref.nameWithOwner.toLowerCase())
  return repo?.repoId === ref.databaseId ? repo : null
}

function metadataQuery(jobs: Job[]) {
  return `{ ${jobs.map((job, index) => {
    const [owner, name] = job.repo.github.split('/')
    const fields = job.kind === 'pull' ? pullFields : `number title body state stateReason ${job.linked ? linkedFields(job.cursor) : ''}`
    return `r${index}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { databaseId nameWithOwner visibility item: ${job.kind === 'pull' ? 'pullRequest' : 'issue'}(number: ${job.number}) { ${fields} } }`
  }).join('\n')} }`
}

function itemMetadata(item: Issue | Pull, kind: Job['kind']): Omit<Metadata, 'url'> | null {
  if (!item || typeof item.title !== 'string' || !item.title.trim() || item.title.length > 1024
    || item.body != null && typeof item.body !== 'string' || !['OPEN', 'CLOSED', ...(kind === 'pull' ? ['MERGED'] : [])].includes(item.state)) return null
  const status = item.state === 'MERGED' ? 'merged' : item.state === 'CLOSED' ? 'closed' : 'isDraft' in item && item.isDraft === true ? 'draft' : 'open'
  const stateReason = kind === 'issue' && status === 'closed' ? githubIssueClosedReason(String((item as Issue).stateReason).toLowerCase()) : null
  return { title: item.title, description: item.body ?? null, status, stateReason }
}

// The issue `issue` was closed as a duplicate of, where GitHub names one
// (Duplicate); undefined for a reference it gave malformed.
function duplicateOf(issue: Issue, allowed: Map<string, Repository>): Duplicate | undefined {
  if (issue.state !== 'CLOSED' || issue.stateReason !== 'DUPLICATE' || issue.duplicateOf == null) return null
  const { number, repository } = issue.duplicateOf
  if (!isId(number) || !isRepositoryReference(repository)) return undefined
  const repo = workspaceRepository(repository, allowed)
  return repo ? { repo, number } : null
}

// `refused`: GitHub answered with an error on the issue's duplicate alone,
// which, like a malformed one, leaves it shown but what it redirects to
// unknown.
function readPage(job: Job, item: Issue | Pull, metadata: Map<string, Metadata>, allowed: Map<string, Repository>, refused: boolean): boolean {
  const details = itemMetadata(item, job.kind)
  if (!details || item.number !== job.number) return false
  for (const url of job.aliases) metadata.set(url, { url, ...details })
  if (!job.linked) return false
  const duplicate = refused ? undefined : duplicateOf(item as Issue, allowed)
  if (duplicate === undefined) return false
  const connection = (item as Issue).closedByPullRequestsReferences
  if (!connection || !Array.isArray(connection.nodes) || typeof connection.pageInfo?.hasNextPage !== 'boolean'
    || connection.nodes.some(pr => !pr || !isId(pr.number) || typeof pr.createdAt !== 'string'
      || !Number.isFinite(Date.parse(pr.createdAt)) || !itemMetadata(pr, 'pull') || typeof pr.isDraft !== 'boolean'
      || !isRepositoryReference(pr.repository))) return false
  job.duplicateOf = duplicate
  job.pulls.push(...connection.nodes)
  if (!connection.pageInfo.hasNextPage) { job.complete = true; return false }
  if (typeof connection.pageInfo.endCursor !== 'string' || !connection.pageInfo.endCursor || connection.pageInfo.endCursor === job.cursor) return false
  job.cursor = connection.pageInfo.endCursor
  return true
}

// A saved issue's job, then those of the issues it was closed as a duplicate
// of in turn, as far as this lookup has read them, a redirect followed rather
// than the saved issue replaced. `next` is null where the last names none
// further to follow (or one already in the chain, or past
// MAX_DUPLICATE_HOPS); the one it names where this lookup has no linked job
// for it; undefined where one is yet unread, or what it names unknown.
function duplicateChain(root: Job, jobs: Map<string, Job>): { chain: Job[]; next: Duplicate | undefined } {
  const chain = [root]
  for (let job = root; ;) {
    const target = job.duplicateOf
    if (!target || chain.length > MAX_DUPLICATE_HOPS) return { chain, next: target && null }
    const next = jobs.get(jobKey(target.repo.repoId, 'issue', target.number))
    if (next && chain.includes(next)) return { chain, next: null }
    if (!next?.linked) return { chain, next: target }
    chain.push(job = next)
  }
}

// The issues saved ones were closed as duplicates of, which this lookup has
// yet to read with their linked pull requests: each made a linked job, as a
// saved issue's own is (one read without them never read further).
function duplicateJobs(jobs: Map<string, Job>, roots: Iterable<string>): Job[] {
  const found: Job[] = []
  for (const key of roots) {
    const root = jobs.get(key)
    const next = root && duplicateChain(root, jobs).next
    if (!next) continue
    const nextKey = jobKey(next.repo.repoId, 'issue', next.number), url = issueUrlOf(next.repo, next.number)
    let job = jobs.get(nextKey)
    if (!job) jobs.set(nextKey, job = { repo: next.repo, kind: 'issue', number: next.number, aliases: [], linked: true, cursor: null, pulls: [], complete: false })
    job.linked = true
    if (!job.aliases.includes(url)) job.aliases.push(url)
    found.push(job)
  }
  return found
}

// `byIssue`: the saved issues each job's issue is, by its key.
function issueUpdates(jobs: Map<string, Job>, byIssue: Map<string, ManagedIssue[]>, allowed: Map<string, Repository>, checkedAt: number, metadata: Map<string, Metadata>) {
  const updates: IssueFixUpdate[] = []
  for (const [key, saved] of byIssue) {
    const root = jobs.get(key)
    if (!root?.linked) continue
    // The saved issue and every one it was closed as a duplicate of in turn,
    // each read whole: the last is tracked, and the pull requests of all.
    const { chain, next } = duplicateChain(root, jobs)
    if (next !== null || !chain.every(job => job.complete)) continue
    // "Last" means the newest PR by creation time, never its latest comment.
    const latest = chain.flatMap(job => job.pulls).filter(pr => pr.state !== 'CLOSED')
      .toSorted((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.number - a.number)[0]
    const repo = latest && workspaceRepository(latest.repository, allowed)
    // The viewer's token can have broader access than this workspace. Never
    // persist or disclose a PR from outside the workspace repository grants:
    // where the newest is one, the saved Fix stays. The duplicate, checked
    // against the grants itself, is saved all the same.
    const foreign = Boolean(latest && !repo)
    const autoFix = latest && repo ? `https://github.com/${repo.github}/pull/${latest.number}` : null
    if (latest && autoFix) metadata.set(autoFix, { url: autoFix, ...itemMetadata(latest, 'pull')! })
    const last = chain.at(-1)!
    const duplicate = chain.length > 1 ? issueUrlOf(last.repo, last.number) : null
    // Only a changed derived Fix or duplicate is written: an unchanged one's
    // check time alone would bump the annotations revision that every open
    // team feed polls, for nothing they show. Changes still stamp it, so an
    // older lookup never replaces a newer change (managed-issues.ts). An older
    // lookup that differs can now land after a newer unchanged one, as it
    // could already land before it (whose compare-and-set then fails); either
    // way the next lookup finds the stored values differ, and writes the
    // current ones.
    for (const issue of saved) {
      const tracking = { autoFix: foreign ? issue.autoFixUrl : autoFix, duplicateOf: duplicate }
      if (issue.autoFixUrl !== tracking.autoFix || issue.duplicateOfUrl !== tracking.duplicateOf) {
        updates.push({ findingId: issue.findingId, issueUrl: issue.issueUrl!, checkedAt,
          previous: { autoFix: issue.autoFixUrl, duplicateOf: issue.duplicateOfUrl }, next: tracking })
      }
    }
  }
  return updates
}

// The jobs of `urls`, one for each pull request or issue of a workspace
// repository (`allowed`) they name, its URLs its aliases, and the saved
// `issues` by their issue's key (`byIssue`). Linked jobs are read with their
// linked pull requests: the saved issues', and the duplicates they were
// saved with.
function jobsOf(urls: string[], issues: ManagedIssue[], allowed: Map<string, Repository>) {
  const jobs = new Map<string, Job>()
  const byIssue = new Map<string, ManagedIssue[]>(), linked = new Set<string>()
  for (const issue of issues) {
    const ref = parseGithubIssueUrl(issue.issueUrl)
    if (!ref) continue
    const key = jobKey(issue.repoId, 'issue', ref.number)
    byIssue.set(key, [...byIssue.get(key) ?? [], issue])
    linked.add(key)
    const duplicate = parseGithubIssueUrl(issue.duplicateOfUrl), repo = duplicate && allowed.get(duplicate.repo.toLowerCase())
    if (duplicate && repo) linked.add(jobKey(repo.repoId, 'issue', duplicate.number))
  }
  for (const url of urls) {
    const ref = parseGithubFixUrl(url), repo = ref && allowed.get(ref.repo.toLowerCase())
    if (!ref || !repo) continue
    const key = jobKey(repo.repoId, ref.kind, ref.number), previous = jobs.get(key)
    if (previous) { previous.aliases.push(url); continue }
    jobs.set(key, { repo, kind: ref.kind, number: ref.number, aliases: [url], linked: linked.has(key), cursor: null, pulls: [], complete: false })
  }
  return { jobs, byIssue }
}

// GitHub's answer to `batch`'s query, asked with `token`: each job's
// repository by its alias, and the aliases whose duplicate alone GitHub
// refused (readPage); null where none was read, or what was is malformed.
async function readBatch(batch: Job[], token: string, fetchImpl: typeof fetch): Promise<{ data: Page; refused: Set<string> } | null> {
  const query = metadataQuery(batch)
  try {
    const response = await fetchImpl(`${GITHUB_API}/graphql`, {
      method: 'POST', redirect: 'error',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'user-agent': USER_AGENT }, body: JSON.stringify({ query }),
    })
    if (!response.ok) return null
    const body = await response.json() as { data?: Page; errors?: { path?: unknown[] }[] }
    // Errors attached to an alias invalidate that whole job, including its
    // connection. Other aliases can succeed even if one issue was deleted.
    // One on the issue it duplicates alone, which the viewer may be unable
    // to read, leaves its status, and only what it redirects to unknown.
    if (!body?.data || body.errors != null && (!Array.isArray(body.errors)
      || body.errors.some(error => typeof error?.path?.[0] !== 'string' || !/^r\d+$/u.test(error.path[0])))) return null
    const { data } = body, refused = new Set<string>()
    for (const error of body.errors ?? []) {
      const [alias, field, reference] = error.path! as string[]
      if (field === 'item' && reference === 'duplicateOf') refused.add(alias!)
      else data[alias!] = null
    }
    return { data, refused }
  } catch { return null }
}

// What a lookup read, kept in the shared cache (managed_github_metadata) as
// lookupFixes keeps what it reads, by the same keys, for those that read it
// there: lookupFixes, and the landing's counts (cachedFixStatuses) alone.
// Each item only where GitHub told its repository's visibility as it was
// read; a private one's recorded first, newer than any record of it public,
// so no older public grant serves what this viewer alone was shown, nor does
// a reader that checks it after reading the cache, as lookupFixes does.
async function keepRead(db: ManagedDb, jobs: Map<string, Job>, metadata: Map<string, Metadata>, seen: Map<number, { repo: Repository; public: boolean; at: number }>) {
  const read = [...jobs].flatMap(([key, job]) => {
    const found = metadata.get(job.aliases[0]!), repository = seen.get(job.repo.repoId)
    return found && repository ? [{ key, title: found.title, description: found.description, status: found.status, stateReason: found.stateReason, fetchedAt: repository.at }] : []
  })
  if (read.length === 0) return
  const hidden = [...seen.values()].filter(repository => !repository.public)
  if (hidden.length > 0) await db.setGithubRepositoryVisibility(hidden.map(({ repo, at }) => ({ repoId: repo.repoId, github: repo.github, public: false, checkedAt: at })))
  await db.setGithubMetadata(read)
}

// Fetch issue details, linked PR states and manual Fix metadata in one batch.
// Pagination, workspaces with over 200 distinct links, and issues closed as a
// duplicate of one not yet read need further batches. A duplicate saved last
// time is read in the first, as a redirect kept is: its URL among `urls`.
// Live GraphQL results prove this viewer's access; they are kept in the
// shared cache only as keepRead keeps them, never under an older
// public-visibility grant.
export async function lookupIssueLinks(config: ManagedConfig, db: ManagedDb, snapshot: TeamReportAccessSnapshot,
  urls: string[], issues: ManagedIssue[], fetchImpl: typeof fetch = fetch): Promise<{ fixes: GithubFixResult[]; updates: IssueFixUpdate[] }> {
  const checkedAt = Date.now(), signal = AbortSignal.timeout(10_000)
  const allowed = await workspaceRepositories(db, snapshot)
  const { jobs, byIssue } = jobsOf(urls, issues, allowed)
  if (jobs.size === 0) return { fixes: [], updates: [] }
  const withinDeadline = deadlineFetch(fetchImpl, signal)
  const token = await ensureUserAccessToken(config, db, snapshot.user.id, checkedAt, withinDeadline)
  if (!token) return { fixes: await lookupFixes(config, db, snapshot, urls, withinDeadline), updates: [] }
  const metadata = new Map<string, Metadata>()
  // Each repository's visibility as GitHub last told it, and when (keepRead).
  const seen = new Map<number, { repo: Repository; public: boolean; at: number }>()
  let pending = [...jobs.values()]
  for (let page = 0; pending.length > 0 && page < 100 && !signal.aborted; page++) {
    const batch = pending.slice(0, 200)
    const answer = await readBatch(batch, token, withinDeadline)
    if (!answer) break
    const at = Date.now()
    pending = pending.slice(batch.length)
    for (const [index, job] of batch.entries()) {
      const repository = answer.data[`r${index}`]
      if (repository?.databaseId !== job.repo.repoId || typeof repository.nameWithOwner !== 'string' || repository.nameWithOwner.toLowerCase() !== job.repo.github.toLowerCase()) continue
      if (typeof repository.visibility === 'string') seen.set(job.repo.repoId, { repo: job.repo, public: repository.visibility === 'PUBLIC', at })
      if (readPage(job, repository.item, metadata, allowed, answer.refused.has(`r${index}`))) pending.push(job)
    }
    for (const job of duplicateJobs(jobs, byIssue.keys())) if (!pending.includes(job)) pending.push(job)
  }
  await keepRead(db, jobs, metadata, seen)
  const updates = issueUpdates(jobs, byIssue, allowed, checkedAt, metadata)
  return { fixes: [...metadata.values()], updates }
}
