// The code viewer's Issues and Pull requests tabs (GET /api/admin/repositories/issues),
// newest updated first, a page at a time. Pull request tiles need GraphQL, so a token;
// a nonpublic repository's App reads pull requests only with their own permission.
import { ACTOR, type GraphAccount, actorOf } from './github-accounts.ts'
import { GithubApiError } from './github-errors.ts'
import { type GraphqlError, githubGraphql } from './github-graphql.ts'
import { SHA, count, nameOf, timeOf } from './github-values.ts'
import { pullRefs, touchesLockfile } from './pull-dependencies.ts'
import { ITEM_THREADS, type ReviewNode, TILE_THREADS, pullReviews, reviewFields, reviewsRefused } from './pull-reviews.ts'
import { type Connection, nextCursor } from './repository-history.ts'

const ISSUES_PAGE = 50
// What a kept page or item was read as: kept ones read before differ.
export const ISSUES_READ_VERSION = 4
const MAX_LABELS = 20
const MAX_TITLE = 1000
const COLOR = /^[a-f\d]{6}$/iu
// GitHub's opaque page cursor (base64 or base64url now), passed back to GitHub
// alone: any printable one, none with spaces or control characters.
export const ISSUES_CURSOR = /^[!-~]{1,256}$/u
const pageCursor = (info: Connection<unknown>['pageInfo']) => {
  const cursor = nextCursor(info)
  return cursor !== null && ISSUES_CURSOR.test(cursor) ? cursor : null
}

type IssuesKind = 'issues' | 'pulls'
type IssuesState = 'open' | 'closed'

const shared = `number title createdAt updatedAt closedAt author { ${ACTOR} } comments { totalCount } labels(first: ${MAX_LABELS}) { totalCount nodes { name color } }`
const fields = {
  issues: `${shared} state stateReason`,
  pulls: `${shared} state isDraft mergedAt reviewDecision additions deletions headRefName baseRefName
      commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }`,
}
// The files a pull request changes, as many as LISTED_FILES, as an open one's
// tile and its popup tell whether it changes a lockfile by them.
const LISTED_FILES = 100
const files = `files(first: ${LISTED_FILES}) { totalCount nodes { path } }`
const connection = { issues: 'issues', pulls: 'pullRequests' }
const states = { issues: { open: '[OPEN]', closed: '[CLOSED]' }, pulls: { open: '[OPEN]', closed: '[CLOSED, MERGED]' } }

const pageQuery = (kind: IssuesKind, state: IssuesState) => `query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    open: ${connection[kind]}(states: ${states[kind].open}) { totalCount }
    closed: ${connection[kind]}(states: ${states[kind].closed}) { totalCount }
    page: ${connection[kind]}(states: ${states[kind][state]}, first: ${ISSUES_PAGE}, after: $after, orderBy: { field: UPDATED_AT, direction: DESC }) {
      pageInfo { hasNextPage endCursor }
      nodes { ${fields[kind]}${kind === 'pulls' && state === 'open' ? ` baseRefOid headRefOid isCrossRepository ${files} ${reviewFields(TILE_THREADS, false)}` : ''} }
    }
  }
}`

type Node = ReviewNode & { number?: unknown; title?: unknown; createdAt?: unknown; updatedAt?: unknown; closedAt?: unknown; mergedAt?: unknown; author?: GraphAccount
  comments?: { totalCount?: unknown }; labels?: { totalCount?: unknown; nodes?: { name?: unknown; color?: unknown }[] }; state?: unknown; stateReason?: unknown
  isDraft?: unknown; reviewDecision?: unknown; additions?: unknown; deletions?: unknown; headRefName?: unknown; baseRefName?: unknown; baseRefOid?: unknown; isCrossRepository?: unknown
  commits?: { nodes?: { commit?: { statusCheckRollup?: { state?: unknown } | null } | null }[] }
  files?: { totalCount?: unknown; nodes?: ({ path?: unknown } | null)[] } | null }
type Page = { repository?: { open?: { totalCount?: unknown }; closed?: { totalCount?: unknown }; page?: Connection<Node>; defaultBranchRef?: { name?: unknown } | null } | null }

const REVIEWS: Record<string, string> = { APPROVED: 'approved', CHANGES_REQUESTED: 'changes', REVIEW_REQUIRED: 'required' }
const CHECKS: Record<string, string> = { SUCCESS: 'success', FAILURE: 'failure', ERROR: 'failure', PENDING: 'pending', EXPECTED: 'pending' }
export type IssueReason = 'completed' | 'not-planned' | 'duplicate'
export const ISSUE_REASONS: Record<string, IssueReason> = { COMPLETED: 'completed', NOT_PLANNED: 'not-planned', DUPLICATE: 'duplicate' }

// Null for one GitHub names no number for.
export function itemOf(node: { number?: unknown; title?: unknown; author?: GraphAccount } | null) {
  if (!node || !Number.isSafeInteger(node.number) || (node.number as number) <= 0) return null
  const author = actorOf(node.author)
  return { number: node.number as number, title: nameOf(node.title, MAX_TITLE) ?? '', author: author.login, authorId: author.id }
}
export const issueState = (state: unknown, reason: unknown) => ({ state: state === 'OPEN' ? 'open' : 'closed', reason: ISSUE_REASONS[String(reason)] ?? null })
export const pullState = (state: unknown, draft: unknown) => ({ state: state === 'MERGED' ? 'merged' : state === 'OPEN' ? 'open' : 'closed', draft: draft === true })

function item(kind: IssuesKind, node: Node | null) {
  const named = itemOf(node)
  if (!node || !named) return null
  const labels = (node.labels?.nodes ?? []).flatMap(label => {
    const name = nameOf(label?.name)
    return name ? [{ name, color: typeof label?.color === 'string' && COLOR.test(label.color) ? label.color.toLowerCase() : null }] : []
  })
  const common = { ...named, createdAt: timeOf(node.createdAt), updatedAt: timeOf(node.updatedAt),
    closedAt: timeOf(node.closedAt), comments: count(node.comments?.totalCount), labels, moreLabels: Math.max(0, count(node.labels?.totalCount) - labels.length) }
  if (kind === 'issues') return { ...common, ...issueState(node.state, node.stateReason) }
  const checks = node.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state
  return { ...common, ...pullState(node.state, node.isDraft), mergedAt: timeOf(node.mergedAt),
    review: REVIEWS[String(node.reviewDecision)] ?? null, checks: CHECKS[String(checks)] ?? null, additions: count(node.additions), deletions: count(node.deletions),
    head: nameOf(node.headRefName), base: nameOf(node.baseRefName), ...lockfileTouched(node) }
}
// Untold where GitHub lists none of its files.
function lockfileTouched(node: Node) {
  const listed = node.files?.nodes
  const paths = Array.isArray(listed) ? listed.flatMap(file => typeof file?.path === 'string' ? [file.path] : []) : null
  return paths ? { touchesLockfile: touchesLockfile(paths, count(node.files?.totalCount)) } : {}
}

// A GitHub App reads checks only with the Checks and Commit statuses permissions:
// refused, a tile shows none (or, for files, tells no lockfile change). Any other
// field refused fails the list.
const checksRefused = (error: GraphqlError) => error?.type === 'FORBIDDEN' && Array.isArray(error.path)
  && (error.path.includes('statusCheckRollup') || error.path.includes('files'))
const partRefused = (error: GraphqlError) => checksRefused(error) || reviewsRefused(error)

// An item's popup (GET /api/admin/repositories/item): its description's Markdown
// as written (never GitHub's HTML). Issue and pull request states are of different
// types, so aliased apart.
const MAX_BODY = 20_000
const LINKED = 10
const ITEM_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    item: issueOrPullRequest(number: $number) {
      __typename
      ... on Issue { ${shared} issueState: state stateReason body
        closedByPullRequestsReferences(first: ${LINKED}, includeClosedPrs: true) { totalCount nodes { number title pullState: state isDraft } } }
      ... on PullRequest { ${shared} pullState: state isDraft mergedAt reviewDecision additions deletions headRefName baseRefName body changedFiles ${files}
        commits(last: 1) { totalCount nodes { commit { statusCheckRollup { state } } } } mergedBy { ${ACTOR} }
        closingIssuesReferences(first: ${LINKED}) { totalCount nodes { number title issueState: state stateReason } }
        ${reviewFields(ITEM_THREADS, true)} }
    }
  }
}`
type Linked = { number?: unknown; title?: unknown; issueState?: unknown; pullState?: unknown; stateReason?: unknown; isDraft?: unknown } | null
type ItemNode = Node & { __typename?: unknown; issueState?: unknown; pullState?: unknown; body?: unknown; changedFiles?: unknown
  commits?: Node['commits'] & { totalCount?: unknown }; mergedBy?: GraphAccount
  closedByPullRequestsReferences?: Links; closingIssuesReferences?: Links }
type Links = { totalCount?: unknown; nodes?: Linked[] } | null

const linked = (kind: IssuesKind, nodes: Linked[] | undefined) => (nodes ?? []).flatMap(node => {
  const tile = item(kind, node ? { number: node.number, title: node.title, state: node.issueState ?? node.pullState, stateReason: node.stateReason, isDraft: node.isDraft } : null)
  return tile ? [{ number: tile.number, title: tile.title, state: tile.state, ...'reason' in tile ? { reason: tile.reason } : { draft: tile.draft } }] : []
})

export async function repositoryItem(fullName: string, token: string, number: number, fetchImpl: typeof fetch = globalThis.fetch) {
  const [owner, name] = fullName.split('/') as [string, string]
  const data = await githubGraphql(ITEM_QUERY, { owner, name, number }, token, fetchImpl, partRefused) as { repository?: { item?: ItemNode | null } | null }
  const node = data?.repository?.item
  const kind: IssuesKind | null = node?.__typename === 'Issue' ? 'issues' : node?.__typename === 'PullRequest' ? 'pulls' : null
  const tile = kind && node ? item(kind, { ...node, state: kind === 'issues' ? node.issueState : node.pullState }) : null
  if (!kind || !node || !tile) throw new GithubApiError(404, 'github-not-found')
  // As written, but for blank lines before it and spaces after: a first
  // line's indent, an indented code block's, kept.
  const written = typeof node.body === 'string' ? node.body.replace(/^(?:[ \t]*\r?\n)+/u, '').trimEnd() : ''
  const links = kind === 'issues' ? node.closedByPullRequestsReferences : node.closingIssuesReferences
  const named = linked(kind === 'issues' ? 'pulls' : 'issues', links?.nodes)
  const described = { body: written.slice(0, MAX_BODY), bodyShortened: written.length > MAX_BODY, moreLinked: Math.max(0, count(links?.totalCount) - named.length) }
  const merger = actorOf(node.mergedBy)
  return kind === 'issues' ? { kind, ...tile, ...described, closedBy: named }
    : { kind, ...tile, ...described, closes: named, commits: count(node.commits?.totalCount), files: count(node.changedFiles),
      mergedBy: merger.login, mergedById: merger.id, reviews: pullReviews(node, tile.author, true) }
}

// An open pull request's base and head commits (REST's `base.sha`, `head.sha`)
// with their branches, the head's only where it is no fork's; none where either isn't a commit id.
const commitsOf = (number: number, { baseRefOid: base, headRefOid: head, baseRefName, headRefName, isCrossRepository }: Node) =>
  typeof base === 'string' && SHA.test(base) && typeof head === 'string' && SHA.test(head)
    ? [{ number, base, head, ...pullRefs(baseRefName, isCrossRepository === false ? headRefName : undefined, isCrossRepository) }] : []

// The label the pull requests changing a repository's dependencies carry,
// as Dependabot's do: where it has one, a team's Dependencies reads its open
// pull requests carrying it alone (http.ts teamOpenPulls).
export const DEPENDENCIES_LABEL = 'dependencies'
const LABEL_QUERY = `query($owner: String!, $name: String!, $label: String!) { repository(owner: $owner, name: $name) { label(name: $label) { name } } }`
const labelRefused = (error: GraphqlError) => error?.type === 'FORBIDDEN' && Array.isArray(error.path) && error.path.includes('label')

// The label as the repository spells it; null where it has none or GitHub refuses.
export async function repositoryLabel(fullName: string, token: string, label: string, fetchImpl: typeof fetch = globalThis.fetch) {
  const [owner, name] = fullName.split('/') as [string, string]
  const data = await githubGraphql(LABEL_QUERY, { owner, name, label }, token, fetchImpl, labelRefused) as { repository?: { label?: { name?: unknown } | null } | null }
  const named = data?.repository?.label?.name
  return { label: typeof named === 'string' && named !== '' ? named : null }
}

// Open pull requests' `commits` are never told to the code viewer (http.ts
// handleRepositoryIssues).
export async function repositoryIssues(fullName: string, token: string, kind: IssuesKind, state: IssuesState, after: string | null, fetchImpl: typeof fetch = globalThis.fetch) {
  const [owner, name] = fullName.split('/') as [string, string]
  const data = await githubGraphql(pageQuery(kind, state), { owner, name, after }, token, fetchImpl, partRefused) as Page
  const repository = data?.repository
  if (!repository) throw new GithubApiError(404, 'github-not-found')
  const next = pageCursor(repository.page?.pageInfo)
  const open = kind === 'pulls' && state === 'open'
  const tiles = (repository.page?.nodes ?? []).flatMap(node => {
    const tile = item(kind, node)
    return tile && node ? [{ node, tile }] : []
  })
  return {
    items: tiles.map(({ node, tile }) => open ? { ...tile, reviews: pullReviews(node, tile.author) } : tile),
    counts: { open: count(repository.open?.totalCount), closed: count(repository.closed?.totalCount) },
    more: next !== null, after: next,
    ...open ? { commits: tiles.flatMap(({ node, tile }) => commitsOf(tile.number, node)) } : {},
  }
}

// The open pull requests a team's Dependencies reads (http.ts teamOpenPulls): only
// what its cards need, as GitHub is slow enough gathering the rest of a tile (reviews,
// checks, threads) for fifty of a large repository's to fail the page.
const openPullsQuery = (labelled: boolean) => `query($owner: String!, $name: String!, $first: Int!, $after: String${labelled ? ', $labels: [String!]' : ''}) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef { name }
    page: pullRequests(states: [OPEN], first: $first, after: $after, ${labelled ? 'labels: $labels, ' : ''}orderBy: { field: UPDATED_AT, direction: DESC }) {
      pageInfo { hasNextPage endCursor }
      nodes { number title createdAt updatedAt author { ${ACTOR} } state isDraft baseRefOid headRefOid baseRefName headRefName isCrossRepository ${files} }
    }
  }
}`
// What a kept page of them was read as: kept ones read before differ.
export const OPEN_PULLS_READ = 2
// How many a page asks for: ISSUES_PAGE, then, where GitHub fails to answer
// that many in its time, fewer, and fewer again.
export const OPEN_PULLS_SIZES = [ISSUES_PAGE, 20, 5]
// GitHub not answering a query in its time: its gateway's 502 or 504, the
// timeout it tells of itself, or ours of it. Fewer asked for may be answered.
const SLOW = new Set(['github-status-502', 'github-status-504', 'github-timeout', 'github-unreachable'])
const tooSlow = (err: unknown) => err instanceof GithubApiError && SLOW.has(err.message)

// Asks `size`, then each smaller of OPEN_PULLS_SIZES while GitHub is too slow;
// the `size` answered is told so the pages after it ask no more.
export async function repositoryOpenPulls(fullName: string, token: string, after: string | null, label: string | null, size: number = ISSUES_PAGE,
  fetchImpl: typeof fetch = globalThis.fetch) {
  const fitting = OPEN_PULLS_SIZES.filter(one => one <= size)
  const sizes = fitting.length > 0 ? fitting : OPEN_PULLS_SIZES.slice(-1)
  for (const first of sizes.slice(0, -1)) {
    try { return await openPullsPage(fullName, token, after, label, first, fetchImpl) } catch (err) {
      if (!tooSlow(err)) throw err
    }
  }
  return openPullsPage(fullName, token, after, label, sizes.at(-1)!, fetchImpl)
}
async function openPullsPage(fullName: string, token: string, after: string | null, label: string | null, first: number, fetchImpl: typeof fetch) {
  const [owner, name] = fullName.split('/') as [string, string]
  const data = await githubGraphql(openPullsQuery(label !== null), { owner, name, first, after, ...label === null ? {} : { labels: [label] } }, token, fetchImpl, checksRefused) as Page
  const repository = data?.repository
  if (!repository) throw new GithubApiError(404, 'github-not-found')
  const next = pageCursor(repository.page?.pageInfo)
  const pulls = (repository.page?.nodes ?? []).flatMap(node => {
    const named = itemOf(node)
    const base = nameOf(node?.baseRefName)
    return node && named ? [{ node, tile: { ...named, createdAt: timeOf(node.createdAt), updatedAt: timeOf(node.updatedAt), ...pullState(node.state, node.isDraft),
      ...base ? { base } : {}, ...lockfileTouched(node) } }] : []
  })
  return { items: pulls.map(({ tile }) => tile), commits: pulls.flatMap(({ node, tile }) => commitsOf(tile.number, node)), defaultBranch: nameOf(repository.defaultBranchRef?.name),
    more: next !== null, after: next, size: first }
}
