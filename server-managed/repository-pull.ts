// A pull request as its diff page shows it (GET /api/admin/repositories/pull,
// ui/view/repository-pull.js): its title, state, author and branches, and
// the two commits its changes read between, as GitHub's own Files changed
// reads them: its head's, and its merge base, where its head's history
// leaves its base branch's (git's three-dot diff), not its base branch's
// head, whose changes since would show undone. A fork's head is read through
// the repository itself, which GitHub keeps its pull requests' commits in.
import { accountOf } from './github-accounts.ts'
import { GithubApiError } from './github-errors.ts'
import { githubJson, repoApi } from './github-requests.ts'
import { SHA, count, nameOf, timeOf } from './github-values.ts'

const MAX_TITLE = 1000

type PullPayload = {
  number?: unknown; title?: unknown; state?: unknown; merged?: unknown; draft?: unknown
  user?: { login?: unknown; id?: unknown } | null; created_at?: unknown; merged_at?: unknown; closed_at?: unknown
  additions?: unknown; deletions?: unknown; changed_files?: unknown; commits?: unknown
  base?: { ref?: unknown; sha?: unknown; repo?: { full_name?: unknown } | null } | null
  head?: { ref?: unknown; label?: unknown; sha?: unknown; repo?: { full_name?: unknown } | null } | null
}

// Pull request `number` of repository `fullName`, read with `token`; a
// number of no pull request there `404 github-not-found`.
export async function repositoryPull(fullName: string, token: string, number: number, fetchImpl: typeof fetch = globalThis.fetch) {
  const pull = await githubJson(`${repoApi(fullName)}/pulls/${number}`, token, fetchImpl) as PullPayload | null
  const base = pull?.base?.sha, head = pull?.head?.sha, repo = pull?.base?.repo?.full_name
  if (pull?.number !== number || typeof base !== 'string' || !SHA.test(base) || typeof head !== 'string' || !SHA.test(head)
    || typeof repo !== 'string' || repo.toLowerCase() !== fullName.toLowerCase()) throw new GithubApiError(502, 'github-malformed')
  // Their merge base, as GitHub compares the two. Past the first page of its
  // commits, GitHub lists none of the files, which can be thousands.
  const compared = await githubJson(`${repoApi(fullName)}/compare/${base}...${head}?per_page=1&page=2`, token, fetchImpl) as
    { merge_base_commit?: { sha?: unknown } | null } | null
  const mergeBase = compared?.merge_base_commit?.sha
  if (typeof mergeBase !== 'string' || !SHA.test(mergeBase)) throw new GithubApiError(502, 'github-malformed')
  // A head of another repository's, a fork's, named as GitHub names it
  // (`owner:branch`), its repository gone where it is deleted.
  const from = pull.head?.repo?.full_name
  const fork = typeof from !== 'string' || from.toLowerCase() !== repo.toLowerCase()
  const author = accountOf(pull.user)
  return {
    number, repo: fullName, title: nameOf(pull.title, MAX_TITLE) ?? '', author: author.login, authorId: author.id,
    state: pull.merged === true ? 'merged' : pull.state === 'open' ? 'open' : 'closed', draft: pull.draft === true,
    createdAt: timeOf(pull.created_at), mergedAt: timeOf(pull.merged_at), closedAt: timeOf(pull.closed_at),
    base: nameOf(pull.base?.ref), head: nameOf(fork ? pull.head?.label : pull.head?.ref), fork,
    baseCommit: mergeBase, headCommit: head,
    additions: count(pull.additions), deletions: count(pull.deletions), files: count(pull.changed_files), commits: count(pull.commits),
  }
}
