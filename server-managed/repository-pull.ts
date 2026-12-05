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
import { SHA, count, nameOf } from './github-values.ts'

const MAX_TITLE = 1000

// What is read of a pull request as GitHub's REST API answers it.
type PullPayload = {
  number?: unknown; title?: unknown; state?: unknown; merged?: unknown; draft?: unknown; user?: { login?: unknown; id?: unknown } | null
  additions?: unknown; deletions?: unknown; commits?: unknown
  base?: { ref?: unknown; sha?: unknown; repo?: { full_name?: unknown } | null } | null
  head?: { ref?: unknown; label?: unknown; sha?: unknown; repo?: { full_name?: unknown } | null } | null
}

// Pull request `number` of repository `fullName`, read with `token`, checked:
// of that number and of the repository itself, its base's and head's commits
// whole; `own` where its head is the repository's, not a fork's (or a fork
// since deleted). A number of no pull request there `404 github-not-found`
// (pull-dependencies.ts reads its commits so too).
export async function readPull(fullName: string, token: string, number: number, fetchImpl: typeof fetch) {
  const pull = await githubJson(`${repoApi(fullName)}/pulls/${number}`, token, fetchImpl) as PullPayload | null
  const base = pull?.base?.sha, head = pull?.head?.sha, repo = pull?.base?.repo?.full_name
  if (pull?.number !== number || typeof base !== 'string' || !SHA.test(base) || typeof head !== 'string' || !SHA.test(head)
    || typeof repo !== 'string' || repo.toLowerCase() !== fullName.toLowerCase()) throw new GithubApiError(502, 'github-malformed')
  const from = pull.head?.repo?.full_name
  return { pull, base, head, own: typeof from === 'string' && from.toLowerCase() === repo.toLowerCase() }
}

// The merge base GitHub's comparison of a pull request's base with its head
// names (GET compare/<base>...<head>).
export function mergeBaseOf(compared: unknown): string {
  const sha = (compared as { merge_base_commit?: { sha?: unknown } | null } | null)?.merge_base_commit?.sha
  if (typeof sha !== 'string' || !SHA.test(sha)) throw new GithubApiError(502, 'github-malformed')
  return sha
}

export async function repositoryPull(fullName: string, token: string, number: number, fetchImpl: typeof fetch = globalThis.fetch) {
  const { pull, base, head, own } = await readPull(fullName, token, number, fetchImpl)
  // Past the first page of its commits, GitHub's comparison lists none of
  // the files, which can be thousands.
  const mergeBase = mergeBaseOf(await githubJson(`${repoApi(fullName)}/compare/${base}...${head}?per_page=1&page=2`, token, fetchImpl))
  const author = accountOf(pull.user)
  return {
    number, repo: fullName, title: nameOf(pull.title, MAX_TITLE) ?? '', author: author.login, authorId: author.id,
    state: pull.merged === true ? 'merged' : pull.state === 'open' ? 'open' : 'closed', draft: pull.draft === true,
    // A fork's head named as GitHub names it, `owner:branch`.
    base: nameOf(pull.base?.ref), head: nameOf(own ? pull.head?.ref : pull.head?.label), baseCommit: mergeBase, headCommit: head,
    additions: count(pull.additions), deletions: count(pull.deletions), commits: count(pull.commits),
  }
}
